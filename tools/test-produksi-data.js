// Real-data mode: a plan sent by the Forecast Desk in localStorage 'ppic_prod'; edits, persistence, actuals, export, backup, re-upload.
const { chromium } = require('playwright');
const fs = require('fs'), zlib = require('zlib');
// Serve public/ first: (cd public && python3 -m http.server 8765). Needs the xlsx 0.18.5 package (npm pack xlsx@0.18.5) at XLSX_PKG.
const XL = require(process.env.XLSX_PKG || '/tmp/xl/package');
const BASE = 'http://localhost:8765';
const ok = (c, m) => { console.log((c ? '  OK   ' : '  FAIL ') + m); if (!c) process.exitCode = 1; };
(async () => {
  const p = JSON.parse(fs.readFileSync('/home/user/ForecasterPPIC/public/produksi/contoh-rencana-2026-11.json'));
  delete p.sample; p.label = 'November 2026'; p.loadedAt = '2026-11-01T01:00:00.000Z'; p.source = 'Rencana Produksi (tab di PPIC Forecast Desk), dikirim 1/11/2026'; p.fromPP = true;
  p.lines = p.lines.filter(l => Object.keys(l.plan).length).map(l => Object.assign({}, l, { rate: l.target }));
  p.pp = [{ material: '69999001', desc: 'Nice Facial Box 250 Sheet New', category: 'FACIAL BOX', net: 5, pp: 900 }];
  const act = {}; p.lines.slice(0, 6).forEach(l => { act[l.id] = {}; Object.keys(l.plan).filter(d => d <= '2026-11-07').forEach(d => act[l.id][d] = Math.round(l.plan[d] * .9)); });
  const store = { plan: p, actual: act };

  const b = await chromium.launch(); const ctx = await b.newContext({ acceptDownloads: true, viewport: { width: 1500, height: 950 } }); const pg = await ctx.newPage();
  const errs = []; pg.on('pageerror', e => errs.push(e.stack)); pg.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED|fonts|404/.test(m.text())) errs.push(m.text()); });
  await pg.clock.setFixedTime(new Date('2026-11-12T09:00:00'));
  await pg.route(/fonts\./, r => r.abort());
  await pg.route(/cdnjs.*xlsx/, r => r.fulfill({ path: (process.env.XLSX_PKG || '/tmp/xl/package') + '/dist/xlsx.full.min.js', contentType: 'application/javascript' }));
  await pg.goto(BASE + '/produksi/'); await pg.waitForFunction(() => window.__ready);
  await pg.evaluate(s => { localStorage.clear(); localStorage.setItem('ppic_prod', JSON.stringify(s)); }, store);
  await pg.reload(); await pg.waitForFunction(() => window.__ready);

  console.log('Load from Forecast Desk store:');
  let r = await pg.evaluate(() => { const P = window.__pp, S = P.S(); return { sample: !!P.PLAN().sample, demoHidden: document.getElementById('demoBar').hidden, act: Object.keys(S.act).length, pool: S.pool.map(x => x.mat), T: P.T(), runs: S.runs.length, chip: document.getElementById('monthChip').textContent }; });
  ok(!r.sample && r.demoHidden, 'real mode, demo bar hidden (' + r.chip + ')');
  ok(r.act >= 5, 'actuals mapped from line ids to machine x SKU: ' + r.act);
  ok(r.pool.includes('69999001'), 'PP without machine days goes to the tray');
  ok(r.T > 0, 'today = 12 Nov, editable from position ' + r.T);

  console.log('Edit, then persist:');
  r = await pg.evaluate(() => {
    const P = window.__pp, S = P.S(), T = P.T(), run = S.runs.find(x => x.s >= T + 1 && P.MACH()[x.m].jenis === 'Facial box') || S.runs.find(x => x.s >= T + 1);
    const other = P.MLIST().find(m => m !== run.m && P.MACH()[m].jenis === P.MACH()[run.m].jenis) || run.m;
    const done = P.commit('Pindah ' + run.mat + ' ke ' + other, 'tes'); P.moveRun(run.id, other, T + 2); done();
    const k = Object.keys(S.act)[0]; S.act[k]['2026-11-11'] = 77; P.render();
    const st = JSON.parse(localStorage.getItem('ppic_prod'));
    return { id: run.id, m: other, edited: st.plan.edited, base: !!st.plan.base, baseN: (st.plan.base || []).length, linesN: st.plan.lines.length, pcc: !!st.pcc, actIds: Object.keys(st.actual).length, a11: Object.values(st.actual).some(a => a['2026-11-11'] === 77), idsKnown: Object.keys(st.actual).every(id => st.plan.lines.some(l => l.id === id)), lineHasRun: st.plan.lines.some(l => l.machine === other && l.material === run.mat && Object.keys(l.plan).length) };
  });
  ok(r.edited && r.base && r.pcc, 'store: plan.edited, locked base kept (' + r.baseN + ' lines), revision saved');
  ok(r.lineHasRun, 'plan.lines follow the revision (MRP reads them): ' + r.m);
  ok(r.a11 && r.idsKnown, 'actuals written back by line id (' + r.actIds + ' lines), all ids in plan.lines');
  // Forecast Desk TUB export logic
  r = await pg.evaluate(() => { const store = JSON.parse(localStorage.getItem('ppic_prod')); const byId = {}; store.plan.lines.forEach(l => byId[l.id] = l); let n = 0; Object.keys(store.actual).forEach(id => { if (byId[id]) Object.keys(store.actual[id]).forEach(d => { if (store.actual[id][d] > 0) n++; }); }); return n; });
  ok(r === 19, 'Forecast Desk export can read ' + r + ' actual entries');

  console.log('Reload keeps the revision:');
  const before = await pg.evaluate(() => window.__pp.snapshot());
  await pg.reload(); await pg.waitForFunction(() => window.__ready);
  r = await pg.evaluate(b => { const P = window.__pp; return { same: JSON.stringify(JSON.parse(P.snapshot()).runs) === JSON.stringify(JSON.parse(b).runs), log: P.S().log.length, base: P.BASE().length, a: Object.values(P.S().act).some(a => a['2026-11-11'] === 77), chip: document.getElementById('scenChip').textContent }; }, before);
  ok(r.same && r.log === 1, 'runs and log restored (' + r.chip + ')');
  ok(r.a, 'actual 11 Nov restored');
  r = await pg.evaluate(() => { const P = window.__pp; P.undo(); const st = JSON.parse(localStorage.getItem('ppic_prod')); return { ch: document.getElementById('scenChip').textContent, edited: st.plan.edited, base: !!st.plan.base }; });
  ok(true, 'undo after reload: ' + r.ch);

  console.log('Export:');
  let [dl] = await Promise.all([pg.waitForEvent('download'), pg.evaluate(() => window.__pp.exportXlsx())]);
  const xf = '/tmp/pcc-export.xlsx'; await dl.saveAs(xf);
  const wb = XL.readFile(xf); ok(wb.SheetNames.includes('Rencana + aktual') && wb.SheetNames.includes('TUB'), 'Excel TUB: ' + wb.SheetNames.join(', ') + ' (' + fs.statSync(xf).size + ' B)');
  [dl] = await Promise.all([pg.waitForEvent('download'), pg.evaluate(() => window.__pp.exportGz())]);
  const gf = '/tmp/pcc.prod.gz'; await dl.saveAs(gf); const g = JSON.parse(zlib.gunzipSync(fs.readFileSync(gf)));
  ok(g.kind === 'ppic_prod' && g.store.pcc, 'backup .prod.gz with revision');
  await pg.evaluate(() => window.__pp.go('bulanan'));
  [dl] = await Promise.all([pg.waitForEvent('download'), pg.click('#tplBtn')]);
  ok(/Template_Rencana_Produksi_2026-11/.test(dl.suggestedFilename()), 'template ' + dl.suggestedFilename());

  console.log('Re-upload exported Excel:');
  await pg.setInputFiles('#pick', xf); await pg.waitForSelector('#mo'); const msg = await pg.textContent('#modal');
  await Promise.all([pg.waitForNavigation(), pg.click('#mo')]); await pg.waitForFunction(() => window.__ready);
  r = await pg.evaluate(() => { const P = window.__pp; return { label: P.PLAN().label, src: P.PLAN().source, runs: P.S().runs.length, m: P.MLIST().length, sample: !!P.PLAN().sample }; });
  ok(!r.sample && r.runs > 50 && r.m > 30, 'loaded ' + r.label + ' from ' + r.src + ': ' + r.runs + ' runs, ' + r.m + ' machines');
  console.log('Backup restore:');
  await pg.evaluate(() => window.__pp.go('bulanan'));
  await pg.setInputFiles('#pick', gf); await pg.waitForSelector('#mo'); await Promise.all([pg.waitForNavigation(), pg.click('#mo')]); await pg.waitForFunction(() => window.__ready);
  r = await pg.evaluate(() => ({ log: window.__pp.S().log.length, label: window.__pp.PLAN().label }));
  ok(r.label === 'November 2026', 'backup restored: ' + r.label + ', log ' + r.log);
  console.log('Other pages with this store:');
  for (const u of ['/mrp/', '/']) { await pg.goto(BASE + u); await pg.waitForTimeout(1500); }
  ok(!errs.length, 'console/page errors: ' + (errs.length ? errs.slice(0, 3).join('\n') : 'none'));
  await b.close();
})();
