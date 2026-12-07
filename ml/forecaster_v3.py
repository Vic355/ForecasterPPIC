"""Serang forecaster v3: three models (order forecast M3, "will OI beat HQ ORIG?" classifier, buffer size estimator).

Changes vs v2 (agreed Dec 2026):
  1. No HQ REV at plan time: the buffer is built on F = HQ ORIG; baseline mill rule restated on ORIG.
  2. Automated data check + auto-link of discontinued SKU -> new version.
  3. Indonesian official holiday calendar (libur nasional + cuti bersama), Lebaran and pre-Lebaran flags.
  4. M3 = learned weights (NNLS) as the base + LightGBM correction on top.
  5. Buffer size estimator = quantile model; B = max(0, high level - F_orig).
  6. Target 2 = side of HQ ORIG (directional accuracy vs HQ), plus "too low" precision and catch rate.
  7. Segmentation by fixed rules (ABC, CV, intermittency) with a method per group.
  8. Train on all mills (mill as input), score Serang only.
Tuning window Nov 2025 - Aug 2026; Sep - Nov 2026 is the untouched holdout, scored once.
Everything is walk-forward: month m only uses months before m.
"""
import difflib
from forecaster import *          # v2 core: read_detail, read_closing helpers, build_table, mill_rule, acc, ...
from forecaster import _norm

CFG3 = dict(
    tune_start='2025-11', tune_end='2026-08', hold_start='2026-09', hold_end='2026-11',
    mills=['TUS', 'TUM', 'PD', 'PD3P', 'OKI', 'TUC'],
    alphas=[0.5, 0.6, 0.7, 0.8, 0.85, 0.9, 0.95],
    min_precision=0.60, min_group_rows=150, blend_shrink_k=3.0,
    abc_cut=(0.80, 0.95), cv_jumpy=0.5, zero_months_intermittent=3, seg_window=6,
    targets=dict(m0_orig=0.720, hq_orig_plus5=0.676, rev_ref=0.679, old_ref=0.747,
                 dir_blind=0.613, dir_target=0.663, prec=0.60),
)

# =========================================================== holidays (official SKB 3 Menteri)
HOLIDAYS = {  # libur nasional + cuti bersama
    2025: ['01-01', '01-27', '01-28', '01-29', '03-28', '03-29', '03-31', '04-01', '04-02', '04-03', '04-04', '04-07',
           '04-18', '04-20', '05-01', '05-12', '05-13', '05-29', '05-30', '06-01', '06-06', '06-09', '06-27',
           '08-17', '08-18', '09-05', '12-25', '12-26'],
    2026: ['01-01', '01-16', '02-16', '02-17', '03-18', '03-19', '03-20', '03-21', '03-22', '03-23', '03-24',
           '04-03', '04-05', '05-01', '05-14', '05-15', '05-27', '05-28', '05-31', '06-01', '06-16',
           '08-17', '08-25', '12-24', '12-25'],
}
LEBARAN = ['2025-03', '2025-04', '2026-03']       # Idul Fitri 31 Mar-1 Apr 2025, 20-21 Mar 2026

def holiday_table():
    d = pd.to_datetime([f'{y}-{md}' for y, l in HOLIDAYS.items() for md in l])
    days = pd.Series(1, index=d.to_period('M')).groupby(level=0).sum()
    wkd = pd.Series((d.dayofweek < 5).astype(int), index=d.to_period('M')).groupby(level=0).sum()
    months = pd.period_range('2024-12', '2027-01', freq='M')
    h = pd.DataFrame(index=months)
    h['hol_days'] = days.reindex(months).fillna(0)
    h['hol_workdays'] = wkd.reindex(months).fillna(0)
    h['lebaran'] = h.index.astype(str).isin(LEBARAN).astype(int)
    h['pre_lebaran'] = pd.Series(h.lebaran.values, index=months).shift(-1).fillna(0).astype(int).values
    h['pre_lebaran'] = np.where(h.lebaran == 1, 0, h.pre_lebaran)
    h['hol_next'] = h.hol_workdays.shift(-1).fillna(0)
    h.index.name = 'month'
    return h

# =========================================================== other mills
def _rows_of(path, sheet_key):
    if open(path, 'rb').read(4) == b'\xd0\xcf\x11\xe0':
        import xlrd
        wb = xlrd.open_workbook(path, on_demand=True)
        name = next((s for s in wb.sheet_names() if s.replace(' ', '').upper() == sheet_key), None)
        if name is None: return None
        sh = wb.sheet_by_name(name); return [sh.row_values(r) for r in range(sh.nrows)]
    import openpyxl
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    name = next((s for s in wb.sheetnames if s.replace(' ', '').upper() == sheet_key), None)
    return None if name is None else [list(r) for r in wb[name].iter_rows(values_only=True)]

def read_mill_sheet(path, mill):
    """<MILL> (CT) sheet -> one row per article code: OI, ORIG, REV, free stock, SOH, category, brand, status, NOMATs."""
    rows = _rows_of(path, f'{mill}(CT)')
    if rows is None: return None
    h = next(i for i, r in enumerate(rows[:20]) if any(_norm(v) == 'order in' for v in r))
    hdr = [_norm(v) for v in rows[h]]
    find = lambda rx: next((j for j, t in enumerate(hdr) if re.search(rx, t)), None)
    c = dict(art=find(r'^article code'), nomat=find(r'^nomat'), cat=find(r'^category'), brand=find(r'^brand'),
             ket=find(r'^keterangan'), desc=find(r'^description'), oi=find(r'^order in$'),
             orig=find(r'sales forecast \(or'), rev=find(r'sales forecast \(re'), free=find(r'^free stock$'),
             soh=find(r'^stock on hand'))
    num = lambda r, j: float(r[j]) if j is not None and j < len(r) and isinstance(r[j], (int, float)) else 0.0
    txt = lambda r, j: str(r[j]).strip() if j is not None and j < len(r) else ''
    out = []
    for r in rows[h + 1:]:
        try: art = str(int(float(r[c['art']])))
        except (TypeError, ValueError, IndexError): continue
        out.append(dict(sku='A' + art, nomat=txt(r, c['nomat']).split('.')[0], cat=txt(r, c['cat']),
                        brand=txt(r, c['brand']).upper(), desc=txt(r, c['desc']), status_txt=txt(r, c['ket']),
                        OI=num(r, c['oi']), F_orig=num(r, c['orig']), F=num(r, c['rev']),
                        free=num(r, c['free']), soh=num(r, c['soh'])))
    return pd.DataFrame(out)

def closing_date_month(path):
    rows = _rows_of(path, 'SRG(CT)')
    for r in rows[:6]:
        for j, v in enumerate(r):
            if 'date' in _norm(v):
                for w in r[j + 1:j + 8]:
                    if isinstance(w, (int, float)) and w > 40000:
                        return pd.Timestamp('1899-12-30') + pd.Timedelta(days=int(w))
    return None

def load_other_mills(paths, month_of_file):
    """Every mill's CT sheet for every closing; month comes from the Serang match of that file."""
    frames = []
    for f in paths:
        m = month_of_file.get(os.path.basename(f))
        if m is None or str(m).startswith('skipped'): continue
        for mill in CFG3['mills']:
            try: d = read_mill_sheet(f, mill)
            except Exception: d = None
            if d is None or d.empty: continue
            d['mill'], d['month'] = mill, pd.Period(m, 'M'); frames.append(d)
    if not frames: return None
    x = pd.concat(frames)
    agg = x.groupby(['mill', 'sku', 'month']).agg(
        OI=('OI', 'sum'), F_orig=('F_orig', 'sum'), F=('F', 'sum'), free=('free', 'sum'), soh=('soh', 'sum'),
        cat=('cat', 'first'), brand=('brand', 'first'), desc=('desc', 'first'),
        status_txt=('status_txt', lambda s: ' | '.join(sorted(set(s)))), n_nomat=('nomat', 'nunique')).reset_index()
    bad = (agg[['OI', 'F_orig', 'F', 'free', 'soh']].abs() > 1e6).any(axis=1)
    agg.loc[bad, ['OI', 'F_orig', 'F', 'free', 'soh']] = agg.loc[bad, ['OI', 'F_orig', 'F', 'free', 'soh']].where(lambda v: v.abs() <= 1e6, 0)
    agg['bad_cell'] = bad
    return agg

def build_mill_panel(raw, classes_csv=None):
    """Same shape as the Serang table: SKUs that ever had a forecast x all months; present = had a forecast."""
    used = raw[(raw.F_orig > 0) | (raw.F > 0)]
    keys = used[['mill', 'sku']].drop_duplicates()
    months = pd.period_range(raw.month.min(), raw.month.max(), freq='M')
    grid = keys.merge(pd.DataFrame({'month': months}), how='cross')
    t = grid.merge(raw, on=['mill', 'sku', 'month'], how='left')
    t['present'] = (t.F_orig.fillna(0) > 0) | (t.F.fillna(0) > 0)
    for c in ['OI', 'F_orig', 'F', 'free', 'soh']: t[c] = t[c].fillna(0)
    meta = raw.sort_values('month').groupby(['mill', 'sku'])[['cat', 'brand', 'desc']].last()
    t = t.drop(columns=['cat', 'brand', 'desc']).join(meta, on=['mill', 'sku'])
    t['status_txt'] = t.status_txt.fillna('')
    t['hq_class'], t['doi_target'] = 'NA', np.nan
    if classes_csv and os.path.exists(classes_csv):
        c = pd.read_csv(classes_csv, dtype=str)
        t['hq_class'] = t.sku.map(dict(zip('A' + c.article_code, c.hq_class))).fillna('NA')
        t['doi_target'] = pd.to_numeric(t.sku.map(dict(zip('A' + c.article_code, c.doi_target_days))), errors='coerce')
    t['machine'] = 'CAT: ' + t.cat.fillna('Other')
    for c in ['w1', 'w2', 'w3', 'w4', 'w5', 'wtotal', 'oi_cl']: t[c] = np.nan
    t['promo'] = t.desc.str.contains(PROMO_RX, case=False, na=False).astype(int)
    t['ramadan'] = 0
    return t.drop(columns=['n_nomat', 'bad_cell'])

# =========================================================== automated data check + successor links
def data_check(detail, closings_raw, clog, paths, mills_raw=None):
    """Lists problems before training. Returns a table (problem, count, volume, example, what we do)."""
    out = []
    drop = detail[detail.status != 'used']
    out.append(('OI without any forecast row (Serang)', drop.sku.nunique(), drop.OI.sum(),
                ', '.join(drop.groupby('sku').OI.sum().nlargest(3).index), 'dropped from scoring (~1.5% of OI)'))
    if mills_raw is not None:
        bad = mills_raw[mills_raw.bad_cell]
        out.append(('Impossible values in other-mill sheets (> 1 million ctn in a cell)', len(bad), 0,
                    ', '.join(sorted(set(bad.mill + ' ' + bad.month.astype(str))))[:80], 'set to 0'))
        nf = mills_raw[(mills_raw.F_orig <= 0) & (mills_raw.F <= 0) & (mills_raw.OI > 0)]
        out.append(('OI without any forecast row (other mills)', nf[['mill', 'sku']].drop_duplicates().shape[0], nf.OI.sum(),
                    ', '.join(nf.groupby('mill').OI.sum().nlargest(3).index), 'not used for training'))
    multi = detail[detail.nomats.astype(str).str.contains(',')]
    out.append(('Article code with more than one NOMAT over time', multi.sku.nunique(), multi.OI.sum(),
                ', '.join(multi.sku.unique()[:3]), 'joined under the article code (already in the baseline)'))
    u = detail[detail.status == 'used']
    if closings_raw is not None:
        st = closings_raw[['sku', 'month', 'status_txt']].merge(u[['sku', 'month', 'OI']], on=['sku', 'month'])
        disc = st[st.status_txt.str.contains(PHASEOUT_RX, case=False) & ~st.status_txt.str.contains('existing|top 40', case=False) & (st.OI > 0)]
        out.append(('"Discontinued / deleted" SKUs still taking orders', disc.sku.nunique(), disc.OI.sum(),
                    ', '.join(disc.sku.unique()[:3]), 'status is not trusted alone: phase-out needs status AND ORIG = 0'))
        wk = closings_raw.merge(u[['sku', 'month', 'OI']], on=['sku', 'month'])
        bad = wk[(wk.wtotal > 0) & ((wk.wtotal - wk.OI).abs() > 0.10 * wk.OI.clip(lower=1))]
        out.append(('Weekly W1-W5 total differs from Order In by > 10%', len(bad), bad.OI.sum(),
                    ', '.join(sorted(bad.month.astype(str).unique())[:4]), 'weekly inputs blanked for those SKU-months'))
    ms = [m for _, m in clog if not str(m).startswith('skipped')]
    dup = sorted({m for m in ms if ms.count(m) > 1})
    out.append(('Two closing files for the same month', len(dup), 0, ', '.join(dup), 'last file kept'))
    wrong = []
    for f in paths:
        m = dict(clog).get(os.path.basename(f))
        if m is None or str(m).startswith('skipped'): continue
        try: d = closing_date_month(f)
        except Exception: d = None
        if d is not None and d.to_period('M') not in (pd.Period(m, 'M'), pd.Period(m, 'M') + 1):
            wrong.append(f'{m} (date cell {d:%d %b %y})')
    out.append(('Closing date cell does not match the data month', len(wrong), 0, '; '.join(wrong[:3]),
                'month taken from the data (Order In per NOMAT), not the date cell'))
    return pd.DataFrame(out, columns=['Problem', 'Count', 'OI volume (ctn)', 'Examples', 'What the code does'])

def successor_links(detail, closings_raw=None):
    """Find 'old SKU stops, new version starts' pairs the way planners do it by eye:
    old one fades to zero, new one starts within a month, same brand and category, similar description,
    and HQ's forecast moves from old to new. Strong = all checks pass and description similarity >= 0.75."""
    u = detail[detail.status == 'used']
    piv = u.pivot_table(index='sku', columns='month', values='OI', aggfunc='sum').fillna(0)
    fo = u.pivot_table(index='sku', columns='month', values='F_orig', aggfunc='sum').reindex_like(piv).fillna(0)
    months = list(piv.columns); last = months[-1]
    meta = u.groupby('sku')[['brand', 'cat', 'desc']].first()
    meta['brand'] = meta.brand.astype(str).str.upper().str.strip()
    norm = lambda s: re.sub(r'[^a-z0-9 ]', ' ', str(s).lower())
    status = {}
    if closings_raw is not None:
        status = closings_raw.groupby('sku').status_txt.agg(lambda s: ' '.join(s)).to_dict()
    sold = piv > 0
    first = sold.idxmax(axis=1).where(sold.any(axis=1))
    lastsale = sold.iloc[:, ::-1].idxmax(axis=1).where(sold.any(axis=1))
    olds = [s for s in piv.index if pd.notna(lastsale[s]) and lastsale[s] <= last - 2 and lastsale[s] > months[0]]
    news = [s for s in piv.index if pd.notna(first[s]) and first[s] > months[0]]
    links = []
    for o in olds:
        e = lastsale[o]
        for n in news:
            if n == o: continue
            s = first[n]
            if not (e - 1 <= s <= e + 1): continue
            if meta.brand[o] != meta.brand[n] or meta.cat[o] != meta.cat[n]: continue
            sim = difflib.SequenceMatcher(None, norm(meta.desc[o]), norm(meta.desc[n])).ratio()
            if sim < 0.5: continue
            after = [m for m in months if m > e][:2]
            f_moves = bool(fo.loc[o, after].sum() <= 0.2 * max(fo.loc[o, e], 1) and fo.loc[n, [m for m in months if s <= m <= s + 1]].sum() > 0)
            disc = bool(re.search(PHASEOUT_RX, status.get(o, ''), re.I))
            size = piv.loc[n, [m for m in months if m >= s][:3]].mean() / max(piv.loc[o, [m for m in months if m <= e][-3:]].mean(), 1)
            strong = sim >= 0.75 and f_moves and 0.3 <= size <= 3
            links.append(dict(old=o, new=n, old_desc=meta.desc[o], new_desc=meta.desc[n], old_last_sale=str(e),
                              new_first_sale=str(s), desc_similarity=round(sim, 2), hq_forecast_moves=f_moves,
                              old_flagged_discontinued=disc, volume_ratio=round(size, 2),
                              link='strong' if strong else 'weak: please confirm'))
    L = pd.DataFrame(links)
    if L.empty: return L
    L = L.sort_values(['link', 'desc_similarity'], ascending=[True, False])
    # one predecessor per new SKU and one successor per old SKU for strong links
    st = L[L.link == 'strong'].drop_duplicates('new').drop_duplicates('old')
    return pd.concat([st, L[~L.index.isin(st.index)].assign(link=lambda d: np.where(d.link == 'strong', 'weak: please confirm', d.link))])

def apply_links(t, links):
    """Strong links: the new SKU's history (lags) starts from the old SKU's orders before its first sale."""
    t = t.copy(); t['OI_hist'] = t.OI
    if links is None or links.empty: return t
    for _, r in links[links.link == 'strong'].iterrows():
        old = t[(t.mill == 'SRG') & (t.sku == r.old)].set_index('month').OI
        m = (t.mill == 'SRG') & (t.sku == r.new) & (t.month < pd.Period(r.new_first_sale, 'M'))
        t.loc[m, 'OI_hist'] = t.loc[m, 'month'].map(old).fillna(0).values
    return t

# =========================================================== features (v2 + holidays + mill + segments)
def add_features3(t, hol):
    t = t.sort_values(['key', 'month']).reset_index(drop=True)
    g = t.groupby('key')
    for k in (1, 2, 3, 6):
        t[f'oi_l{k}'] = g.OI_hist.shift(k)
    L = t[['oi_l1', 'oi_l2', 'oi_l3']].fillna(0)
    t['ma3'] = L.mean(axis=1)
    t['trend'] = t.oi_l1.fillna(0) - t.oi_l3.fillna(0)
    t['vol3'] = L.std(axis=1)
    t['n_hist'] = g.present.cumsum() - t.present.astype(int)
    w = CFG['ratio_window']
    oi_w = sum(g.OI.shift(k).fillna(0) for k in range(1, w + 1))
    fo_w = sum(g.F_orig.shift(k).fillna(0) for k in range(1, w + 1))
    n_w = sum((g.F_orig.shift(k).fillna(0) > 0).astype(int) for k in range(1, w + 1))
    tot = t.groupby(['mill', 'month'])[['OI', 'F_orig']].sum()
    roll = tot.groupby(level=0).rolling(w).sum().droplevel(0).groupby(level=0).shift(1)
    t = t.join((roll.OI / roll.F_orig).rename('ratio_all'), on=['mill', 'month'])
    t['ratio_all'] = t.ratio_all.fillna(t.groupby('mill').ratio_all.transform('median')).fillna(1.0)
    own = oi_w / fo_w.replace(0, np.nan)
    wt = n_w / (n_w + CFG['ratio_shrink_k'])
    t['ratio'] = (wt * own.fillna(t.ratio_all) + (1 - wt) * t.ratio_all).clip(*CFG['ratio_clip'])
    t['has_orig'] = (t.F_orig > 0).astype(int)
    t['hq_adj'] = np.where(t.has_orig == 1, t.F_orig * t.ratio, t.ma3)
    t['p0'] = 0.5 * t.ma3 + 0.5 * t.hq_adj
    ok = (t.wtotal > 0) & ((t.wtotal - t.OI).abs() <= 0.10 * t.OI.clip(lower=1))
    t['_late'] = np.where(ok, (t.w4.fillna(0) + t.w5.fillna(0)) / t.wtotal.replace(0, np.nan), np.nan)
    t['_first'] = np.where(ok, t.w1.fillna(0) / t.wtotal.replace(0, np.nan), np.nan)
    g = t.groupby('key')
    t['w_late_l1'], t['w_first_l1'] = g._late.shift(1), g._first.shift(1)
    t['free_l1'], t['soh_l1'] = g.free.shift(1), g.soh.shift(1)
    t['cover_l1'] = t.free_l1 / t.ma3.replace(0, np.nan)
    st = g.status_txt.shift(1).fillna('')
    t['status_out'] = st.str.contains(PHASEOUT_RX, case=False).astype(int) * (~st.str.contains('existing|top 40', case=False)).astype(int)
    t['status_new'] = st.str.contains(r'\bnpd\b', case=False).astype(int)
    t['moy'] = t.month.dt.month
    t['phase_out'] = ((t.status_out == 1) & (t.F_orig <= 0)) | ((t.F_orig <= 0) & (t.F <= 0))
    # last month's miss of HQ ORIG (known at plan time: last month has closed)
    t['hq_err_l1'] = (g.OI.shift(1) - g.F_orig.shift(1))
    t['hq_above_l1'] = (g.OI.shift(1) > g.F_orig.shift(1)).astype(float).where(g.F_orig.shift(1) > 0)
    t['hq_above_share6'] = g.hq_above_l1.transform(lambda s: s.rolling(6, min_periods=1).mean())
    t = t.join(hol, on='month')
    # segmentation inputs, last 6 months
    W = CFG3['seg_window']
    lag = pd.concat([g.OI_hist.shift(k) for k in range(1, W + 1)], axis=1).fillna(0)
    t['ma6'] = lag.mean(axis=1)
    t['cv6'] = (lag.std(axis=1) / lag.mean(axis=1).replace(0, np.nan)).fillna(9)
    t['zeros6'] = (lag <= 0).sum(axis=1)
    vol6 = t.groupby(['mill', 'month']).ma6.rank(ascending=False, method='first')
    t['_v'] = t.ma6
    t = t.sort_values(['mill', 'month', '_v'], ascending=[True, True, False])
    cum = t.groupby(['mill', 'month'])._v.cumsum() / t.groupby(['mill', 'month'])._v.transform('sum').replace(0, np.nan)
    a, b = CFG3['abc_cut']
    t['abc'] = np.where(cum <= a, 'A', np.where(cum <= b, 'B', 'C'))
    t['segment'] = np.where((t.zeros6 >= CFG3['zero_months_intermittent']) | (t.n_hist < 3) | (t.abc == 'C'), 'intermittent / tiny',
                            np.where(t.cv6 > CFG3['cv_jumpy'], 'jumpy', 'steady'))
    t = t.drop(columns=['_v']).sort_values(['key', 'month']).reset_index(drop=True)
    return add_trading_features(t)

def add_trading_features(t):
    """v3.1, from the trading-style test: EMA / MACD of past Order In and relative strength vs the SKU's category.
    All built from months that have closed (shift 1)."""
    g = t.groupby('key'); prev = g.OI_hist.shift(1)
    t['ema_s'] = prev.groupby(t.key).transform(lambda s: s.ewm(alpha=0.5, ignore_na=True).mean())   # fast
    t['ema_l'] = prev.groupby(t.key).transform(lambda s: s.ewm(alpha=0.2, ignore_na=True).mean())   # slow
    t['macd'] = t.ema_s - t.ema_l
    ct = t.groupby(['mill', 'cat', 'month']).OI_hist.transform('sum')
    t['share'] = t.OI_hist / ct.replace(0, np.nan)
    sh = t.groupby('key').share.shift(1)
    t['rs'] = (sh / sh.groupby(t.key).transform(lambda s: s.rolling(6, min_periods=2).mean()) - 1).clip(-3, 3)
    cm = t.groupby(['mill', 'cat', 'month']).OI_hist.sum().reset_index().sort_values('month')
    cm['l1'] = cm.groupby(['mill', 'cat']).OI_hist.shift(1)
    cm['cat_mom'] = (cm.groupby(['mill', 'cat']).l1.transform(lambda s: s.rolling(3, 1).mean()) /
                     cm.groupby(['mill', 'cat']).l1.transform(lambda s: s.rolling(6, 1).mean()) - 1).clip(-3, 3)
    t = t.drop(columns=['share']).merge(cm[['mill', 'cat', 'month', 'cat_mom']], on=['mill', 'cat', 'month'], how='left')
    return t.sort_values(['key', 'month']).reset_index(drop=True)

TRADING = ['ema_s', 'ema_l', 'macd', 'rs', 'cat_mom']

NUM3 = ['oi_l1', 'oi_l2', 'oi_l3', 'ma3', 'oi_l6', 'F_orig', 'p0', 'hq_adj', 'ratio', 'trend', 'vol3',
        'w_late_l1', 'w_first_l1', 'free_l1', 'soh_l1', 'cover_l1', 'doi_target', 'n_hist', 'promo',
        'moy', 'status_out', 'status_new', 'has_orig', 'hq_err_l1', 'hq_above_share6', 'cv6', 'zeros6',
        'hol_days', 'hol_workdays', 'hol_next', 'lebaran', 'pre_lebaran']
REL3 = ['oi_l1', 'oi_l2', 'oi_l3', 'ma3', 'oi_l6', 'F_orig', 'p0', 'hq_adj', 'trend', 'vol3', 'free_l1', 'soh_l1', 'hq_err_l1']
NUM3 += TRADING; REL3 += ['ema_s', 'ema_l', 'macd']          # v3.1
CAT3 = ['cat', 'brand', 'hq_class', 'mill', 'segment']
NNLS_COLS = ['ma3', 'hq_adj', 'oi_l1', 'F_orig', 'ema_s']   # v3.1: + fast EMA

def X3(df, cats, extra=None):
    x = df[NUM3].copy(); s = scale_of(df)
    for c in REL3: x[c] = x[c].fillna(0) / s
    for c in CAT3: x[c] = pd.Categorical(df[c].fillna('NA').astype(str), categories=cats[c])
    if extra is not None: x['base_rel'] = extra / s
    return x

def _lgb(objective, seed, **kw):
    import lightgbm as lgb
    cls = lgb.LGBMClassifier if objective == 'binary' else lgb.LGBMRegressor
    return cls(objective=objective, n_estimators=150, learning_rate=0.03, num_leaves=4, min_child_samples=100,
               subsample=0.8, subsample_freq=1, colsample_bytree=0.8, reg_lambda=10.0, random_state=seed, verbose=-1, n_jobs=1, **kw)

def fit_nnls(tr):
    from scipy.optimize import nnls
    A = tr[NNLS_COLS].fillna(0).values; s = scale_of(tr); w = 1 / np.sqrt(s)       # damp the giants a little
    coef, _ = nnls(A * w[:, None], tr.OI.values * w)
    return coef

def nnls_pred(coef, df): return np.maximum(0, df[NNLS_COLS].fillna(0).values @ coef)

# =========================================================== the three models, walk-forward
def walk_forward3(t, train_mask, log=print, seeds=None):
    """For each test month m (Nov 25 - Nov 26), train on months < m (rows where train_mask) and predict Serang rows of m.
    Order forecast: M1 (LightGBM), M2 (NNLS weights), M3 (NNLS base + LightGBM correction).
    Classifier: P(OI > HQ ORIG). Buffer size estimator: quantiles of OI at each alpha."""
    seeds = seeds or CFG['lgb_seeds']
    rows = t[t.present & (t.month > t.month.min())].copy()
    cats = {c: sorted(t[c].fillna('NA').astype(str).unique()) for c in CAT3}
    for c in ['P1', 'P2', 'P3', 'prob_up'] + [f'Q{int(a*100)}' for a in CFG3['alphas']]: rows[c] = np.nan
    rows['P0'] = rows.p0
    tests = [m for m in sorted(rows.month.unique()) if pd.Period(CFG['test_start'], 'M') <= m <= pd.Period(CFG['test_end'], 'M')]
    fit, coefs = [], []
    trm = train_mask.reindex(rows.index).fillna(False).values
    for m in tests:
        tr = rows[(rows.month < m) & trm]; te = rows.index[(rows.month == m) & (rows.mill == 'SRG')]
        X_te = rows.loc[te]; s_tr, s_te = scale_of(tr), scale_of(X_te)
        coef = fit_nnls(tr); coefs.append(dict(month=str(m), **dict(zip(NNLS_COLS, coef))))
        b_tr, b_te = nnls_pred(coef, tr), nnls_pred(coef, X_te)
        m1 = [_lgb('l1', s).fit(X3(tr, cats), tr.OI.values / s_tr, sample_weight=s_tr) for s in range(seeds)]
        m3 = [_lgb('l1', s).fit(X3(tr, cats, b_tr), (tr.OI.values - b_tr) / s_tr, sample_weight=s_tr) for s in range(seeds)]
        p1 = lambda d, sc: np.maximum(0, np.mean([q.predict(X3(d, cats)) for q in m1], 0) * sc)
        p3 = lambda d, b, sc: np.maximum(0, b + np.mean([q.predict(X3(d, cats, b)) for q in m3], 0) * sc)
        rows.loc[te, 'P1'] = p1(X_te, s_te); rows.loc[te, 'P2'] = b_te; rows.loc[te, 'P3'] = p3(X_te, b_te, s_te)
        # classifier: will OI beat HQ ORIG? (rows with an ORIG only)
        trc = tr[tr.F_orig > 0]; bc = nnls_pred(coef, trc)
        clf = [_lgb('binary', s).fit(X3(trc, cats, bc), (trc.OI > trc.F_orig).astype(int), sample_weight=np.sqrt(scale_of(trc))) for s in range(seeds)]
        rows.loc[te, 'prob_up'] = np.mean([q.predict_proba(X3(X_te, cats, b_te))[:, 1] for q in clf], 0)
        # buffer size estimator: quantile of OI given the same inputs
        for a in CFG3['alphas']:
            q = _lgb('quantile', 0, alpha=a).fit(X3(tr, cats, b_tr), tr.OI.values / s_tr, sample_weight=s_tr)
            rows.loc[te, f'Q{int(a*100)}'] = np.maximum(0, q.predict(X3(X_te, cats, b_te)) * s_te)
        # fit check on Serang training rows
        srg = tr.mill == 'SRG'
        tr_s = tr[srg]
        fit.append(dict(month=str(m), n_train=len(tr), n_train_srg=int(srg.sum()),
                        train_acc_M1=acc(p1(tr_s, s_tr[srg.values]), tr_s.OI), train_acc_M3=acc(p3(tr_s, b_tr[srg.values], s_tr[srg.values]), tr_s.OI),
                        test_acc_M1=acc(rows.loc[te, 'P1'], rows.loc[te, 'OI']), test_acc_M3=acc(rows.loc[te, 'P3'], rows.loc[te, 'OI']),
                        test_acc_M0=acc(rows.loc[te, 'P0'], rows.loc[te, 'OI'])))
        # per-segment gap for M3
        for sg, gg in tr_s.groupby('segment'):
            ix = gg.index; pos = np.where(tr.index.isin(ix))[0]
            fit[-1][f'train_{sg}'] = acc(p3(gg, b_tr[pos], s_tr[pos]), gg.OI)
        for sg, gg in rows.loc[te].groupby('segment'):
            fit[-1][f'test_{sg}'] = acc(gg.P3, gg.OI)
        log(f'  {m}: trained on {len(tr):,} rows ({int(srg.sum()):,} Serang)')
    rows = rows[rows.mill == 'SRG']
    return rows, pd.DataFrame(fit), pd.DataFrame(coefs), (m1, m3, cats)

# =========================================================== choose per segment (on the tuning window only)
def in_window(df, a, b): return (df.month >= pd.Period(CFG3[a], 'M')) & (df.month <= pd.Period(CFG3[b], 'M'))

def choose_segments(rows):
    """Per segment, pick the order forecast on the tuning months only (Nov 25 - Aug 26), from a fixed menu:
    steady -> M0 / M1 / M3; jumpy -> M0 / M3 / blend w*M3 + (1-w)*HQ ORIG (w learned walk-forward, shrunk to 0.5);
    intermittent / tiny -> simple average (3-mo avg + HQ ORIG) / M0 / M3, buffer by the mill rule.
    A segment with < 150 tuning rows keeps M0."""
    rows = rows.copy()
    tune = in_window(rows, 'tune_start', 'tune_end')
    rows['P_simple'] = np.where(rows.F_orig > 0, 0.5 * rows.ma3 + 0.5 * rows.F_orig, rows.ma3)
    # blend weight for every month from earlier months only (jumpy rows)
    rows['blend_w'] = 0.5
    for m in sorted(rows.month.unique()):
        h = rows[(rows.segment == 'jumpy') & (rows.month < m) & (rows.F_orig > 0)]
        n = h.month.nunique()
        if n == 0: continue
        grid = np.linspace(0, 1, 11)
        errs = [np.abs(w * h.P3 + (1 - w) * h.F_orig - h.OI).sum() for w in grid]
        k = n / (n + CFG3['blend_shrink_k'])
        rows.loc[rows.month == m, 'blend_w'] = k * grid[int(np.argmin(errs))] + (1 - k) * 0.5
    rows['P_blend'] = np.where(rows.F_orig > 0, rows.blend_w * rows.P3 + (1 - rows.blend_w) * rows.F_orig, rows.P3)
    menu = {'steady': ['P0', 'P1', 'P3'], 'jumpy': ['P0', 'P3', 'P_blend'], 'intermittent / tiny': ['P_simple', 'P0', 'P3']}
    names = {'P0': 'M0', 'P1': 'M1', 'P3': 'M3', 'P_blend': 'blend M3 + HQ ORIG', 'P_simple': 'simple average'}
    choice, rows['P'] = {}, np.nan
    for sg, g in rows.groupby('segment'):
        tg = g[tune[g.index]]
        cand = {names[k]: acc(tg[k], tg.OI) for k in ['P0', 'P1', 'P3', 'P_blend', 'P_simple']}
        if len(tg) < CFG3['min_group_rows']:
            best = 'P0'; why = f'M0 ({len(tg)} tuning rows < {CFG3["min_group_rows"]})'
        else:
            best = max(menu[sg], key=lambda k: acc(tg[k], tg.OI)); why = names[best]
        rows.loc[g.index, 'P'] = g[best]
        choice[sg] = dict(method=why, tuning_rows=len(tg), **cand)
    return rows, pd.DataFrame(choice).T

# =========================================================== buffer: who (classifier) x how much (quantile)
def pick_threshold(rows):
    """Lowest probability cut-off whose precision on the tuning months is >= 60% (max catch rate)."""
    tg = rows[in_window(rows, 'tune_start', 'tune_end') & (rows.F_orig > 0)]
    y = (tg.OI > tg.F_orig).values; best = (0.5, np.nan, np.nan)
    for c in np.arange(0.20, 0.81, 0.01):
        call = tg.prob_up.values >= c
        if call.sum() < 30: continue
        p, r = y[call].mean(), y[call].sum() / y.sum()
        if p >= CFG3['min_precision']: return (round(float(c), 2), p, r)
    return best

def shape_buffer(raw, df):
    B = np.where(raw > 0, np.maximum(raw, CFG['b_min']), 0)
    B = np.minimum(B, CFG['b_cap_share'] * df.F_orig.values)
    return np.where(df.phase_out.values, 0, B)

def level_at(df, u):
    """Quantile level at continuous position u on the alpha grid; past the ends, stretch by 25% per step."""
    cols = [f'Q{int(a*100)}' for a in CFG3['alphas']]; K = len(cols)
    Q = df[cols].values
    if u <= 0: return Q[:, 0] * max(0, 1 + 0.25 * u)
    if u >= K - 1: return Q[:, -1] * (1 + 0.25 * (u - K + 1))
    i = int(np.floor(u)); f = u - i
    return Q[:, i] * (1 - f) + Q[:, i + 1] * f

def buffers(rows, thr, alpha_free, use_gate=True, inter_mill=True):
    rows = rows.copy()
    F = rows.F_orig
    rows['B_mill'] = mill_rule(F)
    rows['Bstar'] = np.maximum(0, rows.OI - F)
    gate = (rows.prob_up >= thr).values if use_gate else np.ones(len(rows), bool)
    rows['who'] = gate
    inter = (rows.segment == 'intermittent / tiny').values & inter_mill
    u_free = CFG3['alphas'].index(alpha_free)
    raw = np.maximum(0, level_at(rows, u_free) - F.values) * gate
    rows['B_q'] = np.where(inter, rows.B_mill, shape_buffer(raw, rows))
    # keep my total per machine group: move along the alpha grid until the group total = mill total
    out = pd.Series(0.0, index=rows.index)
    for (m, g), d in rows.groupby(['month', 'machine']):
        target = d.B_mill.sum(); di = (d.segment == 'intermittent / tiny').values & inter_mill
        if target <= 0: out[d.index] = d.B_mill; continue
        fixed = d.B_mill.values * di; gd = d.who.values
        f = lambda u: np.where(di, fixed, shape_buffer(np.maximum(0, level_at(d, u) - d.F_orig.values) * gd, d))
        lo, hi = -4.0, len(CFG3['alphas']) + 12.0
        for _ in range(50):
            mid = (lo + hi) / 2
            if f(mid).sum() < target: lo = mid
            else: hi = mid
        out[d.index] = f(hi)
    rows['B_q_keep'] = out
    return rows

def s_rule_buffer(rows):
    """v2's rule (S = 2nd-largest upward miss), restated on F = HQ ORIG, with the same P, for comparison."""
    r = rows.copy(); r['F'] = r.F_orig; r['P0'] = r.P; r['P1'] = r.P
    r = choose_and_buffer(r)[0]
    return r.B, r.B_keep_s

# =========================================================== metrics
def side_metrics(P, df):
    """Target 2: does the forecast fall on the same side of HQ ORIG as the actual order? (rows with an ORIG and OI != ORIG)"""
    m = (df.F_orig > 0) & (df.OI != df.F_orig)
    d = df[m]; p = np.asarray(P, float)[m.values]
    up_true = (d.OI > d.F_orig).values; up_call = p > d.F_orig.values
    return dict(side_acc=(up_call == up_true).mean(), blind=(~up_true).mean(),
                too_low_precision=up_true[up_call].mean() if up_call.any() else np.nan,
                catch=up_call[up_true].mean() if up_true.any() else np.nan, n=len(d))

def who_howmuch(B, df):
    y, F = df.OI.values, df.F_orig.values; B = np.asarray(B, float); Bs = np.maximum(0, y - F); n = df.month.nunique()
    return dict(short_missed_sku=np.where(B <= 0, Bs, 0).sum() / n, short_too_small=np.where(B > 0, np.maximum(0, Bs - B), 0).sum() / n,
                excess_wrong_sku=np.where(Bs <= 0, B, 0).sum() / n, excess_too_big=np.where(Bs > 0, np.maximum(0, B - Bs), 0).sum() / n)

def buffer_stats3(B, df):
    y, F = df.OI.values, df.F_orig.values; B = np.asarray(B, float); Bs = np.maximum(0, y - F)
    n = df.month.nunique(); plan = F + B; pos = y > 0
    r = dict(buffer=B.sum() / n, short=np.maximum(0, Bs - B).sum() / n, excess=np.maximum(0, B - Bs).sum() / n,
             vol_cov=np.minimum(y, plan).sum() / y.sum(), sku_cov=(y[pos] <= plan[pos] + 1e-9).mean(),
             used=np.minimum(B, Bs).sum() / B.sum() if B.sum() else np.nan)
    r.update(who_howmuch(B, df)); return r

BUFS = [('mill', 'B_mill'), ('srule', 'B_S'), ('srule_keep', 'B_S_keep'), ('quant', 'B_q'), ('quant_keep', 'B_q_keep')]

def score3(df):
    r = dict(n_months=df.month.nunique(), OI=df.OI.sum() / df.month.nunique(),
             acc_hq_orig=acc(df.F_orig, df.OI), acc_hq_rev=acc(df.F, df.OI),
             acc_M0=acc(df.P0, df.OI), acc_M1=acc(df.P1, df.OI), acc_M2=acc(df.P2, df.OI), acc_M3=acc(df.P3, df.OI),
             acc_P=acc(df.P, df.OI), bias_P=df.P.sum() / df.OI.sum() - 1, bias_hq_orig=df.F_orig.sum() / df.OI.sum() - 1,
             old_dir_vs_last_month=direction(df.P, df))
    for k in ['P0', 'P1', 'P3', 'P']:
        r.update({f'{k}_{a}': b for a, b in side_metrics(df[k], df).items()})
    for tag, col in BUFS:
        if col in df: r.update({f'{tag}_{k}': v for k, v in buffer_stats3(df[col], df).items()})
    return r

def classifier_metrics(df, thr):
    d = df[df.F_orig > 0]; y = (d.OI > d.F_orig).values; call = d.prob_up.values >= thr
    return dict(threshold=thr, precision=y[call].mean() if call.any() else np.nan, catch=call[y].mean() if y.any() else np.nan,
                side_acc=((d.prob_up.values >= 0.5) == y)[d.OI.values != d.F_orig.values].mean())

def calibration(df):
    out = []
    for a in CFG3['alphas']:
        q = df[f'Q{int(a*100)}']
        out.append(dict(alpha=a, share_of_OI_below=(df.OI <= q).mean(), volume_share_below=np.minimum(df.OI, q).sum() / df.OI.sum()))
    return pd.DataFrame(out)

# =========================================================== decisions on the tuning window, then one holdout score
def finalize(wf_by_mode):
    """wf_by_mode: {'Serang only': rows, 'All mills': rows} from walk_forward3. Every choice below uses Nov 25 - Aug 26 only."""
    dec, cand = {}, {}
    for mode, rows in wf_by_mode.items():
        rows = rows[rows.month >= pd.Period(CFG['test_start'], 'M')]
        seg, choice = choose_segments(rows)
        tune = in_window(seg, 'tune_start', 'tune_end')
        cand[mode] = dict(rows=seg, choice=choice,
                          acc_M3=acc(seg.P3[tune], seg.OI[tune]), acc_seg=acc(seg.P[tune], seg.OI[tune]))
    # 8. all mills vs Serang only, 7. segmentation, and which model: best tuning accuracy wins
    names = {'P1': 'M1', 'P2': 'M2', 'P3': 'M3', 'M4': 'M4', 'M5': 'M5', 'M6': 'M6', 'M7': 'M7', 'M8': 'M8', 'M9': 'M9', 'P_seg': 'M3 segmented'}
    opts = []
    for m, c in cand.items():
        r = c['rows']; r['P_seg'] = r.P; tn = in_window(r, 'tune_start', 'tune_end')
        for col in names:
            if col in r and r[col].notna().all():
                opts.append((m, names[col], col, acc(r[col][tn], r.OI[tn])))
    mode, mname, col, _ = max(opts, key=lambda o: o[3])
    use_seg = col == 'P_seg'
    rows = cand[mode]['rows'].copy()
    rows['P'] = rows[col]
    dec['model'], dec['model_col'] = mname, col
    opts = [(o[0], o[1], o[3]) for o in opts]
    dec.update(training=mode, segmentation=use_seg, options=pd.DataFrame(opts, columns=['training', 'model', 'tuning_acc']).sort_values('tuning_acc', ascending=False),
               seg_choice=cand[mode]['choice'])
    tune = in_window(rows, 'tune_start', 'tune_end')
    # classifier threshold (precision >= 60% on tuning)
    thr, p, c = pick_threshold(rows); dec['threshold'] = thr
    # 5. buffer size estimator: leanest (gate, intermittent rule, alpha) whose tuning coverage is not below the mill rule's
    mill = buffer_stats3(mill_rule(rows.F_orig[tune]), rows[tune])
    grid = []
    for gate in (False, True):
        for im in (True, False):
            for a in CFG3['alphas']:
                b = buffers(rows, thr, a, gate, im); s = buffer_stats3(b.B_q[tune], b[tune]); k = buffer_stats3(b.B_q_keep[tune], b[tune])
                grid.append(dict(gate=gate, inter_mill=im, alpha=a, buffer=s['buffer'], short=s['short'], excess=s['excess'],
                                 vol_cov=s['vol_cov'], sku_cov=s['sku_cov'], keep_short=k['short'],
                                 passes=s['vol_cov'] >= mill['vol_cov'] and s['sku_cov'] >= mill['sku_cov']))
    grid = pd.DataFrame(grid); dec['buffer_grid'] = grid
    ok = grid[grid.passes]
    pick = (ok.sort_values('buffer').iloc[0] if len(ok) else grid.sort_values('vol_cov').iloc[-1])
    dec.update(alpha=pick.alpha, gate=bool(pick.gate), inter_mill=bool(pick.inter_mill))
    rows = buffers(rows, thr, pick.alpha, bool(pick.gate), bool(pick.inter_mill))
    rows['B_S'], rows['B_S_keep'] = s_rule_buffer(rows)
    # keep my total: whichever of (quantile walk along alpha, extra margin on S) gives the lower tuning short
    ks = {'quantile': buffer_stats3(rows.B_q_keep[tune], rows[tune])['short'], 'S rule + extra margin': buffer_stats3(rows.B_S_keep[tune], rows[tune])['short']}
    dec['keep_method'] = min(ks, key=ks.get); dec['keep_tuning_short'] = ks
    rows['B_keep'] = rows.B_S_keep if dec['keep_method'] != 'quantile' else rows.B_q_keep
    r0 = rows.copy(); r0['P'] = r0.P0
    rows['B_keep_M0'] = s_rule_buffer(r0)[1]                  # target 3a: the simple estimate's keep-my-total cut
    d = rows.B_q - rows.B_mill; band = np.maximum(CFG['signal_band'] * rows.B_mill, CFG['signal_min_ctn'])
    rows['signal'] = np.where(d > band, 'Add', np.where(d < -band, 'Lower', 'Keep'))
    return rows, dec

def windows(rows):
    return {'Tuning Nov 25-Aug 26': in_window(rows, 'tune_start', 'tune_end'),
            'Holdout Sep-Nov 26 (untouched)': in_window(rows, 'hold_start', 'hold_end'),
            'All 13 months': rows.month >= pd.Period(CFG['test_start'], 'M')}

BUFS = [('mill', 'B_mill'), ('srule', 'B_S'), ('srule_keep', 'B_S_keep'), ('quant', 'B_q'), ('quant_keep', 'B_q_keep'), ('keep', 'B_keep'), ('keepM0', 'B_keep_M0')]

def scorecard3(rows, dec, fit, gap=None):
    T = CFG3['targets']; W = windows(rows); S = {k: score3(rows[m]) for k, m in W.items()}
    C = {k: classifier_metrics(rows[m], dec['threshold']) for k, m in W.items()}
    gap = (fit.train_acc_M3 - fit.test_acc_M3).mean() if gap is None else gap
    f = lambda k, fmt='{:.1%}': ' | '.join(fmt.format(S[w][k]) for w in W)
    fc = lambda k: ' | '.join(f'{C[w][k]:.1%}' for w in W)
    yes = lambda v: '✅' if v else '❌'
    H = S['Holdout Sep-Nov 26 (untouched)']; A = S['All 13 months']
    out = [
        ('Order forecast used', '', f"{dec['model']}, trained on {dec['training'].lower()}", '', ''),
        ('1. Accuracy, HQ ORIG', f('acc_hq_orig'), '', '', ''),
        ('1. Accuracy, M0 (with ORIG)', f('acc_M0'), '', '', ''),
        (f"1. Accuracy, model P ({dec['model']})", f('acc_P'), f"M1 {f('acc_M1')}", f"≥ M0 {T['m0_orig']:.1%} and ≥ HQ ORIG + 5 ({T['hq_orig_plus5']:.1%})",
         yes(A['acc_P'] >= T['m0_orig'] and A['acc_P'] >= T['hq_orig_plus5'] and H['acc_P'] >= H['acc_hq_orig'] + .05)),
        ('   reference only: HQ REV (not known at plan time)', f('acc_hq_rev'), '', '', ''),
        ('2. Side of HQ ORIG: blind "HQ too high"', f('P_blind'), '', '', ''),
        ('2. Side of HQ ORIG: model', f('P_side_acc'), '', f"≥ {T['dir_target']:.1%}", yes(A['P_side_acc'] >= T['dir_target'] and H['P_side_acc'] > H['P_blind'])),
        ('2. "Too low" call precision (model above ORIG)', f('P_too_low_precision'), '', '≥ 60%', yes(A['P_too_low_precision'] >= .6)),
        ('2. Catch rate (model above ORIG)', f('P_catch'), '', 'higher', ''),
        ('2. Classifier precision / catch', fc('precision') + '  /  ' + fc('catch'), f"cut-off {dec['threshold']:.2f}", 'precision ≥ 60%, catch > model', ''),
        ('Renamed: direction vs last month (old metric)', f('old_dir_vs_last_month'), '', 'info', ''),
        ('3. Buffer, mill rule on ORIG (ctn/mo)', f('mill_buffer', '{:,.0f}'), '', '', ''),
        ('3. Buffer, lean (quantile) (ctn/mo)', f('quant_buffer', '{:,.0f}'), f"alpha {dec['alpha']}", 'lower', yes(H['quant_buffer'] < H['mill_buffer'])),
        ('3a. Short: mill rule', f('mill_short', '{:,.0f}'), '', '', ''),
        ('3a. Short: lean (quantile)', f('quant_short', '{:,.0f}'), '', 'lower', yes(H['quant_short'] < H['mill_short'])),
        ('3a. Short: keep my total, simple estimate M0', f('keepM0_short', '{:,.0f}'), f"{A['keepM0_short']/A['mill_short']-1:+.0%} vs mill (13 months)", '', ''),
        ('3a. Short: keep my total, model', f('keep_short', '{:,.0f}'), f"{A['keep_short']/A['mill_short']-1:+.0%} vs mill (13 months), {dec['keep_method']}",
         'beat M0\'s cut; stretch −35%', yes(A['keep_short'] < A['keepM0_short'] and H['keep_short'] < H['keepM0_short'])),
        ('3b. Excess: mill rule', f('mill_excess', '{:,.0f}'), '', '', ''),
        ('3b. Excess: lean (quantile)', f('quant_excess', '{:,.0f}'), '', 'lower', yes(H['quant_excess'] < H['mill_excess'])),
        ('3b. Excess: keep my total', f('keep_excess', '{:,.0f}'), '', 'lower', yes(H['keep_excess'] < H['mill_excess'])),
        ('Guardrail volume coverage: mill / lean / keep', f('mill_vol_cov') + '  /  ' + f('quant_vol_cov') + '  /  ' + f('keep_vol_cov'), '', '≥ mill rule', yes(H['quant_vol_cov'] >= H['mill_vol_cov'] - 1e-9 and H['keep_vol_cov'] >= H['mill_vol_cov'] - 1e-9)),
        ('Guardrail SKU coverage: mill / lean / keep', f('mill_sku_cov') + '  /  ' + f('quant_sku_cov') + '  /  ' + f('keep_sku_cov'), '', '≥ mill rule', yes(H['quant_sku_cov'] >= H['mill_sku_cov'] - 1e-9 and H['keep_sku_cov'] >= H['mill_sku_cov'] - 1e-9)),
        ('Bias of P', f('bias_P', '{:+.1%}'), f"HQ ORIG {f('bias_hq_orig', '{:+.1%}')}", '±5%', yes(abs(A['bias_P']) <= .05)),
        (f"Fit check: overfit (train − test, {dec['model']})", '', f'{gap:+.1%} pts', '< 10 pts', yes(gap < .10)),
        (f"Fit check: underfit ({dec['model']} beats M0)", f('acc_P') + '  vs  ' + f('acc_M0'), '', 'beats M0', yes(A['acc_P'] > A['acc_M0'])),
    ]
    return pd.DataFrame(out, columns=['Check', 'Tuning | Holdout | All 13 months', 'Note', 'Target', 'Pass (holdout / all)']), S, C

def who_howmuch_table(S, window='Holdout Sep-Nov 26 (untouched)'):
    s = S[window]; out = []
    for tag, name in [('mill', 'Mill rule on ORIG'), ('quant', 'Lean (quantile)'), ('keep', 'Keep my total'), ('srule', 'S rule (v2) on ORIG')]:
        out.append(dict(buffer=name, total=s[f'{tag}_buffer'], short=s[f'{tag}_short'], short_wrong_sku=s[f'{tag}_short_missed_sku'],
                        short_too_small=s[f'{tag}_short_too_small'], excess=s[f'{tag}_excess'],
                        excess_wrong_sku=s[f'{tag}_excess_wrong_sku'], excess_too_big=s[f'{tag}_excess_too_big']))
    return pd.DataFrame(out).set_index('buffer')

def segment_gaps(fit):
    cols = [c[6:] for c in fit.columns if c.startswith('train_') and c[6:] not in ('acc_M1', 'acc_M3')]
    return pd.DataFrame({sg: dict(train=fit[f'train_{sg}'].mean(), test=fit[f'test_{sg}'].mean(),
                                  gap=fit[f'train_{sg}'].mean() - fit[f'test_{sg}'].mean()) for sg in cols if f'test_{sg}' in fit}).T

# =========================================================== more models: a simple formula as the base + an ML correction
EXTRA_MODELS = {
    'M4': 'M0 + ridge regression correction (linear ML)',
    'M5': 'M2 (learned weights) + random forest correction',
    'M6': 'M0 + extra-trees correction',
    'M7': 'M2 + k-nearest-neighbours correction (similar SKU-months)',
    'M8': 'M2 + small neural network correction (1 hidden layer)',
    'M9': 'Stacked blend: weights over M0-M8 that minimise absolute error on earlier months only',
}

def _sk_matrix(df, cols_cat):
    s = scale_of(df)
    x = df[NUM3].astype(float).copy()
    for c in REL3: x[c] = x[c] / s
    x = x.fillna(0).clip(-20, 20)
    d = pd.get_dummies(df[['mill', 'cat', 'segment']].fillna('NA').astype(str)).reindex(columns=cols_cat, fill_value=0)
    return np.hstack([x.values, d.values.astype(float)])

def _lad_weights(P, y):
    """Non-negative weights summing to 1 that minimise sum |P w - y| (the accuracy measure itself), via a linear program."""
    from scipy.optimize import linprog
    n, k = P.shape
    c = np.r_[np.zeros(k), np.ones(n)]
    A = np.block([[P, -np.eye(n)], [-P, -np.eye(n)]]); b = np.r_[y, -y]
    res = linprog(c, A_ub=A, b_ub=b, A_eq=np.r_[np.ones(k), np.zeros(n)][None, :], b_eq=[1.0],
                  bounds=[(0, None)] * (k + n), method='highs')
    return res.x[:k] if res.success else np.full(k, 1 / k)

def walk_forward_extra(t, train_mask, rows_wf, log=print):
    """Same walk-forward as walk_forward3 for M4-M8 (base + ML correction on (OI - base) / scale, weighted by scale),
    then M9 = non-negative weights over all model outputs, learned on earlier test months only."""
    from sklearn.linear_model import Ridge
    from sklearn.ensemble import RandomForestRegressor, ExtraTreesRegressor
    from sklearn.neighbors import KNeighborsRegressor
    from sklearn.neural_network import MLPRegressor
    from sklearn.preprocessing import StandardScaler
    from scipy.optimize import nnls
    rows = t[t.present & (t.month > t.month.min())].copy()
    cols_cat = pd.get_dummies(t[['mill', 'cat', 'segment']].fillna('NA').astype(str)).columns
    out = rows_wf.copy()
    for k in ['M4', 'M5', 'M6', 'M7', 'M8']: out[k] = np.nan
    fit = []
    trm = train_mask.reindex(rows.index).fillna(False).values
    tests = sorted(out.month.unique())
    for m in tests:
        tr = rows[(rows.month < m) & trm]; te = rows[(rows.month == m) & (rows.mill == 'SRG')]
        s_tr, s_te = scale_of(tr), scale_of(te)
        Xtr, Xte = _sk_matrix(tr, cols_cat), _sk_matrix(te, cols_cat)
        sc = StandardScaler().fit(Xtr); Ztr, Zte = sc.transform(Xtr), sc.transform(Xte)
        coef = fit_nnls(tr)
        base = {'M0': (tr.p0.values, te.p0.values), 'M2': (nnls_pred(coef, tr), nnls_pred(coef, te))}
        spec = {
            'M4': ('M0', lambda: Ridge(alpha=30.0), True),
            'M5': ('M2', lambda: RandomForestRegressor(n_estimators=150, max_depth=5, min_samples_leaf=50, max_features=0.5, random_state=0, n_jobs=1), False),
            'M6': ('M0', lambda: ExtraTreesRegressor(n_estimators=150, max_depth=5, min_samples_leaf=50, max_features=0.5, random_state=0, n_jobs=1), False),
            'M7': ('M2', lambda: KNeighborsRegressor(n_neighbors=50, weights='distance'), True),
            'M8': ('M2', lambda: MLPRegressor(hidden_layer_sizes=(16,), alpha=1.0, learning_rate_init=0.003, max_iter=400,
                                             early_stopping=True, random_state=0), True),
        }
        rec = dict(month=str(m))
        srg = (tr.mill == 'SRG').values
        for k, (b, mk, scaled) in spec.items():
            b_tr, b_te = base[b]
            y = np.clip((tr.OI.values - b_tr) / s_tr, -5, 5)
            A, B = (Ztr, Zte) if scaled else (Xtr, Xte)
            mdl = mk()
            if k in ('M7', 'M8'): mdl.fit(A, y)                       # no sample weights in these two
            else: mdl.fit(A, y, sample_weight=s_tr)
            p_te = np.maximum(0, b_te + mdl.predict(B) * s_te)
            p_tr = np.maximum(0, b_tr + mdl.predict(A) * s_tr)
            out.loc[te.index, k] = p_te
            rec[f'train_{k}'] = acc(p_tr[srg], tr.OI.values[srg]); rec[f'test_{k}'] = acc(p_te, te.OI)
        fit.append(rec)
        log(f'  {m}: M4-M8 trained on {len(tr):,} rows')
    # M9: stacked blend, weights from earlier test months only (first 3 months: average of M2 and M3)
    models = ['P0', 'P1', 'P2', 'P3', 'M4', 'M5', 'M6', 'M7', 'M8']
    out['M9'] = np.nan; wlog = []
    for i, m in enumerate(tests):
        te = out.month == m
        h = out[out.month < m]
        if h.month.nunique() < 3:
            out.loc[te, 'M9'] = 0.5 * out.loc[te, 'P2'] + 0.5 * out.loc[te, 'P3']; continue
        cw = _lad_weights(h[models].values, h.OI.values)
        out.loc[te, 'M9'] = out.loc[te, models].values @ cw
        wlog.append(dict(month=str(m), **dict(zip(models, cw.round(3)))))
    return out, pd.DataFrame(fit), pd.DataFrame(wlog)

ALL_MODELS = [('P0', 'M0', 'Simple formula: ½ 3-mo average + ½ HQ ORIG × ratio'), ('P1', 'M1', 'LightGBM on all inputs'),
              ('P2', 'M2', 'Learned weights (NNLS) on the M0 building blocks'), ('P3', 'M3', 'M2 + LightGBM correction'),
              ('M4', 'M4', EXTRA_MODELS['M4']), ('M5', 'M5', EXTRA_MODELS['M5']), ('M6', 'M6', EXTRA_MODELS['M6']),
              ('M7', 'M7', EXTRA_MODELS['M7']), ('M8', 'M8', EXTRA_MODELS['M8']), ('M9', 'M9', EXTRA_MODELS['M9'])]

def model_table(rows, fit3, fit_extra):
    W = windows(rows); out = []
    for col, name, what in [('F_orig', 'HQ ORIG', 'HQ forecast at plan time')] + ALL_MODELS:
        r = dict(model=name, what=what)
        for w, mk in W.items():
            d = rows[mk]; r[w] = acc(d[col], d.OI)
        d = rows[W['All 13 months']]
        r['side_of_ORIG'] = side_metrics(d[col], d)['side_acc'] if col != 'F_orig' else np.nan
        r['bias'] = d[col].sum() / d.OI.sum() - 1
        tr_col = {'P1': 'train_acc_M1', 'P3': 'train_acc_M3'}.get(col)
        if tr_col: r['train_test_gap'] = (fit3[tr_col] - fit3['test_acc_' + tr_col[-2:]]).mean()
        elif col in ('M4', 'M5', 'M6', 'M7', 'M8'): r['train_test_gap'] = (fit_extra[f'train_{col}'] - fit_extra[f'test_{col}']).mean()
        r['months_beating_M0'] = int(sum(acc(g[col], g.OI) > acc(g.P0, g.OI) for _, g in rows[W['All 13 months']].groupby('month'))) if col not in ('F_orig', 'P0') else np.nan
        out.append(r)
    return pd.DataFrame(out).set_index('model')

# =========================================================== buffer models: other classifiers ("who") and sizers ("how much")
def walk_forward_buffer(t, train_mask, rows, log=print):
    """Walk-forward, all mills in training, Serang scored. Adds:
    prob_lr (logistic regression), prob_rf (random forest), prob_avg (average of LightGBM, LR, RF) for 'OI > HQ ORIG',
    and quantile random forest levels qrf80 / qrf90 / qrf95 of order in. Also train vs test AUC per classifier."""
    from sklearn.linear_model import LogisticRegression
    from sklearn.ensemble import RandomForestClassifier
    from sklearn.preprocessing import StandardScaler
    from sklearn.metrics import roc_auc_score
    from quantile_forest import RandomForestQuantileRegressor
    base_rows = t[t.present & (t.month > t.month.min())].copy()
    cols_cat = pd.get_dummies(t[['mill', 'cat', 'segment']].fillna('NA').astype(str)).columns
    out = rows.copy()
    for c in ['prob_lr', 'prob_rf', 'qrf80', 'qrf90', 'qrf95']: out[c] = np.nan
    trm = train_mask.reindex(base_rows.index).fillna(False).values
    fit = []
    for m in sorted(out.month.unique()):
        tr = base_rows[(base_rows.month < m) & trm]; te = base_rows[(base_rows.month == m) & (base_rows.mill == 'SRG')]
        te = te.loc[te.index.intersection(out.index)]
        coef = fit_nnls(tr)
        add = lambda d: np.c_[_sk_matrix(d, cols_cat), nnls_pred(coef, d) / scale_of(d)]
        trc = tr[tr.F_orig > 0]; y = (trc.OI > trc.F_orig).astype(int).values
        Xc, Xte = add(trc), add(te)
        sc = StandardScaler().fit(Xc)
        lr = LogisticRegression(C=0.1, max_iter=2000).fit(sc.transform(Xc), y)
        rf = RandomForestClassifier(n_estimators=200, max_depth=6, min_samples_leaf=50, max_features=0.5, random_state=0, n_jobs=2).fit(Xc, y)
        out.loc[te.index, 'prob_lr'] = lr.predict_proba(sc.transform(Xte))[:, 1]
        out.loc[te.index, 'prob_rf'] = rf.predict_proba(Xte)[:, 1]
        s_tr, s_te = scale_of(tr), scale_of(te)
        qrf = RandomForestQuantileRegressor(n_estimators=200, max_depth=8, min_samples_leaf=30, max_features=0.5, random_state=0, n_jobs=2)
        qrf.fit(add(tr), tr.OI.values / s_tr)
        q = qrf.predict(add(te), quantiles=[0.8, 0.9, 0.95])
        for j, a in enumerate([80, 90, 95]): out.loc[te.index, f'qrf{a}'] = np.maximum(0, q[:, j] * s_te)
        srg = (trc.mill == 'SRG').values; yt = (te.OI > te.F_orig).values; tm = (te.F_orig > 0).values
        rec = dict(month=str(m))
        for nm, p_tr, p_te in [('lr', lr.predict_proba(sc.transform(Xc))[:, 1], out.loc[te.index, 'prob_lr'].values),
                               ('rf', rf.predict_proba(Xc)[:, 1], out.loc[te.index, 'prob_rf'].values)]:
            rec[f'train_auc_{nm}'] = roc_auc_score(y[srg], p_tr[srg]); rec[f'test_auc_{nm}'] = roc_auc_score(yt[tm], p_te[tm])
        rec['test_auc_lgb'] = roc_auc_score(yt[tm], out.loc[te.index, 'prob_up'].values[tm])
        qt = qrf.predict(add(tr[tr.mill == 'SRG']), quantiles=[0.9])
        rec['qrf90_cover_train'] = (tr[tr.mill == 'SRG'].OI.values / scale_of(tr[tr.mill == 'SRG']) <= qt).mean()
        rec['qrf90_cover_test'] = (te.OI.values <= out.loc[te.index, 'qrf90'].values).mean()
        fit.append(rec); log(f'  {m}: buffer models trained')
    out['prob_avg'] = out[['prob_up', 'prob_lr', 'prob_rf']].mean(axis=1)
    return out, pd.DataFrame(fit)

def keep_total_ranked(rows, prob_col, hi_col, mid_col):
    """Keep my total, shared out by expected shortfall: score = P(OI > ORIG) x max(0, mid level - ORIG).
    In each machine group, SKUs are filled in score order with B = max(0, high level - ORIG) (min 100, cap 50% ORIG,
    0 for phase-out) until the group's mill total is spent; any budget left is spread pro rata up to the cap."""
    out = pd.Series(0.0, index=rows.index)
    for (m, g), d in rows.groupby(['month', 'machine']):
        target = d.B_mill.sum()
        if target <= 0: continue
        F = d.F_orig.values; cap = np.where(d.phase_out.values, 0, CFG['b_cap_share'] * F)
        want = np.minimum(np.maximum(0, d[hi_col].values - F), cap)
        want = np.where((want > 0) & (want < CFG['b_min']), np.minimum(CFG['b_min'], cap), want)
        score = d[prob_col].fillna(0).values * np.maximum(0, d[mid_col].values - F)
        order = np.argsort(-score); B = np.zeros(len(d)); left = target
        for i in order:
            if left <= 0 or score[i] <= 0: break
            B[i] = min(want[i], left); left -= B[i]
        if left > 0:                                   # spread the rest pro rata to score, up to the cap
            room = cap - B; w = np.where(room > 0, score + 1e-9 * (F > 0), 0)
            for _ in range(5):
                if left <= 1 or w.sum() <= 0: break
                add = np.minimum(room, left * w / w.sum()); B += add; left -= add.sum(); room = cap - B; w = np.where(room > 1e-6, w, 0)
        out[d.index] = B
    return out

def buffer_model_table(rows, fitb):
    """Every buffer option at the same total (keep my total), plus the two benchmarks, on tuning / untouched / all."""
    opts = {'Mill rule on ORIG (baseline)': 'B_mill', 'Safety margin S, keep my total (to beat)': 'B_keep_S9'}
    for pc, pn in [('prob_up', 'LightGBM'), ('prob_lr', 'logistic regression'), ('prob_rf', 'random forest'), ('prob_avg', 'average of the three')]:
        for (hi, mid), sn in [(('Q95', 'Q90'), 'LightGBM quantiles'), (('qrf95', 'qrf90'), 'quantile random forest')]:
            col = f'B_rank_{pc}_{hi}'
            rows[col] = keep_total_ranked(rows, pc, hi, mid)
            opts[f'Ranked: {pn} classifier + {sn}'] = col
    W = windows(rows); out = []
    for name, col in opts.items():
        r = dict(option=name)
        for w, mk in W.items():
            s = buffer_stats3(rows.loc[mk, col], rows[mk]); tag = w.split(' ')[0]
            r[f'{tag} buffer'], r[f'{tag} short'], r[f'{tag} excess'] = s['buffer'], s['short'], s['excess']
            r[f'{tag} vol_cov'], r[f'{tag} sku_cov'] = s['vol_cov'], s['sku_cov']
        out.append(r)
    return pd.DataFrame(out).set_index('option'), opts

def classifier_table(rows, fitb, thr_rows=None):
    """Precision / catch at the cut-off that gives >= 60% precision on tuning, plus AUC and train-test gap."""
    out = []
    tune = in_window(rows, 'tune_start', 'tune_end'); hold = in_window(rows, 'hold_start', 'hold_end')
    for pc, pn, k in [('prob_up', 'LightGBM', 'lgb'), ('prob_lr', 'Logistic regression', 'lr'), ('prob_rf', 'Random forest', 'rf'), ('prob_avg', 'Average of the three', None)]:
        r = rows.copy(); r['prob_up_tmp'] = r[pc]
        d = r[tune & (r.F_orig > 0)]; y = (d.OI > d.F_orig).values; thr = 0.5
        for c in np.arange(0.2, 0.81, 0.01):
            call = d[pc].values >= c
            if call.sum() >= 30 and y[call].mean() >= CFG3['min_precision']: thr = c; break
        rec = dict(classifier=pn, cutoff=round(thr, 2))
        for w, mk in [('tuning', tune), ('untouched', hold)]:
            e = r[mk & (r.F_orig > 0)]; ye = (e.OI > e.F_orig).values; ce = e[pc].values >= thr
            rec[f'{w} precision'] = ye[ce].mean() if ce.any() else np.nan; rec[f'{w} catch'] = ce[ye].mean()
        if k in ('lr', 'rf'):
            rec['train AUC'] = fitb[f'train_auc_{k}'].mean(); rec['test AUC'] = fitb[f'test_auc_{k}'].mean()
        elif k == 'lgb':
            rec['test AUC'] = fitb['test_auc_lgb'].mean()
        out.append(rec)
    return pd.DataFrame(out).set_index('classifier')

def keep_total_margin_by_prob(rows, prob_col, pcol='M9'):
    """Safety margin S plus one extra margin per machine group, but the extra margin goes to each SKU in proportion to
    its classifier probability (w = prob / group average): B = max(0, P x (1 + S + lambda x w) - ORIG)."""
    r = rows.copy(); r['F'] = r.F_orig; r['P'] = r[pcol]; r['P0'] = r[pcol]; r['P1'] = r[pcol]
    r = choose_and_buffer(r)[0]
    out = pd.Series(0.0, index=rows.index)
    for (m, g), d in r.groupby(['month', 'machine']):
        target = d.B_mill.sum()
        if d.fallback.all() or target <= 0: out[d.index] = d.B_mill; continue
        live = ~(d.phase_out | d.fallback)
        P, S, F = d.P.values, d.S.values, d.F.values
        pr = rows.loc[d.index, prob_col].fillna(0).values; w = pr / pr.mean() if pr.mean() > 0 else np.ones(len(d))
        def b(lam):
            raw = np.maximum(0, P * np.maximum(0, 1 + S + lam * w) - F)
            raw = np.where(raw > 0, np.maximum(raw, CFG['b_min']), 0)
            return np.where(live, raw, 0)
        fixed = d.B_mill.where(d.fallback, 0).sum(); lo, hi = -5.0, 20.0
        for _ in range(60):
            mid = (lo + hi) / 2
            if b(mid).sum() + fixed < target: lo = mid
            else: hi = mid
        out[d.index] = np.where(d.fallback, d.B_mill, b(hi))
    return out

# =========================================================== v3.1: smaller buffer total per machine group
def keep_total_to_target(rows, target):
    """Safety margin S plus one extra margin per machine group (as keep_total_by_margin), but the group total is
    `target` (a per-row Series; the group's target is its sum) instead of the mill total."""
    out = pd.Series(0.0, index=rows.index)
    for (m, g), d in rows.groupby(['month', 'machine']):
        tgt = target[d.index].sum()
        live = ~(d.phase_out | d.fallback)
        if d.fallback.all() or tgt <= 0:
            out[d.index] = np.where(d.fallback, d.B_mill, 0) if tgt <= 0 else d.B_mill; continue
        P, S, F = d.P.values, d.S.values, d.F.values
        def b(lam):
            raw = np.maximum(0, P * np.maximum(0, 1 + S + lam) - F)
            raw = np.where(raw > 0, np.maximum(raw, CFG['b_min']), 0)
            return np.where(live, raw, 0)
        fixed = d.B_mill.where(d.fallback, 0).sum()
        lo, hi = -5.0, 20.0
        for _ in range(60):
            mid = (lo + hi) / 2
            if b(mid).sum() + fixed < tgt: lo = mid
            else: hi = mid
        out[d.index] = np.where(d.fallback, d.B_mill, b(hi))
    return out

LEAN_STEPS = [1.0, 0.9, 0.8, 0.7, 0.6]     # k = 0 (mill total), 1, 2, ... then floored at the lean total

def lean_total_buffers(rows, pcol='M9', qcol='Q95'):
    """Smaller total per machine group.
    Lean total L = sum over the group's SKUs of max(0, P95 - ORIG) (min 100, cap 50% ORIG, 0 phase-out).
    Total used T = max(L, (1 - 0.1k) x mill total) at phase-in step k; inside T the buffer is the safety margin S
    with one extra margin per group (M9's forecast). Returns rows with B_lean (T = L) and B_step{k}."""
    r = rows.copy(); r['F'] = r.F_orig; r['P'] = r[pcol]; r['P0'] = r[pcol]; r['P1'] = r[pcol]
    r = choose_and_buffer(r)[0]
    r['L_row'] = shape_buffer(np.maximum(0, r[qcol].values - r.F_orig.values), r)
    gk = [r.month, r.machine]
    L = r.groupby(gk).L_row.transform('sum'); Mt = r.groupby(gk).B_mill.transform('sum')
    share = (r.B_mill / Mt.replace(0, np.nan)).fillna(0)            # spread a group target over its rows
    out = pd.DataFrame(index=rows.index)
    out['L_total'] = L.reindex(out.index)
    out['B_lean'] = keep_total_to_target(r, share * L)
    for k, f in enumerate(LEAN_STEPS):
        T = np.maximum(L, f * Mt)
        out[f'B_step{k}'] = keep_total_to_target(r, share * T)
    return out

def guardrail_steps(rows, B_cols=None, window=3):
    """Phase-in with the guardrail, per machine group: start at k = 1 the first month, move one step a month,
    step back one if the group's SKU coverage over the last `window` months falls below the mill rule's."""
    B_cols = B_cols or [f'B_step{k}' for k in range(len(LEAN_STEPS))] + ['B_lean']
    y, F = rows.OI.values, rows.F_orig.values
    out = pd.Series(0.0, index=rows.index); kseen = []
    for g, d in rows.groupby('machine'):
        k, hist = 1, []
        for m in sorted(d.month.unique()):
            dm = d[d.month == m]; kk = min(k, len(B_cols) - 1)
            B = dm[B_cols[kk]].values; out[dm.index] = B
            pos = dm.OI.values > 0
            cov = (dm.OI.values[pos] <= (dm.F_orig.values + B)[pos] + 1e-9).sum()
            covm = (dm.OI.values[pos] <= (dm.F_orig.values + dm.B_mill.values)[pos] + 1e-9).sum()
            hist.append((cov, covm, pos.sum())); h = hist[-window:]
            ok = sum(a for a, _, _ in h) >= sum(b for _, b, _ in h)
            kseen.append(dict(machine=g, month=str(m), step=kk))
            k = kk + 1 if ok else max(1, kk - 1)
    return out, pd.DataFrame(kseen)

def lean_table(rows, lb, phased=None):
    """Smaller-total table: buffer, short, excess and coverage for each total, over all months and per window."""
    r = rows.join(lb)
    opts = [('Mill rule as it is (baseline)', r.B_mill), ('Keep my total: mill total, re-aimed by S', r.B_step0)]
    opts += [(f'Step {k}: max(lean, {int(f*100)}% of mill total)', r[f'B_step{k}']) for k, f in enumerate(LEAN_STEPS) if k > 0]
    opts += [('Lean total: sum of max(0, P95 - ORIG) in the group', r.B_lean)]
    if phased is not None: opts += [('Phased in from Nov 25, with guardrail', phased)]
    out = []
    for name, B in opts:
        rec = dict(option=name)
        for w, mk in windows(r).items():
            s_ = buffer_stats3(B[mk], r[mk]); tag = w.split(' ')[0]
            rec.update({f'{tag} buffer': s_['buffer'], f'{tag} short': s_['short'], f'{tag} excess': s_['excess'],
                        f'{tag} vol_cov': s_['vol_cov'], f'{tag} sku_cov': s_['sku_cov']})
        out.append(rec)
    return pd.DataFrame(out).set_index('option')
