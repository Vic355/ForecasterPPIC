Third-party files served from this site, so the app needs no internet (intranet / IIS):

- `xlsx.full.min.js`: SheetJS Community Edition 0.18.5, Apache License 2.0 (`LICENSE-xlsx.txt`).
- `ort/`: onnxruntime-web 1.31.1 (WebAssembly build: `ort.wasm.min.js`, `ort-wasm-simd-threaded.mjs/.wasm`),
  MIT License, Copyright (c) Microsoft Corporation. https://github.com/microsoft/onnxruntime
- `fonts/`: Literata, Source Sans 3, Source Code Pro (latin + latin-ext) from @fontsource, SIL Open Font License 1.1.

To update: `npm i onnxruntime-web@<version>` and copy the three files from `node_modules/onnxruntime-web/dist/`.
