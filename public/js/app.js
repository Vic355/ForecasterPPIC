/* Rencana Buffer (Saran Buffer v3.1): login (demo), load files by hand, run the M9 model in the browser (ONNX, no server),
   then choose a plan (Minimum / Standard / Custom), adjust per category or per SKU, and save the plan as an Excel file. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var fmt0 = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 });
  var N = function (v) { return v === null || v === undefined || isNaN(v) ? '–' : fmt0.format(Math.round(v)); };
  var sg = function (v) { return (v > 0 ? '+' : v < 0 ? '−' : '') + N(Math.abs(v)); };
  var ML = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  var mlab = function (m) { return ML[+m.slice(5, 7)] + ' ' + m.slice(2, 4); };
  var PL = { min: 'Plan Minimum', std: 'Plan Standard', cus: 'Plan Custom' };
  var BASEL = { excel: 'Rumus Excel', min: 'Plan Minimum', p95: 'Plan Standard' };
  var FL = { hq: 'HQ jauh dari demand estimate', under: 'di bawah Kisaran Buffer Sugesti', over: 'di atas Kisaran Buffer Sugesti' };

  var app = {
    closings: {}, forecast: null, machFile: {}, machSrc: null, log: [], res: null, model: { st: 'idle', err: null }, user: null,
    ui: { plan: 'std', base: 'excel', open: {}, tot: {}, pin: {}, lockS: {}, lockG: {}, panel: null, showHq: true, filt: null }
  };

  /* ---------- reading files ---------- */
  function kindOf(wb, name) {
    if (machMapFromWorkbook(wb)) return 'mesin';
    if (/forecast/i.test(name)) return 'forecast';
    if (/closing|daily\s*report/i.test(name)) return 'closing';
    for (var i = 0; i < Math.min(5, wb.SheetNames.length); i++) if (fcSheetScore(gridFromSheet(wb.Sheets[wb.SheetNames[i]])) >= 4) return 'forecast';
    return 'closing';
  }
  function monthOf(wb, name) {
    var m = guessMonth(name);
    for (var i = 0; i < Math.min(3, wb.SheetNames.length) && !m; i++) { var g = gridFromSheet(wb.Sheets[wb.SheetNames[i]]); for (var r = 0; r < Math.min(6, g.rows) && !m; r++) for (var c = 0; c < Math.min(10, g.cols) && !m; c++) m = guessMonth(String(g.get(r, c) || '')); }
    return m;
  }
  function addWorkbook(file, wb, force) {
    var kind = force || kindOf(wb, file.name), plant = $('plant').value.trim();
    if (kind === 'mesin') { var mm = machMapFromWorkbook(wb); Object.keys(mm).forEach(function (k) { app.machFile[k] = mm[k]; }); app.machSrc = file.name; return ['ok', 'daftar Material → Mesin, ' + Object.keys(mm).length + ' SKU']; }
    var month = monthOf(wb, file.name);
    if (kind === 'forecast') {
      var best = null, bs = 0; wb.SheetNames.forEach(function (nm) { var s = fcSheetScore(gridFromSheet(wb.Sheets[nm])); if (s > bs) { bs = s; best = nm; } });
      if (!best) return ['bad', 'Forecast HQ: tidak ada lembar dengan Article Code'];
      var f = parseForecastGrid(gridFromSheet(wb.Sheets[best]));
      if (f.error) return ['bad', 'Forecast HQ: ' + f.error];
      if (!month) { var cm = Object.keys(app.closings).sort().pop(); month = cm ? addMonths(cm, 1) : null; }
      if (!month) return ['bad', 'Forecast HQ: bulan tidak terbaca dari nama file (mis. "Sales Forecast Nov 2026")'];
      app.forecast = { month: month, name: file.name, sheet: best, rows: f.res.rows };
      return ['ok', 'Forecast HQ ' + monthLabel(month) + ', ' + f.res.rows.length + ' SKU (lembar "' + best + '")'];
    }
    if (!month) return ['bad', 'closing: bulan tidak terbaca dari nama file (mis. "CLOSING OCT\'26")'];
    var name = null, sc = 0;
    wb.SheetNames.forEach(function (nm) { var s = sheetScore(nm, gridFromSheet(wb.Sheets[nm]), plant); if (s > sc) { sc = s; name = nm; } });
    if (!name) return ['bad', 'closing ' + monthLabel(month) + ': tidak ada lembar untuk plant ' + plant];
    var g = gridFromSheet(wb.Sheets[name]), lay = detect(g);
    if (lay.error) return ['bad', 'closing ' + monthLabel(month) + ': ' + lay.error];
    lay.unit = unitFromSheet(name);
    var missing = REQUIRED.filter(function (f) { return !(f in lay.columns); });
    if (missing.length) return ['bad', 'closing ' + monthLabel(month) + ': kolom wajib tidak ada: ' + missing.map(label).join(', ')];
    if (lay.unit === 'MT') return ['bad', 'closing ' + monthLabel(month) + ': lembar "' + name + '" dalam ton (MT)'];
    var res = extract(g, lay);
    app.closings[month] = { name: file.name, sheet: name, rows: res.rows, issues: res.issues };
    return ['ok', 'closing ' + monthLabel(month) + ', ' + res.rows.length + ' SKU (lembar "' + name + '")'];
  }
  function readFiles(files, force) {
    var list = Array.prototype.slice.call(files); if (!list.length) return;
    busy('Membaca ' + list.length + ' file…');
    var i = 0;
    (function next() {
      if (i >= list.length) { busy(null); render(); return; }
      var file = list[i++], fr = new FileReader();
      fr.onload = function () {
        try { var wb = XLSX.read(new Uint8Array(fr.result), { type: 'array' }); var r = addWorkbook(file, wb, force); app.log.unshift([r[0], file.name, r[1]]); }
        catch (e) { app.log.unshift(['bad', file.name, 'gagal dibaca: ' + e.message]); }
        setTimeout(next, 0);
      };
      fr.onerror = function () { app.log.unshift(['bad', file.name, 'gagal dibaca']); setTimeout(next, 0); };
      fr.readAsArrayBuffer(file);
    })();
  }

  /* ---------- SKUs from the closings (same joins as the PR 30 site) ---------- */
  function buildSkus() {
    var cms = Object.keys(app.closings).sort(), latest = cms[cms.length - 1], target = latest ? addMonths(latest, 1) : null;
    var skus = [], byNomat = {}, byArt = {};
    var find = function (nm, a) { return (nm && byNomat[nm]) || (a && byArt[a]) || null; };
    var make = function (nm, a) { var s = { key: nm || a, nomat: nm, art: a, name: null, oi: {}, orig: {}, fhq: {}, ext: {}, fs: null, buf0: null }; skus.push(s); if (nm) byNomat[nm] = s; if (a) byArt[a] = s; return s; };
    cms.forEach(function (mo) {
      app.closings[mo].rows.forEach(function (r) {
        var s = find(r.nomat, r.article_code) || make(r.nomat, r.article_code);
        if (r.nomat && !s.nomat) { s.nomat = r.nomat; byNomat[r.nomat] = s; } if (r.article_code && !s.art) { s.art = r.article_code; byArt[r.article_code] = s; }
        if (r.nomat && s.nomat && r.nomat !== s.nomat) byNomat[r.nomat] = s;
        s.name = r.description || s.name;
        if (r.brand) s.brand = String(r.brand).trim(); if (r.category) s.category = String(r.category).trim();
        s.oi[mo] = r.order_in === null || r.order_in === undefined ? null : +r.order_in;
        s.orig[mo] = typeof r.forecast_hq_orig === 'number' ? r.forecast_hq_orig : null;
        if (mo === latest) { s.fs = typeof r.free_stock === 'number' ? r.free_stock : null; s.buf0 = typeof r.buffer_suggestion === 'number' ? r.buffer_suggestion : null; s.ket = r.keterangan || null; }
        if (r.hq_class) s.hqCls = r.hq_class;
        var x = s.ext[mo] = s.ext[mo] || { free: 0, soh: 0, st: [], w: [0, 0, 0, 0, 0], wt: 0, wn: 0 };
        x.free += typeof r.free_stock === 'number' ? r.free_stock : 0; x.soh += typeof r.stock_on_hand === 'number' ? r.stock_on_hand : 0;
        if (r.keterangan) x.st.push(String(r.keterangan));
        for (var i = 1; i <= 5; i++) { var v = r['order_in_w' + i]; if (typeof v === 'number') { x.w[i - 1] += v; x.wn++; } }
        var wt = typeof r.order_in_week_total === 'number' ? r.order_in_week_total : r.order_in_week_sum; if (typeof wt === 'number') x.wt += wt;
        if (r.category) s.extCat = String(r.category).trim(); if (r.brand) s.extBrand = String(r.brand).trim(); if (typeof r.doi_target_days === 'number') s.doi = r.doi_target_days;
      });
    });
    var fc = app.forecast && app.forecast.month === target ? app.forecast : null;
    if (fc) fc.rows.forEach(function (r) {
      var s = find(r.nomat, r.article_code) || make(r.nomat, r.article_code);
      if (!s.name) s.name = r.description;
      if (r.brand) s.brand = String(r.brand).trim(); if (r.category) s.category = String(r.category).trim();
      s.fhq[target] = typeof r.forecast_qty_ctn === 'number' ? r.forecast_qty_ctn : null;
    });
    return { skus: skus, cms: cms, latest: latest, target: target, fc: fc };
  }
  // Model input per article code (all Nomats of one article summed, as in training); shares split it back per Nomat.
  function panelOf(D) {
    var orig = {}, rows = D.skus.map(function (s) {
      var id = s.art ? 'A' + s.art : 'N' + s.nomat, months = {};
      D.cms.forEach(function (mo) {
        var x = s.ext[mo], o = s.oi[mo];
        if (o === undefined && !(s.orig[mo] > 0) && !x) return;
        months[mo] = { oi: o || 0, oi_hist: o === undefined || o === null ? 0 : o, f_orig: s.orig[mo] || 0, present: o !== undefined,
          free: x ? x.free : 0, soh: x ? x.soh : 0, status: x ? x.st.join(' | ') : '', w: x && x.wn ? x.w : [], wtotal: x && x.wn ? x.wt : null };
      });
      orig[id] = (orig[id] || 0) + (typeof s.fhq[D.target] === 'number' ? s.fhq[D.target] : 0);
      return { sku: id, key: s.key, cat: s.extCat || s.category || 'Other', brand: s.extBrand || s.brand || 'NA', desc: s.name || '', hq_class: s.hqCls || 'NA', doi_target: s.doi, months: months };
    }).filter(function (x) { return Object.keys(x.months).length; });
    var byId = {}, members = {};
    rows.forEach(function (x) {
      (members[x.sku] = members[x.sku] || []).push(x.key);
      var a = byId[x.sku]; if (!a) { byId[x.sku] = x; return; }
      Object.keys(x.months).forEach(function (mo) {
        var b = x.months[mo], t = a.months[mo];
        if (!t) { a.months[mo] = JSON.parse(JSON.stringify(b)); return; }
        ['oi', 'oi_hist', 'f_orig', 'free', 'soh'].forEach(function (k) { t[k] += b[k]; });
        t.present = t.present || b.present; if (b.status) t.status = t.status ? t.status + ' | ' + b.status : b.status;
        if (b.wtotal !== null) { t.w = [0, 1, 2, 3, 4].map(function (i) { return (t.w[i] || 0) + (b.w[i] || 0); }); t.wtotal = (t.wtotal || 0) + b.wtotal; }
      });
    });
    return { panel: { skus: Object.keys(byId).map(function (k) { return byId[k]; }) }, orig: orig, members: members };
  }
  function sharesOf(D, by, keys) {
    var ss = keys.map(function (k) { return by[k]; }).filter(Boolean);
    var w = ss.map(function (s) { return D.cms.slice(-3).reduce(function (a, mo) { return a + (s.oi[mo] || 0); }, 0); });
    if (!w.some(function (v) { return v > 0; })) w = ss.map(function (s) { return s.fhq[D.target] || 0; });
    if (!w.some(function (v) { return v > 0; })) w = ss.map(function () { return 1; });
    var t = w.reduce(function (a, b) { return a + b; }, 0), out = {}; ss.forEach(function (s, i) { out[s.key] = w[i] / t; });
    return out;
  }
  function machineOf(s) {
    var f = app.machFile[s.nomat] || app.machFile[s.key];
    if (f) { var k = String(f).trim().toLowerCase().replace(/\s+/g, ' '); return MACH_ALIAS[k] || String(f).trim(); }
    return null;
  }
  /* ---------- model ---------- */
  function initModel() {
    if (typeof M9 === 'undefined' || typeof ort === 'undefined') { app.model = { st: 'error', err: 'onnxruntime-web atau model/m9.js tidak termuat' }; return Promise.reject(new Error(app.model.err)); }
    if (app.model.p) return app.model.p;
    app.model.st = 'loading';
    try { ort.env.wasm.numThreads = 1; ort.env.wasm.wasmPaths = new URL('vendor/ort/', location.href).href; } catch (e) {}
    app.model.p = M9.load(new URL('model/', location.href).href, ort).then(function (P) { app.model.st = 'ready'; return P; }, function (e) { app.model = { st: 'error', err: String(e && e.message || e) }; throw e; });
    return app.model.p;
  }
  var runId = 0;
  function recompute() {
    var D = buildSkus();
    if (!D.cms.length) { app.res = null; render(); return; }
    var id = ++runId; busy('Menjalankan model v3.1…');
    initModel().then(function () {
      var job = panelOf(D), t0 = Date.now();
      return M9.predict(ort, job.panel, D.target, job.orig).then(function (rows) {
        if (id !== runId) return;
        var by = {}; D.skus.forEach(function (s) { by[s.key] = s; });
        var arts = rows.map(function (r) {
          var sh = sharesOf(D, by, job.members[r.sku] || []), lead = Object.keys(sh).sort(function (x, y) { return sh[y] - sh[x]; })[0], mc = lead ? machineOf(by[lead]) : null;
          return { key: r.sku, sku: r.sku, cat: r.cat, seg: r.segment, out: !!r.f.status_out, orig: r.f.F_orig, M9: r.M9, P95: r.P95, sh: sh,
            group: mc ? 'Mesin: ' + mc : r.cat, phaseOut: r.f.F_orig <= 0 || !!r.f.status_out };
        });
        app.res = { D: D, arts: arts, by: by, ms: Date.now() - t0 };
        build(); app.ui.pin = {}; app.ui.tot = {}; app.ui.lockS = {}; app.ui.lockG = {};
        busy(null); screen('main'); render();
      });
    }).catch(function (e) { if (id !== runId) return; busy(null); app.res = null; app.model.st = 'error'; app.model.err = String(e && e.message || e); render(); });
  }
  // Rows per Nomat with the buffer of each plan basis (Excel formula, Plan Minimum, Plan Standard) shared by the Nomat's share of the article.
  function build() {
    var R = app.res, D = R.D, last3 = D.cms.slice(-3), L = D.latest;
    var cp = function (a) { return { key: a.key, sku: a.sku, cat: a.cat, group: a.group, orig: a.orig, M9: a.M9, P95: a.P95, phaseOut: a.phaseOut }; };
    var base = R.arts.map(cp), lean = R.arts.map(cp);
    M9.buffer(base, 1, {}); M9.buffer(lean, 1e-9, {});
    var groups = {}, rows = [];
    R.arts.forEach(function (a, ix) {
      var b = base[ix], l = lean[ix], v = Math.max(0, a.P95 - a.orig), h = a.phaseOut ? 0 : v > 0 ? Math.max(v, 100) : 0;
      Object.keys(a.sh).forEach(function (k) {
        var s = R.by[k], f = a.sh[k], x = s.ext[L];
        var r = { key: k, s: s, grp: a.group, name: s.name || k, nomat: s.nomat || '', hq: typeof s.fhq[D.target] === 'number' ? s.fhq[D.target] : 0, est: a.M9 * f, p95: a.P95 * f, fs: s.fs || 0, soh: x ? x.soh : 0, ph: a.phaseOut,
          oi: D.cms.map(function (m) { return s.oi[m] === undefined ? null : s.oi[m]; }), hqh: D.cms.map(function (m) { return typeof s.orig[m] === 'number' ? s.orig[m] : null; }),
          wk: last3.map(function (m) { var e = s.ext[m]; return e && e.wn ? e.w.slice() : null; }),
          w: { excel: a.phaseOut ? 0 : b.Bmill * f, min: l.B * f, p95: h * f } };
        rows.push(r); (groups[a.group] = groups[a.group] || { g: a.group, rows: [] }).rows.push(r);
      });
    });
    Object.keys(groups).forEach(function (k) { groups[k].rows.sort(function (x, y) { return y.hq - x.hq || y.est - x.est; }); });
    R.rows = rows; R.G = Object.keys(groups).map(function (k) { return groups[k]; }).sort(function (x, y) { return sum(y.rows, 'hq') - sum(x.rows, 'hq'); });
    R.last3 = last3;
  }
  function sum(rows, f) { return rows.reduce(function (a, r) { return a + (typeof f === 'function' ? f(r) : r[f]); }, 0); }

  /* ---------- plan maths ---------- */
  var basisOf = function (plan, base) { return plan === 'cus' ? base : plan === 'min' ? 'min' : 'p95'; };
  var wOf = function (basis, r) { return r.w[basis]; };
  var low = function (r) { return Math.max(0, r.est - r.hq); }, high = function (r) { return Math.max(0, r.p95 - r.hq); };
  // buffer per SKU: typed or locked numbers stay; the rest of the total is shared by the plan's ratio; a share under 100 becomes 0
  function calc(g, plan, base) {
    var u = app.ui, cus = plan === 'cus', basis = basisOf(plan, base);
    if (cus && u.lockG[g.g]) return Object.assign({ locked: true, typed: true, zero: 0, over: false }, u.lockG[g.g]);
    var typed = cus ? u.tot[g.g] : undefined, pins = cus ? Object.assign({}, u.pin[g.g] || {}, u.lockS[g.g] || {}) : {};
    var T = typeof typed === 'number' ? typed : g.rows.reduce(function (a, r) { return a + wOf(basis, r); }, 0);
    var sp = 0, act = [];
    g.rows.forEach(function (r, i) { if (typeof pins[r.key] === 'number') sp += pins[r.key]; else if (wOf(basis, r) > 0) act.push(i); });
    var room = Math.max(0, T - sp), out = g.rows.map(function (r) { return typeof pins[r.key] === 'number' ? pins[r.key] : 0; }), live = act.slice();
    for (var it = 0; it < 6 && live.length; it++) {
      var sw0 = live.reduce(function (a, i) { return a + wOf(basis, g.rows[i]); }, 0), lw = live.filter(function (i) { return wOf(basis, g.rows[i]) * room / sw0 < 100; });
      if (!lw.length) break; live = live.filter(function (i) { return lw.indexOf(i) < 0; });
    }
    if (!live.length && act.length && room > 0) live = [act.slice().sort(function (a, b) { return wOf(basis, g.rows[b]) - wOf(basis, g.rows[a]); })[0]];
    var sw = live.reduce(function (a, i) { return a + wOf(basis, g.rows[i]); }, 0); live.forEach(function (i) { out[i] = sw ? wOf(basis, g.rows[i]) * room / sw : 0; });
    var used = out.reduce(function (a, b) { return a + b; }, 0);
    return { T: T, typed: typeof typed === 'number', out: out, used: used, zero: act.length - live.length, nBuf: out.filter(function (v) { return v > 0; }).length, over: sp > T, locked: false };
  }
  function flags(r, v) { var lo = low(r), hi = high(r); return { low: lo, high: hi, under: lo >= 100 && v < lo - 0.5, over: v >= 100 && v > hi + 0.5 }; }
  var far = function (r) { return r.hq <= 0 ? r.est >= 500 : (Math.abs(r.hq - r.est) >= 500 && Math.abs(r.hq - r.est) / Math.max(1, r.est) >= 0.2); };
  function stats(plan, base) {
    var o = { total: 0, under: 0, over: 0, pp: 0 };
    app.res.G.forEach(function (g) { var c = calc(g, plan, base); o.total += c.used; g.rows.forEach(function (r, i) { var f = flags(r, c.out[i]); if (f.under) o.under++; if (f.over) o.over++; o.pp += Math.max(0, r.hq + c.out[i] - r.fs); }); });
    return o;
  }
  // an edit on Plan Minimum or Standard turns into Plan Custom that starts from that plan
  function edit(fn) { var u = app.ui; if (u.plan !== 'cus') { u.base = basisOf(u.plan, u.base); u.plan = 'cus'; u.tot = {}; u.pin = {}; } fn(u); render(); }
  // numbers for the screen and the Excel file under the current plan: per row buffer, PP, flags
  function snapshot() {
    var R = app.res, u = app.ui, G = [], rows = [];
    R.G.forEach(function (g) {
      var c = calc(g, u.plan, u.base), gg = { g: g.g, c: c, rows: [], hq: 0, est: 0, lo: 0, hi: 0, fs: 0, soh: 0, B: 0, pp: 0, under: 0, over: 0 };
      g.rows.forEach(function (r, i) {
        var v = c.out[i], f = flags(r, v), pp = Math.max(0, r.hq + v - r.fs), o = { r: r, v: v, f: f, pp: pp, ix: i };
        gg.rows.push(o); rows.push(o); gg.hq += r.hq; gg.est += r.est; gg.lo += f.low; gg.hi += f.high; gg.fs += r.fs; gg.soh += r.soh; gg.B += v; gg.pp += pp; if (f.under) gg.under++; if (f.over) gg.over++;
      });
      G.push(gg);
    });
    var T = { hq: sum(rows, function (o) { return o.r.hq; }), est: sum(rows, function (o) { return o.r.est; }), B: sum(rows, 'v'), fs: sum(rows, function (o) { return o.r.fs; }), soh: sum(rows, function (o) { return o.r.soh; }), pp: sum(rows, 'pp'),
      under: rows.filter(function (o) { return o.f.under; }).length, over: rows.filter(function (o) { return o.f.over; }).length,
      underC: sum(rows, function (o) { return o.f.under ? o.f.low - o.v : 0; }), overC: sum(rows, function (o) { return o.f.over ? o.v - o.f.high : 0; }),
      lo: sum(rows, function (o) { return o.f.low; }), hi: sum(rows, function (o) { return o.f.high; }) };
    return { G: G, rows: rows, T: T };
  }
  // HQ and OI performance per closing month: accuracy of Forecast HQ ORIG = 1 - sum|OI - HQ| / sum OI
  function perf() {
    var R = app.res, D = R.D;
    return D.cms.map(function (m, j) {
      var oi = 0, hq = 0, ae = 0, has = false;
      R.rows.forEach(function (r) { var o = r.oi[j], h = r.hqh[j]; if (o === null && h === null) return; if (h !== null) has = true; oi += o || 0; hq += h || 0; ae += Math.abs((o || 0) - (h || 0)); });
      return { m: m, oi: oi, hq: has ? hq : null, acc: has && oi > 0 ? Math.max(0, 1 - ae / oi) : null };
    });
  }

  /* ---------- view ---------- */
  function busy(t) { var b = $('busy'); b.hidden = !t; if (t) b.textContent = t; }
  function esc2(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function screen(n) { ['login', 'load', 'main'].forEach(function (s) { $(s).hidden = s !== n; }); app.screen = n; document.body.className = 's-' + n; }
  function tag(t, k) { return '<span class="tg ' + (k || 'info') + '">' + esc2(t) + '</span>'; }

  function renderLoad() {
    var cms = Object.keys(app.closings).sort(), latest = cms[cms.length - 1], target = latest ? addMonths(latest, 1) : null;
    $('fClosing').innerHTML = cms.length ? '<ul>' + cms.map(function (m) { var c = app.closings[m]; return '<li><b>' + monthLabel(m) + '</b> · ' + c.rows.length + ' SKU · <span class="mut">' + esc2(c.name) + '</span> <button class="x" data-del="c:' + m + '" title="Hapus">✕</button></li>'; }).join('') + '</ul>' : '<p class="mut">Belum ada file closing.</p>';
    $('fForecast').innerHTML = app.forecast ? '<ul><li><b>Forecast HQ ' + monthLabel(app.forecast.month) + '</b> · ' + app.forecast.rows.length + ' SKU · <span class="mut">' + esc2(app.forecast.name) + '</span> <button class="x" data-del="f" title="Hapus">✕</button>' + (target && app.forecast.month !== target ? ' ' + tag('bukan bulan ' + monthLabel(target) + ', tidak dipakai', 'bad') : '') + '</li></ul>' : '<p class="mut">Belum ada file Forecast HQ.</p>';
    $('fMach').innerHTML = app.machSrc ? '<ul><li><b>Material → Mesin</b> · ' + Object.keys(app.machFile).length + ' SKU · <span class="mut">' + esc2(app.machSrc) + '</span> <button class="x" data-del="m" title="Hapus">✕</button></li></ul>' : '<p class="mut">Tanpa file ini, SKU dikelompokkan menurut kategori di closing.</p>';
    $('log').innerHTML = app.log.filter(function (l) { return l[0] === 'bad'; }).slice(0, 4).map(function (l) { return tag(l[1] + ': ' + l[2], 'bad'); }).join(' ');
    var need = [];
    if (cms.length < 4) need.push('closing minimal 4 bulan terakhir (model memakai 6 bulan riwayat)');
    if (target && (!app.forecast || app.forecast.month !== target)) need.push('Forecast HQ ' + monthLabel(target) + ' (ORIG)');
    if (!cms.length) need = ['file closing dan Forecast HQ bulan depan'];
    $('need').innerHTML = need.length ? 'Masih perlu: ' + need.map(esc2).join(' · ') : 'Data lengkap: ' + cms.length + ' closing (' + monthLabel(cms[0]) + ' – ' + monthLabel(latest) + ') dan Forecast HQ ' + monthLabel(target) + '.';
    $('need').className = need.length ? 'need' : 'need ok';
    $('btnBuild').disabled = !!need.length;
    $('btnBack').hidden = !app.res;
    if (app.model.st === 'error') $('log').innerHTML += tag('Model v3.1 tidak bisa dijalankan: ' + app.model.err + '. Cek folder model/, vendor/ort/ dan web.config (tipe MIME .onnx, .wasm).', 'bad');
  }

  function cardHtml(act, k, v, n, h, on) {
    return '<button class="card2' + (on ? ' on' : '') + '" data-act="' + act + '" aria-pressed="' + !!on + '"><span class="ck">' + k + '</span><span class="cv">' + v + '</span><span class="cn">' + n + '</span><span class="ch">' + h + '</span></button>';
  }
  function sparkHtml(r) {
    var h6 = r.oi.slice(-6), mx = Math.max(1, r.est, Math.max.apply(null, h6.map(function (x) { return x || 0; })));
    return '<span class="spark">' + h6.map(function (x) { return '<i style="height:' + (x === null ? 1 : Math.max(x > 0 ? 2 : 1, x / mx * 24)) + 'px;background:' + (x === null ? '#e3e6ea' : '#1f6b5c') + '"></i>'; }).join('') + '<i style="height:' + Math.max(r.est > 0 ? 2 : 1, r.est / mx * 24) + 'px;background:#9fc7bc"></i></span>';
  }
  function signal(r) {
    var l3 = r.oi.slice(-3).filter(function (x) { return x !== null; }), avg = l3.length ? sum(l3.map(function (x) { return { v: x }; }), 'v') / l3.length : 0, d = r.est - avg;
    return Math.abs(d) < 100 || Math.abs(d) < 0.2 * Math.max(avg, 1) ? ['● stabil', '#4a525d'] : d > 0 ? ['▲ naik', '#154a80'] : ['▼ turun', '#8a5a00'];
  }

  function render() {
    renderLoad();
    if (app.screen !== 'main' || !app.res || !app.res.rows) return;
    var R = app.res, D = R.D, u = app.ui, plan = u.plan, cus = plan === 'cus', filt = u.filt, S = snapshot(), T = S.T;
    var keepScroll = $('rows') ? $('rows').scrollTop : 0;
    // header
    $('sub').textContent = 'Plant ' + $('plant').value.trim() + ' · data closing ' + monthLabel(D.cms[0]) + ' – ' + monthLabel(D.latest) + ' · Forecast HQ ' + monthLabel(D.target) + ' · model v3.1';
    $('title').textContent = 'Rencana Buffer · ' + monthLabel(D.target);
    $('planBadge').textContent = PL[plan] + (cus ? ' · dari ' + BASEL[u.base] : '');
    $('who').textContent = app.user || '';
    var pf = perf(), lastP = pf[pf.length - 1], accHq = (T.hq - T.est) / Math.max(1, T.est) * 100;
    var nFar = S.rows.filter(function (o) { return far(o.r); }).length;
    // cards: executive summary of what matters when choosing a buffer
    $('cards').innerHTML =
      cardHtml('c-fc', 'Total Forecast HQ ' + monthLabel(D.target), N(T.hq), 'Demand estimate ' + N(T.est) + ' (HQ ' + (accHq >= 0 ? '+' : '') + Math.round(accHq) + '%)', 'Klik: riwayat OI vs Forecast HQ', u.panel && u.panel.t === 'fc') +
      cardHtml('c-buf', 'Total buffer · ' + PL[plan], N(T.B), 'Kisaran total ' + N(T.lo) + ' – ' + N(T.hi), 'Klik: bandingkan 3 plan', u.panel && u.panel.t === 'plans') +
      cardHtml('c-pp', 'Total PP (HQ + buffer − stok)', N(T.pp), 'stok bebas ' + N(T.fs) + ' · stock on hand ' + N(T.soh), 'PP = Forecast HQ + buffer − stok bebas (min 0 per SKU)', false) +
      cardHtml('c-perf', 'Performa HQ vs OI · ' + (lastP.acc === null ? '–' : monthLabel(lastP.m)), lastP.acc === null ? '–' : Math.round(lastP.acc * 100) + '%', 'OI ' + N(lastP.oi) + ' vs HQ ' + N(lastP.hq), 'Klik: akurasi HQ per bulan · ' + nFar + ' SKU jauh dari estimate', u.panel && u.panel.t === 'perf') +
      cardHtml('c-under', 'Di bawah Kisaran Buffer Sugesti', N(T.under) + ' SKU', 'kurang ' + N(T.underC) + ' karton', 'Berisiko kurang stok bila demand sesuai estimate', filt === 'under') +
      cardHtml('c-over', 'Di atas Kisaran Buffer Sugesti', N(T.over) + ' SKU', 'lebih ' + N(T.overC) + ' karton', 'Melebihi skenario permintaan tinggi: potensi stok lebih', filt === 'over');
    // plans
    var stP = { min: stats('min', u.base), std: stats('std', u.base), cus: stats('cus', u.base) };
    var pdef = [['min', 'Total terkecil yang masih aman: tinggi P95 di atas Forecast HQ per SKU (minimum 100, maksimum 50% dari HQ), dibagi oleh model untuk mengurangi kelebihan stok.'],
      ['std', 'Tiap SKU diberi buffer sampai menutup skenario permintaan tinggi (P95) di atas Forecast HQ. Lebih aman dari kurang stok, stok lebih banyak.'],
      ['cus', 'Mulai dari rumus Excel (sampai 700 karton sama dengan HQ, di atasnya 40%) atau dari plan lain. Ubah total kategori atau angka SKU, lalu kunci yang sudah final.']];
    $('plans').innerHTML = pdef.map(function (p) {
      var on = plan === p[0];
      return '<div class="plan' + (on ? ' on' : '') + '"><div class="pr"><button class="pbtn' + (on ? ' on' : '') + '" data-act="plan" data-v="' + p[0] + '">' + PL[p[0]] + '</button><b>' + N(stP[p[0]].total) + '</b><span class="mut2">' + stP[p[0]].under + ' di bawah · ' + stP[p[0]].over + ' di atas Kisaran</span></div><div class="pt">' + p[1] + '</div>' +
        (p[0] === 'cus' && cus ? '<div class="pb">Mulai dari: ' + ['excel', 'min', 'p95'].map(function (b) { return '<button class="bb' + (u.base === b ? ' on' : '') + '" data-act="base" data-v="' + b + '">' + BASEL[b] + '</button>'; }).join('') + '</div>' : '') + '</div>';
    }).join('');
    // table
    var q = ($('q') && $('q').value || '').toLowerCase(), hdrNote = '<b>Kisaran Buffer Sugesti</b> = batas buffer yang masuk akal per SKU. <b>Batas bawah</b> = demand estimate − Forecast HQ (ORIG), minimal 0: buffer yang dibutuhkan bila order in sesuai perkiraan model. <b>Batas atas</b> = P95 − Forecast HQ (ORIG), minimal 0: skenario permintaan tinggi (persentil ke-95 model). Di bawah batas bawah berisiko kurang stok; di atas batas atas berpotensi kelebihan stok. <b>Demand estimate</b> = perkiraan order in (OI) bulan ' + monthLabel(D.target) + ' dari model.';
    var out = [];
    S.G.forEach(function (gg) {
      var g = gg.g, c = gg.c, lockedG = !!(cus && u.lockG[g]), autoOpen = !!filt || !!q || !!u.open[g], shown = 0, rws = [];
      gg.rows.forEach(function (o) {
        var r = o.r, v = o.v, f = o.f, pinned = cus && typeof (u.pin[g] || {})[r.key] === 'number', lockedS = cus && typeof (u.lockS[g] || {})[r.key] === 'number';
        if (filt === 'hq' && !far(r) || filt === 'under' && !f.under || filt === 'over' && !f.over) return;
        if (q && (r.name + ' ' + r.nomat + ' ' + g).toLowerCase().indexOf(q) < 0) return;
        shown++;
        var tg = '';
        if (r.hq <= 0) tg += tag('Tanpa Forecast HQ'); else { var d = (r.hq - r.est) / Math.max(1, r.est) * 100; if (Math.abs(d) >= 20 && Math.abs(r.hq - r.est) >= 500) tg += tag('HQ ' + (d > 0 ? '+' : '') + Math.round(d) + '% dari demand estimate'); }
        if (r.ph && v === 0) tg += tag('tanpa buffer: phase-out / tanpa HQ', 'low');
        if (lockedS || lockedG) tg += tag('terkunci', 'pin'); else if (pinned) tg += tag('angka sendiri', 'pin');
        if (f.under) tg += tag('di bawah Kisaran, kurang ' + N(f.low - v), 'warn');
        if (f.over) tg += tag('di atas Kisaran, lebih ' + N(v - f.high), 'warn');
        var sig = signal(r), ed = cus && !lockedG, k = esc2(r.key), ge = esc2(g);
        rws.push('<div class="gr sk"><div class="c1" style="padding-left:34px"><div class="mn"><button class="lnk" data-act="sku" data-g="' + ge + '" data-k="' + k + '" title="Lihat riwayat OI">' + esc2(r.name) + '</button><div class="sub">' + esc2(r.nomat) + ' · PP ' + N(o.pp) + '</div></div></div>' +
          '<span class="n">' + N(r.hq) + '</span><span class="n">' + N(r.est) + '</span><button class="hist" data-act="sku" data-g="' + ge + '" data-k="' + k + '" title="Lihat riwayat OI dan pola mingguan" aria-label="Lihat riwayat OI">' + sparkHtml(r) + '<span style="font-size:11.5px;color:' + sig[1] + ';white-space:nowrap">' + sig[0] + '</span></button>' +
          '<span class="n sm">' + N(f.low) + ' – ' + N(f.high) + '</span><span class="n">' + N(r.fs) + '</span><span class="n">' + N(r.soh) + '</span><span class="n">' + N(o.pp) + '</span>' +
          '<div class="inw"><input type="text" inputmode="numeric" aria-label="Buffer ' + esc2(r.name) + '" data-act="stot" data-g="' + ge + '" data-k="' + k + '" value="' + N(v) + '"' + (lockedS || lockedG ? ' disabled' : '') + ' class="' + (lockedS || pinned ? 'pn' : '') + (lockedS || lockedG ? ' lk' : '') + '">' +
          (ed && pinned && !lockedS ? '<button class="ico" data-act="srst" data-g="' + ge + '" data-k="' + k + '" title="Kembali ke angka plan">↺</button>' : '') + (ed ? '<button class="lock' + (lockedS ? ' on' : '') + '" data-act="slock" data-g="' + ge + '" data-k="' + k + '">' + (lockedS ? 'Terkunci' : 'Kunci') + '</button>' : '') + '</div>' +
          '<div class="tgs">' + tg + '</div></div>');
      });
      if ((filt || q) && !shown) return;
      var gt = '';
      if (cus && c.typed && !lockedG) gt += tag('total sendiri', 'pin');
      if (lockedG) gt += tag('kategori terkunci', 'pin');
      if (c.over) gt += tag('angka SKU melebihi total', 'warn');
      if (c.zero) gt += tag(c.zero + ' SKU 0 (minimum 100 karton)', 'warn');
      if (gg.under) gt += tag(gg.under + ' SKU di bawah Kisaran', 'warn');
      if (gg.over) gt += tag(gg.over + ' SKU di atas Kisaran', 'warn');
      var usedTot = c.typed && !lockedG ? c.T : c.used;
      if (usedTot > gg.hi + 0.5) gt += tag('total di atas batas atas Kisaran (' + N(gg.hi) + ')', 'warn'); else if (usedTot < gg.lo - 0.5) gt += tag('total di bawah batas bawah Kisaran (' + N(gg.lo) + ')', 'warn');
      var ge2 = esc2(g);
      out.push('<div class="gr grp"><div class="c1"><button class="chev" data-act="tg" data-g="' + ge2 + '" aria-expanded="' + autoOpen + '" aria-label="' + (autoOpen ? 'Tutup ' : 'Buka ') + ge2 + '">' + (autoOpen ? '▾' : '▸') + '</button><div class="mn"><b>' + ge2 + '</b><div class="sub">' + gg.rows.length + ' SKU · ' + c.nBuf + ' dapat buffer</div></div></div>' +
        '<span class="n">' + N(gg.hq) + '</span><span class="n">' + N(gg.est) + '</span><span></span><span class="n sm">' + N(gg.lo) + ' – ' + N(gg.hi) + '</span><span class="n">' + N(gg.fs) + '</span><span class="n">' + N(gg.soh) + '</span><span class="n">' + N(gg.pp) + '</span>' +
        '<div class="inw"><input type="text" inputmode="numeric" aria-label="Total buffer ' + ge2 + '" data-act="gtot" data-g="' + ge2 + '" value="' + N(usedTot) + '"' + (lockedG ? ' disabled' : '') + ' class="' + (c.typed && !lockedG ? 'pn' : '') + (lockedG ? ' lk' : '') + '">' +
        (cus && c.typed && !lockedG ? '<button class="ico" data-act="grst" data-g="' + ge2 + '" title="Kembali ke total plan">↺</button>' : '') + (cus ? '<button class="lock' + (lockedG ? ' on' : '') + '" data-act="glock" data-g="' + ge2 + '">' + (lockedG ? 'Terkunci' : 'Kunci') + '</button>' : '') + '</div><div class="tgs">' + gt + '</div></div>');
      if (autoOpen) out = out.concat(rws);
    });
    var qv = $('q') ? $('q').value : '';
    $('tbl').innerHTML = '<div class="note"><div style="flex:1">' + hdrNote + '</div>' + (filt ? '<div class="filt">Filter: ' + FL[filt] + ' <button data-act="clrf" aria-label="Hapus filter">✕</button></div>' : '') + '</div>' +
      '<div class="gr hd"><span>Kategori mesin / SKU <input type="search" id="q" placeholder="Cari SKU" value="' + esc2(qv) + '"></span><span class="n">Forecast HQ</span><span class="n">Demand estimate</span><span>Riwayat OI</span><span class="n">Kisaran Buffer Sugesti</span><span class="n">Stok bebas</span><span class="n">Stock on hand</span><span class="n">PP</span><span class="n">Buffer rencana</span><span>Catatan</span></div>' +
      '<div id="rows">' + (out.join('') || '<p class="mut" style="padding:14px">Tidak ada SKU yang cocok.</p>') + '</div>' +
      '<div class="gr tot"><span><b>Total (' + S.rows.length + ' SKU)</b></span><span class="n">' + N(T.hq) + '</span><span class="n">' + N(T.est) + '</span><span></span><span class="n sm">' + N(T.lo) + ' – ' + N(T.hi) + '</span><span class="n">' + N(T.fs) + '</span><span class="n">' + N(T.soh) + '</span><span class="n">' + N(T.pp) + '</span><span class="n"><b>' + N(T.B) + '</b></span><span></span></div>';
    $('rows').scrollTop = keepScroll;
    if (document.activeElement && document.activeElement.id === 'q') { /* keep typing */ }
    renderPanel(S, pf, stP);
  }

  function bars(ids, oiArr, hqArr, estV, hqV, mx, noEst) {
    var H = 130, b = ids.map(function (m, j) { return { m: mlab(m), h: (oiArr[j] || 0) / mx * H, f: '#1f6b5c', hq: app.ui.showHq && hqArr[j] !== null && hqArr[j] !== undefined ? hqArr[j] / mx * H : null }; });
    if (!noEst) b.push({ m: mlab(app.res.D.target), h: estV / mx * H, f: '#9fc7bc', hq: app.ui.showHq && hqV > 0 ? hqV / mx * H : null });
    return '<div class="bars">' + b.map(function (x) { return '<div class="bc"><div class="bb2" style="height:' + Math.max(0, x.h) + 'px;background:' + x.f + '"></div>' + (x.hq !== null ? '<div class="hqm" style="bottom:' + x.hq + 'px"></div>' : '') + '</div>'; }).join('') + '</div><div class="bl">' + b.map(function (x) { return '<div>' + x.m + '</div>'; }).join('') + '</div>' +
      '<div class="leg"><span><i style="background:#1f6b5c"></i> OI</span>' + (noEst ? '' : '<span><i style="background:#9fc7bc"></i> demand estimate ' + mlab(app.res.D.target) + '</span>') + '' + (app.ui.showHq ? '<span><i style="background:#5b3f99;height:3px"></i> Forecast HQ</span>' : '') + '</div>';
  }
  function renderPanel(S, pf, stP) {
    var u = app.ui, p = u.panel, el = $('panel'), R = app.res, D = R.D;
    if (!p) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    var h = '', head = function (t, s) { return '<div class="ph"><div><h2>' + esc2(t) + '</h2><div class="sub2">' + esc2(s) + '</div></div><button class="xb" data-act="cp" aria-label="Tutup">✕</button></div>'; };
    var facts = function (a) { return '<div class="facts">' + a.map(function (f) { return '<div><span>' + f[0] + '</span><b>' + f[1] + '</b></div>'; }).join('') + '</div>'; };
    var hqBtn = '<div class="row2"><b>Order in (OI) per bulan</b><button class="tgl' + (u.showHq ? ' on' : '') + '" data-act="hq">' + (u.showHq ? 'Forecast HQ ditampilkan ✓' : 'Tampilkan Forecast HQ') + '</button></div>';
    var tbl = function (head, rows) { return '<table class="pt2"><thead><tr>' + head.map(function (x, i) { return '<th' + (i ? ' class="n"' : '') + '>' + x + '</th>'; }).join('') + '</tr></thead><tbody>' + rows.map(function (r) { return '<tr>' + r.map(function (x, i) { return '<td' + (i ? ' class="n"' : '') + '>' + x + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>'; };
    if (p.t === 'sku') {
      var o = null; S.rows.some(function (x) { if (x.r.key === p.k && x.r.grp === p.g) { o = x; return true; } return false; });
      if (!o) { u.panel = null; el.hidden = true; return; }
      var r = o.r, mx = Math.max(1, r.est, r.hq, Math.max.apply(null, r.oi.map(function (x) { return x || 0; })), Math.max.apply(null, r.hqh.map(function (x) { return x || 0; })));
      h += head(r.name, r.nomat + ' · ' + r.grp) + facts([['Forecast HQ', N(r.hq)], ['Demand estimate', N(r.est)], ['Kisaran Buffer Sugesti', N(o.f.low) + ' – ' + N(o.f.high)], ['Buffer rencana', N(o.v)], ['Stok bebas', N(r.fs)], ['Stock on hand', N(r.soh)], ['PP', N(o.pp)]]);
      h += '<div class="kb"><b>Kisaran dihitung dari:</b><br>Batas bawah = demand estimate − Forecast HQ = ' + N(r.est) + ' − ' + N(r.hq) + ' = ' + sg(r.est - r.hq) + (r.est - r.hq < 0 ? ' → 0 (HQ sudah di atas estimate)' : '') + '<br>Batas atas = P95 − Forecast HQ = ' + N(r.p95) + ' − ' + N(r.hq) + ' = ' + sg(r.p95 - r.hq) + (r.p95 - r.hq < 0 ? ' → 0' : '') + '<br>PP = ' + N(r.hq) + ' + ' + N(o.v) + ' − ' + N(r.fs) + ' = ' + N(o.pp) + '</div>';
      h += hqBtn + bars(D.cms, r.oi, r.hqh, r.est, r.hq, mx) + tbl(['Bulan', 'OI'].concat(u.showHq ? ['Forecast HQ', 'OI − HQ'] : []), D.cms.map(function (m, j) { var x = [mlab(m), r.oi[j] === null ? '–' : N(r.oi[j])]; if (u.showHq) x.push(r.hqh[j] === null ? '–' : N(r.hqh[j]), r.oi[j] === null || r.hqh[j] === null ? '–' : sg(r.oi[j] - r.hqh[j])); return x; }).concat([[mlab(D.target) + ' (estimate)', N(r.est)].concat(u.showHq ? [N(r.hq), sg(r.est - r.hq)] : [])]));
      h += '<div class="row2" style="margin-top:6px"><b>Pola order mingguan (W1–W5)</b> <span class="sub2">kuning = akhir bulan (W4–W5)</span></div>' + R.last3.map(function (m, j) {
        var w = r.wk[j], t = w ? sum(w.map(function (v) { return { v: v }; }), 'v') : 0, wm = w ? Math.max.apply(null, w.concat([1])) : 1;
        return '<div class="wk"><div class="wm">' + mlab(m) + '</div><div class="wb">' + (w && t > 0 ? w.map(function (x, q) { return '<div><span>' + Math.round(x / t * 100) + '%</span><i style="height:' + Math.max(x > 0 ? 2 : 0, x / wm * 40) + 'px;background:' + (q >= 3 ? '#c48e1c' : '#1f6b5c') + '"></i><span>W' + (q + 1) + '</span></div>'; }).join('') : '<span class="sub2">tidak ada order</span>') + '</div><div class="wl">' + (w && t > 0 ? Math.round((w[3] + w[4]) / t * 100) + '% di W4–W5' : '') + '</div></div>';
      }).join('');
    } else if (p.t === 'fc') {
      var oiT = pf.map(function (x) { return x.oi; }), hqT = pf.map(function (x) { return x.hq; }), mx2 = Math.max(1, S.T.est, S.T.hq, Math.max.apply(null, oiT), Math.max.apply(null, hqT.map(function (x) { return x || 0; })));
      h += head('Demand estimate dan Forecast HQ', 'Seluruh SKU, bulan yang ada di closing yang dimuat') + facts([['Demand estimate ' + mlab(D.target), N(S.T.est)], ['Forecast HQ ' + mlab(D.target), N(S.T.hq)], ['Selisih HQ', (S.T.hq >= S.T.est ? '+' : '') + Math.round((S.T.hq - S.T.est) / Math.max(1, S.T.est) * 100) + '%']]) + hqBtn + bars(D.cms, oiT, hqT, S.T.est, S.T.hq, mx2) +
        tbl(['Bulan', 'OI', 'Forecast HQ', 'OI − HQ'], pf.map(function (x) { return [mlab(x.m), N(x.oi), x.hq === null ? '–' : N(x.hq), x.hq === null ? '–' : sg(x.oi - x.hq)]; }).concat([[mlab(D.target) + ' (estimate)', N(S.T.est), N(S.T.hq), sg(S.T.est - S.T.hq)]])) +
        '<p class="sub2">Akurasi 13 bulan terakhir pada data uji: model 74,0%, Forecast HQ 62,6%.</p>';
    } else if (p.t === 'perf') {
      var lp = pf[pf.length - 1], gaps = S.rows.filter(function (o2) { return far(o2.r); }), mxp = Math.max(1, Math.max.apply(null, pf.map(function (x) { return x.oi; })), Math.max.apply(null, pf.map(function (x) { return x.hq || 0; })));
      h += head('Performa Forecast HQ vs OI', 'Akurasi HQ = 1 − Σ|OI − HQ| ÷ Σ OI, seluruh SKU, per bulan closing') + facts([['Akurasi HQ ' + mlab(lp.m), lp.acc === null ? '–' : Math.round(lp.acc * 100) + '%'], ['OI ' + mlab(lp.m), N(lp.oi)], ['Forecast HQ ' + mlab(lp.m), N(lp.hq)]]) +
        bars(D.cms, pf.map(function (x) { return x.oi; }), pf.map(function (x) { return x.hq; }), 0, 0, mxp, true) +
        tbl(['Bulan', 'OI', 'Forecast HQ', 'Akurasi HQ'], pf.map(function (x) { return [mlab(x.m), N(x.oi), x.hq === null ? '–' : N(x.hq), x.acc === null ? '–' : Math.round(x.acc * 100) + '%']; })) +
        '<p class="sub2" style="margin-top:8px"><b>' + gaps.length + ' SKU</b> punya Forecast HQ ' + monthLabel(D.target) + ' jauh dari demand estimate (selisih ≥ 20% dan ≥ 500 karton, atau tanpa HQ). <button class="tgl" data-act="c-hq">Tampilkan SKU-nya di tabel</button></p>';
    } else if (p.t === 'plans') {
      h += head('Bandingkan plan', 'Total buffer dan SKU di luar Kisaran Buffer Sugesti') + facts([['Kisaran total, bawah', N(S.T.lo)], ['Kisaran total, atas', N(S.T.hi)], ['Plan aktif', PL[u.plan]]]) +
        tbl(['Plan', 'Total buffer', 'Di bawah Kisaran', 'Di atas Kisaran', 'PP'], ['min', 'std', 'cus'].map(function (k) { return [PL[k] + (k === 'cus' ? ' (dari ' + BASEL[u.base] + ')' : ''), N(stP[k].total), stP[k].under, stP[k].over, N(stP[k].pp)]; })) +
        '<p class="sub2" style="margin-top:8px">Total di atas batas atas Kisaran artinya ada SKU yang diberi lebih dari skenario permintaan tinggi. Pada data uji (holdout), total terkecil (Plan Minimum) mengurangi kelebihan stok separuhnya dengan kekurangan stok yang tetap lebih rendah dari rumus Excel.</p>';
    }
    el.innerHTML = h;
  }

  /* ---------- save the plan ---------- */
  function fileBase() { var D = app.res.D; return 'Rencana_Buffer_' + mlab(D.target).replace(' ', '') + '_' + PL[app.ui.plan].replace(/ /g, ''); }
  function exportXlsx() {
    var R = app.res; if (!R || !R.rows) return;
    var D = R.D, u = app.ui, S = snapshot(), T = S.T, wb = XLSX.utils.book_new(), rd = Math.round;
    var stP = { min: stats('min', u.base), std: stats('std', u.base), cus: stats('cus', u.base) }, now = new Date().toISOString().slice(0, 10);
    var A = [['Rencana Buffer ' + monthLabel(D.target)], ['Plant', $('plant').value.trim()], ['Plan', PL[u.plan] + (u.plan === 'cus' ? ' (mulai dari ' + BASEL[u.base] + ')' : '')], ['Data closing', monthLabel(D.cms[0]) + ' – ' + monthLabel(D.latest)], ['Disusun', now + (app.user ? ' oleh ' + app.user : '')], [],
      ['RINGKASAN', 'Karton'],
      ['Total Forecast HQ ' + monthLabel(D.target) + ' (ORIG)', rd(T.hq)], ['Demand estimate (model v3.1)', rd(T.est)], ['Total buffer rencana', rd(T.B)], ['Total stok bebas', rd(T.fs)], ['Total stock on hand', rd(T.soh)],
      ['Total PP (Forecast HQ + buffer − stok bebas, min 0 per SKU)', rd(T.pp)], ['Jumlah SKU', S.rows.length], ['SKU yang dapat buffer', S.rows.filter(function (o) { return o.v > 0; }).length],
      ['Kisaran Buffer Sugesti total, batas bawah', rd(T.lo)], ['Kisaran Buffer Sugesti total, batas atas', rd(T.hi)], ['SKU di bawah Kisaran', T.under], ['SKU di atas Kisaran', T.over], [],
      ['PERBANDINGAN PLAN', 'Total buffer', 'SKU di bawah Kisaran', 'SKU di atas Kisaran', 'Total PP']].concat(['min', 'std', 'cus'].map(function (k) { return [PL[k] + (k === 'cus' ? ' (dari ' + BASEL[u.base] + ')' : ''), rd(stP[k].total), stP[k].under, stP[k].over, rd(stP[k].pp)]; })).concat([[],
      ['PER KATEGORI MESIN', 'SKU', 'Forecast HQ', 'Demand estimate', 'Kisaran bawah', 'Kisaran atas', 'Buffer rencana', 'Stok bebas', 'Stock on hand', 'PP']]);
    S.G.forEach(function (g) { A.push([g.g, g.rows.length, rd(g.hq), rd(g.est), rd(g.lo), rd(g.hi), rd(g.B), rd(g.fs), rd(g.soh), rd(g.pp)]); });
    A.push(['Total', S.rows.length, rd(T.hq), rd(T.est), rd(T.lo), rd(T.hi), rd(T.B), rd(T.fs), rd(T.soh), rd(T.pp)], [],
      ['Catatan'], ['Demand estimate = perkiraan order in (OI) bulan rencana dari model v3.1 (M9).'], ['Kisaran Buffer Sugesti, batas bawah = demand estimate − Forecast HQ (ORIG), minimal 0.'], ['Kisaran Buffer Sugesti, batas atas = P95 (skenario permintaan tinggi, persentil ke-95 model) − Forecast HQ (ORIG), minimal 0.'], ['Di bawah batas bawah: risiko kurang stok. Di atas batas atas: potensi kelebihan stok.']);
    var w1 = XLSX.utils.aoa_to_sheet(A); w1['!cols'] = [{ wch: 58 }, { wch: 16 }, { wch: 20 }, { wch: 18 }, { wch: 14 }, { wch: 14 }, { wch: 15 }, { wch: 12 }, { wch: 13 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, w1, 'Ringkasan');
    var sku = [['Kategori mesin', 'Nomat', 'Artikel', 'Deskripsi', 'Forecast HQ (ORIG)', 'Demand estimate', 'P95', 'Kisaran bawah', 'Kisaran atas', 'Buffer rencana', 'Stok bebas', 'Stock on hand', 'PP', 'Status Kisaran', 'Catatan']];
    S.G.forEach(function (g) { g.rows.forEach(function (o) { var r = o.r, st = o.f.under ? 'di bawah Kisaran' : o.f.over ? 'di atas Kisaran' : 'dalam Kisaran', ctt = [];
      if (r.hq <= 0) ctt.push('tanpa Forecast HQ'); else if (far(r)) ctt.push('HQ ' + (r.hq > r.est ? 'di atas' : 'di bawah') + ' demand estimate ' + Math.abs(rd((r.hq - r.est) / Math.max(1, r.est) * 100)) + '%');
      if (r.ph) ctt.push('phase-out / tanpa HQ: tanpa buffer'); if (u.plan === 'cus' && typeof (u.pin[g.g] || {})[r.key] === 'number') ctt.push('angka sendiri'); if (u.plan === 'cus' && (typeof (u.lockS[g.g] || {})[r.key] === 'number' || u.lockG[g.g])) ctt.push('terkunci');
      sku.push([g.g, r.nomat, r.s.art || '', r.name, rd(r.hq), rd(r.est), rd(r.p95), rd(o.f.low), rd(o.f.high), rd(o.v), rd(r.fs), rd(r.soh), rd(o.pp), st, ctt.join('; ')]); }); });
    var w2 = XLSX.utils.aoa_to_sheet(sku); w2['!cols'] = [{ wch: 22 }, { wch: 11 }, { wch: 11 }, { wch: 48 }].concat([14, 14, 10, 13, 13, 13, 11, 12, 10, 18, 40].map(function (x) { return { wch: x }; }));
    XLSX.utils.book_append_sheet(wb, w2, 'Per_SKU');
    var par = [['Parameter', 'Nilai'], ['Plan aktif', PL[u.plan]], ['Plan custom mulai dari', u.plan === 'cus' ? BASEL[u.base] : '-'], ['Plant', $('plant').value.trim()], ['Bulan rencana', D.target], ['Model', 'Forecaster v3.1 (M9), dilatih ' + M9.pipeline().trained_on]];
    Object.keys(u.tot).forEach(function (g) { par.push(['Total sendiri: ' + g, u.tot[g]]); }); Object.keys(u.lockG).forEach(function (g) { par.push(['Kategori terkunci: ' + g, rd(u.lockG[g].used)]); });
    Object.keys(u.lockS).forEach(function (g) { Object.keys(u.lockS[g]).forEach(function (k) { par.push(['SKU terkunci: ' + g + ' / ' + k, u.lockS[g][k]]); }); });
    var w3 = XLSX.utils.aoa_to_sheet(par); w3['!cols'] = [{ wch: 50 }, { wch: 30 }]; XLSX.utils.book_append_sheet(wb, w3, 'Parameter');
    var fn = fileBase() + '.xlsx'; XLSX.writeFile(wb, fn); toast('Plan tersimpan: ' + fn + ' (' + S.rows.length + ' SKU)');
    return fn;
  }
  function toast(t) { var e = $('toast'); e.textContent = t; e.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(function () { e.hidden = true; }, 6000); }
  function printPdf() {
    var S = snapshot(), T = S.T, D = app.res.D, u = app.ui;
    $('printArea').innerHTML = '<h1>Rencana Buffer ' + monthLabel(D.target) + '</h1><p>' + PL[u.plan] + (u.plan === 'cus' ? ' (dari ' + BASEL[u.base] + ')' : '') + ' · Plant ' + esc2($('plant').value.trim()) + '</p>' +
      '<table><tr><th>Total Forecast HQ</th><th>Total buffer</th><th>Total stok bebas</th><th>Total PP</th></tr><tr><td>' + N(T.hq) + '</td><td>' + N(T.B) + '</td><td>' + N(T.fs) + '</td><td>' + N(T.pp) + '</td></tr></table><h2>Per kategori mesin</h2>' +
      '<table><tr><th>Kategori</th><th>SKU</th><th>Forecast HQ</th><th>Demand estimate</th><th>Kisaran</th><th>Buffer</th><th>Stok bebas</th><th>PP</th></tr>' + S.G.map(function (g) { return '<tr><td>' + esc2(g.g) + '</td><td>' + g.rows.length + '</td><td>' + N(g.hq) + '</td><td>' + N(g.est) + '</td><td>' + N(g.lo) + ' – ' + N(g.hi) + '</td><td>' + N(g.B) + '</td><td>' + N(g.fs) + '</td><td>' + N(g.pp) + '</td></tr>'; }).join('') + '</table>' +
      '<p>Kisaran Buffer Sugesti: batas bawah = demand estimate − Forecast HQ; batas atas = P95 − Forecast HQ (ORIG).</p>';
    window.print();
  }

  /* ---------- events ---------- */
  function wire(inp, zone, kind) {
    $(inp).addEventListener('change', function (e) { readFiles(e.target.files, kind); e.target.value = ''; });
    var dz = $(zone);
    ['dragenter', 'dragover'].forEach(function (t) { dz.addEventListener(t, function (e) { e.preventDefault(); dz.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (t) { dz.addEventListener(t, function (e) { e.preventDefault(); dz.classList.remove('over'); }); });
    dz.addEventListener('drop', function (e) { readFiles(e.dataTransfer.files, kind); });
  }
  wire('pickC', 'dropC', 'closing'); wire('pickF', 'dropF', 'forecast'); wire('pickM', 'dropM', 'mesin');
  $('btnBuild').addEventListener('click', recompute);
  $('btnBack').addEventListener('click', function () { screen('main'); render(); });
  $('plant').addEventListener('change', function () { app.log.unshift(['bad', 'plant', 'kode plant diubah: muat ulang file closing']); render(); });
  $('loginForm').addEventListener('submit', function (e) {
    e.preventDefault(); var n = $('user').value.trim(); if (!n || !$('pass').value) { $('loginMsg').textContent = 'Isi nama pengguna dan kata sandi.'; return; }
    app.user = n; try { sessionStorage.setItem('rb_user', n); } catch (x) {} $('loginMsg').textContent = ''; screen(app.res ? 'main' : 'load'); render();
  });
  $('btnOut').addEventListener('click', function () { app.user = null; try { sessionStorage.removeItem('rb_user'); } catch (x) {} $('pass').value = ''; screen('login'); });
  $('btnXlsx').addEventListener('click', exportXlsx);
  $('btnPdf').addEventListener('click', printPdf);
  $('btnChange').addEventListener('click', function () { screen('load'); render(); });
  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target.closest('[data-act],[data-del]') : null; if (!t) return;
    var del = t.getAttribute('data-del');
    if (del) { if (del === 'f') app.forecast = null; else if (del === 'm') { app.machFile = {}; app.machSrc = null; } else delete app.closings[del.slice(2)]; render(); return; }
    var a = t.getAttribute('data-act'), v = t.getAttribute('data-v'), g = t.getAttribute('data-g'), k = t.getAttribute('data-k'), u = app.ui;
    if (a === 'stot' || a === 'gtot') return;
    if (a === 'plan') u.plan = v;
    else if (a === 'base') { u.base = v; u.tot = {}; u.pin = {}; u.lockS = {}; u.lockG = {}; }
    else if (a === 'c-fc') u.panel = u.panel && u.panel.t === 'fc' ? null : { t: 'fc' };
    else if (a === 'c-buf') u.panel = u.panel && u.panel.t === 'plans' ? null : { t: 'plans' };
    else if (a === 'c-perf') u.panel = u.panel && u.panel.t === 'perf' ? null : { t: 'perf' };
    else if (a === 'c-pp') return;
    else if (a === 'c-under') u.filt = u.filt === 'under' ? null : 'under';
    else if (a === 'c-over') u.filt = u.filt === 'over' ? null : 'over';
    else if (a === 'c-hq') { u.filt = 'hq'; u.panel = null; }
    else if (a === 'clrf') u.filt = null;
    else if (a === 'tg') u.open[g] = !(u.open[g] || u.filt);
    else if (a === 'sku') u.panel = { t: 'sku', g: g, k: k };
    else if (a === 'cp') u.panel = null;
    else if (a === 'hq') u.showHq = !u.showHq;
    else if (a === 'slock') { var o = snapshot().rows.filter(function (x) { return x.r.grp === g && x.r.key === k; })[0]; var L = Object.assign({}, u.lockS[g] || {}); if (typeof L[k] === 'number') delete L[k]; else L[k] = Math.round(o.v); u.lockS[g] = L; }
    else if (a === 'glock') { var gg = snapshot().G.filter(function (x) { return x.g === g; })[0]; if (u.lockG[g]) delete u.lockG[g]; else u.lockG[g] = { T: gg.c.T, out: gg.c.out.slice(), used: gg.c.used, nBuf: gg.c.nBuf }; }
    else if (a === 'srst') return edit(function (u2) { var p = Object.assign({}, u2.pin[g] || {}); delete p[k]; u2.pin[g] = p; });
    else if (a === 'grst') return edit(function (u2) { delete u2.tot[g]; });
    else return;
    render();
  });
  document.addEventListener('change', function (e) {
    var t = e.target, a = t.getAttribute && t.getAttribute('data-act'); if (a !== 'stot' && a !== 'gtot') return;
    var g = t.getAttribute('data-g'), k = t.getAttribute('data-k'), x = String(t.value).replace(/[^0-9]/g, '');
    if (a === 'gtot') edit(function (u) { if (x === '') delete u.tot[g]; else u.tot[g] = +x; });
    else edit(function (u) { var p = Object.assign({}, u.pin[g] || {}); if (x === '') delete p[k]; else p[k] = +x; u.pin[g] = p; });
  });
  document.addEventListener('input', function (e) { if (e.target.id === 'q') { var pos = e.target.selectionStart; render(); var q = $('q'); q.focus(); try { q.setSelectionRange(pos, pos); } catch (x) {} } });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && app.ui.panel) { app.ui.panel = null; render(); } });
  try { var su = sessionStorage.getItem('rb_user'); if (su) app.user = su; } catch (x) {}
  screen(app.user ? 'load' : 'login');
  initModel().then(function () { $('mstat').textContent = 'Model v3.1 siap'; }, function (e) { $('mstat').textContent = 'Model gagal dimuat: ' + (e && e.message || e); render(); });
  render();
  window.__app = app; window.__snap = snapshot; window.__stats = stats;
})();
