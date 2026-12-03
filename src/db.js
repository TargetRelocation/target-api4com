import pg from 'pg';
import { randomUUID } from 'node:crypto';

export const MIGRATION = `
CREATE TABLE IF NOT EXISTS public.api4com_calls (
  id text PRIMARY KEY, sdr_name text, sdr_key text, called text,
  started_at timestamptz, ended_at timestamptz, duration integer NOT NULL DEFAULT 0,
  hangup_cause text, answered boolean NOT NULL DEFAULT false, record_url text,
  person_id bigint, deal_id bigint, org_name text, status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0, last_error text, transcript text, audit_json jsonb,
  audit_id bigint, activity_id bigint, falou_com_decisor boolean,
  created_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz
);
ALTER TABLE public.api4com_calls
  ADD COLUMN IF NOT EXISTS source_person_id bigint,
  ADD COLUMN IF NOT EXISTS source_deal_id bigint,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS lease_token uuid,
  ADD COLUMN IF NOT EXISTS lease_until timestamptz;
ALTER TABLE public.api4com_calls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api4com_calls FROM PUBLIC, anon, authenticated;
CREATE INDEX IF NOT EXISTS api4com_calls_status_idx ON public.api4com_calls (status);
CREATE INDEX IF NOT EXISTS api4com_calls_day_idx ON public.api4com_calls (sdr_name, started_at);
ALTER TABLE public.sdr_daily_logs
  ADD COLUMN IF NOT EXISTS api4com_calls_made integer,
  ADD COLUMN IF NOT EXISTS api4com_answered integer,
  ADD COLUMN IF NOT EXISTS api4com_talk_seconds integer,
  ADD COLUMN IF NOT EXISTS api4com_audited integer,
  ADD COLUMN IF NOT EXISTS api4com_average_score numeric(5,2);
NOTIFY pgrst, 'reload schema';
`;

export function phoneKey(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 8 ? digits.slice(-8) : null;
}

function crmId(value) {
  const text = String(value ?? '');
  return /^[1-9]\d{0,17}$/.test(text) ? text : null;
}

export class Db {
  constructor(databaseUrl) {
    this.pool = new pg.Pool({
      connectionString: databaseUrl,
      ssl: databaseUrl.includes('localhost') || databaseUrl.includes('127.0.0.1') ? false : { rejectUnauthorized: false },
      max: 4,
    });
  }

  async migrate() {
    await this.pool.query(MIGRATION);
  }

  async transaction(work) {
    const cn = await this.pool.connect();
    try {
      await cn.query('BEGIN');
      const result = await work(cn);
      await cn.query('COMMIT');
      return result;
    } catch (error) {
      await cn.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      cn.release();
    }
  }

  async upsertCall(call, { sdrName, sdrKey, answered }) {
    const r = await this.pool.query(
      `INSERT INTO public.api4com_calls AS calls
        (id, sdr_name, sdr_key, called, started_at, ended_at, duration, hangup_cause,
         answered, record_url, source_person_id, source_deal_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (id) DO UPDATE SET
         record_url = COALESCE(EXCLUDED.record_url, calls.record_url),
         duration = GREATEST(calls.duration, EXCLUDED.duration),
         ended_at = COALESCE(EXCLUDED.ended_at, calls.ended_at),
         hangup_cause = COALESCE(EXCLUDED.hangup_cause, calls.hangup_cause),
         answered = calls.answered OR EXCLUDED.answered,
         source_person_id = COALESCE(EXCLUDED.source_person_id, calls.source_person_id),
         source_deal_id = COALESCE(EXCLUDED.source_deal_id, calls.source_deal_id),
         attempts = CASE WHEN calls.status = 'not_answered' AND EXCLUDED.answered THEN 0 ELSE calls.attempts END,
         status = CASE WHEN calls.status = 'not_answered' AND EXCLUDED.answered THEN 'pending' ELSE calls.status END
       RETURNING (xmax = 0) AS inserted`,
      [call.id, sdrName, sdrKey, call.called, call.startedAt, call.endedAt, call.duration,
        call.hangupCause, answered, call.recordUrl, crmId(call.metadata.personId ?? call.metadata.clienteId),
        crmId(call.metadata.dealId)],
    );
    return r.rows[0]?.inserted;
  }

  async claimCall(maxAttempts) {
    const { rows } = await this.pool.query(
      `WITH candidate AS (
        SELECT id FROM public.api4com_calls
        WHERE attempts < $1 AND (
          (status IN ('pending','retry') AND next_attempt_at <= now())
          OR (status = 'processing' AND lease_until <= now())
          OR (status = 'not_answered' AND processed_at IS NULL)
        )
        ORDER BY started_at ASC NULLS LAST, id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE public.api4com_calls c SET
        status = 'processing', lease_token = $2, lease_until = now() + interval '5 minutes'
      FROM candidate WHERE c.id = candidate.id RETURNING c.*`,
      [maxAttempts, randomUUID()],
    );
    return rows[0] || null;
  }

  async saveTranscript(row, transcript) {
    await this.pool.query(
      'UPDATE public.api4com_calls SET transcript = $3 WHERE id = $1 AND lease_token = $2',
      [row.id, row.lease_token, transcript],
    );
  }

  async bumpAttempt(row, error) {
    await this.pool.query(
      `UPDATE public.api4com_calls SET attempts = attempts + 1, last_error = $3, status = 'retry',
        lease_token = NULL, lease_until = NULL,
        next_attempt_at = now() + interval '1 minute' * (1 << LEAST(attempts, 4))
        WHERE id = $1 AND lease_token = $2`,
      [row.id, row.lease_token, String(error).slice(0, 500)],
    );
  }

  async matchLead(row) {
    const { called, sdr_name: sdrName, source_person_id: sourcePerson, source_deal_id: sourceDeal } = row;
    let person = null;
    let deal = null;
    if (sourceDeal) {
      const { rows } = await this.pool.query(
        'SELECT id, title, org_name, person_id FROM public.deals WHERE id = $1 AND ($2::bigint IS NULL OR person_id = $2)',
        [sourceDeal, sourcePerson],
      );
      deal = rows[0] || null;
    }
    const personId = deal?.person_id || sourcePerson;
    if (personId) {
      const { rows } = await this.pool.query(
        'SELECT id, name, org_id, org_name FROM public.persons WHERE id = $1', [personId],
      );
      person = rows[0] || null;
    }

    if (!person && !deal) {
      const key = phoneKey(called);
      if (!key) return null;
      const digits = String(called).replace(/\D/g, '');
      const national = digits.length >= 12 && digits.startsWith('55') ? digits.slice(2) : digits;
      const { rows } = await this.pool.query(
        `SELECT id, name, org_id, org_name,
                right(regexp_replace(coalesce(primary_phone,''), '\\D', '', 'g'), length($2)) = $2 AS exact
         FROM public.persons
         WHERE right(regexp_replace(coalesce(primary_phone,''), '\\D', '', 'g'), 8) = $1
            OR coalesce(phones_json::text, '') LIKE '%' || $1 || '"%'
         ORDER BY exact DESC, id LIMIT 2`,
        [key, national],
      );
      if (rows.length === 1 || (rows[0]?.exact && !rows[1]?.exact)) person = rows[0];
    }
    if (person && !deal) {
      const { rows } = await this.pool.query(
        `SELECT id, title, org_name FROM public.deals WHERE person_id = $1
         ORDER BY (status = 'open' AND owner_name = $2) DESC NULLS LAST,
                  (status = 'open') DESC NULLS LAST, update_time DESC NULLS LAST LIMIT 1`,
        [person.id, sdrName],
      );
      deal = rows[0] || null;
    }
    if (!person && !deal) return null;
    return {
      personId: person?.id || null, personName: person?.name || null,
      orgId: person?.org_id || null, orgName: deal?.org_name || person?.org_name || null,
      dealId: deal?.id || null, dealTitle: deal?.title || null,
    };
  }

  async completeCall(row, { status, lead, transcript, audit, day }) {
    return this.transaction(async cn => {
      const { rows: [current] } = await cn.query(
        'SELECT * FROM public.api4com_calls WHERE id = $1 AND lease_token = $2 FOR UPDATE',
        [row.id, row.lease_token],
      );
      if (!current) return false;
      if (!row.answered && current.answered) {
        await cn.query(
          "UPDATE public.api4com_calls SET status = 'pending', lease_token = NULL, lease_until = NULL WHERE id = $1",
          [row.id],
        );
        return false;
      }
      const company = lead?.orgName || audit?.empresa_mencionada || null;
      let auditId = null;
      if (audit) {
        const { rows } = await cn.query(
          `INSERT INTO public.sdr_call_audits
           (deal_id, sdr_name, lead_company, transcript_or_notes, score, strengths, improvements,
            recommended_next_step, objections_detected_json)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [lead?.dealId || null, row.sdr_name, company, transcript, audit.nota_total, audit.pontos_fortes,
            audit.melhorias, audit.proximo_passo, JSON.stringify(audit.objecoes || [])],
        );
        auditId = rows[0].id;
      }
      const activityId = await this.saveActivity(cn, current, lead, audit, day);
      await cn.query(
        `UPDATE public.api4com_calls SET status = $2, transcript = $3, audit_json = $4, audit_id = $5,
         activity_id = $6, person_id = $7, deal_id = $8, org_name = $9, falou_com_decisor = $10,
         processed_at = now(), lease_token = NULL, lease_until = NULL, last_error = NULL WHERE id = $1`,
        [row.id, status, transcript, audit ? JSON.stringify(audit) : null, auditId, activityId,
          lead?.personId || null, lead?.dealId || null, company, Boolean(audit?.falou_com_decisor)],
      );
      return true;
    });
  }

  async saveActivity(cn, call, lead, audit, day) {
    const minutes = Math.floor(call.duration / 60);
    const seconds = String(call.duration % 60).padStart(2, '0');
    const duration = `${minutes}:${seconds}`;
    const at = new Date(call.ended_at || call.started_at || call.created_at).toISOString();
    const note = [
      `API4COM · ${call.answered ? 'Atendida' : 'Não atendida'} · ${call.hangup_cause || 'Sem código'} · ${duration}`,
      call.answered && call.record_url ? `Gravação: ${call.record_url}` : '',
      audit ? `Nota IA: ${audit.nota_total}/100. ${audit.resumo || ''}` : '',
      audit?.proximo_passo ? `Próximo passo: ${audit.proximo_passo}` : '',
    ].filter(Boolean).join('\n');
    if (call.activity_id) {
      const { rows } = await cn.query(
        'UPDATE public.activities SET duration = $2, note = $3, update_time = $4 WHERE id = $1 RETURNING id',
        [call.activity_id, duration, note, at],
      );
      if (rows[0]) return rows[0].id;
    }
    const { rows } = await cn.query(
      `INSERT INTO public.activities
        (subject, type, type_name, done, due_date, duration, marked_as_done_time,
         deal_id, deal_title, person_id, person_name, org_id, org_name, owner_name, note, add_time, update_time)
       VALUES ($1,'call','Chamada',1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$4,$4) RETURNING id`,
      [`Ligação API4COM — ${lead?.personName || call.called || 'Lead não identificado'}`, day, duration, at,
        lead?.dealId || null, lead?.dealTitle || null, lead?.personId || null, lead?.personName || null,
        lead?.orgId || null, lead?.orgName || null, call.sdr_name, note],
    );
    return rows[0].id;
  }

  async refreshDailyLog(sdrName, day, timezone) {
    await this.transaction(async cn => {
      await cn.query("SELECT pg_advisory_xact_lock(hashtext('api4com:' || $1 || ':' || $2))", [sdrName, day]);
      await cn.query(
        `WITH counts AS (
           SELECT count(*)::int AS calls, count(*) FILTER (WHERE answered)::int AS answered,
             COALESCE(sum(duration) FILTER (WHERE answered), 0)::int AS talk,
             count(*) FILTER (WHERE audit_id IS NOT NULL)::int AS audited,
             round(avg(CASE WHEN audit_id IS NOT NULL AND jsonb_typeof(audit_json->'nota_total') = 'number'
                            THEN (audit_json->>'nota_total')::numeric END), 2) AS average,
             count(*) FILTER (WHERE falou_com_decisor)::int AS conversations
           FROM public.api4com_calls WHERE sdr_name = $1
             AND started_at >= ($2::date::timestamp AT TIME ZONE $3)
             AND started_at < (($2::date + 1)::timestamp AT TIME ZONE $3)
         )
         INSERT INTO public.sdr_daily_logs AS logs
           (log_date, sdr_name, calls_made, conversations, meetings_booked, linkedin_invites,
            linkedin_comments, emails_sent, profile_views_processed,
            api4com_calls_made, api4com_answered, api4com_talk_seconds, api4com_audited, api4com_average_score)
         SELECT $2,$1,calls,conversations,0,0,0,0,0,calls,answered,talk,audited,average FROM counts
         ON CONFLICT (log_date, sdr_name) DO UPDATE SET
           calls_made = GREATEST(logs.calls_made, EXCLUDED.calls_made),
           conversations = GREATEST(logs.conversations, EXCLUDED.conversations),
           api4com_calls_made = EXCLUDED.api4com_calls_made, api4com_answered = EXCLUDED.api4com_answered,
           api4com_talk_seconds = EXCLUDED.api4com_talk_seconds, api4com_audited = EXCLUDED.api4com_audited,
           api4com_average_score = EXCLUDED.api4com_average_score, updated_at = now()`,
        [sdrName, day, timezone],
      );
    });
  }

  async close() {
    await this.pool.end();
  }
}
