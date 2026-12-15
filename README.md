# Saran Buffer v3.1 (standalone)

This branch is a stripped-down site with one job: **suggest the buffer per SKU for next month and say which SKUs
need a change**, using forecaster v3.1 (model M9). It replaces nothing on the full Forecast Desk, which stays on
`main` / PR 30 for its own UAT.

## What it does

1. **Login (demo).** A static page cannot check passwords, so any account is accepted. On the intranet, restrict access in
   IIS with Windows Authentication ([docs/deploy-iis.md](docs/deploy-iis.md)).
2. **Load the files by hand**, in three steps: closing reports (Daily Report Prod & Sales, at least 4 months, ideally 6+),
   the Forecast HQ file for the plan month (Summary Forecast, ORIG), and optionally a Material → Mesin list. Then
   *Buat rencana buffer*. Nothing loads automatically and nothing is sent to a server.
3. The model runs in the browser (onnxruntime-web, WebAssembly, CPU only, about 0.3 s for 700 SKUs): demand estimate (M9)
   and P95 per article code, split back per Nomat by the last 3 months of order in.
4. **Three plans**, switchable in one click:
   - *Plan Minimum*: the smallest total the holdout test supported (P95 gap over Forecast HQ per SKU, min 100, max 50% of HQ),
     shared out by the model.
   - *Plan Standard*: every SKU gets buffer up to the P95 high-demand scenario (not tested as a total).
   - *Plan Custom*: starts from the Excel formula (≤ 700 cartons = HQ ORIG, above that 40%) or from another plan. Type a
     total per machine category or a number per SKU, and lock what is final. Editing on Minimum or Standard turns into
     Custom starting from that plan.
5. **Kisaran Buffer Sugesti** per SKU and per category: low = demand estimate − Forecast HQ, high = P95 − Forecast HQ
   (both ORIG, minimum 0). Every plan warns below the low and above the high.
6. **Summary cards** (all clickable): total Forecast HQ, total buffer, **total PP** (Forecast HQ + buffer − free stock, per
   SKU, min 0), **HQ vs OI performance** (accuracy of Forecast HQ per closing month = 1 − Σ|OI − HQ| ÷ Σ OI), and the SKUs
   below / above the Kisaran. Clicking an SKU opens its OI history against Forecast HQ and its weekly W1–W5 pattern.
7. **Simpan plan (Excel)** writes an ordinary .xlsx: *Ringkasan* (total Forecast HQ, buffer, stock, PP, plan comparison,
   per category), *Per_SKU* (all SKUs) and *Parameter* (plan, typed totals, locks). *Unduh PDF* prints the summary.

## Files

```
public/
├── index.html      the page (layout + CSS)
├── js/app.js       login, loading, model run, plans, Kisaran, locks, Excel export
├── js/parse.js     closing / Forecast HQ readers, copied unchanged from the PR 30 site
├── model/          m9.js, 7 ONNX models, pipeline.json (forecaster v3.1)
├── vendor/         SheetJS, onnxruntime-web, fonts (no CDN)
└── web.config      IIS: MIME types for .onnx / .wasm / .mjs
test/m9_parity.mjs  M9 in JS vs Python (node test/m9_parity.mjs)
```

## Run it

Static files only. It must be served over http (browsers block the model files from `file://`):

- On a PC: `cd public` then `python -m http.server 8080`, open http://localhost:8080/
- On IIS: point a site or application at `public\` (see [docs/deploy-iis.md](docs/deploy-iis.md)).

## Differences from the PR 30 Saran Buffer

- No status rules (diskontinu / diganti) and no "Histori dari Nomat" links: every SKU in the closings is used, phase-out
  comes from the closing's KETERANGAN column or a missing ORIG. Groups therefore hold a few more SKUs, so totals can
  be higher than in PR 30 (the Facial Softpack advised total is the same: 256,928 on the Aug 25 to Oct 26 closings).
- No M+2 / M+3, production plan, MRP or chat.
