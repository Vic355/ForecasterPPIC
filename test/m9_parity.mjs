// Parity check: the browser feature code + onnxruntime-web against the Python pipeline (forecaster_v3.py).
// node test/m9_parity.mjs <series.json> <ref_YYYY-MM.csv> <YYYY-MM>
// series.json and ref_*.csv come from the Python reference run (see test/README.md).
import fs from 'fs'; import path from 'path'; import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const here = path.dirname(new URL(import.meta.url).pathname), pub = path.join(here, '..', 'public');
const ort = require(path.join(pub, 'vendor', 'ort', 'ort.wasm.min.js'));
ort.env.wasm.numThreads = 1; ort.env.wasm.wasmPaths = path.join(pub, 'vendor', 'ort') + '/';
const M9 = require(path.join(pub, 'model', 'm9.js'));
const [seriesF, refF, target] = process.argv.slice(2);
const P = JSON.parse(fs.readFileSync(path.join(pub, 'model', 'pipeline.json')));
const sess = {};
for (const n of P.lgb_inputs.file_models.concat(P.sk_inputs.file_models)) sess[n] = await ort.InferenceSession.create(fs.readFileSync(path.join(pub, 'model', n + '.onnx')));
M9.useLoaded(P, sess);
const ser = JSON.parse(fs.readFileSync(seriesF));
// panel = every month before the target, as the app sees it at plan time; the target month only brings HQ ORIG
const skus = Object.values(ser).map(s => ({ ...s, months: Object.fromEntries(Object.entries(s.months).filter(([m]) => m < target)) }));
const orig = Object.fromEntries(Object.values(ser).map(s => [s.sku, s.months[target] ? s.months[target].f_orig : 0]));
const rows = await M9.predict(ort, { skus }, target, orig);
const lines = fs.readFileSync(refF, 'utf8').trim().split('\n'), hdr = lines[0].split(',');
const ref = lines.slice(1).map(l => { const v = l.split(','); return Object.fromEntries(hdr.map((h, i) => [h, h === 'sku' ? v[i] : (v[i] === '' ? NaN : +v[i])])); });
const by = Object.fromEntries(rows.map(r => [r.sku, r]));
const X = M9.matrices(P, rows.filter(r => ref.some(q => q.sku === r.sku)));
let worst = {}, gap = 0, totJ = 0, totP = 0, n = 0;
for (const q of ref) {
  const r = by[q.sku]; if (!r) { console.log('missing', q.sku); continue; }
  n++; totJ += r.M9; totP += q.M9; gap = Math.max(gap, Math.abs(r.M9 - q.M9));
}
// per-feature gap on the LightGBM inputs
const sub = rows.filter(r => ref.some(q => q.sku === r.sku)), Xm = M9.matrices(P, sub);
sub.forEach((r, i) => { const q = ref.find(x => x.sku === r.sku); P.lgb_inputs.columns.forEach((c, j) => { const a = Xm.Xl[i * Xm.nl + j], b = q['L_' + c]; const d = (isNaN(a) && isNaN(b)) ? 0 : Math.abs(a - b); if (!(d <= (worst[c] || 0))) worst[c] = isNaN(d) ? Infinity : d; }); });
const bad = Object.entries(worst).filter(([, d]) => d > 1e-4);
console.log(`${target}: ${n} SKUs, M9 total JS ${totJ.toFixed(0)} vs Python ${totP.toFixed(0)}, largest SKU gap ${gap.toFixed(3)} ctn`);
console.log(bad.length ? 'feature gaps: ' + JSON.stringify(bad) : 'all 43 inputs match (gap <= 1e-4)');
process.exit(bad.length || gap > 0.5 ? 1 : 0);
