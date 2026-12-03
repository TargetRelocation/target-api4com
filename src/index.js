import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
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

async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 65536) throw new Error('Corpo muito grande.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createServer({ processor, config, log = console }) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === 'POST' && url.pathname === '/webhooks/api4com') {
      const key = req.headers['x-api4com-key'] || url.searchParams.get('key') || '';
      if (!config.webhookSecret || !safeEqual(key, config.webhookSecret)) {
        res.writeHead(401);
        return res.end();
      }
      let payload;
      try {
        payload = await readBody(req);
      } catch {
        res.writeHead(400);
        return res.end();
      }
      if (payload?.eventType === 'channel-answer') {
        res.writeHead(200);
        return res.end();
      }
      if (payload?.eventType !== 'channel-hangup') {
        res.writeHead(400);
        return res.end();
      }
      const call = normalizeCall(payload, { utcOffset: config.webhookUtcOffset });
      if (!call) {
        res.writeHead(400);
        return res.end();
      }

      try {
        const stored = await processor.storeCall(call);
        res.writeHead(200);
        res.end();
        void processor.finishWebhook(stored).catch(error => log.error('[api4com] processamento pendente', error.name));
      } catch (error) {
        log.error('[api4com] não foi possível registrar o webhook', error.name);
        res.writeHead(503);
        res.end();
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

async function main() {
  const config = loadConfig();
  const db = new Db(config.databaseUrl);
  await db.migrate();
  const api = new Api4ComClient({
    tokens: config.apiTokens, base: config.api4comBase,
    recordingHosts: config.recordingHosts, utcOffset: config.webhookUtcOffset,
  });
  const ai = new OpenAIClient({
    key: config.openaiKey, elevenLabsKey: config.elevenLabsKey,
    transcribeModel: config.transcribeModel, auditModel: config.auditModel,
  });
  const processor = new Processor({ db, api, ai, config });

  const server = createServer({ processor, config });
  server.listen(config.port, () => console.info(`[api4com] ouvindo na porta ${config.port}`));
  const run = (job) => () => void job().catch(error => console.error('[api4com] falha operacional', error.name));
  const processPending = run(() => processor.processPending());
  const poll = run(() => processor.tick());
  const retryTimer = setInterval(processPending, 15000);
  const pollTimer = config.apiTokens.length ? setInterval(poll, config.pollMinutes * 60e3) : null;
  if (pollTimer) poll();
  processPending();

  const stop = async () => {
    clearInterval(retryTimer);
    if (pollTimer) clearInterval(pollTimer);
    server.close();
    await db.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error('[api4com] não iniciou:', error.message); process.exit(1); });
}
