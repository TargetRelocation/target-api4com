// Serviço target-api4com: varredura periódica da API4Com + webhook opcional + healthcheck.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { loadConfig } from './config.js';
import { Db } from './db.js';
import { Api4ComClient, normalizeCall } from './api4com.js';
import { OpenAIClient } from './ai.js';
import { Processor } from './processor.js';

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('payload grande demais')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createServer({ processor, config, log = console }) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === 'POST' && url.pathname === '/webhooks/api4com') {
      if (!config.webhookSecret || !safeEqual(url.searchParams.get('key') || '', config.webhookSecret)) {
        res.writeHead(401); return res.end();
      }
      let payload;
      try { payload = JSON.parse(await readBody(req)); } catch { res.writeHead(400); return res.end(); }
      // Responde 200 na hora; o processamento segue em segundo plano.
      res.writeHead(200); res.end();
      const call = normalizeCall(payload);
      if (call && (payload.eventType || 'channel-hangup') === 'channel-hangup') {
        processor.ingest([call]).then(() => processor.processPending())
          .catch((e) => log.error('[api4com] webhook falhou', e.message));
      }
      return;
    }
    res.writeHead(404); res.end();
  });
}

async function main() {
  const config = loadConfig();
  const db = new Db(config.databaseUrl);
  await db.migrate();
  const api = new Api4ComClient({ token: config.api4comToken, base: config.api4comBase });
  const ai = new OpenAIClient({ key: config.openaiKey, transcribeModel: config.transcribeModel, auditModel: config.auditModel });
  const processor = new Processor({ db, api, ai, config });

  createServer({ processor, config }).listen(config.port, () => console.info(`[api4com] ouvindo na porta ${config.port}`));
  await processor.tick();
  setInterval(() => processor.tick(), config.pollMinutes * 60e3);

  const stop = async () => { await db.close().catch(() => {}); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error('[api4com] não iniciou:', e.message); process.exit(1); });
}
