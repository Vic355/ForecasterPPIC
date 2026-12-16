// Stress test for the production plan prototype: random moves per machine category, then invariants.
// node test-moves.js [file]
const { chromium } = require('playwright');
// Serve public/ first: (cd public && python3 -m http.server 8765)
const URL0 = process.argv[2] || 'http://localhost:8765/produksi/?contoh';
(async () => {
  const b = await chromium.launch(); const pg = await b.newPage({ viewport: { width: 1600, height: 1000 } });
  const errs = []; pg.on('pageerror', e => errs.push(e.stack)); pg.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED/.test(m.text())) errs.push(m.text()); });
  await pg.route(/cdnjs|fonts/, r => r.abort());
  await pg.goto(URL0); await pg.waitForFunction(() => window.__ready);
  await pg.waitForTimeout(300);

  // ---- programmatic random edits per category ----
  const res = await pg.evaluate(() => {
    const P = window.__pp, out = [];
    let seed = 42; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647; const pick = a => a[Math.floor(rnd() * a.length)];
    const WD = P.WD(), T = P.T(), MACH = P.MACH(), MLIST = P.MLIST();
    const pastKey = () => { const o = {}; P.S().runs.forEach(r => Object.keys(r.daily).forEach(d => { if (P.WD().indexOf(d) < T) { const k = r.m + '|' + r.mat + '|' + d; o[k] = (o[k] || 0) + r.daily[d]; } })); return o; };
    const PAST0 = pastKey();
    const base = P.snapshot();
    function check(ledger) {
      const S = P.S(), errs = [];
      const tot = {}; (S.pool || []).forEach(p => tot[p.mat] = (tot[p.mat] || 0) + p.qty); S.runs.forEach(r => { tot[r.mat] = (tot[r.mat] || 0) + r.qty; if (!(isFinite(r.s) && isFinite(r.e))) errs.push('NaN pos ' + r.id); if (!(r.qty > 0)) errs.push('qty<=0 ' + r.id); });
      Object.keys(Object.assign({}, ledger, tot)).forEach(m => { if (Math.abs((tot[m] || 0) - (ledger[m] || 0)) > 0.5) errs.push('total ' + m + ' ' + tot[m] + ' vs ' + ledger[m]); });
      MLIST.forEach(m => {
        const q = S.runs.filter(r => r.m === m).sort((a, b) => a.q - b.q);
        q.forEach((r, i) => { if (i && r.s < q[i - 1].e - 1e-6) errs.push('overlap ' + m + ' ' + r.id); if (r.s < r.anchor - 1e-6) errs.push('before anchor ' + r.id); });
        const load = {}; q.forEach(r => { let s = 0; Object.keys(r.daily).forEach(d => { s += r.daily[d]; load[d] = (load[d] || 0) + r.daily[d] / r.rate; }); if (Math.abs(s + r.lost - r.qty) > 0.6) errs.push('daily sum ' + r.id + ' ' + s + '+' + r.lost + ' vs ' + r.qty); });
        Object.keys(load).forEach(d => { if (load[d] > 1 + 1e-6) errs.push('over capacity ' + m + ' ' + d + ' ' + load[d].toFixed(3)); });
      });
      const pk = pastKey(); Object.keys(Object.assign({}, PAST0, pk)).forEach(k => { if (Math.abs((pk[k] || 0) - (PAST0[k] || 0)) > 0.6) errs.push('past changed ' + k + ' ' + (PAST0[k] || 0) + ' -> ' + (pk[k] || 0)); });
      return errs;
    }
    P.JN().forEach(j => {
      P.restore(base);
      const ms = MLIST.filter(m => MACH[m].jenis === j), others = MLIST.filter(m => MACH[m].jenis !== j);
      const ledger = {}; P.S().runs.forEach(r => ledger[r.mat] = (ledger[r.mat] || 0) + r.qty); (P.S().pool || []).forEach(p => ledger[p.mat] = (ledger[p.mat] || 0) + p.qty);
      const stats = { cat: j, machines: ms.length, ops: 0, moves: 0, cross: 0, splits: 0, qty: 0, rush: 0, removes: 0, pool: 0, opt: 0, fails: [], warnMax: 0 };
      for (let i = 0; i < 120; i++) {
        const live = P.S().runs.filter(r => ms.includes(r.m) && r.e > T + 1e-6);
        if (!live.length) break;
        const r = pick(live), op = rnd(); let did = '';
        try {
          if (op < .55) { const m = pick(ms), d = T + Math.floor(rnd() * (WD.length - T)); P.moveRun(r.id, m, d); stats.moves++; did = 'move ' + r.id + '→' + m + '@' + d; }
          else if (op < .63) { const m = pick(others.length ? others : ms), d = T + Math.floor(rnd() * 10); P.moveRun(r.id, m, d); stats.cross++; did = 'cross ' + r.id + '→' + m; }
          else if (op < .75) { const sp = P.splitAt(r, Math.max(T, r.s + (r.e - r.s) * rnd())); P.layout(); stats.splits++; did = 'split ' + r.id + (sp ? '' : ' (no-op)'); }
          else if (op < .85) { const nq = Math.max(1, Math.round(r.qty * (0.5 + rnd()))), old = r.qty; const got = P.setQty(r.id, nq); ledger[r.mat] += got - old; stats.qty++; did = 'qty ' + r.id; }
          else if (op < .95) { const m = pick(ms), mat = pick(Object.keys(P.SKU()).filter(x => P.SKU()[x].jenis === j)), qq = 200 + Math.floor(rnd() * 3000); P.addRun(m, mat, qq, T + Math.floor(rnd() * 8), { split: rnd() < .5, tag: 'oi', oi: 'test' }); ledger[mat] = (ledger[mat] || 0) + qq; stats.rush++; did = 'rush ' + mat + '@' + m; }
          else if (op < .97) { if (r.s >= T - 1e-6) { ledger[r.mat] -= r.qty; P.removeRun(r.id); stats.removes++; did = 'remove ' + r.id; } }
          else if (op < .985) { P.toPool(r.id); const pl = P.S().pool; if (pl.length) { const p = pick(pl); P.placePool(p.id, pick(ms), T + Math.floor(rnd() * 12)); } stats.pool++; did = 'pool ' + r.id; }
          else { P.optimizeSeq(ms); stats.opt++; did = 'optimize'; }
          stats.ops++;
          const e = check(ledger); if (e.length) { stats.fails.push(did + ': ' + e.slice(0, 3).join('; ')); break; }
          P.S().runs.forEach(x => { if (x.e > T) stats.warnMax = Math.max(stats.warnMax, P.runWarnings(x).length); });
        } catch (ex) { stats.fails.push(did + ' threw ' + ex.message); break; }
      }
      // render the schedule with this category to catch DOM errors
      try { P.render(); } catch (ex) { stats.fails.push('render ' + ex.message); }
      stats.runsAfter = P.S().runs.filter(r => ms.includes(r.m)).length;
      stats.over = Math.round(P.S().runs.filter(r => ms.includes(r.m)).reduce((a, r) => a + r.over, 0));
      out.push(stats);
    });
    P.restore(base); P.render();
    return out;
  });
  console.log('Programmatic edits per machine category (120 random ops each):');
  res.forEach(s => console.log(`  ${s.cat.padEnd(24)} mesin ${String(s.machines).padStart(2)} | ops ${s.ops} (pindah ${s.moves}, beda grup ${s.cross}, pisah ${s.splits}, ubah qty ${s.qty}, OI ${s.rush}, hapus ${s.removes}, lewat daftar ${s.pool}, optimasi ${s.opt}) | runs ${s.runsAfter} | ${s.fails.length ? 'GAGAL: ' + s.fails.join(' / ') : 'OK'}`));

  // ---- real mouse drags per category, through the UI ----
  await pg.evaluate(() => window.__pp.go('jadwal')); await pg.waitForTimeout(200);
  const cats = await pg.evaluate(() => window.__pp.JN());
  const dragRes = [];
  for (const j of cats) {
    await pg.evaluate(j => { window.__pp.setFilter([j]); window.__pp.render(); }, j); await pg.waitForTimeout(150);
    let ok = 0, tried = 0, notes = [];
    for (let k = 0; k < 4; k++) {
      const bars = await pg.$$('.seg-b:not(.lock)'); if (!bars.length) break;
      await pg.keyboard.press('Escape'); const bar = bars[(k * 7) % bars.length]; const id = await bar.getAttribute('data-id');
      await bar.evaluate(e => e.scrollIntoView({ block: 'center', inline: 'center' })); await pg.waitForTimeout(50);
      const bb = await bar.boundingBox(); const rows = await pg.$$('.grow'); const tr = rows[(k + 1) % rows.length]; const tb = await tr.boundingBox();
      const before = await pg.evaluate(id => { const r = window.__pp.S().runs.find(x => x.id === id); return { m: r.m, s: r.s, n: window.__pp.S().runs.length }; }, id);
      const tm = await tr.getAttribute('data-m');
      tried++;
      const lw = await pg.$eval('.ghead .lc', e => e.getBoundingClientRect().right); const gr = await pg.$eval('#gwrap', e => e.getBoundingClientRect().right - 14); const vis0 = Math.max(bb.x, lw + 2), vis1 = Math.min(bb.x + bb.width, gr), gx = (vis0 + vis1) / 2; if (vis1 - vis0 < 6) { tried--; continue; }
      const hit = await pg.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return e ? e.className + '|' + (e.dataset.id || '') : 'none'; }, [gx, bb.y + bb.height / 2]);
      if (!/seg-b|^\|$/.test(hit)) notes.push('hit ' + hit + ' for ' + id + ' @' + Math.round(gx) + ',' + Math.round(bb.y) + ' vp');
      await pg.mouse.move(gx, bb.y + bb.height / 2); await pg.mouse.down();
      await pg.mouse.move(gx + 40, tb.y + tb.height / 2, { steps: 6 }); await pg.mouse.move(gx + 30 * (2 + k), tb.y + tb.height / 2, { steps: 6 });
      const tip = await pg.$eval('#dragtip', e => e.hidden ? '' : e.innerText.split('\n')[0]);
      await pg.mouse.up(); await pg.waitForTimeout(150);
      const after = await pg.evaluate(() => { const S = window.__pp.S(); return { last: S.log[S.log.length - 1], n: S.runs.length, sel: document.querySelector('.seg-b.sel') && document.querySelector('.seg-b.sel').dataset.id }; });
      const moved = after.last && /Pindah/.test(after.last.msg) && after.last.msg.includes(tm);
      if (moved) ok++; else notes.push('drag ' + id + ' to ' + tm + ' not applied (' + JSON.stringify(after.last) + ', toast: ' + (await pg.$eval('#toast', e => e.hidden ? '' : e.textContent)) + ')');
      if (!tip) notes.push('no tooltip');
    }
    dragRes.push({ j, tried, ok, notes });
  }
  console.log('Mouse drags per category:');
  dragRes.forEach(d => console.log(`  ${d.j.padEnd(24)} ${d.ok}/${d.tried} applied${d.notes.length ? ' · ' + d.notes.join('; ') : ''}`));

  // ---- drag from the tray onto a machine ----
  await pg.evaluate(() => { const P = window.__pp; P.setFilter([]); P.go('jadwal'); });
  await pg.waitForTimeout(150);
  const chip = await pg.$('.pchip'); let trayOk = 'no tray item';
  if (chip) { const cb = await chip.boundingBox(); const row = await pg.$('.grow[data-m="SRT02"]'); await row.scrollIntoViewIfNeeded(); const rb = await row.boundingBox(); const lw = await pg.$eval('.ghead .lc', e => e.getBoundingClientRect().right);
    await chip.scrollIntoViewIfNeeded(); const cb2 = await chip.boundingBox();
    await pg.mouse.move(cb2.x + 20, cb2.y + 10); await pg.mouse.down(); await pg.mouse.move(cb2.x + 60, cb2.y + 60, { steps: 4 });
    const rb2 = await (await pg.$('.grow[data-m="SRT02"]')).boundingBox(); await pg.mouse.move(lw + 30 * 16, rb2.y + rb2.height / 2, { steps: 8 }); await pg.mouse.up(); await pg.waitForTimeout(150);
    trayOk = await pg.evaluate(() => { const S = window.__pp.S(); const l = S.log[S.log.length - 1]; return (S.pool.length === 0 && l && /Jadwalkan/.test(l.msg)) ? 'OK (' + l.msg + ')' : 'GAGAL ' + JSON.stringify(l) + ' pool ' + S.pool.length; });
  }
  console.log('Drag from Belum dijadwalkan tray: ' + trayOk);

  // ---- optimizer preview: cancel restores, apply keeps totals ----
  const opt = await pg.evaluate(() => { const P = window.__pp; const before = P.snapshot(); P.previewDo('test', () => P.optimizeSeq(P.MLIST())); const pv = P.PREV(); if (!pv) return 'no change proposed'; const sum = pv.summary.join('; '); P.previewCancel(); const same = P.snapshot() === before; P.previewDo('test', () => P.optimizeSeq(P.MLIST())); P.previewApply(); const tot = {}; P.S().runs.forEach(r => tot[r.mat] = (tot[r.mat] || 0) + r.qty); const b = JSON.parse(before); const tb = {}; b.runs.forEach(r => tb[r.mat] = (tb[r.mat] || 0) + r.qty); const ok = Object.keys(tb).every(k => Math.abs(tb[k] - (tot[k] || 0)) < .5); return (same ? 'batal OK' : 'batal GAGAL') + ', terapkan ' + (ok ? 'OK' : 'GAGAL total') + ' · ' + sum; });
  console.log('Optimasi urutan: ' + opt);

  // ---- undo everything returns to the monthly plan ----
  const undoOk = await pg.evaluate(() => { const P = window.__pp; let n = 0; while (P.UNDO().length && n < 500) { P.undo(); n++; } const S = P.S(); const B = P.BASE(); const t = {}; S.runs.forEach(r => t[r.m + '|' + r.mat] = (t[r.m + '|' + r.mat] || 0) + r.qty); const u = {}; B.forEach(r => u[r.m + '|' + r.mat] = (u[r.m + '|' + r.mat] || 0) + r.qty); (S.pool || []).forEach(p => t[p.m0 + '|' + p.mat] = (t[p.m0 + '|' + p.mat] || 0) + p.qty); window.__pp.BASEPOOL().forEach(p => u[p.m0 + '|' + p.mat] = (u[p.m0 + '|' + p.mat] || 0) + p.qty); return Object.keys(u).every(k => Math.abs(u[k] - (t[k] || 0)) < .5) && Object.keys(t).every(k => u[k] != null) && S.runs.length === B.length; });
  console.log('Undo all back to monthly plan: ' + (undoOk ? 'OK' : 'GAGAL'));

  // ---- rush orders: apply best option of each sample order ----
  const rush = await pg.evaluate(() => { const P = window.__pp; return P.ORDERS().map(o => { const opts = P.rushOptions(o); if (!opts.length) return o.mat + ' tanpa opsi'; P.applyOption(o, opts[0]); return o.mat + ' → ' + opts[0].m + ' (' + opts[0].label + ', penalti ' + opts[0].pen + ', ' + opts.length + ' opsi)'; }); });
  console.log('Rush orders applied:'); rush.forEach(x => console.log('  ' + x));

  // ---- every view renders ----
  for (const v of ['jadwal', 'order', 'aktual', 'monitor', 'riwayat', 'oee', 'bulanan', 'spek', 'aturan']) { await pg.evaluate(v => window.__pp.go(v), v); await pg.waitForTimeout(60); }
  console.log('Console/page errors: ' + (errs.length ? errs.join('\n') : 'none'));
  await b.close();
  process.exit(res.some(s => s.fails.length) || !undoOk || errs.length ? 1 : 0);
})();
