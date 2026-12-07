# Forecaster backtest (Serang, SRG CT)

**v2 (current): `Serang_forecaster_v2.ipynb` + `forecaster.py`.** Follows the 17-point spec: M0 with a shrunk
OI/F_orig ratio (clip 0.3-3), M1 = one pooled LightGBM, fit checks, model choice with category fallback,
safety margin S per SKU, suggested buffer, Add / Lower / Keep signal vs the Saran buffer, keep my total per
machine group, guardrails, correlation test and scorecards per month and category. Inputs: the baseline workbook
(required), the 16 closing .xls files, Target Produksi .xlsx (machine groups) and `data/sku_class_hq.csv`.
The notebook in the repo is saved with its outputs; `results/v2/forecaster_scorecard.xlsx` is the same run.

The v1 files below (`backtest.py`, `Serang_forecaster_backtest.ipynb`) are kept for reference.

Walk-forward test of the Demand Estimate (P) against the HQ forecast, Nov '25 to Nov '26.

## Run

**Easiest:** open `Serang_forecaster_backtest.ipynb` in Google Colab or VS Code and run all cells. It asks for the
baseline workbook (and optionally the closing .xls files) and saves `results/forecaster_backtest.xlsx`.

From the command line:

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r ml/requirements.txt
python ml/backtest.py --baseline "Baseline HQ Serang Aug25-Nov26.xlsx" \
    --classes data/sku_class_hq.csv --out ml/results
# optional extra inputs from the raw closings (INQ.Ord, SC Block, Waiting Prod., stock):
python ml/extract_closings.py closings/*.xls --out closings_extra.csv   # then add --extra closings_extra.csv
```

`extract_closings.py` takes the closing month from the report's date cell, which is often the next month.
The notebook instead matches each file to the baseline month by OI per NOMAT.
Weekly OI (W1-W5) is not used: W1-W5 Total equals Order In on only 25% of SKU rows, and Feb '26 repeats Jan '26.

Input is the cleaned panel in sheet `SKU-month detail` of the baseline workbook (one row per SKU per month,
NOMATs merged by Article Code, OI joined to the row carrying its forecast, non-tissue dropped).
Only rows with status `used` are scored, the same rows as the HQ baseline.

## Method

- One row per SKU per month, target = Order In. Inputs: OI lags 1/2/3/6, 3- and 6-month averages,
  HQ forecast for the month, HQ's recent OI/F ratio (clipped 0.5 to 1.5), trend, volatility,
  month of year, category, HQ class.
- Walk-forward: to predict month M, train only on months before M.
- Two regimes: `strict_orig` uses HQ ORIG for the target month (known before the month starts);
  `rev_known` assumes HQ REV is known when the buffer is set.
- Models: M0 simple estimate (average of 3-month OI average and HQ x OI/F ratio), learned non-negative
  weights on those building blocks (NNLS), pooled ridge, pooled LightGBM (L1 loss on OI/scale, weighted
  by scale, i.e. it optimises sum |P - OI|), LightGBM correction on M0, and a blend.
- Buffer = max(0, P(1+S) - F), F = HQ REV (fixed). S is raised until volume coverage equals the mill
  tier rule's coverage, so buffer sizes are compared at the same service level.

## Metrics (in `results/metrics_*.csv`)

accuracy = 1 - sum|P - OI| / sum OI · bias = sum P / sum OI - 1 ·
direction = share of SKU-months with sign(P - OI last month) = sign(OI - OI last month) ·
add_precision = of SKUs where P > F, share where OI > F (`_10pct`: P > 1.1 F) ·
buf_* = buffer per month, coverage, buffer used % and plan accuracy at equal volume coverage.

## v3 (`forecaster_v3.py`, `Serang_forecaster_v3.ipynb`)

Three models, all walk-forward, buffer built on **HQ ORIG** (REV is issued at month end, after the buffer is set):

1. **Order forecast M3**: learned non-negative weights (NNLS) on 3-month average, HQ ORIG x ratio, last month's OI and
   HQ ORIG, plus a small LightGBM correction on top. Trained on all mills (mill is an input), scored on Serang only.
2. **Classifier**: probability that Order In beats HQ ORIG; cut-off is the lowest one with >= 60% precision on the tuning months.
3. **Buffer size estimator**: LightGBM quantile models (P50 to P95) of Order In. Lean buffer B = max(0, Q95 - ORIG),
   min 100, cap 50% of ORIG, 0 for phase-out; intermittent / tiny SKUs keep the mill rule. "Keep my total" uses the v2
   S rule with one extra margin per machine group (it beat the quantile walk on the tuning months).

Also in v3: automated data check, auto-link of discontinued SKU -> new version (strong links feed the new SKU's
history, weak ones are listed for review), Indonesian holiday calendar (libur nasional + cuti bersama, Lebaran and
pre-Lebaran flags), fixed-rule segmentation (ABC volume, CV, zero months) tested against one model.
All choices are made on Nov 2025 - Aug 2026; Sep - Nov 2026 is the untouched holdout.
Order-forecast models compared walk-forward (all trained on all mills, scored on Serang): M0 simple formula, M1 LightGBM,
M2 learned weights, M3 M2 + LightGBM, and hybrids with a simple formula as the base plus an ML correction:
M4 ridge, M5 random forest, M6 extra trees, M7 nearest neighbours, M8 small neural net, M9 stacked blend
(weights that minimise absolute error, learned on earlier months only). The model with the best tuning accuracy is used.
Target 3a is restated: keep my total must beat the simple estimate's cut on ORIG (-27%), stretch -35%.
Results: `results/v3/forecaster_v3_scorecard.xlsx`.

### v3.1 changes
- **Trading-style inputs** (built from closed months only): fast and slow EMA of past Order In (alpha 0.5 / 0.2) and
  MACD = fast - slow; relative strength = SKU's share of its category last month vs its 6-month average share; category
  momentum = category's 3-month average over its 6-month average. All five go into every ML model; the fast EMA is
  one more candidate in the learned weights (M2). Mean reversion and past HQ REV were tested and left out.
- **Smaller buffer total per machine group** (`lean_total_buffers`, `guardrail_steps`, `lean_table`): lean total
  L = sum of max(0, P95 - ORIG) per group (min 100, cap 50% ORIG, 0 phase-out); total used T = max(L, (1 - 0.1k) x mill
  total) at phase-in step k; inside T the buffer is the safety margin S plus one extra margin per group on M9's forecast.
  Guardrail: one step a month, back one step if the group's 3-month SKU coverage falls below the mill rule's.
- Fix: `keep_total_margin_by_prob` now sets P to the forecast it is given (M9) before computing S.
Results: `results/v3/forecaster_v3.1_scorecard.xlsx` (v3.0 results kept in `forecaster_v3_scorecard.xlsx`).

### For reviewers: run, code map, checks
- **Run**: `Serang_forecaster_v3.ipynb` (Colab: Run all and upload; or Jupyter with the files next to it). Inputs: baseline
  workbook, `closings/` (16 monthly .xls, all mills), `target_pp/` (Target Produksi, Gol Mesin), optional `sku_class_hq.csv`.
  About 5 minutes on 2-4 cores, no GPU. Output: `results/forecaster_v3_scorecard.xlsx`.
- **Code map**: loading `read_detail`, `load_closings`, `load_machine_groups`, `load_other_mills`; checks `data_check`,
  `successor_links`; inputs `add_features3`, `add_trading_features`; models `walk_forward3` (M0-M3, classifier, quantiles),
  `walk_forward_extra` (M4-M9); decisions `finalize` (tuning months only); buffer `buffers`, `keep_total_by_margin`,
  `lean_total_buffers`, `guardrail_steps`; scoring `scorecard3`, `model_table`. Settings: `CFG`, `CFG3`, `LEAN_STEPS`.
- **Accuracy** = 1 - sum|forecast - OI| / sum OI (volume weighted).
- **Reproducibility**: LightGBM seeds 0-2, scikit-learn `random_state=0`. Expected over 13 months: HQ ORIG 62.6%, M0 72.1%,
  M3 73.8%, M9 74.0%; mill-rule short 71.9k ctn/mo, keep my total (M3) 46.9k.
- **Adding a model**: add a walk-forward column (trained on earlier months only) to the rows, register it in `ALL_MODELS`
  and in `finalize`'s names (and in the M9 blend in `walk_forward_extra` if it should join the blend).
