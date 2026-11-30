'use strict';

/*
 * Conector de Shopify (Admin API GraphQL).
 *
 * Lee pedidos, productos e inventario de cada tienda y los entrega en el
 * formato normalizado que usa public/core.js. Soporta las dos formas de
 * autenticación vigentes:
 *   - accessToken: token fijo de una app personalizada antigua (shpat_...).
 *   - clientId + clientSecret: apps del Dev Dashboard. El token se pide con
 *     client credentials, dura 24 horas y aquí se renueva solo.
 */

const ORDERS_QUERY = `
query PulsoOrders($cursor: String, $query: String!) {
  orders(first: 50, after: $cursor, query: $query, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      createdAt
      cancelledAt
      displayFulfillmentStatus
      paymentGatewayNames
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      lineItems(first: 10) {
        nodes { title quantity discountedTotalSet { shopMoney { amount } } }
      }
    }
  }
}`;

const PRODUCTS_QUERY = `
query PulsoProducts($cursor: String) {
  products(first: 100, after: $cursor, query: "status:active") {
    pageInfo { hasNextPage endCursor }
    nodes { title totalInventory tracksInventory }
  }
}`;

const MAX_ORDER_PAGES = 400;   // 20.000 pedidos por tienda y sincronización
const MAX_PRODUCT_PAGES = 30;
const COD_PATTERN = /cash on delivery|\bcod\b|contra\s?entrega|pago contra/i;

const tokens = new Map(); // domain -> { token, expiresAt }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function getToken(store) {
  if (store.accessToken) return store.accessToken;
  const cached = tokens.get(store.domain);
  if (cached && cached.expiresAt > Date.now() + 60000) return cached.token;

  const res = await fetch(`https://${store.domain}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials', client_id: store.clientId, client_secret: store.clientSecret
    }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`Shopify rechazó las credenciales (${res.status}): ${body.error_description || body.error || 'sin detalle'}`);
  }
  const ttl = (Number(body.expires_in) || 86400) * 1000;
  tokens.set(store.domain, { token: body.access_token, expiresAt: Date.now() + ttl });
  return body.access_token;
}

async function graphql(store, apiVersion, query, variables) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const token = await getToken(store);
    const res = await fetch(`https://${store.domain}/admin/api/${apiVersion}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(25000)
    });

    if (res.status === 401 && !store.accessToken && attempt === 0) { tokens.delete(store.domain); continue; }
    if (res.status === 429 || res.status >= 500) { await sleep(1000 * (attempt + 1)); continue; }
    if (!res.ok) throw new Error(`Shopify respondió ${res.status} en ${store.domain}`);

    const body = await res.json();
    const throttled = (body.errors || []).some(e => e.extensions && e.extensions.code === 'THROTTLED');
    if (throttled) { await sleep(1500 * (attempt + 1)); continue; }
    if (body.errors && body.errors.length) throw new Error(`Shopify (${store.domain}): ${body.errors[0].message}`);

    // Si la siguiente consulta no cabe en el saldo de puntos, espera a que se recargue.
    const cost = body.extensions && body.extensions.cost;
    if (cost && cost.throttleStatus) {
      const { currentlyAvailable, restoreRate } = cost.throttleStatus;
      const needed = cost.requestedQueryCost || 0;
      if (currentlyAvailable < needed && restoreRate > 0) {
        await sleep(Math.ceil(((needed - currentlyAvailable) / restoreRate) * 1000));
      }
    }
    return body.data;
  }
  throw new Error(`Shopify no respondió tras varios intentos (${store.domain})`);
}

function normalizeOrder(storeId, n) {
  return {
    id: n.id,
    storeId,
    name: n.name,
    createdAt: Date.parse(n.createdAt),
    total: Number(n.currentTotalPriceSet.shopMoney.amount) || 0,
    cancelled: Boolean(n.cancelledAt),
    fulfilled: n.displayFulfillmentStatus === 'FULFILLED',
    cod: (n.paymentGatewayNames || []).some(g => COD_PATTERN.test(g)),
    items: n.lineItems.nodes.map(li => ({
      title: li.title, qty: li.quantity, amount: Number(li.discountedTotalSet.shopMoney.amount) || 0
    }))
  };
}

/** Trae pedidos (desde `sinceMs`) y productos de una tienda. */
async function fetchStore(store, apiVersion, sinceMs) {
  const orders = [];
  let currency = 'COP';
  let truncated = false;
  let cursor = null;
  const query = `created_at:>=${new Date(sinceMs).toISOString()}`;

  for (let page = 0; ; page++) {
    if (page >= MAX_ORDER_PAGES) { truncated = true; break; }
    const data = await graphql(store, apiVersion, ORDERS_QUERY, { cursor, query });
    for (const node of data.orders.nodes) {
      orders.push(normalizeOrder(store.id, node));
      currency = node.currentTotalPriceSet.shopMoney.currencyCode || currency;
    }
    if (!data.orders.pageInfo.hasNextPage) break;
    cursor = data.orders.pageInfo.endCursor;
  }

  const products = [];
  cursor = null;
  for (let page = 0; page < MAX_PRODUCT_PAGES; page++) {
    const data = await graphql(store, apiVersion, PRODUCTS_QUERY, { cursor });
    for (const node of data.products.nodes) {
      products.push({ storeId: store.id, title: node.title, inventory: node.totalInventory, tracked: node.tracksInventory });
    }
    if (!data.products.pageInfo.hasNextPage) break;
    cursor = data.products.pageInfo.endCursor;
  }

  return {
    store: { id: store.id, name: store.name, niche: store.niche, currency },
    orders, products, truncated
  };
}

module.exports = { fetchStore, normalizeOrder, COD_PATTERN };
