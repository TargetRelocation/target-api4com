import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { Db, phoneKey } from '../src/db.js';
import { normalizeCall, isAnswered } from '../src/api4com.js';
import { sanitizeAudit } from '../src/ai.js';
import { Processor, resolveSdr, localDay } from '../src/processor.js';
import { createServer } from '../src/index.js';
import { parseSdrMap } from '../src/config.js';

const URL_DB = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:5433/crm_test';
const quiet = { info() {}, error() {} };
let admin, db;

const config = {
  sdrMap: parseSdrMap(''),
  timezone: 'America/Sao_Paulo',
  minAuditSeconds: 30,
  maxAttempts: 5,
  lookbackHours: 24,
  webhookSecret: 's3cr3t',
};

before(async () => {
  admin = new pg.Client({ connectionString: URL_DB.replace(/\/crm_test$/, '/postgres') });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS crm_test');
  await admin.query('CREATE DATABASE crm_test');
  const c = new pg.Client({ connectionString: URL_DB });
  await c.connect();
  await c.query(readFileSync(new URL('./fixture.sql', import.meta.url), 'utf8'));
  await c.end();
  db = new Db(URL_DB);
  await db.migrate();
  await db.migrate(); // idempotente
});

after(async () => {
  await db.close();
  await admin.end();
});

test('normalizeCall aceita listagem e webhook', () => {
  const a = normalizeCall({ id: 7, email: 'Comercial1@TargetRelocation.com.br', from: '1001', to: '+5511987654321', duration: '95', record_url: 'https://x/a.mp3', started_at: '2026-12-02T13:00:00Z' });
  assert.equal(a.email, 'comercial1@targetrelocation.com.br');
  assert.equal(a.duration, 95);
  assert.equal(isAnswered(a), true);
  const b = normalizeCall({ eventType: 'channel-hangup', id: 'x9', caller: '1002', called: '+5511999990000', duration: 0, hangupCause: 'NO_ANSWER' });
  assert.equal(b.extension, '1002');
  assert.equal(isAnswered(b), false);
  assert.equal(normalizeCall({}), null);
});

test('phoneKey, resolveSdr e localDay', () => {
  assert.equal(phoneKey('+55 (11) 98765-4321'), '87654321');
  assert.equal(phoneKey('123'), null);
  assert.deepEqual(resolveSdr({ email: 'comercial2@targetrelocation.com.br' }, config.sdrMap), { sdrName: 'Anderley Nino', sdrKey: 'comercial2@targetrelocation.com.br' });
  assert.equal(resolveSdr({ email: 'outro@x.com', extension: '9' }, config.sdrMap), null);
  assert.equal(localDay('2026-12-03T01:00:00Z', 'America/Sao_Paulo'), '2026-12-02');
});

test('sanitizeAudit limita notas e recalcula total', () => {
  const s = sanitizeAudit({ nota_total: 999, notas: { decisor: 50, abertura: 10, descoberta: -3, objecoes: 15, proximo_passo: 30 }, data_retorno: 'amanhã' });
  assert.deepEqual(s.notas, { decisor: 20, abertura: 10, descoberta: 0, objecoes: 15, proximo_passo: 30 });
  assert.equal(s.nota_total, 75);
  assert.equal(s.data_retorno, null);
  assert.deepEqual(s.objecoes, []);
});

test('fluxo completo: grava, transcreve, audita, registra atividade e placar sem duplicar', async () => {
  const longText = 'SDR: Bom dia, aqui é a Áurea da Target Relocation, ligo sobre vistos para expatriados. Cliente: Sou do RH, temos 12 expatriados. SDR: Podemos marcar uma conversa quinta? Cliente: Pode.';
  const calls = [
    { id: 'c1', email: 'comercial1@targetrelocation.com.br', from: '1001', to: '+5511987654321', duration: 180, hangup_cause: 'NORMAL_CLEARING', record_url: 'https://rec/c1.mp3', started_at: '2026-12-02T13:00:00Z', ended_at: '2026-12-02T13:03:00Z' },
    { id: 'c2', email: 'comercial1@targetrelocation.com.br', from: '1001', to: '+5511912345678', duration: 0, hangup_cause: 'NO_ANSWER', started_at: '2026-12-02T13:05:00Z', ended_at: '2026-12-02T13:05:30Z' },
    { id: 'c3', email: 'desconhecido@x.com', from: '2000', to: '+5511900000000', duration: 60, record_url: 'https://rec/c3.mp3', started_at: '2026-12-02T13:06:00Z' },
    { id: 'c4', email: 'comercial1@targetrelocation.com.br', from: '1001', to: '+5511999273511', duration: 12, record_url: 'https://rec/c4.mp3', started_at: '2026-12-02T13:10:00Z', ended_at: '2026-12-02T13:10:12Z' },
  ].map(normalizeCall);

  const api = {
    listCallsSince: async () => calls,
    downloadRecording: async (u) => ({ buf: Buffer.alloc(2000), type: 'audio/mpeg', u }),
  };
  let transcribeCalls = 0;
  let auditCalls = 0;
  const ai = {
    transcribe: async () => { transcribeCalls++; return transcribeCalls === 1 ? longText : 'Alô? Não pode falar.'; },
    audit: async ({ leadContext }) => {
      auditCalls++;
      assert.match(leadContext, /Subsea7|SUBSEA7/);
      return sanitizeAudit({ notas: { decisor: 20, abertura: 15, descoberta: 15, objecoes: 10, proximo_passo: 30 }, falou_com_decisor: true, resumo: 'RH com 12 expatriados, reunião quinta.', pontos_fortes: 'Abertura clara', melhorias: 'Perguntar fornecedor atual', proximo_passo: 'Reunião quinta', data_retorno: '2026-12-03', interesse: 'alto', objecoes: [], empresa_mencionada: 'Subsea7' });
    },
  };
  const p = new Processor({ db, api, ai, config, log: quiet });
  await p.tick();
  await p.tick(); // segunda varredura não pode duplicar nada

  const q = (s, v) => db.pool.query(s, v).then((r) => r.rows);
  const rows = await q('SELECT id, status, sdr_name, deal_id, falou_com_decisor FROM api4com_calls ORDER BY id');
  assert.deepEqual(rows.map((r) => [r.id, r.status]), [['c1', 'done'], ['c2', 'not_answered'], ['c4', 'short']]);
  assert.equal(rows[0].deal_id, '100'); // negócio aberto do SDR, não o perdido do Klaus
  assert.equal(auditCalls, 1);

  const audits = await q('SELECT deal_id, sdr_name, score, lead_company FROM sdr_call_audits');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].score, 90);
  assert.equal(audits[0].lead_company, 'SUBSEA7 DO BRASIL');

  const acts = await q('SELECT subject, deal_id, owner_name FROM activities ORDER BY id');
  assert.equal(acts.length, 3);
  assert.ok(acts.every((a) => a.owner_name === 'Aurea Azevedo'));

  const log = await q("SELECT calls_made, conversations FROM sdr_daily_logs WHERE sdr_name='Aurea Azevedo' AND log_date='2026-12-02'");
  // 3 ligações automáticas, mas o SDR já tinha marcado 5 à mão: fica o maior.
  assert.equal(log[0].calls_made, 5);
  assert.equal(log[0].conversations, 1);
});

test('falha transitória vira retry e para após o limite', async () => {
  const api = { listCallsSince: async () => [normalizeCall({ id: 'r1', email: 'comercial2@targetrelocation.com.br', to: '+5511911112222', duration: 90, record_url: 'https://rec/r1.mp3', started_at: '2026-12-02T14:00:00Z' })], downloadRecording: async () => { throw new Error('HTTP 404'); } };
  const p = new Processor({ db, api, ai: {}, config: { ...config, maxAttempts: 2 }, log: quiet });
  await p.tick(); await p.tick(); await p.tick();
  const [r] = (await db.pool.query("SELECT status, attempts, last_error FROM api4com_calls WHERE id='r1'")).rows;
  assert.equal(r.status, 'retry');
  assert.equal(r.attempts, 2);
  assert.match(r.last_error, /404/);
});

test('webhook exige segredo e responde 200 na hora', async () => {
  const seen = [];
  const processor = { ingest: async (c) => { seen.push(c[0].id); }, processPending: async () => {} };
  const server = createServer({ processor, config, log: quiet }).listen(0);
  const port = server.address().port;
  const body = JSON.stringify({ eventType: 'channel-hangup', id: 'w1', caller: '1001', called: '+5511900000000', duration: 0 });
  const bad = await fetch(`http://127.0.0.1:${port}/webhooks/api4com?key=errado`, { method: 'POST', body });
  assert.equal(bad.status, 401);
  const ok = await fetch(`http://127.0.0.1:${port}/webhooks/api4com?key=s3cr3t`, { method: 'POST', body });
  assert.equal(ok.status, 200);
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(seen, ['w1']);
  server.close();
});
