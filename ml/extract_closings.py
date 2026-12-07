"""Extract extra columns from the SRG (CT) sheet of each monthly closing (.xls or .xlsx).

Output: one row per NOMAT per closing month with Article Code, Order In, INQ.Ord (SDD), SC Block,
Waiting Prod., Free Stock, Stock On Hand and OI W1-W5 + Total.
Usage: python extract_closings.py <folder or files...> --out closings_extra.csv
"""
import argparse, glob, os, re, datetime as dt
import pandas as pd

WANT = {  # field -> regex on the header text (first match from the left wins)
    'article': r'^article\s*code', 'nomat': r'^nomat', 'desc': r'^description', 'category': r'^category',
    'buffer_hq': r'^buffer\s*sugg', 'soh': r'^stock\s*on\s*hand', 'free_stock': r'^free\s*stock$',
    'f_orig': r'sales\s*forecast\s*\(orig', 'f_rev': r'sales\s*forecast\s*\(rev', 'inq_sdd': r'^inq',
    'oi': r'^order\s*in$', 'gi': r'^delivery\s*\(gi', 'outs': r'^outs', 'sc_block': r'^sc\s*block$',
    'waiting': r'^waiting\s*prod',
}

def norm(v): return re.sub(r'\s+', ' ', str(v)).strip().lower()

def read_sheet(path):
    if path.lower().endswith('.xls') or open(path, 'rb').read(4) == b'\xd0\xcf\x11\xe0':
        import xlrd
        wb = xlrd.open_workbook(path, on_demand=True)
        name = next(s for s in wb.sheet_names() if s.replace(' ', '').upper() == 'SRG(CT)')
        sh = wb.sheet_by_name(name)
        rows = [sh.row_values(r) for r in range(sh.nrows)]
        datemode = wb.datemode
    else:
        import openpyxl
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        name = next(s for s in wb.sheetnames if s.replace(' ', '').upper() == 'SRG(CT)')
        rows = [list(r) for r in wb[name].iter_rows(values_only=True)]
        datemode = None
    return rows, datemode

def closing_month(rows, datemode):
    for r in rows[:4]:
        for v in r:
            if isinstance(v, float) and 40000 < v < 60000:
                import xlrd
                d = xlrd.xldate_as_datetime(v, datemode or 0)
                return pd.Period(d, 'M')
            if isinstance(v, dt.datetime):
                return pd.Period(v, 'M')
    raise ValueError('closing date not found')

def extract(path):
    rows, dm = read_sheet(path)
    month = closing_month(rows, dm)
    h = next(i for i, r in enumerate(rows[:20]) if any(norm(v) == 'order in' for v in r))
    hdr = [norm(v) for v in rows[h]]
    col = {}
    for k, rx in WANT.items():
        for j, t in enumerate(hdr):
            if re.search(rx, t):
                col[k] = j; break
    w1 = next(j for j, t in enumerate(hdr) if t.startswith('w1'))          # first weekly block = OI
    weeks = {f'oi_w{i+1}': w1 + i for i in range(5)}; weeks['oi_wtotal'] = w1 + 5
    out = []
    for r in rows[h + 1:]:
        nm = r[col['nomat']] if col['nomat'] < len(r) else None
        try: nm = str(int(float(nm)))
        except (TypeError, ValueError): continue
        if not nm.startswith('69'): continue
        rec = {'month': str(month), 'nomat': nm, 'source': os.path.basename(path)}
        for k, j in {**col, **weeks}.items():
            if k == 'nomat': continue
            v = r[j] if j < len(r) else None
            if k in ('article',):
                try: v = str(int(float(v)))
                except (TypeError, ValueError): v = str(v or '').strip()
            elif k not in ('desc', 'category'):
                try: v = float(v)
                except (TypeError, ValueError): v = 0.0
            rec[k] = v
        out.append(rec)
    return pd.DataFrame(out)

if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('paths', nargs='+'); ap.add_argument('--out', default='closings_extra.csv')
    a = ap.parse_args()
    files = []
    for p in a.paths:
        files += sorted(glob.glob(os.path.join(p, '*'))) if os.path.isdir(p) else [p]
    frames = []
    for f in files:
        try:
            d = extract(f); frames.append(d); print(d.month.iloc[0], len(d), os.path.basename(f)[:60])
        except Exception as e:
            print('skip', os.path.basename(f)[:60], type(e).__name__, str(e)[:80])
    d = pd.concat(frames).drop_duplicates(['month', 'nomat'], keep='last')
    d.to_csv(a.out, index=False); print('rows', len(d), 'months', d.month.nunique())
