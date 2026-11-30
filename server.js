'use strict';

/*
 * Pulso · servidor. Node 20+ y cero dependencias.
 *
 *   GET  /api/status            estado de las integraciones
 *   GET  /api/overview          tablero (?days=7|14|30&stores=a,b&fresh=1)
 *   POST /api/brief             resumen del día cerrado (IA o reglas)
 *   POST /api/whatsapp/send     envía el resumen a los destinatarios configurados
 *   resto                       archivos de public/
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const core = require('./public/core.js');
const shopify = require('./src/shopify.js');
const whatsapp = require('./src/whatsapp.js');
const ai = require('./src/ai.js');
const config = require('./src/config.js').load();

const PUBLIC_DIR = path.join(config.root, 'public');
const DAY = 86400000;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8'
};
const LIVE = config.stores.length > 0;

/* ---------- datos ---------- */

let cache = null;     // { at, data, errors }
let inflight = null;

async function fetchLive() {
  const since = core.startOfDay(Date.now(), config.tzOffsetMin) - 61 * DAY;
  const settled = await Promise.allSettled(
    config.stores.map(store => shopify.fetchStore(store, config.shopify.apiVersion, since))
  );
  const data = { stores: [], orders: [], products: [] };
  const errors = [];
  settled.forEach((result, i) => {
    const store = config.stores[i];
    if (result.status === 'rejected') {
      errors.push({ store: store.name, message: result.reason.message });
      return;
    }
    data.stores.push(result.value.store);
    data.orders.push(...result.value.orders);
    data.products.push(...result.value.products);
    if (result.value.truncated) errors.push({ store: store.name, message: 'Hay más pedidos de los que se leen por sincronización; las cifras de esta tienda están incompletas.' });
  });
  if (!data.stores.length) {
    const err = new Error('No se pudo leer ninguna tienda. ' + errors.map(e => `${e.store}: ${e.message}`).join(' | '));
    err.status = 502;
    throw err;
  }
  return { at: Date.now(), data, errors };
}

async function loadData(fresh) {
  if (!LIVE) return { at: Date.now(), data: core.generateDemo(Date.now(), config.tzOffsetMin), errors: [] };
  if (!fresh && cache && Date.now() - cache.at < config.cacheTtlMs) return cache;
  if (!inflight) {
    inflight = fetchLive()
      .then(result => { cache = result; return result; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

function statusPayload() {
  return {
    app: 'pulso',
    mode: LIVE ? 'live' : 'demo',
    tzOffsetMin: config.tzOffsetMin,
    integrations: {
      shopify: { connected: LIVE, stores: config.stores.length, apiVersion: config.shopify.apiVersion },
      whatsapp: {
        connected: whatsapp.isConfigured(config.whatsapp),
        recipients: config.whatsapp.recipients.map(whatsapp.maskNumber),
        template: Boolean(config.whatsapp.template)
      },
      ai: { connected: Boolean(config.ai.apiKey), model: config.ai.apiKey ? config.ai.model : null }
    },
    dailyBriefAt: config.dailyBriefAt || null
  };
}

async function makeBrief() {
  const loaded = await loadData(false);
  const brief = core.buildBrief(loaded.data, { now: Date.now(), tzOffsetMin: config.tzOffsetMin });
  const written = await ai.writeBrief(config.ai, brief);
  return { ...written, brief };
}

/* ---------- http ---------- */

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 64 * 1024) { reject(Object.assign(new Error('Cuerpo demasiado grande'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('JSON inválido'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

// Con PANEL_PASSWORD definido, todo el panel queda detrás de usuario y clave.
function authorized(req) {
  if (!config.panel.password) return true;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const cut = decoded.indexOf(':');
  if (cut === -1) return false;
  return safeEqual(decoded.slice(0, cut), config.panel.user) && safeEqual(decoded.slice(cut + 1), config.panel.password);
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'Ruta no permitida' });
  fs.readFile(file, (err, content) => {
    if (err) return sendJson(res, 404, { error: 'No encontrado' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(content);
  });
}

let lastSendAt = 0;

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Pulso", charset="UTF-8"' });
    return res.end('Acceso restringido');
  }

  if (req.method === 'GET' && pathname === '/api/status') return sendJson(res, 200, statusPayload());

  if (req.method === 'GET' && pathname === '/api/overview') {
    const days = [7, 14, 30].includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 7;
    const storeIds = (url.searchParams.get('stores') || '').split(',').filter(Boolean);
    const loaded = await loadData(url.searchParams.get('fresh') === '1');
    const overview = core.buildOverview(loaded.data, {
      days, storeIds, now: Date.now(), tzOffsetMin: config.tzOffsetMin
    });
    return sendJson(res, 200, { ...overview, mode: LIVE ? 'live' : 'demo', syncedAt: loaded.at, errors: loaded.errors });
  }

  if (req.method === 'POST' && pathname === '/api/brief') return sendJson(res, 200, await makeBrief());

  if (req.method === 'POST' && pathname === '/api/whatsapp/send') {
    const body = await readJson(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return sendJson(res, 400, { error: 'Falta el texto del mensaje.' });
    if (text.length > 4096) return sendJson(res, 400, { error: 'El mensaje supera los 4.096 caracteres que admite WhatsApp.' });
    if (Date.now() - lastSendAt < 10000) return sendJson(res, 429, { error: 'Espera unos segundos antes de enviar de nuevo.' });
    lastSendAt = Date.now();
    return sendJson(res, 200, await whatsapp.sendBrief(config.whatsapp, text));
  }

  if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Ruta no encontrada' });
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Método no permitido' });
  return serveStatic(req, res, pathname);
}

const server = http.createServer((req, res) => {
  route(req, res).catch(err => {
    if (!err.status || err.status >= 500) console.error('[pulso]', err.message);
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.message || 'Error interno' });
    else res.end();
  });
});

/* ---------- resumen diario programado ---------- */

let lastBriefDay = null;

function startScheduler() {
  if (!/^\d{2}:\d{2}$/.test(config.dailyBriefAt)) return;
  if (!whatsapp.isConfigured(config.whatsapp)) {
    console.log('[pulso] DAILY_BRIEF_AT está definido, pero falta configurar WhatsApp: no se programa el envío.');
    return;
  }
  setInterval(async () => {
    const local = new Date(Date.now() + config.tzOffsetMin * 60000);
    const hhmm = local.toISOString().slice(11, 16);
    const day = local.toISOString().slice(0, 10);
    if (hhmm !== config.dailyBriefAt || lastBriefDay === day) return;
    lastBriefDay = day;
    try {
      const { text, source } = await makeBrief();
      const result = await whatsapp.sendBrief(config.whatsapp, text);
      console.log(`[pulso] Resumen diario (${source}) enviado:`, JSON.stringify(result.results));
    } catch (err) {
      console.error('[pulso] No se pudo enviar el resumen diario:', err.message);
    }
  }, 30000).unref();
  console.log(`[pulso] Resumen diario programado a las ${config.dailyBriefAt}.`);
}

if (require.main === module) {
  server.listen(config.port, () => {
    console.log(`[pulso] http://localhost:${config.port} · modo ${LIVE ? `en vivo (${config.stores.length} tiendas)` : 'demo'}`);
    startScheduler();
  });
}

module.exports = { server, statusPayload };
