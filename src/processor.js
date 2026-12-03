import { isAnswered, recordingUrl } from './api4com.js';

export function resolveSdr(call, sdrMap) {
  const keys = [call.email, call.extension].filter(Boolean).map(key => String(key).toLowerCase().trim());
  for (const key of keys) {
    if (Object.hasOwn(sdrMap, key)) return { sdrName: sdrMap[key], sdrKey: key };
  }
  return null;
}

export function localDay(iso, timezone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(iso ? new Date(iso) : new Date());
}

export class Processor {
  constructor({ db, api, ai, config, log = console }) {
    this.db = db;
    this.api = api;
    this.ai = ai;
    this.config = config;
    this.log = log;
    this.polling = false;
    this.processing = false;
  }

  async storeCall(call) {
    if (String(call.callType || '').toLowerCase() === 'inbound') return null;
    const sdr = resolveSdr(call, this.config.sdrMap);
    if (!sdr) return null;
    const inserted = await this.db.upsertCall({
      ...call, recordUrl: recordingUrl(call.recordUrl, this.config.recordingHosts),
    }, { ...sdr, answered: isAnswered(call) });
    return { ...sdr, inserted, day: localDay(call.startedAt, this.config.timezone) };
  }

  async ingest(calls) {
    const touched = new Map();
    let added = 0;
    for (const call of calls) {
      const result = await this.storeCall(call);
      if (!result) continue;
      if (result.inserted) added++;
      touched.set(`${result.sdrName}|${result.day}`, result);
    }
    for (const { sdrName, day } of touched.values()) {
      await this.db.refreshDailyLog(sdrName, day, this.config.timezone);
    }
    return { recebidas: calls.length, novas: added };
  }

  async finishWebhook(stored) {
    if (!stored) return;
    await this.db.refreshDailyLog(stored.sdrName, stored.day, this.config.timezone);
    await this.processPending();
  }

  async processOne(row) {
    const day = localDay(row.started_at || row.created_at, this.config.timezone);
    const lead = await this.db.matchLead(row);
    let transcript = row.transcript;
    let audit = null;
    let status = 'not_answered';
    if (row.answered) {
      if (transcript === null) {
        if (!row.record_url) throw new Error('Gravação ainda não disponível.');
        const audio = await this.api.downloadRecording(row.record_url);
        transcript = await this.ai.transcribe(audio);
        await this.db.saveTranscript(row, transcript);
      }
      status = 'short';
      if (transcript.trim() && row.duration >= this.config.minAuditSeconds) {
        audit = await this.ai.audit({
          transcript, sdrName: row.sdr_name, leadContext: lead?.orgName || null,
        });
        status = 'done';
      }
    }

    if (await this.db.completeCall(row, { status, lead, transcript, audit, day })) {
      await this.db.refreshDailyLog(row.sdr_name, day, this.config.timezone);
    }
    return status;
  }

  async processPending() {
    if (this.processing) return;
    this.processing = true;
    try {
      for (let count = 0; count < 10; count++) {
        const row = await this.db.claimCall(this.config.maxAttempts);
        if (!row) break;
        try {
          await this.processOne(row);
        } catch (error) {
          this.log.error('[api4com] falha de processamento', error.name);
          // SDK errors podem conter resposta da transcrição. Armazene apenas códigos ou erros próprios.
          const status = Number(error.statusCode);
          const reason = status >= 400 && status <= 599
            ? `Serviço de transcrição: HTTP ${status}`
            : (error.name === 'Error' ? error.message : error.name);
          await this.db.bumpAttempt(row, reason);
        }
      }
    } finally {
      this.processing = false;
    }
  }

  async tick() {
    if (this.polling) return;
    this.polling = true;
    try {
      const since = new Date(Date.now() - this.config.lookbackHours * 3600e3).toISOString();
      const { calls, failures } = await this.api.listCallsSince(since);
      const result = await this.ingest(calls);
      this.log.info('[api4com] varredura', { ...result, contasComFalha: failures });
    } catch (error) {
      this.log.error('[api4com] varredura falhou', error.message);
    } finally {
      this.polling = false;
    }
    await this.processPending();
  }
}
