"""Walk-forward backtest of the Serang Demand Estimate (forecaster).

Input : the cleaned SKU-month panel from the baseline workbook
        (sheet 'SKU-month detail' of 'Baseline HQ Serang Aug25-Nov26.xlsx').
Output: metrics table vs the HQ baseline, per-month accuracy, SKU-month predictions.

Usage: python ml/backtest.py --baseline <xlsx> [--classes data/sku_class_hq.csv] [--out out_dir]
"""
import argparse, os, warnings
import numpy as np, pandas as pd
from sklearn.linear_model import Ridge
import lightgbm as lgb
warnings.filterwarnings('ignore')

TEST_START = pd.Period('2025-11', 'M')
COLS = ['month','sku','nomats','desc','brand','cat','cls','fsrc','status','OI','F','F_orig','B',
        'Bstar','absB','covered','free','soh','gi','outs']

# ---------------------------------------------------------------- data
def load_extra(xlsx, extra_csv):
    """Sum extra closing columns (from extract_closings.py) over each SKU's NOMATs, per month."""
    d = pd.read_excel(xlsx, sheet_name='SKU-month detail', header=2)
    d.columns = COLS
    m = d[['sku', 'nomats']].astype(str).drop_duplicates()
    m = m.assign(nomat=m.nomats.str.split(',')).explode('nomat')[['sku', 'nomat']].drop_duplicates()
    m['nomat'] = m.nomat.str.strip()
    x = pd.read_csv(extra_csv, dtype={'nomat': str})
    x = x.merge(m, on='nomat')
    x['month'] = pd.PeriodIndex(x['month'], freq='M')
    cols = ['inq_sdd', 'sc_block', 'waiting', 'free_stock', 'soh']
    return x.groupby(['sku', 'month'])[cols].sum().reset_index()

def load_panel(xlsx, classes=None, extra=None):
    d = pd.read_excel(xlsx, sheet_name='SKU-month detail', header=2)
    d.columns = COLS
    d['month'] = pd.PeriodIndex(d['month'].astype(str), freq='M')
    for c in ['OI','F','F_orig','B']:
        d[c] = pd.to_numeric(d[c], errors='coerce').fillna(0)
    u = d[d.status == 'used']                     # same rows as the HQ baseline
    months = pd.period_range(u.month.min(), u.month.max(), freq='M')
    grid = pd.MultiIndex.from_product([u.sku.unique(), months], names=['sku','month'])
    p = u.set_index(['sku','month'])[['OI','F','F_orig']].reindex(grid)
    p['present'] = p.OI.notna()
    p = p.fillna(0).reset_index()
    meta = u.groupby('sku')[['cat','brand','desc']].first()
    p = p.join(meta, on='sku')
    p['cat'] = p['cat'].fillna('Other')
    p['hq_class'] = 'NA'
    if extra:
        p = p.merge(load_extra(xlsx, extra), on=['sku', 'month'], how='left')
        for c in ['inq_sdd', 'sc_block', 'waiting', 'free_stock', 'soh']:
            p[c] = p[c].fillna(0)
    if classes and os.path.exists(classes):
        c = pd.read_csv(classes, dtype=str)
        m = dict(zip('A' + c.article_code, c.hq_class))
        p['hq_class'] = p.sku.map(m).fillna('NA')
    return p.sort_values(['sku','month']).reset_index(drop=True)

def add_features(p, hq_col='F_orig'):
    """Only information known before the target month starts.
    hq_col = which HQ figure for the target month is treated as known: 'F_orig' (strict) or 'F' (REV)."""
    p = p.copy()
    p['HQ'] = p[hq_col]
    g = p.groupby('sku')
    for k in (1,2,3,6):
        p[f'oi_l{k}'] = g.OI.shift(k)
    for k in (1,2,3):
        p[f'fo_l{k}'] = g.HQ.shift(k)
    L = p[['oi_l1','oi_l2','oi_l3']].fillna(0)
    p['ma3'] = L.mean(axis=1)                                     # zero-filled, as in the baseline
    p['ma6'] = sum(g.OI.shift(k).fillna(0) for k in range(1,7)) / 6
    p['n_hist'] = g.present.cumsum() - p.present.astype(int)      # months of history before t
    oi3 = L.sum(axis=1); fo3 = p[['fo_l1','fo_l2','fo_l3']].fillna(0).sum(axis=1)
    p['ratio_o'] = (oi3 / fo3.replace(0, np.nan)).clip(0.5, 1.5).fillna(1.0)
    p['hq_adj_o'] = p.HQ * p.ratio_o
    p['trend'] = p.oi_l1.fillna(0) - p.oi_l3.fillna(0)
    p['vol3'] = L.std(axis=1)
    p['moy'] = p.month.dt.month
    if 'waiting' in p:   # end-of-last-month values only (known at plan time)
        for c in ['inq_sdd', 'sc_block', 'waiting', 'free_stock', 'soh']:
            p[c + '_l1'] = g[c].shift(1)
        p['backlog_l1'] = p.sc_block_l1.fillna(0) + p.waiting_l1.fillna(0)
    p['has_orig'] = (p.HQ > 0).astype(int)
    p['m0'] = 0.5 * (p.ma3 + np.where(p.has_orig.astype(bool), p.hq_adj_o, p.ma3))
    return p

# ---------------------------------------------------------------- models
def m0(df):
    """Simple estimate: average of 3-month OI average and HQ x its recent OI/HQ ratio."""
    return df.m0.values

NUM = ['oi_l1','oi_l2','oi_l3','oi_l6','fo_l1','ma3','ma6','HQ','hq_adj_o','ratio_o','m0','trend','vol3','n_hist','has_orig']

def scale_of(df):
    return np.maximum.reduce([df.ma3.values, df.HQ.values, np.full(len(df), 50.0)])

def ridge_fit_predict(tr, te, alpha=1.0):
    # scale-free: features and target divided by each row's scale, weighted by scale
    cols = ['oi_l1','oi_l2','oi_l3','ma3','HQ','hq_adj_o','trend']
    def X(df):
        s = scale_of(df)[:, None]
        x = df[cols].fillna(0).values / s
        return np.hstack([x, df[['has_orig']].values, (df.n_hist.values[:, None] >= 3)])
    s_tr = scale_of(tr)
    m = Ridge(alpha=alpha, fit_intercept=True).fit(X(tr), tr.OI.values / s_tr, sample_weight=s_tr)
    return np.maximum(0, m.predict(X(te)) * scale_of(te))

EXTRA = ['inq_sdd_l1', 'backlog_l1', 'free_stock_l1', 'soh_l1']

def lgb_fit_predict(tr, te, seed=0):
    feats = NUM + [c for c in EXTRA if c in tr] + ['moy','cat','hq_class']
    def X(df):
        x = df[feats].copy()
        s = scale_of(df)
        for c in ['oi_l1','oi_l2','oi_l3','oi_l6','fo_l1','ma3','ma6','HQ','hq_adj_o','trend','vol3','m0'] + [c for c in EXTRA if c in x]:
            x[c] = x[c].fillna(0) / s                                       # relative features
        for c in ['cat','hq_class']:
            x[c] = x[c].astype('category')
        return x
    cats = sorted(set(tr.cat) | set(te.cat)); cls = sorted(set(tr.hq_class) | set(te.hq_class))
    Xtr, Xte = X(tr), X(te)
    Xtr['cat'] = Xtr['cat'].cat.set_categories(cats); Xte['cat'] = Xte['cat'].cat.set_categories(cats)
    Xtr['hq_class'] = Xtr['hq_class'].cat.set_categories(cls); Xte['hq_class'] = Xte['hq_class'].cat.set_categories(cls)
    s_tr = scale_of(tr)
    m = lgb.LGBMRegressor(objective='l1', n_estimators=300, learning_rate=0.03, num_leaves=8,
                          min_child_samples=30, subsample=0.8, subsample_freq=1, colsample_bytree=0.8,
                          reg_lambda=1.0, random_state=seed, verbose=-1)
    m.fit(Xtr, tr.OI.values / s_tr, sample_weight=s_tr)
    return np.maximum(0, m.predict(Xte) * scale_of(te)), m

def stack_fit_predict(tr, te):
    """Learned M0: non-negative weights on the simple building blocks, no intercept, L1-ish via weights."""
    from scipy.optimize import nnls
    cols = ['ma3', 'hq_adj_o', 'oi_l1', 'HQ'] + (['backlog_l1'] if 'backlog_l1' in tr else [])
    A = tr[cols].fillna(0).values; y = tr.OI.values
    w, _ = nnls(A, y)
    return te[cols].fillna(0).values @ w

def lgb_resid_fit_predict(tr, te, seed=0):
    """LightGBM that learns a multiplicative correction to M0: OI / M0."""
    feats = ['ratio_o', 'n_hist', 'has_orig', 'moy', 'cat', 'hq_class']
    rel = ['oi_l1', 'oi_l2', 'oi_l3', 'ma3', 'HQ', 'hq_adj_o', 'trend', 'vol3']
    cats = sorted(set(tr.cat) | set(te.cat)); cls = sorted(set(tr.hq_class) | set(te.hq_class))
    def X(df):
        base = np.maximum(df.m0.values, 1.0)
        x = df[feats].copy()
        for c in rel: x[c + '_r'] = df[c].fillna(0).values / base
        x['cat'] = pd.Categorical(x['cat'], categories=cats)
        x['hq_class'] = pd.Categorical(x['hq_class'], categories=cls)
        return x, base
    Xtr, btr = X(tr); Xte, bte = X(te)
    keep = tr.m0.values > 0
    m = lgb.LGBMRegressor(objective='l1', n_estimators=200, learning_rate=0.03, num_leaves=6,
                          min_child_samples=40, subsample=0.8, subsample_freq=1, colsample_bytree=0.8,
                          random_state=seed, verbose=-1)
    m.fit(Xtr[keep], (tr.OI.values / btr)[keep].clip(0, 3), sample_weight=btr[keep])
    return np.where(te.m0.values > 0, m.predict(Xte) * bte, 0)

def walk_forward(p):
    rows = p[p.present & (p.month >= p.month.min() + 1)]          # need at least 1 month of history
    test_months = sorted(m for m in rows.month.unique() if m >= TEST_START)
    out = []
    for tm in test_months:
        tr = rows[rows.month < tm]; te = rows[rows.month == tm].copy()
        te['P_M0'] = m0(te)
        te['P_stack'] = stack_fit_predict(tr, te)
        te['P_ridge'] = ridge_fit_predict(tr, te)
        te['P_lgbm'] = np.mean([lgb_fit_predict(tr, te, seed=s)[0] for s in range(3)], axis=0)
        te['P_lgbm_m0'] = np.mean([lgb_resid_fit_predict(tr, te, seed=s) for s in range(3)], axis=0)
        te['P_blend'] = 0.5 * (te.P_M0 + te.P_lgbm)
        te['n_train'] = len(tr)
        out.append(te)
    return pd.concat(out)

# ---------------------------------------------------------------- metrics
def accuracy(P, y): return 1 - np.abs(P - y).sum() / y.sum()

def direction(P, ev):
    e = ev[ev.oi_l1.fillna(0) > 0]
    l = e.oi_l1
    return (np.sign(P[e.index] - l) == np.sign(e.OI - l)).mean()

def buffer_eval(P, ev, target_cov):
    """Buffer = max(0, P(1+S) - F), F = HQ REV (fixed). S is raised until volume coverage = target."""
    F, y = ev.F.values, ev.OI.values
    def stats(S):
        B = np.maximum(0, P * (1 + S) - F)
        cov = np.minimum(y, F + B).sum() / y.sum()
        return B, cov
    lo, hi = 0.0, 3.0
    for _ in range(50):
        mid = (lo + hi) / 2
        if stats(mid)[1] < target_cov: lo = mid
        else: hi = mid
    B, cov = stats(hi)
    n_months = ev.month.nunique()
    plan = F + B
    return dict(S=hi, buffer_per_month=B.sum() / n_months, volume_cov=cov,
                sku_cov=(y <= plan + 1e-9)[y > 0].mean(),
                short_per_month=np.maximum(0, y - plan).sum() / n_months,
                buffer_used=np.minimum(B, np.maximum(0, y - F)).sum() / B.sum(),
                plan_acc=accuracy(plan, y))

def mill_rule(F):
    return np.where(F <= 0, 0, np.where(F < 100, 100, np.where(F <= 700, F, 0.4 * F)))

MODELS = [('M0 simple estimate', 'P_M0'), ('Learned weights (NNLS)', 'P_stack'),
          ('Ridge (pooled)', 'P_ridge'), ('LightGBM (pooled)', 'P_lgbm'),
          ('LightGBM correction on M0', 'P_lgbm_m0'), ('Blend M0 + LightGBM', 'P_blend')]

def report(ev, tag=''):
    y = ev.OI
    mill_B = mill_rule(ev.F.values)
    mill_cov = np.minimum(y, ev.F + mill_B).sum() / y.sum()
    models = {'HQ forecast (REV)': ev.F, 'HQ forecast (ORIG)': ev.F_orig}
    models.update({f'{n}{tag}': ev[c] for n, c in MODELS})
    hq_m = ev.groupby('month').apply(lambda e: accuracy(e.F, e.OI))
    rows = []
    for name, P in models.items():
        P = pd.Series(np.asarray(P, float), index=ev.index)
        m_acc = ev.assign(P=P).groupby('month').apply(lambda e: accuracy(e.P, e.OI))
        r = dict(model=name, accuracy=accuracy(P, y), bias=P.sum() / y.sum() - 1,
                 direction=direction(P, ev),
                 months_beat_HQ=int((m_acc > hq_m + 1e-12).sum()))
        for thr, lab in [(1.0, 'add_precision'), (1.1, 'add_precision_10pct')]:
            add = P > ev.F * thr
            r[lab] = (y[add] > ev.F[add]).mean() if add.any() else np.nan
            r[lab.replace('precision', 'share')] = add.mean()
        if not name.startswith('HQ'):
            r.update({f'buf_{k}': v for k, v in buffer_eval(P.values, ev, mill_cov).items()})
        rows.append(r)
    res = pd.DataFrame(rows)
    nm = ev.month.nunique()
    mill = dict(model='Mill buffer rule (tier, k=1) on HQ REV', buf_buffer_per_month=mill_B.sum() / nm,
                buf_volume_cov=mill_cov, buf_sku_cov=(y <= ev.F + mill_B)[y > 0].mean(),
                buf_short_per_month=np.maximum(0, y - ev.F - mill_B).sum() / nm,
                buf_buffer_used=np.minimum(mill_B, np.maximum(0, y - ev.F)).sum() / mill_B.sum(),
                buf_plan_acc=accuracy(ev.F + mill_B, y),
                add_precision=(y[mill_B > 0] > ev.F[mill_B > 0]).mean())
    res = pd.concat([res, pd.DataFrame([mill])], ignore_index=True)
    monthly = pd.DataFrame({k: ev.assign(P=np.asarray(v, float)).groupby('month').apply(lambda e: accuracy(e.P, e.OI))
                            for k, v in models.items()})
    return res, monthly

if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--baseline', required=True)
    ap.add_argument('--classes', default=None)
    ap.add_argument('--extra', default=None, help='closings_extra.csv from extract_closings.py (optional)')
    ap.add_argument('--out', default='ml_out')
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    pd.set_option('display.width', 250); pd.set_option('display.max_columns', 30)
    panel = load_panel(a.baseline, a.classes, a.extra)
    for regime, col in [('strict_orig', 'F_orig'), ('rev_known', 'F')]:
        ev = walk_forward(add_features(panel, col))
        res, monthly = report(ev, tag=f' [{regime}]')
        print(f'===== {regime}'); print(res.round(3).to_string()); print(monthly.round(3).to_string())
        res.to_csv(f'{a.out}/metrics_{regime}.csv', index=False)
        monthly.to_csv(f'{a.out}/monthly_accuracy_{regime}.csv')
        ev[['month','sku','desc','cat','OI','F','F_orig'] + [c for _, c in MODELS]].to_csv(f'{a.out}/predictions_{regime}.csv', index=False)
