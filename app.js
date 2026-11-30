/*
 * Pulso · interfaz del panel.
 *
 * Funciona de dos maneras con el mismo código:
 *   - Con el servidor (server.js): pide los datos a /api y puede leer Shopify,
 *     redactar con IA y enviar por WhatsApp.
 *   - Sin servidor (el archivo abierto o alojado como página estática): genera
 *     los datos de demostración en el navegador y simula el envío.
 */
(function () {
  'use strict';

  var Core = window.PulsoCore;
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var $ = function (id) { return document.getElementById(id); };

  var state = {
    days: 7,
    hidden: {},        // tiendas ocultas por el filtro
    view: 'chart',
    status: null,
    overview: null,
    colors: {},        // id de tienda -> color fijo (el color sigue a la tienda, no a su posición)
    demo: null,
    standalone: true
  };

  /* ---------- utilidades de DOM ---------- */

  function append(el, children) {
    for (var i = 0; i < children.length; i++) {
      var c = children[i];
      if (c == null || c === false) continue;
      if (Array.isArray(c)) append(el, c);
      else el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  // Los nombres de tiendas y productos vienen de fuera: siempre entran como texto, nunca como HTML.
  function h(tag, attrs) {
    var el = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === 'class') el.className = attrs[k];
      else if (k === 'style') el.style.cssText = attrs[k];
      else if (attrs[k] != null) el.setAttribute(k, attrs[k]);
    }
    return append(el, Array.prototype.slice.call(arguments, 2));
  }
  function s(tag, attrs) {
    var el = document.createElementNS(SVG_NS, tag);
    for (var k in attrs || {}) if (attrs[k] != null) el.setAttribute(k, attrs[k]);
    return append(el, Array.prototype.slice.call(arguments, 2));
  }
  function clear(el) { el.textContent = ''; return el; }
  function localTime(ts, off) { return new Date(ts + off * 60000).toISOString().slice(11, 16); }
  function truncate(text, max) { return text.length > max ? text.slice(0, max - 1) + '…' : text; }

  /* ---------- acceso a datos ---------- */

  function getJson(url, options) {
    return fetch(url, options).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) throw new Error(body.error || ('El servidor respondió ' + res.status));
        return body;
      });
    });
  }

  function detectServer() {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 2000);
    return fetch('api/status', { cache: 'no-store', signal: ctrl.signal })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (body) { return body && body.app === 'pulso' ? body : null; })
      .catch(function () { return null; })
      .then(function (result) { clearTimeout(timer); return result; });
  }

  function selectedIds() {
    var o = state.overview;
    if (!o) return [];
    var any = Object.keys(state.hidden).length > 0;
    if (!any) return [];
    return o.storeList.filter(function (st) { return !state.hidden[st.id]; }).map(function (st) { return st.id; });
  }

  var api = {
    overview: function (fresh) {
      var ids = selectedIds();
      if (state.standalone) {
        if (!state.demo || fresh) state.demo = Core.generateDemo(Date.now());
        var o = Core.buildOverview(state.demo, { days: state.days, storeIds: ids, now: Date.now() });
        o.mode = 'demo'; o.syncedAt = Date.now(); o.errors = [];
        return Promise.resolve(o);
      }
      return getJson('api/overview?days=' + state.days + '&stores=' + encodeURIComponent(ids.join(',')) + (fresh ? '&fresh=1' : ''));
    },
    brief: function () {
      if (state.standalone) {
        if (!state.demo) state.demo = Core.generateDemo(Date.now());
        var brief = Core.buildBrief(state.demo, { now: Date.now() });
        return Promise.resolve({ text: Core.renderBriefText(brief), source: 'rules', brief: brief });
      }
      return getJson('api/brief', { method: 'POST' });
    },
    send: function (text) {
      if (state.standalone) return Promise.resolve({ ok: true, simulated: true, results: [] });
      return getJson('api/whatsapp/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text })
      });
    }
  };

  /* ---------- encabezado y filtros ---------- */

  function renderMeta() {
    var o = state.overview;
    var pill = $('modePill');
    if (o.mode === 'live') {
      pill.className = 'mode mode--live';
      pill.textContent = 'En vivo · ' + o.storeList.length + (o.storeList.length === 1 ? ' tienda Shopify' : ' tiendas Shopify');
    } else {
      pill.className = 'mode';
      pill.textContent = 'Modo demo · datos ficticios';
    }
    var time = localTime(o.syncedAt, o.tzOffsetMin);
    $('syncedAt').textContent = 'Actualizado a las ' + time;

    clear($('todayNow'));
    append($('todayNow'), ['Hoy hasta las ' + localTime(o.generatedAt, o.tzOffsetMin) + ': ',
      h('strong', null, Core.fmtMoneyCompact(o.today.revenue)), ' en ' + Core.fmtInt(o.today.orders) +
      (o.today.orders === 1 ? ' pedido' : ' pedidos')]);

    var notice = clear($('notice'));
    notice.hidden = !o.errors.length;
    o.errors.forEach(function (e) { notice.appendChild(h('p', null, h('strong', null, e.store + ': '), e.message)); });
  }

  function renderChips() {
    var box = clear($('storeChips'));
    state.overview.storeList.forEach(function (st) {
      var on = !state.hidden[st.id];
      var chip = h('button', { type: 'button', class: 'chip', 'aria-pressed': on ? 'true' : 'false' },
        h('span', { class: 'chip__dot', style: 'background:' + state.colors[st.id] }), st.name);
      chip.addEventListener('click', function () {
        var visible = state.overview.storeList.filter(function (x) { return !state.hidden[x.id]; });
        if (on && visible.length === 1) return; // siempre queda al menos una tienda
        if (on) state.hidden[st.id] = true; else delete state.hidden[st.id];
        load(false);
      });
      box.appendChild(chip);
    });
  }

  /* ---------- cifras ---------- */

  function deltaNode(value, opts) {
    opts = opts || {};
    if (value == null) return h('span', { class: 'delta' }, 'Sin referencia');
    var up = value > 0;
    var flat = Math.abs(value) < (opts.points ? 0.05 : 0.005);
    var good = flat ? null : (opts.upIsBad ? !up : up);
    var text = opts.points
      ? (flat ? '0 pts' : (up ? '+' : '−') + Core.fmtDecimal(Math.abs(value)) + ' pts')
      : (flat ? '0 %' : Core.fmtPct(value, true));
    var arrow = flat ? '' : (up ? '▲ ' : '▼ ');
    return h('span', { class: 'delta' + (good == null ? '' : good ? ' delta--good' : ' delta--bad') }, arrow + text);
  }

  function renderKpis() {
    var o = state.overview, t = o.totals;
    var versus = ' frente a los ' + o.range.days + ' días anteriores';
    var tiles = [
      { label: 'Ventas', value: Core.fmtMoneyCompact(t.revenue), title: Core.fmtMoney(t.revenue), delta: deltaNode(t.deltaRevenue), note: versus },
      { label: 'Pedidos', value: Core.fmtInt(t.orders), delta: deltaNode(t.deltaOrders), note: versus },
      { label: 'Ticket promedio', value: Core.fmtMoney(t.aov), delta: deltaNode(t.deltaAov), note: versus },
      { label: 'Pago contraentrega', value: Core.fmtPct(t.codShare), note: 'de los pedidos del periodo' },
      { label: 'Pedidos cancelados', value: Core.fmtPct(t.cancelRate), delta: deltaNode(t.deltaCancelPoints, { points: true, upIsBad: true }), note: versus }
    ];
    var box = clear($('kpis'));
    tiles.forEach(function (tile) {
      box.appendChild(h('div', { class: 'kpi' },
        h('p', { class: 'kpi__label' }, tile.label),
        h('p', { class: 'kpi__value', title: tile.title }, tile.value),
        h('p', { class: 'kpi__delta' }, tile.delta, tile.note)));
    });
  }

  /* ---------- gráfico de ventas ---------- */

  function niceScale(max, ticks) {
    if (max <= 0) return { max: 1, step: 1 };
    var raw = max / ticks;
    var pow = Math.pow(10, Math.floor(Math.log10(raw)));
    var step = pow * 10;
    [1, 2, 2.5, 5, 10].some(function (m) { if (m * pow >= raw) { step = m * pow; return true; } return false; });
    return { max: Math.ceil(max / step) * step, step: step };
  }
  function axisLabel(v, top) {
    if (v === 0) return '$0';
    if (top >= 1e6) return '$' + String(Math.round(v / 1e5) / 10).replace('.', ',') + ' M';
    if (top >= 1e3) return '$' + Math.round(v / 1e3) + ' mil';
    return '$' + Math.round(v);
  }

  var tip = null;
  function showTip(node, clientX, clientY) {
    tip = tip || $('tip');
    clear(tip).appendChild(node);
    tip.hidden = false;
    var w = tip.offsetWidth, hgt = tip.offsetHeight;
    var x = clientX + 16, y = clientY - hgt / 2;
    if (x + w > window.innerWidth - 8) x = clientX - w - 16;
    if (x < 8) x = 8;
    y = Math.max(8, Math.min(y, window.innerHeight - hgt - 8));
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  }
  function hideTip() { if (tip) tip.hidden = true; }

  function renderLegend() {
    var o = state.overview;
    var box = clear($('legend'));
    box.hidden = o.stores.length < 2;
    o.stores.forEach(function (st) {
      box.appendChild(h('li', null, h('span', { class: 'legend__key', style: 'border-color:' + state.colors[st.id] }), st.name));
    });
  }

  function renderChart() {
    var o = state.overview;
    var box = clear($('chart'));
    hideTip();
    $('chartSub').textContent = 'Del ' + Core.shortDate(o.range.from) + ' al ' + Core.shortDate(o.range.to) +
      ', días cerrados y sin pedidos cancelados';

    var W = box.clientWidth || 640, H = box.clientHeight || 300;
    var narrow = W < 520;
    var m = { t: 14, r: narrow ? 14 : 116, b: 30, l: 52 };
    var iw = W - m.l - m.r, ih = H - m.t - m.b;
    var dates = o.series.dates, n = dates.length;
    var stores = o.stores;

    var max = 0;
    stores.forEach(function (st) { o.series.byStore[st.id].forEach(function (v) { if (v > max) max = v; }); });
    var scale = niceScale(max, 4);
    var x = function (i) { return m.l + (n === 1 ? iw / 2 : i * iw / (n - 1)); };
    var y = function (v) { return m.t + ih - (v / scale.max) * ih; };

    var svg = s('svg', {
      width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, tabindex: 0, role: 'img',
      'aria-label': 'Ventas por día de ' + stores.length + ' tiendas en los últimos ' + n +
        ' días. Usa las flechas izquierda y derecha para leer cada día; la vista Tabla tiene todas las cifras.'
    });

    for (var v = 0; v <= scale.max + scale.step / 2; v += scale.step) {
      svg.appendChild(s('line', { class: v === 0 ? 'axis-line' : 'grid-line', x1: m.l, x2: m.l + iw, y1: y(v), y2: y(v) }));
      svg.appendChild(s('text', { x: m.l - 8, y: y(v) + 4, 'text-anchor': 'end' }, axisLabel(v, scale.max)));
    }

    var every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 64))));
    for (var i = n - 1; i >= 0; i -= every) {
      svg.appendChild(s('text', {
        x: x(i), y: H - 8, 'text-anchor': narrow && i === n - 1 ? 'end' : 'middle'
      }, Core.shortDate(dates[i])));
    }

    var ends = [];
    stores.forEach(function (st) {
      var vals = o.series.byStore[st.id];
      var d = vals.map(function (val, idx) { return (idx ? 'L' : 'M') + x(idx).toFixed(1) + ' ' + y(val).toFixed(1); }).join(' ');
      svg.appendChild(s('path', { class: 'series', d: d, stroke: state.colors[st.id] }));
      ends.push({ st: st, y: y(vals[n - 1]), labelY: y(vals[n - 1]) });
    });

    // Etiquetas al final de cada línea. Si chocan se separan y una guía las une con su línea.
    if (!narrow) {
      ends.sort(function (a, b) { return a.labelY - b.labelY; });
      for (var k = 1; k < ends.length; k++) {
        if (ends[k].labelY - ends[k - 1].labelY < 16) ends[k].labelY = ends[k - 1].labelY + 16;
      }
      var overflow = ends.length ? ends[ends.length - 1].labelY - (m.t + ih) : 0;
      if (overflow > 0) ends.forEach(function (e) { e.labelY -= overflow; });
      ends.forEach(function (e) {
        var lx = m.l + iw + 14;
        if (Math.abs(e.labelY - e.y) > 3) {
          svg.appendChild(s('line', { class: 'leader', x1: x(n - 1) + 7, y1: e.y, x2: lx - 3, y2: e.labelY }));
        }
        svg.appendChild(s('text', { class: 'endlabel', x: lx, y: e.labelY + 4 }, truncate(e.st.name, 15)));
      });
    }
    ends.forEach(function (e) {
      svg.appendChild(s('circle', { class: 'dot', cx: x(n - 1), cy: e.y, r: 4.5, fill: state.colors[e.st.id] }));
    });

    // Capa de lectura: una línea vertical busca el día y el recuadro lista todas las tiendas.
    var cross = s('g', { visibility: 'hidden' });
    var crossLine = s('line', { class: 'cross', y1: m.t, y2: m.t + ih });
    cross.appendChild(crossLine);
    var crossDots = stores.map(function (st) {
      var dot = s('circle', { class: 'dot', r: 4.5, fill: state.colors[st.id] });
      cross.appendChild(dot);
      return dot;
    });
    svg.appendChild(cross);
    var hit = s('rect', { x: m.l - 10, y: m.t, width: iw + 20, height: ih + m.b, fill: 'transparent' });
    svg.appendChild(hit);

    var current = null;
    function tipFor(idx) {
      var rows = stores.map(function (st) { return { st: st, value: o.series.byStore[st.id][idx] }; })
        .sort(function (a, b) { return b.value - a.value; });
      var total = rows.reduce(function (sum, r) { return sum + r.value; }, 0);
      return h('div', null,
        h('p', { class: 'tip__title' }, Core.longDate(dates[idx])),
        rows.map(function (r) {
          return h('p', { class: 'tip__row' }, h('span', { class: 'tip__key', style: 'border-color:' + state.colors[r.st.id] }),
            r.st.name, h('strong', null, Core.fmtMoneyCompact(r.value)));
        }),
        rows.length > 1 ? h('p', { class: 'tip__row tip__total' }, 'Total', h('strong', null, Core.fmtMoneyCompact(total))) : null);
    }
    function focusDay(idx, clientX, clientY) {
      current = idx;
      cross.setAttribute('visibility', 'visible');
      crossLine.setAttribute('x1', x(idx)); crossLine.setAttribute('x2', x(idx));
      stores.forEach(function (st, si) {
        crossDots[si].setAttribute('cx', x(idx));
        crossDots[si].setAttribute('cy', y(o.series.byStore[st.id][idx]));
      });
      if (clientX == null) {
        var rect = svg.getBoundingClientRect();
        clientX = rect.left + x(idx) * (rect.width / W);
        clientY = rect.top + rect.height / 2;
      }
      showTip(tipFor(idx), clientX, clientY);
    }
    function leave() { current = null; cross.setAttribute('visibility', 'hidden'); hideTip(); }

    hit.addEventListener('pointermove', function (ev) {
      var rect = svg.getBoundingClientRect();
      var px = (ev.clientX - rect.left) * (W / rect.width);
      var idx = n === 1 ? 0 : Math.round((px - m.l) / iw * (n - 1));
      focusDay(Math.max(0, Math.min(n - 1, idx)), ev.clientX, ev.clientY);
    });
    hit.addEventListener('pointerleave', leave);
    svg.addEventListener('keydown', function (ev) {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault();
      var idx = current == null ? n - 1 : current + (ev.key === 'ArrowLeft' ? -1 : 1);
      focusDay(Math.max(0, Math.min(n - 1, idx)));
    });
    svg.addEventListener('focus', function () { if (current == null && svg.matches(':focus-visible')) focusDay(n - 1); });
    svg.addEventListener('blur', leave);

    box.appendChild(svg);
  }

  function renderChartTable() {
    var o = state.overview;
    var head = h('tr', null, h('th', null, 'Fecha'),
      o.stores.map(function (st) { return h('th', null, st.name); }),
      o.stores.length > 1 ? h('th', null, 'Total') : null);
    var body = o.series.dates.map(function (date, idx) {
      var total = 0;
      var cells = o.stores.map(function (st) {
        var v = o.series.byStore[st.id][idx]; total += v;
        return h('td', null, Core.fmtMoney(v));
      });
      return h('tr', null, h('td', null, Core.shortDate(date)), cells, o.stores.length > 1 ? h('td', null, Core.fmtMoney(total)) : null);
    });
    clear($('chartTable')).appendChild(h('table', null, h('thead', null, head), h('tbody', null, body)));
  }

  function applyView() {
    var chart = state.view === 'chart';
    $('chart').hidden = !chart;
    $('legend').hidden = !chart || state.overview.stores.length < 2;
    $('chartTable').hidden = chart;
    if (chart) renderChart(); else hideTip();
  }

  /* ---------- alertas, tiendas, productos, inventario ---------- */

  var STATUS = {
    critical: { label: 'Crítico', glyph: '!' },
    warning: { label: 'Atención', glyph: '!' },
    ok: { label: 'Estable', glyph: '✓' }
  };
  function icon(level) { return h('span', { class: 'ico ico--' + level, 'aria-hidden': 'true' }, STATUS[level].glyph); }
  function statusNode(level, label) { return h('span', { class: 'status' }, icon(level), label || STATUS[level].label); }

  function renderAlerts() {
    var alerts = state.overview.alerts;
    var crit = alerts.filter(function (a) { return a.severity === 'critical'; }).length;
    var warn = alerts.length - crit;
    $('alertsSub').textContent = alerts.length
      ? crit + (crit === 1 ? ' crítica' : ' críticas') + ' y ' + warn + ' de atención, según el estado actual'
      : 'Estado actual de las tiendas seleccionadas';
    var box = clear($('alerts'));
    if (!alerts.length) {
      box.appendChild(h('li', { class: 'empty' }, 'Sin alertas activas. Las reglas revisan ventas, despachos, cancelaciones e inventario.'));
      return;
    }
    alerts.forEach(function (a) {
      box.appendChild(h('li', { class: 'alert alert--' + a.severity },
        icon(a.severity),
        h('p', { class: 'alert__title' }, a.title + ' ', h('span', { class: 'alert__store' }, '· ' + a.storeName),
          h('span', { class: 'visually-hidden' }, ' (' + STATUS[a.severity].label + ')')),
        h('p', { class: 'alert__detail' }, a.detail)));
    });
  }

  function renderStores() {
    var o = state.overview;
    $('storesSub').textContent = 'Últimos ' + o.range.days + ' días frente a los ' + o.range.days + ' anteriores';
    var head = h('tr', null, ['Tienda', 'Ventas', 'Variación', 'Pedidos', 'Ticket', 'Cancelados', 'Sin despachar +48 h']
      .map(function (t) { return h('th', null, t); }), h('th', { class: 'left' }, 'Estado'));
    var rows = o.stores.map(function (st) {
      return h('tr', null,
        h('td', null, h('div', { class: 'storecell' },
          h('span', { class: 'storecell__dot', style: 'background:' + state.colors[st.id] }),
          h('div', null, st.name, st.niche ? h('small', null, st.niche) : null))),
        h('td', { title: Core.fmtMoney(st.revenue) }, Core.fmtMoneyCompact(st.revenue)),
        h('td', null, deltaNode(st.delta)),
        h('td', null, Core.fmtInt(st.orders)),
        h('td', null, Core.fmtMoney(st.aov)),
        h('td', null, Core.fmtPct(st.cancelRate)),
        h('td', null, Core.fmtInt(st.late)),
        h('td', { class: 'left' }, statusNode(st.status)));
    });
    clear($('storesTable')).appendChild(h('table', null, h('thead', null, head), h('tbody', null, rows)));
  }

  function renderProducts() {
    var list = state.overview.topProducts;
    var box = clear($('products'));
    if (!list.length) { box.appendChild(h('p', { class: 'empty' }, 'No hay ventas en este periodo.')); return; }
    var max = list[0].revenue || 1;
    list.forEach(function (p) {
      box.appendChild(h('div', { class: 'bar' },
        h('p', { class: 'bar__name' }, p.title + ' ', h('small', null, '· ' + p.storeName)),
        h('p', { class: 'bar__value', title: Core.fmtMoney(p.revenue) }, Core.fmtMoneyCompact(p.revenue) + ' ',
          h('small', null, '· ' + Core.fmtInt(p.units) + ' uds.')),
        h('div', { class: 'bar__track' }, h('div', { class: 'bar__fill', style: 'width:' + (p.revenue / max * 100).toFixed(1) + '%' }))));
    });
  }

  function renderStock() {
    var list = state.overview.stock;
    var box = clear($('stock'));
    if (!list.length) {
      box.appendChild(h('p', { class: 'empty' }, 'Ningún producto está por debajo de ' + Core.RULES.stockCoverageDays + ' días de cobertura.'));
      return;
    }
    var head = h('tr', null, h('th', null, 'Producto'), h('th', null, 'Inventario'), h('th', null, 'Venta diaria'),
      h('th', null, 'Cobertura'), h('th', { class: 'left' }, 'Estado'));
    var rows = list.map(function (p) {
      return h('tr', null,
        h('td', { class: 'wrap' }, h('div', { class: 'storecell' }, h('div', null, p.title, h('small', null, p.storeName)))),
        h('td', null, Core.fmtInt(p.inventory)),
        h('td', null, Core.fmtDecimal(p.perDay) + ' uds.'),
        h('td', null, p.inventory > 0 ? Core.fmtDecimal(p.coverageDays) + ' días' : '0 días'),
        h('td', { class: 'left' }, statusNode(p.level, p.level === 'critical' ? 'Agotado' : 'Se agota pronto')));
    });
    box.appendChild(h('table', null, h('thead', null, head), h('tbody', null, rows)));
  }

  /* ---------- resumen por WhatsApp ---------- */

  function renderPreview() {
    var box = clear($('briefPreview'));
    $('briefText').value.split('\n').forEach(function (line) {
      var p = h('p');
      // *negrita* al estilo de WhatsApp
      line.split(/(\*[^*\n]+\*)/).forEach(function (part) {
        if (/^\*[^*]+\*$/.test(part)) p.appendChild(h('strong', null, part.slice(1, -1)));
        else if (part) p.appendChild(document.createTextNode(part));
      });
      box.appendChild(p);
    });
  }

  function whatsappReady() {
    return !state.standalone && state.status.integrations.whatsapp.connected;
  }

  function loadBrief() {
    var btn = $('briefBtn');
    btn.disabled = true;
    $('briefSource').textContent = 'Generando el resumen…';
    return api.brief().then(function (res) {
      $('briefText').value = res.text;
      renderPreview();
      var source;
      if (res.source === 'ai') source = 'Redactado con IA (' + res.model + ') a partir de las cifras calculadas por el panel.';
      else if (res.warning) source = res.warning;
      else source = 'Redactado por reglas. Con una clave de API en el servidor, lo redacta Claude con estas mismas cifras.';
      $('briefSource').textContent = source;
    }).catch(function (err) {
      $('briefSource').textContent = 'No se pudo generar el resumen: ' + err.message;
    }).then(function () { btn.disabled = false; });
  }

  function renderSendArea() {
    var ready = whatsappReady();
    $('sendBtn').textContent = ready ? 'Enviar por WhatsApp' : 'Simular envío';
    $('briefTo').textContent = ready
      ? 'Destinatarios: ' + state.status.integrations.whatsapp.recipients.join(', ')
      : 'WhatsApp sin configurar: el botón simula el envío y no sale ningún mensaje.';
  }

  function sendBrief() {
    var text = $('briefText').value.trim();
    var out = $('sendStatus');
    out.className = 'sendstatus';
    if (!text) { out.className = 'sendstatus is-error'; out.textContent = 'El mensaje está vacío.'; return; }
    var btn = $('sendBtn');
    btn.disabled = true;
    out.textContent = 'Enviando…';
    api.send(text).then(function (res) {
      if (res.simulated) {
        out.className = 'sendstatus is-ok';
        out.textContent = 'Envío simulado a las ' + localTime(Date.now(), state.overview.tzOffsetMin) +
          '. Con WhatsApp configurado, este texto llega a los destinatarios definidos en el servidor.';
        return;
      }
      var okList = res.results.filter(function (r) { return r.ok; });
      var bad = res.results.filter(function (r) { return !r.ok; });
      out.className = 'sendstatus ' + (bad.length ? 'is-error' : 'is-ok');
      out.textContent = (okList.length ? 'Meta aceptó el mensaje para ' + okList.map(function (r) { return r.to; }).join(', ') + '. ' : '') +
        (bad.length ? 'Falló para ' + bad.map(function (r) { return r.to + ' (' + r.error + ')'; }).join('; ') + '.' : '');
    }).catch(function (err) {
      out.className = 'sendstatus is-error';
      out.textContent = 'No se pudo enviar: ' + err.message;
    }).then(function () { btn.disabled = false; });
  }

  /* ---------- integraciones ---------- */

  function renderIntegrations() {
    var st = state.status.integrations;
    var items = [
      { name: 'Shopify', on: st.shopify.connected,
        state: st.shopify.connected ? 'Conectado · ' + st.shopify.stores + (st.shopify.stores === 1 ? ' tienda' : ' tiendas') : 'Modo demo',
        desc: 'Admin API GraphQL: pedidos, productos e inventario de varias tiendas en un solo tablero.' },
      { name: 'WhatsApp', on: st.whatsapp.connected,
        state: st.whatsapp.connected ? 'Conectado' : 'Envío simulado',
        desc: 'Cloud API de Meta: resumen diario a demanda o programado, en texto libre o con plantilla aprobada.' },
      { name: 'IA', on: st.ai.connected,
        state: st.ai.connected ? 'Conectado · ' + st.ai.model : 'Redacción por reglas',
        desc: 'Claude redacta y prioriza el resumen con las cifras ya calculadas; si falla, sale la versión por reglas.' },
      { name: 'Siguientes conectores', on: false, state: 'Hoja de ruta',
        desc: 'Dropi para guías y novedades de entrega, Meta Ads y TikTok Ads para gasto y retorno por tienda.' }
    ];
    var box = clear($('integrations'));
    items.forEach(function (it) {
      box.appendChild(h('li', null,
        h('p', { class: 'integ__name' }, it.name),
        h('span', { class: 'integ__state' + (it.on ? ' integ__state--on' : '') }, it.state),
        h('p', { class: 'integ__desc' }, it.desc)));
    });
  }

  /* ---------- ciclo de carga ---------- */

  var PALETTE = ['--s1', '--s2', '--s3', '--s4', '--s5', '--s6', '--s7', '--s8'];

  function renderAll() {
    var o = state.overview;
    o.storeList.forEach(function (st, i) {
      if (!state.colors[st.id]) state.colors[st.id] = 'var(' + PALETTE[Math.min(i, PALETTE.length - 1)] + ')';
    });
    renderMeta();
    renderChips();
    renderKpis();
    renderLegend();
    renderChartTable();
    renderAlerts();
    renderStores();
    renderProducts();
    renderStock();
    applyView(); // al final: el alto del gráfico depende de la tarjeta de alertas
  }

  function load(fresh) {
    var main = $('main');
    main.classList.add('is-loading'); // se conserva lo anterior, atenuado, mientras llegan los datos
    $('syncBtn').disabled = true;
    return api.overview(fresh).then(function (o) {
      state.overview = o;
      renderAll();
    }).catch(function (err) {
      var notice = clear($('notice'));
      notice.hidden = false;
      notice.appendChild(h('p', null, h('strong', null, 'No se pudieron cargar los datos. '), err.message));
    }).then(function () {
      main.classList.remove('is-loading');
      $('syncBtn').disabled = false;
    });
  }

  function bind() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-days]'), function (btn) {
      btn.addEventListener('click', function () {
        state.days = Number(btn.getAttribute('data-days'));
        Array.prototype.forEach.call(document.querySelectorAll('[data-days]'), function (b) {
          b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
        });
        load(false);
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-view]'), function (btn) {
      btn.addEventListener('click', function () {
        state.view = btn.getAttribute('data-view');
        Array.prototype.forEach.call(document.querySelectorAll('[data-view]'), function (b) {
          b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
        });
        applyView();
      });
    });
    $('syncBtn').addEventListener('click', function () { load(true); });
    $('briefBtn').addEventListener('click', loadBrief);
    $('briefText').addEventListener('input', renderPreview);
    $('sendBtn').addEventListener('click', sendBrief);

    var pending = null;
    var lastSize = '';
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        var size = $('chart').clientWidth + 'x' + $('chart').clientHeight;
        if (!state.overview || state.view !== 'chart' || size === lastSize) return;
        lastSize = size;
        cancelAnimationFrame(pending);
        pending = requestAnimationFrame(renderChart);
      }).observe($('chart'));
    }
    window.addEventListener('scroll', hideTip, { passive: true });
  }

  function init() {
    bind();
    detectServer().then(function (status) {
      state.standalone = !status;
      state.status = status || {
        app: 'pulso', mode: 'demo',
        integrations: { shopify: { connected: false, stores: 0 }, whatsapp: { connected: false, recipients: [] }, ai: { connected: false } }
      };
      renderIntegrations();
      renderSendArea();
      return load(false);
    }).then(loadBrief);
  }

  init();
})();
