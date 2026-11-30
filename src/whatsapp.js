'use strict';

/*
 * Envío por WhatsApp (Cloud API de Meta).
 *
 * Texto libre: solo llega si el destinatario le escribió al número del negocio
 * en las últimas 24 horas. Para un resumen diario programado lo correcto es una
 * plantilla aprobada: define WHATSAPP_TEMPLATE con una plantilla que tenga una
 * sola variable en el cuerpo y el resumen viaja en esa variable.
 */

function isConfigured(cfg) {
  return Boolean(cfg.token && cfg.phoneNumberId && cfg.recipients.length);
}

function maskNumber(number) {
  return number.length > 4 ? '•••• ' + number.slice(-4) : number;
}

// Las variables de plantilla no admiten saltos de línea ni más de cuatro espacios seguidos.
function toTemplateParam(text) {
  return text.replace(/\s*\n+\s*/g, ' · ').replace(/\s{2,}/g, ' ').slice(0, 1000);
}

function buildPayload(cfg, to, text) {
  if (cfg.template) {
    return {
      messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template',
      template: {
        name: cfg.template,
        language: { code: cfg.templateLang },
        components: [{ type: 'body', parameters: [{ type: 'text', text: toTemplateParam(text) }] }]
      }
    };
  }
  return {
    messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text',
    text: { preview_url: false, body: text.slice(0, 4096) }
  };
}

async function sendOne(cfg, to, text) {
  const res = await fetch(`https://graph.facebook.com/${cfg.graphVersion}/${cfg.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}` },
    body: JSON.stringify(buildPayload(cfg, to, text)),
    signal: AbortSignal.timeout(15000)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = body.error ? `${body.error.message} (código ${body.error.code})` : `HTTP ${res.status}`;
    return { to: maskNumber(to), ok: false, error: detail };
  }
  // Meta confirma que aceptó el mensaje; la entrega real se informa por webhook.
  return { to: maskNumber(to), ok: true, messageId: body.messages && body.messages[0] && body.messages[0].id };
}

/** Envía el texto a los destinatarios configurados en el servidor (nunca a números que lleguen del navegador). */
async function sendBrief(cfg, text) {
  if (!isConfigured(cfg)) return { ok: true, simulated: true, results: [] };
  const results = [];
  for (const to of cfg.recipients) results.push(await sendOne(cfg, to, text));
  return { ok: results.every(r => r.ok), simulated: false, results };
}

module.exports = { sendBrief, isConfigured, buildPayload, toTemplateParam, maskNumber };
