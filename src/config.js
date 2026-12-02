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
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[String(k).toLowerCase().trim()] = v;
    return out;
  } catch {
    throw new Error('SDR_MAP precisa ser um JSON válido, ex.: {"comercial1@...":"Aurea Azevedo"}');
  }
}

export function loadConfig() {
  return {
    port: Number(process.env.PORT || 8080),
    databaseUrl: required('DATABASE_URL'),
    api4comToken: required('API4COM_TOKEN'),
    api4comBase: process.env.API4COM_BASE_URL || 'https://api.api4com.com/api/v1',
    openaiKey: required('OPENAI_API_KEY'),
    transcribeModel: process.env.TRANSCRIBE_MODEL || 'gpt-4o-transcribe',
    auditModel: process.env.AUDIT_MODEL || 'gpt-4o-mini',
    webhookSecret: process.env.WEBHOOK_SECRET || '',
    pollMinutes: Number(process.env.POLL_MINUTES || 10),
    lookbackHours: Number(process.env.LOOKBACK_HOURS || 24),
    minAuditSeconds: Number(process.env.MIN_AUDIT_SECONDS || 30),
    maxAttempts: Number(process.env.MAX_ATTEMPTS || 5),
    timezone: process.env.TZ_SDR || 'America/Sao_Paulo',
    sdrMap: parseSdrMap(process.env.SDR_MAP),
  };
}

export { parseSdrMap };
