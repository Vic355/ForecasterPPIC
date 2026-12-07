"""Serang forecaster: Demand Estimate (M0 / M1), safety margin, suggested buffer, signal and scorecards.

Rules follow the 17-point spec (Dec 2026). Everything is walk-forward: to score month m, models, ratios and
safety margins only use months before m. HQ REV is never a model input; it is only the fixed F in the buffer
formula and the HQ baseline.
"""
import glob, os, re, warnings
import numpy as np, pandas as pd
warnings.filterwarnings('ignore')

CFG = dict(
    test_start='2025-11', test_end='2026-11',
    ratio_window=3, ratio_shrink_k=2.0, ratio_clip=(0.3, 3.0),     # rule 3
    s_window=6, s_rank=2, s_cat_quantile=0.75,                     # rule 9
    b_min=100.0, b_cap_share=0.5,                                  # rule 10
    signal_band=0.10, signal_min_ctn=100.0,                        # rule 12: |Δ| below max(10% of Saran, 100 ctn) = Keep
    fallback_months=3,                                             # rule 6
    lgb_seeds=3,
    ramadan_months=['2025-03', '2026-02', '2026-03'],              # Ramadan / Lebaran 2025 and 2026 (Lebaran 31 Mar 25, 20 Mar 26)
    targets=dict(acc_bar=0.747, hq_orig=0.625, hq_rev=0.679, dir_hq=0.637, dir_target=0.687,
                 short_base=19.2e3, excess_base=473e3, short_cut=0.40, vol_cov=0.98, sku_cov=0.88, bias=0.05),
)
DETAIL_COLS = ['month', 'sku', 'nomats', 'desc', 'brand', 'cat', 'cls', 'fsrc', 'status', 'OI', 'F', 'F_orig', 'B_hq',
               'Bstar', 'absB', 'covered', 'free', 'soh', 'gi', 'outs']
PROMO_RX = r'bogof|b1g1|buy\s*\d|get\s*\d|b\dg\d|bonus|free\b|gratis'
PHASEOUT_RX = r'discontinu|discontued|deleted|idle|phase|habis'

# =========================================================== 1. data
def read_detail(xlsx):
    d = pd.read_excel(xlsx, sheet_name='SKU-month detail', header=2)
    d.columns = DETAIL_COLS
    d['month'] = pd.PeriodIndex(d['month'].astype(str), freq='M')
    for c in ['OI', 'F', 'F_orig', 'B_hq', 'free', 'soh']:
        d[c] = pd.to_numeric(d[c], errors='coerce').fillna(0)
    return d

def sku_nomat_map(detail):
    m = detail[['sku', 'nomats']].astype(str).drop_duplicates()
    m = m.assign(nomat=m.nomats.str.split(',')).explode('nomat')
    m['nomat'] = m.nomat.str.strip()
    return m[['sku', 'nomat']].drop_duplicates()

def _norm(v): return re.sub(r'\s+', ' ', str(v)).strip().lower()

def read_closing(path):
    """SRG (CT) sheet of one closing -> one row per NOMAT: OI, weekly OI, status (KETERANGAN)."""
    if open(path, 'rb').read(4) == b'\xd0\xcf\x11\xe0':
        import xlrd
        wb = xlrd.open_workbook(path, on_demand=True)
        sh = wb.sheet_by_name(next(s for s in wb.sheet_names() if s.replace(' ', '').upper() == 'SRG(CT)'))
        rows = [sh.row_values(r) for r in range(sh.nrows)]
    else:
        import openpyxl
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        rows = [list(r) for r in wb[next(s for s in wb.sheetnames if s.replace(' ', '').upper() == 'SRG(CT)')].iter_rows(values_only=True)]
    h = next(i for i, r in enumerate(rows[:20]) if any(_norm(v) == 'order in' for v in r))
    hdr = [_norm(v) for v in rows[h]]
    find = lambda rx: next(j for j, t in enumerate(hdr) if re.search(rx, t))
    c_nomat, c_oi, c_ket = find(r'^nomat'), find(r'^order in$'), find(r'^keterangan')
    w1 = next(j for j, t in enumerate(hdr) if t.startswith('w1'))
    out = []
    for r in rows[h + 1:]:
        try: nm = str(int(float(r[c_nomat])))
        except (TypeError, ValueError, IndexError): continue
        if not nm.startswith('69'): continue
        num = lambda j: float(r[j]) if j < len(r) and isinstance(r[j], (int, float)) else 0.0
        out.append(dict(nomat=nm, oi=num(c_oi), status_txt=str(r[c_ket]).strip() if c_ket < len(r) else '',
                        **{f'w{i+1}': num(w1 + i) for i in range(5)}, wtotal=num(w1 + 5)))
    return pd.DataFrame(out)

def load_closings(paths, detail):
    """Read every closing and give it the baseline month whose OI per NOMAT it matches best."""
    ref = {m: g.groupby('nomats').OI.sum() for m, g in detail.groupby(detail.month.astype(str))}
    frames, log = [], []
    for f in paths:
        try:
            e = read_closing(f)
        except Exception as ex:
            log.append((os.path.basename(f), 'skipped: ' + type(ex).__name__)); continue
        o = e.groupby('nomat').oi.sum()
        m = max(ref, key=lambda k: sum(1 for n, v in ref[k].items() if str(n) in o.index and v > 0 and abs(o[str(n)] - v) < 1))
        e['month'] = pd.Period(m, 'M'); frames.append(e); log.append((os.path.basename(f), m))
    if not frames:
        return None, log
    x = pd.concat(frames).drop_duplicates(['month', 'nomat'], keep='last').merge(sku_nomat_map(detail), on='nomat')
    agg = x.groupby(['sku', 'month']).agg(w1=('w1', 'sum'), w2=('w2', 'sum'), w3=('w3', 'sum'), w4=('w4', 'sum'),
                                          w5=('w5', 'sum'), wtotal=('wtotal', 'sum'), oi_cl=('oi', 'sum'),
                                          status_txt=('status_txt', lambda s: ' | '.join(sorted(set(s))))).reset_index()
    return agg, log

def load_machine_groups(target_pp_paths, detail):
    """'Gol Mesin' sheet of Target Produksi: NOMAT -> machine group. Returns sku -> group."""
    import openpyxl
    rows = []
    for f in target_pp_paths:
        try:
            wb = openpyxl.load_workbook(f, read_only=True, data_only=True)
            if 'Gol Mesin' not in wb.sheetnames: continue
            for r in wb['Gol Mesin'].iter_rows(min_row=2, values_only=True):
                if r and r[0] and r[1]:
                    rows.append((str(r[0]).split('.')[0].strip(), str(r[1]).strip().upper()))
        except Exception:
            continue
    if not rows:
        return None
    g = pd.DataFrame(rows, columns=['nomat', 'machine']).drop_duplicates('nomat', keep='last')
    g = g.merge(sku_nomat_map(detail), on='nomat')
    return g.groupby('sku').machine.agg(lambda s: s.mode().iloc[0])

def build_table(detail, closings=None, machines=None, classes_csv=None):
    """Rule 1: one row per SKU-month (used SKUs x all months), with every training column."""
    u = detail[detail.status == 'used']
    months = pd.period_range(u.month.min(), u.month.max(), freq='M')
    grid = pd.MultiIndex.from_product([u.sku.unique(), months], names=['sku', 'month'])
    t = u.set_index(['sku', 'month'])[['OI', 'F', 'F_orig', 'free', 'soh']].reindex(grid)
    t['present'] = t.OI.notna()
    t = t.fillna(0).reset_index()
    meta = u.groupby('sku')[['cat', 'brand', 'desc']].first()
    meta['brand'] = meta.brand.astype(str).str.upper().str.strip()
    t = t.join(meta, on='sku')
    t['cat'] = t.cat.fillna('Other')
    t['brand'] = t.brand.fillna('NA')
    t['hq_class'], t['doi_target'] = 'NA', np.nan
    if classes_csv and os.path.exists(classes_csv):
        c = pd.read_csv(classes_csv, dtype=str)
        t['hq_class'] = t.sku.map(dict(zip('A' + c.article_code, c.hq_class))).fillna('NA')
        t['doi_target'] = pd.to_numeric(t.sku.map(dict(zip('A' + c.article_code, c.doi_target_days))), errors='coerce')
    t['machine'] = t.sku.map(machines) if machines is not None else np.nan
    t['machine'] = t.machine.fillna('CAT: ' + t.cat)                     # no machine master -> category
    if closings is not None:
        t = t.merge(closings, on=['sku', 'month'], how='left')
    for c in ['w1', 'w2', 'w3', 'w4', 'w5', 'wtotal', 'oi_cl']:
        if c not in t: t[c] = np.nan
    if 'status_txt' not in t: t['status_txt'] = ''
    t['status_txt'] = t.status_txt.fillna('')
    t['promo'] = t.desc.str.contains(PROMO_RX, case=False, na=False).astype(int)
    t['ramadan'] = t.month.astype(str).isin(CFG['ramadan_months']).astype(int)
    return t.sort_values(['sku', 'month']).reset_index(drop=True)

# =========================================================== 2. features (known before month m)
NUM_FEATS = ['oi_l1', 'oi_l2', 'oi_l3', 'ma3', 'oi_l6', 'F_orig', 'p0', 'ratio', 'trend', 'vol3',
             'w_late_l1', 'w_first_l1', 'free_l1', 'soh_l1', 'cover_l1', 'doi_target', 'n_hist', 'promo', 'ramadan',
             'moy', 'status_out', 'status_new', 'has_orig']
REL_FEATS = ['oi_l1', 'oi_l2', 'oi_l3', 'ma3', 'oi_l6', 'F_orig', 'p0', 'trend', 'vol3', 'free_l1', 'soh_l1']
CAT_FEATS = ['cat', 'brand', 'hq_class']

def add_features(t):
    t = t.copy()
    g = t.groupby('sku')
    for k in (1, 2, 3, 6):
        t[f'oi_l{k}'] = g.OI.shift(k)
    L = t[['oi_l1', 'oi_l2', 'oi_l3']].fillna(0)
    t['ma3'] = L.mean(axis=1)
    t['trend'] = t.oi_l1.fillna(0) - t.oi_l3.fillna(0)
    t['vol3'] = L.std(axis=1)
    t['n_hist'] = g.present.cumsum() - t.present.astype(int)
    # rule 3: own OI/F_orig ratio over the last 3 months, shrunk toward the overall ratio, clipped 0.3-3
    w = CFG['ratio_window']
    oi_w = sum(g.OI.shift(k).fillna(0) for k in range(1, w + 1))
    fo_w = sum(g.F_orig.shift(k).fillna(0) for k in range(1, w + 1))
    n_w = sum((g.F_orig.shift(k).fillna(0) > 0).astype(int) for k in range(1, w + 1))
    t['_oi_w'], t['_fo_w'] = oi_w, fo_w
    tot = t.groupby('month')[['OI', 'F_orig']].sum()
    overall = (tot.OI.rolling(w).sum().shift(1) / tot.F_orig.rolling(w).sum().shift(1)).rename('ratio_all')
    t = t.join(overall, on='month')
    t['ratio_all'] = t.ratio_all.fillna((tot.OI / tot.F_orig).iloc[0])
    own = (oi_w / fo_w.replace(0, np.nan))
    wt = n_w / (n_w + CFG['ratio_shrink_k'])
    t['ratio'] = (wt * own.fillna(t.ratio_all) + (1 - wt) * t.ratio_all).clip(*CFG['ratio_clip'])
    t['has_orig'] = (t.F_orig > 0).astype(int)
    hq_adj = np.where(t.has_orig == 1, t.F_orig * t.ratio, t.ma3)          # no ORIG -> 3-month average
    t['p0'] = 0.5 * t.ma3 + 0.5 * hq_adj
    # weekly block of last month, only where W1-W5 total agrees with Order In (within 10%)
    ok = (t.wtotal > 0) & ((t.wtotal - t.OI).abs() <= 0.10 * t.OI.clip(lower=1))
    t['_late'] = np.where(ok, (t.w4.fillna(0) + t.w5.fillna(0)) / t.wtotal.replace(0, np.nan), np.nan)
    t['_first'] = np.where(ok, t.w1.fillna(0) / t.wtotal.replace(0, np.nan), np.nan)
    t['weekly_ok'] = ok.astype(int)
    g = t.groupby('sku')
    t['w_late_l1'], t['w_first_l1'] = g._late.shift(1), g._first.shift(1)
    t['free_l1'], t['soh_l1'] = g.free.shift(1), g.soh.shift(1)
    t['cover_l1'] = t.free_l1 / t.ma3.replace(0, np.nan)
    st = g.status_txt.shift(1).fillna('')
    t['status_out'] = st.str.contains(PHASEOUT_RX, case=False).astype(int) * (~st.str.contains('existing|top 40', case=False)).astype(int)
    t['status_new'] = st.str.contains(r'\bnpd\b', case=False).astype(int)
    t['moy'] = t.month.dt.month
    t['phase_out'] = ((t.status_out == 1) & (t.F_orig <= 0)) | ((t.F_orig <= 0) & (t.F <= 0))
    return t

# =========================================================== 3. models
def scale_of(df):
    return np.maximum.reduce([df.ma3.values, df.F_orig.values, np.full(len(df), 50.0)])

def lgb_matrix(df, cats):
    x = df[NUM_FEATS].copy()
    s = scale_of(df)
    for c in REL_FEATS:
        x[c] = x[c].fillna(0) / s
    for c in CAT_FEATS:
        x[c] = pd.Categorical(df[c].fillna('NA').astype(str), categories=cats[c])
    return x

def fit_lgb(tr, cats, seed):
    import lightgbm as lgb
    s = scale_of(tr)
    # small, strongly regularised trees: the default (8 leaves, 30 rows) overfit by ~13 pts (rule 5)
    m = lgb.LGBMRegressor(objective='l1', n_estimators=150, learning_rate=0.03, num_leaves=4, min_child_samples=100,
                          subsample=0.8, subsample_freq=1, colsample_bytree=0.8, reg_lambda=10.0,
                          random_state=seed, verbose=-1)
    m.fit(lgb_matrix(tr, cats), tr.OI.values / s, sample_weight=s)
    return m

def predict_lgb(models, df, cats):
    X = lgb_matrix(df, cats)
    return np.maximum(0, np.mean([m.predict(X) for m in models], axis=0) * scale_of(df))

def acc(P, y):
    y = np.asarray(y, float); return 1 - np.abs(np.asarray(P, float) - y).sum() / y.sum() if y.sum() > 0 else np.nan

def walk_forward(t, log=print):
    """Rule 2. Returns all present rows from the 2nd month on with P0 (always) and P1 (test months)."""
    rows = t[t.present & (t.month > t.month.min())].copy()
    cats = {c: sorted(t[c].fillna('NA').astype(str).unique()) for c in CAT_FEATS}
    rows['P0'] = rows.p0
    rows['P1'] = np.nan
    fit_log = []
    test_months = [m for m in sorted(rows.month.unique()) if pd.Period(CFG['test_start'], 'M') <= m <= pd.Period(CFG['test_end'], 'M')]
    for m in test_months:
        tr = rows[rows.month < m]; te_idx = rows.index[rows.month == m]
        models = [fit_lgb(tr, cats, s) for s in range(CFG['lgb_seeds'])]
        rows.loc[te_idx, 'P1'] = predict_lgb(models, rows.loc[te_idx], cats)
        fit_log.append(dict(month=str(m), n_train=len(tr), train_acc_M1=acc(predict_lgb(models, tr, cats), tr.OI),
                            train_acc_M0=acc(tr.P0, tr.OI), test_acc_M1=acc(rows.loc[te_idx, 'P1'], rows.loc[te_idx, 'OI']),
                            test_acc_M0=acc(rows.loc[te_idx, 'P0'], rows.loc[te_idx, 'OI'])))
        log(f'  {m}: trained on {len(tr):,} rows')
    final = models  # last fitted (trained on all months before the last test month), used for importance
    return rows, pd.DataFrame(fit_log), final, cats

# =========================================================== 4. choose P, fallback, safety margin, buffer
def mill_rule(F):
    F = np.asarray(F, float)
    return np.where(F <= 0, 0, np.where(F < 100, 100, np.where(F <= 700, F, 0.4 * F)))

def choose_and_buffer(rows):
    test = rows.month >= pd.Period(CFG['test_start'], 'M')
    t = rows[test]
    a0, a1 = acc(t.P0, t.OI), acc(t.P1, t.OI)
    chosen = 'M1' if a1 > a0 else 'M0'                                            # rule 6
    rows = rows.copy()
    rows['P'] = rows.P1.where(test & (chosen == 'M1'), rows.P0)
    rows['B_mill'] = mill_rule(rows.F)
    # rule 6: category fallback to HQ + mill rule after losing to HQ 3 test months in a row
    months = sorted(rows.loc[test, 'month'].unique())
    lose = {}
    for m in months:
        for c, g in rows[rows.month == m].groupby('cat'):
            lose.setdefault(c, []).append(acc(g.P, g.OI) < acc(g.F, g.OI))
    rows['fallback'] = False
    k = CFG['fallback_months']
    for c, seq in lose.items():
        for i, m in enumerate(months):
            if i >= k and all(seq[i - k:i]):
                rows.loc[(rows.month == m) & (rows.cat == c), 'fallback'] = True
    # rule 9: S per SKU = 2nd-largest upward miss over the last 6 months of P (min 0); category value if < 6 months
    rows['miss_up'] = np.where(rows.P > 0, np.maximum(0, (rows.OI - rows.P) / rows.P.where(rows.P > 0)), np.nan)
    rows = rows.sort_values(['sku', 'month'])
    allm = sorted(rows.month.unique())
    rows['S'] = np.nan; rows['S_src'] = ''
    W, R, q = CFG['s_window'], CFG['s_rank'], CFG['s_cat_quantile']
    for m in allm:
        prev = [x for x in allm if x < m][-W:]
        if not prev: continue
        h = rows[rows.month.isin(prev) & rows.miss_up.notna()]
        cnt = h.groupby('sku').miss_up.count()
        second = h.groupby('sku').miss_up.apply(lambda s: np.sort(s.values)[-R] if len(s) >= R else np.nan)
        catv = h.groupby('cat').miss_up.quantile(q)
        allv = h.miss_up.quantile(q)
        idx = rows.index[rows.month == m]
        sk, ct = rows.loc[idx, 'sku'], rows.loc[idx, 'cat']
        full = sk.map(cnt).fillna(0) >= W
        rows.loc[idx, 'S'] = np.where(full, sk.map(second), ct.map(catv).fillna(allv))
        rows.loc[idx, 'S_src'] = np.where(full, 'SKU', 'category')
    rows['S'] = rows.S.fillna(0).clip(lower=0)
    # rule 10: suggested buffer
    raw = np.maximum(0, rows.P * (1 + rows.S) - rows.F)
    B = np.where(raw > 0, np.maximum(raw, CFG['b_min']), 0)
    B = np.minimum(B, CFG['b_cap_share'] * rows.F)
    B = np.where(rows.phase_out, 0, B)
    rows['B'] = np.where(rows.fallback, rows.B_mill, B)
    rows['P_final'] = np.where(rows.fallback, rows.F, rows.P)
    # rule 12: signal vs Saran buffer, and keep my total per machine group
    d = rows.B - rows.B_mill
    band = np.maximum(CFG['signal_band'] * rows.B_mill, CFG['signal_min_ctn'])
    rows['signal'] = np.where(d > band, 'Add', np.where(d < -band, 'Lower', 'Keep'))
    grp = rows.groupby(['month', 'machine'])
    tot_b, tot_m = grp.B.transform('sum'), grp.B_mill.transform('sum')
    rows['B_keep'] = np.where(tot_b > 0, rows.B * tot_m / tot_b.replace(0, np.nan), rows.B_mill)
    rows['B_keep_s'] = keep_total_by_margin(rows)
    rows['Bstar'] = np.maximum(0, rows.OI - rows.F)
    return rows.sort_index(), chosen, dict(M0=a0, M1=a1)

def keep_total_by_margin(rows):
    """Keep my total, variant 2: instead of multiplying B, add one extra margin λ to S for the whole machine group
    until the group total equals the mill's. Buffer then also reaches SKUs just under HQ's forecast."""
    out = pd.Series(0.0, index=rows.index)
    for (m, g), d in rows.groupby(['month', 'machine']):
        target = d.B_mill.sum()
        live = ~(d.phase_out | d.fallback)
        if d.fallback.all() or target <= 0:
            out[d.index] = d.B_mill; continue
        P, S, F = d.P.values, d.S.values, d.F.values
        def b(lam):
            raw = np.maximum(0, P * np.maximum(0, 1 + S + lam) - F)
            raw = np.where(raw > 0, np.maximum(raw, CFG['b_min']), 0)
            return np.where(live, raw, 0)
        fixed = d.B_mill.where(d.fallback, 0).sum()
        lo, hi = -5.0, 20.0
        for _ in range(60):
            mid = (lo + hi) / 2
            if b(mid).sum() + fixed < target: lo = mid
            else: hi = mid
        out[d.index] = np.where(d.fallback, d.B_mill, b(hi))
    return out

# =========================================================== 5. metrics and scorecards
def direction(P, df):
    l = df.oi_l1.fillna(0); m = (l > 0) & (df.OI > 0)
    return (np.sign(np.asarray(P)[m.values] - l[m]) == np.sign(df.OI[m] - l[m])).mean() if m.any() else np.nan

def buffer_stats(B, df):
    y, F = df.OI.values, df.F.values; B = np.asarray(B, float); Bs = np.maximum(0, y - F)
    n = df.month.nunique(); plan = F + B; pos = y > 0
    return dict(buffer=B.sum() / n, short=np.maximum(0, Bs - B).sum() / n, excess=np.maximum(0, B - Bs).sum() / n,
                vol_cov=np.minimum(y, plan).sum() / y.sum(), sku_cov=(y[pos] <= plan[pos] + 1e-9).mean(),
                used=np.minimum(B, Bs).sum() / B.sum() if B.sum() else np.nan)

def score(df):
    r = dict(OI=df.OI.sum() / df.month.nunique(),
             acc_hq_rev=acc(df.F, df.OI), acc_hq_orig=acc(df.F_orig, df.OI),
             acc_M0=acc(df.P0, df.OI), acc_M1=acc(df.P1, df.OI), acc_P=acc(df.P_final, df.OI),
             bias_hq=df.F.sum() / df.OI.sum() - 1, bias_P=df.P_final.sum() / df.OI.sum() - 1,
             dir_hq=direction(df.F, df), dir_P=direction(df.P_final, df),
             dir_M0=direction(df.P0, df), dir_M1=direction(df.P1, df))
    add = df.signal == 'Add'
    r['add_precision'] = (df.OI[add] > df.F[add]).mean() if add.any() else np.nan
    mill_given = df.B_mill > 0
    r['mill_precision'] = (df.OI[mill_given] > df.F[mill_given]).mean() if mill_given.any() else np.nan
    for tag, col in [('mill', 'B_mill'), ('sugg', 'B'), ('keep', 'B_keep'), ('keeps', 'B_keep_s')]:
        r.update({f'{tag}_{k}': v for k, v in buffer_stats(df[col], df).items()})
    return r

def scorecards(rows):
    t = rows[rows.month >= pd.Period(CFG['test_start'], 'M')]
    monthly = pd.DataFrame({str(m): score(g) for m, g in t.groupby('month')}).T
    bycat = pd.DataFrame({c: score(g) for c, g in t.groupby('cat')}).T.sort_values('OI', ascending=False)
    return t, monthly, bycat, score(t)

def summary_table(total, chosen, fit, months_beat):
    T = CFG['targets']
    gap = (fit.train_acc_M1 - fit.test_acc_M1).mean()
    rows = [
        ('Model chosen (rule 6)', '', chosen, '', ''),
        ('1. Demand Estimate accuracy', f"HQ ORIG {total['acc_hq_orig']:.1%} / REV {total['acc_hq_rev']:.1%}",
         f"{total['acc_P']:.1%}  (M0 {total['acc_M0']:.1%}, M1 {total['acc_M1']:.1%})",
         f"≥ {T['acc_bar']:.1%} and ≥ HQ + 5 pts", total['acc_P'] >= T['acc_bar'] and total['acc_P'] >= total['acc_hq_rev'] + .05),
        ('   months better than HQ REV', '', f'{months_beat} of 13', '', ''),
        ('2. Directional accuracy', f"HQ {total['dir_hq']:.1%} (deck 63.7%)", f"{total['dir_P']:.1%}  (M0 {total['dir_M0']:.1%}, M1 {total['dir_M1']:.1%})", f"≥ {T['dir_target']:.1%}", total['dir_P'] >= T['dir_target']),
        ('3a. Short, suggested buffer (ctn/mo)', f"{total['mill_short']:,.0f}", f"{total['sugg_short']:,.0f}", 'lower', total['sugg_short'] < total['mill_short']),
        ('3b. Excess, suggested buffer (ctn/mo)', f"{total['mill_excess']:,.0f}", f"{total['sugg_excess']:,.0f}", 'lower', total['sugg_excess'] < total['mill_excess']),
        ('3a. Short, keep my total (ctn/mo)', f"{total['mill_short']:,.0f}", f"{total['keep_short']:,.0f} ({total['keep_short']/total['mill_short']-1:+.0%})", '−40% at same total', total['keep_short'] <= (1 - T['short_cut']) * total['mill_short']),
        ('3b. Excess, keep my total (ctn/mo)', f"{total['mill_excess']:,.0f}", f"{total['keep_excess']:,.0f}", 'lower', total['keep_excess'] < total['mill_excess']),
        ('3a. Short, keep my total via extra margin', f"{total['mill_short']:,.0f}", f"{total['keeps_short']:,.0f} ({total['keeps_short']/total['mill_short']-1:+.0%})", '−40% at same total', total['keeps_short'] <= (1 - T['short_cut']) * total['mill_short']),
        ('3b. Excess, keep my total via extra margin', f"{total['mill_excess']:,.0f}", f"{total['keeps_excess']:,.0f}", 'lower', total['keeps_excess'] < total['mill_excess']),
        ('Average buffer (ctn/mo)', f"{total['mill_buffer']:,.0f}", f"sugg {total['sugg_buffer']:,.0f} / keep {total['keep_buffer']:,.0f}", '', ''),
        ('"Add" precision', f"mill {total['mill_precision']:.1%}", f"{total['add_precision']:.1%}", '≥ 60%', total['add_precision'] >= .60),
        ('Bias', f"{total['bias_hq']:+.1%}", f"{total['bias_P']:+.1%}", '±5%', abs(total['bias_P']) <= T['bias']),
        ('Guardrail: volume coverage (sugg / keep)', f"{total['mill_vol_cov']:.1%}", f"{total['sugg_vol_cov']:.1%} / {total['keep_vol_cov']:.1%}", '≥ 98%', min(total['sugg_vol_cov'], total['keep_vol_cov']) >= T['vol_cov']),
        ('Guardrail: SKU coverage (sugg / keep)', f"{total['mill_sku_cov']:.1%}", f"{total['sugg_sku_cov']:.1%} / {total['keep_sku_cov']:.1%}", '≥ 88%', min(total['sugg_sku_cov'], total['keep_sku_cov']) >= T['sku_cov']),
        ('Guardrails, keep via extra margin (vol / SKU)', f"{total['mill_vol_cov']:.1%} / {total['mill_sku_cov']:.1%}", f"{total['keeps_vol_cov']:.1%} / {total['keeps_sku_cov']:.1%}", '≥ 98% / ≥ 88%', total['keeps_vol_cov'] >= T['vol_cov'] and total['keeps_sku_cov'] >= T['sku_cov']),
        ('Fit check: overfit (train − test, M1)', '', f'{gap:+.1%} pts', '< 10 pts', gap < .10),
        ('Fit check: underfit (M1 beats M0)', '', f"M1 {total['acc_M1']:.1%} vs M0 {total['acc_M0']:.1%}", 'M1 > M0', total['acc_M1'] > total['acc_M0']),
    ]
    out = pd.DataFrame(rows, columns=['Check', 'Baseline (HQ + mill rule)', 'Model', 'Target', 'Pass'])
    out['Pass'] = out.Pass.map(lambda v: '✅' if v is True or v is np.True_ else ('❌' if v is False or v is np.False_ else ''))
    return out

# =========================================================== 6. correlation test
def correlations(rows):
    t = rows[rows.month >= pd.Period(CFG['test_start'], 'M')]
    s = scale_of(t)
    out = []
    for c in NUM_FEATS:
        x = t[c].astype(float)
        rel = x / s if c in REL_FEATS else x
        ok = x.notna()
        out.append(dict(input=c, coverage=ok.mean(),
                        spearman_vs_OI=pd.Series(x[ok]).corr(t.OI[ok], method='spearman'),
                        spearman_scaled=pd.Series(rel[ok]).corr((t.OI / s)[ok], method='spearman')))
    return pd.DataFrame(out).sort_values('spearman_scaled', key=lambda v: -v.abs())
