/* ===== REGLAS DE LAS BASES · el juego y el servidor usan exactamente este mismo código ===== */
const FB_SPEC=[null,
 {name:'Cabaña de troncos',price:900,cap:1,cc:24,wall:420,door:320,w:10,d:9,h:2.6,desc:'1 jugador · una sala con cama · 4 cofres'},
 {name:'Casa fortificada',price:2400,cap:2,cc:32,wall:950,door:750,w:15,d:12,h:3,desc:'2 jugadores · salón, dormitorio y almacén · 6 cofres compartidos'},
 {name:'Fortaleza',price:6000,cap:4,cc:44,wall:1900,door:2200,w:27,d:23,h:3.6,desc:'4 jugadores · 4 torres, 2 dormitorios, armería y almacén · 10 cofres'},
 {name:'Base legendaria',price:0,cap:6,cc:80,wall:1,door:1,w:38,d:32,h:4.6,eternal:true,desc:'6 jugadores · INDESTRUCTIBLE · gran salón, cámara del tesoro y 14 cofres'}];
const FB_LAB={w:'Armas',a:'Munición',m:'Medicinas y comida',r:'Materiales','*':'General'},FB_RELICS=['perro','yeti'],FB_BOSSES=[...FB_RELICS,'arbol','gusano','camazotz','parca'],FB_TREE=[0,-1510];
// Antes de pelear se puede hablar con estos jefes. Cada trato cambia la pelea (vida, daño, velocidad)
// y el premio: money = dinero extra en cada cofre, gun = un arma legendaria más.
// 1 = pelear sin más (también cuenta el primer disparo) · 9 = pacto de paz · 5 = romper ese pacto
const FB_POS={perro:[-1180,60],yeti:[1180,-60],gusano:[0,1512],camazotz:[3030,-430],parca:[2470,-338]};
// las tres máscaras de Camazotz y dónde están; La Parca solo despierta cuando han caído todos los demás
const FB_MASK=[[2480,330],[3525,360],[3530,-330]],fbLast=F=>FB_BOSSES.every(k=>k==='parca'||F.bosses[k]);
const FB_DEAL={perro:{1:{money:200},2:{dmg:.75},3:{hp:.8},4:{dmg:1.15,spd:1.06,money:100}},
 yeti:{1:{money:200},2:{hp:1.25,money:400,gun:1},3:{hp:.75},4:{hp:.82},6:{dmg:1.15,spd:1.06,money:100}},
 gusano:{1:{money:300},2:{dmg:.75},3:{hp:.8},4:{dmg:1.15,spd:1.06,money:150},5:{dmg:1.2,spd:1.08},9:{}},
 camazotz:{1:{money:250},2:{dmg:.75},3:{hp:.8},4:{dmg:1.15,spd:1.06,money:150}},
 parca:{1:{money:600},2:{dmg:.8},3:{hp:.82},4:{dmg:1.15,spd:1.05,money:300}}};
const FB_GUNS=[0,1,2,3,4,5,6,9,10,11,12,13,14],FB_AMMO={0:0,1:1,2:0,3:3,4:4,6:6,12:12,13:13,14:14},FB_SUP=['raw','cooked','dirty','clean','kit','med'],FB_ACC=['scope','scope4','ext','grip','sil','bay','inc','tam','gat','tub','lin','pua','bat','cal'];
// valle del castillo: se puede construir, menos cerca de la muralla
const FB_VAL=[640,1650,-1640],FB_CAS=[880,-850,96,86];
const FB_LIM=548,FB_LIMX=1665,FB_RIVER=360,FB_DSX=556,FB_DSZ=1640;

/* ---------- planos (coordenadas locales; la puerta principal mira a -z) ---------- */
const FB_LAYOUTS=[];
function fbLayout(lv){
 if(FB_LAYOUTS[lv])return FB_LAYOUTS[lv];
 const P=[],C=[],B=[],T=.5,Q=Math.PI/2;
 const wx=(x0,x1,z,o)=>P.push({k:'w',x:(x0+x1)/2,z,w:x1-x0,d:T,...o});
 const wz=(z0,z1,x,o)=>P.push({k:'w',x,z:(z0+z1)/2,w:T,d:z1-z0,...o});
 const dr=(x,z,len,ax,o)=>P.push({k:'d',x,z,w:ax==='z'?.3:len,d:ax==='z'?len:.3,...o});
 const tw=(x,z,s)=>P.push({k:'t',x,z,w:s,d:s});
 const cf=(x,z,a,lab,sp)=>C.push({x,z,a,lab,sp:sp||0});
 const bd=(x,z,a)=>B.push({x,z,a});
 const E={ext:1},EW={ext:1,win:1};
 if(lv===1){
  wx(-5,-1.2,-4.25,EW);dr(0,-4.25,2.4,'x',{main:1});wx(1.2,5,-4.25,EW);wx(-5,0,4.25,EW);wx(0,5,4.25,E);
  wz(-4,0,-4.75,EW);wz(0,4,-4.75,E);wz(-4,0,4.75,E);wz(0,4,4.75,EW);
  cf(1.1,3.62,0,'w');cf(2.5,3.62,0,'a');cf(3.9,3.62,0,'m');cf(4.12,1.7,Q,'r');bd(-3.8,2.75,0);
 }else if(lv===2){
  wx(-7.5,-1.3,-5.75,EW);dr(0,-5.75,2.6,'x',{main:1});wx(1.3,7.5,-5.75,EW);
  wx(-7.5,-3.75,5.75,E);wx(-3.75,0,5.75,EW);wx(0,3.75,5.75,EW);wx(3.75,7.5,5.75,E);
  wz(-5.5,0,-7.25,EW);wz(0,5.5,-7.25,E);wz(-5.5,0,7.25,EW);wz(0,5.5,7.25,E);
  wx(-7,-5,.5);dr(-3.75,.5,2.5,'x');wx(-2.5,2.5,.5);dr(3.75,.5,2.5,'x');wx(5,7,.5);wz(.75,5.5,0);
  bd(-6.2,4.2,0);bd(-1.4,4.2,0);
  cf(1.1,5.12,0,'w');cf(2.5,5.12,0,'w');cf(3.9,5.12,0,'a');cf(5.3,5.12,0,'m');cf(6.62,3.6,Q,'r');cf(6.62,2.1,Q,'r');
 }else if(lv===3){
  wx(-10.5,-6,-9.75,EW);wx(-6,-1.8,-9.75,E);dr(0,-9.75,3.6,'x',{hvy:1,main:1});wx(1.8,6,-9.75,E);wx(6,10.5,-9.75,EW);
  wx(-10.5,-6,9.75,E);wx(-6,-1.5,9.75,EW);dr(0,9.75,3,'x',{hvy:1});wx(1.5,6,9.75,EW);wx(6,10.5,9.75,E);
  for(const x of [-11.75,11.75]){wz(-8.5,-4.25,x,E);wz(-4.25,0,x,EW);wz(0,4.25,x,EW);wz(4.25,8.5,x,E);}
  for(const x of [-3.5,3.5]){wz(-9.5,-6.2,x);dr(x,-5,2.4,'z');wz(-3.8,0,x);wz(0,3.8,x);dr(x,5,2.4,'z');wz(6.2,9.5,x);}
  wx(-11.5,-3.75,0);wx(3.75,11.5,0);
  for(const x of [-12,12])for(const z of [-10,10])tw(x,z,3);
  for(const z of [-7.5,-3,3,7.5])bd(-10.2,z,-Q);
  [['w',-7.6],['w',-6.1],['w',-4.6],['a',-3.1],['a',-1.6],['m',1.6],['m',3.1],['r',4.6],['r',6.1],['r',7.6]].forEach(([l,z])=>cf(11.12,z,Q,l));
 }else{
  wx(-15,-9,-13.75,EW);wx(-9,-2.5,-13.75,E);dr(0,-13.75,5,'x',{gold:1,main:1});wx(2.5,9,-13.75,E);wx(9,15,-13.75,EW);
  wx(-15,-9,13.75,E);wx(-9,-3,13.75,EW);wx(-3,3,13.75,E);wx(3,9,13.75,EW);wx(9,15,13.75,E);
  for(const x of [-16.75,16.75]){wz(-12,-6,x,EW);wz(-6,-1.5,x,E);dr(x,0,3,'z',{gold:1});wz(1.5,6,x,E);wz(6,12,x,EW);}
  wx(-6.75,-1.5,6);dr(0,6,3,'x',{gold:1});wx(1.5,6.75,6);
  for(const x of [-7,7]){wz(-13.5,-11,x);dr(x,-9.5,3,'z');wz(-8,-5,x);wz(-5,-2,x);dr(x,-.5,3,'z');wz(1,4,x);wz(4,8.5,x);dr(x,10,3,'z');wz(11.5,13.5,x);}
  for(const z of [-5,4]){wx(-16.5,-11.75,z);wx(-11.75,-7.25,z);wx(7.25,11.75,z);wx(11.75,16.5,z);}
  for(const x of [-17,17])for(const z of [-14,14])tw(x,z,4);
  for(const s of [-1,1]){bd(s*15.2,-9.5,s*Q);bd(s*15.2,2.8,s*Q);bd(s*15.2,9.5,s*Q);}
  [['w',-5.6],['w',-4],['a',-2.4],['a',2.4],['m',4],['m',5.6]].forEach(([l,x])=>cf(x,13.12,0,l));
  cf(-6.27,7.6,-Q,'r');cf(6.27,7.6,Q,'r');cf(-2,10,0,'w',1);cf(2,10,0,'a',2);
  cf(-5.8,-13.12,Math.PI,'m');cf(5.8,-13.12,Math.PI,'r');cf(-12,-13.12,Math.PI,'a');cf(12,-13.12,Math.PI,'w');
 }
 return FB_LAYOUTS[lv]={parts:P,chests:C,beds:B};
}
// giro de 90° en 90°, igual que rotation.y de three.js
const fbRot=(x,z,r)=>[[x,z],[z,-x],[-x,-z],[-z,x]][r&3];
const fbFoot=(lv,r)=>{const s=FB_SPEC[lv];return r&1?[s.d,s.w]:[s.w,s.d];};
function fbPartHp(lv,p){const s=FB_SPEC[lv];return Math.round(p.k==='d'?s.door*(p.hvy?1.3:1):p.k==='t'?s.wall*1.5:s.wall);}
function fbIntegrity(b){if(FB_SPEC[b.lv].eternal)return 1;const P=fbLayout(b.lv).parts;let a=0,m=0;P.forEach((p,i)=>{const h=fbPartHp(b.lv,p);m+=h;a+=Math.max(0,Math.min(h,b.hp[i]));});return a/m;}
const fbRepairCost=b=>Math.ceil(FB_SPEC[b.lv].price*.5*(1-fbIntegrity(b)));
const fbRefund=b=>Math.floor(FB_SPEC[b.lv].price*.4*fbIntegrity(b));
// tree.s: 0 sin decidir, 1 en guerra con el Árbol, 2 aliados. Se decide una sola vez por partida
const fbNewWorld=()=>({next:1,seq:1,list:[],relics:{},bosses:{},tree:{s:0,by:''},deal:{},mk:0});
function fbNewBase(F,lv,x,z,r,own,name){const L=fbLayout(lv);return{id:'B'+(F.next++),lv,x,z,r,own,mem:[own],mn:{[own]:String(name||'Jugador').slice(0,14)},hp:L.parts.map(p=>fbPartHp(lv,p)),op:L.parts.map(()=>0),ch:L.chests.map(c=>({lab:c.lab,it:[]}))};}

/* ---------- objetos guardados ---------- */
function fbItem(it){
 if(!it||typeof it!=='object')return null;
 const num=(v,a,b)=>Number.isFinite(+v)?Math.max(a,Math.min(b,Math.floor(+v))):a;
 if(it.k==='gun'){const w=Number(it.w);if(!FB_GUNS.includes(w))return null;const o={k:'gun',w,rar:num(it.rar,0,4),acc:{},mag:num(it.mag,0,400)};if(it.dur===null)o.dur=null;else if(it.dur!==undefined)o.dur=num(it.dur,1,2000);for(const a of FB_ACC)if(it.acc&&it.acc[a])o.acc[a]=true;return o;}
 if(it.k==='med'||it.k==='rep'||it.k==='meat')it={k:'sup',t:{med:'med',rep:'kit',meat:'raw'}[it.k],n:it.n||1};
 const n=num(it.k==='fuel'&&it.n===undefined?1:it.n,0,99999);if(n<=0)return null;
 if(it.k==='ammo'){const w=FB_AMMO[it.w];return w===undefined?null:{k:'ammo',w,n};}
 if(it.k==='sup')return FB_SUP.includes(it.t)?{k:'sup',t:it.t,n}:null;
 if(it.k==='acc')return FB_ACC.includes(it.t)?{k:'acc',t:it.t,n}:null;
 if(it.k==='part'||it.k==='fuel')return{k:it.k,n};
 return null;}
const fbPer=e=>e.k==='ammo'?30:e.k==='part'?10:1;
const fbUnits=e=>e.k==='gun'?2:Math.ceil(e.n/fbPer(e));
const fbUsed=L=>L.reduce((a,e)=>a+fbUnits(e),0);
const fbCat=e=>e.k==='gun'||e.k==='acc'?'w':e.k==='ammo'?'a':e.k==='sup'&&e.t!=='kit'?'m':'r';
const fbKey=e=>e.k==='gun'?null:e.k+':'+(e.w!==undefined?e.w:e.t||'');
// cuántas unidades de ese objeto caben en el cofre
function fbFit(L,it,cap){const free=Math.max(0,cap-fbUsed(L));if(it.k==='gun')return free>=2?1:0;const cur=L.find(e=>fbKey(e)===fbKey(it)),per=fbPer(it),spare=cur?(per-cur.n%per)%per:0;return Math.min(it.n,free*per+spare);}
function fbPush(F,L,it,n){if(it.k==='gun'){L.push({...it,u:++F.seq});return;}const cur=L.find(e=>fbKey(e)===fbKey(it));if(cur)cur.n+=n;else L.push({...it,n,u:++F.seq});}
function fbPull(L,u,n){const i=L.findIndex(e=>e.u===u);if(i<0)return null;const e=L[i],{u:_,...o}=e;if(e.k==='gun'||!(n<e.n)){L.splice(i,1);return o;}n=Math.max(1,Math.floor(n));e.n-=n;return{...o,n};}
// reparte un objeto entre los cofres (primero los de su categoría); devuelve lo que no cupo
function fbStash(F,b,it,cc){const cat=fbCat(it),order=[...b.ch.keys()].sort((i,j)=>{const r=c=>c.lab===cat?0:c.lab==='*'?1:2;return r(b.ch[i])-r(b.ch[j])||i-j;});let left=it.k==='gun'?1:it.n;
 for(const i of order){if(left<=0)break;const one=it.k==='gun'?it:{...it,n:left},n=fbFit(b.ch[i].it,one,cc);if(n>0){fbPush(F,b.ch[i].it,one,n);left-=n;}}
 return left<=0?null:it.k==='gun'?it:{...it,n:left};}
function fbDrops(F,b,items){const L=fbLayout(b.lv);return items.slice(0,80).map((it,j)=>{const c=L.chests[j%L.chests.length],q=fbRot(c.x,c.z,b.r),a=j*2.4;return{id:'F'+(++F.seq),x:+(b.x+q[0]+Math.cos(a)*.6).toFixed(2),z:+(b.z+q[1]+Math.sin(a)*.6).toFixed(2),item:it};});}
const fbContents=b=>b.ch.flatMap(c=>c.it.map(({u,...o})=>o));

/* ---------- el pueblo: terreno ocupado por casas, patios, calles y plazas [x0, x1, z0, z1] ---------- */
const FB_NB=[[-14,14,-196,212],[-196,344,-13,13],[-196,236,121,139],[-196,236,-209,-191],[-101,235,-89,-73],[-198,-10,176,192],[379,545,-13,13],[448,472,-143,143],[379,545,121,139],[379,541,-209,-191],[391,452,-79,-61],[391,452,61,79],[-102,236,-86,-76],[-199,-9,179,189],[-51,-12,-51,-12],[13,49,-51,-13],[53,93,-51,-13],[-50,-13,63,115],[13,49,61,119],[65,125,8,21],[175,205,-147,-117],[411,443,-126,-80],[411,443,84,120],[481,509,-117,-94],[478,510,84,119],[481,509,-47,-24],[484,526,20,51],[416,440,24,52],[-48,-23,19,40],[128,159,147,187],[178,210,182,222],[-317,-289,102,129],[-76,-44,188,225],[185,215,-53,-28],[-297,-265,9,56],[25,55,-283,-258],[-81,-49,-78,-52],[49,81,-78,-52],[-82,-48,42,91],[49,81,51,78],[-132,-98,32,76],[94,126,81,108],[72,137,-128,-68],[125,161,-124,-71],[-168,-122,-164,-126],[-46,-17,-78,-54],[17,45,-78,-54],[89,117,-76,-52],[122,154,-76,-50],[-88,-54,13,52],[-177,-143,17,44],[15,43,17,40],[-188,-157,138,175],[-154,-123,138,176],[-120,-88,139,176],[-84,-54,138,177],[-48,-15,138,176],[18,50,139,176],[54,86,138,176],[90,122,138,175],[-184,-154,190,228],[-148,-118,190,222],[-114,-84,190,228],[16,49,-192,-163],[52,84,-192,-165],[90,118,-191,-166],[-259,-226,9,55],[-335,-302,9,56],[416,446,-192,-152],[481,509,-189,-165],[414,448,138,176],[479,509,139,176],[-15,-10,232,240],[2,8,-253,-239],[15,18,-231,-227],[15,18,-225,-221],[-211,-207,-17,-14],[-217,-213,-17,-14],[297,301,13,17],[303,307,13,17],[439,448,176,181],[411,425,-81,-78],[431,445,-81,-78],[128,142,186,189],[148,162,186,189],[178,186,221,224],[198,206,221,224],[-77,-63,225,228],[-57,-43,225,228],[-297,-283,55,58],[-277,-263,55,58],[-82,-74,91,94],[-62,-54,91,94],[-132,-118,81,84],[-112,-98,81,84],[17,31,176,179],[37,51,176,179],[59,67,176,179],[73,97,176,179],[95,103,176,179],[109,123,176,179],[-187,-179,227,230],[-167,-159,227,230],[-151,-137,227,230],[-131,-107,227,230],[-109,-101,227,230],[-89,-81,227,230],[-259,-245,55,58],[-239,-225,55,58],[-335,-321,55,58],[-315,-301,55,58],[413,427,-152,-149],[433,441,-152,-149],[413,421,176,179],[433,441,176,179],[504,512,176,179]],
 FB_FREE=[[-430,-170],[-455,385],[-225,445],[262,440],[250,-430],[-250,-452]];
function fbOnTown(lv,x,z,r){const [w,d]=fbFoot(lv,r);return FB_NB.some(q=>x+w/2>q[0]&&x-w/2<q[1]&&z+d/2>q[2]&&z-d/2<q[3]);}
// una base guardada antes de que el pueblo creciera se muda sola, con todo lo suyo, al terreno libre más cercano
function fbMoveOld(F){for(const b of F.list){if(!fbOnTown(b.lv,b.x,b.z,b.r))continue;let g=null,m=1e9;for(const [a,c] of FB_FREE)for(const [i,j] of [[0,0],[34,0],[-34,0],[0,34],[0,-34]]){const x=a+i,z=c+j,e=Math.hypot(x-b.x,z-b.z);if(e<m&&!fbOnTown(b.lv,x,z,b.r)&&!fbCheckPlace(F,b.lv,x,z,b.r,b.id)){m=e;g=[x,z];}}if(g){b.mv=[b.x,b.z];b.x=g[0];b.z=g[1];}}return F;}

/* ---------- operaciones (única autoridad: el servidor en multijugador, este dispositivo en solitario) ---------- */
function fbCheckPlace(F,lv,x,z,r,skip){
 if(x>2350)return 'Bajo tierra no se puede construir';
 const [w,d]=fbFoot(lv,r);
 if(fbOnTown(lv,x,z,r))return 'Ese terreno es del pueblo: busca un sitio libre (🏗 en el mapa)';
 if(z-d/2<-FB_LIM&&Math.abs(x)<600)return 'El Bosque Ancestral no deja construir';
 if(z-d/2<-FB_LIM&&x-w/2>FB_VAL[0]){if(Math.abs(x-FB_CAS[0])<FB_CAS[2]+w/2&&Math.abs(z-FB_CAS[1])<FB_CAS[3]+d/2)return 'Demasiado cerca del castillo';if(x+w/2>FB_VAL[1]||z-d/2<FB_VAL[2])return 'Fuera de los límites del mapa';}else
 // al sur se puede construir en todo el desierto
 if(z+d/2>FB_LIM?Math.abs(x)+w/2>FB_DSX||z+d/2>FB_DSZ:Math.abs(x)+w/2>FB_LIMX||z-d/2<-FB_LIM)return 'Fuera de los límites del mapa';
 if(z<640&&Math.abs(x-FB_RIVER)<w/2+14)return 'Demasiado cerca del río';
 for(const b of F.list){if(b.id===skip)continue;const [bw,bd]=fbFoot(b.lv,b.r);if(Math.abs(x-b.x)<(w+bw)/2+3&&Math.abs(z-b.z)<(d+bd)/2+3)return 'Se solapa con otra base';}
 return null;}
function fbApply(F,m,ctx){
 const no=err=>({ok:false,err,events:[]}),ev=[],ok=o=>({ok:true,events:ev,...o});
 const pid=ctx.pid,b=F.list.find(q=>q.id===m.id),base=q=>ev.push({k:'base',b:q}),chest=(q,c)=>ev.push({k:'chest',id:q.id,c,it:q.ch[c].it,lab:q.ch[c].lab});
 const mine=()=>b&&b.mem.includes(pid),boss=()=>b&&(b.own===pid||(b.lv===4&&ctx.host));
 const remove=(q,why,items)=>{F.list.splice(F.list.indexOf(q),1);ev.push({k:'gone',id:q.id,why,lv:q.lv,drops:fbDrops(F,q,items)});};
 switch(m.op){
 case 'place':{
  const lv=Number(m.lv),x=+m.x,z=+m.z,r=m.r&3;if(!FB_SPEC[lv]||!Number.isFinite(x)||!Number.isFinite(z))return no('Datos no válidos');
  let old=null;
  if(lv===4){if(!FB_RELICS.every(k=>F.relics[k]))return no('Faltan las dos reliquias de los jefes');old=F.list.find(q=>q.lv===4)||null;if(old&&!(old.own===pid||ctx.host))return no('La base legendaria ya está colocada: solo su dueño o el anfitrión pueden moverla');}
  else old=F.list.find(q=>q.lv<4&&q.own===pid)||null;
  const e=fbCheckPlace(F,lv,x,z,r,old&&old.id);if(e)return no(e);
  if(old&&!m.move)return no('Ya tienes una base colocada');
  const nb=fbNewBase(F,lv,x,z,r,lv===4&&old?old.own:pid,lv===4&&old?old.mn[old.own]:ctx.name);let refund=0,left=[];
  if(old){refund=old.lv<4?fbRefund(old):0;for(const q of old.mem)if(nb.mem.length<FB_SPEC[lv].cap&&!nb.mem.includes(q)){nb.mem.push(q);nb.mn[q]=old.mn[q];}for(const it of fbContents(old)){const rest=fbStash(F,nb,it,FB_SPEC[lv].cc);if(rest)left.push(rest);}}
  if(lv===4)for(const p of ctx.players||[])if(nb.mem.length<6&&!nb.mem.includes(p.id)){nb.mem.push(p.id);nb.mn[p.id]=p.name;}
  if(old)remove(old,'replace',[]);
  F.list.push(nb);base(nb);if(left.length)ev.push({k:'gone',id:'-',why:'spill',lv,drops:fbDrops(F,nb,left)});
  return ok({id:nb.id,refund});}
 case 'demolish':{if(!boss())return no('Solo el dueño puede demolerla');if(b.ch.some(c=>c.it.length))return no('Vacía antes todos los cofres');const refund=b.lv<4?fbRefund(b):0;remove(b,'demolish',[]);return ok({refund});}
 case 'repair':{if(!mine())return no('No eres integrante de esta base');const cost=fbRepairCost(b);if(cost<=0)return no('La base no tiene daños');b.hp=fbLayout(b.lv).parts.map(p=>fbPartHp(b.lv,p));base(b);return ok({cost});}
 case 'door':{const p=b&&fbLayout(b.lv).parts[m.i];if(!p||p.k!=='d'||b.hp[m.i]<=0)return no('No hay puerta');const o=m.o?1:0;if(o&&!mine()&&!(ctx.inside&&ctx.inside(b)))return no('Puerta cerrada: no eres integrante de esta base');b.op[m.i]=o;ev.push({k:'door',id:b.id,i:m.i,o});return ok();}
 case 'hit':{if(!ctx.host||!b)return no('');if(FB_SPEC[b.lv].eternal)return no('La base legendaria es indestructible');const i=m.i|0,d=Math.min(900,Math.max(0,Math.round(+m.d||0)));if(!(b.hp[i]>0)||!d)return no('');
  b.hp[i]=Math.max(0,b.hp[i]-d);if(!b.hp[i])b.op[i]=0;ev.push({k:'d',id:b.id,i,hp:b.hp[i]});
  if(!b.hp[i]){const gone=b.hp.filter(h=>h<=0).length/b.hp.length;if(gone>=.75||fbIntegrity(b)<.25)remove(b,'collapse',fbContents(b));}return ok();}
 case 'member':{if(!boss())return no('Solo el dueño puede cambiar los integrantes');const who=String(m.who||'');if(!who)return no('Falta el jugador');
  if(m.add){if(b.mem.includes(who))return ok();if(b.mem.length>=FB_SPEC[b.lv].cap)return no('La base está completa ('+FB_SPEC[b.lv].cap+')');b.mem.push(who);b.mn[who]=String(m.name||'Jugador').slice(0,14);}
  else{if(who===b.own)return no('El dueño no puede salir de su base');const i=b.mem.indexOf(who);if(i>=0)b.mem.splice(i,1);delete b.mn[who];}base(b);return ok();}
 case 'put':{if(!mine())return no('No eres integrante de esta base');const c=b.ch[m.c],it=fbItem(m.item);if(!c||!it)return no('Objeto no válido');const n=it.k==='gun'?1:it.n;if(fbFit(c.it,it,FB_SPEC[b.lv].cc)<n)return no('El cofre está lleno');fbPush(F,c.it,it,n);chest(b,m.c);return ok();}
 case 'take':{if(!mine())return no('No eres integrante de esta base');const c=b.ch[m.c];if(!c)return no('No hay cofre');const item=fbPull(c.it,m.u,m.n===undefined?1e9:+m.n);if(!item)return no('Otro jugador ya lo sacó');
  if(item.k==='gun'&&fbLayout(b.lv).chests[m.c].sp===1)delete item.dur;chest(b,m.c);return ok({item});}
 case 'move':{if(!mine())return no('No eres integrante de esta base');const c=b.ch[m.c],t=b.ch[m.to];if(!c||!t||c===t)return no('No se puede mover');const e=c.it.find(q=>q.u===m.u);if(!e)return no('Otro jugador ya lo sacó');const n=e.k==='gun'?1:Math.min(e.n,m.n===undefined?e.n:Math.max(1,m.n|0)),fit=fbFit(t.it,e.k==='gun'?e:{...e,n},FB_SPEC[b.lv].cc);if(fit<n)return no('El otro cofre está lleno');
  const it=fbPull(c.it,m.u,n);fbPush(F,t.it,it,n);chest(b,m.c);chest(b,m.to);return ok();}
 case 'sort':{if(!mine())return no('No eres integrante de esta base');const all=fbContents(b),keep=b.ch.map(c=>c.it);b.ch.forEach(c=>c.it=[]);const order={w:0,a:1,m:2,r:3};all.sort((p,q)=>order[fbCat(p)]-order[fbCat(q)]||(p.k==='gun'&&q.k==='gun'?q.rar-p.rar||p.w-q.w:0));
  for(const it of all)if(fbStash(F,b,it,FB_SPEC[b.lv].cc)){b.ch.forEach((c,i)=>c.it=keep[i]);return no('No hay espacio para reordenar');}b.ch.forEach((c,i)=>chest(b,i));return ok();}
 case 'label':{if(!mine())return no('No eres integrante de esta base');const c=b.ch[m.c];if(!c||!FB_LAB[m.lab])return no('No válido');c.lab=m.lab;chest(b,m.c);return ok();}
 case 'bossdead':{if(!ctx.host||!FB_BOSSES.includes(m.boss)||(m.boss==='arbol'&&F.tree.s!==1)||(m.boss==='parca'&&!fbLast(F)))return no('');if(F.bosses[m.boss])return ok();F.bosses[m.boss]={dead:true,rc:Math.floor(Math.random()*3),open:[0,0,0]};ev.push({k:'boss',bosses:F.bosses,boss:m.boss});return ok();}
 case 'bosschest':{const q=FB_BOSSES.includes(m.boss)&&F.bosses[m.boss],c=m.c|0,D=((FB_DEAL[m.boss]||{})[(F.deal[m.boss]||{}).c])||{},plus=D.money||0,gun=D.gun&&q&&c===(q.rc+1)%3?[{k:'gun',w:6,rar:4,acc:{},mag:7}]:[];if(!q)return no('El jefe sigue vivo');if(c<0||c>2||q.open[c])return no('Ese cofre ya está vacío');q.open[c]=1;ev.push({k:'boss',bosses:F.bosses});
  if(c===q.rc&&m.boss==='arbol')return ok({boss:m.boss,money:300,loot:[{k:'gun',w:3,rar:4,acc:{},mag:30},{k:'ammo',w:3,n:90},{k:'part',n:10}]});
  if(c===q.rc&&m.boss==='gusano')return ok({boss:m.boss,money:500+plus,loot:[{k:'gun',w:2,rar:4,acc:{},mag:42},{k:'ammo',w:0,n:180},{k:'part',n:14},{k:'fuel',n:2}]});
  if(c===q.rc&&m.boss==='camazotz')return ok({boss:m.boss,money:600+plus,loot:[{k:'gun',w:4,rar:4,acc:{},mag:8},{k:'ammo',w:4,n:40},{k:'part',n:16}]});
  if(m.boss==='parca')return ok({boss:m.boss,money:(c===q.rc?2000:900)+plus,coin:c===q.rc?1:0,loot:c===q.rc?[{k:'gun',w:11,rar:4,acc:{},mag:1},{k:'part',n:30}]:[{k:'gun',w:[3,6,2][c],rar:4,acc:{},mag:[30,7,42][c]},{k:'ammo',w:3,n:120},{k:'sup',t:'med',n:4}]});
  if(c===q.rc&&FB_RELICS.includes(m.boss)&&!F.relics[m.boss]){F.relics[m.boss]={by:ctx.name||'Jugador'};ev.push({k:'relic',relics:F.relics,boss:m.boss});return ok({boss:m.boss,relic:true});}
  return ok({boss:m.boss,money:(c%2?250:180)+plus,loot:[...gun,{k:'ammo',w:3,n:60},{k:'ammo',w:4,n:12},{k:'sup',t:'med',n:2},{k:'part',n:4}]});}
 case 'tree':{const s=m.s===1||m.s===2?m.s:0;if(!s)return no('Elige pelear o aliarte');if(F.bosses.arbol)return no('El Árbol Ancestral ya cayó');if(F.tree.s&&!(F.tree.s===2&&s===1&&m.brk))return no((F.tree.by||'Alguien')+' ya decidió '+(F.tree.s===2?'aliarse':'pelear'));
  if(ctx.near&&!ctx.near(FB_TREE[0],FB_TREE[1],40))return no('Acércate al Árbol para decidir');F.tree={s,by:String(ctx.name||'Jugador').slice(0,14)};ev.push({k:'tree',tree:F.tree});return ok();}
 // una máscara de Camazotz: vale para todo el grupo
 case 'mask':{const i=m.i|0,P=FB_MASK[i];if(!P)return no('No válido');if(F.mk>>i&1)return no('Esa máscara ya la tomaron');if(ctx.near&&!ctx.near(P[0],P[1],14))return no('Acércate a la máscara');F.mk|=1<<i;ev.push({k:'mask',mk:F.mk,i,by:String(ctx.name||'').slice(0,14)});return ok();}
 // hablar con un jefe: decide el primero que habla y vale para todos
 case 'deal':{const k=m.boss,c=m.c|0,D=FB_DEAL[k];if(!D||!D[c]||c===5)return no('No válido');if(F.bosses[k])return no('Ese jefe ya cayó');if(k==='parca'&&!fbLast(F))return no('Todavía duerme: quedan velas encendidas');if(k==='camazotz'&&c===2&&F.mk!==7)return no('Faltan máscaras');if(F.deal[k])return no((F.deal[k].by||'Alguien')+' ya decidió por el grupo');
  if(ctx.near&&!ctx.near(FB_POS[k][0],FB_POS[k][1],60))return no('Acércate para hablar con él');
  F.deal[k]={c,by:String(ctx.name||'Jugador').slice(0,14)};ev.push({k:'deal',boss:k,deal:F.deal[k]});return ok();}
 // le han disparado: se acabó hablar (y si había pacto, es una traición)
 case 'wake':{const k=m.boss,a=F.deal[k];if(!ctx.host||!FB_DEAL[k]||F.bosses[k]||(k==='parca'&&!fbLast(F)))return no('');if(a&&a.c!==9)return ok();F.deal[k]={c:a?5:1,by:String(m.by||'').slice(0,14)};ev.push({k:'deal',boss:k,deal:F.deal[k],shot:1});return ok();}
 case 'dawn':{if(!ctx.host)return no('');for(const q of F.list){if(q.lv!==4)continue;fbLayout(4).chests.forEach((c,i)=>{if(c.sp!==2||fbUsed(q.ch[i].it)>=40)return;for(const it of [{k:'ammo',w:0,n:30},{k:'ammo',w:3,n:30},{k:'sup',t:'med',n:1}])if(fbFit(q.ch[i].it,it,FB_SPEC[4].cc)>=it.n)fbPush(F,q.ch[i].it,it,it.n);chest(q,i);});}return ok();}
 }
 return no('Operación desconocida');
}
// un jugador entra en la sala: la base legendaria lo admite si hay sitio
function fbJoin(F,pid,name){const ev=[];for(const b of F.list){if(b.lv===4&&!b.mem.includes(pid)&&b.mem.length<6){b.mem.push(pid);b.mn[pid]=name;ev.push({k:'base',b});}else if(b.mem.includes(pid)&&b.mn[pid]!==name){b.mn[pid]=name;ev.push({k:'base',b});}}return ev;}
// aplica en una copia lo que la autoridad ya ha decidido
function fbMirror(F,e){const id=e.b?e.b.id:e.id,i=F.list.findIndex(b=>b.id===id),b=F.list[i];
 if(e.k==='base'){if(i>=0)F.list[i]=e.b;else F.list.push(e.b);}
 else if(e.k==='gone'){if(i>=0)F.list.splice(i,1);}
 else if(e.k==='d'){if(b){b.hp[e.i]=e.hp;if(e.hp<=0)b.op[e.i]=0;}}
 else if(e.k==='door'){if(b)b.op[e.i]=e.o;}
 else if(e.k==='chest'){if(b&&b.ch[e.c]){b.ch[e.c].it=e.it;b.ch[e.c].lab=e.lab;}}
 else if(e.k==='relic')F.relics=e.relics;
 else if(e.k==='boss')F.bosses=e.bosses;
 else if(e.k==='tree')F.tree=e.tree;
 else if(e.k==='mask')F.mk=e.mk|0;
 else if(e.k==='deal')F.deal[e.boss]=e.deal;}
// repasa datos guardados (archivo o navegador) antes de usarlos
function fbLoad(d){const F=fbNewWorld();if(!d||typeof d!=='object')return F;F.next=Math.max(1,d.next|0);F.seq=Math.max(1,d.seq|0);
 for(const k of FB_BOSSES){if(FB_RELICS.includes(k)&&d.relics&&d.relics[k])F.relics[k]={by:String(d.relics[k].by||'').slice(0,14)};const q=d.bosses&&d.bosses[k];if(q)F.bosses[k]={dead:true,rc:(q.rc|0)%3,open:[0,1,2].map(i=>q.open&&q.open[i]?1:0)};}
 {const t=d.tree,s=F.bosses.arbol?1:t&&(t.s===1||t.s===2)?t.s:0;F.tree={s,by:s&&t?String(t.by||'').slice(0,14):''};}
 F.mk=(d.mk|0)&7;
 for(const k in FB_DEAL){const t=d.deal&&d.deal[k];if(t&&FB_DEAL[k][t.c|0])F.deal[k]={c:t.c|0,by:String(t.by||'').slice(0,14)};}
 for(const b of Array.isArray(d.list)?d.list.slice(0,16):[]){if(!b||!FB_SPEC[b.lv]||!Number.isFinite(b.x)||!Number.isFinite(b.z)||typeof b.id!=='string')continue;const L=fbLayout(b.lv),cc=FB_SPEC[b.lv].cc;
  const q={id:b.id,lv:b.lv,x:b.x,z:b.z,r:b.r&3,own:String(b.own||'yo'),mem:(Array.isArray(b.mem)?b.mem:[]).map(String).slice(0,FB_SPEC[b.lv].cap),mn:{...(b.mn||{})},hp:L.parts.map((p,i)=>{const m=fbPartHp(b.lv,p),h=b.hp&&Number.isFinite(b.hp[i])?b.hp[i]:m;return FB_SPEC[b.lv].eternal?m:Math.max(0,Math.min(m,h));}),op:L.parts.map((p,i)=>p.k==='d'&&b.op&&b.op[i]?1:0),
   ch:L.chests.map((c,i)=>{const s=b.ch&&b.ch[i]||{},it=[];for(const e of Array.isArray(s.it)?s.it:[]){const o=fbItem(e);if(o)it.push({...o,u:e.u|0||++F.seq});}return{lab:FB_LAB[s.lab]?s.lab:c.lab,it};})};
  if(Array.isArray(b.mv))q.mv=[+b.mv[0]||0,+b.mv[1]||0];if(!q.mem.includes(q.own))q.mem.unshift(q.own);for(const c of q.ch)for(const e of c.it)F.seq=Math.max(F.seq,e.u);F.next=Math.max(F.next,(parseInt(q.id.slice(1),10)|0)+1);F.list.push(q);}
 return fbMoveOld(F);}
if(typeof module!=='undefined')module.exports={FB_SPEC,FB_LAB,FB_RELICS,FB_BOSSES,FB_TREE,FB_POS,FB_DEAL,fbLayout,fbRot,fbFoot,fbPartHp,fbIntegrity,fbRepairCost,fbRefund,fbNewWorld,fbNewBase,fbItem,fbUnits,fbUsed,fbCat,fbFit,fbStash,fbContents,fbCheckPlace,fbOnTown,FB_NB,fbApply,fbJoin,fbMirror,fbLoad};
