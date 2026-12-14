# Tests

`m9_parity.mjs` checks that the browser version of the forecaster (feature code in `public/model/m9.js` plus the ONNX
models run by onnxruntime-web) gives the same numbers as the Python pipeline (`forecaster-ml/v3/forecaster_v3.py`).

1. Run the Python reference on the same data (project files: baseline workbook and closings). It writes one row per
   Serang SKU with every model input and M9, and a `series.json` with each SKU's monthly inputs.
2. `node test/m9_parity.mjs series.json ref_2026-11.csv 2026-11`

Result on the Nov 2026 Serang rows (161 SKUs): all 43 inputs equal to 1e-4, M9 total 1,069,643 ctn both ways, largest
gap per SKU under 0.01 ctn. The same for Oct 2026 (158 SKUs, 1,105,834 ctn).
