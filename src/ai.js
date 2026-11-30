'use strict';

/*
 * Redacción del resumen diario con IA (Claude, API de Anthropic).
 *
 * El modelo no calcula nada: recibe las cifras ya calculadas por core.js y solo
 * las redacta y prioriza. Si no hay clave de API o la llamada falla, se usa la
 * redacción por reglas, de modo que el resumen diario nunca se queda sin salir.
 */

const core = require('../public/core.js');

const SYSTEM = [
  'Eres el analista de operaciones de un grupo de tiendas de ecommerce en Colombia.',
  'Escribes el resumen diario que el equipo lee en WhatsApp a primera hora.',
  'Reglas:',
  '- Usa únicamente las cifras del JSON. No inventes ni estimes ningún número.',
  '- Si dos datos se explican entre sí (por ejemplo, ventas en caída y producto agotado en la misma tienda), dilo en una frase.',
  '- Termina con una sola recomendación concreta: la acción más urgente de hoy.',
  '- Formato WhatsApp: *negrita* con asteriscos, viñetas con •, sin tablas, sin emojis, máximo 900 caracteres.',
  '- Montos en pesos colombianos abreviados (por ejemplo $21,1 M). Español neutro y directo.'
].join('\n');

async function writeWithClaude(cfg, brief) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': cfg.apiKey,
      'anthropic-version': cfg.apiVersion
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 700,
      system: SYSTEM,
      messages: [{ role: 'user', content: 'Datos del día (JSON):\n' + JSON.stringify(brief) }]
    }),
    signal: AbortSignal.timeout(30000)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body.error && body.error.message) || `HTTP ${res.status}`);
  const text = (body.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
  if (!text) throw new Error('La respuesta llegó vacía');
  return text;
}

async function writeBrief(cfg, brief) {
  const fallback = core.renderBriefText(brief);
  if (!cfg.apiKey) return { text: fallback, source: 'rules' };
  try {
    return { text: await writeWithClaude(cfg, brief), source: 'ai', model: cfg.model };
  } catch (err) {
    return { text: fallback, source: 'rules', warning: 'La IA no respondió (' + err.message + '). Se usó la redacción por reglas.' };
  }
}

module.exports = { writeBrief, SYSTEM };
