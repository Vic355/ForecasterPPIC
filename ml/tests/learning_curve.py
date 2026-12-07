# Learning-curve test: retrain M2/M3 on less data and score Jun-Nov 2026. Paths point at the pickled training table built by the notebook.
import sys, pickle, time
sys.path.insert(0, '/tmp/work/ml')
from forecaster_v3 import *
from forecaster_v3 import _lgb
t=pickle.load(open('/tmp/work/v31/table31.pkl','rb'))['t']
rows = t[t.present & (t.month > t.month.min())].copy()
cats = {c: sorted(t[c].fillna('NA').astype(str).unique()) for c in CAT3}
tests=[m for m in sorted(rows.month.unique()) if pd.Period('2026-06','M')<=m<=pd.Period('2026-11','M')]
def run(sel_fn, seeds=2):
    P2,P3,Y,tr_acc=[],[],[],[]
    for m in tests:
        tr=sel_fn(rows[rows.month<m], m); te=rows[(rows.month==m)&(rows.mill=='SRG')]
        s_tr,s_te=scale_of(tr),scale_of(te); coef=fit_nnls(tr)
        b_tr,b_te=nnls_pred(coef,tr),nnls_pred(coef,te)
        m3=[_lgb('l1',s).fit(X3(tr,cats,b_tr),(tr.OI.values-b_tr)/s_tr,sample_weight=s_tr) for s in range(seeds)]
        p=np.maximum(0,b_te+np.mean([q.predict(X3(te,cats,b_te)) for q in m3],0)*s_te)
        srg=(tr.mill=='SRG').values; trs=tr[srg]
        ptr=np.maximum(0,b_tr[srg]+np.mean([q.predict(X3(trs,cats,b_tr[srg])) for q in m3],0)*s_tr[srg])
        tr_acc.append(acc(ptr,trs.OI)); P2+=list(b_te); P3+=list(p); Y+=list(te.OI)
    Y=np.array(Y); return acc(np.array(P2),Y), acc(np.array(P3),Y), np.mean(tr_acc), len(Y)
res=[]
# (a) share of training rows, all mills
for f in [0.25,0.5,0.75,1.0]:
    for rep in range(3 if f<1 else 1):
        rng=np.random.RandomState(rep)
        keep_sku=set(rows.key.unique()[rng.rand(rows.key.nunique())<f]) if f<1 else None
        fn=(lambda d,m,ks=keep_sku: d if ks is None else d[d.key.isin(ks)])
        a2,a3,ta,n=run(fn); res.append(dict(test='share of SKUs (all mills)',level=f,rep=rep,M2=a2,M3=a3,train_M3=ta,n=n)); print(res[-1],flush=True)
# (b) months of history
for w in [3,6,9,99]:
    fn=(lambda d,m,w=w: d[d.month>=m-w])
    a2,a3,ta,n=run(fn); res.append(dict(test='months of history',level=w,rep=0,M2=a2,M3=a3,train_M3=ta,n=n)); print(res[-1],flush=True)
# (c) mills
fn=lambda d,m: d[d.mill=='SRG']
a2,a3,ta,n=run(fn); res.append(dict(test='mills',level='Serang only',rep=0,M2=a2,M3=a3,train_M3=ta,n=n)); print(res[-1],flush=True)
pd.DataFrame(res).to_csv('/tmp/work/lc/lc.csv',index=False)
