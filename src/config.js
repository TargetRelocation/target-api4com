// Configuração lida das variáveis de ambiente do Railway.

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Variável de ambiente obrigatória ausente: ${name}`);
  return v;
}

function parseSdrMap(raw) {
  // Formato: JSON {"email-ou-ramal": "Nome no CRM", ...}
  const fallback = {
    'comercial1@targetrelocation.com.br': 'Aurea Azevedo',
    'comercial2@targetrelocation.com.br': 'Anderley Nino',
  };
  if (!raw) return fallback;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error();
    const out = Object.assign(Object.create(null), fallback);
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== 'string' || !k.trim()) throw new Error();
      const name = v.normalize('NFD').replace(/\p{M}/gu, '').trim();
      if (!Object.values(fallback).includes(name)) throw new Error();
      out[k.toLowerCase().trim()] = name;
    }
    return out;
  } catch {
    throw new Error('SDR_MAP precisa ser um JSON válido, ex.: {"comercial1@...":"Aurea Azevedo"}');
  }
}

export function api4comTokens() {
  return [...new Set([
    process.env.API4COM_TOKEN_AUREA, process.env.API4COM_TOKEN_ANDERLEY, process.env.API4COM_TOKEN,
  ].map(token => token?.trim()).filter(Boolean))];
}

export function loadConfig() {
  const webhookSecret = process.env.WEBHOOK_SECRET?.trim() || '';
  const apiTokens = api4comTokens();
  if (webhookSecret && webhookSecret.length < 32) throw new Error('WEBHOOK_SECRET deve ter pelo menos 32 caracteres.');
  if (!apiTokens.length && !webhookSecret) throw new Error('Configure os tokens API4Com ou o segredo do webhook.');
  return {
    port: Number(process.env.PORT || 8080),
    databaseUrl: required('DATABASE_URL'),
    apiTokens,
    api4comBase: process.env.API4COM_BASE_URL || 'https://api.api4com.com/api/v1',
    openaiKey: required('OPENAI_API_KEY'),
    elevenLabsKey: required('ELEVENLABS_API_KEY'),
    transcribeModel: process.env.TRANSCRIBE_MODEL || 'scribe_v2',
    auditModel: process.env.AUDIT_MODEL || 'gpt-4o-mini',
    webhookSecret,
    webhookUtcOffset: process.env.API4COM_WEBHOOK_UTC_OFFSET || '-03:00',
    recordingHosts: (process.env.API4COM_RECORDING_HOSTS || 'listener.api4com.com').split(',').map(host => host.trim().toLowerCase()),
    pollMinutes: Number(process.env.POLL_MINUTES || 10),
    lookbackHours: Number(process.env.LOOKBACK_HOURS || 24),
    minAuditSeconds: Number(process.env.MIN_AUDIT_SECONDS ?? 0),
    maxAttempts: Number(process.env.MAX_ATTEMPTS || 5),
    timezone: process.env.TZ_SDR || 'America/Sao_Paulo',
    sdrMap: parseSdrMap(process.env.SDR_MAP),
  };
}

export { parseSdrMap };
