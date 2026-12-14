/* Saran Buffer v3.1: load closings + Forecast HQ M+1, run the M9 model (model/m9.js, ONNX in the browser), and advise
   per SKU what to change: buffer, and Forecast HQ where the model disagrees. The buffer total of each machine category
   defaults to the advised total (mill rule) and can be overridden; the allocator shares it out by the model's signal. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var fmt0 = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 });
  var N = function (v) { return v === null || v === undefined || isNaN(v) ? '–' : fmt0.format(Math.round(v)); };
  var pct = function (v) { return (v > 0 ? '+' : '') + fmt0.format(Math.round(v)) + '%'; };
  var LS = 'saran_buffer_v31';

  var app = {
    closings: {},      // month -> { name, sheet, rows, weekly, issues }
    forecast: null,    // { month, name, rows }
    machFile: {},      // nomat -> machine (Material -> Mesin file)
    machSrc: null,
    log: [],
    cfg: loadCfg(),    // { step, totals: { group: cartons }, onlyChange, minDiff, q }
    res: null,         // last model result
    model: { st: 'idle', err: null }
  };
  function loadCfg() { try { var o = JSON.parse(localStorage.getItem(LS) || '{}'); return { step: o.step || 1, totals: o.totals || {}, onlyChange: o.onlyChange !== false, q: '', grp: '' }; } catch (e) { return { step: 1, totals: {}, onlyChange: true, q: '', grp: '' }; } }
  function saveCfg() { try { localStorage.setItem(LS, JSON.stringify({ step: app.cfg.step, totals: app.cfg.totals, onlyChange: app.cfg.onlyChange })); } catch (e) {} }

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
  function addWorkbook(file, wb) {
    var kind = kindOf(wb, file.name), plant = $('plant').value.trim();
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
  function readFiles(files) {
    var list = Array.prototype.slice.call(files); if (!list.length) return;
    busy('Membaca ' + list.length + ' file…');
    var i = 0;
    (function next() {
      if (i >= list.length) { busy(null); recompute(); return; }
      var file = list[i++], fr = new FileReader();
      fr.onload = function () {
        try { var wb = XLSX.read(new Uint8Array(fr.result), { type: 'array' }); var r = addWorkbook(file, wb); app.log.unshift([r[0], file.name, r[1]]); }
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
    var id = ++runId; busy('Menjalankan model v3.1…'); render();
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
        allocate(); busy(null); render();
      });
    }).catch(function (e) { if (id !== runId) return; busy(null); app.res = null; app.model.st = 'error'; app.model.err = String(e && e.message || e); render(); });
  }
  // Buffer per article from the allocator, then per Nomat by share.
  function allocate() {
    var R = app.res; if (!R) return;
    var totals = {}; Object.keys(app.cfg.totals).forEach(function (g) { if (typeof app.cfg.totals[g] === 'number') totals[g] = app.cfg.totals[g]; });
    var items = R.arts.map(function (a) { return { key: a.key, sku: a.sku, cat: a.cat, group: a.group, orig: a.orig, M9: a.M9, P95: a.P95, phaseOut: a.phaseOut, sh: a.sh, seg: a.seg, out: a.out }; });
    M9.buffer(items, app.cfg.step, totals);
    var autoT = {}; // the group total without a typed override, shown as the advised total
    M9.buffer(items.map(function (x) { return { key: x.key, sku: x.sku, cat: x.cat, group: x.group, orig: x.orig, M9: x.M9, P95: x.P95, phaseOut: x.phaseOut }; }), app.cfg.step, {}).forEach(function (x) { autoT[x.group] = x.groupT; });
    var groups = {}, rows = [], D = R.D;
    items.forEach(function (it) {
      var g = groups[it.group] = groups[it.group] || { g: it.group, n: 0, orig: 0, M9: 0, mill: it.groupMill, auto: autoT[it.group], T: it.groupT, manual: it.manual, B: 0, B0: 0, fs: 0, pp: 0 };
      g.n++; g.orig += it.orig; g.M9 += it.M9; g.B += it.B;
      Object.keys(it.sh).forEach(function (k) {
        var s = R.by[k], f = it.sh[k], orig = typeof s.fhq[D.target] === 'number' ? s.fhq[D.target] : 0, B = it.B * f, M9v = it.M9 * f, fs = s.fs || 0;
        var r = { s: s, grp: it.group, share: f, n: Object.keys(it.sh).length, orig: orig, M9: M9v, P95: it.P95 * f, B: B, B0: s.buf0, fs: fs, pp: Math.max(0, orig + B - fs),
          oi3: D.cms.slice(-3).reduce(function (a, mo) { return a + (s.oi[mo] || 0); }, 0), S: it.S, Ssrc: it.Ssrc, lambda: it.lambda, seg: it.seg, out: it.out, phaseOut: it.phaseOut, artOrig: it.orig, artM9: it.M9, artB: it.B };
        advise(r); rows.push(r);
        g.B0 += s.buf0 || 0; g.fs += fs; g.pp += r.pp;
      });
    });
    R.rows = rows; R.groups = Object.keys(groups).map(function (k) { return groups[k]; }).sort(function (a, b) { return b.orig - a.orig; });
  }
  // What to change on this SKU: buffer (vs the buffer in the latest closing) and Forecast HQ (vs the model).
  function advise(r) {
    var a = [], score = 0, B = Math.round(r.B), B0 = r.B0;
    if (r.phaseOut) {
      if (B0 > 0) { a.push(['bad', 'Hapus buffer ' + N(B0) + (r.out ? ': SKU phase-out (keterangan)' : ': tidak ada Forecast HQ ORIG')]); score += B0; }
    } else if (typeof B0 === 'number') {
      var d = B - B0;
      if (Math.abs(d) >= Math.max(100, 0.2 * Math.max(B0, B))) { a.push([d > 0 ? 'up' : 'down', (d > 0 ? 'Naikkan' : 'Turunkan') + ' buffer ' + N(B0) + ' → ' + N(B) + ' (' + (d > 0 ? '+' : '−') + N(Math.abs(d)) + ')']); score += Math.abs(d); }
    } else if (B > 0) { a.push(['up', 'Pasang buffer ' + N(B)]); score += B; }
    if (r.orig >= 500 && !r.oi3 && !r.out) {
      a.push(['warn', 'Tidak ada order in di 3 closing terakhir, tapi Forecast HQ ' + N(r.orig) + ': cek apakah Nomat berganti (riwayat lama tidak terbaca), angka model kurang bisa dipegang']); score += r.orig / 2;
    } else if (r.orig > 0 && r.M9 > 0) {
      var gap = (r.orig - r.M9) / r.M9 * 100, abs = Math.abs(r.orig - r.M9);
      if (Math.abs(gap) >= 20 && abs >= 500) {
        a.push(['fc', gap > 0 ? 'Forecast HQ ' + N(r.orig) + ' di atas model ' + N(r.M9) + ' (' + pct(gap) + '): risiko stok lebih, cek ke HQ' : 'Forecast HQ ' + N(r.orig) + ' di bawah model ' + N(r.M9) + ' (' + pct(gap) + '): risiko kurang stok' + (B > 0 ? ', buffer ' + N(B) + ' menutup ' + Math.min(100, Math.round(B / abs * 100)) + '% selisihnya' : '')]);
        score += abs;
      }
    } else if (r.orig <= 0 && r.M9 >= 500 && !r.out) { a.push(['fc', 'Tidak ada Forecast HQ, model memperkirakan ' + N(r.M9) + ': konfirmasi ke HQ']); score += r.M9; }
    r.adv = a; r.score = score;
  }

  /* ---------- view ---------- */
  function busy(t) { var b = $('busy'); b.hidden = !t; if (t) b.textContent = t; }
  function esc2(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function render() {
    var cms = Object.keys(app.closings).sort(), latest = cms[cms.length - 1], target = latest ? addMonths(latest, 1) : null;
    // files
    var fl = cms.map(function (m) { var c = app.closings[m]; return '<li><b>Closing ' + monthLabel(m) + '</b> · ' + c.rows.length + ' SKU · <span class="mut">' + esc2(c.name) + '</span> <button class="x" data-del="c:' + m + '" title="Hapus">✕</button></li>'; });
    if (app.forecast) fl.push('<li><b>Forecast HQ ' + monthLabel(app.forecast.month) + '</b> · ' + app.forecast.rows.length + ' SKU · <span class="mut">' + esc2(app.forecast.name) + '</span> <button class="x" data-del="f" title="Hapus">✕</button>' + (target && app.forecast.month !== target ? ' <span class="tag bad">bukan bulan ' + monthLabel(target) + ', tidak dipakai</span>' : '') + '</li>');
    if (app.machSrc) fl.push('<li><b>Material → Mesin</b> · ' + Object.keys(app.machFile).length + ' SKU · <span class="mut">' + esc2(app.machSrc) + '</span> <button class="x" data-del="m" title="Hapus">✕</button></li>');
    $('files').innerHTML = fl.length ? '<ul>' + fl.join('') + '</ul>' : '<p class="mut">Belum ada file.</p>';
    $('log').innerHTML = app.log.filter(function (l) { return l[0] === 'bad'; }).slice(0, 6).map(function (l) { return '<div class="tag bad">' + esc2(l[1]) + ': ' + esc2(l[2]) + '</div>'; }).join('');
    var need = [];
    if (cms.length < 4) need.push('closing minimal 4 bulan terakhir (lebih banyak lebih baik; model memakai 6 bulan riwayat)');
    if (target && (!app.forecast || app.forecast.month !== target)) need.push('Forecast HQ ' + monthLabel(target) + ' (ORIG)');
    $('need').innerHTML = need.length ? 'Masih perlu: ' + need.map(esc2).join(' · ') : '';
    var R = app.res, out = $('out');
    if (app.model.st === 'error') { out.innerHTML = '<div class="card bad">Model v3.1 tidak bisa dijalankan: ' + esc2(app.model.err) + '. Pastikan folder model/ dan vendor/ort/ ikut tersalin ke server, dan di IIS web.config ikut (tipe MIME .onnx / .wasm).</div>'; return; }
    if (!R || !R.rows) { out.innerHTML = ''; return; }
    var D = R.D, rows = R.rows, groups = R.groups;
    var tot = rows.reduce(function (a, r) { a.orig += r.orig; a.M9 += r.M9; a.B += r.B; a.B0 += r.B0 || 0; a.pp += r.pp; if (r.adv.length) a.chg++; return a; }, { orig: 0, M9: 0, B: 0, B0: 0, pp: 0, chg: 0 });
    var P = M9.pipeline(), h = [];
    h.push('<div class="kpis">' +
      kpi('Bulan rencana', monthLabel(D.target), 'dari closing ' + monthLabel(D.latest) + ' (' + D.cms.length + ' bulan)') +
      kpi('Forecast HQ ORIG', N(tot.orig), 'karton') +
      kpi('Forecast model M9', N(tot.M9), (tot.orig ? pct((tot.M9 - tot.orig) / tot.orig * 100) + ' vs HQ' : '')) +
      kpi('Buffer saran', N(tot.B), 'buffer closing sekarang ' + N(tot.B0)) +
      kpi('SKU perlu diubah', N(tot.chg), 'dari ' + N(rows.length) + ' SKU') + '</div>');
    // groups
    h.push('<section class="card"><div class="hd"><h2>Total buffer per kategori mesin</h2><div class="seg" role="group" aria-label="Total buffer">' +
      [[1, 'Saran (aturan mill)'], [0.9, '90%'], [0.8, '80%'], [0.7, '70%'], [0.6, '60%']].map(function (o) { return '<button data-step="' + o[0] + '" class="' + (app.cfg.step === o[0] ? 'on' : '') + '">' + o[1] + '</button>'; }).join('') + '</div></div>' +
      '<p class="mut">Total saran = aturan mill per SKU (≤ 700 karton: sama dengan ORIG, di atas itu 40%), lalu dibagi ulang oleh model ke SKU yang paling berisiko kurang stok. 90%–60% memperkecil total (tidak di bawah batas aman P95). Isi <b>Total manual</b> untuk memakai angka sendiri; pembagian per SKU tetap mengikuti sinyal model. Kosongkan untuk kembali ke saran.</p>' +
      '<div class="tw"><table class="t"><thead><tr><th>Kategori mesin</th><th class="r">SKU</th><th class="r">Forecast HQ</th><th class="r">Model M9</th><th class="r">Buffer closing</th><th class="r">Total saran</th><th class="r">Total manual</th><th class="r">Buffer dipakai</th></tr></thead><tbody>' +
      groups.map(function (g) {
        var man = typeof app.cfg.totals[g.g] === 'number';
        return '<tr class="' + (man ? 'man' : '') + '"><td><a href="#" data-grp="' + esc2(g.g) + '">' + esc2(g.g) + '</a></td><td class="r">' + g.n + '</td><td class="r">' + N(g.orig) + '</td><td class="r">' + N(g.M9) + '</td><td class="r">' + N(g.B0) + '</td><td class="r">' + N(g.auto) + '</td>' +
          '<td class="r"><input type="number" min="0" step="100" inputmode="numeric" data-tot="' + esc2(g.g) + '" value="' + (man ? app.cfg.totals[g.g] : '') + '" placeholder="' + N(g.auto) + '" aria-label="Total manual ' + esc2(g.g) + '"></td><td class="r b">' + N(g.B) + (man ? ' <span class="tag">manual</span>' : '') + '</td></tr>';
      }).join('') + '</tbody><tfoot><tr><td>Total</td><td class="r">' + R.arts.length + '</td><td class="r">' + N(tot.orig) + '</td><td class="r">' + N(tot.M9) + '</td><td class="r">' + N(tot.B0) + '</td><td class="r">' + N(groups.reduce(function (a, g) { return a + (g.auto || 0); }, 0)) + '</td><td></td><td class="r b">' + N(tot.B) + '</td></tr></tfoot></table></div></section>');
    // SKUs
    var q = app.cfg.q.toLowerCase(), list = rows.filter(function (r) {
      if (app.cfg.onlyChange && !r.adv.length) return false;
      if (app.cfg.grp && r.grp !== app.cfg.grp) return false;
      if (q && (r.s.key + ' ' + (r.s.art || '') + ' ' + (r.s.name || '') + ' ' + r.grp).toLowerCase().indexOf(q) < 0) return false;
      return true;
    }).sort(function (a, b) { return b.score - a.score || b.orig - a.orig; });
    h.push('<section class="card"><div class="hd"><h2>Saran per SKU</h2><div class="tools">' +
      '<label><input type="checkbox" id="onlyChange"' + (app.cfg.onlyChange ? ' checked' : '') + '> Hanya yang perlu diubah</label>' +
      (app.cfg.grp ? '<span class="tag">' + esc2(app.cfg.grp) + ' <button class="x" id="clrGrp" title="Semua kategori">✕</button></span>' : '') +
      '<input type="search" id="q" placeholder="Cari Nomat, artikel, nama" value="' + esc2(app.cfg.q) + '"><button id="export" class="btn">Unduh Excel</button></div></div>' +
      '<p class="mut">' + list.length + ' SKU, urut dari dampak terbesar. Buffer closing = kolom buffer di closing ' + monthLabel(D.latest) + '. PP = Forecast HQ + buffer saran − stok bebas.</p>' +
      '<div class="tw"><table class="t sku"><thead><tr><th>SKU</th><th>Kategori mesin</th><th class="r">Forecast HQ</th><th class="r">Model M9</th><th class="r">Buffer closing</th><th class="r">Buffer saran</th><th class="r">Stok bebas</th><th class="r">PP saran</th><th>Yang perlu diubah</th></tr></thead><tbody>' +
      list.slice(0, 400).map(function (r) {
        var s = r.s, tip = 'M9 ' + N(r.M9) + ' · P95 ' + N(r.P95) + ' · S ' + (Math.round((r.S || 0) * 100) / 100) + ' (' + r.Ssrc + ')' + (r.lambda !== null && r.lambda !== undefined ? ' · λ grup ' + Math.round(r.lambda * 1000) / 1000 : '') + ' · ' + r.seg + (r.n > 1 ? ' · artikel dibagi ke ' + r.n + ' Nomat, bagian ini ' + Math.round(r.share * 100) + '%' : '');
        return '<tr><td><span class="nm">' + esc2(s.name || '') + '</span><span class="code">' + esc2(s.nomat || '') + (s.art ? ' · ' + esc2(s.art) : '') + '</span></td><td>' + esc2(r.grp) + '</td><td class="r">' + N(r.orig) + '</td><td class="r" title="' + esc2(tip) + '">' + N(r.M9) + '</td><td class="r">' + N(r.B0) + '</td><td class="r b">' + N(r.B) + '</td><td class="r">' + N(r.fs) + '</td><td class="r">' + N(r.pp) + '</td><td>' +
          (r.adv.length ? r.adv.map(function (x) { return '<div class="adv ' + x[0] + '">' + esc2(x[1]) + '</div>'; }).join('') : '<span class="mut">tetap</span>') + '</td></tr>';
      }).join('') + (list.length > 400 ? '<tr><td colspan="9" class="mut">' + (list.length - 400) + ' SKU lagi: pakai pencarian atau Unduh Excel.</td></tr>' : '') + '</tbody></table></div></section>');
    h.push('<p class="mut foot">Model v3.1 (M9) dilatih ' + esc2(P.trained_on) + ', berjalan di browser ini (' + R.ms + ' ms, tanpa server, tanpa GPU).</p>');
    out.innerHTML = h.join('');
  }
  function kpi(k, v, n) { return '<div class="kpi"><span class="k">' + k + '</span><span class="v">' + v + '</span><span class="n">' + n + '</span></div>'; }

  function exportXlsx() {
    var R = app.res; if (!R || !R.rows) return;
    var D = R.D, wb = XLSX.utils.book_new();
    var sku = [['bulan', 'nomat', 'article_code', 'deskripsi', 'kategori_mesin', 'forecast_hq_orig', 'forecast_m9', 'p95', 'buffer_closing', 'buffer_saran', 'stok_bebas', 'pp_saran', 'perlu_diubah', 'saran']];
    R.rows.slice().sort(function (a, b) { return b.score - a.score; }).forEach(function (r) { sku.push([D.target, r.s.nomat, r.s.art, r.s.name, r.grp, Math.round(r.orig), Math.round(r.M9), Math.round(r.P95), r.B0 === null ? null : Math.round(r.B0), Math.round(r.B), r.fs, Math.round(r.pp), r.adv.length ? 'ya' : 'tidak', r.adv.map(function (x) { return x[1]; }).join('; ')]); });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sku), 'saran_sku');
    var gr = [['kategori_mesin', 'sku', 'forecast_hq_orig', 'forecast_m9', 'buffer_closing', 'total_saran', 'total_manual', 'buffer_dipakai']];
    R.groups.forEach(function (g) { gr.push([g.g, g.n, Math.round(g.orig), Math.round(g.M9), Math.round(g.B0), Math.round(g.auto || 0), typeof app.cfg.totals[g.g] === 'number' ? app.cfg.totals[g.g] : null, Math.round(g.B)]); });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(gr), 'total_per_kategori');
    XLSX.writeFile(wb, 'Saran_Buffer_' + D.target + '.xlsx');
  }

  /* ---------- events ---------- */
  function onFiles(e) { readFiles(e.target.files); e.target.value = ''; }
  $('pick').addEventListener('change', onFiles);
  var dz = $('drop');
  ['dragenter', 'dragover'].forEach(function (t) { dz.addEventListener(t, function (e) { e.preventDefault(); dz.classList.add('over'); }); });
  ['dragleave', 'drop'].forEach(function (t) { dz.addEventListener(t, function (e) { e.preventDefault(); dz.classList.remove('over'); }); });
  dz.addEventListener('drop', function (e) { readFiles(e.dataTransfer.files); });
  $('plant').addEventListener('change', function () { app.log.unshift(['ok', 'plant', 'kode plant diubah: muat ulang file closing']); render(); });
  document.addEventListener('click', function (e) {
    var t = e.target, d = t.getAttribute && t.getAttribute('data-del');
    if (d) { if (d === 'f') app.forecast = null; else if (d === 'm') { app.machFile = {}; app.machSrc = null; } else delete app.closings[d.slice(2)]; recompute(); return; }
    var st = t.getAttribute && t.getAttribute('data-step');
    if (st) { app.cfg.step = +st; saveCfg(); allocate(); render(); return; }
    var g = t.getAttribute && t.getAttribute('data-grp');
    if (g !== null && g !== undefined && t.tagName === 'A') { e.preventDefault(); app.cfg.grp = g; app.cfg.onlyChange = false; render(); var sk = document.querySelector('table.sku'); if (sk) sk.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
    if (t.id === 'clrGrp') { app.cfg.grp = ''; render(); return; }
    if (t.id === 'export') exportXlsx();
  });
  document.addEventListener('change', function (e) {
    var t = e.target, g = t.getAttribute('data-tot');
    if (g !== null) { var v = t.value.trim() === '' ? null : Math.max(0, +t.value); if (v === null || isNaN(v)) delete app.cfg.totals[g]; else app.cfg.totals[g] = v; saveCfg(); allocate(); render(); return; }
    if (t.id === 'onlyChange') { app.cfg.onlyChange = t.checked; saveCfg(); render(); }
  });
  document.addEventListener('input', function (e) { if (e.target.id === 'q') { app.cfg.q = e.target.value; var pos = e.target.selectionStart; render(); var q = $('q'); q.focus(); try { q.setSelectionRange(pos, pos); } catch (x) {} } });
  $('resetTot').addEventListener('click', function () { app.cfg.totals = {}; saveCfg(); allocate(); render(); });
  initModel().then(function () { $('mstat').textContent = 'Model v3.1 siap (dilatih ' + M9.pipeline().trained_on + ').'; }, function (e) { $('mstat').textContent = 'Model gagal dimuat: ' + (e && e.message || e); render(); });
  render();
  window.__app = app; // for tests
})();
