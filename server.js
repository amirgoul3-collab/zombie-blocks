'use strict';
/* Zombie Blocks — servidor multijugador (fases 2-4: salas y sincronización de jugadores). Sin dependencias: solo Node.js >= 18. */
const http=require('http'),crypto=require('crypto'),fs=require('fs'),path=require('path');
const PORT=+process.env.PORT||8080;
const MAX_PLAYERS=Math.max(1,Math.min(16,+process.env.MAX_PLAYERS||4)); // arquitectura preparada para subir el límite
const GRACE_MS=+process.env.GRACE_MS||45000;                         // tiempo para reconectar
const MAX_ROOMS=+process.env.MAX_ROOMS||200,MAX_PER_IP=+process.env.MAX_PER_IP||10;
const ORIGINS=(process.env.ALLOWED_ORIGINS||'').split(',').map(s=>s.trim()).filter(Boolean); // vacío = cualquiera
const MAX_FRAME=16*1024,RATE=60,TICK_MS=100,MAX_SPEED=45,SHOT_RATE=20,SHOT_LEN=260,WORLD=720; // mensajes por segundo por conexión
const CODE_ALPHA='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rooms=new Map(),conns=new Set(),byToken=new Map(),ipCount=new Map();
const log=(...a)=>{if(!process.env.QUIET)console.log(new Date().toISOString(),...a);};

/* ---------- WebSocket mínimo (RFC 6455) ---------- */
const GUID='258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function frame(op,buf){const n=buf.length;let h;if(n<126)h=Buffer.from([0x80|op,n]);else if(n<65536){h=Buffer.alloc(4);h[0]=0x80|op;h[1]=126;h.writeUInt16BE(n,2);}else{h=Buffer.alloc(10);h[0]=0x80|op;h[1]=127;h.writeBigUInt64BE(BigInt(n),2);}return Buffer.concat([h,buf]);}
class Conn{
 constructor(sock,ip){this.sock=sock;this.ip=ip;this.buf=Buffer.alloc(0);this.frag=null;this.alive=true;this.tokens=RATE;this.last=Date.now();this.pl=null;this.closed=false;
  sock.on('data',d=>this.onData(d));sock.on('close',()=>this.onClose());sock.on('error',()=>this.onClose());sock.setNoDelay(true);}
 send(o){if(this.closed)return;try{this.sock.write(frame(1,Buffer.from(JSON.stringify(o))));}catch(e){}}
 close(code=1000,reason=''){if(this.closed)return;const r=Buffer.from(reason).subarray(0,100),b=Buffer.alloc(2+r.length);b.writeUInt16BE(code,0);r.copy(b,2);try{this.sock.write(frame(8,b));this.sock.end();}catch(e){}this.onClose();}
 onData(d){this.buf=Buffer.concat([this.buf,d]);if(this.buf.length>MAX_FRAME*2+64)return this.close(1009,'demasiado grande');
  for(;;){const b=this.buf;if(b.length<2)return;const fin=!!(b[0]&0x80),op=b[0]&15,masked=!!(b[1]&0x80);let len=b[1]&127,off=2;
   if(len===126){if(b.length<4)return;len=b.readUInt16BE(2);off=4;}else if(len===127){if(b.length<10)return;const big=b.readBigUInt64BE(2);if(big>BigInt(MAX_FRAME))return this.close(1009,'demasiado grande');len=Number(big);off=10;}
   if(len>MAX_FRAME)return this.close(1009,'demasiado grande');if(!masked)return this.close(1002,'sin máscara');
   if(b.length<off+4+len)return;const mask=b.subarray(off,off+4),p=Buffer.from(b.subarray(off+4,off+4+len));for(let i=0;i<len;i++)p[i]^=mask[i&3];this.buf=b.subarray(off+4+len);
   if(op===8)return this.close(1000);if(op===9){try{this.sock.write(frame(10,p));}catch(e){}continue;}if(op===10){this.alive=true;continue;}
   if(op===1||op===0){if(op===1)this.frag=[];if(!this.frag)return this.close(1002,'fragmento');this.frag.push(p);if(Buffer.concat(this.frag).length>MAX_FRAME)return this.close(1009,'demasiado grande');
    if(fin){const txt=Buffer.concat(this.frag).toString('utf8');this.frag=null;this.onMsg(txt);}}
   else return this.close(1003,'tipo no admitido');}}
 onMsg(txt){const now=Date.now();this.tokens=Math.min(RATE,this.tokens+(now-this.last)/1000*RATE);this.last=now;if(--this.tokens<0)return this.close(1008,'demasiados mensajes');
  let m;try{m=JSON.parse(txt);}catch(e){return this.send({t:'error',code:'bad_json',msg:'Mensaje inválido'});}if(!m||typeof m!=='object'||typeof m.t!=='string')return;
  try{handle(this,m);}catch(e){log('error',e);this.send({t:'error',code:'server',msg:'Error del servidor'});}}
 onClose(){if(this.closed)return;this.closed=true;conns.delete(this);ipCount.set(this.ip,Math.max(0,(ipCount.get(this.ip)||1)-1));disconnected(this);}
}

/* ---------- Salas ---------- */
const clean=(s,n)=>String(s==null?'':s).replace(/[\u0000-\u001f<>&"'`\\]/g,'').trim().slice(0,n);
const newCode=()=>{for(let k=0;k<50;k++){let c='';const r=crypto.randomBytes(5);for(let i=0;i<5;i++)c+=CODE_ALPHA[r[i]%CODE_ALPHA.length];if(!rooms.has(c))return c;}return null;};
const newToken=()=>crypto.randomBytes(18).toString('hex');
function snap(r){return{t:'room',code:r.code,host:r.host,max:r.max,started:r.started,seed:r.seed,players:[...r.players.values()].map(p=>({id:p.id,name:p.name,char:p.char,connected:!!p.conn,host:p.id===r.host}))};}
function bcast(r,o,except){for(const p of r.players.values())if(p.conn&&p.id!==except)p.conn.send(o);}
const push=r=>{r.dirty=true;bcast(r,snap(r));};
function addPlayer(r,c,name,char){const p={id:crypto.randomBytes(4).toString('hex'),token:newToken(),name:clean(name,16)||'Jugador',char:Number.isInteger(char)&&char>=0&&char<=3?char:0,conn:c,room:r,timer:null,st:null,stT:0,shots:SHOT_RATE,shotT:Date.now()};r.players.set(p.id,p);byToken.set(p.token,p);c.pl=p;return p;}
function removePlayer(p,reason){const r=p.room;if(!r)return;clearTimeout(p.timer);r.players.delete(p.id);byToken.delete(p.token);p.room=null;if(p.conn&&p.conn.pl===p)p.conn.pl=null;
 if(!r.players.size){rooms.delete(r.code);log('sala cerrada',r.code);return;}
 if(r.host===p.id){const next=[...r.players.values()].find(q=>q.conn)||null;if(next){r.host=next.id;bcast(r,{t:'host',id:next.id,name:next.name});}else{closeRoom(r,'El anfitrión se fue y no hay nadie para continuar');return;}}
 push(r);}
function closeRoom(r,msg){for(const p of r.players.values()){clearTimeout(p.timer);byToken.delete(p.token);if(p.conn){p.conn.send({t:'closed',msg});p.conn.pl=null;}}rooms.delete(r.code);log('sala cerrada',r.code,msg);}
function disconnected(c){const p=c.pl;if(!p)return;p.conn=null;const r=p.room;if(!r)return;
 if(r.host===p.id){const next=[...r.players.values()].find(q=>q.conn);if(next){r.host=next.id;bcast(r,{t:'host',id:next.id,name:next.name});}}
 push(r);p.timer=setTimeout(()=>{if(!p.conn)removePlayer(p,'timeout');},GRACE_MS);}

function handle(c,m){
 switch(m.t){
  case 'ping':return c.send({t:'pong',n:m.n|0});
  case 'info':{const r=rooms.get(clean(m.code,8).toUpperCase());if(!r)return c.send({t:'error',code:'no_room',msg:'No existe esa sala'});const h=r.players.get(r.host);return c.send({t:'info',code:r.code,host:h?h.name:'?',count:r.players.size,max:r.max,started:r.started,full:r.players.size>=r.max});}
  case 'resume':{const p=byToken.get(String(m.token||''));if(!p||!p.room)return c.send({t:'error',code:'no_session',msg:'La sesión ya no está disponible'});if(p.conn&&p.conn!==c)p.conn.close(1000,'sesión abierta en otro lugar');clearTimeout(p.timer);p.conn=c;c.pl=p;c.send({t:'joined',id:p.id,token:p.token,resumed:true});return push(p.room);}
  case 'create':{if(c.pl)return c.send({t:'error',code:'busy',msg:'Ya estás en una sala'});if(rooms.size>=MAX_ROOMS)return c.send({t:'error',code:'busy_srv',msg:'El servidor está lleno'});const code=newCode();if(!code)return c.send({t:'error',code:'server',msg:'No se pudo crear la sala'});
   const r={code,max:MAX_PLAYERS,started:false,seed:crypto.randomBytes(4).readUInt32BE(0),players:new Map(),host:null,t0:Date.now()};rooms.set(code,r);const p=addPlayer(r,c,m.name,m.char);r.host=p.id;log('sala creada',code);c.send({t:'joined',id:p.id,token:p.token});return push(r);}
  case 'join':{if(c.pl)return c.send({t:'error',code:'busy',msg:'Ya estás en una sala'});const r=rooms.get(clean(m.code,8).toUpperCase());if(!r)return c.send({t:'error',code:'no_room',msg:'No existe esa sala'});
   if(r.players.size>=r.max)return c.send({t:'error',code:'full',msg:'La sala está llena'});const p=addPlayer(r,c,m.name,m.char);c.send({t:'joined',id:p.id,token:p.token});return push(r);}
  default:break;}
 const p=c.pl;if(!p||!p.room)return c.send({t:'error',code:'no_session',msg:'No estás en una sala'});const r=p.room;
 switch(m.t){
  case 'char':if(r.started)return;if(Number.isInteger(m.char)&&m.char>=0&&m.char<=3){p.char=m.char;push(r);}return;
  case 'name':p.name=clean(m.name,16)||p.name;return push(r);
  case 'start':if(r.host!==p.id)return c.send({t:'error',code:'not_host',msg:'Solo el anfitrión puede iniciar'});if(r.started)return;r.started=true;bcast(r,{t:'start',seed:r.seed});return push(r);
  case 'leave':removePlayer(p,'leave');return c.send({t:'left'});
  case 'st':return onState(p,m);
  case 'sh':return onShot(p,m);
  default:return c.send({t:'error',code:'unknown',msg:'Mensaje desconocido'});}
}

/* ---------- Sincronización de jugadores (autoridad del servidor) ---------- */
const num=(v,a,b)=>typeof v==='number'&&isFinite(v)&&v>=a&&v<=b;
function onState(p,m){const r=p.room;if(!r.started)return;const s=m.s;if(!Array.isArray(s)||s.length<9)return;
 const [x,y,z,a,mv,w,hp,mh,f]=s;if(!num(x,-WORLD,WORLD)||!num(z,-WORLD,WORLD)||!num(y,-5,80)||!num(a,-1e3,1e3)||!num(mv,0,2)||!Number.isInteger(w)||w<0||w>8||!num(hp,0,600)||!num(mh,1,600)||!Number.isInteger(f)||f<0||f>31)return;
 const now=Date.now(),o=p.st;
 if(o&&!m.rs){const dt=Math.max(.05,(now-p.stT)/1000),dist=Math.hypot(x-o[0],z-o[2]);if(dist>4&&dist/dt>MAX_SPEED){p.conn&&p.conn.send({t:'fix',x:o[0],y:o[1],z:o[2]});p.rej=(p.rej||0)+1;return;}}
 if(m.rs&&Math.hypot(x,z)>6)return;
 p.st=[+x.toFixed(2),+y.toFixed(2),+z.toFixed(2),+a.toFixed(2),+mv.toFixed(2),w,Math.round(hp),Math.round(mh),f];p.stT=now;r.dirty=true;}
function onShot(p,m){const r=p.room;if(!r.started||!p.st)return;const now=Date.now();p.shots=Math.min(SHOT_RATE,p.shots+(now-p.shotT)/1000*SHOT_RATE);p.shotT=now;if(--p.shots<0)return;
 const A=m.a,B=m.b;if(!Array.isArray(A)||!Array.isArray(B)||A.length!==3||B.length!==3||![...A,...B].every(v=>num(v,-WORLD-300,WORLD+300)))return;
 if(Math.hypot(A[0]-p.st[0],A[2]-p.st[2])>8)return;if(Math.hypot(B[0]-A[0],B[1]-A[1],B[2]-A[2])>SHOT_LEN)return;const w=Number.isInteger(m.w)&&m.w>=0&&m.w<=8?m.w:0;
 bcast(r,{t:'sh',id:p.id,a:A,b:B,w},p.id);}
setInterval(()=>{for(const r of rooms.values()){if(!r.started||!r.dirty)continue;r.dirty=false;const list=[];for(const p of r.players.values())if(p.conn&&p.st)list.push([p.id,...p.st]);if(list.length)bcast(r,{t:'ps',p:list});}},TICK_MS).unref();

/* ---------- HTTP + upgrade ---------- */
/* ---------- App instalable (PWA / APK) ---------- */
const ICON192=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAIAAADdvvtQAAACV0lEQVR42u3dMUrDUBjA8a/i4CQdOzgUccpUQcQDCC49i5ODR3Do5FmyCB5AiqBTJk/h5OgBlBJM+uJ77/cbtcYQ/3yvSdo6my+WAX914BAgIASEgBAQCAgBISAEBAJCQAgIAYGAEBACQkAgIASEgBAQAgIBkdrhWBtqro8dzbx0z58mEJYwBISAQEAICAEhIBAQAkJACAgEhIAQEAICASEgBISAEBAICAEhIAQEAkJACIjw4Qp9na5OHM3I7MMVOhMISxgCQkAgIASEgBAQCAgBISAEBAJCQAgIAYGAEBACQkAICARE5P22nrG0my7lr1vfNXXuswmEgBAQAgIBISAERLgOlIHu7Kj/g5uPL/tsAiEgBAQCQkAICAGBgBAQAkJACAiihpupGd1rzHqfTSAEhIAQEAgIAeE0PjJ643fB+2wCISAEhIBAQAgIASEgEBDhBWX8avX41udh77fnJhCWMAQEAkJACAgBgYAQEAJCQAjIISBqu5n6+rD9+cWnl7bPz95crXd8d/hGBm7h4v7SBMISBgJCQAgIAYGAEBDhQuLe7L5CmGwjo+yGCYSAQEAICAEhIBAQAiJcSBwsu5ftmUAgIASEgBAQCAgBUVBA7aZzNDMy1t/LBEJACIgc16+ImM0Xy/DvZwVkAlHCEuZcrKrxs5cJpKF66rGEqedfBmQIeQ6kIeNnitN4Z/X1pJMiIBmVXU+iJ9GWs1LrSTSBjKLyupkmICWVN+mnCQin8SAgBISAEBACAgEhIASEgEBACAgBISAQEAJCQAgIBISAEBAComrfL7RXjbfWXIoAAAAASUVORK5CYII=','base64'),ICON512=Buffer.from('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','base64');
const MANIFEST=JSON.stringify({name:'Zombie Blocks',short_name:'Zombie Blocks',description:'Supervivencia zombi en 3D con multijugador',start_url:'/',scope:'/',display:'fullscreen',orientation:'any',background_color:'#101820',theme_color:'#101820',lang:'es',
 icons:[{src:'/icon-192.png',sizes:'192x192',type:'image/png',purpose:'any'},{src:'/icon-512.png',sizes:'512x512',type:'image/png',purpose:'any'},{src:'/icon-512.png',sizes:'512x512',type:'image/png',purpose:'maskable'}]});
const SW=`const C='zb-v1';self.addEventListener('install',e=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET')return;
 if(u.hostname==='cdnjs.cloudflare.com'){e.respondWith(caches.open(C).then(c=>c.match(e.request).then(r=>r||fetch(e.request).then(n=>{if(n.ok)c.put(e.request,n.clone());return n;}))));return;}
 if(u.origin===location.origin&&(u.pathname==='/'||u.pathname==='/index.html')){e.respondWith(fetch(e.request).then(n=>{caches.open(C).then(c=>c.put('/',n.clone()));return n;}).catch(()=>caches.match('/')));}});`;
const HEAD_ADD='<link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon-192.png"><link rel="apple-touch-icon" href="/icon-192.png"><meta name="mobile-web-app-capable" content="yes"><script>if("serviceWorker"in navigator)addEventListener("load",()=>navigator.serviceWorker.register("/sw.js").catch(()=>{}));</script>';
let pageCache=null,pageMtime=0;
function page(f){const m=fs.statSync(f).mtimeMs;if(!pageCache||m!==pageMtime){let h=fs.readFileSync(f,'utf8');if(h.indexOf('manifest.webmanifest')<0)h=h.replace('<head>','<head>'+HEAD_ADD);pageCache=h;pageMtime=m;}return pageCache;}
const send=(res,type,body,cache)=>{res.writeHead(200,{'content-type':type,'cache-control':cache||'no-cache'});res.end(body);};
const server=http.createServer((req,res)=>{
 const u=(req.url||'/').split('?')[0];
 if(u==='/health'){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({ok:true,rooms:rooms.size,conns:conns.size}));}
 if(u==='/manifest.webmanifest')return send(res,'application/manifest+json',MANIFEST);
 if(u==='/sw.js')return send(res,'application/javascript',SW);
 if(u==='/icon-192.png')return send(res,'image/png',ICON192,'public, max-age=86400');
 if(u==='/icon-512.png')return send(res,'image/png',ICON512,'public, max-age=86400');
 if(u==='/.well-known/assetlinks.json'){const a=process.env.ASSETLINKS||(fs.existsSync(path.join(__dirname,'assetlinks.json'))?fs.readFileSync(path.join(__dirname,'assetlinks.json'),'utf8'):'[]');return send(res,'application/json',a);}
 const f=[path.join(__dirname,'public','index.html'),path.join(__dirname,'index.html')].find(p=>fs.existsSync(p));
 if((u==='/'||u==='/index.html')&&f)return send(res,'text/html; charset=utf-8',page(f));
 res.writeHead(404);res.end('Zombie Blocks server');});
server.on('upgrade',(req,sock)=>{
 const ip=(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').toString().split(',')[0].trim();
 const origin=req.headers.origin||'';if(ORIGINS.length&&!ORIGINS.includes(origin)){sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}
 const key=req.headers['sec-websocket-key'];if(!key||(req.headers.upgrade||'').toLowerCase()!=='websocket'){sock.end('HTTP/1.1 400 Bad Request\r\n\r\n');return;}
 if((ipCount.get(ip)||0)>=MAX_PER_IP){sock.end('HTTP/1.1 429 Too Many Requests\r\n\r\n');return;}
 sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+crypto.createHash('sha1').update(key+GUID).digest('base64')+'\r\n\r\n');
 ipCount.set(ip,(ipCount.get(ip)||0)+1);const c=new Conn(sock,ip);conns.add(c);c.send({t:'hello',max:MAX_PLAYERS});});
setInterval(()=>{for(const c of conns){if(!c.alive){c.close(1001,'sin respuesta');continue;}c.alive=false;try{c.sock.write(frame(9,Buffer.alloc(0)));}catch(e){}}},20000).unref();
module.exports={server,rooms,conns};
if(require.main===module)server.listen(PORT,()=>log('Zombie Blocks server en puerto',PORT,'· máx jugadores/sala',MAX_PLAYERS));
