# Deploy on Windows IIS (company intranet)

**Verdict: yes, IIS can run it.** The Forecast Desk, Perencanaan Produksi, MRP and Riwayat pages are static files: HTML,
JavaScript, JSON, fonts, the forecast models (`.onnx`) and the WebAssembly runtime that runs them (`.wasm`). Everything
runs in the planner's browser. IIS only has to serve files from the `public/` folder. No ASP.NET, Node.js, Python or
database is needed on the server, and nothing is loaded from the internet.

Two optional extras only exist on the Cloudflare version, because they live in the Cloudflare Worker (`src/index.js`):

| Feature | On IIS | What the app does without it |
| --- | --- | --- |
| Asisten free-form answers (`/api/ask`, Workers AI) | not available | Asisten answers from its built-in rules. The page shows no error. |
| Server copy of the machine master (`/api/mesin`, Workers KV) | not available | The machine master stays in the browser and in the history file, as it does on Cloudflare without KV. |

Everything else, including the forecast model, is the same on IIS and on Cloudflare.

## What the server needs

- Windows Server with IIS 8.5 or newer (IIS 10 recommended), role service **Static Content**. Nothing else.
- About 20 MB of disk for `public/`.
- Planners use a current Edge or Chrome (any version from the last few years). The model runs with WebAssembly; Internet
  Explorer cannot run it.

## Steps

1. Copy the whole `public/` folder to the server, for example `C:\inetpub\ppic\` (keep its subfolders: `model\`,
   `vendor\`, `js\`). `public\web.config` comes with it.
2. In IIS Manager, either add a **Website** whose physical path is that folder (e.g. `http://172.16.XX.XX:8080/`), or
   add an **Application** under the default site (e.g. `http://172.16.XX.XX/ppic/`). Both work: the app uses relative
   paths.
3. Open the address in Edge or Chrome. Load closings as usual. On **Forecast**, the card **Model v3.1 (M9)** should say
   how many SKUs it forecast. If it says *Gagal*, see *Checks* below.

`web.config` sets what IIS does not do by itself:

- MIME types for `.onnx`, `.wasm`, `.mjs`, `.json`, `.woff2` and `.woff`. Without them IIS answers **404** for these files
  even though they exist, and the model cannot load. Each type is removed first and then added, so the file also works on
  servers where IT has already registered some of them (a duplicate entry would make IIS answer 500).
- `index.html` as the default page, directory browsing off, `X-Content-Type-Options: nosniff`.
- No caching of `index.html` and `model/`, so a new model or page version reaches planners on their next visit.

If the server administrator has locked the `staticContent` section, IIS shows *"This configuration section cannot be used
at this path"*. Then ask IT to add the same MIME types at server level (IIS Manager, server node, **MIME Types**) and
delete the `<staticContent>` blocks from `web.config`.

## Checks

Open these in the browser on a planner's PC. Each should download or show the file, not a 404 page:

- `…/model/pipeline.json`
- `…/model/m3_correction_seed0.onnx`
- `…/vendor/ort/ort-wasm-simd-threaded.wasm`
- `…/vendor/ort/ort-wasm-simd-threaded.mjs`

If one gives 404, the MIME type for that extension is missing. If the `.wasm` file loads but the model card stays on
*Memuat*, press F12 and look at the Console for the message.

Optional, for speed: the `.wasm` file is 15 MB. It is cached by the browser after the first visit. IT can also turn on
**Static Content Compression** for `application/wasm` at server level, which makes it about 4 MB on the wire.

## Updating the model after each closing

The model in `public/model/` was trained on every closed month up to Nov 2026 (it forecasts Dec 2026 and keeps working
for later months). To retrain after a new closing:

1. On a PC with Python, run `forecaster-ml/v3/onnx/scripts/export_pipeline.py` (project files), which writes 7 `.onnx`
   files and `pipeline.json`.
2. Replace the files in `public/model/` on the server with the new ones. Nothing else changes.

The safety margin S per SKU is in `pipeline.json`, so it is refreshed by the same export.

## Offline

Nothing is loaded from the internet: SheetJS (`vendor/xlsx.full.min.js`), onnxruntime-web (`vendor/ort/`) and the fonts
(`vendor/fonts/`) are served from the site itself. The intranet can be fully cut off from the internet.

## Login

The page has a login screen, but a static site cannot verify a password: it accepts any account and only shows the user
name in the header and in the saved Excel file. Real access control belongs in IIS. In the site's *Authentication*
settings disable Anonymous Authentication and enable **Windows Authentication**, so only domain users reach the page.
Add an *Authorization* rule to limit it to the PPIC group.
