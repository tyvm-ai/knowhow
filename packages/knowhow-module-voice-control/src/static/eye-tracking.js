import {FaceLandmarker,FilesetResolver} from '/vendor/vision_bundle.mjs';
const $=id=>document.getElementById(id), stage=$('stage'), gaze=$('gaze'), metrics=$('metrics'), result=$('result'), banner=$('banner'), hud=$('hud');
const NL=String.fromCharCode(10);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const setStatus=s=>{$('status').textContent=s};
const median=a=>{if(!a.length)return NaN;const v=[...a].sort((x,y)=>x-y);return v[v.length>>1]};
const avg=a=>a.length?Math.round(a.reduce((s,v)=>s+v,0)/a.length):0;
// cams[i]: {video,stream,landmarker,label,deviceId,lastTime,f,lm,t,opens,irisBuf,fps,fpsCount,fpsT,stat}
const cams=[];
let latest=null,frameId=0;
let screens=[],store={version:4,monitors:{}},model=null,smoothed=null,lastPost=0,gazePosting=false,savingNow=false,liveMon=-1,epoch=null,serverOk=true;
let saveErr=null;
let phase='setup',session=null; // session: {key,rect,label,index,samples,stop,paused,test,run}



// ---- features (keep identical to eyeTrackingWorker.py, FEATURE_VERSION 4) ----
// Per eye: iris offset from the eye-corner midpoint in eye widths. Eyes are kept separate because
// when you look far to one side the far eye's iris is foreshortened by the nose and the other eye is
// the better signal; the regression learns how to weight them.
// 6-DoF head pose from MediaPipe's 4x4 facial transformation matrix M[r][c] (row-major, translation in column 3).
// Order is fixed: [yaw, pitch, roll, tx, ty, tz]; zeros when the matrix is absent. Identical to pose_features() in the worker.
//   R = Rz(roll)*Ry(yaw)*Rx(pitch):  yaw=atan2(-R20,hypot(R00,R10)), pitch=atan2(R21,R22), roll=atan2(R10,R00)
//   tx,ty are divided by |tz| (perspective-normalized); tz is in units of 50 cm. All atan2 terms are scale-invariant.
function poseFeatures(M){
  if(!M||M.length<3)return [0,0,0,0,0,0];
  const yaw=Math.atan2(-M[2][0],Math.hypot(M[0][0],M[1][0])),pitch=Math.atan2(M[2][1],M[2][2]),roll=Math.atan2(M[1][0],M[0][0]);
  const tz=M[2][3];if(!(Math.abs(tz)>=1e-6))return [0,0,0,0,0,0];
  const d=Math.abs(tz),out=[yaw,pitch,roll,M[0][3]/d,M[1][3]/d,tz/50];
  return out.every(Number.isFinite)?out:[0,0,0,0,0,0];
}
// MediaPipe JS returns {rows,columns,data}; data is column-major, so element (r,c) is data[c*rows+r].
function matrixRows(m){if(!m||!m.data||m.rows!==4||m.columns!==4||m.data.length<16)return null;const M=[];for(let r=0;r<4;r++){M.push([]);for(let c=0;c<4;c++)M[r].push(m.data[c*4+r])}return M}
function feature(l,mat){
  if(!l||l.length<478)return null;
  const d=(a,b)=>Math.max(1e-4,Math.hypot(l[b].x-l[a].x,l[b].y-l[a].y));
  const eye=(iris,a,b,top,bot)=>{const w=d(a,b),cx=(l[a].x+l[b].x)/2,cy=(l[a].y+l[b].y)/2;return [(l[iris].x-cx)/w,(l[iris].y-cy)/w,(l[iris].y-(l[top].y+l[bot].y)/2)/w,(l[bot].y-l[top].y)/w]};
  const r=eye(468,33,133,159,145),e=eye(473,362,263,386,374),fw=d(234,454);
  return [r[0],r[1],e[0],e[1],(r[2]+e[2])/2,(r[3]+e[3])/2,
    (l[1].x-(l[234].x+l[454].x)/2)/fw,(l[1].y-(l[10].y+l[152].y)/2)/fw,((l[234].z||0)-(l[454].z||0))/fw,
    Math.atan2(l[263].y-l[33].y,l[263].x-l[33].x),(l[234].x+l[454].x)/2,(l[10].y+l[152].y)/2,fw].concat(poseFeatures(matrixRows(mat)));
}
const irisX=f=>(f[0]+f[2])/2, irisY=f=>(f[1]+f[3])/2;
// Only raw 0..8 enter the model. Roll, face position in the frame and face size (9..12) drift with posture
// over a session; training on them made the model read "leaned back / sank lower" as "looking lower".
// Upgraded models (full) also take the 6-DoF head pose (raw 13..18); models saved before it (14 expanded features per
// camera) keep using only the legacy raw 0..8, and rows without pose features train a legacy model.
const MODEL_RAW=9,POSE_AT=13,POSE_N=6,RAW_FULL=19,EXP_LEGACY=14,EXP_FULL=20;
const isFull=(m,key)=>m.mean.length>EXP_LEGACY*key.length;
function expand(f,full){const mx=irisX(f),my=irisY(f),b=f.slice(0,MODEL_RAW);if(full)for(let i=0;i<POSE_N;i++)b.push(f[POSE_AT+i]||0);return b.concat([mx*mx,my*my,mx*my,mx*f[6],my*f[7]])}
// A frame c is a per-camera list of raw features (null = that camera has no face). A variant key such as
// "01" or "1" lists the cameras whose expanded features are concatenated.
const has=(c,key)=>[...key].every(k=>c[Number(k)]);
function vec(c,key,full){let v=[];for(const k of key)v=v.concat(expand(c[Number(k)],full));return v}
function applyModel(m,e){let x=m.wx[0],y=m.wy[0];const z=new Float64Array(e.length);for(let i=0;i<e.length;i++){z[i]=(e[i]-m.mean[i])/m.std[i];x+=m.wx[i+1]*z[i];y+=m.wy[i+1]*z[i]}
  const k=m.krr;if(k)for(let j=0;j<k.C.length;j++){const c=k.C[j];let d=0;for(let i=0;i<z.length;i++)d+=(z[i]-c[i])**2;const w=Math.exp(-k.gamma*d);x+=w*k.ax[j];y+=w*k.ay[j]}
  return {x,y}}
// Prefer the variant that uses the most cameras, then the one with the lower cross-validated error.
function variantOrder(vs){return Object.keys(vs).sort((a,b)=>b.length-a.length||(vs[a].cvErrorPx??1e9)-(vs[b].cvErrorPx??1e9)||(a<b?-1:1))}
function predictWith(vs,c){if(!vs)return null;for(const k of variantOrder(vs))if(has(c,k)){const p=applyModel(vs[k],vec(c,k,isFull(vs[k],k)));p.v=k;return p}return null}
// Head direction (noseX offset + yaw, per camera) picks the monitor; that monitor's own model estimates the point.
const HEAD=[6,8];
function route(m,c,prev){
  if(!m||!m.perMonitor||m.perMonitor.length<2)return -1;
  const ds=m.perMonitor.map(p=>{let s=0,n=0;c.forEach((f,i)=>{if(!f||!p.head[i]||!m.headSd[i])return;HEAD.forEach((h,j)=>{s+=((f[h]-p.head[i][j])/m.headSd[i][j])**2});n++});return n?s/n:Infinity});
  let best=0;ds.forEach((d,i)=>{if(d<ds[best])best=i});
  if(!Number.isFinite(ds[best]))return -1;
  // Hysteresis: only switch away from the current monitor when the other one is clearly closer.
  if(prev>=0&&prev<ds.length&&best!==prev&&Number.isFinite(ds[prev])&&ds[best]>0.6*ds[prev])return prev;
  return best;
}
// Drift correction: a per-monitor offset measured by Recenter (or an accuracy test) and added after the model.
// m.bias = [{key, monitor:{x,y,width,height}, dx, dy}]. Lookup by monitor key, or by the rect containing the point.
function biasFor(m,key,x,y){const b=m&&m.bias;if(!b||!b.length)return null;
  return b.find(e=>key!=null?e.key===key:(x>=e.monitor.x&&x<e.monitor.x+e.monitor.width&&y>=e.monitor.y&&y<e.monitor.y+e.monitor.height))||null}
// Affine recenter: b.affine={a,b,c,d,tx,ty} maps a raw prediction p to a corrected point, in monitor-relative units
// (u=(x-cx)/W, v=(y-cy)/H about the monitor centre; tx,ty in px):  x'=cx+W*(a*u+b*v)+tx, y'=cy+H*(c*u+d*v)+ty.
// Identity plus translation (a=d=1,b=c=0,tx=dx,ty=dy) equals the legacy offset. Mirrored by apply_bias() in the worker.
function applyBias(b,p){
  if(!b)return p;const r=b.monitor,A=b.affine;
  if(A&&r&&r.width>0&&r.height>0&&[A.a,A.b,A.c,A.d,A.tx,A.ty].every(Number.isFinite)){
    const cx=r.x+r.width/2,cy=r.y+r.height/2,u=(p.x-cx)/r.width,v=(p.y-cy)/r.height;
    p.x=cx+r.width*(A.a*u+A.b*v)+A.tx;p.y=cy+r.height*(A.c*u+A.d*v)+A.ty;return p}
  p.x+=b.dx;p.y+=b.dy;return p}
function medOf(a){const s=a.slice().sort((x,y)=>x-y),n=s.length;return n?(n%2?s[(n-1)/2]:(s[n/2-1]+s[n/2])/2):0}
// Fit the 2x3 affine from (raw prediction px,py -> target tx,ty) pairs on one monitor rect. Ridge toward
// identity+median-offset: only the linear terms are shrunk (lambda), the translation is free. Terms are clamped.
const AFFINE_LAMBDA=0.12;
function fitAffineRecenter(pairs,rect){
  if(!pairs||!pairs.length||!rect)return null;
  const W=rect.width,H=rect.height,cx=rect.x+W/2,cy=rect.y+H/2,n=pairs.length;
  const dx=medOf(pairs.map(q=>q.tx-q.px)),dy=medOf(pairs.map(q=>q.ty-q.py));
  const out={dx,dy,affine:{a:1,b:0,c:0,d:1,tx:dx,ty:dy}};
  if(n<3)return out;
  const U=pairs.map(q=>[(q.px-cx)/W,(q.py-cy)/H,1]);
  const t0x=dx/W,t0y=dy/H;
  const solve=(res,lin)=>{const M=[[0,0,0],[0,0,0],[0,0,0]],bb=[0,0,0];
    U.forEach((u,k)=>{for(let i=0;i<3;i++){bb[i]+=u[i]*res[k];for(let j=0;j<3;j++)M[i][j]+=u[i]*u[j]}});
    M[0][0]+=AFFINE_LAMBDA;M[1][1]+=AFFINE_LAMBDA;M[2][2]+=1e-6;return solveSym(M,bb)};
  const sx=solve(pairs.map((q,k)=>(q.tx-cx)/W-U[k][0]-t0x)),sy=solve(pairs.map((q,k)=>(q.ty-cy)/H-U[k][1]-t0y));
  const cl=(v,lo,hi)=>Math.min(hi,Math.max(lo,v));
  const a=cl(1+sx[0],0.5,1.5),b=cl(sx[1],-0.5,0.5),c=cl(sy[0],-0.5,0.5),d=cl(1+sy[1],0.5,1.5);
  const tx=cl((t0x+sx[2])*W,-800,800),ty=cl((t0y+sy[2])*H,-800,800);
  if(![a,b,c,d,tx,ty].every(Number.isFinite))return out;
  out.affine={a,b,c,d,tx,ty};return out}
function predict(m,c,prev){
  if(!m||!c||!c.some(Boolean))return null;const i=route(m,c,prev===undefined?-1:prev);
  if(i>=0){const pm=m.perMonitor[i],r=pm.monitor,p=predictWith(pm.variants,c);
    if(p){const b=biasFor(m,pm.key);if(b)applyBias(b,p);
      return {x:Math.min(r.x+r.width-1,Math.max(r.x,p.x)),y:Math.min(r.y+r.height-1,Math.max(r.y,p.y)),mon:i,v:p.v}}}
  const p=predictWith(m.variants,c);if(!p)return null;p.mon=-1;
  const b=biasFor(m,null,p.x,p.y);if(b)applyBias(b,p);return p;
}
function solveSym(M,b){const n=b.length,A=M.map((r,i)=>r.concat([b[i]]));for(let i=0;i<n;i++){let p=i;for(let k=i+1;k<n;k++)if(Math.abs(A[k][i])>Math.abs(A[p][i]))p=k;[A[i],A[p]]=[A[p],A[i]];const dv=A[i][i]||1e-9;for(let j=i;j<=n;j++)A[i][j]/=dv;for(let k=0;k<n;k++)if(k!==i){const f=A[k][i];if(f)for(let j=i;j<=n;j++)A[k][j]-=f*A[i][j]}}return A.map(r=>r[n])}
// Weighted ridge on standardized features with an unpenalized intercept. Sufficient statistics are kept
// per dot (group), so leave-one-dot-out cross-validation over every dot and every lambda is cheap.
// wantDotErr: also record each dot's leave-one-dot-out error (used to seed the training coverage map).
let wantDotErr=false,dotErrs=null;
function fitVariant(all,key){
  const rows=all.filter(r=>has(r.c,key));if(rows.length<20)return null;
  const full=rows.every(r=>[...key].every(k=>r.c[Number(k)].length>=RAW_FULL)),E=rows.map(r=>vec(r.c,key,full)),W=rows.map(r=>r.w||1),n=E[0].length,sw=W.reduce((a,b)=>a+b,0);
  const mean=Array(n).fill(0),std=Array(n).fill(0);
  E.forEach((e,k)=>e.forEach((v,i)=>{mean[i]+=W[k]*v/sw}));
  E.forEach((e,k)=>e.forEach((v,i)=>{std[i]+=W[k]*(v-mean[i])**2/sw}));
  for(let i=0;i<n;i++)std[i]=Math.max(1e-6,Math.sqrt(std[i]));
  const D=n+1,mk=()=>({G:Array.from({length:D},()=>new Float64Array(D)),bx:new Float64Array(D),by:new Float64Array(D),sa:new Float64Array(D),cnt:0,tx:0,ty:0});
  const groups=new Map(),T=mk();
  E.forEach((e,k)=>{const r=rows[k],w=W[k],a=[1].concat(e.map((v,i)=>(v-mean[i])/std[i]));let g=groups.get(r.g);if(!g){g=mk();groups.set(r.g,g)}
    for(const S of [g,T]){for(let i=0;i<D;i++){const wi=w*a[i];S.bx[i]+=wi*r.x;S.by[i]+=wi*r.y;const Gi=S.G[i];for(let j=i;j<D;j++)Gi[j]+=wi*a[j]}S.cnt++}
    g.tx+=r.x;g.ty+=r.y;
    for(let i=0;i<D;i++)g.sa[i]+=a[i]});
  const pen=sw/rows.length;
  const solve=(lambda,minus)=>{const M=[],bx=[],by=[];for(let i=0;i<D;i++){M.push([]);for(let j=0;j<D;j++){const ii=Math.min(i,j),jj=Math.max(i,j);M[i].push(T.G[ii][jj]-(minus?minus.G[ii][jj]:0)+(i===j&&i>0?lambda*pen:0))}
      bx.push(T.bx[i]-(minus?minus.bx[i]:0));by.push(T.by[i]-(minus?minus.by[i]:0))}return {wx:solveSym(M,bx),wy:solveSym(M,by)}};
  let best=10,bestErr=Infinity;const gl=[...groups.values()];
  for(const g of gl){g.tx/=g.cnt;g.ty/=g.cnt}
  if(!fastFit&&gl.length>=5){for(const lambda of [0.3,1,3,10,30,100,300]){let err=0;
      // Score each held-out dot by its mean prediction, matching how the accuracy test scores a fixation.
      for(const g of gl){const s=solve(lambda,g);let px=0,py=0;for(let i=0;i<D;i++){px+=s.wx[i]*g.sa[i];py+=s.wy[i]*g.sa[i]}err+=Math.hypot(px/g.cnt-g.tx,py/g.cnt-g.ty)}
      if(err/gl.length<bestErr){bestErr=err/gl.length;best=lambda}}}
  if(wantDotErr){dotErrs=gl.map(g=>{const q=solve(best,g);let px=0,py=0;for(let i=0;i<D;i++){px+=q.wx[i]*g.sa[i];py+=q.wy[i]*g.sa[i]}return {x:g.tx,y:g.ty,e:Math.hypot(px/g.cnt-g.tx,py/g.cnt-g.ty)}})}
  const s=solve(best,null);
  const out={pose:full,mean,std,lambda:best,wx:s.wx,wy:s.wy,cvErrorPx:Number.isFinite(bestErr)?Math.round(bestErr):null,samples:rows.length,dots:gl.length};
  const k=fitKrr(gl,s,D,bestErr);if(k){out.krr=k.krr;out.ridgeCvErrorPx=out.cvErrorPx;out.cvErrorPx=k.cv}
  return out;
}
// Non-linear correction on top of the ridge map: RBF kernel ridge on each training dot's mean residual (one
// centre per dot, in standardized feature space). It bends the map where the linear+quadratic model is
// systematically off (centre vs edges). Offline on your test data it cut the offset-free error ~15-25 %.
// Lambda is picked by closed-form leave-one-dot-out; it is only kept when it beats the ridge CV.
const KRR_LAMBDAS=[0.1,0.3,1,3];
function invSym(M){const n=M.length,A=M.map((r,i)=>{const e=new Float64Array(2*n);for(let j=0;j<n;j++)e[j]=r[j];e[n+i]=1;return e});
  for(let i=0;i<n;i++){let p=i;for(let k=i+1;k<n;k++)if(Math.abs(A[k][i])>Math.abs(A[p][i]))p=k;[A[i],A[p]]=[A[p],A[i]];const dv=A[i][i]||1e-12;for(let j=0;j<2*n;j++)A[i][j]/=dv;
    for(let k=0;k<n;k++)if(k!==i){const f=A[k][i];if(f)for(let j=0;j<2*n;j++)A[k][j]-=f*A[i][j]}}
  return A.map(r=>Array.from(r.slice(n)))}
// Skipped while training (LOO-CV + KRR are too slow for live refits); the save at the end of training refits with both.
let fastFit=false;
function fitKrr(gl,s,D,ridgeCv){
  if(fastFit||gl.length<30||!Number.isFinite(ridgeCv))return null;
  const n=gl.length,dim=D-1,gam=1/dim,C=[],rx=[],ry=[];
  for(const g of gl){const a=Array.from(g.sa,v=>v/g.cnt);let px=0,py=0;for(let i=0;i<D;i++){px+=s.wx[i]*a[i];py+=s.wy[i]*a[i]}C.push(a.slice(1));rx.push(g.tx-px);ry.push(g.ty-py)}
  const K=C.map(a=>C.map(b=>{let d=0;for(let i=0;i<dim;i++)d+=(a[i]-b[i])**2;return Math.exp(-gam*d)}));
  let best=null;
  for(const lam of KRR_LAMBDAS){const Hm=invSym(K.map((r,i)=>r.map((v,j)=>v+(i===j?lam:0))));
    const ax=Hm.map(r=>r.reduce((a,v,j)=>a+v*rx[j],0)),ay=Hm.map(r=>r.reduce((a,v,j)=>a+v*ry[j],0));
    let e=0;for(let i=0;i<n;i++)e+=Math.hypot(ax[i]/Hm[i][i],ay[i]/Hm[i][i]);e/=n;
    if(!best||e<best.e)best={e,lam,ax,ay}}
  if(!best||best.e>=0.97*ridgeCv)return null;
  const r4=v=>Math.round(v*1e4)/1e4;
  return {cv:Math.round(best.e),krr:{gamma:gam,lambda:best.lam,C:C.map(a=>a.map(r4)),ax:best.ax.map(r4),ay:best.ay.map(r4)}};
}
const ncamOf=rows=>Math.max(1,rows.reduce((a,r)=>Math.max(a,r.c.length),0));
function fitVariants(rows){const vs={};for(const k of (ncamOf(rows)>=2?['01','0','1']:['0'])){const m=fitVariant(rows,k);if(m)vs[k]=m}return Object.keys(vs).length?vs:null}
// Bump when fitting changes so pages refit saved models on load (2 = kernel correction layer, 3 = 6-DoF head pose features).
const MODEL_FIT=4;
const bestCv=vs=>vs?vs[variantOrder(vs)[0]].cvErrorPx:null;

// Saved training that overlaps a connected monitor under a different geometry (e.g. a bogus window size captured
// mid-fullscreen) is ignored: it would otherwise win the head-direction routing and put the gaze on the wrong screen.
// Training for a monitor that is merely missing from the screen list is KEPT: Chrome sometimes reports an incomplete
// list right after a reload, and treating that as stale silently refit (and saved) a model without that monitor.
function staleKeys(){if(!screens.length||!screens[0].obj)return [];const live=new Set(screens.map(keyOf));
  return Object.keys(store.monitors).filter(k=>!live.has(k)&&screens.some(s=>overlaps(rectOf(s),store.monitors[k].monitor)))}
function monitorGroups(){const g={},stale=new Set(staleKeys());for(const [k,m] of Object.entries(store.monitors))if(!stale.has(k)&&(!session||session.test||k!==session.key))g[k]={monitor:m.monitor,rows:m.samples};
  if(session&&!session.test)g[session.key]={monitor:{x:session.rect.left,y:session.rect.top,width:session.rect.width,height:session.rect.height},rows:session.samples};return g}
function allRows(){return [].concat(...Object.values(monitorGroups()).map(g=>g.rows))}
// Combined model variants (fallback) plus, once 2+ monitors are trained, a head-direction router and per-monitor variants.
function fitAll(){
  const groups=monitorGroups(),rows=allRows(),variants=fitVariants(rows);if(!variants)return null;
  const N=ncamOf(rows),m={version:4,fit:fastFit?1:MODEL_FIT,ncam:N,variants,cvErrorPx:bestCv(variants),samples:rows.length,dots:new Set(rows.map(r=>r.g)).size};
  // Refits keep the current drift corrections (they describe today's posture, not the training data).
  const prevBias=typeof model==='undefined'?null:model&&model.bias;if(prevBias&&prevBias.length)m.bias=prevBias.filter(b=>groups[b.key]);
  const keys=Object.keys(groups).filter(k=>groups[k].rows.length>=20&&new Set(groups[k].rows.map(r=>r.g)).size>=5);
  if(keys.length>=2){
    const range=[...Array(N)].map((_,i)=>i);
    m.headSd=range.map(i=>{const sd=HEAD.map(h=>{let s=0,n=0;keys.forEach(k=>{const v=groups[k].rows.filter(r=>r.c[i]).map(r=>r.c[i][h]);if(!v.length)return;const mu=v.reduce((a,b)=>a+b,0)/v.length;v.forEach(x=>{s+=(x-mu)**2;n++})});return n>=20?Math.max(1e-3,Math.sqrt(s/n)):null});return sd.every(v=>v!==null)?sd:null});
    m.perMonitor=keys.map(k=>{const rs=groups[k].rows,vs=fitVariants(rs);if(!vs)return null;
      return {key:k,monitor:groups[k].monitor,variants:vs,cvErrorPx:bestCv(vs),samples:rs.length,head:range.map(i=>{const v=rs.filter(r=>r.c[i]);return v.length>=20?HEAD.map(h=>v.reduce((a,r)=>a+r.c[i][h],0)/v.length):null})}}).filter(Boolean);
    if(m.perMonitor.length<2||!m.headSd.some(Boolean)){delete m.perMonitor;delete m.headSd}
    else{let e=0,n=0;m.perMonitor.forEach(p=>{if(p.cvErrorPx!=null){e+=p.cvErrorPx*p.samples;n+=p.samples}});m.routedCvErrorPx=n?Math.round(e/n):null}
  }
  return m;
}
const variantName=k=>k.length>1?'A+B':k==='0'?'A':'B';
const cvText=m=>!m?'':(m.routedCvErrorPx!=null?'per-monitor CV ≈ '+m.routedCvErrorPx+' px (combined '+m.cvErrorPx+')':m.cvErrorPx!=null?'CV ≈ '+m.cvErrorPx+' px':'')
  +(m&&m.variants&&Object.keys(m.variants).length>1?' · by camera: '+variantOrder(m.variants).map(k=>variantName(k)+' '+m.variants[k].cvErrorPx).join(', '):'');


// ---- monitors ----
const keyOf=r=>Math.round(r.left)+','+Math.round(r.top)+','+Math.round(r.width)+'x'+Math.round(r.height);
async function loadScreens(){
  try{if(window.getScreenDetails){const d=await window.getScreenDetails();d.onscreenschange=()=>loadScreens().then(renderMonitors);
    screens=[...d.screens].sort((a,b)=>a.left-b.left||a.top-b.top).map((s,i)=>({left:s.left,top:s.top,width:s.width,height:s.height,label:s.label||(s.isPrimary?'Primary display':'Display'),obj:s,index:i}));return}}catch(e){console.warn('Screen details unavailable',e)}
  screens=[{left:screen.availLeft||0,top:0,width:screen.width,height:screen.height,label:'Current display (grant window-management permission to see all monitors)',obj:null,index:0}];
}
const screenAt=(x,y)=>screens.find(s=>x>=s.left&&x<s.left+s.width&&y>=s.top&&y<s.top+s.height);
function windowScreen(){return screenAt(screenX+outerWidth/2,screenY+outerHeight/2)||screens[0]}
function pageRect(){if(session&&document.fullscreenElement)return session.rect;return {left:screenX,top:screenY+(outerHeight-innerHeight),width:innerWidth,height:innerHeight}}
// A notched Mac can bottom-align fullscreen content below the menu strip. Keep the
// physical monitor key intact and offset only the viewport, not the training labels' scale.
function viewport(r){
  const gap=r.height-innerHeight;
  if(!document.fullscreenElement||innerWidth!==r.width||gap<1||gap>48||screenX!==r.left)return r;
  const top=screenY+outerHeight-innerHeight;
  const reserved=(r.obj||screen).availTop-r.top;
  if(top!==r.top+gap&&!(navigator.platform.startsWith('Mac')&&(Math.abs(reserved-gap)<=2||(r.obj?.isInternal!==false&&gap>=32&&gap<=38&&screenY===r.top))))return r;
  return {...r,top:r.top+gap,height:innerHeight};
}
const toDesktop=(cx,cy,r=pageRect())=>{r=viewport(r);return {x:r.left+cx*r.width/innerWidth,y:r.top+cy*r.height/innerHeight}};
const toLocal=(p,r=pageRect())=>{r=viewport(r);return {x:(p.x-r.left)*innerWidth/r.width,y:(p.y-r.top)*innerHeight/r.height}};
const overlaps=(a,b)=>a.x<b.x+b.width&&b.x<a.x+a.width&&a.y<b.y+b.height&&b.y<a.y+a.height;
const rectOf=r=>({x:r.left,y:r.top,width:r.width,height:r.height});
// Refuse to train/test/recenter on geometry that does not match a real monitor: this is how the bogus
// "0,0,1032x1376" monitor got into the saved training.
function rectProblem(rect){
  const content=viewport(rect);
  const want=content.width/content.height,got=innerWidth/innerHeight;
  if(Math.abs(got-want)>0.03*want)return 'The fullscreen window is '+innerWidth+'×'+innerHeight+' but the monitor reports '+rect.width+'×'+rect.height+'. Nothing was recorded – exit fullscreen, reload the page and try again.';
  if(screens.some(o=>keyOf(o)!==keyOf(rect)&&overlaps(rectOf(o),rectOf(rect))))return 'The monitor list is inconsistent (screens overlap). Reload the page and try again.';
  const clash=Object.entries(store.monitors).find(([k,m])=>k!==keyOf(rect)&&overlaps(m.monitor,rectOf(rect)));
  if(clash)return 'Saved training "'+clash[0]+'" overlaps this monitor. Remove that stale entry first (button in the monitor list).';
  return null;
}
function renderMonitors(){
  const here=windowScreen(),box=$('monitors');box.innerHTML='';
  screens.forEach((s,i)=>{const k=keyOf(s),m=store.monitors[k],dots=m?new Set(m.samples.map(x=>x.g)).size:0,row=document.createElement('div');
    const pm=model&&model.perMonitor&&model.perMonitor.find(p=>p.key===k),bias=biasFor(model,k);
    row.className='mon'+(s===here?' here':'');
    row.innerHTML='<div><b>Monitor '+(i+1)+'</b> · '+s.label+' <span class="muted">('+s.width+'×'+s.height+' at '+s.left+','+s.top+')'+(s===here?' · this window':'')+'</span><br>'+(m?'<span class="ok">✓ trained · '+dots+' dots'+(pm&&pm.cvErrorPx!=null?' · own-model CV ≈ '+pm.cvErrorPx+' px ('+Object.keys(pm.variants).map(v=>variantName(v)+' '+pm.variants[v].cvErrorPx).join(', ')+')':'')+'</span>'
      +'<br><span class="'+(bias?'muted':'todo')+'">'+(bias?'drift correction ('+bias.dx+', '+bias.dy+') px · '+new Date(bias.time).toLocaleTimeString()+(Date.now()-bias.time>3600000?' – stale, recenter':''):'no drift correction yet – press Recenter at the start of each session')+'</span>':'<span class="todo">not trained yet</span>')+'</div>';
    const btns=document.createElement('div');const ready=cams.some(c=>c.landmarker);
    const b=document.createElement('button');b.textContent=(m?'Keep training':'Train')+' '+(i+1);b.disabled=!ready;b.onclick=()=>train(i,false);btns.appendChild(b);
    const fl=document.createElement('button');fl.textContent='Follow target';fl.title='Smooth-pursuit calibration (~45 s): follow a moving bullseye across corners, edges, and diagonals to collect dense training data';fl.disabled=!ready;fl.onclick=()=>trainFollow(i);btns.appendChild(fl);
    if(m){const r=document.createElement('button');r.textContent='Recenter';r.title='5 quick dots (~7 s) that measure today’s offset, scale and tilt (posture, seat) and correct it – nothing is retrained';r.disabled=!ready||!model;r.onclick=()=>recenter(i);btns.appendChild(r)}
    if(m){const f=document.createElement('button');f.className='secondary';f.textContent='Retrain fresh';f.title='Discard this monitor’s old samples (e.g. after you moved a camera or your seat) and start over';f.disabled=!ready;
      let armTimer=null;
      f.onclick=()=>{
        if(f.dataset.armed==='1'){clearTimeout(armTimer);f.dataset.armed='';f.textContent='Retrain fresh';train(i,true);return}
        f.dataset.armed='1';f.textContent='Confirm fresh ('+dots+' dots)?';
        result.textContent='Click "Confirm fresh" again within 6 s to start Monitor '+(i+1)+' fresh (old dots stay in the training archive).';
        armTimer=setTimeout(()=>{f.dataset.armed='';f.textContent='Retrain fresh'},6000);
      };
      btns.appendChild(f);
    }
    if(m&&model){const rf=document.createElement('button');rf.className='secondary';rf.textContent='Refine weak regions';rf.title='Extra dots only in regions whose error is above the target (stops when they are within it or after 36 dots)';rf.disabled=!ready;rf.onclick=()=>train(i,false,{refine:true});btns.appendChild(rf)}
    const t=document.createElement('button');t.className='secondary';t.textContent='Test accuracy';t.disabled=!ready||!model;t.onclick=()=>testAccuracy(i);btns.appendChild(t);
    row.appendChild(btns);box.appendChild(row);const ex=monitorExtras(i,k,s);if(ex)box.appendChild(ex)});
  staleKeys().forEach(k=>{const m=store.monitors[k],row=document.createElement('div');row.className='mon';
    row.innerHTML='<div><b class="bad">Stale training</b> · '+(m.label||'')+' <span class="muted">('+k+' · '+new Set(m.samples.map(x=>x.g)).size+' dots) – matches no connected monitor, so it is ignored</span></div>';
    const rm=document.createElement('button');rm.className='secondary';rm.textContent='Remove';rm.onclick=()=>forgetMonitor(k);row.appendChild(rm);box.appendChild(row)});
  const trained=screens.filter(s=>store.monitors[keyOf(s)]).length;
  $('done').disabled=!model;
  if(cams.some(c=>c.landmarker)&&phase!=='training'&&phase!=='testing')setStatus(trained===screens.length?'All '+screens.length+' monitor(s) trained'+(model?' · '+cvText(model):'')+'. Start each session with Recenter on each monitor, then Done.':'Trained '+trained+' of '+screens.length+' monitors. Click Train for each monitor.');
}
async function forgetMonitor(k){if(!confirm('Remove saved training "'+k+'" from the working set? It stays in the permanent training archive.'))return;
  try{const out=await api('/api/calibration/forget',{epoch,key:k});if(out.store)store=out.store;model=fitAll();if(model)await api('/api/model',{epoch,model,cameras:camConfig()});result.textContent='Removed '+k+(out.archived?' (backup: '+out.archived+')':'')+'.';logEvent('forget-monitor',{monitor:k})}
  catch(e){result.textContent='Could not remove '+k+': '+e.message}renderMonitors()}

// ---- server store, health and session log ----
function renderServerNotice(why){const el=$('server');if(!el)return;if(saveErr){el.style.display='block';el.textContent=saveErr;return}if(!serverOk){el.style.display='block';el.textContent='⚠ Tracker server unreachable'+(why?' ('+why+')':'')+' – training is NOT being saved. Restart: knowhow eye-tracking';return}el.style.display='none'}
function setSaveError(msg){saveErr=msg||null;renderServerNotice()}
function serverState(ok,why){serverOk=ok;renderServerNotice(why)}
function authHeaders(extra){const h=Object.assign({},extra);if(window.__KNOWHOW_EYE_TOKEN__)h.authorization='Bearer '+window.__KNOWHOW_EYE_TOKEN__;return h}
async function api(path,body,timeoutMs=30000){let res;const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),timeoutMs);
  try{res=await fetch(path,body===undefined?{headers:authHeaders(),signal:ctl.signal}:{method:'POST',headers:authHeaders({'content-type':'application/json'}),body:JSON.stringify(body),signal:ctl.signal})}catch(e){if(ctl.signal.aborted)throw new Error('tracker server did not answer within '+Math.round(timeoutMs/1000)+' s');serverState(false,'network');throw new Error('tracker server is not running ('+e.message+')')}finally{clearTimeout(timer)}
  if(res.status===401)setSaveError('⚠ Session expired (server restarted) – training is NOT being saved. Reload this page to reconnect & save.');
  else serverState(true);
  const out=await res.json().catch(()=>({}));if(!res.ok){const err=new Error(out.error||('HTTP '+res.status));err.status=res.status;throw err}return out}
// One health probe at a time, with a timeout: a slow/hung server must not accumulate pending requests (Chrome fails them with ERR_INSUFFICIENT_RESOURCES).
let healthBusy=false;
let disconnectedMonitors=[];
setInterval(()=>{if(healthBusy||document.hidden)return;healthBusy=true;fetch('/api/health',{headers:authHeaders(),signal:AbortSignal.timeout(2500)}).then(r=>{serverState(r.ok,r.ok?'':'HTTP '+r.status);if(r.ok)r.json().then(h=>{disconnectedMonitors=(h.monitorStatus||[]).filter(s=>!s.connected&&Object.keys(store.monitors||{}).includes(s.key));const el=document.getElementById('display-notice');if(el){if(disconnectedMonitors.length){el.textContent='Warning: trained monitor(s) not connected: '+disconnectedMonitors.map(s=>(s.label||s.key)).join(', ')+'. Eye tracking may land on the wrong screen.';el.style.display='block'}else{el.style.display='none'}}}).catch(()=>{})}).catch(e=>serverState(false,e&&e.name==='TimeoutError'?'not answering':'network')).finally(()=>{healthBusy=false})},3000);
async function loadStore(){
  try{const s=await api('/api/calibration');if(s&&s.monitors)store=s;epoch=s.epoch||null}catch(e){result.textContent=e.message}
  model=store.model||null;if(store.warning)result.textContent=store.warning;
}
const logQueue=[];
// Every dot, accuracy test and session event is appended to sessions.jsonl with camera/eye quality stats for offline review.
// Single-flight: events queue up while one /api/log request is outstanding and go out together in the next batch.
let logBusy=false;
function logEvent(type,data){logQueue.push(Object.assign({type,time:Date.now(),cams:camStats()},data));if(logQueue.length>500)logQueue.shift();flushLog()}
function flushLog(){if(logBusy||!logQueue.length)return;logBusy=true;const batch=logQueue.splice(0);
  api('/api/log',{events:batch},15000).then(()=>{logBusy=false;flushLog()},()=>{logQueue.unshift(...batch);if(logQueue.length>500)logQueue.splice(0,logQueue.length-500);logBusy=false;setTimeout(flushLog,5000)})}
function camConfig(){return cams.map(c=>({label:c.label,deviceId:c.deviceId,width:c.video.videoWidth,height:c.video.videoHeight}))}
async function save(s=session){if(!s||!s.samples.length)return;const r=s.rect,body={epoch,monitor:{x:r.left,y:r.top,width:r.width,height:r.height},label:s.label,cameras:camConfig(),samples:s.samples,model};
  if(s.run){try{body.session=sessionMeta(s)}catch(e){console.warn('session meta failed',e)}}
  try{const out=await api('/api/calibration',body,60000);if(out.store)store=out.store;epoch=out.epoch||epoch;localStorage.removeItem('eyePending');s.saveError=null;setSaveError(null)}
  catch(e){
    if(e.status===409){s.saveError='training was reset from another tab – these samples were discarded';setSaveError('⚠ Cannot save: '+s.saveError);s.stop=true;throw new Error(s.saveError)}
    if(e.status===422){s.saveError=e.message;setSaveError('⚠ Cannot save: '+e.message);s.stop=true;throw e}
    // Keep a local copy so a crashed/stopped server does not lose a long training run.
    try{localStorage.setItem('eyePending',JSON.stringify(body))}catch{}
    s.saveError=e.message;
    setSaveError(e.status===401?'⚠ Session expired (server restarted) – training is NOT being saved. Reload this page to reconnect & save.':'⚠ Cannot save training ('+e.message+') – reload once server is back.');
    throw e}}
async function restorePending(){const raw=localStorage.getItem('eyePending');if(!raw)return;let body;try{body=JSON.parse(raw)}catch{localStorage.removeItem('eyePending');return}
  if(body.epoch!==epoch){localStorage.removeItem('eyePending');return}
  try{const out=await api('/api/calibration',body);if(out.store)store=out.store;model=body.model||model;localStorage.removeItem('eyePending');setSaveError(null);result.textContent='Recovered '+body.samples.length+' unsaved training samples from the last session.'}catch(e){setSaveError('⚠ Could not recover unsaved training ('+(e&&e.message||'save failed')+') – reload to retry.')}}
let accList=[];
async function loadHistory(){try{const list=await api('/api/accuracy');if(!Array.isArray(list)||!list.length){$('history').innerHTML='';return}accList=list;if(phase!=='training'&&phase!=='testing')renderMonitors();
  const rows=list.slice(-12).reverse().map(t=>{const s=t.summary||{};return '<tr><td>'+new Date(t.time).toLocaleString()+'</td><td>'+(t.monitorIndex+1)+'</td><td>'+(t.cameras?t.cameras.length:1)+'</td><td>'+s.median+'</td><td>'+s.mean+'</td><td>'+s.p90+'</td><td>'+s.inBox+'%</td><td>'+s.in250+'%</td><td>'+s.jitter+'</td><td>'+s.monitorCorrect+'%</td><td>'+(t.dots||'')+'</td></tr>'}).join('');
  $('history').innerHTML='<div class="status" style="margin-bottom:0">Accuracy history (no-learning tests, px)</div><table><tr><th>when</th><th>mon</th><th>cams</th><th>median</th><th>mean</th><th>p90</th><th>in box</th><th>≤250</th><th>jitter</th><th>right mon</th><th>dots</th></tr>'+rows+'</table>'}catch{}}


// ---- sampling ----
function dot(cx,cy){const p=document.createElement('div');p.className='point shrink';p.style.left=cx+'px';p.style.top=cy+'px';stage.appendChild(p);return p}
// Frames carry their capture time; frames within BLINK_MARGIN ms of a blink are dropped (eyelids bias iris height),
// and the array reports how many were seen/dropped so the dot's quality can be scored.
const BLINK_MARGIN=120,HEAD_TOL={pos:.02,nose:.035,scale:.06};
async function gather(dur){const fr=[],blinks=[],until=performance.now()+dur;let seen=-1;
  while(performance.now()<until&&!session.stop){if(latest&&latest.id!==seen){seen=latest.id;const t=performance.now();if(latest.blink)blinks.push(t);else fr.push({t,c:latest.c})}await sleep(16)}
  const kept=fr.filter(f=>!blinks.some(b=>Math.abs(b-f.t)<BLINK_MARGIN)),out=kept.map(f=>f.c);
  out.seen=fr.length+blinks.length;out.blinkRej=fr.length-kept.length+blinks.length;return out}
// Drop frames whose iris position (per camera) is far from the fixation's median (glances, landmark glitches) or whose
// head moved relative to the dot's median (nose offset 6..8, face position/size 10..12). q (optional) receives stats.
function robust(frames,target,g,q){
  const st=q||{};st.total=frames.seen||frames.length;st.blinkRej=frames.blinkRej||0;st.irisRej=0;st.headRej=0;st.kept=0;st.disp=0;st.w=0;
  if(frames.length<6)return [];
  const N=frames.reduce((a,c)=>Math.max(a,c.length),0),lim=[];
  for(let i=0;i<N;i++){const fs=frames.filter(c=>c[i]).map(c=>c[i]);if(fs.length<4){lim.push(null);continue}
    const ax=fs.map(irisX),ay=fs.map(irisY),mx=median(ax),my=median(ay),dx=median(ax.map(v=>Math.abs(v-mx))),dy=median(ay.map(v=>Math.abs(v-my)));
    const med=k=>median(fs.map(f=>f[k]));
    lim.push({mx,my,dx,dy,tx:3*dx+2e-3,ty:3*dy+2e-3,hp:[10,11].map(med),hn:[6,7].map(med),hs:med(12)})}
  const iris=c=>c.every((f,i)=>!f||!lim[i]||(Math.abs(irisX(f)-lim[i].mx)<=lim[i].tx&&Math.abs(irisY(f)-lim[i].my)<=lim[i].ty));
  const head=c=>c.every((f,i)=>{const l=lim[i];if(!f||!l)return true;
    return Math.abs(f[10]-l.hp[0])<=HEAD_TOL.pos&&Math.abs(f[11]-l.hp[1])<=HEAD_TOL.pos&&Math.abs(f[6]-l.hn[0])<=HEAD_TOL.nose&&Math.abs(f[7]-l.hn[1])<=HEAD_TOL.nose&&Math.abs(f[12]/l.hs-1)<=HEAD_TOL.scale});
  const ok=frames.filter(c=>c.some((f,i)=>f&&lim[i]));
  const ir=ok.filter(iris);st.irisRej=ok.length-ir.length;
  const kept=ir.filter(head);st.headRej=ir.length-kept.length;st.kept=kept.length;
  const ds=lim.filter(Boolean).map(l=>Math.hypot(l.dx,l.dy));st.disp=ds.length?Math.max(...ds):0;
  // Quality weight 0.3..1: fraction of frames kept, penalised by fixation dispersion (MAD of iris position).
  st.w=Math.round(100*Math.max(.3,Math.min(1,(kept.length/Math.max(1,st.total))*1.25*(1-Math.min(.6,st.disp*12)))))/100;
  return kept.map(c=>({c:c.map((f,i)=>f&&lim[i]?f:null),x:target.x,y:target.y,g,w:st.w}));
}
// Why a dot was rejected, as a message the person can act on.
function failReason(st){if(!st.total||st.total<6)return st.blinkRej>st.total?'eyes closed / blinking – keep your eyes open':'face not found – keep your face in view of the camera';
  if(st.headRej>=st.irisRej&&st.headRej>st.kept)return 'head moved – keep your head still, move only your eyes';
  if(st.irisRej>st.kept)return 'eyes moved – hold your gaze on the yellow dot';
  return 'unstable – keep still and look at the dot'}
async function collect(fx,fy,g,settle,dur,keep){
  let last=null;
  for(let attempt=0;attempt<4;attempt++){
    const cx=fx*innerWidth,cy=fy*innerHeight,p=dot(cx,cy),target=toDesktop(cx,cy,session.rect);
    await sleep(settle);const frames=await gather(dur);
    if(session.stop){p.remove();return {rows:[]}}
    const st={},rows=robust(frames,target,g,st);st.g=g;last=st;
    // Accept a dot only if enough of its frames are clean (the last attempt takes what it can get).
    if(rows.length&&(st.kept>=.4*st.total||attempt===3)){
      (session.dotQ=session.dotQ||[]).push({g,x:+fx.toFixed(3),y:+fy.toFixed(3),kept:st.kept,total:st.total,blink:st.blinkRej,iris:st.irisRej,head:st.headRej,disp:+st.disp.toFixed(4),w:st.w,tries:attempt+1});
      if(!keep)p.remove();return {rows,p,target,cx,cy,q:st}}
    p.remove();banner.textContent='Retrying: '+failReason(st);await sleep(700);
  }
  if(last)(session.dotQ=session.dotQ||[]).push({g,rejected:true,total:last.total,blink:last.blinkRej,iris:last.irisRej,head:last.headRej,reason:failReason(last)});
  return {rows:[]};
}
function meanPred(rows){let prev=-1;const ps=rows.map(r=>{const q=predict(model,r.c,prev);if(q)prev=q.mon;return q}).filter(Boolean);return ps.length?{x:median(ps.map(p=>p.x)),y:median(ps.map(p=>p.y))}:null}
// ---- adaptive training: a 4×3 coverage map of honest (pre-learning) error per screen region ----
// Each region keeps the errors of dots the model had NOT yet learned when they were shown: seeded from the saved
// training's leave-one-dot-out errors, then every new dot's "px off before learning". The next dot goes to the
// worst region (uncovered first), so repeated dots land where the model is weak instead of at random.
const REG_C=4,REG_R=3,REG_RECENT=4;
const regionOf=(fx,fy)=>Math.min(REG_R-1,Math.floor(fy*REG_R))*REG_C+Math.min(REG_C-1,Math.floor(fx*REG_C));
function newCoverage(key,rect){const cov={regions:Array.from({length:REG_C*REG_R},()=>({errs:[],live:0})),last:-1,el:null};
  const rows=(store.monitors[key]&&store.monitors[key].samples)||[];
  if(rows.length>=20){const k=ncamOf(rows)>=2&&rows.filter(r=>has(r.c,'01')).length>=20?'01':rows.filter(r=>has(r.c,'0')).length>=20?'0':'1';
    wantDotErr=true;dotErrs=null;try{fitVariant(rows,k)}finally{wantDotErr=false}
    for(const d of dotErrs||[]){const fx=(d.x-rect.left)/rect.width,fy=(d.y-rect.top)/rect.height;if(fx<0||fx>1||fy<0||fy>1)continue;cov.regions[regionOf(fx,fy)].errs.push(d.e)}}
  return cov}
const regEst=r=>r.errs.length?avg(r.errs.slice(-REG_RECENT)):null;
// Covered = at least 3 dots seen there and the recent pre-learning error is within the target.
const regOk=(r,target)=>r.errs.length>=3&&regEst(r)<=target;
// (Errors are offset-free: see the training loop.)
function coverageTarget(){return Number($('target').value)||200}
function nextPoint(cov){const target=coverageTarget(),only=cov.only;
  const score=(r,i)=>(only&&!only.has(i)?-1e9:0)+(regOk(r,target)?0:1e6)+(r.errs.length<3?5e5-r.errs.length*1e5:0)+(regEst(r)||0)+Math.random()*30-(i===cov.last?2e6:0);
  let best=0;cov.regions.forEach((r,i)=>{if(score(r,i)>score(cov.regions[best],best))best=i});
  // Once everything is covered keep sampling, weighted toward the worst regions.
  if(cov.regions.every((r,i)=>(only&&!only.has(i))||regOk(r,target))){const w=cov.regions.map((r,i)=>i===cov.last||(only&&!only.has(i))?0:(regEst(r)||1)**2),t=w.reduce((a,b)=>a+b,0)*Math.random();let acc=0;for(let i=0;i<w.length;i++){acc+=w[i];if(acc>=t){best=i;break}}}
  cov.last=best;const c=best%REG_C,r=Math.floor(best/REG_C);
  return [Math.min(.97,Math.max(.03,(c+.1+.8*Math.random())/REG_C)),Math.min(.96,Math.max(.04,(r+.1+.8*Math.random())/REG_R))]}
function drawCoverage(cov){const target=coverageTarget();
  if(!cov.el){cov.el=document.createElement('div');cov.el.id='cov';cov.el.style.gridTemplateColumns='repeat('+REG_C+',1fr)';cov.el.style.gridTemplateRows='repeat('+REG_R+',1fr)';
    if(!covVisible)cov.el.classList.add('off');stage.appendChild(cov.el);for(let i=0;i<REG_C*REG_R;i++)cov.el.appendChild(document.createElement('div'))}
  cov.regions.forEach((r,i)=>{const e=regEst(r),d=cov.el.children[i],ok=regOk(r,target);
    d.style.background=e===null?'transparent':ok?'#42ff7914':e<=1.5*target?'#ffcc3718':'#ff6b6b1c';
    d.textContent=(e===null?'no data':Math.round(e)+' px')+' · '+r.errs.length+' dot'+(r.errs.length===1?'':'s')+(ok?' ✓':'')})}
let covVisible=true;
// Progress verdict for the HUD: covered regions, and whether new dots are still lowering the error.
function coverageVerdict(cov,errors){const target=coverageTarget(),ok=cov.regions.filter(r=>regOk(r,target)).length,n=cov.regions.length;
  let plateau=null;if(errors.length>=30){const a=avg(errors.slice(-15)),b=avg(errors.slice(-30,-15));if(a>=0.95*b)plateau=a}
  if(ok===n)return {done:true,text:'✓ ENOUGH DATA: all '+n+' regions predict within '+target+' px before learning – press Enter to finish (or keep going to refine)'};
  if(plateau!==null)return {done:true,text:'◼ PLATEAU: the last 15 dots were no better than the 15 before (~'+plateau+' px) – more dots here are not helping; press Enter and use Recenter / check the eye view'};
  return {done:false,text:'coverage '+ok+'/'+n+' regions within '+target+' px'}}
function inTol(p,t){const v=$('verify').value;if(v==='off')return true;if(v==='box')return Math.abs(p.x-t.x)<=46&&Math.abs(p.y-t.y)<=36;return Math.hypot(p.x-t.x,p.y-t.y)<=Number(v)}
function tolZone(cx,cy){const v=$('verify').value;if(v==='off')return null;const z=document.createElement('div');z.className='tol';const sx=innerWidth/session.rect.width,sy=innerHeight/session.rect.height;
  if(v==='box'){z.style.width=92*sx+'px';z.style.height=72*sy+'px';z.style.borderRadius='12px'}else{z.style.width=2*Number(v)*sx+'px';z.style.height=2*Number(v)*sy+'px';z.style.borderRadius='50%'}
  z.style.left=cx+'px';z.style.top=cy+'px';stage.appendChild(z);return z}
// Keep the dot up until the live estimate lands in the tolerance zone for ~6 frames (or time runs out).
// Frames seen while waiting are still labelled with the dot, so a miss turns into extra training data.
async function verify(p,target,g,cx,cy){
  if($('verify').value==='off'||!model)return {hit:null,ms:0,rows:[]};
  const limit=Number($('verifyTimeout').value)||5000,start=performance.now(),zone=tolZone(cx,cy);
  let streak=0,seen=-1,frames=[],recent=[],prev=-1;const extra=[];p.classList.add('verify');
  try{
    while(performance.now()-start<limit&&!session.stop){
      if(session.paused){await sleep(100);continue}
      if(latest&&latest.id!==seen&&!latest.blink){seen=latest.id;frames.push(latest.c);
        const q=predict(model,latest.c,prev);
        if(q){prev=q.mon;recent.push(q);if(recent.length>5)recent.shift()}
        if(recent.length>=3&&inTol({x:median(recent.map(r=>r.x)),y:median(recent.map(r=>r.y))},target)){
          if(++streak>=6){p.classList.add('hit');await sleep(160);extra.push(...robust(frames,target,g));return {hit:true,ms:performance.now()-start,rows:extra}}
        }else streak=0;
        // Still missing after ~1.5 s: fold the waiting frames into the model so the box can move toward the dot.
        if(frames.length>=45&&streak===0){const add=robust(frames.splice(0),target,g);session.samples.push(...add);model=fitAll()||model;recent=[]}
      }
      await sleep(16);
    }
    extra.push(...robust(frames,target,g));return {hit:false,ms:limit,rows:extra};
  }finally{if(zone)zone.remove()}
}
async function enterMonitor(i){
  const s=screens[i];const fs=s.obj?document.documentElement.requestFullscreen({screen:s.obj}):document.documentElement.requestFullscreen();
  try{await fs}catch(e){setStatus('Could not open fullscreen on Monitor '+(i+1)+': '+e.message+'. Drag this window to that monitor and try again.');return null}
  await sleep(450);return s.obj?s:(windowScreen()||s);
}
async function leaveMonitor(){session=null;phase='live';banner.style.display='none';hud.style.display='none';banner.style.background='';stage.querySelectorAll('.point,.pursuit,.pursuit-trail,.tol,#map,#cov').forEach(p=>p.remove());
  if(document.fullscreenElement)await document.exitFullscreen().catch(()=>{});$('panel').classList.remove('hidden')}


// ---- training ----
const QUICK=[[.1,.1],[.5,.1],[.9,.1],[.1,.5],[.5,.5],[.9,.5],[.1,.9],[.5,.9],[.9,.9]];
let trainedOk=false;
async function train(i,fresh,opts={}){
  trainedOk=false;if(phase==='training'||phase==='testing')return;if(savingNow){result.textContent='Still saving the last training run – try again in a moment.';return}const s=screens[i];
  const rect=await enterMonitor(i);if(!rect)return;
  {const bad=rectProblem(rect);if(bad){await leaveMonitor();result.textContent='Training not started: '+bad;logEvent('rect-rejected',{monitor:keyOf(rect),inner:[innerWidth,innerHeight],why:bad});return}}
  const key=keyOf(rect),N=screens.length,existing=(!fresh&&store.monitors[key]&&store.monitors[key].samples)||[];
  // New training is recorded in today's posture, so this monitor's old drift correction no longer applies.
  if(model&&model.bias)model.bias=model.bias.filter(b=>b.key!==key);
  const run=Date.now().toString(36);
  session={key,rect,label:s.label,index:i,samples:existing.slice(),stop:false,paused:false,run,startedAt:Date.now(),refine:!!opts.refine,hits:0,tried:0,n:0};
  phase='training';$('panel').classList.add('hidden');banner.style.display='block';hud.style.display='block';
  const title=(opts.refine?'REFINING WEAK REGIONS · ':'')+'TRAINING MONITOR '+(i+1)+' of '+N+' · '+s.label+' ('+rect.width+'×'+rect.height+') · '+cams.length+' camera'+(cams.length>1?'s':'');
  let n=0,hits=0,tried=0;const errors=[],hitMs=[];
  logEvent('train-start',{run,monitor:key,fresh:!!fresh,existingSamples:existing.length,verify:$('verify').value,target:coverageTarget()});
  fastFit=true;
  try{
    if(!existing.length){
      model=fitAll();
      for(let q=0;q<QUICK.length&&!session.stop;q++){banner.textContent=title+' · quick calibration '+(q+1)+'/'+QUICK.length+' – look at the dot';hud.textContent='Building the first model… keep your head still and follow the dots with your eyes';
        const c=await collect(QUICK[q][0],QUICK[q][1],key+'#'+run+':q'+q,650,800,false);session.samples.push(...c.rows);
        if(c.rows.length)logEvent('dot',{run,monitor:key,dot:'q'+q,target:c.target,frames:c.rows.length,camFrames:cams.map((_,k)=>c.rows.filter(r=>r.c[k]).length)})}
      model=fitAll()||model;
    }
    const cov=newCoverage(key,rect);session.cov=cov;let announced=false,fails=0;
    if(opts.refine){const only=weakRegions(key,cov);cov.only=only;session.refineRegions=[...only];
      if(!only.size){await leaveMonitor();result.textContent='No weak regions on Monitor '+(i+1)+': every region is within the target.';return}}
    drawCoverage(cov);const budget=opts.budget||36;const resid=[],shapes=[];session.shapes=shapes;
    while(!session.stop){
      if(session.paused){banner.textContent=title+' · PAUSED – press Space to resume';await sleep(150);continue}
      const [fx,fy]=nextPoint(cov),reg=cov.last;
      if(!n)banner.textContent=title+' · training – look at the dot (dots go to the weakest region; the grid shows the error per region before learning)';
      const g=key+'#'+run+':'+n,c=await collect(fx,fy,g,700,600,true);
      if(!c.rows.length){const q=(session.dotQ||[]).slice(-1)[0];if(++fails>=4){fails=0;session.paused=true;banner.textContent=title+' · PAUSED – '+((q&&q.reason)||'could not get clean samples')+' · fix it, then press Space to resume'}continue}fails=0;
      let err=null,pre=null,shape=null;if(model){pre=meanPred(c.rows);if(pre){const dx=pre.x-c.target.x,dy=pre.y-c.target.y;err=Math.hypot(dx,dy);errors.push(err);
        // Region error excludes this session's constant offset (median of the last 10 dots' residuals): that part is
        // posture drift which Recenter fixes, not something more dots in a region can teach the model.
        const rec=resid.slice(-10);shape=rec.length>=5?Math.hypot(dx-median(rec.map(r=>r[0])),dy-median(rec.map(r=>r[1]))):err;resid.push([dx,dy]);shapes.push(shape);
        cov.regions[reg].errs.push(shape);cov.regions[reg].live++;drawCoverage(cov)}}
      session.samples.push(...c.rows);model=fitAll()||model;
      const v=await verify(c.p,c.target,g,c.cx,c.cy);c.p.remove();
      if(v.rows.length){session.samples.push(...v.rows);model=fitAll()||model}
      if(v.hit!==null){tried++;if(v.hit){hits++;hitMs.push(v.ms)}}
      n++;session.hits=hits;session.tried=tried;session.n=n;
      logEvent('dot',{run,monitor:key,dot:n,target:{x:Math.round(c.target.x),y:Math.round(c.target.y)},pred:pre&&{x:Math.round(pre.x),y:Math.round(pre.y)},preErr:err===null?null:Math.round(err),hit:v.hit,ms:Math.round(v.ms),frames:c.rows.length+v.rows.length,
        camFrames:cams.map((_,k)=>c.rows.concat(v.rows).filter(r=>r.c[k]).length),cv:model&&(model.routedCvErrorPx??model.cvErrorPx)});
      const verdict=coverageVerdict(cov,shapes);banner.textContent=title+' · '+verdict.text;banner.style.background=verdict.done?'#0d3b1e':'';
      if(verdict.done&&!announced){announced=true;logEvent('coverage',{run,monitor:key,dot:n,verdict:verdict.text,regions:cov.regions.map(r=>({est:regEst(r)&&Math.round(regEst(r)),n:r.errs.length}))})}
      const offTxt=resid.length>=5?' · session offset ('+Math.round(median(resid.slice(-10).map(r=>r[0])))+', '+Math.round(median(resid.slice(-10).map(r=>r[1])))+') px'+(median(resid.slice(-10).map(r=>r[1]))>0?' (reads low)':' (reads high)'):'';
      hud.textContent='dot '+n+(err===null?'':' · '+Math.round(err)+' px off before learning'+(shape!==null&&shape!==err?' ('+Math.round(shape)+' without the offset)':''))+offTxt+' · recent avg '+avg(errors.slice(-8))+' px (first '+avg(errors.slice(0,8))+')'
        +(tried?' · registered '+hits+'/'+tried+' ('+(v.hit?'✓ last':'✗ last')+' · '+Math.round(100*hits/tried)+'%'+(hitMs.length?', avg '+(avg(hitMs)/1000).toFixed(1)+' s':'')+')':'')+' · '+cvText(model)+(session.saveError?' · ⚠ NOT SAVED: '+session.saveError:'')+' · Space pause · Enter/Esc finish';
      if(opts.refine&&(n>=budget||[...cov.only].every(r=>regOk(cov.regions[r],coverageTarget())))){banner.textContent=title+' · done – '+(n>=budget?'dot budget reached':'weak regions are within the target')+'. Saving…';await sleep(900);session.stop=true}
      if(n%8===0)save().catch(e=>console.warn('autosave failed',e));
    }
    // Return to the setup screen right away; the (large) save finishes in the background.
    const sess=session;await leaveMonitor();renderMonitors();
    result.textContent='Saving Monitor '+(i+1)+' training…';
    savingNow=true;try{await save(sess)}finally{savingNow=false}
    // Full refit (with the kernel correction layer, skipped during training for speed) from the saved store.
    fastFit=false;try{const full=fitAll();if(full){model=full;await api('/api/model',{epoch,model,cameras:camConfig()})}}catch(e){console.warn('full refit failed',e)}
    trainedOk=true;result.textContent='Saved Monitor '+(i+1)+': '+new Set(sess.samples.map(r=>r.g)).size+' dots'+(errors.length?' · pre-learning error went from ~'+avg(errors.slice(0,8))+' px to ~'+avg(errors.slice(-8))+' px':'')+(tried?' · dots registered in zone: '+hits+'/'+tried:'')+(sess.cov?' · '+coverageVerdict(sess.cov,sess.shapes||[]).text.replace(/ – press Enter.*$/,''):'')+(model&&model.fit===MODEL_FIT?' · '+cvText(model):'')+'. Now run Test accuracy for an honest number.';
    try{logEvent('train-end',{run,monitor:key,dots:n,hits,tried,regions:sess.cov&&sess.cov.regions.map(r=>({est:regEst(r)&&Math.round(regEst(r)),n:r.errs.length,live:r.live})),krr:!!(model&&Object.values(model.variants).some(v=>v.krr)),cv:model&&(model.routedCvErrorPx??model.cvErrorPx),variants:model&&model.variants&&Object.fromEntries(Object.entries(model.variants).map(([k,v])=>[k,v.cvErrorPx]))})}catch(e){console.warn('train-end log failed',e)}
  }catch(e){result.textContent='Training was NOT saved: '+e.message+(localStorage.getItem('eyePending')?' – a local copy is kept and will be uploaded when the server is back (reload this page).':'')}
  finally{fastFit=false;if(session)await leaveMonitor();renderMonitors()}
}

// ---- smooth-pursuit ("follow target") training data generator ----
// Continuous multi-phase trajectory: warm-up -> perimeter with corner slowdowns -> Lissajous weave -> counter-Lissajous.
const PURSUIT_DURATION_MS=45000,PURSUIT_LAG_MS=65,PURSUIT_WARMUP_MS=1600;
const smoothstep=t=>t*t*(3-2*t);
function pursuitPoint(u){
  u=Math.max(0,Math.min(1,u));
  const lerp2=(a,b,t)=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
  const TL=[.04,.05],TR=[.96,.05],BR=[.96,.95],BL=[.04,.95],C=[.5,.5];
  if(u<.06)return lerp2(C,TL,smoothstep(u/.06));
  if(u<.14)return lerp2(TL,TR,smoothstep((u-.06)/.08));
  if(u<.22)return lerp2(TR,BR,smoothstep((u-.14)/.08));
  if(u<.30)return lerp2(BR,BL,smoothstep((u-.22)/.08));
  if(u<.38)return lerp2(BL,TL,smoothstep((u-.30)/.08));
  if(u<.44)return lerp2(TL,C,smoothstep((u-.38)/.06));
  if(u<.76){const s=(u-.44)/.32,a=s*Math.PI*2;return [.5+.45*Math.sin(3*a),.5+.44*Math.sin(2*a)]}
  const s=(u-.76)/.24,a=s*Math.PI*2;return [.5+.44*Math.sin(2*a),.5+.44*Math.sin(3*a)];
}
function pursuitPhaseName(u){
  if(u<.06)return 'lock-on';
  if(u<.38)return 'edges & corners';
  if(u<.44)return 'diagonal';
  if(u<.76)return 'Lissajous sweep';
  return 'cross-sweep';
}
function lookupTarget(hist,t){
  if(!hist.length)return null;
  if(t<=hist[0].t)return hist[0];
  for(let i=hist.length-1;i>0;i--){
    if(hist[i-1].t<=t){
      const a=hist[i-1],b=hist[i],dt=b.t-a.t,f=dt>0?(t-a.t)/dt:0;
      return {x:a.x+(b.x-a.x)*f,y:a.y+(b.y-a.y)*f,fx:a.fx+(b.fx-a.fx)*f,fy:a.fy+(b.fy-a.fy)*f};
    }
  }
  return hist[hist.length-1];
}
function robustPursuit(items,g){
  if(items.length<5)return [];
  const N=items.reduce((a,it)=>Math.max(a,it.c.length),0),lim=[];
  for(let i=0;i<N;i++){
    const fs=items.filter(it=>it.c[i]).map(it=>it.c[i]);
    if(fs.length<4){lim.push(null);continue}
    const ax=fs.map(irisX),ay=fs.map(irisY),mx=median(ax),my=median(ay),dx=median(ax.map(v=>Math.abs(v-mx))),dy=median(ay.map(v=>Math.abs(v-my)));
    const med=k=>median(fs.map(f=>f[k]));
    lim.push({mx,my,dx,dy,tx:3.5*dx+4e-3,ty:3.5*dy+4e-3,hp:[10,11].map(med),hn:[6,7].map(med),hs:med(12)});
  }
  const kept=items.filter(it=>it.c.some((f,i)=>f&&lim[i])
    &&it.c.every((f,i)=>!f||!lim[i]||(Math.abs(irisX(f)-lim[i].mx)<=lim[i].tx&&Math.abs(irisY(f)-lim[i].my)<=lim[i].ty))
    &&it.c.every((f,i)=>{const l=lim[i];if(!f||!l)return true;
      return Math.abs(f[10]-l.hp[0])<=HEAD_TOL.pos&&Math.abs(f[11]-l.hp[1])<=HEAD_TOL.pos&&Math.abs(f[6]-l.hn[0])<=HEAD_TOL.nose&&Math.abs(f[7]-l.hn[1])<=HEAD_TOL.nose&&Math.abs(f[12]/l.hs-1)<=HEAD_TOL.scale}));
  if(kept.length<4)return [];
  const w=Math.round(100*Math.max(.35,Math.min(.95,(kept.length/Math.max(1,items.length))*1.1)))/100;
  return kept.map(it=>({c:it.c.map((f,i)=>f&&lim[i]?f:null),x:it.tx,y:it.ty,g,w}));
}
async function trainFollow(i){
  trainedOk=false;if(phase==='training'||phase==='testing')return;if(savingNow){result.textContent='Still saving the last training run – try again in a moment.';return}
  const s=screens[i],rect=await enterMonitor(i);if(!rect)return;
  {const bad=rectProblem(rect);if(bad){await leaveMonitor();result.textContent='Follow training not started: '+bad;logEvent('rect-rejected',{monitor:keyOf(rect),inner:[innerWidth,innerHeight],why:bad});return}}
  const key=keyOf(rect),N=screens.length,existing=(store.monitors[key]&&store.monitors[key].samples)||[];
  if(model&&model.bias)model.bias=model.bias.filter(b=>b.key!==key);
  const run=Date.now().toString(36);
  session={key,rect,label:s.label,index:i,samples:existing.slice(),stop:false,paused:false,run,startedAt:Date.now(),follow:true,hits:0,tried:0,n:0};
  phase='training';$('panel').classList.add('hidden');banner.style.display='block';hud.style.display='block';
  const title='FOLLOW TARGET · MONITOR '+(i+1)+' of '+N+' · '+s.label+' ('+rect.width+'×'+rect.height+')';
  logEvent('train-start',{run,monitor:key,mode:'follow',existingSamples:existing.length,target:coverageTarget()});
  fastFit=true;
  const targetEl=document.createElement('div');targetEl.className='pursuit';stage.appendChild(targetEl);
  const trails=Array.from({length:4},(_,k)=>{const el=document.createElement('div');el.className='pursuit-trail';const sz=18-k*3;el.style.width=sz+'px';el.style.height=sz+'px';el.style.opacity=(0.35-k*0.08).toFixed(2);stage.appendChild(el);return el});
  try{
    const cov=newCoverage(key,rect);session.cov=cov;drawCoverage(cov);
    let elapsed=0,lastTick=performance.now(),seen=-1,buckets=0,addedFrames=0;
    const hist=[],blinks=[],bucket=[],errors=[];
    let bucketOrigin=null;
    const flushBucket=()=>{
      if(!bucket.length)return;
      const clean=bucket.splice(0).filter(it=>!blinks.some(b=>Math.abs(b-it.t)<BLINK_MARGIN));
      if(clean.length<5)return;
      const g=key+'#'+run+':f'+buckets,rows=robustPursuit(clean,g);
      if(!rows.length)return;
      const mid=clean[Math.floor(clean.length/2)];
      if(model){const pre=meanPred(rows);if(pre){const err=Math.hypot(pre.x-mid.tx,pre.y-mid.ty);errors.push(err);cov.regions[regionOf(mid.fx,mid.fy)].errs.push(err);cov.regions[regionOf(mid.fx,mid.fy)].live++;drawCoverage(cov)}}
      session.samples.push(...rows);addedFrames+=rows.length;buckets++;session.n=buckets;
      if(buckets%8===0)model=fitAll()||model;
    };
    while(!session.stop&&elapsed<PURSUIT_DURATION_MS){
      const now=performance.now(),dt=Math.min(100,now-lastTick);lastTick=now;
      if(session.paused){targetEl.classList.add('paused');banner.textContent=title+' · PAUSED – press Space to resume';await sleep(50);continue}
      targetEl.classList.remove('paused');
      elapsed+=dt;
      const u=Math.min(1,elapsed/PURSUIT_DURATION_MS),[fx,fy]=pursuitPoint(u),cx=fx*innerWidth,cy=fy*innerHeight;
      targetEl.style.left=cx+'px';targetEl.style.top=cy+'px';
      const dPos=toDesktop(cx,cy,rect);
      hist.push({t:now,x:dPos.x,y:dPos.y,fx,fy,cx,cy});
      if(hist.length>40)hist.shift();
      trails.forEach((tr,k)=>{const h=hist[Math.max(0,hist.length-1-(k+1)*3)];if(h){tr.style.left=h.cx+'px';tr.style.top=h.cy+'px'}});
      if(latest&&latest.id!==seen){
        seen=latest.id;
        if(latest.blink){blinks.push(now);if(blinks.length>30)blinks.shift();targetEl.classList.add('lost')}
        else{
          targetEl.classList.remove('lost');
          if(elapsed>=PURSUIT_WARMUP_MS){
            const lagTarget=lookupTarget(hist,now-PURSUIT_LAG_MS);
            if(lagTarget){
              bucket.push({t:now,c:latest.c,tx:lagTarget.x,ty:lagTarget.y,fx:lagTarget.fx,fy:lagTarget.fy});
              if(!bucketOrigin)bucketOrigin=[lagTarget.fx,lagTarget.fy];
              const dist=Math.hypot(lagTarget.fx-bucketOrigin[0],lagTarget.fy-bucketOrigin[1]);
              if(bucket.length>=16||dist>=.035){flushBucket();bucketOrigin=null}
            }
          }
        }
      }else if(!latest||now-latest.t>400){targetEl.classList.add('lost')}
      const rem=Math.max(0,Math.ceil((PURSUIT_DURATION_MS-elapsed)/1000));
      banner.textContent=title+' · '+pursuitPhaseName(u)+' · '+rem+' s left – keep your eyes on the center dot';
      hud.textContent='clusters '+buckets+' · frames '+addedFrames+(errors.length?' · recent avg '+avg(errors.slice(-10))+' px':'')+' · '+cvText(model)+(session.saveError?' · ⚠ NOT SAVED: '+session.saveError:'')+' · Space pause · Enter/Esc finish';
      await new Promise(r=>requestAnimationFrame(r));
    }
    flushBucket();
    const sess=session;await leaveMonitor();renderMonitors();
    result.textContent='Saving Monitor '+(i+1)+' follow training ('+buckets+' clusters, '+addedFrames+' frames)…';
    savingNow=true;try{await save(sess)}finally{savingNow=false}
    fastFit=false;try{const full=fitAll();if(full){model=full;await api('/api/model',{epoch,model,cameras:camConfig()})}}catch(e){console.warn('full refit failed',e)}
    trainedOk=true;result.textContent='Saved Monitor '+(i+1)+' follow training: +'+buckets+' clusters ('+addedFrames+' frames, '+new Set(sess.samples.map(r=>r.g)).size+' total dots)'+(errors.length?' · recent error ~'+avg(errors.slice(-10))+' px':'')+(model&&model.fit===MODEL_FIT?' · '+cvText(model):'')+'. Now run Test accuracy for an honest number.';
    try{logEvent('train-end',{run,monitor:key,mode:'follow',dots:buckets,frames:addedFrames,cv:model&&(model.routedCvErrorPx??model.cvErrorPx)})}catch(e){console.warn('train-end log failed',e)}
  }catch(e){result.textContent='Follow training was NOT saved: '+e.message+(localStorage.getItem('eyePending')?' – a local copy is kept and will be uploaded when the server is back (reload this page).':'')}
  finally{fastFit=false;if(session)await leaveMonitor();renderMonitors()}
}


// ---- accuracy test (no learning) ----
const TEST_PTS=[];for(const y of [.1,.5,.9])for(const x of [.08,.36,.64,.92])TEST_PTS.push([x,y]);
async function testAccuracy(i){
  if(phase==='training'||phase==='testing'||!model)return;const s=screens[i];
  const rect=await enterMonitor(i);if(!rect)return;
  {const bad=rectProblem(rect);if(bad){await leaveMonitor();result.textContent='Test not started: '+bad;return}}
  const key=keyOf(rect),pts=[];
  session={key,rect,label:s.label,index:i,samples:[],stop:false,paused:false,test:true};
  phase='testing';$('panel').classList.add('hidden');banner.style.display='block';hud.style.display='block';
  const hideGaze=gaze.style.visibility;gaze.style.visibility='hidden';
  try{
    for(let k=0;k<TEST_PTS.length&&!session.stop;k++){
      banner.textContent='ACCURACY TEST · Monitor '+(i+1)+' · point '+(k+1)+'/'+TEST_PTS.length+' – look at the dot (nothing is learned; the gaze box is hidden so it cannot pull your eyes)';
      hud.textContent='Measuring the current model as-is · Esc to abort';
      const cx=TEST_PTS[k][0]*innerWidth,cy=TEST_PTS[k][1]*innerHeight,p=dot(cx,cy),target=toDesktop(cx,cy,rect);
      await sleep(900);const frames=await gather(1000);p.remove();if(session.stop)break;
      let prev=-1;const preds=frames.map(c=>{const q=predict(model,c,prev);if(q)prev=q.mon;return q}).filter(Boolean);
      if(preds.length<6){pts.push({target,cx,cy,miss:true});continue}
      const mx=median(preds.map(q=>q.x)),my=median(preds.map(q=>q.y));
      const jitter=Math.sqrt(preds.reduce((a,q)=>a+(q.x-mx)**2+(q.y-my)**2,0)/preds.length);
      const right=preds.filter(q=>q.mon<0?!!(screenAt(q.x,q.y)&&keyOf(screenAt(q.x,q.y))===key):model.perMonitor[q.mon].key===key).length/preds.length;
      // Also score each single camera so you can see whether the second camera helps.
      const perCam={};for(const v of Object.keys((model.perMonitor&&model.perMonitor.find(p=>p.key===key)||model).variants)){const vs=(model.perMonitor&&model.perMonitor.find(p=>p.key===key)||model).variants,ps=frames.filter(c=>has(c,v)).map(c=>applyModel(vs[v],vec(c,v,isFull(vs[v],v))));
        if(ps.length>=6)perCam[v]=Math.round(Math.hypot(median(ps.map(q=>q.x))-target.x,median(ps.map(q=>q.y))-target.y))}
      pts.push({target,cx,cy,pred:{x:mx,y:my},err:Math.hypot(mx-target.x,my-target.y),dx:mx-target.x,dy:my-target.y,jitter,right,frames:frames.length,raw:frames,perCam,variant:median(preds.map(q=>q.v.length))>1?'01':preds[0].v});
      await sleep(150);
    }
    const ok=pts.filter(q=>!q.miss);
    if(ok.length>=4&&!session.stop){
      const errs=ok.map(q=>q.err).sort((a,b)=>a-b),pct=f=>Math.round(100*ok.filter(f).length/ok.length);
      const third=(lo,hi)=>{const v=ok.filter(q=>q.cx>=lo*innerWidth&&q.cx<hi*innerWidth).map(q=>q.err);return v.length?Math.round(median(v)):null};
      const camMed={};ok.forEach(q=>Object.entries(q.perCam).forEach(([k,v])=>{(camMed[k]=camMed[k]||[]).push(v)}));Object.keys(camMed).forEach(k=>{camMed[k]=Math.round(median(camMed[k]))});
      // Constant offset vs. shape error: the median shift, and what the error would be with that shift removed.
      const offX=median(ok.map(q=>q.dx)),offY=median(ok.map(q=>q.dy)),oldBias=biasFor(model,key);
      const summary={points:ok.length,missed:pts.length-ok.length,median:Math.round(median(errs)),mean:avg(errs),p90:Math.round(errs[Math.min(errs.length-1,Math.floor(errs.length*.9))]),
        meanDx:avg(ok.map(q=>Math.abs(q.dx))),meanDy:avg(ok.map(q=>Math.abs(q.dy))),biasX:avg(ok.map(q=>q.dx)),biasY:avg(ok.map(q=>q.dy)),
        inBox:pct(q=>Math.abs(q.dx)<=46&&Math.abs(q.dy)<=36),in150:pct(q=>q.err<=150),in250:pct(q=>q.err<=250),jitter:avg(ok.map(q=>q.jitter)),monitorCorrect:Math.round(100*ok.reduce((a,q)=>a+q.right,0)/ok.length),
        pctOfWidth:Math.round(1000*median(errs)/rect.width)/10,left:third(0,.34),center:third(.34,.67),right:third(.67,1.01),byCamera:camMed,
        offsetX:Math.round(offX),offsetY:Math.round(offY),medianWithoutOffset:Math.round(median(ok.map(q=>Math.hypot(q.dx-offX,q.dy-offY)))),driftCorrection:oldBias?[oldBias.dx,oldBias.dy]:null};
      // Error map: white = where you looked, red = what the model estimated.
      const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.id='map';
      svg.innerHTML=ok.map(q=>{const l=toLocal(q.pred,rect),sx=innerWidth/rect.width;return '<line x1="'+q.cx+'" y1="'+q.cy+'" x2="'+l.x+'" y2="'+l.y+'" stroke="#ff6b6b" stroke-width="2"/><circle cx="'+l.x+'" cy="'+l.y+'" r="'+Math.max(6,q.jitter*sx)+'" fill="#ff6b6b33" stroke="#ff6b6b"/><rect x="'+(q.cx-46*sx)+'" y="'+(q.cy-36*sx)+'" width="'+92*sx+'" height="'+72*sx+'" fill="none" stroke="#42ff7966" stroke-dasharray="4"/><circle cx="'+q.cx+'" cy="'+q.cy+'" r="7" fill="#fff"/><text x="'+(q.cx+12)+'" y="'+(q.cy-10)+'" fill="#fff" font-size="13">'+Math.round(q.err)+' px</text>'}).join('');
      stage.appendChild(svg);
      const line='Monitor '+(i+1)+' accuracy: median '+summary.median+' px ('+summary.pctOfWidth+'% of width) · mean '+summary.mean+' · p90 '+summary.p90+' · left/centre/right '+summary.left+'/'+summary.center+'/'+summary.right+' · offset ('+summary.offsetX+', '+summary.offsetY+') → '+summary.medianWithoutOffset+' px median without it · ≤250px '+summary.in250+'% · jitter '+summary.jitter+' px · right monitor '+summary.monitorCorrect+'%'
        +(Object.keys(camMed).length>1?' · by camera '+Object.entries(camMed).map(([k,v])=>variantName(k)+' '+v).join(', '):'');
      banner.textContent='Test done – white dot = target, red = estimate, circle = jitter. Press A to apply the measured offset as drift correction, any other key to return.';hud.textContent=line;result.textContent=line;
      const dots=Object.values(store.monitors).reduce((a,m)=>a+new Set(m.samples.map(x=>x.g)).size,0);
      const entry={time:Date.now(),monitorIndex:i,monitor:key,label:s.label,summary,regions:testRegions(ok),display:{x:rect.left,y:rect.top,w:rect.width,h:rect.height},dots,cameras:camConfig(),camStats:camStats(),cv:model.routedCvErrorPx!=null?model.routedCvErrorPx:model.cvErrorPx,routed:!!model.perMonitor,verify:$('verify').value,
        points:ok.map(q=>({tx:Math.round(q.target.x),ty:Math.round(q.target.y),px:Math.round(q.pred.x),py:Math.round(q.pred.y),jitter:Math.round(q.jitter),right:q.right,perCam:q.perCam,variant:q.variant}))};
      api('/api/accuracy',entry).then(loadHistory).catch(e=>{result.textContent=line+NL+'⚠ result not saved: '+e.message});
      // Raw per-camera features of every test fixation, so models can be compared offline against real test data.
      const r5=v=>Math.round(v*1e5)/1e5;
      logEvent('test-frames',{monitor:key,time:entry.time,points:ok.map(q=>({tx:Math.round(q.target.x),ty:Math.round(q.target.y),c:q.raw.map(c=>c.map(f=>f&&f.map(r5)))}))});
      session.stop=false;session.anyKey=false;session.lastKey=null;const until=performance.now()+30000;
      while(!session.anyKey&&!session.stop&&performance.now()<until)await sleep(100);
      if(session.lastKey==='a'||session.lastKey==='A'){
        const dx=(oldBias?oldBias.dx:0)-offX,dy=(oldBias?oldBias.dy:0)-offY;
        try{await setBias(key,rect,dx,dy,'test');result.textContent=line+NL+'Applied drift correction ('+Math.round(dx)+', '+Math.round(dy)+') px to Monitor '+(i+1)+'. Press Done to hand it to the desktop tracker.'}
        catch(e){result.textContent=line+NL+'⚠ drift correction not saved: '+e.message}}
    }else if(!session.stop)result.textContent='Accuracy test failed: face was not found for most points.';
  }finally{gaze.style.visibility=hideGaze;await leaveMonitor();renderMonitors()}
}
// ---- recenter: measure today's constant offset on a few dots and correct it (no retraining) ----
// 5 points (centre + 4 inset corners), ~1.4 s each = ~7 s; the fit is an affine (scale/shear/offset), not just an offset.
const RECENTER_PTS=[[.5,.5],[.15,.15],[.85,.15],[.15,.85],[.85,.85]];
function setBias(key,rect,dx,dy,source,affine){const lim=v=>Math.max(-800,Math.min(800,Math.round(v)));
  const b=(model.bias||[]).filter(e=>e.key!==key);const e0={key,monitor:rectOf(rect),dx:lim(dx),dy:lim(dy),time:Date.now(),source};if(affine)e0.affine=affine;b.push(e0);model.bias=b;
  logEvent('drift-correction',{monitor:key,dx:lim(dx),dy:lim(dy),source});
  return api('/api/model',{epoch,model,cameras:camConfig()})}
async function recenter(i){
  if(phase==='training'||phase==='testing'||!model)return;const s=screens[i];
  const rect=await enterMonitor(i);if(!rect)return;
  {const bad=rectProblem(rect);if(bad){await leaveMonitor();result.textContent='Recenter not started: '+bad;return}}
  const key=keyOf(rect),raw=Object.assign({},model,{bias:null}),res=[];
  session={key,rect,label:s.label,index:i,samples:[],stop:false,paused:false,test:true};
  phase='testing';$('panel').classList.add('hidden');banner.style.display='block';hud.style.display='block';
  const hideGaze=gaze.style.visibility;gaze.style.visibility='hidden';
  try{
    for(let k=0;k<RECENTER_PTS.length&&!session.stop;k++){
      banner.textContent='RECENTER · Monitor '+(i+1)+' · '+(k+1)+'/'+RECENTER_PTS.length+' – look at the dot';
      hud.textContent='Measuring today’s offset (posture, seat height) · nothing is retrained · Esc to abort';
      const cx=RECENTER_PTS[k][0]*innerWidth,cy=RECENTER_PTS[k][1]*innerHeight,p=dot(cx,cy),target=toDesktop(cx,cy,rect);
      await sleep(800);const frames=await gather(600);p.remove();if(session.stop)break;
      let prev=-1;const ps=frames.map(c=>{const q=predict(raw,c,prev);if(q)prev=q.mon;return q}).filter(q=>q&&(q.mon<0||raw.perMonitor[q.mon].key===key));
      if(ps.length>=6)res.push({px:median(ps.map(q=>q.x)),py:median(ps.map(q=>q.y)),tx:target.x,ty:target.y});
      await sleep(120);
    }
    if(res.length>=4){
      const fit=fitAffineRecenter(res,rect),A=fit.affine,before=Math.round(median(res.map(q=>Math.hypot(q.tx-q.px,q.ty-q.py))));
      const after=Math.round(median(res.map(q=>{const o=applyBias({monitor:rectOf(rect),affine:A,dx:fit.dx,dy:fit.dy},{x:q.px,y:q.py});return Math.hypot(q.tx-o.x,q.ty-o.y)})));
      await setBias(key,rect,fit.dx,fit.dy,'recenter',{a:A.a,b:A.b,c:A.c,d:A.d,tx:Math.round(A.tx),ty:Math.round(A.ty)});
      const f2=v=>(Math.round(v*100)/100);
      result.textContent='Monitor '+(i+1)+' recentered from '+res.length+' dots: median error '+before+' px → '+after+' px. Offset ('+Math.round(fit.dx)+', '+Math.round(fit.dy)+') px, affine [a '+f2(A.a)+', b '+f2(A.b)+', c '+f2(A.c)+', d '+f2(A.d)+']. Press Done to hand it to the desktop tracker.';
    }else if(!session.stop)result.textContent='Recenter failed: your gaze was not routed to Monitor '+(i+1)+' (or the face was lost) on most dots. Nothing changed.';
    else result.textContent='Recenter aborted. Nothing changed.';
  }catch(e){result.textContent='Recenter could not be saved: '+e.message}
  finally{gaze.style.visibility=hideGaze;await leaveMonitor();renderMonitors()}
}
document.addEventListener('keydown',e=>{
  if(!session){if(e.key==='d'||e.key==='D')toggleDiag();return}
  session.anyKey=true;session.lastKey=e.key;
  if(e.key==='d'||e.key==='D')toggleDiag();
  else if((e.key==='h'||e.key==='H')&&session.cov){covVisible=!covVisible;if(session.cov.el)session.cov.el.classList.toggle('off',!covVisible)}
  else if(e.code==='Space'){e.preventDefault();session.paused=!session.paused}else if(e.key==='Enter'||e.key==='Escape'){e.preventDefault();session.stop=true}});
document.addEventListener('fullscreenchange',()=>{if(session&&!document.fullscreenElement)session.stop=true});



// ---- eye view diagnostics: what each camera actually sees ----
const eyesCanvas=$('eyes'),ectx=eyesCanvas.getContext('2d',{willReadFrequently:true}),diagText=$('diagText');
let diagOn=true,lastDiag=0;
function toggleDiag(){diagOn=!diagOn;$('diag').classList.toggle('hidden',!diagOn);$('diagToggle').textContent=(diagOn?'Hide':'Show')+' eye view (D)'}
function drawEye(video,l,a,b,top,bot,iris,ring,dx,dy,vw,vh){
  const W=184,H=123,ax=l[a].x*vw,ay=l[a].y*vh,bx=l[b].x*vw,by=l[b].y*vh,ew=Math.hypot(bx-ax,by-ay),sw=ew*1.9,sh=sw*H/W,cx=(ax+bx)/2,cy=(ay+by)/2,sx=cx-sw/2,sy=cy-sh/2,k=W/sw;
  ectx.imageSmoothingEnabled=false;ectx.drawImage(video,sx,sy,sw,sh,dx,dy,W,H);
  const P=i=>[dx+(l[i].x*vw-sx)*k,dy+(l[i].y*vh-sy)*k];
  let lum=0;try{const d=ectx.getImageData(dx+W*.25,dy+H*.3,W*.5,H*.4).data;for(let i=0;i<d.length;i+=4)lum+=.299*d[i]+.587*d[i+1]+.114*d[i+2];lum/=d.length/4}catch{}
  ectx.fillStyle='#ffcc37';for(const i of [a,b])ectx.fillRect(P(i)[0]-2,P(i)[1]-2,4,4);
  ectx.fillStyle='#5ab0ff';for(const i of [top,bot])ectx.fillRect(P(i)[0]-2,P(i)[1]-2,4,4);
  const c=P(iris),rr=ring.reduce((s,i)=>s+Math.hypot(P(i)[0]-c[0],P(i)[1]-c[1]),0)/ring.length;
  ectx.strokeStyle='#42ff79';ectx.lineWidth=1.5;ectx.beginPath();ectx.arc(c[0],c[1],rr,0,Math.PI*2);ectx.stroke();
  ectx.fillStyle='#ff4d6d';ectx.fillRect(c[0]-2,c[1]-2,4,4);
  return {eyePx:ew,irisPx:2*rr/k,lum};
}
// Per-camera quality stats; also attached to every logged dot and accuracy test.
function updateCamStat(cam,idx){
  const l=cam.lm,f=cam.f,vw=cam.video.videoWidth,vh=cam.video.videoHeight,dy=idx*123,st=cam.stat;
  ectx.fillStyle='#000';ectx.fillRect(0,dy,368,123);
  st.label=cam.label;st.width=vw;st.height=vh;st.fps=cam.fps;st.face=!!f;
  if(!l||!f){ectx.fillStyle='#ff6b6b';ectx.font='14px system-ui';ectx.fillText((idx?'B':'A')+': no face found',120,dy+66);return}
  // Image left = your right eye (camera is not mirrored here).
  const r=drawEye(cam.video,l,33,133,159,145,468,[469,470,471,472],0,dy,vw,vh),e=drawEye(cam.video,l,362,263,386,374,473,[474,475,476,477],184,dy,vw,vh);
  ectx.fillStyle='#fff';ectx.font='bold 13px system-ui';ectx.fillText(idx?'B':'A',6,dy+16);
  st.eyePx=(r.eyePx+e.eyePx)/2;st.irisPx=(r.irisPx+e.irisPx)/2;st.lum=(r.lum+e.lum)/2;st.yaw=f[8];st.noseX=f[6];
  if(!cam.blink){cam.irisBuf.push([irisX(f)*st.eyePx,irisY(f)*st.eyePx]);if(cam.irisBuf.length>30)cam.irisBuf.shift()}
  const sd=i=>{const v=cam.irisBuf.map(p=>p[i]),m=v.reduce((a,b)=>a+b,0)/(v.length||1);return Math.sqrt(v.reduce((a,b)=>a+(b-m)**2,0)/(v.length||1))};
  st.jitterX=sd(0);st.jitterY=sd(1);st.faceWidthPx=f[12]*vw;
}
function camStats(){return cams.map(c=>{const s=c.stat,r=v=>v===undefined?undefined:Math.round(v*100)/100;return {label:s.label,width:s.width,height:s.height,fps:s.fps,face:s.face,eyePx:r(s.eyePx),irisPx:r(s.irisPx),lum:r(s.lum),jitterX:r(s.jitterX),jitterY:r(s.jitterY),yaw:r(s.yaw),noseX:r(s.noseX),faceWidthPx:r(s.faceWidthPx)}})}
function renderDiagText(){
  if(!diagOn||performance.now()-lastDiag<250)return;lastDiag=performance.now();
  const grade=(v,good,ok)=>v>=good?'good':v>=ok?'fair':'POOR',lines=[];
  let vs=model&&model.variants;if(model&&model.perMonitor&&liveMon>=0)vs=model.perMonitor[liveMon].variants;
  cams.forEach((cam,i)=>{const s=cam.stat,n=i?'B':'A';
    lines.push(n+': '+(cam.label||'camera').slice(0,28)+' '+s.width+'×'+s.height+' @ '+s.fps+' fps');
    if(!s.face){lines.push('   no face');return}
    // Screen pixels per camera pixel of iris motion, from this camera's single-camera model.
    const m=vs&&vs[String(i)],kx=m?Math.abs(m.wx[1]/m.std[0]+m.wx[3]/m.std[2])/s.eyePx:0,ky=m?Math.abs(m.wy[2]/m.std[1]+m.wy[4]/m.std[3])/s.eyePx:0;
    const jit=Math.max(s.jitterX,s.jitterY);
    lines.push('   eye '+s.eyePx.toFixed(0)+' px ['+grade(s.eyePx,50,35)+'] · iris Ø '+s.irisPx.toFixed(1)+' · bright '+s.lum.toFixed(0)+(s.lum<50?' [TOO DARK]':s.lum>215?' [washed out]':'')+' · yaw '+s.yaw.toFixed(2));
    lines.push('   iris jitter '+s.jitterX.toFixed(2)+'/'+s.jitterY.toFixed(2)+' cam px ['+(jit<.25?'good':jit<.5?'fair':'POOR')+']'+(m?' · 1 cam px ≈ '+Math.round(kx)+'×'+Math.round(ky)+' screen px':''))});
  if(latest&&latest.v)lines.push('using '+variantName(latest.v)+(model&&model.perMonitor&&liveMon>=0?' → monitor '+(screens.findIndex(s=>keyOf(s)===model.perMonitor[liveMon].key)+1):''));
  diagText.textContent=lines.join(NL);
}

// ---- live loop ----
function renderGaze(){
  if(!smoothed){gaze.style.display='none';return}
  const l=toLocal(smoothed),inside=l.x>=0&&l.x<=innerWidth&&l.y>=0&&l.y<=innerHeight;
  gaze.style.display='flex';gaze.style.left=Math.min(innerWidth-46,Math.max(46,l.x))+'px';gaze.style.top=Math.min(innerHeight-36,Math.max(36,l.y))+'px';
  const other=screenAt(smoothed.x,smoothed.y);gaze.textContent=inside?'':(other?'→ Monitor '+(other.index+1):'off screen');
}
// Each camera runs its own FaceLandmarker. A combined frame is emitted whenever the first live camera
// produces a frame; other cameras contribute their latest result if it is fresh (< 150 ms).
function processCam(cam,idx){
  const v=cam.video;if(!cam.landmarker||v.readyState<2||v.currentTime===cam.lastTime)return false;
  cam.lastTime=v.currentTime;cam.fpsCount++;const now=performance.now();if(now-cam.fpsT>1000){cam.fps=cam.fpsCount;cam.fpsCount=0;cam.fpsT=now}
  const ts=Math.max(cam.lastTs+1,Math.round(now));cam.lastTs=ts;
  const out=cam.landmarker.detectForVideo(v,ts),lm=out.faceLandmarks&&out.faceLandmarks[0],f=feature(lm,out.facialTransformationMatrixes&&out.facialTransformationMatrixes[0]);
  cam.lm=lm||null;cam.f=f;cam.t=now;cam.frames=(cam.frames||0)+1;
  if(f){cam.opens.push(f[5]);if(cam.opens.length>90)cam.opens.shift();const s=[...cam.opens].sort((a,b)=>a-b);cam.blink=cam.opens.length>15&&f[5]<.6*s[s.length>>1]}else cam.blink=false;
  updateCamStat(cam,idx);return true;
}
function loop(){
  const now=performance.now();let emit=false;
  cams.forEach((cam,i)=>{const fresh=processCam(cam,i);
    // Camera A drives the frame clock; if it stalls, the next camera takes over.
    if(fresh&&!emit&&cams.slice(0,i).every(c=>now-(c.t||0)>200))emit=true});
  if(emit){
    const c=cams.map(cam=>cam.f&&now-cam.t<150?cam.f:null);
    if(c.some(Boolean)){latest={id:++frameId,c,blink:cams.some(cam=>cam.f&&now-cam.t<150&&cam.blink)}}else latest=null;
    if(latest&&!latest.blink&&model){const p=predict(model,latest.c,liveMon);
      if(p){liveMon=p.mon;latest.v=p.v;const dd=smoothed?Math.hypot(p.x-smoothed.x,p.y-smoothed.y):0,a=!smoothed?1:dd>180?.5:.2;
        smoothed=smoothed?{x:smoothed.x+(p.x-smoothed.x)*a,y:smoothed.y+(p.y-smoothed.y)*a}:{x:p.x,y:p.y};renderGaze();
        // Share live gaze with other tools (not while training/testing: it only competes with saves for connections).
        if(phase!=='training'&&phase!=='testing'&&!gazePosting&&now-lastPost>100){lastPost=now;gazePosting=true;const mon=screenAt(smoothed.x,smoothed.y)||windowScreen(),cl=v=>Math.max(0,Math.min(1,v));
          fetch('/api/gaze',{method:'POST',signal:AbortSignal.timeout(1000),headers:authHeaders({'content-type':'application/json'}),body:JSON.stringify({x:Math.round(smoothed.x),y:Math.round(smoothed.y),normalized:{x:cl((smoothed.x-mon.left)/mon.width),y:cl((smoothed.y-mon.top)/mon.height)},confidence:1,phase,source:'page',monitor:{x:mon.left,y:mon.top,width:mon.width,height:mon.height},timestamp:Date.now()})}).catch(()=>{}).finally(()=>{gazePosting=false})}}}
    const mon=smoothed&&screenAt(smoothed.x,smoothed.y);
    metrics.textContent='face: '+cams.map((cam,i)=>(i?'B ':'A ')+(cam.f?(cam.blink?'blink':'✓'):'✗')).join(' · ')+' · gaze: '+(model?(smoothed?Math.round(smoothed.x)+', '+Math.round(smoothed.y)+(mon?' (Monitor '+(mon.index+1)+')':''):'trained'):'untrained');
  }
  renderDiagText();
  requestAnimationFrame(loop);
}



// ---- setup ----
let devices=[],files=null;
const camSig=list=>(list||[]).map(c=>c.label||'').join(' | ');
async function makeLandmarker(){const opts=delegate=>({baseOptions:{modelAssetPath:'/model/face_landmarker.task',delegate},runningMode:'VIDEO',numFaces:1,outputFaceBlendshapes:false,outputFacialTransformationMatrixes:true});
  try{return await FaceLandmarker.createFromOptions(files,opts('GPU'))}catch(e){console.warn('GPU delegate unavailable; using CPU',e);return FaceLandmarker.createFromOptions(files,opts('CPU'))}}
async function openCams(){
  if(savingNow||saveErr)throw new Error('Finish saving before switching cameras.');
  $('camA').disabled=$('camB').disabled=true;
  $('monitors').inert=true;
  $('done').disabled=true;
  try{
    await activateCameras();
    $('monitors').inert=false;
  }finally{
    $('camA').disabled=$('camB').disabled=false;
  }
}
async function activateCameras(){
  const ids=[$('camA').value,$('camB').value].filter((v,i,a)=>v&&v!=='none'&&a.indexOf(v)===i);
  for(const c of cams.splice(0)){c.stream&&c.stream.getTracks().forEach(t=>t.stop());c.video.srcObject=null;try{c.landmarker&&c.landmarker.close()}catch{}}
  for(let i=0;i<ids.length;i++){const video=$('cam'+i);
    const stream=await navigator.mediaDevices.getUserMedia({video:{deviceId:{exact:ids[i]},width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:30}},audio:false});
    video.srcObject=stream;await video.play();const d=devices.find(x=>x.deviceId===ids[i]);
    cams.push({video,stream,deviceId:ids[i],label:d?d.label:'camera '+(i+1),landmarker:files?await makeLandmarker():null,lastTime:-1,lastTs:0,f:null,lm:null,t:0,opens:[],irisBuf:[],fps:0,fpsCount:0,fpsT:performance.now(),stat:{}})}
  eyesCanvas.height=123*Math.max(1,cams.length);eyesCanvas.style.height=123*Math.max(1,cams.length)+'px';
  const cameras=camConfig();
  if(camSig(store.cameras)!==camSig(cameras)){
    model=null;smoothed=null;liveMon=-1;gaze.style.display='none';
    const out=await api('/api/calibration/profile',{epoch,cameras});
    store=out.store;epoch=out.epoch;model=store.model||null;
    result.textContent=camSig(cameras)+(model?' — loaded saved training.':' — new profile. Select Train to begin.');
  }
  localStorage.setItem('eyeCams',JSON.stringify(cams.map(c=>c.label)));
  logEvent('cameras',{cameras:camConfig()});
}
async function listCameras(){
  // Ask once so device labels are visible, then release that stream.
  const tmp=await navigator.mediaDevices.getUserMedia({video:true,audio:false});tmp.getTracks().forEach(t=>t.stop());
  devices=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='videoinput');
  const fill=(sel,none)=>{sel.innerHTML='';if(none){const o=document.createElement('option');o.value='none';o.textContent='— none —';sel.appendChild(o)}
    devices.forEach((d,i)=>{const o=document.createElement('option');o.value=d.deviceId;o.textContent=d.label||('Camera '+(i+1));sel.appendChild(o)})};
  fill($('camA'),false);fill($('camB'),true);
  // Preference: cameras the saved training used, then the last choice here, then the first two external webcams.
  let want=(store.cameras||[]).map(c=>c.label);
  if(!want.length)try{want=JSON.parse(localStorage.getItem('eyeCams')||'[]')}catch{want=[]}
  if(!want.length){const ext=devices.filter(d=>!/facetime|virtual|capture|obs|desk view/i.test(d.label));want=(ext.length>=2?ext.slice(0,2):devices.slice(0,1)).map(d=>d.label)}
  const pick=label=>{const d=devices.find(x=>x.label===label);return d?d.deviceId:null};
  const builtIn=devices.find(d=>/facetime/i.test(d.label));
  if(builtIn&&(new URLSearchParams(location.search).get('camera')==='facetime'||!want.some(pick)))want=[builtIn.label];
  $('camA').value=pick(want[0])||(devices[0]&&devices[0].deviceId);$('camB').value=(want[1]&&pick(want[1])!==$('camA').value&&pick(want[1]))||'none';
  $('camA').onchange=$('camB').onchange=()=>openCams().then(renderMonitors).catch(e=>setStatus('Camera failed: '+e.message));
  navigator.mediaDevices.ondevicechange=async()=>{const before=devices.length;devices=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='videoinput');if(devices.length!==before)setStatus('Camera list changed – reload the page to pick new cameras.')};
}
// Smart Snap (macOS Accessibility): settings live on the server (/api/smart-snap); the status line shows the snapped element.
let snapBusy=false;
function snapText(st){if(!st.enabled)return 'off';if(!st.available)return 'on, unavailable'+(st.error?' ('+st.error+')':'');
  return st.snapped&&st.element?'snapped to '+(st.element.role||'element').replace('AX','')+(st.element.title?' \u201c'+st.element.title+'\u201d':''):'on, no target near gaze'}
async function loadSnap(){try{const st=await api('/api/smart-snap');$('snapOn').checked=!!st.enabled;if(document.activeElement!==$('snapRadius'))$('snapRadius').value=st.radius;$('snapStatus').textContent=snapText(st)}catch(e){$('snapStatus').textContent='unavailable: '+e.message}}
async function saveSnap(){if(snapBusy)return;snapBusy=true;try{const st=await api('/api/smart-snap',{enabled:$('snapOn').checked,radius:Number($('snapRadius').value)||140});$('snapRadius').value=st.radius;$('snapStatus').textContent=snapText(st)}catch(e){$('snapStatus').textContent='not saved: '+e.message}finally{snapBusy=false}}
function initSnap(){$('snapOn').onchange=saveSnap;$('snapRadius').onchange=saveSnap;loadSnap();setInterval(()=>{if(!document.hidden&&!snapBusy&&phase!=='training'&&phase!=='testing')loadSnap()},1500)}
// Visual-Diff Snap (native ScreenCaptureKit ring-buffer diff): settings live on /api/visual-diff-snap.
let vdiffBusy=false;
function vdiffText(st){
  if(!st.enabled)return 'off';
  if(!st.available)return 'on, unavailable'+(st.lastError?' ('+st.lastError+')':'');
  if(st.lastError)return 'error: '+st.lastError;
  const base=st.activeStreams+' stream'+(st.activeStreams===1?'':'s')+' · '+st.recentRegions+' region'+(st.recentRegions===1?'':'s');
  return st.snapped&&st.element&&st.element.role==='VisualDiff'?'snapped ('+st.element.title+') · '+base:'on · '+base;
}
function syncVdiffInputs(st){
  $('vdiffOn').checked=!!st.enabled;
  const fields=[['vdiffRadius',st.radius],['vdiffFps',st.fps],['vdiffScale',st.scale],['vdiffRoi',st.roiSize],['vdiffTtl',st.regionTtlMs]];
  for(const[id,val]of fields){const el=$(id);if(el&&document.activeElement!==el&&val!==undefined)el.value=val}
}
async function loadVdiff(){try{const st=await api('/api/visual-diff-snap');syncVdiffInputs(st);$('vdiffStatus').textContent=vdiffText(st)}catch(e){$('vdiffStatus').textContent='unavailable: '+e.message}}
async function saveVdiff(){
  if(vdiffBusy)return;vdiffBusy=true;
  try{
    const st=await api('/api/visual-diff-snap',{
      enabled:$('vdiffOn').checked,radius:Number($('vdiffRadius').value)||160,fps:Number($('vdiffFps').value)||30,
      scale:Number($('vdiffScale').value)||0.25,roiSize:Number($('vdiffRoi').value)||800,regionTtlMs:Number($('vdiffTtl').value)||1200,
    });
    syncVdiffInputs(st);$('vdiffStatus').textContent=vdiffText(st);
  }catch(e){$('vdiffStatus').textContent='not saved: '+e.message}finally{vdiffBusy=false}
}
function initVdiff(){
  for(const id of['vdiffOn','vdiffRadius','vdiffFps','vdiffScale','vdiffRoi','vdiffTtl']){$(id).onchange=saveVdiff}
  loadVdiff();setInterval(()=>{if(!document.hidden&&!vdiffBusy&&phase!=='training'&&phase!=='testing')loadVdiff()},1500);
}
async function init(){
  try{
    $('diagToggle').onclick=toggleDiag;$('diag').onclick=()=>{if(diagOn)toggleDiag()};
    initSnap();initVdiff();
    // Screens first: refitting needs them to tell real monitors from stale saved geometry.
    await loadScreens();await api('/api/tracking/stop',{}).catch(()=>{});await loadStore();await restorePending();
    await listCameras();loadHistory();
    files=await FilesetResolver.forVisionTasks('/vendor/wasm');
    await openCams();
    // Refit when the saved model is missing/outdated (e.g. the feature set changed) or still routes to stale training.
    const stale=staleKeys();
    const liveTrained=Object.keys(store.monitors).filter(k=>!stale.includes(k)).length;
    if(Object.keys(store.monitors).length&&(!model||model.fit!==MODEL_FIT||(model.perMonitor&&model.perMonitor.some(p=>stale.includes(p.key)))||(liveTrained>=2&&!model.perMonitor))){
      model=fitAll();if(model)api('/api/model',{epoch,model,cameras:camConfig()}).then(()=>{result.textContent=(result.textContent?result.textContent+NL:'')+'Refit and saved the gaze model from your training data.'}).catch(e=>console.warn('model save failed',e));
      if(stale.length)result.textContent='Ignoring stale training '+stale.join(', ')+' (matches no connected monitor) – remove it below.'}
    renderMonitors();loadArchive();setInterval(()=>{if(phase!=='training'&&phase!=='testing')renderMonitors()},3000);
    $('done').onclick=async()=>{
      const gaps=coverageGaps();if(gaps.length&&!confirm('Some monitors have thin training:\n'+gaps.join('\n')+'\n\nHand off anyway?'))return;
      try{
        // Persist the refit model before handing off so the native worker uses exactly what this page uses.
        if(model)await api('/api/model',{epoch,model,cameras:camConfig()});
        const out=await api('/api/tracking/start',{});
        for(const c of cams){c.stream&&c.stream.getTracks().forEach(t=>t.stop());c.video.srcObject=null;c.landmarker=null}
        smoothed=null;gaze.style.display='none';
        // Confirm the worker stayed alive for a few seconds before claiming success.
        setStatus('Desktop tracker starting…');let h=null;for(let k=0;k<6;k++){await sleep(700);try{h=await api('/api/health')}catch{h=null}if(h&&(h.workerExitCode!==undefined||!h.worker))break}
        if(h&&h.worker)setStatus('Desktop tracker is running ('+(out.cameras||cams.length)+' camera(s), '+(model&&model.perMonitor?'per-monitor':'combined')+' model). You can close this window; reopen it to train or test more.');
        else{setStatus('Desktop tracker crashed: '+((h&&h.workerLastError)||'no worker process (see the knowhow eye-tracking terminal)'));result.textContent='Worker exit code '+(h&&h.workerExitCode)+(h&&h.workerLastError?' · '+h.workerLastError:'')}
      }catch(e){result.textContent='Desktop tracker could not start: '+e.message}};
    $('trainAll').onclick=()=>trainAll();
    $('reset').onclick=async()=>{if(!confirm('Forget training for all monitors? The data is archived (training archive + a copy of calibration.json), not lost: use Restore in the archive panel.'))return;
      try{const out=await api('/api/calibration/reset',{});epoch=out.epoch;store={version:4,monitors:{}};model=null;smoothed=null;liveMon=-1;gaze.style.display='none';localStorage.removeItem('eyePending');
        result.textContent='Training cleared'+(out.archived?' (previous data archived to '+out.archived+')':'')+'.';logEvent('reset',{archived:out.archived||null});renderMonitors()}
      catch(e){result.textContent='Could NOT clear training: '+e.message}};
    loop();
  }catch(e){console.error(e);setStatus('Setup failed: '+e.message)}
}
// ---- per-monitor coverage, accuracy heatmap, refinement, archive ----
const MIN_REGION_DOTS=2;
function sessionMeta(s){const q=s.dotQ||[],ok=q.filter(d=>!d.rejected),sum=k=>ok.reduce((a,d)=>a+(d[k]||0),0);
  return {run:s.run,startedAt:s.startedAt,endedAt:Date.now(),refine:!!s.refine,refineRegions:s.refineRegions,dots:s.n||ok.length,hits:s.hits,tried:s.tried,
    quality:{dots:ok.length,rejectedDots:q.length-ok.length,keptFramePct:sum('total')?Math.round(100*sum('kept')/sum('total')):null,blinkFrames:sum('blink'),irisRejected:sum('iris'),headRejected:sum('head'),avgWeight:ok.length?Math.round(100*sum('w')/ok.length)/100:null,avgDispersion:ok.length?+(sum('disp')/ok.length).toFixed(4):null},
    regions:s.cov?s.cov.regions.map(r=>({est:regEst(r)&&Math.round(regEst(r)),n:r.errs.length,live:r.live})):null,
    cameraStats:camStats(),display:{x:s.rect.left,y:s.rect.top,width:s.rect.width,height:s.rect.height,label:s.label,dpr:devicePixelRatio},dotQuality:q.slice(-400)}}
function testRegions(ok){const r=Array.from({length:REG_C*REG_R},()=>[]);ok.forEach(q=>r[regionOf(q.cx/innerWidth,q.cy/innerHeight)].push(q.err));return r.map(v=>v.length?Math.round(median(v)):null)}
function latestTest(key){for(let i=accList.length-1;i>=0;i--)if(accList[i].monitor===key)return accList[i];return null}
function dotRegions(key,rect){const c=Array.from({length:REG_C*REG_R},()=>new Set()),m=store.monitors[key];if(!m)return c.map(()=>0);
  for(const r of m.samples){const fx=(r.x-rect.left)/rect.width,fy=(r.y-rect.top)/rect.height;if(fx<0||fx>1||fy<0||fy>1)continue;c[regionOf(fx,fy)].add(r.g)}return c.map(x=>x.size)}
function weakRegions(key,cov){const t=coverageTarget(),weak=new Set(),lt=latestTest(key);
  cov.regions.forEach((r,i)=>{if(!regOk(r,t))weak.add(i);if(lt&&lt.regions&&lt.regions[i]!=null&&lt.regions[i]>t)weak.add(i)});
  if(weak.size>6){const sc=i=>(cov.regions[i].errs.length?regEst(cov.regions[i]):1e5)+((lt&&lt.regions&&lt.regions[i])||0);return new Set([...weak].sort((a,b)=>sc(b)-sc(a)).slice(0,6))}
  return weak}
function coverageGaps(){const out=[];screens.forEach((s,i)=>{const k=keyOf(s),m=store.monitors[k];if(!m){out.push('Monitor '+(i+1)+': not trained');return}
  const c=dotRegions(k,{left:s.left,top:s.top,width:s.width,height:s.height}),thin=c.filter(n=>n<MIN_REGION_DOTS).length;if(thin)out.push('Monitor '+(i+1)+': '+thin+' of '+c.length+' regions have fewer than '+MIN_REGION_DOTS+' dots')});return out}
function monitorExtras(i,k,s){const m=store.monitors[k];if(!m)return null;const t=coverageTarget(),lt=latestTest(k),cnt=dotRegions(k,{left:s.left,top:s.top,width:s.width,height:s.height});
  const d=document.createElement('div');d.className='monx';
  const cells=cnt.map((n,r)=>{const e=lt&&lt.regions?lt.regions[r]:null,col=e==null?(n<MIN_REGION_DOTS?'#ff6b6b22':'#ffffff0a'):e<=t?'#42ff7926':e<=1.5*t?'#ffcc3730':'#ff6b6b35';
    return '<div style="background:'+col+'" title="region '+(r+1)+': '+n+' dots'+(e!=null?', test error '+e+' px':'')+'">'+(e!=null?e+'px':'–')+'<small>'+n+' dots</small></div>'}).join('');
  let acc='<span class="todo">no accuracy test yet</span>';if(lt&&lt.summary){const a=lt.summary;acc='last test '+new Date(lt.time).toLocaleString()+': median <b>'+a.median+'</b> px · p90 '+a.p90+' · ≤150 '+a.in150+'% · ≤250 '+a.in250+'% · in box '+a.inBox+'% · L/C/R '+a.left+'/'+a.center+'/'+a.right+' · jitter '+a.jitter+(a.byCamera&&Object.keys(a.byCamera).length?' · by camera '+Object.entries(a.byCamera).map(([v,e])=>variantName(v)+' '+e).join(', '):'')}
  d.innerHTML='<div class="hm">'+cells+'</div><div class="muted">'+acc+'<br>Heatmap: median test error per region (green ≤ target) and dots per region; red-tinted cells have too few dots.</div>';return d}
let archiveData=null;
async function loadArchive(){try{archiveData=await api('/api/archive');renderArchive()}catch(e){const el=$('archive');if(el)el.textContent='Archive unavailable: '+e.message}}
function renderArchive(){const el=$('archive');if(!el||!archiveData)return;const sess=archiveData.sessions||[];
  const work=Object.entries(store.monitors).map(([k,m])=>k+': '+new Set(m.samples.map(x=>x.g)).size+' dots / '+m.samples.length+' rows in the working set').join(' · ')||'working set empty';
  const rows=sess.slice().reverse().map(a=>'<tr><td>'+new Date(a.updatedAt).toLocaleString()+'</td><td>'+a.monitorKey+'</td><td>'+a.run+'</td><td>'+a.dots+'</td><td>'+a.rows+'</td><td>'+((a.cameras||[]).length||'?')+' cam</td><td>'+(a.quality&&a.quality.keptFramePct!=null?a.quality.keptFramePct+'% kept':'–')+'</td><td><button class="secondary" data-rm="'+a.id+'">Remove</button></td></tr>').join('');
  const keys=[...new Set(sess.map(a=>a.monitorKey))];
  el.innerHTML='<div class="status" style="margin:10px 0 4px">Training data archive</div><div class="muted">Every saved dot is also kept permanently in <code>'+archiveData.dir+'</code> with its cameras, display geometry and quality. <b>Forget all</b>, <b>Retrain fresh</b> and a camera change only empty the working set – the data stays here. Working set: '+work+'. Archive: '+sess.length+' session(s), '+sess.reduce((a,x)=>a+x.dots,0)+' dots.</div>'
    +(sess.length?'<table><tr><th>updated</th><th>monitor</th><th>run</th><th>dots</th><th>rows</th><th>cams</th><th>quality</th><th></th></tr>'+rows+'</table>':'')
    +'<div id="archActions">'+keys.map(k=>'<button class="secondary" data-restore="'+k+'">Restore '+k+' into working set</button>').join('')+(sess.length?'<button class="secondary" id="archExport">Export archive (JSON)</button>':'')+'</div>';
  el.querySelectorAll('[data-rm]').forEach(b=>b.onclick=async()=>{if(!confirm('Remove this session from the archive? (It is moved to training-archive/removed/ on disk.)'))return;try{await api('/api/archive/remove',{id:b.dataset.rm});result.textContent='Archive session moved to removed/.'}catch(e){result.textContent='Remove failed: '+e.message}loadArchive()});
  el.querySelectorAll('[data-restore]').forEach(b=>b.onclick=async()=>{try{const out=await api('/api/archive/restore',{epoch,key:b.dataset.restore,cameras:camConfig()},60000);
    if(out.store)store=out.store;if(out.restored){model=fitAll();if(model)await api('/api/model',{epoch,model,cameras:camConfig()});result.textContent='Restored '+out.restored+' archived rows into the working set and refit the model.'}else result.textContent='Nothing to restore: the working set already has these dots (or the archive was recorded with a different camera setup).';logEvent('archive-restore',{monitor:b.dataset.restore,rows:out.restored})}catch(e){result.textContent='Restore failed: '+e.message}renderMonitors();loadArchive()});
  const ex=$('archExport');if(ex)ex.onclick=async()=>{try{const all=[];for(const a of sess)all.push(await api('/api/archive/session?id='+encodeURIComponent(a.id),undefined,60000));
    const url=URL.createObjectURL(new Blob([JSON.stringify(all)],{type:'application/json'})),l=document.createElement('a');l.href=url;l.download='eye-training-archive-'+new Date().toISOString().slice(0,10)+'.json';l.click();setTimeout(()=>URL.revokeObjectURL(url),5000)}catch(e){result.textContent='Export failed: '+e.message}}}
// Guided flow: train each connected monitor in order (a click between monitors satisfies the fullscreen user-gesture rule).
async function trainAll(){for(let i=0;i<screens.length;i++){if(!confirm('Train Monitor '+(i+1)+' of '+screens.length+' ('+screens[i].label+')? Cancel to stop.'))return;await train(i,false);if(!trainedOk){result.textContent='Stopped the guided flow: Monitor '+(i+1)+' was not saved.';return}}
  result.textContent='All '+screens.length+' monitors trained. Test accuracy on each, then Done.'}
init();
