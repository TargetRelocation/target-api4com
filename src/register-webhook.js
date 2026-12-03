import { api4comTokens } from './config.js';

const gateway = 'target-crm';
const base = (process.env.API4COM_BASE_URL || 'https://api.api4com.com/api/v1').replace(/\/$/, '');
const tokens = api4comTokens();
const secret = process.env.WEBHOOK_SECRET || '';
const configuredUrl = process.env.API4COM_WEBHOOK_URL;
if (!tokens.length || secret.length < 32 || !configuredUrl) {
  throw new Error('Informe os tokens da API4COM, WEBHOOK_SECRET e API4COM_WEBHOOK_URL.');
}
const webhookUrl = new URL(configuredUrl);
if (webhookUrl.protocol !== 'https:' || webhookUrl.username || webhookUrl.password) {
  throw new Error('API4COM_WEBHOOK_URL precisa ser uma URL HTTPS sem credenciais na autoridade.');
}
webhookUrl.searchParams.set('key', secret);

async function request(token, path, init = {}) {
  const response = await fetch(base + path, {
    ...init,
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`API4COM /integrations retornou HTTP ${response.status}.`);
  return response.json();
}

for (const [index, token] of tokens.entries()) {
  const filter = new URLSearchParams({ 'filter[where][gateway]': gateway });
  const existing = await request(token, `/integrations?${filter}`);
  const matches = Array.isArray(existing) ? existing : existing.data;
  if (!Array.isArray(matches) || matches.length > 1) {
    throw new Error('Resposta ambígua ao consultar a integração target-crm.');
  }

  const current = matches[0];
  if (current && current.gateway !== gateway) {
    throw new Error('A integração devolvida pela API corresponde a outro gateway.');
  }
  if (current?.webhook === true && current.metadata?.webhookUrl === webhookUrl.href &&
      current.metadata?.webhookVersion === 'v1.8' && current.metadata?.webhookTypes?.includes('channel-hangup') &&
      current.webhookConstraint?.metadata?.gateway === gateway) {
    console.info(`Webhook já registrado para a credencial ${index + 1}.`);
    continue;
  }

  const integration = await request(token, '/integrations', {
    method: 'PATCH',
    body: JSON.stringify({
      ...(current ? { id: current.id } : {}),
      gateway,
      webhook: true,
      webhookConstraint: { metadata: { gateway } },
      metadata: {
        webhookUrl: webhookUrl.href, webhookVersion: 'v1.8', webhookTypes: ['channel-hangup'],
      },
    }),
  });
  if (integration?.webhook !== true || integration?.gateway !== gateway) {
    throw new Error('A API4COM não confirmou o webhook target-crm.');
  }
  console.info(`Webhook de encerramento registrado para a credencial ${index + 1}.`);
}
