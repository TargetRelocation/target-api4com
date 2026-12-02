// Fluxo: ligação chega (varredura ou webhook) -> grava -> se atendida: baixa áudio, transcreve,
// audita com IA, grava auditoria e atividade -> atualiza o placar do dia.
import { isAnswered } from './api4com.js';

export function resolveSdr(call, sdrMap) {
  const keys = [call.email, call.extension].filter(Boolean).map((k) => String(k).toLowerCase().trim());
  for (const k of keys) if (sdrMap[k]) return { sdrName: sdrMap[k], sdrKey: k };
  return null;
}

export function localDay(iso, timezone) {
  const d = iso ? new Date(iso) : new Date();
  // en-CA formata como AAAA-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export class Processor {
  constructor({ db, api, ai, config, log = console }) {
    this.db = db;
    this.api = api;
    this.ai = ai;
    this.config = config;
    this.log = log;
    this.running = false;
  }

  // Grava as ligações novas. Ligações de ramais fora do SDR_MAP são ignoradas.
  async ingest(calls) {
    const touched = new Set();
    let novas = 0;
    for (const call of calls) {
      const sdr = resolveSdr(call, this.config.sdrMap);
      if (!sdr) continue;
      // A gravação pode levar minutos para aparecer: ligação com conversa e sem gravação recente espera a próxima varredura.
      const endedMs = call.endedAt ? Date.parse(call.endedAt) : Date.now();
      if (call.duration > 0 && !call.recordUrl && Date.now() - endedMs < 30 * 60e3) continue;
      const answered = isAnswered(call);
      const inserted = await this.db.upsertCall(call, { ...sdr, answered });
      if (inserted) {
        novas++;
        if (!answered) {
          const lead = await this.db.matchLead(call.called, sdr.sdrName).catch(() => null);
          const row = { started_at: call.startedAt, duration: call.duration, answered: false, hangup_cause: call.hangupCause, called: call.called };
          const activityId = await this.db.insertCallActivity({ call: row, sdrName: sdr.sdrName, lead, audit: null }).catch((e) => {
            this.log.error('[api4com] atividade não registrada', call.id, e.message);
            return null;
          });
          await this.db.markStatus(call.id, 'not_answered', {
            person_id: lead?.personId || null, deal_id: lead?.dealId || null, org_name: lead?.orgName || null,
            activity_id: activityId, processed_at: new Date(),
          });
        }
      }
      touched.add(`${sdr.sdrName}|${localDay(call.startedAt, this.config.timezone)}`);
    }
    for (const t of touched) {
      const [sdrName, day] = t.split('|');
      await this.db.refreshDailyLog(sdrName, day, this.config.timezone);
    }
    return { recebidas: calls.length, novas };
  }

  async processOne(row) {
    if (!row.record_url) throw new Error('Gravação ainda não disponível');
    const lead = await this.db.matchLead(row.called, row.sdr_name);
    const audio = await this.api.downloadRecording(row.record_url);
    const transcript = await this.ai.transcribe(audio);

    // Conversa curta demais: registra a ligação, mas não gasta auditoria.
    if (row.duration < this.config.minAuditSeconds || transcript.length < 80) {
      const activityId = await this.db.insertCallActivity({ call: row, sdrName: row.sdr_name, lead, audit: null });
      await this.db.markStatus(row.id, 'short', {
        transcript, person_id: lead?.personId || null, deal_id: lead?.dealId || null,
        org_name: lead?.orgName || null, activity_id: activityId, falou_com_decisor: false, processed_at: new Date(),
      });
      return 'short';
    }

    const leadContext = lead ? `${lead.personName || ''} — ${lead.orgName || ''} (${lead.dealTitle || 'sem negócio'})` : null;
    const audit = await this.ai.audit({ transcript, sdrName: row.sdr_name, leadContext });
    const company = lead?.orgName || audit.empresa_mencionada || null;
    const auditId = await this.db.insertAudit({ dealId: lead?.dealId || null, sdrName: row.sdr_name, company, transcript, audit });
    const activityId = await this.db.insertCallActivity({ call: row, sdrName: row.sdr_name, lead, audit });
    await this.db.markStatus(row.id, 'done', {
      transcript, audit_json: audit, audit_id: auditId, activity_id: activityId,
      person_id: lead?.personId || null, deal_id: lead?.dealId || null, org_name: company,
      falou_com_decisor: !!audit.falou_com_decisor, processed_at: new Date(),
    });
    await this.db.refreshDailyLog(row.sdr_name, localDay(row.started_at, this.config.timezone), this.config.timezone);
    return 'done';
  }

  async processPending() {
    const rows = await this.db.pendingCalls(10, this.config.maxAttempts);
    const result = { done: 0, short: 0, failed: 0 };
    for (const row of rows) {
      try {
        const r = await this.processOne(row);
        result[r]++;
      } catch (e) {
        result.failed++;
        this.log.error('[api4com] falha ao processar', row.id, e.message);
        await this.db.bumpAttempt(row.id, e.message);
      }
    }
    return result;
  }

  // Varredura periódica: cobre ligações feitas pelo discador da API4Com e webhooks perdidos.
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const since = new Date(Date.now() - this.config.lookbackHours * 3600e3).toISOString();
      const calls = await this.api.listCallsSince(since);
      const ing = await this.ingest(calls);
      const proc = await this.processPending();
      this.log.info('[api4com] varredura', JSON.stringify({ ...ing, ...proc }));
    } catch (e) {
      this.log.error('[api4com] varredura falhou', e.message);
    } finally {
      this.running = false;
    }
  }
}
