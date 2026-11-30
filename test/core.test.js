'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../public/core.js');
const whatsapp = require('../src/whatsapp.js');
const shopify = require('../src/shopify.js');

const NOW = Date.parse('2026-11-30T17:00:00Z'); // lunes 30 de noviembre, 12:00 en Bogotá
const HOUR = 3600000;
const DAY = 24 * HOUR;

function order(over) {
  return Object.assign({
    id: 'x', storeId: 'a', name: '#1', createdAt: NOW - DAY, total: 100000,
    cancelled: false, fulfilled: true, cod: false, items: [{ title: 'Producto', qty: 1, amount: 100000 }]
  }, over);
}
const STORES = [{ id: 'a', name: 'Tienda A', currency: 'COP' }];

test('las ventas excluyen cancelados y el periodo termina ayer', () => {
  const data = { stores: STORES, products: [], orders: [
    order({}),                                             // ayer
    order({ cancelled: true }),                            // ayer, cancelado
    order({ createdAt: NOW - HOUR }),                      // hoy: no entra al periodo
    order({ createdAt: NOW - 9 * DAY, total: 50000 })      // periodo anterior
  ] };
  const o = core.buildOverview(data, { days: 7, now: NOW });
  assert.equal(o.totals.revenue, 100000);
  assert.equal(o.totals.orders, 1);
  assert.equal(o.totals.cancelRate, 0.5);
  assert.equal(o.today.revenue, 100000);
  assert.equal(o.totals.deltaRevenue, 1); // 100.000 frente a 50.000
  assert.equal(o.series.dates.length, 7);
  assert.equal(o.series.byStore.a[6], 100000);
});

test('los días se cortan en la hora local, no en UTC', () => {
  // 29 nov 23:30 en Bogotá es 30 nov 04:30 UTC: debe contar como ayer.
  const data = { stores: STORES, products: [], orders: [order({ createdAt: Date.parse('2026-11-30T04:30:00Z') })] };
  const o = core.buildOverview(data, { days: 7, now: NOW });
  assert.equal(o.totals.orders, 1);
  assert.equal(o.today.orders, 0);
  assert.equal(o.range.to, '2026-11-29');
});

test('alerta de pedidos sin despachar por encima del umbral', () => {
  const orders = [];
  for (let i = 0; i < 6; i++) orders.push(order({ name: '#' + i, createdAt: NOW - 3 * DAY - i * HOUR, fulfilled: false }));
  const o = core.buildOverview({ stores: STORES, products: [], orders }, { days: 7, now: NOW });
  const alert = o.alerts.find(a => a.kind === 'despacho');
  assert.ok(alert);
  assert.equal(alert.severity, 'warning');
  assert.equal(o.stores[0].late, 6);
  assert.equal(o.stores[0].status, 'warning');
});

test('alerta de producto agotado y de inventario por agotarse', () => {
  const orders = [];
  for (let d = 1; d <= 7; d++) {
    orders.push(order({ createdAt: NOW - d * DAY, items: [{ title: 'Agotado', qty: 2, amount: 50000 }] }));
    orders.push(order({ createdAt: NOW - d * DAY, items: [{ title: 'Poco', qty: 10, amount: 50000 }] }));
  }
  const products = [
    { storeId: 'a', title: 'Agotado', inventory: 0, tracked: true },
    { storeId: 'a', title: 'Poco', inventory: 20, tracked: true },      // 10 por día: 2 días de cobertura
    { storeId: 'a', title: 'Sobrado', inventory: 900, tracked: true },
    { storeId: 'a', title: 'Sin control', inventory: 0, tracked: false }
  ];
  const o = core.buildOverview({ stores: STORES, products, orders }, { days: 7, now: NOW });
  assert.deepEqual(o.stock.map(s => [s.title, s.level]), [['Agotado', 'critical'], ['Poco', 'warning']]);
  assert.equal(o.stock[1].coverageDays, 2);
  assert.equal(o.stores[0].status, 'critical');
});

test('alerta de caída de ventas frente a los mismos días de la semana anterior', () => {
  const orders = [];
  for (let d = 1; d <= 3; d++) orders.push(order({ createdAt: NOW - d * DAY, total: 40000 }));
  for (let d = 8; d <= 10; d++) orders.push(order({ createdAt: NOW - d * DAY, total: 100000 }));
  const o = core.buildOverview({ stores: STORES, products: [], orders }, { days: 7, now: NOW });
  const alert = o.alerts.find(a => a.kind === 'ventas');
  assert.equal(alert.severity, 'critical'); // −60 %
});

test('el filtro de tiendas limita cifras y alertas', () => {
  const stores = [...STORES, { id: 'b', name: 'Tienda B', currency: 'COP' }];
  const orders = [order({}), order({ storeId: 'b', total: 70000 })];
  const o = core.buildOverview({ stores, products: [], orders }, { days: 7, now: NOW, storeIds: ['b'] });
  assert.equal(o.totals.revenue, 70000);
  assert.equal(o.stores.length, 1);
  assert.equal(o.storeList.length, 2);
});

test('los datos de demostración son deterministas y activan las reglas', () => {
  const a = core.generateDemo(NOW);
  const b = core.generateDemo(NOW);
  assert.equal(a.orders.length, b.orders.length);
  assert.deepEqual(a.orders[100], b.orders[100]);
  const o = core.buildOverview(a, { days: 7, now: NOW });
  const kinds = new Set(o.alerts.map(x => x.kind));
  assert.ok(kinds.has('ventas') && kinds.has('despacho') && kinds.has('inventario') && kinds.has('cancelaciones'));
});

test('el resumen por reglas usa las cifras del día cerrado', () => {
  const data = core.generateDemo(NOW);
  const brief = core.buildBrief(data, { now: NOW });
  assert.equal(brief.date, '2026-11-29');
  assert.equal(brief.dateLabel, 'domingo 29 de noviembre');
  const sum = brief.stores.reduce((t, s) => t + s.revenue, 0);
  assert.equal(sum, brief.revenue);
  const text = core.renderBriefText(brief);
  assert.match(text, /Resumen del domingo 29 de noviembre/);
  assert.ok(text.length < 4096);
});

test('formato de cifras en pesos', () => {
  assert.equal(core.fmtMoney(123456), '$123.456');
  assert.equal(core.fmtMoneyCompact(21100000), '$21,1 M');
  assert.equal(core.fmtMoneyCompact(86000), '$86 mil');
  assert.equal(core.fmtPct(-0.5, true), '−50 %');
});

test('WhatsApp: texto libre y plantilla', () => {
  const base = { templateLang: 'es_CO', template: '' };
  const text = whatsapp.buildPayload(base, '573001234567', 'Hola\nmundo');
  assert.equal(text.type, 'text');
  assert.equal(text.text.body, 'Hola\nmundo');
  const tpl = whatsapp.buildPayload({ ...base, template: 'resumen_diario' }, '573001234567', 'Hola\n\nmundo');
  assert.equal(tpl.type, 'template');
  assert.equal(tpl.template.components[0].parameters[0].text, 'Hola · mundo');
  assert.equal(whatsapp.maskNumber('573001234567'), '•••• 4567');
});

test('Shopify: normalización de un pedido', () => {
  const o = shopify.normalizeOrder('a', {
    id: 'gid://shopify/Order/1', name: '#1001', createdAt: '2026-11-29T15:00:00Z', cancelledAt: null,
    displayFulfillmentStatus: 'UNFULFILLED', paymentGatewayNames: ['Cash on Delivery (COD)'],
    currentTotalPriceSet: { shopMoney: { amount: '89900.0', currencyCode: 'COP' } },
    lineItems: { nodes: [{ title: 'Producto', quantity: 1, discountedTotalSet: { shopMoney: { amount: '89900.0' } } }] }
  });
  assert.equal(o.total, 89900);
  assert.equal(o.cod, true);
  assert.equal(o.fulfilled, false);
  assert.equal(o.cancelled, false);
  assert.equal(o.items[0].qty, 1);
});
