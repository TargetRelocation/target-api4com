# target-api4com

Integração da API4Com com o CRM da Target Relocation.

A cada 10 minutos, o serviço busca na API4Com as ligações dos SDRs. Para cada ligação:

1. Grava a ligação na tabela `api4com_calls` (criada pelo próprio serviço), sem duplicar.
2. Liga ao lead certo pelo telefone (`persons`), dando preferência ao negócio aberto do próprio SDR (`deals`).
3. **Não atendida:** registra uma atividade "Chamada" no lead.
4. **Atendida:** baixa a gravação, transcreve (OpenAI) e:
   - menos de 30 s ou fala curta: registra só a atividade;
   - conversa de verdade: a IA dá a nota (0 a 100) segundo a rubrica da Target e grava em `sdr_call_audits` (aparece em **Placar SDR → Auditor de Ligações IA**), com atividade e resumo no lead.
5. Atualiza o **Placar SDR** do dia (`sdr_daily_logs`): ligações feitas e conversas com o decisor. Nunca diminui o que o SDR marcou à mão (fica o maior valor).

Também aceita o webhook `channel-hangup` da API4Com em `POST /webhooks/api4com?key=<WEBHOOK_SECRET>`, opcional. A varredura já cobre tudo, inclusive ligações feitas pelo discador da API4Com.

O serviço não altera nem apaga dados existentes do CRM: só cria a própria tabela e insere registros novos.

## Variáveis de ambiente (Railway)

| Variável | Obrigatória | O que é |
| --- | --- | --- |
| `DATABASE_URL` | sim | String de conexão do Postgres do Supabase (Supabase → Connect → Session pooler) |
| `API4COM_TOKEN` | sim | Token de acesso da API4Com (painel da API4Com → Token de acesso) |
| `OPENAI_API_KEY` | sim | Pode referenciar a do serviço do site: `${{target-relocation-crm.OPENAI_API_KEY}}` |
| `SDR_MAP` | não | JSON com e-mail (ou ramal) da API4Com → nome do SDR no CRM. Padrão: `{"comercial1@targetrelocation.com.br":"Aurea Azevedo","comercial2@targetrelocation.com.br":"Anderley Nino"}` |
| `WEBHOOK_SECRET` | não | Ativa o webhook. Use um texto aleatório longo |
| `POLL_MINUTES` | não | Intervalo da varredura. Padrão 10 |
| `LOOKBACK_HOURS` | não | Janela de busca. Padrão 24 |
| `MIN_AUDIT_SECONDS` | não | Duração mínima para auditar. Padrão 30 |
| `TRANSCRIBE_MODEL` / `AUDIT_MODEL` | não | Padrão `gpt-4o-transcribe` / `gpt-4o-mini` |

## Rodar e testar

```bash
npm install
npm start                 # precisa das variáveis acima
TEST_DATABASE_URL=postgres://postgres@localhost:5433/crm_test npm test
```

Os testes usam um Postgres local com o recorte das tabelas do CRM (`test/fixture.sql`).

## Acompanhamento

- `GET /health` responde `{"ok":true}`.
- Os logs do Railway mostram cada varredura: ligações recebidas, novas, auditadas, curtas e falhas.
- Ligações com erro ficam em `api4com_calls` com `status = 'retry'` e o motivo em `last_error`. Depois de 5 tentativas, param.
