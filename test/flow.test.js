import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Db, MIGRATION, phoneKey } from '../src/db.js';
import { Api4ComClient, normalizeCall, isAnswered } from '../src/api4com.js';
import { formatDiarizedTranscript, OpenAIClient, sanitizeAudit } from '../src/ai.js';
import { Processor, resolveSdr, localDay } from '../src/processor.js';
import { createServer } from '../src/index.js';
import { parseSdrMap } from '../src/config.js';

const quiet = { info() {}, error() {} };
let sql, db;

const config = {
  sdrMap: parseSdrMap('{"1001":"Áurea Azevedo","1002":"Anderley Nino"}'),
  timezone: 'America/Sao_Paulo',
  webhookUtcOffset: '-03:00',
  recordingHosts: ['listener.api4com.com'],
  minAuditSeconds: 30,
  maxAttempts: 5,
  lookbackHours: 24,
  webhookSecret: 'segredo-apenas-usado-nos-testes-unitarios',
};

before(async () => {
  sql = new PGlite();
  await sql.exec('CREATE ROLE anon; CREATE ROLE authenticated;');
  await sql.exec(readFileSync(new URL('./fixture.sql', import.meta.url), 'utf8'));
  db = Object.create(Db.prototype);
  const query = (statement, values) => statement === MIGRATION ? sql.exec(statement) : sql.query(statement, values);
  db.pool = { query, connect: async () => ({ query, release() {} }), end: () => sql.close() };
  await db.migrate();
  await db.migrate();
});
after(async () => db?.close());

const start = '2026-12-02T13:00:00Z';
const end = '2026-12-02T13:03:00Z';
const audioUrl = 'https://listener.api4com.com/files/listen/teste.mp3';
const longText = 'Falante 1: Bom dia, ligo sobre vistos para expatriados.\nFalante 2: Sou do RH, temos 12 expatriados.\nFalante 1: Podemos marcar quinta?\nFalante 2: Pode.';
const query = async (queryText, params) => (await sql.query(queryText, params)).rows;

const audit = {
  nota_total: 90, falou_com_decisor: true, resumo: 'Reunião combinada',
  pontos_fortes: 'Falou de vistos', melhorias: 'Confirmar agenda', proximo_passo: 'Enviar convite',
  objecoes: [], empresa_mencionada: 'Subsea7',
};

function call(id, extension, called, values = {}) {
  return normalizeCall({
    id, caller: extension, called, startedAt: start, endedAt: end,
    duration: 0, hangupCause: 'NO_ANSWER', ...values,
  });
}

test('normaliza o webhook e diferencia duração de atendimento', () => {
  const result = normalizeCall({
    id: 'hang-1', eventType: 'channel-hangup', caller: '1002', called: '+5511987650000',
    startedAt: '2026-12-02 22:30:00', answeredAt: '2026-12-02 22:30:06',
    endedAt: '2026-12-02 22:34:35', duration: 269, hangupCause: 'NORMAL_CLEARING',
  });
  assert.equal(result.startedAt, '2026-12-03T01:30:00.000Z');
  assert.equal(localDay(result.startedAt, config.timezone), '2026-12-02');
  assert.equal(isAnswered(result), true);
  assert.equal(isAnswered(call('no-answer', '1001', null, { recordUrl: audioUrl })), false);
  assert.equal(isAnswered(call('voicemail', '1001', null, {
    recordUrl: audioUrl, answeredAt: start, duration: 40, hangupCause: 'NUMBER_CHANGED',
  })), false);
  assert.equal(normalizeCall({ id: 'sem-data' }), null);
  assert.equal(phoneKey('+55 (11) 98765-4321'), '87654321');
  assert.equal(resolveSdr(result, config.sdrMap).sdrName, 'Anderley Nino');
});

test('envia áudio ao Scribe em português e agrupa os falantes', async () => {
  const words = [
    { speakerId: 'speaker_1', text: 'Olá', type: 'word' }, { text: ' ', type: 'spacing' },
    { speakerId: 'speaker_1', text: 'Ana.', type: 'word' },
    { speakerId: 'speaker_0', text: 'Bom dia!', type: 'word' },
  ];
  const client = new OpenAIClient({
    key: 'test', transcribeModel: 'scribe_v2',
    scribe: { speechToText: { async convert(body) {
      assert.equal(body.modelId, 'scribe_v2');
      assert.equal(body.languageCode, 'por');
      assert.equal(body.diarize, true);
      assert.equal(body.enableLogging, false);
      assert.ok(body.file.size > 0);
      return { words };
    } } },
  });
  assert.equal(await client.transcribe({ buf: Buffer.from('audio'), type: 'audio/mpeg' }), 'Falante 1: Olá Ana.\nFalante 2: Bom dia!');
  assert.throws(() => formatDiarizedTranscript({ text: 'Sem identificação do falante' }), /separação/);
});

test('valida domínio da gravação antes do download', async () => {
  let requests = 0;
  const api = new Api4ComClient({
    tokens: [], base: 'https://api.api4com.com/api/v1',
    recordingHosts: config.recordingHosts,
    fetchImpl: async (_url, options) => {
      requests++;
      assert.equal(options.redirect, 'error');
      return new Response(Buffer.from('audio'), { headers: { 'content-type': 'audio/mpeg' } });
    },
  });
  await assert.rejects(api.downloadRecording('https://outro-servidor.invalid/audio.mp3'), /fora dos domínios/);
  assert.equal(requests, 0);
  assert.equal((await api.downloadRecording(audioUrl)).buf.toString(), 'audio');
});

test('a rubrica limita e recalcula as notas', () => {
  const result = sanitizeAudit({ nota_total: 999, notas: { decisor: 50, abertura: 10, descoberta: -3, objecoes: 15, proximo_passo: 30 } });
  assert.equal(result.nota_total, 75);
});

test('webhook e varredura convergem para uma única atividade e auditoria por ligação', async () => {
  const calls = [
    call('c1', '1001', '+5511987654321', { duration: 180, hangupCause: 'NORMAL_CLEARING', recordUrl: audioUrl }),
    call('c2', '1001', '+5511912345678'),
    call('c3', '1001', '+5511912345678', { direction: 'inbound' }),
    call('c4', '1001', '+5511999273511', { duration: 12, hangupCause: 'NORMAL_CLEARING', recordUrl: audioUrl }),
    call('c5', '1002', '+5511912345678', { metadata: { dealId: '100', personId: '1' } }),
  ];
  let auditCount = 0;
  const processor = new Processor({
    db, api: {
      listCallsSince: async () => ({ calls, failures: 0 }),
      downloadRecording: async () => ({ buf: Buffer.from('audio'), type: 'audio/mpeg' }),
    },
    ai: { transcribe: async () => longText, audit: async () => { auditCount++; return audit; } },
    config, log: quiet,
  });

  const stored = await processor.storeCall(calls[0]);
  await processor.finishWebhook(stored);
  await processor.tick();
  await processor.tick();
  const rows = await query('SELECT id,status,deal_id FROM api4com_calls ORDER BY id');
  assert.deepEqual(rows.map(row => [row.id, row.status]), [['c1','done'], ['c2','not_answered'], ['c4','short'], ['c5','not_answered']]);
  assert.equal(Number(rows[0].deal_id), 100);
  assert.equal(Number(rows[3].deal_id), 100);
  assert.equal(auditCount, 1);
  const [savedAudit] = await query('SELECT score,transcript_or_notes FROM sdr_call_audits');
  assert.equal(savedAudit.score, 90);
  assert.match(savedAudit.transcript_or_notes, /Falante 2/);
  const activities = await query('SELECT note FROM activities ORDER BY id');
  assert.equal(activities.length, 4);
  assert.match(activities[0].note, /Gravação:/);
  const [aurea, anderley] = await query(
    'SELECT * FROM sdr_daily_logs WHERE log_date=$1 ORDER BY sdr_name DESC', ['2026-12-02'],
  );
  assert.equal(aurea.sdr_name, 'Aurea Azevedo');
  assert.equal(aurea.calls_made, 5);
  assert.equal(aurea.api4com_calls_made, 3);
  assert.equal(aurea.api4com_answered, 2);
  assert.equal(aurea.api4com_talk_seconds, 192);
  assert.equal(aurea.api4com_audited, 1);
  assert.equal(Number(aurea.api4com_average_score), 90);
  assert.equal(aurea.conversations, 1);
  assert.equal(anderley.api4com_calls_made, 1);
  assert.equal(anderley.api4com_average_score, null);
});

test('falha temporária de auditoria reaproveita a transcrição já registrada', async () => {
  let tries = 0;
  let transcripts = 0;
  const processor = new Processor({
    db, api: { downloadRecording: async () => ({ buf: Buffer.from('audio'), type: 'audio/mpeg' }) },
    ai: {
      transcribe: async () => { transcripts++; return longText; },
      audit: async () => { if (++tries === 1) throw new Error('Auditoria falhou: HTTP 503'); return audit; },
    },
    config, log: quiet,
  });
  await processor.ingest([call('r1', '1002', '+5511987654321', { duration: 90, recordUrl: audioUrl, hangupCause: 'NORMAL_CLEARING' })]);
  await processor.processPending();
  let [row] = await query("SELECT status,attempts,last_error,transcript FROM api4com_calls WHERE id='r1'");
  assert.equal(row.status, 'retry');
  assert.match(row.last_error, /503/);
  assert.ok(row.transcript);
  await sql.query("UPDATE api4com_calls SET next_attempt_at=now() WHERE id='r1'");
  await processor.processPending();
  [row] = await query("SELECT status,attempts FROM api4com_calls WHERE id='r1'");
  assert.equal(row.status, 'done');
  assert.equal(row.attempts, 1);
  assert.equal(transcripts, 1);
});

test('worker só confirma o webhook depois de registrar a chamada', async () => {
  let shouldThrow = true;
  const seen = [];
  const processor = {
    async storeCall(call) {
      if (shouldThrow) throw new Error('Falha simulada no banco');
      seen.push(call.id);
      return { sdrName: 'Aurea Azevedo' };
    },
    async finishWebhook() {},
  };
  const server = createServer({ processor, config, log: quiet }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/webhooks/api4com`;
  const send = (secret, eventType = 'channel-hangup') => fetch(endpoint, {
    method: 'POST', headers: { 'X-Api4com-Key': secret },
    body: JSON.stringify({ eventType, id: 'w1', caller: '1001', called: '+5511960001111', startedAt: start, endedAt: end }),
  });
  try {
    assert.equal((await send('errado')).status, 401);
    assert.equal((await send(config.webhookSecret, 'channel-answer')).status, 200);
    assert.equal((await send(config.webhookSecret)).status, 503);
    shouldThrow = false;
    assert.equal((await send(config.webhookSecret)).status, 200);
    assert.deepEqual(seen, ['w1']);
  } finally {
    server.close();
  }
});
