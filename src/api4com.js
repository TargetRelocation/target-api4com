// Cliente da API4Com: lista de chamadas (GET /calls) e normalização do webhook channel-hangup.

function timestamp(value, offset) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const iso = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)
    ? value.replace(' ', 'T') + offset
    : value;
  const milliseconds = Date.parse(iso);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}

export function recordingUrl(value, hosts = ['listener.api4com.com']) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.includes(url.hostname)
      ? url.href : null;
  } catch {
    return null;
  }
}

export function normalizeCall(raw, { utcOffset = '-03:00' } = {}) {
  if (!raw || !['string', 'number'].includes(typeof raw.id) || !String(raw.id).trim() || String(raw.id).length > 128) return null;
  const metadata = raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {};
  const duration = Math.max(0, Math.min(86400, Math.floor(Number(raw.duration) || 0)));
  const hangupCause = String(raw.hangup_cause || raw.hangupCause || '').toUpperCase().slice(0, 50);
  const startedAt = timestamp(raw.started_at || raw.startedAt, utcOffset);
  const endedAt = timestamp(raw.ended_at || raw.endedAt, utcOffset);
  if (!startedAt || (!endedAt && !hangupCause)) return null;
  return {
    id: String(raw.id),
    email: String(raw.email || metadata.email || '').toLowerCase().trim() || null,
    extension: raw.from != null ? String(raw.from) : raw.caller != null ? String(raw.caller) : null,
    called: raw.to != null ? String(raw.to) : raw.called != null ? String(raw.called) : null,
    startedAt,
    endedAt,
    answeredAt: timestamp(raw.answered_at || raw.answeredAt, utcOffset),
    duration,
    hangupCause: hangupCause || null,
    recordUrl: raw.record_url || raw.recordUrl || null,
    callType: raw.call_type || raw.direction || null,
    metadata,
  };
}

const notAnswered = new Set([
  'NO_ANSWER', 'USER_BUSY', 'NUMBER_CHANGED', 'UNALLOCATED_NUMBER', 'ORIGINATOR_CANCEL', 'ALLOTTED_TIMEOUT',
]);

export function isAnswered(call) {
  if (notAnswered.has(call.hangupCause)) return false;
  return Boolean(call.answeredAt) || (call.duration > 0 &&
    (call.hangupCause === 'NORMAL_CLEARING' || (!call.hangupCause && Boolean(call.recordUrl))));
}

export class Api4ComClient {
  constructor({ tokens, base, recordingHosts, utcOffset, fetchImpl = fetch }) {
    this.tokens = tokens;
    this.base = base.replace(/\/$/, '');
    this.recordingHosts = recordingHosts;
    this.utcOffset = utcOffset;
    this.fetch = fetchImpl;
  }

  async listCallsSince(sinceIso) {
    const results = await Promise.allSettled(this.tokens.map(token => this.listForToken(token, sinceIso)));
    if (results.every(result => result.status === 'rejected') && results.length) throw results[0].reason;
    return {
      calls: results.flatMap(result => result.status === 'fulfilled' ? result.value : []),
      failures: results.filter(result => result.status === 'rejected').length,
    };
  }

  async listForToken(token, sinceIso, maxPages = 20) {
    const out = [];
    for (let page = 1; page <= maxPages; page++) {
      const filter = {
        where: { started_at: { gte: sinceIso } },
        order: 'started_at ASC',
        limit: 100,
      };
      const url = `${this.base}/calls?page=${page}&filter=${encodeURIComponent(JSON.stringify(filter))}`;
      const res = await this.fetch(url, {
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        throw new Error(`API4Com GET /calls falhou: HTTP ${res.status}`);
      }
      const json = await res.json();
      const items = Array.isArray(json) ? json : json.data || [];
      for (const raw of items) {
        const c = normalizeCall(raw, { utcOffset: this.utcOffset });
        if (c) out.push(c);
      }
      const next = json?.meta?.nextPage;
      if (!next || items.length === 0) break;
    }
    return out;
  }

  async downloadRecording(value) {
    const url = recordingUrl(value, this.recordingHosts);
    if (!url) throw new Error('Endereço da gravação fora dos domínios autorizados.');
    const res = await this.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Download da gravação falhou: HTTP ${res.status}`);
    const type = (res.headers.get('content-type') || 'audio/mpeg').split(';')[0].trim();
    if (!type.startsWith('audio/') && type !== 'application/octet-stream') {
      throw new Error('O provedor não retornou um arquivo de áudio.');
    }
    if (!res.body) throw new Error('Gravação ainda não disponível.');
    const limit = 50 * 1024 * 1024;
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      if (size > limit) throw new Error('Gravação maior que 50 MB.');
      chunks.push(Buffer.from(chunk));
    }
    if (!size) throw new Error('Gravação ainda não disponível.');
    return { buf: Buffer.concat(chunks, size), type };
  }
}
