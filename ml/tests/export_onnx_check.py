# Export check: convert each model type in the pipeline to ONNX and compare predictions with Python (Nov 2026 inputs).
import sys, pickle, numpy as np, pandas as pd, warnings; warnings.filterwarnings('ignore')
sys.path.insert(0,'/tmp/work/ml')
from forecaster_v3 import *
from forecaster_v3 import _lgb
import onnxruntime as ort
from onnxmltools import convert_lightgbm
from onnxmltools.convert.common.data_types import FloatTensorType
from skl2onnx import convert_sklearn
from skl2onnx.common.data_types import FloatTensorType as SFT
from sklearn.ensemble import ExtraTreesRegressor
from sklearn.neighbors import KNeighborsRegressor
from sklearn.neural_network import MLPRegressor
t=pickle.load(open('/tmp/work/v31/table31.pkl','rb'))['t']
rows=t[t.present&(t.month>t.month.min())].copy()
cats={c: sorted(t[c].fillna('NA').astype(str).unique()) for c in CAT3}
m=pd.Period('2026-11','M'); tr=rows[rows.month<m]; te=rows[(rows.month==m)&(rows.mill=='SRG')]
coef=fit_nnls(tr); b_tr,b_te=nnls_pred(coef,tr),nnls_pred(coef,te)
Xtr=X3(tr,cats,b_tr); Xte=X3(te,cats,b_te); print(type(Xtr), Xtr.dtypes.value_counts().to_dict() if hasattr(Xtr,'dtypes') else Xtr.shape)
def codes(X):
    X=X.copy()
    for c in X.columns:
        if str(X[c].dtype)=='category': X[c]=X[c].cat.codes.astype(float)
    return X.astype(np.float32)
Ntr,Nte=codes(Xtr),codes(Xte); s_tr=scale_of(tr)
y=(tr.OI.values-b_tr)/s_tr
res={}
g=_lgb('l1',0).fit(Ntr,y,sample_weight=s_tr)
on=convert_lightgbm(g,initial_types=[('X',FloatTensorType([None,Ntr.shape[1]]))],target_opset=15)
sess=ort.InferenceSession(on.SerializeToString()); po=sess.run(None,{'X':Nte.values})[0].ravel(); pp=g.predict(Nte)
res['LightGBM (M3 correction)']=np.abs(po-pp).max()
Ff=Ntr.fillna(0).values; Fe=Nte.fillna(0).values
for name,mdl in [('ExtraTrees (M6)',ExtraTreesRegressor(n_estimators=200,max_depth=5,min_samples_leaf=50,random_state=0)),('kNN (M7)',KNeighborsRegressor(n_neighbors=25)),('MLP (M8)',MLPRegressor(hidden_layer_sizes=(32,),max_iter=300,random_state=0))]:
    mdl.fit(Ff,y); on=convert_sklearn(mdl,initial_types=[('X',SFT([None,Ff.shape[1]]))],target_opset=15)
    sess=ort.InferenceSession(on.SerializeToString()); po=sess.run(None,{'X':Fe.astype(np.float32)})[0].ravel(); pp=mdl.predict(Fe)
    res[name]=np.abs(po-pp).max()
print({k:float(v) for k,v in res.items()}, 'scale of y', float(np.abs(y).mean()))
