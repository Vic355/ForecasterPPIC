/* Forecaster v3.1 (M9 order forecast + P95 buffer size + buffer allocator), run in the browser.
   Models: ONNX files exported by forecaster-ml/v3/onnx/scripts/export_pipeline.py (trained on every closed month),
   weights and rules in pipeline.json. Inference with onnxruntime-web (WebAssembly), served from this site: no CDN,
   no server code, so it runs from any static web server (IIS, Cloudflare, a file share behind a web server).
   The feature code below mirrors add_features3 / add_trading_features in forecaster_v3.py; test/m9_parity.mjs
   checks it against Python on the Nov 2026 Serang rows. Works in a browser (window.M9) and in Node (module.exports). */
(function (root) {
  'use strict';
  var NUM3 = ['oi_l1', 'oi_l2', 'oi_l3', 'ma3', 'oi_l6', 'F_orig', 'p0', 'hq_adj', 'ratio', 'trend', 'vol3',
    'w_late_l1', 'w_first_l1', 'free_l1', 'soh_l1', 'cover_l1', 'doi_target', 'n_hist', 'promo',
    'moy', 'status_out', 'status_new', 'has_orig', 'hq_err_l1', 'hq_above_share6', 'cv6', 'zeros6',
    'hol_days', 'hol_workdays', 'hol_next', 'lebaran', 'pre_lebaran', 'ema_s', 'ema_l', 'macd', 'rs', 'cat_mom'];
  var REL3 = ['oi_l1', 'oi_l2', 'oi_l3', 'ma3', 'oi_l6', 'F_orig', 'p0', 'hq_adj', 'trend', 'vol3', 'free_l1', 'soh_l1', 'hq_err_l1', 'ema_s', 'ema_l', 'macd'];
  var CFG = { ratio_window: 3, ratio_shrink_k: 2.0, ratio_clip: [0.3, 3.0], abc_cut: [0.80, 0.95], cv_jumpy: 0.5, zero_months_intermittent: 3, seg_window: 6, b_min: 100 };
  var PROMO_RX = /bogof|b1g1|buy\s*\d|get\s*\d|b\dg\d|bonus|free\b|gratis/i;
  var PHASEOUT_RX = /discontinu|discontued|deleted|idle|phase|habis/i;
  // Libur nasional + cuti bersama (SKB 3 Menteri). 2025-2026 as in forecaster_v3.py; 2027 added from the SKB 2027.
  var HOLIDAYS = {
    2025: ['01-01', '01-27', '01-28', '01-29', '03-28', '03-29', '03-31', '04-01', '04-02', '04-03', '04-04', '04-07',
      '04-18', '04-20', '05-01', '05-12', '05-13', '05-29', '05-30', '06-01', '06-06', '06-09', '06-27',
      '08-17', '08-18', '09-05', '12-25', '12-26'],
    2026: ['01-01', '01-16', '02-16', '02-17', '03-18', '03-19', '03-20', '03-21', '03-22', '03-23', '03-24',
      '04-03', '04-05', '05-01', '05-14', '05-15', '05-27', '05-28', '05-31', '06-01', '06-16',
      '08-17', '08-25', '12-24', '12-25'],
    2027: ['01-01', '01-05', '02-05', '02-06', '03-08', '03-09', '03-10', '03-11', '03-12', '03-15', '03-25', '03-26', '03-28',
      '05-01', '05-06', '05-17', '05-18', '05-19', '05-20', '06-01', '06-06', '08-15', '08-17', '12-24', '12-25', '12-26']
  };
  var LEBARAN = ['2025-03', '2025-04', '2026-03', '2027-03'];
  // Python's table only knew 2025-2026 holidays, so for the Dec 2026 row it saw hol_next = 0. Months before
  // HOL_KNOWN_TO keep that view so the export reproduces Python exactly; later months use the 2027 calendar.
  var HOL_TRAINED_TO = '2026-12';

  function addM(ym, k) { var y = +ym.slice(0, 4), m = +ym.slice(5, 7) - 1 + k; y += Math.floor(m / 12); m = ((m % 12) + 12) % 12; return y + '-' + (m < 9 ? '0' : '') + (m + 1); }
  function monthRange(a, b) { var out = []; for (var m = a; m <= b; m = addM(m, 1)) out.push(m); return out; }
  function holMonth(ym, asOf) {
    var y = +ym.slice(0, 4), mo = ym.slice(5, 7), days = 0, wkd = 0;
    if (asOf && asOf <= HOL_TRAINED_TO && y > 2026) return { d: 0, w: 0 };
    (HOLIDAYS[y] || []).forEach(function (md) { if (md.slice(0, 2) !== mo) return; days++; var dw = new Date(Date.UTC(y, +mo - 1, +md.slice(3, 5))).getUTCDay(); if (dw >= 1 && dw <= 5) wkd++; });
    return { d: days, w: wkd };
  }
  function holFeatures(ym) {
    var h = holMonth(ym), nx = holMonth(addM(ym, 1), ym), leb = LEBARAN.indexOf(ym) >= 0 ? 1 : 0;
    return { hol_days: h.d, hol_workdays: h.w, hol_next: nx.w, lebaran: leb, pre_lebaran: !leb && LEBARAN.indexOf(addM(ym, 1)) >= 0 ? 1 : 0 };
  }
  var nan = NaN, isNum = function (v) { return typeof v === 'number' && isFinite(v); };
  function mean(a) { var s = 0, n = 0; a.forEach(function (v) { if (!isNaN(v)) { s += v; n++; } }); return n ? s / n : NaN; }
  function std1(a) { var m = mean(a), s = 0; a.forEach(function (v) { s += (v - m) * (v - m); }); return a.length > 1 ? Math.sqrt(s / (a.length - 1)) : NaN; }
  function clip(v, lo, hi) { return isNaN(v) ? v : Math.min(hi, Math.max(lo, v)); }
  function div(a, b) { if (isNaN(a) || isNaN(b)) return NaN; if (b === 0) return a === 0 ? NaN : (a > 0 ? Infinity : -Infinity); return a / b; }
  function ewm(xs, alpha) { var num = 0, den = 0, any = false; for (var i = 0; i < xs.length; i++) { if (isNaN(xs[i])) continue; num = num * (1 - alpha) + xs[i]; den = den * (1 - alpha) + 1; any = true; } return any ? num / den : NaN; }

  /* panel = { skus: [{ sku, cat, brand, desc, hq_class, doi_target, months: { 'YYYY-MM': { oi, oi_hist, f_orig, free, soh,
       present, status, w: [w1..w5], wtotal } } }] }; target = 'YYYY-MM' (the month to forecast); targetOrig = { sku: HQ ORIG }
     for that month when it is not in the panel (the plan month). Returns one feature row per SKU. */
  function buildFeatures(panel, target, targetOrig) {
    var first = null;
    panel.skus.forEach(function (s) { Object.keys(s.months).forEach(function (m) { if (!first || m < first) first = m; }); });
    if (!first || first >= target) return [];
    var months = monthRange(first, target), T = months.length - 1;
    var get = function (s, i, f, dflt) { var r = s.months[months[i]]; var v = r ? r[f] : undefined; return isNum(v) ? v : dflt; };
    var oiH = function (s, i) { if (i < 0) return NaN; var r = s.months[months[i]]; return r ? (isNum(r.oi_hist) ? r.oi_hist : (isNum(r.oi) ? r.oi : 0)) : 0; };
    var oi = function (s, i) { return i < 0 ? NaN : get(s, i, 'oi', 0); };
    var fo = function (s, i) {
      if (i < 0) return NaN;
      if (i === T && targetOrig && s.sku in targetOrig) return isNum(targetOrig[s.sku]) ? targetOrig[s.sku] : 0;
      return get(s, i, 'f_orig', 0);
    };
    var catOf = function (s) { return s.cat || 'Other'; };
    // per month totals: OI and ORIG (ratio_all), OI_hist per category (rs, cat_mom)
    var totOI = [], totFO = [], catTot = {};
    months.forEach(function (m, i) {
      var a = 0, b = 0;
      panel.skus.forEach(function (s) { a += oi(s, i); b += fo(s, i); var c = catOf(s); (catTot[c] = catTot[c] || [])[i] = ((catTot[c] || [])[i] || 0) + oiH(s, i); });
      totOI.push(a); totFO.push(b);
    });
    var W = CFG.ratio_window, ratioAll = months.map(function (m, i) {
      if (i - W < 0) return NaN; var a = 0, b = 0; for (var k = 1; k <= W; k++) { a += totOI[i - k]; b += totFO[i - k]; } return div(a, b);
    });
    var med = (function () { var v = ratioAll.filter(function (x) { return !isNaN(x); }).sort(function (x, y) { return x - y; }); if (!v.length) return 1; var h = v.length >> 1; return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2; })();
    var rAll = isNaN(ratioAll[T]) ? med : ratioAll[T];
    var hol = holFeatures(target), moy = +target.slice(5, 7);
    var catMom = {};
    Object.keys(catTot).forEach(function (c) {
      var l1 = function (i) { return i - 1 < 0 ? NaN : catTot[c][i - 1]; };
      var a = mean([T - 2, T - 1, T].filter(function (i) { return i >= 0; }).map(l1)), b = mean([T - 5, T - 4, T - 3, T - 2, T - 1, T].filter(function (i) { return i >= 0; }).map(l1));
      catMom[c] = clip(div(a, b) - 1, -3, 3);
    });
    var rows = panel.skus.map(function (s) {
      var f = {};
      [1, 2, 3, 6].forEach(function (k) { f['oi_l' + k] = oiH(s, T - k); });
      var L = [f.oi_l1, f.oi_l2, f.oi_l3].map(function (v) { return isNaN(v) ? 0 : v; });
      f.ma3 = (L[0] + L[1] + L[2]) / 3; f.trend = L[0] - L[2]; f.vol3 = std1(L);
      var nh = 0; for (var i = 0; i < T; i++) { var r = s.months[months[i]]; if (r && r.present) nh++; } f.n_hist = nh;
      var oiw = 0, fow = 0, nw = 0;
      for (var k = 1; k <= W; k++) { var o = oi(s, T - k), q = fo(s, T - k); oiw += isNaN(o) ? 0 : o; fow += isNaN(q) ? 0 : q; nw += q > 0 ? 1 : 0; }
      var own = fow === 0 ? NaN : oiw / fow, wt = nw / (nw + CFG.ratio_shrink_k);
      f.ratio = clip(wt * (isNaN(own) ? rAll : own) + (1 - wt) * rAll, CFG.ratio_clip[0], CFG.ratio_clip[1]);
      f.F_orig = fo(s, T); f.has_orig = f.F_orig > 0 ? 1 : 0;
      f.hq_adj = f.has_orig ? f.F_orig * f.ratio : f.ma3; f.p0 = 0.5 * f.ma3 + 0.5 * f.hq_adj;
      // weekly order in of last month, only where W1..W5 add up to Order In within 10%
      var pr = T - 1 >= 0 ? s.months[months[T - 1]] : null;
      f.w_late_l1 = NaN; f.w_first_l1 = NaN;
      if (pr && isNum(pr.wtotal) && pr.wtotal > 0) {
        var po = isNum(pr.oi) ? pr.oi : 0;
        if (Math.abs(pr.wtotal - po) <= 0.10 * Math.max(po, 1)) { var w = pr.w || []; var z = function (v) { return isNum(v) ? v : 0; }; f.w_late_l1 = (z(w[3]) + z(w[4])) / pr.wtotal; f.w_first_l1 = z(w[0]) / pr.wtotal; }
      }
      f.free_l1 = T - 1 >= 0 ? get(s, T - 1, 'free', 0) : NaN; f.soh_l1 = T - 1 >= 0 ? get(s, T - 1, 'soh', 0) : NaN;
      f.cover_l1 = f.ma3 === 0 ? NaN : f.free_l1 / f.ma3;
      var st = pr && pr.status ? String(pr.status) : '';
      f.status_out = PHASEOUT_RX.test(st) && !/existing|top 40/i.test(st) ? 1 : 0; f.status_new = /\bnpd\b/i.test(st) ? 1 : 0;
      f.moy = moy; f.doi_target = isNum(s.doi_target) ? s.doi_target : NaN; f.promo = PROMO_RX.test(s.desc || '') ? 1 : 0;
      f.hq_err_l1 = oi(s, T - 1) - fo(s, T - 1);
      var ab = []; for (var r6 = T - 5; r6 <= T; r6++) { if (r6 - 1 < 0) continue; var fp = fo(s, r6 - 1); ab.push(fp > 0 ? (oi(s, r6 - 1) > fp ? 1 : 0) : NaN); }
      f.hq_above_share6 = mean(ab);
      Object.keys(hol).forEach(function (k) { f[k] = hol[k]; });
      var lag6 = []; for (var k6 = 1; k6 <= CFG.seg_window; k6++) { var v6 = oiH(s, T - k6); lag6.push(isNaN(v6) ? 0 : v6); }
      f.ma6 = mean(lag6); var sd6 = std1(lag6); f.cv6 = f.ma6 === 0 ? 9 : sd6 / f.ma6; f.zeros6 = lag6.filter(function (v) { return v <= 0; }).length;
      var prev = []; for (var j = 0; j <= T; j++) prev.push(oiH(s, j - 1));
      f.ema_s = ewm(prev, 0.5); f.ema_l = ewm(prev, 0.2); f.macd = f.ema_s - f.ema_l;
      var c = catOf(s), ct = catTot[c];
      var share = function (i) { return i < 0 ? NaN : div(oiH(s, i), ct[i]); };
      var sh = []; for (var r2 = Math.max(0, T - 5); r2 <= T; r2++) sh.push(share(r2 - 1));
      var shT = share(T - 1), shv = sh.filter(function (v) { return !isNaN(v); });
      f.rs = shv.length >= 2 ? clip(div(shT, mean(shv)) - 1, -3, 3) : NaN;
      f.cat_mom = catMom[c];
      return { sku: s.sku, s: s, f: f, cat: c, brand: String(s.brand || 'NA').toUpperCase().trim() || 'NA', hq_class: s.hq_class || 'NA', mill: s.mill || 'SRG' };
    });
    // ABC by ma6 within the month, then the segment
    var tot6 = rows.reduce(function (a, r) { return a + r.f.ma6; }, 0), cum = 0;
    rows.slice().sort(function (a, b) { return b.f.ma6 - a.f.ma6; }).forEach(function (r) {
      cum += r.f.ma6; var p = tot6 > 0 ? cum / tot6 : NaN;
      r.abc = p <= CFG.abc_cut[0] ? 'A' : p <= CFG.abc_cut[1] ? 'B' : 'C';
      r.segment = (r.f.zeros6 >= CFG.zero_months_intermittent || r.f.n_hist < 3 || r.abc === 'C') ? 'intermittent / tiny' : (r.f.cv6 > CFG.cv_jumpy ? 'jumpy' : 'steady');
    });
    return rows;
  }

  function codeOf(list, v) {
    var i = list.indexOf(v); if (i >= 0) return i;
    var lv = String(v).toLowerCase(); for (var j = 0; j < list.length; j++) if (list[j].toLowerCase() === lv) return j;
    return -1;
  }
  function matrices(P, rows) {
    var li = P.lgb_inputs, sk = P.sk_inputs, cats = li.category_codes, w2 = P.m2_weights;
    var nl = li.columns.length, ns = sk.columns.length, Xl = new Float32Array(rows.length * nl), Xs = new Float32Array(rows.length * ns);
    rows.forEach(function (r, i) {
      var f = r.f, s = Math.max(f.ma3, f.F_orig, 50); r.scale = s;
      var M2 = 0; Object.keys(w2).forEach(function (c) { var v = f[c]; M2 += (isNaN(v) ? 0 : v) * w2[c]; }); r.M0 = f.p0; r.M2 = Math.max(0, M2);
      var lab = { cat: r.cat, brand: r.brand, hq_class: r.hq_class, mill: r.mill, segment: r.segment };
      li.columns.forEach(function (c, j) {
        var v;
        if (c === 'base_rel') v = r.M2 / s;
        else if (cats[c]) v = codeOf(cats[c], lab[c] === '' && cats[c].indexOf('') < 0 ? 'NA' : lab[c]);
        else if (li.divided_by_scale.indexOf(c) >= 0) v = (isNaN(f[c]) ? 0 : f[c]) / s;
        else v = f[c];
        Xl[i * nl + j] = v;
      });
      sk.columns.forEach(function (c, j) {
        var v;
        if (j < NUM3.length) { v = f[c]; if (REL3.indexOf(c) >= 0) v = v / s; v = isNaN(v) ? 0 : clip(v, -20, 20); }
        else { var k = c.indexOf('_'), grp = c.slice(0, k), val = c.slice(k + 1); if (grp === 'segment') v = r.segment === val ? 1 : 0; else if (grp === 'mill') v = r.mill === val ? 1 : 0; else v = (cats.cat[codeOf(cats.cat, r.cat)] === val) ? 1 : 0; }
        Xs[i * ns + j] = v;
      });
    });
    return { Xl: Xl, Xs: Xs, nl: nl, ns: ns };
  }

  var state = { P: null, sess: null, loading: null, base: null };
  function load(base, ort) {
    if (state.loading) return state.loading;
    state.base = base;
    var fetchJson = function (u) { return fetch(u, { cache: 'no-cache' }).then(function (r) { if (!r.ok) throw new Error(u + ': HTTP ' + r.status); return r.json(); }); };
    var fetchBuf = function (u) { return fetch(u, { cache: 'no-cache' }).then(function (r) { if (!r.ok) throw new Error(u + ': HTTP ' + r.status + (r.status === 404 ? ' (on IIS check the .onnx MIME type in web.config)' : '')); return r.arrayBuffer(); }); };
    state.loading = fetchJson(base + 'pipeline.json').then(function (P) {
      state.P = P;
      var names = P.lgb_inputs.file_models.concat(P.sk_inputs.file_models);
      return Promise.all(names.map(function (n) { return fetchBuf(base + n + '.onnx').then(function (b) { return ort.InferenceSession.create(new Uint8Array(b)); }); }))
        .then(function (ss) { state.sess = {}; names.forEach(function (n, i) { state.sess[n] = ss[i]; }); return P; });
    });
    state.loading.catch(function () { state.loading = null; });
    return state.loading;
  }
  // Node / tests: pass the pipeline and sessions directly
  function useLoaded(P, sess) { state.P = P; state.sess = sess; state.loading = Promise.resolve(P); }

  function run(ort, name, X, n, rows) { return state.sess[name].run({ X: new ort.Tensor('float32', X, [rows, n]) }).then(function (o) { return o[Object.keys(o)[0]].data; }); }

  /* Forecast the target month: M9 (order in) and P95 (high level) per SKU. */
  function predict(ort, panel, target, targetOrig) {
    var P = state.P, rows = buildFeatures(panel, target, targetOrig);
    if (!rows.length) return Promise.resolve([]);
    var X = matrices(P, rows), n = rows.length;
    var jobs = ['m3_correction_seed0', 'm3_correction_seed1', 'm3_correction_seed2', 'p95_buffer_size'].map(function (m) { return run(ort, m, X.Xl, X.nl, n); })
      .concat(['m6_correction', 'm7_correction', 'm8_correction'].map(function (m) { return run(ort, m, X.Xs, X.ns, n); }));
    return Promise.all(jobs).then(function (o) {
      var w = P.m9_weights;
      rows.forEach(function (r, i) {
        var s = r.scale;
        r.M3 = Math.max(0, r.M2 + (o[0][i] + o[1][i] + o[2][i]) / 3 * s);
        r.M6 = Math.max(0, r.M0 + o[4][i] * s); r.M7 = Math.max(0, r.M2 + o[5][i] * s); r.M8 = Math.max(0, r.M2 + o[6][i] * s);
        r.M9 = w.M0 * r.M0 + w.M2 * r.M2 + w.M3 * r.M3 + w.M6 * r.M6 + w.M7 * r.M7 + w.M8 * r.M8;
        r.P95 = Math.max(0, o[3][i] * s);
      });
      return rows;
    });
  }

  function millRule(F) { return F <= 0 ? 0 : F < 100 ? 100 : F <= 700 ? F : 0.4 * F; }
  function safetyS(sku, cat) {
    var S = state.P.safety_margin_S;
    if (sku in S.per_sku) return { v: S.per_sku[sku], src: 'SKU' };
    var cv = S.by_category_if_under_6_months; if (cat in cv) return { v: cv[cat], src: 'kategori' };
    return { v: 0, src: 'tidak ada' };
  }
  /* Buffer per SKU. items: [{ key, group, orig, M9, P95, sku, cat, phaseOut }]. step = 1 is the allocation option
     (total = mill rule total of the group); step < 1 is the sizing option, T = max(lean total L, step x mill total).
     totals: { group: cartons } typed by the planner; such a group uses that total instead, shared out the same way. */
  function buffer(items, step, totals) {
    step = step || 1; var bmin = state.P.buffer.b_min || CFG.b_min, cap = state.P.buffer.lean_total_cap_share_of_orig || 0.5;
    var groups = {};
    items.forEach(function (it) {
      it.Bmill = millRule(it.orig); var sv = safetyS(it.sku, it.cat); it.S = sv.v; it.Ssrc = sv.src;
      var l = Math.max(0, it.P95 - it.orig); l = l > 0 ? Math.max(l, bmin) : 0; l = Math.min(l, cap * it.orig); it.Lrow = it.phaseOut ? 0 : l;
      (groups[it.group] = groups[it.group] || []).push(it);
    });
    Object.keys(groups).forEach(function (g) {
      var d = groups[g], Mt = 0, L = 0; d.forEach(function (it) { Mt += it.Bmill; L += it.Lrow; });
      var man = totals && isNum(totals[g]) && totals[g] >= 0, T = man ? totals[g] : step >= 1 ? Mt : Math.max(L, step * Mt);
      var b = function (lam, it) { if (it.phaseOut) return 0; var raw = Math.max(0, it.M9 * Math.max(0, 1 + it.S + lam) - it.orig); return raw > 0 ? Math.max(raw, bmin) : 0; };
      if (T <= 0) { d.forEach(function (it) { it.B = 0; it.lambda = null; it.groupT = 0; it.groupMill = Mt; it.groupL = L; it.manual = man; }); return; }
      var lo = -5, hi = 20;
      for (var k = 0; k < 60; k++) { var mid = (lo + hi) / 2, sum = 0; d.forEach(function (it) { sum += b(mid, it); }); if (sum < T) lo = mid; else hi = mid; }
      d.forEach(function (it) { it.B = b(hi, it); it.lambda = hi; it.groupT = T; it.groupMill = Mt; it.groupL = L; it.manual = man; });
    });
    return items;
  }

  var api = { NUM3: NUM3, REL3: REL3, HOLIDAYS: HOLIDAYS, LEBARAN: LEBARAN, addMonth: addM, holFeatures: holFeatures, buildFeatures: buildFeatures, matrices: matrices,
    load: load, useLoaded: useLoaded, predict: predict, buffer: buffer, millRule: millRule, safetyS: safetyS,
    pipeline: function () { return state.P; }, ready: function () { return !!state.sess; } };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.M9 = api;
})(typeof window !== 'undefined' ? window : this);
