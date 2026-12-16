"""Optimize the production schedule with Google OR-Tools CP-SAT.

Input: the model JSON from Production Control Center (Jadwal > Optimasi jadwal > OR-Tools CP-SAT > Salin/Unduh model).
Output: a result JSON to paste back into the same dialog.

    pip install ortools
    python cpsat_jadwal.py model.json            # writes hasil.json next to it
    python cpsat_jadwal.py model.json -t 60 -o hasil.json

Hard constraints: every run on exactly one machine of its group, no overlap on a machine, duration from the
machine's target per day, changeover time between different SKUs, machines start after what is already running.
Soft constraints (weights from the page): brand changes, brand-change complexity, runs shorter than the machine's
stabilisation time, OI lateness, delay against the current plan, work pushed past month end.
Time unit is the hour of working time; all costs are scaled by 24 so per-day weights stay integers.
"""
import argparse, json, os, sys, time

try:
    from ortools.sat.python import cp_model
except ImportError:
    sys.exit('OR-Tools belum terpasang: jalankan  pip install ortools')


def solve(model, time_limit=None, workers=8, log=False):
    W = model['weights']
    H = int(model['horizon_h'])
    ME = int(model['month_end_h'])
    CO = int(round(model.get('changeover_h', 1)))
    cx = model.get('complexity', {})
    machines = {m['id']: m for m in model['machines']}
    jobs = model['jobs']

    def setup_cost(a, b):  # cost of switching from SKU a to SKU b, x24
        if a is None or a == b:
            return 0
        return int(round(24 * (W['brand_change'] + W['complexity'] * cx.get(a + '|' + b, 50))))

    def setup_h(a, b):
        return 0 if a is None or a == b else CO

    md = cp_model.CpModel()
    start, end, pres = {}, {}, {}
    on = {m: [] for m in machines}
    for j in jobs:
        jid = j['id']
        maxd = max(o['dur_h'] for o in j['options'])
        start[jid] = md.NewIntVar(0, H, 's_' + jid)
        end[jid] = md.NewIntVar(0, H + maxd, 'e_' + jid)
        lits = []
        for o in j['options']:
            if o['m'] not in machines:
                continue
            x = md.NewBoolVar('x_%s_%s' % (jid, o['m']))
            md.Add(end[jid] == start[jid] + o['dur_h']).OnlyEnforceIf(x)
            md.Add(start[jid] >= machines[o['m']]['avail_h']).OnlyEnforceIf(x)
            pres[jid, o['m']] = x
            on[o['m']].append((j, o['dur_h'], x))
            lits.append(x)
            if o['m'] == j['machine_now']:
                md.AddHint(x, 1)
            else:
                md.AddHint(x, 0)
        md.AddExactlyOne(lits)
        md.AddHint(start[jid], max(0, min(H, j['s0_h'])))

    obj = []
    # sequence on each machine: a circuit through the runs placed there, with sequence-dependent changeovers
    for m, items in on.items():
        if not items:
            continue
        M = machines[m]
        prev = M.get('prev_mat')
        stab = M.get('stab_h', 72)
        arcs = []
        n = len(items)
        # node 0 = start/end of the machine's month; nodes 1..n = runs
        empty = md.NewBoolVar('empty_' + m)
        arcs.append((0, 0, empty))
        for i, (j, d, x) in enumerate(items, 1):
            arcs.append((i, i, x.Not()))
            f = md.NewBoolVar('first_%s_%s' % (m, j['id']))
            arcs.append((0, i, f))
            md.Add(start[j['id']] >= M['avail_h'] + setup_h(prev, j['mat'])).OnlyEnforceIf(f)
            c = setup_cost(prev, j['mat']) + (int(24 * W['short_run']) if prev and prev != j['mat'] and d < stab else 0)
            if c:
                obj.append(c * f)
            last = md.NewBoolVar('last_%s_%s' % (m, j['id']))
            arcs.append((i, 0, last))
            for k, (j2, d2, x2) in enumerate(items, 1):
                if k == i:
                    continue
                a = md.NewBoolVar('a_%s_%s_%s' % (m, j['id'], j2['id']))
                arcs.append((i, k, a))
                md.Add(start[j2['id']] >= end[j['id']] + setup_h(j['mat'], j2['mat'])).OnlyEnforceIf(a)
                c = setup_cost(j['mat'], j2['mat']) + (int(24 * W['short_run']) if j['mat'] != j2['mat'] and d2 < stab else 0)
                if c:
                    obj.append(c * a)
        md.AddCircuit(arcs)

    for j in jobs:
        jid = j['id']
        if j.get('due_h') is not None:
            late = md.NewIntVar(0, H * 2, 'late_' + jid)
            md.Add(late >= end[jid] - int(j['due_h']))
            obj.append(int(round(W['late_per_day'])) * late)
        delay = md.NewIntVar(0, H * 2, 'delay_' + jid)
        md.Add(delay >= start[jid] - int(j['s0_h']))
        obj.append(int(round(W['delay_per_day'])) * delay)
        over = md.NewIntVar(0, H * 2, 'over_' + jid)
        md.Add(over >= end[jid] - ME)
        obj.append(int(round(W['over_month_per_day'])) * over)

    md.Minimize(sum(obj))
    sv = cp_model.CpSolver()
    sv.parameters.max_time_in_seconds = float(time_limit or model.get('time_limit_s', 30))
    sv.parameters.num_search_workers = workers
    sv.parameters.log_search_progress = log
    t0 = time.time()
    st = sv.Solve(md)
    name = sv.StatusName(st)
    out = {'format': 'ppic-cpsat-result-1', 'plan': model.get('plan'), 'status': name, 'wall_s': round(time.time() - t0, 2), 'runs': []}
    if st in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        ob, bd = sv.ObjectiveValue(), sv.BestObjectiveBound()
        out.update(objective=ob, bound=bd, gap=0 if ob == 0 else max(0.0, (ob - bd) / abs(ob)))
        for j in jobs:
            m = next(mm for (jid, mm), x in pres.items() if jid == j['id'] and sv.Value(x))
            out['runs'].append({'id': j['id'], 'm': m, 'start_h': sv.Value(start[j['id']]), 'end_h': sv.Value(end[j['id']])})
        out['runs'].sort(key=lambda r: (r['m'], r['start_h']))
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('model')
    ap.add_argument('-o', '--out')
    ap.add_argument('-t', '--time', type=float, help='batas waktu (detik)')
    ap.add_argument('--workers', type=int, default=8)
    ap.add_argument('--log', action='store_true')
    a = ap.parse_args()
    with open(a.model, encoding='utf-8') as f:
        model = json.load(f)
    if model.get('format') != 'ppic-cpsat-1':
        sys.exit('Bukan model dari Production Control Center.')
    res = solve(model, a.time, a.workers, a.log)
    out = a.out or os.path.join(os.path.dirname(os.path.abspath(a.model)), 'hasil.json')
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(res, f, indent=1)
    print('%s · %d run · penalti %s · gap %s · %.1f dtk -> %s' % (res['status'], len(res['runs']), res.get('objective'),
          ('%.1f%%' % (100 * res['gap'])) if 'gap' in res else '-', res['wall_s'], out))


if __name__ == '__main__':
    main()
