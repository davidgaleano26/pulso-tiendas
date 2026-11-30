/*
 * Pulso · lógica compartida entre el servidor (Node) y el navegador.
 *
 * Aquí vive todo lo que no depende de dónde vienen los datos:
 *   - el formato normalizado de pedidos y productos,
 *   - el cálculo de métricas, alertas y riesgo de inventario,
 *   - el resumen diario (datos + redacción por reglas),
 *   - el generador de datos de demostración.
 *
 * Pedido normalizado:
 *   { id, storeId, name, createdAt (ms), total, cancelled, fulfilled, cod,
 *     items: [{ title, qty, amount }] }
 * Producto normalizado:
 *   { storeId, title, inventory (número o null), tracked }
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PulsoCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DAY = 86400000;
  var HOUR = 3600000;
  var DEFAULT_TZ_OFFSET_MIN = -300; // America/Bogota, sin horario de verano

  // Umbrales de las reglas de alerta. Están juntos para ajustarlos por negocio.
  var RULES = {
    salesDropWarning: 0.30,   // caída de ventas (3 días vs. mismos días de la semana anterior)
    salesDropCritical: 0.45,
    lateHours: 48,            // un pedido sin despachar pasa a "atrasado"
    lateWarning: 5,
    lateCritical: 15,
    cancelRateWarning: 0.12,  // cancelaciones en 7 días
    cancelMinOrders: 8,
    stockCoverageDays: 4      // cobertura mínima de inventario
  };

  /* ---------- fechas ---------- */

  function startOfDay(ts, off) {
    var shifted = ts + off * 60000;
    return Math.floor(shifted / DAY) * DAY - off * 60000;
  }
  function dayKey(ts, off) {
    return new Date(ts + off * 60000).toISOString().slice(0, 10);
  }

  var MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
    'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  var MONTHS_SHORT = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  var WEEKDAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

  function parseKey(key) {
    var p = key.split('-');
    return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
  }
  function shortDate(key) {
    var d = parseKey(key);
    return d.getUTCDate() + ' ' + MONTHS_SHORT[d.getUTCMonth()];
  }
  function longDate(key) {
    var d = parseKey(key);
    return WEEKDAYS[d.getUTCDay()] + ' ' + d.getUTCDate() + ' de ' + MONTHS[d.getUTCMonth()];
  }
  function weekdayName(key) {
    return WEEKDAYS[parseKey(key).getUTCDay()];
  }

  /* ---------- formato ---------- */

  function thousands(n) {
    return String(Math.round(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  }
  function fmtInt(n) {
    return (n < 0 ? '−' : '') + thousands(n);
  }
  function fmtMoney(n) {
    return (n < 0 ? '−' : '') + '$' + thousands(n);
  }
  function fmtDecimal(n, digits) {
    return n.toFixed(digits == null ? 1 : digits).replace('.', ',');
  }
  function fmtMoneyCompact(n) {
    var a = Math.abs(n);
    var sign = n < 0 ? '−' : '';
    if (a >= 1e9) return sign + '$' + fmtDecimal(a / 1e9, 2) + ' MM';
    if (a >= 1e6) return sign + '$' + fmtDecimal(a / 1e6, 1) + ' M';
    if (a >= 1e4) return sign + '$' + Math.round(a / 1e3) + ' mil';
    return fmtMoney(n);
  }
  function fmtPct(x, signed) {
    if (x == null || !isFinite(x)) return 'sin referencia';
    var v = Math.round(Math.abs(x) * 100);
    var sign = '';
    if (signed) sign = x > 0 && v > 0 ? '+' : (x < 0 && v > 0 ? '−' : '');
    return sign + v + ' %';
  }
  function pctChange(cur, prev) {
    return prev > 0 ? (cur - prev) / prev : null;
  }

  /* ---------- métricas ---------- */

  function blankStore() {
    return {
      revenue: 0, orders: 0, all: 0, cancelled: 0, cod: 0,
      prevRevenue: 0, prevOrders: 0, prevAll: 0, prevCancelled: 0,
      last3: 0, ref3: 0, all7: 0, cancelled7: 0,
      late: 0, lateOldest: null
    };
  }

  function addItems(map, order, field) {
    for (var i = 0; i < order.items.length; i++) {
      var it = order.items[i];
      var key = order.storeId + '|' + it.title;
      var slot = map[key] || (map[key] = { units: 0, revenue: 0 });
      slot.units += it.qty;
      if (field) slot.revenue += it.amount || 0;
    }
  }

  /**
   * Calcula el tablero completo a partir de datos normalizados.
   * opts: { days, storeIds (array o null = todas), now (ms), tzOffsetMin }
   * El periodo son días cerrados: termina ayer. Hoy se informa aparte.
   */
  function buildOverview(data, opts) {
    opts = opts || {};
    var off = opts.tzOffsetMin == null ? DEFAULT_TZ_OFFSET_MIN : opts.tzOffsetMin;
    var now = opts.now || Date.now();
    var days = opts.days || 7;
    var today0 = startOfDay(now, off);
    var curFrom = today0 - days * DAY;
    var prevFrom = curFrom - days * DAY;

    var wanted = opts.storeIds && opts.storeIds.length ? opts.storeIds : null;
    var active = data.stores.filter(function (s) { return !wanted || wanted.indexOf(s.id) !== -1; });

    var per = {};
    var series = {};
    var dates = [];
    var i;
    for (i = 0; i < days; i++) dates.push(dayKey(curFrom + i * DAY + 12 * HOUR, off));
    active.forEach(function (s) {
      per[s.id] = blankStore();
      series[s.id] = dates.map(function () { return 0; });
    });

    var today = { revenue: 0, orders: 0 };
    var periodProducts = {};
    var sold7 = {};
    var sold14 = {};

    data.orders.forEach(function (o) {
      var p = per[o.storeId];
      if (!p) return;
      var t = o.createdAt;

      if (t >= today0 && !o.cancelled) { today.revenue += o.total; today.orders++; }

      if (t >= curFrom && t < today0) {
        p.all++;
        if (o.cancelled) p.cancelled++;
        else {
          p.revenue += o.total; p.orders++;
          if (o.cod) p.cod++;
          series[o.storeId][Math.floor((t - curFrom) / DAY)] += o.total;
          addItems(periodProducts, o, true);
        }
      } else if (t >= prevFrom && t < curFrom) {
        p.prevAll++;
        if (o.cancelled) p.prevCancelled++;
        else { p.prevRevenue += o.total; p.prevOrders++; }
      }

      // Ventanas fijas para las alertas: no dependen del periodo elegido.
      if (t >= today0 - 7 * DAY && t < today0) {
        p.all7++;
        if (o.cancelled) p.cancelled7++;
      }
      if (o.cancelled) return;
      if (t >= today0 - 3 * DAY && t < today0) p.last3 += o.total;
      else if (t >= today0 - 10 * DAY && t < today0 - 7 * DAY) p.ref3 += o.total;
      if (t >= today0 - 7 * DAY && t < today0) addItems(sold7, o, false);
      if (t >= today0 - 14 * DAY) addItems(sold14, o, false);
      if (!o.fulfilled && now - t > RULES.lateHours * HOUR) {
        p.late++;
        if (!p.lateOldest || t < p.lateOldest.createdAt) p.lateOldest = { name: o.name, createdAt: t };
      }
    });

    /* inventario en riesgo */
    var stock = [];
    data.products.forEach(function (pr) {
      if (!per[pr.storeId] || !pr.tracked || pr.inventory == null) return;
      var key = pr.storeId + '|' + pr.title;
      var perDay = ((sold7[key] || {}).units || 0) / 7;
      var units14 = (sold14[key] || {}).units || 0;
      var storeName = nameOf(active, pr.storeId);
      if (pr.inventory <= 0 && units14 > 0) {
        stock.push({ storeId: pr.storeId, storeName: storeName, title: pr.title, inventory: 0,
          perDay: perDay, coverageDays: 0, units14: units14, level: 'critical' });
      } else if (perDay > 0 && pr.inventory / perDay < RULES.stockCoverageDays) {
        stock.push({ storeId: pr.storeId, storeName: storeName, title: pr.title, inventory: pr.inventory,
          perDay: perDay, coverageDays: pr.inventory / perDay, units14: units14, level: 'warning' });
      }
    });
    stock.sort(function (a, b) { return a.coverageDays - b.coverageDays; });

    /* alertas */
    var alerts = [];
    active.forEach(function (s) {
      var p = per[s.id];
      var drop = p.ref3 > 0 ? (p.ref3 - p.last3) / p.ref3 : 0;
      if (drop >= RULES.salesDropWarning) {
        alerts.push({
          severity: drop >= RULES.salesDropCritical ? 'critical' : 'warning', kind: 'ventas',
          storeId: s.id, storeName: s.name, title: 'Ventas en caída',
          detail: 'Últimos 3 días: ' + fmtMoneyCompact(p.last3) + ' frente a ' + fmtMoneyCompact(p.ref3) +
            ' en los mismos días de la semana anterior (' + fmtPct(-drop, true) + ').'
        });
      }
      if (p.late >= RULES.lateWarning) {
        var ageDays = Math.floor((now - p.lateOldest.createdAt) / DAY);
        alerts.push({
          severity: p.late >= RULES.lateCritical ? 'critical' : 'warning', kind: 'despacho',
          storeId: s.id, storeName: s.name, title: 'Pedidos sin despachar',
          detail: p.late + ' pedidos llevan más de ' + RULES.lateHours + ' horas sin despachar. El más antiguo (' +
            p.lateOldest.name + ') tiene ' + ageDays + (ageDays === 1 ? ' día.' : ' días.')
        });
      }
      var rate7 = p.all7 > 0 ? p.cancelled7 / p.all7 : 0;
      if (rate7 >= RULES.cancelRateWarning && p.cancelled7 >= RULES.cancelMinOrders) {
        alerts.push({
          severity: 'warning', kind: 'cancelaciones',
          storeId: s.id, storeName: s.name, title: 'Cancelaciones altas',
          detail: fmtPct(rate7) + ' de los pedidos de los últimos 7 días fue cancelado (' +
            p.cancelled7 + ' de ' + p.all7 + ').'
        });
      }
    });
    stock.forEach(function (st) {
      if (st.level === 'critical') {
        alerts.push({
          severity: 'critical', kind: 'inventario', storeId: st.storeId, storeName: st.storeName,
          title: 'Producto agotado',
          detail: st.title + ' está sin inventario; vendió ' + fmtInt(st.units14) + ' unidades en los últimos 14 días.'
        });
      } else {
        alerts.push({
          severity: 'warning', kind: 'inventario', storeId: st.storeId, storeName: st.storeName,
          title: 'Inventario por agotarse',
          detail: st.title + ': quedan ' + fmtInt(st.inventory) + ' unidades, cobertura estimada de ' +
            fmtDecimal(st.coverageDays) + ' días al ritmo actual.'
        });
      }
    });
    var rank = { critical: 0, warning: 1 };
    alerts.sort(function (a, b) { return rank[a.severity] - rank[b.severity]; });

    /* filas por tienda y totales */
    var tot = blankStore();
    var storeRows = active.map(function (s) {
      var p = per[s.id];
      ['revenue', 'orders', 'all', 'cancelled', 'cod', 'prevRevenue', 'prevOrders', 'prevAll', 'prevCancelled', 'late']
        .forEach(function (k) { tot[k] += p[k]; });
      var worst = 'ok';
      alerts.forEach(function (a) {
        if (a.storeId !== s.id) return;
        if (a.severity === 'critical') worst = 'critical';
        else if (worst !== 'critical') worst = 'warning';
      });
      return {
        id: s.id, name: s.name, niche: s.niche || '',
        revenue: p.revenue, orders: p.orders,
        aov: p.orders ? p.revenue / p.orders : 0,
        cancelRate: p.all ? p.cancelled / p.all : 0,
        late: p.late, prevRevenue: p.prevRevenue,
        delta: pctChange(p.revenue, p.prevRevenue), status: worst
      };
    });

    var aov = tot.orders ? tot.revenue / tot.orders : 0;
    var prevAov = tot.prevOrders ? tot.prevRevenue / tot.prevOrders : 0;
    var cancelRate = tot.all ? tot.cancelled / tot.all : 0;
    var prevCancelRate = tot.prevAll ? tot.prevCancelled / tot.prevAll : 0;

    var topProducts = Object.keys(periodProducts).map(function (key) {
      var cut = key.indexOf('|');
      var storeId = key.slice(0, cut);
      return { storeId: storeId, storeName: nameOf(active, storeId), title: key.slice(cut + 1),
        units: periodProducts[key].units, revenue: periodProducts[key].revenue };
    }).sort(function (a, b) { return b.revenue - a.revenue; }).slice(0, 6);

    return {
      generatedAt: now,
      tzOffsetMin: off,
      currency: (data.stores[0] && data.stores[0].currency) || 'COP',
      range: { days: days, from: dates[0], to: dates[dates.length - 1] },
      storeList: data.stores.map(function (s) { return { id: s.id, name: s.name, niche: s.niche || '' }; }),
      today: today,
      totals: {
        revenue: tot.revenue, orders: tot.orders, aov: aov, cancelRate: cancelRate,
        codShare: tot.orders ? tot.cod / tot.orders : 0, late: tot.late,
        deltaRevenue: pctChange(tot.revenue, tot.prevRevenue),
        deltaOrders: pctChange(tot.orders, tot.prevOrders),
        deltaAov: pctChange(aov, prevAov),
        deltaCancelPoints: tot.prevAll ? (cancelRate - prevCancelRate) * 100 : null
      },
      stores: storeRows,
      series: { dates: dates, byStore: series },
      topProducts: topProducts,
      stock: stock,
      alerts: alerts
    };
  }

  function nameOf(stores, id) {
    for (var i = 0; i < stores.length; i++) if (stores[i].id === id) return stores[i].name;
    return id;
  }

  /* ---------- resumen diario ---------- */

  /**
   * Datos del resumen del último día cerrado (ayer), comparado con el mismo
   * día de la semana anterior. Es lo que recibe el modelo de IA: solo cifras
   * ya calculadas, para que no tenga que inventar ninguna.
   */
  function buildBrief(data, opts) {
    opts = opts || {};
    var off = opts.tzOffsetMin == null ? DEFAULT_TZ_OFFSET_MIN : opts.tzOffsetMin;
    var now = opts.now || Date.now();
    var today0 = startOfDay(now, off);
    var yFrom = today0 - DAY;
    var refFrom = today0 - 8 * DAY;

    var per = {};
    data.stores.forEach(function (s) { per[s.id] = { name: s.name, revenue: 0, orders: 0, ref: 0 }; });
    data.orders.forEach(function (o) {
      var p = per[o.storeId];
      if (!p || o.cancelled) return;
      if (o.createdAt >= yFrom && o.createdAt < today0) { p.revenue += o.total; p.orders++; }
      else if (o.createdAt >= refFrom && o.createdAt < refFrom + DAY) p.ref += o.total;
    });

    var revenue = 0, orders = 0, ref = 0;
    var stores = data.stores.map(function (s) {
      var p = per[s.id];
      revenue += p.revenue; orders += p.orders; ref += p.ref;
      return { name: p.name, revenue: p.revenue, orders: p.orders, delta: pctChange(p.revenue, p.ref) };
    }).sort(function (a, b) { return b.revenue - a.revenue; });

    var week = buildOverview(data, { days: 7, now: now, tzOffsetMin: off });
    var key = dayKey(yFrom + 12 * HOUR, off);

    return {
      date: key,
      dateLabel: longDate(key),
      weekday: weekdayName(key),
      currency: week.currency,
      revenue: revenue,
      orders: orders,
      aov: orders ? revenue / orders : 0,
      deltaRevenue: pctChange(revenue, ref),
      stores: stores,
      week: { revenue: week.totals.revenue, deltaRevenue: week.totals.deltaRevenue },
      alerts: week.alerts.slice(0, 4).map(function (a) {
        return { severity: a.severity, storeName: a.storeName, title: a.title, detail: a.detail };
      })
    };
  }

  /** Redacción por reglas. Se usa en modo demo y como respaldo si la IA falla. */
  function renderBriefText(b) {
    var lines = [];
    lines.push('*Pulso · Resumen del ' + b.dateLabel + '*');
    lines.push('');
    var vs = b.deltaRevenue == null ? '' : ' (' + fmtPct(b.deltaRevenue, true) + ' frente al ' + b.weekday + ' anterior)';
    lines.push('Ventas: ' + fmtMoneyCompact(b.revenue) + vs);
    lines.push('Pedidos: ' + fmtInt(b.orders) + ' · Ticket promedio: ' + fmtMoney(b.aov));
    lines.push('');
    lines.push('*Por tienda*');
    b.stores.forEach(function (s) {
      var d = s.delta == null ? '' : ' (' + fmtPct(s.delta, true) + ')';
      lines.push('• ' + s.name + ': ' + fmtMoneyCompact(s.revenue) + d);
    });
    lines.push('');
    if (b.alerts.length) {
      lines.push('*Requiere atención*');
      b.alerts.forEach(function (a, i) {
        lines.push((i + 1) + '. ' + a.storeName + ' · ' + a.title + ': ' + a.detail);
      });
    } else {
      lines.push('Sin alertas activas.');
    }
    lines.push('');
    var wk = b.week.deltaRevenue == null ? '' : ' (' + fmtPct(b.week.deltaRevenue, true) + ' frente a los 7 días anteriores)';
    lines.push('*Acumulado 7 días:* ' + fmtMoneyCompact(b.week.revenue) + wk);
    return lines.join('\n');
  }

  /* ---------- datos de demostración ---------- */

  function hashString(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  // Tiendas y productos ficticios. Cada una trae una situación distinta para
  // que las reglas de alerta tengan algo real que detectar.
  var DEMO_STORES = [
    { id: 'casa-nomada', name: 'Casa Nómada', niche: 'Hogar', perDay: 44, orderBase: 18200, products: [
      { title: 'Organizador modular x3', price: 89900, weight: 5, inventory: 38 },
      { title: 'Lámpara de mesa Nido', price: 149900, weight: 3, inventory: 180 },
      { title: 'Set de toallas Bruma', price: 119900, weight: 2, inventory: 240 },
      { title: 'Difusor cerámico Alba', price: 74900, weight: 2, inventory: 95 }] },
    { id: 'lumen-skin', name: 'Lumen Skin', niche: 'Cuidado de la piel', perDay: 58, orderBase: 41500, products: [
      { title: 'Sérum vitamina C 30 ml', price: 79900, weight: 6, inventory: 0, stockoutDaysAgo: 3 },
      { title: 'Protector solar FPS 50', price: 64900, weight: 3, inventory: 310 },
      { title: 'Limpiador facial suave', price: 49900, weight: 2, inventory: 420 },
      { title: 'Kit rutina de noche', price: 159900, weight: 1, inventory: 66 }] },
    { id: 'patas-co', name: 'Patas & Co', niche: 'Mascotas', perDay: 36, orderBase: 9300, recentCancelRate: 0.17, products: [
      { title: 'Arnés antitirones', price: 69900, weight: 4, inventory: 230 },
      { title: 'Cama ortopédica talla M', price: 139900, weight: 3, inventory: 174 },
      { title: 'Snacks naturales x6', price: 39900, weight: 3, inventory: 510 },
      { title: 'Fuente de agua 2 L', price: 99900, weight: 2, inventory: 158 }] },
    { id: 'ritmo-fit', name: 'Ritmo Fit', niche: 'Fitness', perDay: 28, orderBase: 6100, backlog: true, products: [
      { title: 'Bandas de resistencia x5', price: 59900, weight: 5, inventory: 460 },
      { title: 'Tapete antideslizante', price: 84900, weight: 3, inventory: 244 },
      { title: 'Mancuernas ajustables 10 kg', price: 219900, weight: 2, inventory: 131 },
      { title: 'Rueda abdominal', price: 54900, weight: 2, inventory: 188 }] }
  ];
  var WEEKDAY_FACTOR = [1.12, 0.94, 0.92, 0.96, 1.0, 1.08, 1.18]; // domingo a sábado

  function pickProduct(products, totalWeight, r) {
    var x = r * totalWeight;
    for (var i = 0; i < products.length; i++) {
      x -= products[i].weight;
      if (x < 0) return products[i];
    }
    return products[products.length - 1];
  }

  /** Genera 60 días de pedidos ficticios terminando en `now`. Determinista por fecha. */
  function generateDemo(now, tzOffsetMin) {
    var off = tzOffsetMin == null ? DEFAULT_TZ_OFFSET_MIN : tzOffsetMin;
    now = now || Date.now();
    var today0 = startOfDay(now, off);
    var stores = [], products = [], orders = [];

    DEMO_STORES.forEach(function (st) {
      stores.push({ id: st.id, name: st.name, niche: st.niche, currency: 'COP' });
      var totalWeight = 0;
      st.products.forEach(function (p) {
        totalWeight += p.weight;
        products.push({ storeId: st.id, title: p.title, inventory: p.inventory, tracked: true });
      });

      var own = [];
      for (var d = 60; d >= 0; d--) {
        var day0 = today0 - d * DAY;
        var key = dayKey(day0 + 12 * HOUR, off);
        var rnd = mulberry32(hashString(st.id + key));
        var weekday = new Date(day0 + off * 60000 + 12 * HOUR).getUTCDay();
        var growth = 1 + (60 - d) * 0.0025;
        var count = Math.round(st.perDay * WEEKDAY_FACTOR[weekday] * growth * (0.86 + rnd() * 0.28));

        for (var i = 0; i < count; i++) {
          var hour = (6 + 20 * (rnd() + rnd()) / 2) % 24; // pico en la tarde, algo de madrugada
          var createdAt = day0 + Math.floor(hour * HOUR);
          var product = pickProduct(st.products, totalWeight, rnd());
          var qty = rnd() < 0.18 ? 2 : 1;
          var addOn = rnd() < 0.22 ? pickProduct(st.products, totalWeight, rnd()) : null;
          var cod = rnd() < 0.62;
          var cancelRoll = rnd();
          var shipRoll = rnd();
          var switchRoll = rnd();

          if (createdAt > now) continue; // el día en curso solo trae lo ya ocurrido

          // Producto agotado: la mayoría de esas compras se pierde.
          if (product.stockoutDaysAgo != null && d <= product.stockoutDaysAgo) {
            if (switchRoll < 0.85) continue;
            product = st.products[1];
          }
          if (addOn && (addOn === product || (addOn.stockoutDaysAgo != null && d <= addOn.stockoutDaysAgo))) addOn = null;

          var items = [{ title: product.title, qty: qty, amount: product.price * qty }];
          if (addOn) items.push({ title: addOn.title, qty: 1, amount: addOn.price });
          var total = items.reduce(function (sum, it) { return sum + it.amount; }, 0);

          var cancelRate = st.recentCancelRate && d <= 7 ? st.recentCancelRate : 0.05;
          var cancelled = cancelRoll < cancelRate;

          var age = now - createdAt;
          var shipChance;
          if (age > 7 * DAY) shipChance = 1;
          else if (age > 48 * HOUR) shipChance = st.backlog && age < 5 * DAY ? 0.7 : 0.995;
          else if (age > 20 * HOUR) shipChance = 0.8;
          else shipChance = 0.25;

          own.push({
            id: st.id + '-' + key + '-' + i, storeId: st.id, name: '', createdAt: createdAt,
            total: total, cancelled: cancelled, fulfilled: !cancelled && shipRoll < shipChance,
            cod: cod, items: items
          });
        }
      }
      own.sort(function (a, b) { return a.createdAt - b.createdAt; });
      own.forEach(function (o, idx) { o.name = '#' + (st.orderBase + idx); orders.push(o); });
    });

    return { stores: stores, products: products, orders: orders };
  }

  return {
    RULES: RULES,
    DEFAULT_TZ_OFFSET_MIN: DEFAULT_TZ_OFFSET_MIN,
    startOfDay: startOfDay, dayKey: dayKey, shortDate: shortDate, longDate: longDate,
    fmtInt: fmtInt, fmtMoney: fmtMoney, fmtMoneyCompact: fmtMoneyCompact,
    fmtDecimal: fmtDecimal, fmtPct: fmtPct, pctChange: pctChange,
    buildOverview: buildOverview, buildBrief: buildBrief, renderBriefText: renderBriefText,
    generateDemo: generateDemo
  };
});
