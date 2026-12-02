// Transcrição e auditoria das ligações com a API da OpenAI (a chave já existe no projeto).

const RUBRIC = `Você audita ligações de prospecção B2B da Target Relocation, consultoria de imigração corporativa,
vistos e relocation para multinacionais. O SDR liga para RH, Global Mobility, Jurídico ou Compras.
Objetivo da ligação: marcar uma reunião com o decisor.

Dê notas inteiras por critério (o máximo de cada um está entre parênteses):
- decisor (20): falou com a pessoa certa (RH, mobilidade global, jurídico ou compras)?
- abertura (15): se apresentou e disse o motivo do contato nos primeiros 30 segundos?
- descoberta (20): perguntou sobre expatriados, projetos, vistos, volume, fornecedor atual?
- objecoes (15): respondeu às objeções em vez de desistir? Se não houve objeção, dê a nota pela condução.
- proximo_passo (30): saiu com reunião marcada, envio de material ou data de retorno combinada?
nota_total = soma dos critérios (0 a 100).

Regras: baseie-se só no que está na transcrição. Não invente dados. Escreva em português do Brasil, frases curtas.
Nunca sugira dizer ao cliente que o processo migratório é simples, rápido ou garantido.`;

const SCHEMA = {
  name: 'auditoria_ligacao',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: [
      'nota_total', 'notas', 'falou_com_decisor', 'resumo', 'pontos_fortes', 'melhorias',
      'proximo_passo', 'data_retorno', 'interesse', 'objecoes', 'empresa_mencionada',
    ],
    properties: {
      nota_total: { type: 'integer' },
      notas: {
        type: 'object',
        additionalProperties: false,
        required: ['decisor', 'abertura', 'descoberta', 'objecoes', 'proximo_passo'],
        properties: {
          decisor: { type: 'integer' },
          abertura: { type: 'integer' },
          descoberta: { type: 'integer' },
          objecoes: { type: 'integer' },
          proximo_passo: { type: 'integer' },
        },
      },
      falou_com_decisor: { type: 'boolean' },
      resumo: { type: 'string' },
      pontos_fortes: { type: 'string' },
      melhorias: { type: 'string' },
      proximo_passo: { type: ['string', 'null'] },
      data_retorno: { type: ['string', 'null'], description: 'AAAA-MM-DD ou null' },
      interesse: { type: 'string', enum: ['alto', 'medio', 'baixo', 'nenhum'] },
      objecoes: { type: 'array', items: { type: 'string' } },
      empresa_mencionada: { type: ['string', 'null'] },
    },
  },
};

export class OpenAIClient {
  constructor({ key, transcribeModel, auditModel, fetchImpl = fetch }) {
    this.key = key;
    this.transcribeModel = transcribeModel;
    this.auditModel = auditModel;
    this.fetch = fetchImpl;
  }

  async transcribe({ buf, type }) {
    const ext = type.includes('wav') ? 'wav' : type.includes('ogg') ? 'ogg' : 'mp3';
    const form = new FormData();
    form.append('file', new Blob([buf], { type }), `ligacao.${ext}`);
    form.append('model', this.transcribeModel);
    form.append('language', 'pt');
    form.append('response_format', 'json');
    const res = await this.fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.key}` },
      body: form,
    });
    if (!res.ok) throw new Error(`Transcrição falhou: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    return (json.text || '').trim();
  }

  async audit({ transcript, sdrName, leadContext }) {
    const user = `SDR: ${sdrName}\nLead no CRM: ${leadContext || 'não identificado'}\n\nTranscrição:\n${transcript}`;
    const res = await this.fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.auditModel,
        temperature: 0.2,
        messages: [
          { role: 'system', content: RUBRIC },
          { role: 'user', content: user },
        ],
        response_format: { type: 'json_schema', json_schema: SCHEMA },
      }),
    });
    if (!res.ok) throw new Error(`Auditoria falhou: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    return sanitizeAudit(JSON.parse(json.choices[0].message.content));
  }
}

// Garante limites mesmo se o modelo errar a soma.
export function sanitizeAudit(a) {
  const caps = { decisor: 20, abertura: 15, descoberta: 20, objecoes: 15, proximo_passo: 30 };
  const notas = {};
  let total = 0;
  for (const [k, max] of Object.entries(caps)) {
    const v = Math.max(0, Math.min(max, Math.round(Number(a?.notas?.[k]) || 0)));
    notas[k] = v;
    total += v;
  }
  const dr = typeof a?.data_retorno === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a.data_retorno) ? a.data_retorno : null;
  return { ...a, notas, nota_total: total, data_retorno: dr, objecoes: Array.isArray(a?.objecoes) ? a.objecoes : [] };
}
