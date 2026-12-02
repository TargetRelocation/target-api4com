// Acesso ao Postgres do CRM (Supabase). Cria apenas a tabela própria `api4com_calls`;
// nas tabelas existentes só insere/atualiza registros (sdr_call_audits, sdr_daily_logs, activities).
import pg from 'pg';

export const MIGRATION = `
CREATE TABLE IF NOT EXISTS api4com_calls (
  id              text PRIMARY KEY,
  sdr_name        text,
  sdr_key         text,
  called          text,
  started_at      timestamptz,
  ended_at        timestamptz,
  duration        integer NOT NULL DEFAULT 0,
  hangup_cause    text,
  answered        boolean NOT NULL DEFAULT false,
  record_url      text,
  person_id       bigint,
  deal_id         bigint,
  org_name        text,
  status          text NOT NULL DEFAULT 'pending',
  attempts        integer NOT NULL DEFAULT 0,
  last_error      text,
  transcript      text,
  audit_json      jsonb,
  audit_id        bigint,
  activity_id     bigint,
  falou_com_decisor boolean,
  created_at      timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz
);
CREATE INDEX IF NOT EXISTS api4com_calls_status_idx ON api4com_calls (status);
CREATE INDEX IF NOT EXISTS api4com_calls_day_idx ON api4com_calls (sdr_name, started_at);
`;

export function phoneKey(raw) {
  // Últimos 8 dígitos: tolera +55, DDD ausente e o 9 extra do celular.
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 8 ? digits.slice(-8) : null;
}

export class Db {
  constructor(databaseUrl) {
    this.pool = new pg.Pool({
      connectionString: databaseUrl,
      ssl: databaseUrl.includes('localhost') ? false : { rejectUnauthorized: false },
      max: 4,
    });
  }

  async migrate() {
    await this.pool.query(MIGRATION);
  }

  async upsertCall(call, { sdrName, sdrKey, answered }) {
    // Só insere se for nova; webhooks e varredura podem trazer a mesma ligação.
    const r = await this.pool.query(
      `INSERT INTO api4com_calls (id, sdr_name, sdr_key, called, started_at, ended_at, duration, hangup_cause, answered, record_url, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET
         record_url = COALESCE(EXCLUDED.record_url, api4com_calls.record_url),
         duration = GREATEST(api4com_calls.duration, EXCLUDED.duration),
         answered = api4com_calls.answered OR EXCLUDED.answered,
         status = CASE WHEN api4com_calls.status = 'not_answered' AND EXCLUDED.answered
                       THEN 'pending' ELSE api4com_calls.status END
       RETURNING (xmax = 0) AS inserted`,
      [call.id, sdrName, sdrKey, call.called, call.startedAt, call.endedAt, call.duration,
        call.hangupCause, answered, call.recordUrl, answered ? 'pending' : 'not_answered'],
    );
    return r.rows[0]?.inserted;
  }

  async pendingCalls(limit = 10, maxAttempts = 5) {
    const r = await this.pool.query(
      `SELECT * FROM api4com_calls
        WHERE status IN ('pending','retry') AND attempts < $2
        ORDER BY started_at ASC LIMIT $1`,
      [limit, maxAttempts],
    );
    return r.rows;
  }

  async markStatus(id, status, fields = {}) {
    const sets = ['status = $2'];
    const vals = [id, status];
    for (const [k, v] of Object.entries(fields)) {
      vals.push(k === 'audit_json' && v != null ? JSON.stringify(v) : v);
      sets.push(`${k} = $${vals.length}`);
    }
    await this.pool.query(`UPDATE api4com_calls SET ${sets.join(', ')} WHERE id = $1`, vals);
  }

  async bumpAttempt(id, error) {
    await this.pool.query(
      `UPDATE api4com_calls SET attempts = attempts + 1, last_error = $2, status = 'retry' WHERE id = $1`,
      [id, String(error).slice(0, 500)],
    );
  }

  async matchLead(called, sdrName) {
    const key = phoneKey(called);
    if (!key) return null;
    const p = await this.pool.query(
      `SELECT id, name, org_id, org_name FROM persons
        WHERE right(regexp_replace(coalesce(primary_phone,''), '\\D', '', 'g'), 8) = $1
           OR coalesce(phones_json,'') LIKE '%' || $1 || '"%'
        ORDER BY update_time DESC NULLS LAST LIMIT 1`,
      [key],
    );
    const person = p.rows[0];
    if (!person) return null;
    const d = await this.pool.query(
      `SELECT id, title, org_name, owner_name FROM deals
        WHERE person_id = $1
        ORDER BY (owner_name = $2) DESC, (status = 'open') DESC, update_time DESC NULLS LAST
        LIMIT 1`,
      [person.id, sdrName],
    );
    const deal = d.rows[0] || null;
    return {
      personId: person.id,
      personName: person.name,
      orgId: person.org_id,
      orgName: deal?.org_name || person.org_name || null,
      dealId: deal?.id || null,
      dealTitle: deal?.title || null,
    };
  }

  async insertAudit({ dealId, sdrName, company, transcript, audit }) {
    const r = await this.pool.query(
      `INSERT INTO sdr_call_audits
         (deal_id, sdr_name, lead_company, transcript_or_notes, score, strengths, improvements,
          recommended_next_step, objections_detected_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [dealId, sdrName, company, transcript, audit.nota_total, audit.pontos_fortes, audit.melhorias,
        audit.proximo_passo, JSON.stringify(audit.objecoes || [])],
    );
    return r.rows[0].id;
  }

  async insertCallActivity({ call, sdrName, lead, audit }) {
    const started = call.started_at ? new Date(call.started_at) : new Date();
    const isoDate = started.toISOString().slice(0, 10);
    const mins = Math.floor((call.duration || 0) / 60);
    const secs = String((call.duration || 0) % 60).padStart(2, '0');
    const note = audit
      ? `Ligação API4Com (${mins}:${secs}). Nota IA: ${audit.nota_total}/100. ${audit.resumo || ''}` +
        (audit.proximo_passo ? `\nPróximo passo: ${audit.proximo_passo}` : '')
      : `Ligação API4Com (${mins}:${secs}). ${call.answered ? 'Atendida' : 'Não atendida'} (${call.hangup_cause || 'sem motivo'}).`;
    const r = await this.pool.query(
      `INSERT INTO activities (subject, type, type_name, done, due_date, duration, marked_as_done_time,
                               deal_id, deal_title, person_id, person_name, org_id, org_name,
                               owner_name, note, add_time, update_time)
       VALUES ($1,'call','Chamada',1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$4,$4) RETURNING id`,
      [`Ligação API4Com — ${lead?.personName || call.called}`, isoDate, `${mins}:${secs}`,
        started.toISOString().replace('T', ' ').slice(0, 19),
        lead?.dealId || null, lead?.dealTitle || null, lead?.personId || null, lead?.personName || null,
        lead?.orgId || null, lead?.orgName || null, sdrName, note],
    );
    return r.rows[0].id;
  }

  async refreshDailyLog(sdrName, day, timezone) {
    // Conta as ligações do dia vindas da API4Com e nunca reduz o que o SDR já marcou à mão.
    const c = await this.pool.query(
      `SELECT count(*)::int AS calls,
              count(*) FILTER (WHERE falou_com_decisor)::int AS conversas
         FROM api4com_calls
        WHERE sdr_name = $1 AND (started_at AT TIME ZONE $3)::date = $2::date`,
      [sdrName, day, timezone],
    );
    const { calls, conversas } = c.rows[0];
    await this.pool.query(
      `INSERT INTO sdr_daily_logs (log_date, sdr_name, calls_made, conversations, meetings_booked,
                                   linkedin_invites, linkedin_comments, emails_sent, profile_views_processed, notes)
       VALUES ($1,$2,$3,$4,0,0,0,0,0,'Contagem automática API4Com')
       ON CONFLICT (log_date, sdr_name) DO UPDATE SET
         calls_made = GREATEST(sdr_daily_logs.calls_made, EXCLUDED.calls_made),
         conversations = GREATEST(sdr_daily_logs.conversations, EXCLUDED.conversations),
         updated_at = now()`,
      [day, sdrName, calls, conversas],
    );
    return { calls, conversas };
  }

  async close() {
    await this.pool.end();
  }
}
