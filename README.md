# Telefonia API4COM no CRM Target

O serviço recebe ligações encerradas, consulta a API4COM para chamadas ausentes e grava atendimentos, gravações e auditorias no Postgres do CRM. O ElevenLabs Scribe transcreve em português e separa os falantes. A OpenAI aplica a rubrica da Target, incluindo identificação do decisor, mobilidade e vistos, tratamento de objeções e próximo passo acordado.

## Configuração

| Variável | Serviço | Uso |
| --- | --- | --- |
| `DATABASE_URL` | `target-api4com` | Conexão do **Supabase da Target**, com acesso às tabelas do CRM e à migração. Use o session pooler. |
| `API4COM_TOKEN_AUREA` e `API4COM_TOKEN_ANDERLEY` | `target-api4com` | Tokens dos usuários da API4COM. `API4COM_TOKEN` segue disponível para contas que já usam token único. |
| `OPENAI_API_KEY` | `target-api4com` | Chave para auditoria. Pode referenciar a chave do serviço do CRM no Railway. |
| `ELEVENLABS_API_KEY` | `target-api4com` | Chave com acesso a Speech to Text. |
| `SDR_MAP` | `target-api4com` | JSON relacionando os ramais a `Aurea Azevedo` e `Anderley Nino`. Necessário para o webhook, que informa o ramal. Os e-mails padrão continuam válidos para a varredura. |
| `WEBHOOK_SECRET` | `target-api4com` | Segredo aleatório de pelo menos 32 caracteres. |
| `API4COM_WEBHOOK_SECRET` | CRM | Referência à variável `WEBHOOK_SECRET` do worker. |
| `API4COM_WORKER_URL` | CRM | `http://target-api4com.railway.internal:8080` |
| `API4COM_WEBHOOK_URL` | processo de registro | `https://targetrelocation.com.br/api/webhooks/api4com`, sem parâmetros. |
| `API4COM_WEBHOOK_UTC_OFFSET` | `target-api4com` | Offset de datas sem fuso no webhook. Padrão `-03:00`. A varredura mantém o offset recebido da API. |
| `POLL_MINUTES` / `LOOKBACK_HOURS` | `target-api4com` | Padrões 10 minutos e 24 horas. |
| `TRANSCRIBE_MODEL` / `AUDIT_MODEL` | `target-api4com` | Padrões `scribe_v2` e `gpt-4o-mini`. |

Depois que a rota pública e o worker estiverem ativos, execute `node src/register-webhook.js` com os tokens e as duas variáveis de webhook do worker. O comando cria ou atualiza apenas a integração `target-crm` de cada usuário e evita incluir as chaves na saída.

A integração v1.8 entrega `channel-hangup` para chamadas feitas por `POST /calls` com `metadata.gateway = "target-crm"`. Envie `personId` ou `dealId` do CRM no metadata, quando disponíveis. As chamadas feitas no teclado do Webphone chegam pela varredura de cada usuário e são vinculadas pelo telefone quando o contato é inequívoco. A rota recebe apenas eventos autenticados e responde depois de gravar o registro.

No CRM, abra **Placar SDR** para conferir o dia no horário de São Paulo. O painel mostra feitas, atendidas, tempo falado e média das notas das chamadas auditadas. Os registros manuais existentes continuam disponíveis. Em **Auditor de Ligações IA**, abra a transcrição ou o negócio vinculado. O link da gravação fica na atividade de chamada.

## Validação

```sh
npm ci
npm test
npm start
```

Os testes usam um Postgres descartável e provedores simulados, sem credenciais ou ligações reais. O endpoint `GET /health` fica disponível depois da migração. Eventos repetidos não duplicam atividades e auditorias. Gravações atrasadas são reprocessadas com espera entre tentativas.
