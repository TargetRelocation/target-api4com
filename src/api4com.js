// Cliente da API4Com: lista de chamadas (GET /calls) e normalização do webhook channel-hangup.

export function normalizeCall(raw) {
  // Aceita tanto o formato da listagem (snake_case) quanto o do webhook (camelCase).
  if (!raw || raw.id == null) return null;
  const duration = Number(raw.duration ?? 0) || 0;
  return {
    id: String(raw.id),
    email: (raw.email || raw.metadata?.email || '').toLowerCase().trim() || null,
    extension: raw.from != null ? String(raw.from) : raw.caller != null ? String(raw.caller) : null,
    called: raw.to != null ? String(raw.to) : raw.called != null ? String(raw.called) : null,
    startedAt: raw.started_at || raw.startedAt || null,
    endedAt: raw.ended_at || raw.endedAt || null,
    answeredAt: raw.answeredAt || null,
    duration,
    hangupCause: raw.hangup_cause || raw.hangupCause || null,
    recordUrl: raw.record_url || raw.recordUrl || null,
    callType: raw.call_type || raw.direction || null,
    metadata: raw.metadata || {},
  };
}

export function isAnswered(call) {
  // Atendida = teve tempo de conversa e (gravação ou horário de atendimento).
  return call.duration > 0 && (!!call.recordUrl || !!call.answeredAt);
}

export class Api4ComClient {
  constructor({ token, base, fetchImpl = fetch }) {
    this.token = token;
    this.base = base.replace(/\/$/, '');
    this.fetch = fetchImpl;
  }

  async listCallsSince(sinceIso, { maxPages = 20 } = {}) {
    const out = [];
    for (let page = 1; page <= maxPages; page++) {
      const filter = {
        where: { started_at: { gte: sinceIso } },
        order: 'started_at ASC',
        limit: 100,
      };
      const url = `${this.base}/calls?page=${page}&filter=${encodeURIComponent(JSON.stringify(filter))}`;
      const res = await this.fetch(url, {
        headers: { Authorization: this.token, 'Content-Type': 'application/json' },
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`API4Com GET /calls falhou: HTTP ${res.status} ${body.slice(0, 200)}`);
      }
      const json = await res.json();
      const items = Array.isArray(json) ? json : json.data || [];
      for (const raw of items) {
        const c = normalizeCall(raw);
        if (c) out.push(c);
      }
      const next = json?.meta?.nextPage;
      if (!next || items.length === 0) break;
    }
    return out;
  }

  async downloadRecording(url) {
    const res = await this.fetch(url);
    if (!res.ok) throw new Error(`Download da gravação falhou: HTTP ${res.status}`);
    const type = res.headers.get('content-type') || 'audio/mpeg';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1000) throw new Error('Gravação vazia ou ainda não disponível');
    return { buf, type };
  }
}
