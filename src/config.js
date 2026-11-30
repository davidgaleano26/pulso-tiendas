'use strict';

/*
 * Configuración. Todo llega por variables de entorno (.env) y por stores.json.
 * Sin tiendas configuradas el servidor arranca en modo demo.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

function slug(text) {
  return String(text).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function loadStores() {
  let list = [];
  const file = path.join(ROOT, 'stores.json');
  if (process.env.SHOPIFY_STORES) list = JSON.parse(process.env.SHOPIFY_STORES);
  else if (fs.existsSync(file)) list = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(list)) throw new Error('La lista de tiendas debe ser un arreglo JSON.');

  return list.map((s, i) => {
    const domain = String(s.domain || '').toLowerCase();
    // El token solo se envía a dominios de Shopify: evita mandarlo a otro host por un error de configuración.
    if (!SHOP_DOMAIN.test(domain)) throw new Error(`Tienda ${i + 1}: "domain" debe ser del tipo mi-tienda.myshopify.com`);
    const hasToken = Boolean(s.accessToken);
    const hasClient = Boolean(s.clientId && s.clientSecret);
    if (!hasToken && !hasClient) throw new Error(`Tienda ${domain}: falta "accessToken" o el par "clientId" + "clientSecret".`);
    const name = s.name || domain.replace('.myshopify.com', '');
    return {
      id: s.id || slug(name), name, niche: s.niche || '', domain,
      accessToken: s.accessToken || null, clientId: s.clientId || null, clientSecret: s.clientSecret || null
    };
  });
}

function load() {
  loadEnvFile(path.join(ROOT, '.env'));
  const env = process.env;
  const recipients = (env.WHATSAPP_TO || '').split(',').map(n => n.replace(/\D/g, '')).filter(Boolean);

  return {
    root: ROOT,
    port: Number(env.PORT) || 3000,
    tzOffsetMin: env.TZ_OFFSET_MINUTES !== undefined ? Number(env.TZ_OFFSET_MINUTES) : -300,
    cacheTtlMs: (Number(env.CACHE_TTL_SECONDS) || 300) * 1000,
    panel: { user: env.PANEL_USER || 'pulso', password: env.PANEL_PASSWORD || '' },
    stores: loadStores(),
    shopify: { apiVersion: env.SHOPIFY_API_VERSION || '2026-10' },
    whatsapp: {
      token: env.WHATSAPP_TOKEN || '',
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
      graphVersion: env.WHATSAPP_GRAPH_VERSION || 'v27.0',
      recipients,
      template: env.WHATSAPP_TEMPLATE || '',
      templateLang: env.WHATSAPP_TEMPLATE_LANG || 'es_CO'
    },
    ai: {
      apiKey: env.ANTHROPIC_API_KEY || '',
      model: env.AI_MODEL || 'claude-haiku-5-5',
      apiVersion: env.ANTHROPIC_VERSION || '2026-10-21'
    },
    dailyBriefAt: env.DAILY_BRIEF_AT || '' // "08:00" en la hora local del negocio
  };
}

module.exports = { load };
