# Saran Buffer v3.1 (standalone)

This branch is a stripped-down site with one job: **suggest the buffer per SKU for next month and say which SKUs
need a change**, using forecaster v3.1 (model M9). It replaces nothing on the full Forecast Desk, which stays on
`main` / PR 30 for its own UAT.

## What it does

1. Drop the files on the page: closing reports (Daily Report Prod & Sales, several months at once; at least 4, ideally
   6 or more), the Forecast HQ file for the plan month (Summary Forecast, ORIG), and optionally a Material → Mesin list.
2. The model runs in the browser (onnxruntime-web, WebAssembly, CPU only, about 0.3 s for 700 SKUs):
   M9 forecast and P95 per article code, split back per Nomat by the last 3 months of order in.
3. **Total buffer per kategori mesin.** The default total is the advised one (mill rule: ≤ 700 cartons = ORIG, above
   that 40%), and 90% to 60% shrink it (never below the P95 safety floor). Type a *Total manual* to use your own
   number; the allocator shares it out per SKU by the model's signal (the same λ search as PR 30). Clear it to go back.
   Groups are the machine from the Material → Mesin file when loaded, otherwise the closing's category.
4. **Saran per SKU**, sorted by impact: raise, lower, add or remove the buffer (against the buffer column of the latest
   closing), Forecast HQ more than 20% and 500 cartons away from the model, no Forecast HQ where the model expects
   demand, and SKUs with no order in for 3 closings (likely a Nomat change, so the model number is weak).
   PP saran = Forecast HQ + buffer saran − free stock.
5. *Unduh Excel* exports both tables. Manual totals and the 90–60% choice are kept in this browser (localStorage).

Nothing is sent to a server.

## Files

```
public/
├── index.html      the page (layout + CSS)
├── js/app.js       loading, model run, buffer allocation, advice, export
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
