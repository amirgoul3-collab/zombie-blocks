'use strict';
/* Servidor de Zombie Blocks: entrega index.html, conecta a los jugadores y es la única autoridad.
   Cada sala tiene UN mundo (mundo.js, en su propio hilo) que crea y mueve zombis, jefes, hordas,
   animales, saqueadores y el reloj. Los navegadores solo piden acciones: aquí se comprueban, se
   aplican una sola vez y se reparten a todos. La partida se guarda en la carpeta «datos». */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws'), { Worker } = require('worker_threads');
const zlib = require('zlib');
let CTA = { on: false, config: () => ({}) }; try { CTA = require('./cuentas.js'); } catch (e) { console.error('Cuentas apagadas:', e.message); }
const PORT = process.env.PORT || 8080, MAX = 6, GRACE = 120000, HOST_GONE = 20000, QUIET = 15000;
// cuántos mundos caben en la memoria de este servidor (se puede fijar con MAX_SALAS)
const MEM = Math.min(require('os').totalmem(), (process.constrainedMemory && process.constrainedMemory()) || Infinity) / 1048576, MAX_WORLDS = Number(process.env.MAX_SALAS) || Math.max(1, Math.min(40, Math.floor((MEM - 90) / 170)));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'datos'), KEEP = 30 * 86400000, CODE = /^[A-HJ-NP-Z2-9]{5}$/;
const rooms = new Map(), sessions = new Map();
/* ===== REGLAS DEL HELICÓPTERO (las mismas en el servidor y en el juego individual) =====
   Asiento 0 = piloto (solo MECÁNICO nivel 10). Asientos 1-5 = pasajeros. */
const HL_SEATS = 6;
const hlFin = (...v) => v.every(Number.isFinite), hlLim = (v, a, b) => Math.max(a, Math.min(b, v));
const hlNext = (h, ids) => h.seats.find(s => s && (!ids || ids.has(s))) || null;
function hlRules(h, id, m, c) { // c: {char, pos:[x,y,z], now}
  const fail = err => ({ h, err }), pilotOk = c.char === 2 && m.lv >= 10, seat = h ? h.seats.indexOf(id) : -1;
  if (m.op === 'call') {
    if (!pilotOk) return fail('Solo un MECÁNICO de nivel 10 puede pedir el helicóptero');
    if (h && h.seats.some(Boolean)) return fail('El helicóptero está ocupado');
    if (h && c.now - h.t < 30000) return fail('Espera unos segundos para volver a pedirlo');
    if (!hlFin(m.x, m.y, m.z, m.a) || !c.pos || Math.hypot(c.pos[0] - m.x, c.pos[2] - m.z) > 90) return fail('Lugar no válido');
    return { h: { x: m.x, y: hlLim(m.y, 0, 55), z: m.z, a: m.a, v: 0, g: 0, auto: 1, seats: Array(HL_SEATS).fill(null), sim: id, t: c.now } };
  }
  if (!h) return fail(null);
  if (m.op === 'sit') {
    if (seat >= 0) { // ya sentado: solo puede pasar al mando si está libre
      if (!(m.pilot && seat > 0 && pilotOk && !h.seats[0])) return fail(null);
      h.seats[seat] = null; h.seats[0] = id; h.sim = id; h.auto = 0; return { h, changed: true };
    }
    if (!h.g) return fail('Espera a que aterrice');
    if (!c.pos || Math.hypot(c.pos[0] - h.x, c.pos[2] - h.z) > 8) return fail('Acércate al helicóptero');
    let n = pilotOk && !h.seats[0] ? 0 : h.seats.findIndex((s, i) => i > 0 && !s);
    if (n < 0) return fail('El helicóptero está lleno');
    h.seats[n] = id; if (n === 0) { h.sim = id; h.auto = 0; } return { h, changed: true };
  }
  if (m.op === 'leave') {
    if (seat < 0) return fail(null);
    if (!h.g) return fail('No puedes bajar en pleno vuelo: hay que aterrizar');
    h.seats[seat] = null; if (h.sim === id) h.sim = hlNext(h) || id; return { h, changed: true };
  }
  if (m.op === 'pos') {
    if (h.sim !== id || !hlFin(m.x, m.y, m.z, m.a, m.v)) return fail(null);
    if (Math.hypot(m.x - h.x, m.z - h.z) > 12 || Math.abs(m.y - h.y) > 12) return fail(null);
    h.x = hlLim(m.x, -1720, 1720); h.y = hlLim(m.y, -2, 180); h.z = hlLim(m.z, -1700, 1700); h.a = m.a; h.v = hlLim(m.v, -20, 20); h.g = m.g ? 1 : 0; if (h.g) h.auto = 0;
    return { h, moved: true };
  }
  return fail(null);
}
// un jugador se desconecta o se va: se libera su asiento y, si volaba, alguien aterriza el aparato
function hlDrop(h, id, ids) {
  if (!h) return false; const seat = h.seats.indexOf(id); if (seat >= 0) h.seats[seat] = null;
  if (h.sim === id) { h.sim = hlNext(h, ids) || (ids && ids.values().next().value) || null; if (!h.g) h.auto = 1; return true; }
  return seat >= 0;
}


const PAGE = [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html'), path.join(__dirname, '..', 'index.html')].find(f => fs.existsSync(f));
// versión del juego: todos los jugadores de una sala y el servidor tienen que usar la misma
const BUILD = PAGE ? (/const BUILD='(\w+)'/.exec(fs.readFileSync(PAGE, 'utf8')) || [])[1] || null : null;
if (!BUILD) console.error('ATENCIÓN: falta index.html o es de otra versión. Sube la carpeta «servidor» completa.');
// reglas de bases, jefes y cofres: las mismas que trae index.html (así no se mezclan versiones); reglas.js queda de reserva
// se usan de verdad (poner una base, guardar algo, dañarla, repararla, moverla y quitarla): si algo falla, vale la reserva
function reglasOk(m) {
  const F = m.fbNewWorld(), c = { pid: 'prueba01', name: 'Prueba', host: true, players: [{ id: 'prueba01', name: 'Prueba' }], inside: () => true, near: () => true };
  m.fbJoin(F, 'prueba01', 'Prueba'); let q = null; for (let i = 0; i < 400 && !(q && q.ok); i++) q = m.fbApply(F, { op: 'place', lv: 1, x: -500 + i % 20 * 50, z: -500 + Math.floor(i / 20) * 50, r: 0 }, c);
  if (!q || !q.ok || !F.list.length) throw Error('no dejan poner una base'); const b = F.list[0], id = b.id, d = b.op.length, go = o => m.fbApply(F, { id, ...o }, c);
  for (let i = 0; i < d; i++) go({ op: 'door', i, o: 1 }); go({ op: 'put', c: 0, item: { k: 'sup', t: 'med', n: 2 } }); go({ op: 'sort' }); go({ op: 'hit', i: 0, d: 20 }); go({ op: 'repair' }); go({ op: 'member', who: 'prueba02', add: 1, name: 'Dos' });
  m.fbApply(F, { op: 'place', lv: 1, x: 3000, z: 0, r: 0, move: 1 }, c); m.fbLoad(JSON.parse(JSON.stringify(F))); for (const e of b.ch) while (e.it.length) if (!go({ op: 'take', c: b.ch.indexOf(e), u: e.it[0].u }).ok) break; go({ op: 'demolish' });
  if (F.list.length) throw Error('no dejan quitar una base');
}
const R = (() => {
  try {
    const t = fs.readFileSync(PAGE, 'utf8'), a = t.indexOf('/*REGLAS*/'), b = t.indexOf('/*FIN-REGLAS*/');
    if (a > 0 && b > a) { const m = {}; new Function('m', t.slice(a, b) + '\nObject.assign(m,{fbNewWorld,fbLoad,fbJoin,fbFoot,fbApply});')(m); reglasOk(m); return m; }
  } catch (e) { console.error('Reglas de index.html:', e.message); }
  return require('./reglas.js');
})();
// ¿se subieron todos los archivos de esta versión? index.html trae al final la huella de los demás
const FALTAN = (() => {
  const m = PAGE && /<!--zb:([\w.,=-]+)-->\s*$/.exec(fs.readFileSync(PAGE, 'utf8').slice(-600)); if (!m) return [];
  return m[1].split(',').map(x => x.split('=')).filter(([f, h]) => { try { return crypto.createHash('sha1').update(fs.readFileSync(path.join(__dirname, f))).digest('hex').slice(0, 10) !== h; } catch (e) { return true; } }).map(x => x[0]);
})();
if (FALTAN.length) console.error('ATENCIÓN: falta subir (o es de otra versión): ' + FALTAN.join(', '));

const SOUND = /^\/sonidos\/((?:(?:armas|zombis|autos|helicoptero)\/)?([a-z0-9-]{1,60}\.ogg|LICENCIAS\.txt))$/;
const oggs = d => { try { return fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? oggs(path.join(d, e.name)) : /\.ogg$/.test(e.name) ? 1 : 0), 0); } catch (e) { return 0; } }, SOUNDS = oggs(path.join(__dirname, 'sonidos')) || (fs.readdirSync(__dirname).filter(n => /\.ogg$/.test(n)).length);
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/health') { res.end('ok'); return; }
  if (u === '/estado') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ version: BUILD, archivos: FALTAN.length ? 'FALTA SUBIR: ' + FALTAN.join(', ') : 'completos', sonidos: SOUNDS, cuentas: CTA.on ? 'activadas' + (CTA.own ? ', con nombre y clave' : ', en Firebase') : 'apagadas', ...(CTA.own ? { registrados: CTA.total(), sello: CTA.fijo ? 'fijo' : 'del disco' } : {}), memoria: Math.round(process.memoryUsage().rss / 1048576) + ' MB', en_linea: amgS.size, salas: [...rooms.values()].map(r => ({ jugadores: online(r).size, empezada: r.started, mundo: r.sim ? r.sim.ready ? r.sim.stat : 'creándose' : 'parado' })) })); return; }
  if (u === '/trato') { const q = new URL(req.url, 'http://x').searchParams, k = String(q.get('i') || '').slice(0, 40), T = TRA.get(k), i = T ? T.s.indexOf(String(q.get('s'))) : -1; res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(i < 0 ? { t: 'tr', k: 'x', id: k, why: '' } : traRes(T, i))); return; }
  if (u === '/cuenta') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify({ ...CTA.config(), t: Date.now() })); return; }
  if (u.startsWith('/cta/') && CTA.http) { CTA.http(req, res, u); return; }
  if (u === '/three.min.js') { res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=604800' }); fs.createReadStream(path.join(__dirname, 'three.min.js')).on('error', () => res.end()).pipe(res); return; }
  // sonidos: en su carpeta (sonidos/armas/pistola.ogg) o sueltos junto a server.js, que es como quedan al subirlos desde el teléfono
  const so = SOUND.exec(u), sf = so && [path.join('sonidos', so[1]), path.join('sonidos', so[2]), so[2]].map(q => path.join(__dirname, q)).find(q => fs.existsSync(q));
  if (sf) { res.writeHead(200, { 'Content-Type': so[2].endsWith('.ogg') ? 'audio/ogg' : 'text/plain; charset=utf-8', 'Content-Length': fs.statSync(sf).size, 'Cache-Control': so[2].endsWith('.ogg') ? 'public, max-age=31536000, immutable' : 'no-cache' }); fs.createReadStream(sf).on('error', () => res.end()).pipe(res); return; }
  if ((u === '/' || u === '/index.html') && PAGE) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    fs.createReadStream(PAGE).pipe(res); return;
  }
  res.writeHead(404); res.end('No encontrado');
});
const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });

const num = (v, a, b, d = 0) => Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : d;
const send = (p, o) => { if (p && p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(o)); };
const cast = (r, o, except) => { const s = typeof o === 'string' ? o : JSON.stringify(o); for (const p of r.players.values()) if (p !== except && p.ws && p.ws.readyState === 1) p.ws.send(s); };
const cleanName = n => String(n || '').replace(/[<>&"'`]/g, '').trim().slice(0, 16) || 'Jugador';
const charOf = c => num(Math.trunc(Number(c)), 0, 6);

/* ----- guardado en disco: una sala = un archivo ----- */
const file = code => path.join(DATA_DIR, code + '.json');
const newWorld = () => ({ taken: {}, loot: {}, partial: {}, doors: {}, wrecks: [], veh: {}, camp: null, elev: {}, mu: {}, ml: {}, ni: null, tm: null });
const newEp = () => Date.now().toString(36) + crypto.randomBytes(3).toString('hex'); // marca del mundo: cambia cuando la sala vuelve a un punto guardado
function makeRoom(code, seed) { return { code, seed, started: false, ff: false, marks: [], mk: 0, players: new Map(), host: null, owner: null, hl: null, sim: null, snap: null, simN: 0, simT: 0, drv: new Map(), pas: new Map(), hum: new Map(), asks: new Map(), world: newWorld(), fb: R.fbNewWorld(), prog: {}, inbox: {}, seq: 0, claims: new Map(), rids: new Map(), saveT: null, emptyT: 0, sid: code + '-' + crypto.randomBytes(4).toString('hex'), uids: [], gente: {}, tks: new Map(), ck: null, ckw: new Set(), preT: 0, ep: newEp(), br: 0, brn: 0, brF: 0, brS: 0, hist: null }; }
function save(r) {
  clearTimeout(r.saveT); r.saveT = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const q = r.br ? r.hist || blank() : r, d = { v: 1, code: r.code, seed: r.seed, br: r.br, started: r.br ? false : r.started, ff: q.ff, marks: q.marks, mk: r.mk, world: q.world, fb: q.fb, prog: q.prog, inbox: q.inbox, seq: r.seq, rids: r.br ? [] : [...r.rids], owner: r.owner, snap: q.snap, sid: r.sid, uids: r.uids, gente: r.gente, ep: r.ep, on: r.players.size };
    fs.writeFileSync(file(r.code) + '.tmp', JSON.stringify(d)); fs.renameSync(file(r.code) + '.tmp', file(r.code));
  } catch (e) { console.error('no se pudo guardar la sala', r.code, e.message); }
}
const saveSoon = r => { if (!r.saveT) r.saveT = setTimeout(() => save(r), 1500); };
function getRoom(c) {
  const code = String(c || '').toUpperCase(); if (rooms.has(code)) return rooms.get(code); if (!CODE.test(code)) return null;
  let d; try { d = JSON.parse(fs.readFileSync(file(code), 'utf8')); } catch (e) { return null; }
  const r = makeRoom(code, d.seed); r.started = !!d.started; r.ff = !!d.ff; r.marks = Array.isArray(d.marks) ? d.marks : []; r.mk = d.mk | 0; r.seq = d.seq | 0;
  Object.assign(r.world, d.world); r.fb = R.fbLoad(d.fb); r.prog = d.prog || {}; r.inbox = d.inbox || {}; r.rids = new Map(Array.isArray(d.rids) ? d.rids : []); r.owner = d.owner || null; r.snap = d.snap || null; r.emptyT = Date.now(); if (d.sid) r.sid = d.sid; if (d.ep) r.ep = String(d.ep); r.uids = Array.isArray(d.uids) ? d.uids : []; r.gente = d.gente || {}; try { r.ck = JSON.parse(fs.readFileSync(file(code) + '.ck', 'utf8')); } catch (e) {} try { r.vivo = d.on ? fs.statSync(file(code)).mtimeMs : 0; } catch (e) {} if (d.br) setMode(r, num(d.br | 0, 0, 2)); rooms.set(code, r); return r;
}
try { for (const f of fs.readdirSync(DATA_DIR)) { const p = path.join(DATA_DIR, f); if (/\.json(\.tmp|\.ck)?$/.test(f) && Date.now() - fs.statSync(p).mtimeMs > KEEP) fs.unlinkSync(p); } } catch (e) {}
/* ----- modo de la sala: 0 supervivencia · 1 Battle Royale todos contra todos · 2 Battle Royale en equipo contra rivales -----
   Al pasar a Battle Royale, el mundo, las bases y el progreso de supervivencia se apartan; al volver, siguen como estaban. */
const blank = () => ({ ff: false, marks: [], world: newWorld(), fb: R.fbNewWorld(), prog: {}, inbox: {}, snap: null });
function setMode(r, br) {
  if (r.br === br) return; if (r.sim) { const S = r.sim; r.sim = null; S.w.terminate(); } r.simT = r.simN = 0;
  if (!r.br) { r.hist = {}; for (const k in blank()) r.hist[k] = r[k]; Object.assign(r, blank()); } else if (!br) { Object.assign(r, r.hist || blank()); r.hist = null; }
  r.br = br; r.started = false; r.brF = r.brS = 0; if (br) r.ff = br === 1; loose(r);
}
// nadie tiene nada en la mano: asientos, volantes, ayudantes y objetos a medio recoger
function loose(r) { r.hl = null; for (const k of ['claims', 'hum', 'drv', 'pas']) r[k].clear(); for (const q of r.players.values()) { q.s = q.ffBy = q.fld = null; q.play = false; } }
// partida nueva: el mismo mapa, todo como al principio
function brStart(r) {
  const S = r.sim, on = S && S.ready && !S.ending; Object.assign(r, blank()); r.ff = r.br === 1; r.brn = r.brn % 1e6 + 1; r.brF = 0; r.brS = on ? 1 : 0; r.started = true; r.rids.clear(); loose(r);
  if (on) S.w.postMessage({ c: 'init', room: roomMsg(r), w: worldMsg(r), snap: null, hl: null }); else simStart(r);
  pushRoom(r); cast(r, { t: 'start', seed: r.seed }); for (const q of r.players.values()) if (q.ws) sync(q, true); saveSoon(r); console.log('sala', r.code, '· Battle Royale n.º', r.brn);
}
function flush() { for (const r of rooms.values()) if (r.saveT || r.sim) save(r); }
let bye = false; for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => {
  if (bye) return; bye = true; amDisk(); if (CTA.cierra) CTA.cierra(); flush(); if (!CTA.on) process.exit(0); server.close(); for (const r of rooms.values()) if (r.players.size) ckPre(r);
  Promise.race([Promise.allSettled([...rooms.values()].map(r => r.upP)), new Promise(z => setTimeout(z, 8000))]).then(() => process.exit(0));
});

/* ----- puntos de guardado: al empezar y al terminar cada horda -----
   Si se van todos en plena horda, la partida sigue desde el principio de esa horda. Si ya la habían superado,
   el reloj vuelve al momento en que terminó, aunque hubiera pasado un día, pero nadie pierde nada: bases,
   cofres, jefes, cosas y dinero se quedan como estaban al irse. Antes de la primera horda se guarda tal cual. */
const pack = o => zlib.deflateRawSync(JSON.stringify(o)).toString('base64'), unpack = s => JSON.parse(zlib.inflateRawSync(Buffer.from(String(s), 'base64'), { maxOutputLength: 12e6 }).toString());
const ckFile = r => { try { fs.writeFileSync(file(r.code) + '.ck', JSON.stringify(r.ck)); } catch (e) { console.error('no se pudo guardar el punto', r.code, e.message); } };
const obj = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {}, arr = v => Array.isArray(v) ? v : [];
function ckStart(r, m) { if (r.br) return; cast(r, { t: 'ckq' }); clearTimeout(r.ckT); r.ckE = Date.now() + 1800; r.ckT = setTimeout(() => ckDone(r, m.f === 'fin' ? 'fin' : 'ini', m.n | 0, m.d | 0, m.s), 1800); }
function ckDone(r, f, n, d, snap, q) {
  if (rooms.get(r.code) !== r) return;
  r.ck = { f, n, d, q, t: Date.now(), z: pack({ seed: r.seed, ff: r.ff, marks: r.marks, mk: r.mk, world: r.world, fb: r.fb, prog: r.prog, inbox: r.inbox, seq: r.seq, owner: r.owner, gente: r.gente, snap }) }; save(r); ckFile(r);
  if (f !== 'pre' && !q) cast(r, { t: 'ck', f, n }); ckUp(r);
}
// horda superada: el mundo de ahora mismo con el reloj en el momento en que terminó
const ckFin = r => {
  const c = r.ck, s = r.snap; if (!c || c.f !== 'fin' || !s || s.hd || (s.hn | 0) !== c.n) return null; let a; try { a = unpack(c.z).snap; } catch (e) {}
  return a ? { ...s, h: a.h, n: a.n, hn: a.hn, w: a.w, wr: a.wr, hd: null, q: [] } : null;
};
// fuera de las hordas se va guardando lo que haya en ese momento
const ckPre = r => {
  if (r.br || !r.started || !r.snap) return;
  if (!r.ck || r.ck.f === 'pre') { if (CTA.on) { r.preT = Date.now(); ckDone(r, 'pre', 0, Math.floor((+r.snap.h || 0) / 24) + 1, r.snap); } return; }
  const s = ckFin(r); if (s) { r.preT = Date.now(); ckDone(r, 'fin', r.ck.n, r.ck.d, s, 1); }
};
const ckToks = r => { const n = Date.now() + 20000; return r.uids.map(u => r.tks.get(u)).filter(t => t && t.e > n).map(t => t.tk); };
const ckO = (r, c) => ({ codigo: r.code, horda: c.n, fase: c.f, dia: c.d, t: c.t, version: BUILD, nombres: r.uids.map(u => r.gente[pidOf('u:' + u)] || 'Jugador'), miembros: r.uids, d: c.z });
// cuentas propias: quien se va, o guarda el teléfono, se lleva la copia más nueva de la partida (el disco gratis se borra al dormirse el servidor)
function ckLleva(p) { const r = p.room, n = Date.now(); if (!CTA.own || !CTA.on || r.br || !p.uid || !r.started) return; if (n - (r.llT || 0) > 3000) { r.llT = n; ckPre(r); } if (r.ck && r.uids.includes(p.uid)) try { send(p, { t: 'cks', ...CTA.copia(r.sid, ckO(r, r.ck)) }); } catch (e) { console.error('copia', e.message); } }
async function ckSend(r, c) {
  const o = ckO(r, c); let last = Error('nadie con la sesión al día');
  for (let k = 0; k < 2; k++) { for (const tk of ckToks(r)) try { return await CTA.guardar(r.sid, o, tk); } catch (e) { last = e; if (e.http !== 403) throw e; } if (last.http !== 403) break; r.sid = r.code + '-' + crypto.randomBytes(4).toString('hex'); }
  throw last; // con 403 en todos los pases se intenta una vez como partida nueva
}
function ckUp(r, k = 0) {
  const c = r.ck; clearTimeout(r.upT); if (!CTA.on || !c || !r.uids.length) return;
  return r.upP = ckSend(r, c).then(x => { c.up = 1; if (x && x.s) cast(r, { t: 'cks', ...x }); if (c.f !== 'pre') cast(r, { t: 'ck', f: c.f, n: c.n, up: 1, q: c.q }); }, e => {
    console.error('guardar partida', r.code, e.message); if (k < 6 && r.ck === c) r.upT = setTimeout(() => ckUp(r, k + 1), [2e3, 8e3, 3e4, 9e4, 24e4, 6e5][k]); if (k === 1 && c.f !== 'pre' && !c.q) cast(r, { t: 'ck', f: c.f, n: c.n, up: 0 });
  });
}
// apaga el mundo y suelta lo que tenían a medias; cada quien recupera lo suyo al entrar
function ckOff(r) { if (r.sim) { const S = r.sim; r.sim = null; S.w.terminate(); } r.simT = r.simN = 0; r.hl = null; for (const k of ['hum', 'claims', 'drv', 'pas']) r[k].clear(); r.ckw = new Set(Object.keys(r.prog)); console.log('sala', r.code, '· sigue desde', r.ck.f === 'pre' ? 'antes de la primera horda' : (r.ck.f === 'fin' ? 'el final' : 'el principio') + ' de la horda ' + r.ck.n); }
// todo vuelve al punto guardado
function ckApply(r) {
  const c = r.ck; let s; try { s = unpack(c.z); } catch (e) { console.error('punto dañado', r.code, e.message); return false; } if (!s || typeof s !== 'object') return false; const w = obj(s.world);
  r.world = { ...newWorld(), taken: obj(w.taken), loot: obj(w.loot), partial: obj(w.partial), doors: obj(w.doors), wrecks: arr(w.wrecks).slice(0, 200), veh: obj(w.veh), camp: arr(w.camp).length ? w.camp : null, elev: obj(w.elev), mu: obj(w.mu), ml: obj(w.ml), ni: w.ni && w.ni.s ? w.ni : null };
  r.fb = R.fbLoad(s.fb); r.prog = obj(s.prog); r.inbox = obj(s.inbox); r.seq = Math.max(r.seq, s.seq | 0); r.marks = arr(s.marks).slice(0, 12); r.mk = Math.max(r.mk, s.mk | 0); r.snap = s.snap || null; r.rids.clear(); r.ep = newEp(); r.ckB = c.t; ckOff(r); return true;
}
// alguien vuelve a una sala de la que se habían ido todos; si solo fue el servidor, que se reinició un momento, siguen donde estaban
const revive = r => {
  if (r.br || r.players.size || !r.started || !r.ck || r.ck.f === 'pre') return; const v = r.vivo; r.vivo = 0; if (v && Date.now() - v < GRACE) return;
  const s = ckFin(r); if (!s) return void ckApply(r); r.snap = s; r.world.tm = null; r.ckB = 0; ckOff(r);
};
function fromCloud(id, g) {
  let s; try { s = unpack(g.d); } catch (e) { return null; } if (!s || !Number.isInteger(s.seed) || s.seed < 1 || s.seed > 2147483646) return null;
  const code = CODE.test(g.codigo) && !rooms.has(g.codigo) ? g.codigo : newCode(), r = makeRoom(code, s.seed); r.started = true; r.sid = id; r.uids = g.miembros.slice(0, 40); r.gente = obj(s.gente); r.owner = typeof s.owner === 'string' ? s.owner : null; r.ff = !!s.ff;
  r.ck = { f: ['ini', 'fin'].includes(g.fase) ? g.fase : 'pre', n: g.horda, d: g.dia, t: g.t, z: g.d, up: 1 }; if (!ckApply(r)) return null; r.emptyT = r.preT = r.vivo = Date.now(); rooms.set(code, r); save(r); ckFile(r); return r;
}
function newCode() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let c; do { c = Array.from({ length: 5 }, () => A[crypto.randomInt(A.length)]).join(''); } while (rooms.has(c) || fs.existsSync(file(c))); return c; }
function roomMsg(r) {
  return { t: 'room', code: r.code, seed: r.seed, started: r.started, br: r.br, brn: r.brn, sv: r.br ? r.hist && Object.keys(r.hist.prog).length ? 1 : 0 : Object.keys(r.prog).length ? 1 : 0, ff: r.ff, max: MAX, host: r.host, marks: r.marks,
    players: [...r.players.values()].map(p => ({ id: p.id, name: p.name, char: p.char, col: p.col, connected: !!p.ws, host: p.id === r.host, l: p.lob || null, pl: p.play ? 1 : 0, rp: p.rp | 0 })) };
}
const pushRoom = r => { const m = roomMsg(r); cast(r, m); toSim(r, m); amSoon(); };

/* ----- el mundo de la sala: uno y solo uno, en un hilo aparte ----- */
const toSim = (r, m) => { if (r.sim && r.sim.ready) r.sim.w.postMessage(m); };
const worldMsg = r => { const w = r.world; return { t: 'wsync', taken: Object.keys(w.taken), partial: w.partial, loot: Object.entries(w.loot).map(([id, v]) => [id, ...v]), doors: w.doors, wrecks: w.wrecks, veh: Object.values(w.veh), pas: [...r.pas], camp: w.camp, elev: w.elev, mu: w.mu, ml: w.ml, ni: w.ni, tm: w.tm, marks: r.marks, fb: r.fb }; };
function simStart(r) {
  if (r.sim || !r.started || !BUILD) return;
  if ([...rooms.values()].filter(q => q.sim).length >= MAX_WORLDS) { if (Date.now() - r.simT > 20000) { r.simT = Date.now(); cast(r, { t: 'x', k: 'ms', from: 'srv', s: 'El servidor está lleno: tu mundo empezará cuando quede sitio' }); } return; }
  const S = r.sim = { w: new Worker(path.join(__dirname, 'mundo.js'), { workerData: { page: PAGE, seed: r.seed }, resourceLimits: { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 2 } }), ready: false, hb: Date.now(), stat: null, sig: null };
  S.w.on('message', m => { if (r.sim !== S) return; S.hb = Date.now(); try { typeof m === 'string' ? simMsg(r, m) : simCtl(r, S, m); } catch (e) { console.error('mundo', r.code, e); } });
  S.w.on('error', e => console.error('el mundo de la sala', r.code, 'falló:', e.message));
  // si el mundo se cae, vuelve a levantarse desde la última copia, con los mismos zombis
  S.w.on('exit', () => { if (r.sim !== S) return; r.sim = null; r.simT = Date.now(); r.simN++; });
}
function simCtl(r, S, m) {
  if (m.c === 'ready') { S.sig = m.sig; S.ready = true; if (r.br) { if (r.brS) return brStart(r); r.brS = 1; } S.w.postMessage({ c: 'init', room: roomMsg(r), w: worldMsg(r), snap: r.snap, hl: r.hl }); r.dirty = true; console.log('sala', r.code, '· mundo listo en', m.ms, 'ms'); }
  else if (m.c === 'hb') { S.stat = { ms: m.ms, pausa: m.stop, ...m.i }; if (!m.stop) r.simN = 0; }
  else if (m.c === 'snap') { if (m.snap) { r.snap = m.snap; saveSoon(r); } if (m.end) { if (S.fin) S.fin(); else simKill(r); } }
}
function simKill(r) { const S = r.sim; if (!S) return; r.sim = null; r.simT = 0; S.w.terminate(); if (rooms.has(r.code)) { save(r); if (!r.players.size) ckPre(r); } }
// sala vacía: se pide la última copia y se libera la memoria
function simStop(r) { const S = r.sim; if (!S || S.ending) return; S.ending = true; if (!S.ready) return simKill(r); S.w.postMessage({ c: 'snap', end: 1 }); setTimeout(() => { if (r.sim === S) simKill(r); }, 3000); }
// la identidad de cada jugador sale de una clave que guarda su navegador: así conserva su progreso y sus cofres
const pidOf = key => typeof key === 'string' && key.length >= 16 ? crypto.createHash('sha1').update(key).digest('hex').slice(0, 8) : crypto.randomBytes(4).toString('hex');
function addPlayer(r, ws, m) {
  let id = pidOf(m.key), old = r.players.get(id);
  if (old && old.ws && m.uid) { const w = old.ws; w.p = null; send(old, { t: 'closed', msg: 'Entraste con tu cuenta en otro aparato' }); w.close(); old.ws = null; freeThings(r, old); }
  if (old && old.ws) { let n = 2; while (r.players.has(id + '-' + n) && r.players.get(id + '-' + n).ws) n++; id = id + '-' + n; old = r.players.get(id); }
  if (old) sessions.delete(old.token);
  const used = new Set([...r.players.values()].filter(p => p !== old).map(p => p.col)); let col = old ? old.col : 0; while (used.has(col)) col++;
  const p = { id, token: crypto.randomBytes(18).toString('hex'), name: cleanName(m.name), char: charOf(m.keep && r.prog[id] && Number.isInteger(r.prog[id].char) ? r.prog[id].char : m.char), col, ws, room: r, s: old ? old.s : null, gone: 0, shT: 0, seenT: Date.now(), dmg: 0, dmgT: 0, uid: m.uid || null, tk: m.uid ? m.tk : null, tkE: m.uid ? m.exp : 0 }; r.gente[id] = p.name; if (p.uid) { r.tks.set(p.uid, { tk: p.tk, e: p.tkE }); if (!r.uids.includes(p.uid) && r.uids.length < 40) { r.uids.push(p.uid); if (r.ck && r.ck.up) { clearTimeout(r.upT); r.upT = setTimeout(() => ckUp(r), 2500); } } }
  r.players.set(p.id, p); sessions.set(p.token, p); ws.p = p; r.emptyT = 0;
  // el creador es siempre el anfitrión; si no está, lo sustituye alguien mientras vuelve
  if (!r.owner) r.owner = p.id; const h = r.players.get(r.host); if (p.id === r.owner || !h || !h.ws) r.host = p.id;
  return p;
}
const roomFull = (r, m) => { const q = r.players.get(pidOf(m.key)); return !(q && (!q.ws || m.uid)) && r.players.size >= MAX; };
// todo lo que un jugador necesita para ponerse al día: el mundo, las bases, su progreso y lo que tenía pendiente de recibir
function sync(p, fresh) {
  const r = p.room; simStart(r);
  send(p, { ...worldMsg(r), fresh, ck: r.ck && r.ckw.has(p.id) ? [r.ck.f, r.ck.n, r.ckB ? Math.max(1, Date.now() - r.ckB) : 0] : 0, prog: r.br ? null : r.prog[p.id] || null, inbox: r.inbox[p.id] || [] });
}
function joinBases(p) { const ev = R.fbJoin(p.room.fb, p.id, p.name); if (ev.length) { cast(p.room, { t: 'fb', ev }); saveSoon(p.room); } }
function setHost(r, p) { r.host = p.id; cast(r, { t: 'host', id: p.id, name: p.name }); pushRoom(r); }
function online(r, except) { return new Set([...r.players.values()].filter(p => p.ws && p !== except).map(p => p.id)); }
const pushHeli = r => { const m = { t: 'hl', h: r.hl }; cast(r, m); toSim(r, m); };
function heliDrop(r, p) { if (hlDrop(r.hl, p.id, online(r, p))) { r.hlT = Date.now(); pushHeli(r); } }
function pickHost(r, except) { return [...r.players.values()].find(p => p.ws && p !== except && p.s) || [...r.players.values()].find(p => p.ws && p !== except); }
// al desconectarse suelta el asiento, el volante y lo que tenía a medias
function freeThings(r, p) {
  heliDrop(r, p);
  for (const [v, id] of r.drv) if (id === p.id) { r.drv.delete(v); if (r.world.veh[v]) { const m = { t: 'x', k: 'vh', v: r.world.veh[v], from: 'srv' }; cast(r, m); toSim(r, m); } }
  for (const [v, id] of r.pas) if (id === p.id) seatFree(r, v);
  for (const [id, c] of r.claims) if (c.id === p.id) r.claims.delete(id);
}
// el segundo puesto de un auto queda libre para todos
function seatFree(r, v) { if (!r.pas.delete(v)) return; const m = { t: 'x', k: 'vp', id: v, from: 'srv' }; cast(r, m); toSim(r, m); }
function removePlayer(p) {
  const r = p.room; amSoon(); freeThings(r, p); r.players.delete(p.id); for (const [id, o] of r.hum) if (o === p.id) r.hum.delete(id); sessions.delete(p.token); if (p.ws) p.ws.p = null;
  if (!r.players.size) { r.emptyT = Date.now(); r.hl = null; if (r.br) { r.started = false; simKill(r); return void save(r); } save(r); simStop(r); return; }
  if (r.host === p.id) { const n = pickHost(r); if (n) return setHost(r, n); r.host = r.players.keys().next().value; }
  pushRoom(r);
}
function storeLoot(r, id, x, y, z, item) { const L = r.world.loot; if (r.world.taken[id] || !item) return; L[id] = [x, y, z, item]; const k = Object.keys(L); if (k.length > 300) delete L[k[0]]; }

const badVer = (ws, m) => { if (BUILD && m.b === BUILD) return false; ws.send(JSON.stringify({ t: 'error', code: 'join', msg: BUILD ? 'Tu juego es de otra versión. Abre el juego desde la dirección del servidor o recarga la página.' : 'Al servidor le falta el juego: sube la carpeta «servidor» completa' })); return true; };
const H = {
  ping: (ws, m) => ws.send(JSON.stringify({ t: 'pong', n: m.n })),
  create(ws, m) {
    if (badVer(ws, m)) return; if (ws.p) removePlayer(ws.p);
    const r = makeRoom(newCode(), crypto.randomInt(1, 2147483646));
    rooms.set(r.code, r); if (m.br) setMode(r, num(Math.trunc(Number(m.br)) || 0, 0, 2)); const p = addPlayer(r, ws, m); r.host = r.owner = p.id; send(p, { t: 'joined', id: p.id, token: p.token, ep: r.ep }); pushRoom(r); save(r);
  },
  join(ws, m) {
    if (badVer(ws, m)) return; const r = getRoom(m.code), err = msg => ws.send(JSON.stringify({ t: 'error', code: 'join', msg }));
    if (!r) return err(m.rejoin ? 'El servidor se reinició y esta partida ya no existe' : 'Ese lobby ya no existe');
    if (roomFull(r, m)) return err('El lobby está lleno');
    if (ws.p) removePlayer(ws.p); revive(r);
    const p = addPlayer(r, ws, m); send(p, { t: 'joined', id: p.id, token: p.token, rejoin: !!m.rejoin, char: p.char, ep: r.ep, pg: r.prog[p.id] ? 1 : 0 }); pushRoom(r); send(p, { t: 'hl', h: r.hl }); sync(p, !m.rejoin); joinBases(p);
  },
  resume(ws, m) {
    if (badVer(ws, m)) return; const p = sessions.get(String(m.token || ''));
    if (!p) return ws.send(JSON.stringify({ t: 'error', code: 'no_session', msg: 'Esa partida ya no existe' }));
    if (p.ws && p.ws !== ws) { p.ws.p = null; try { p.ws.close(); } catch (e) {} }
    p.ws = ws; ws.p = p; p.gone = 0; p.seenT = Date.now(); if (p.id === p.room.owner) p.room.host = p.id; send(p, { t: 'joined', id: p.id, token: p.token, resumed: true, ep: p.room.ep, pg: p.room.prog[p.id] ? 1 : 0 }); pushRoom(p.room); send(p, { t: 'hl', h: p.room.hl }); sync(p, !!m.fresh); joinBases(p);
  }
};
// continuar una partida guardada en la cuenta (la sala puede seguir viva, estar en el disco o solo en la nube)
H.open = async (ws, m) => {
  if (badVer(ws, m)) return; const id = String(m.id || ''), err = msg => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'error', code: 'join', msg })); }; if (!CTA.on || !/^[A-HJ-NP-Z2-9]{5}-[0-9a-f]{8}$/.test(id)) return err('Esa partida no existe');
  getRoom(id.slice(0, 5)); const live = () => [...rooms.values()].find(q => q.sid === id); let r = live();
  if (!r || !r.players.size) {
    let g = null, why = 'Esa partida ya no está guardada'; try { g = await CTA.abrir(id, m.tk); } catch (e) { if (e.http !== 403 && e.http !== 404) { console.error('abrir partida', e.message); why = 'No se pudo abrir la partida. Prueba otra vez en un momento'; } }
    if (ws.readyState !== 1) return; r = live(); // un compañero pudo abrirla mientras tanto
    if (g && (!r || !r.players.size && (!r.ck || g.t > r.ck.t))) { if (r) { simKill(r); rooms.delete(r.code); } r = fromCloud(id, g); why = 'La partida guardada está dañada'; }
    if (!r) return err(why);
  }
  return enter(ws, { ...m, code: r.code });
};
const enter = H.join, abrir = H.open;
// la sala ya no está en este servidor (se reinició y perdió su disco): quien vuelve la recupera de su cuenta
H.join = (ws, m) => {
  const code = String(m.code || '').toUpperCase(); if (!m.uid || !CODE.test(code) || getRoom(code)) return enter(ws, m);
  return CTA.buscar(code, m.uid, m.tk).catch(e => { console.error('buscar partida', e.message); }).then(g => { if (ws.readyState === 1) return g && !getRoom(code) ? abrir(ws, { ...m, id: g.id }) : enter(ws, m); });
};
// con las cuentas activadas hay que demostrar quién eres para crear, entrar o continuar una partida
const auth = f => (ws, m) => {
  delete m.uid; if (!CTA.on) return f(ws, m); if (ws.busy) return; ws.busy = true; const end = () => { ws.busy = false; };
  CTA.verificar(m.tk).then(async u => { if (ws.readyState !== 1) return; m.uid = u.uid; m.exp = u.exp; m.key = 'u:' + u.uid; if (u.n) m.name = u.n; await f(ws, m); }, e => { if (!/pase/.test(e.message)) console.error('cuentas:', e.message); if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'error', code: 'cuenta', msg: /pase/.test(e.message) ? 'Entra con tu cuenta para jugar en línea' : 'No se pudo comprobar tu cuenta. Prueba otra vez' })); }).catch(e => console.error('mensaje', m.t, e)).finally(end);
};
for (const k of ['create', 'join', 'open']) H[k] = auth(H[k]);
// Mensajes que necesitan estar dentro de una sala
// quien está dentro de un campo de fuerza no recibe disparos ni golpes de fuera; de dentro hacia fuera sí se puede
const inFld = (f, s) => Math.hypot(s[0] - f.x, s[2] - f.z) < f.r && Math.abs(s[1] - f.y) < f.r + 1;
const covered = (r, a, b) => [...r.players.values()].some(o => o.fld && o.fld.t > Date.now() && inFld(o.fld, a) && !inFld(o.fld, b));
const REACH = [76, 96, 51, 127, 33, 14, 254, 14, 90, 14, 14, 14, 134, 0, 16]; // alcance de cada arma con sus accesorios
// nadie puede hacer más daño por segundo del que permite el arma más fuerte
const budget = (p, d) => { const n = Date.now(); p.dmg = Math.max(0, p.dmg - (n - p.dmgT) * 9); p.dmgT = n; if (p.dmg + d > 60000) return false; p.dmg += d; return true; };
const G = {
  // el pase de la cuenta dura una hora: el juego manda uno nuevo antes de que venza
  tk(p, m) { if (!CTA.on || !p.uid || p.tkB) return; p.tkB = 1; CTA.verificar(m.tk).then(u => { if (u.uid === p.uid) { p.tk = m.tk; p.tkE = u.exp; p.room.tks.set(u.uid, { tk: m.tk, e: u.exp }); } }, () => {}).finally(() => { p.tkB = 0; }); },
  cp(p) { ckLleva(p); },
  leave(p) { const ws = p.ws; ckLleva(p); removePlayer(p); ws.send(JSON.stringify({ t: 'left' })); },
  char(p, m) { p.char = charOf(m.char); pushRoom(p.room); },
  // un mensaje corto en la sala: uno de los preparados (i) o escrito (s)
  say(p, m, r) {
    const n = Date.now(); if (p.play || n - (p.sayT || 0) < 600) return; p.sayT = n;
    const s = String(m.s || '').replace(/[<>&"'`\u0000-\u001f]/g, '').trim().slice(0, 60), o = { t: 'say', id: p.id, i: num(Math.trunc(Number(m.i)) || 0, 0, 7), ...(s ? { s } : {}) };
    for (const q of r.players.values()) if (!q.play) send(q, o);
  },
  // la ropa y la mochila que lleva puestas (un número); la ven los demás
  rp(p, m, r) { const c = Math.trunc(Number(m.r)); if (!(c >= 0 && c < 8388608) || p.rp === c) return; p.rp = c; if (!p.rpW) p.rpW = setTimeout(() => { p.rpW = null; if (r.players.get(p.id) === p) pushRoom(r); }, 220); },
  // sala de espera: solo lo reciben quienes todavía no están jugando
  lob(p, m, r) {
    const n = Date.now(); if (n - (p.lobT || 0) < 40) { clearTimeout(p.lobW); p.lobW = setTimeout(() => { if (p.ws && r.players.get(p.id) === p) G.lob(p, m, r); }, 60); return; } p.lobT = n;
    const i = (v, b) => num(Math.trunc(Number(v)), 0, b); p.lob = { w: i(m.w, 14), q: i(m.q, 4), r: m.r ? 1 : 0, e: i(m.e, 63), l: Math.max(1, i(m.l, 10)), v: m.v === 'A' || m.v === 'B' ? m.v : '', b: i(m.b, 9999) };
    for (const q of r.players.values()) if (!q.play) send(q, { t: 'lob', id: p.id, l: p.lob });
  },
  cfg(p, m, r) { if (r.host !== p.id) return send(p, roomMsg(r)); if (m.br !== undefined && !r.started) { const v = num(Math.trunc(Number(m.br)) || 0, 0, 2); if (v !== r.br) { setMode(r, v); for (const q of r.players.values()) if (q.ws) sync(q, true); } } if (m.ff !== undefined && !r.br) r.ff = !!m.ff; pushRoom(r); saveSoon(r); },
  // todos vuelven a la sala de espera: para cambiar de modo, de personaje o esperar a alguien. Nada se pierde
  sala(p, m, r) {
    if (r.host !== p.id || !r.started || r.salT) return;
    const fin = () => { r.salT = 0; if (rooms.get(r.code) !== r || !r.started) return; const S = r.sim; if (S) { r.sim = null; S.w.terminate(); } r.simT = r.simN = 0; r.started = false; r.brF = r.brS = 0; loose(r); pushRoom(r); save(r); };
    if (r.br) return fin();
    // supervivencia: antes de apagar el mundo se pide lo último de cada quien y la última copia, para seguir después justo donde iban
    cast(r, { t: 'x', k: 'ms', from: 'srv', s: '💾 Guardando: volvemos todos al lobby…' }); cast(r, { t: 'ckq' });
    r.salT = setTimeout(() => { const S = r.sim; if (!S || !S.ready || S.ending) return fin(); S.ending = true; S.fin = fin; S.w.postMessage({ c: 'snap', end: 1 }); setTimeout(() => { if (r.salT) fin(); }, 3000); }, Math.max(900, (r.ckE || 0) - Date.now() + 150));
  },
  start(p, m, r) {
    if (r.host !== p.id) return; if (r.br) { const n = Date.now(); if (n - (r.brT || 0) < 2500 || r.started && !r.brF && [...r.players.values()].some(q => q.ws && q.s && !(q.s[8] & 1))) return; r.brT = n; return brStart(r); }
    r.started = true; simStart(r); cast(r, { t: 'start', seed: r.seed }); pushRoom(r); save(r); },
  st(p, m) {
    const s = m.s; if (!Array.isArray(s) || s.length < 9 || !s.every(Number.isFinite)) return;
    p.s = [num(s[0], -1720, 3700), num(s[1], -20, 190), num(s[2], -1720, 1800), s[3], num(s[4], 0, 1), Math.trunc(num(s[5], 0, 20)), num(s[6], 0, 999), num(s[7], 1, 999), s[8] | 0, (s[9] | 0) & 1023]; p.room.dirty = true; p.play = true;
  },
  sh(p, m, r) { const n = Date.now(); if (p.s && (p.s[0] > 2350 || p.s[8] & 16) && !(m.q & 1) && n - (p.noT || 0) > 250) { p.noT = n; toSim(r, { t: 'x', k: 'no', from: p.id }); } const v = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite); if (n - p.shT < 30 || !v(m.a) || !v(m.b)) return; p.shT = n; cast(r, { t: 'sh', from: p.id, a: m.a, b: m.b, w: m.w | 0, ...(m.q ? { q: m.q & 3 } : {}) }, p); },
  // fuego amigo: decide el servidor. Desactivado, no sale ningún daño entre jugadores
  hit(p, m, r) {
    const q = r.players.get(m.id), d = num(m.d, 0, r.br ? 95 : 600); if (!r.ff || !(d > 0) || !q || q === p || !q.ws || !q.s || !p.s || (q.s[8] & 1) || (p.s[8] & 33)) return;
    const reach = m.w === 'm' ? 14 : m.w === 'v' ? 10 : m.w === 'c' || m.w === 13 ? r.br ? 130 : 0 : REACH[m.w | 0] || 0; if (!Number.isFinite(reach) || Math.hypot(q.s[0] - p.s[0], q.s[1] - p.s[1], q.s[2] - p.s[2]) > reach + 10 || covered(r, q.s, p.s) || !budget(p, d)) return;
    q.ffBy = [p.id, Date.now()]; send(q, { t: 'dmg', d, name: p.name, from: p.id, ...(r.br ? { w: m.w } : {}) });
  },
  // un jugador cae por fuego amigo: quien lo hizo pierde 10 monedas, una vez por caída
  ffk(p, m, r) {
    if (r.br) return;
    const f = p.ffBy, n = Date.now(), k = f && r.players.get(f[0]); p.ffBy = null; if (!r.ff || !k || n - f[1] > 4000 || n - (p.ffkT || 0) < 3000) return; p.ffkT = n;
    if (k.ws) send(k, { t: 'ffpen', n: 10, name: p.name }); else if (r.prog[k.id] && r.prog[k.id].money > 0) { r.prog[k.id].money = Math.max(0, r.prog[k.id].money - 10); saveSoon(r); }
    cast(r, { t: 'x', k: 'ms', from: 'srv', s: '💀 ' + k.name + ' mató a su compañero ' + p.name }, k);
  },
  rev(p, m, r) { const q = r.players.get(m.id); if (!q || !q.s || !p.s || !(q.s[8] & 32) || Math.hypot(q.s[0] - p.s[0], q.s[2] - p.s[2]) > 6) return; send(q, { t: 'revived', by: p.name }); send(p, { t: 'revok', name: q.name }); },
  mk(p, m, r) {
    if (m.a === 'add' && r.marks.length < 12 && Number.isFinite(m.x) && Number.isFinite(m.z)) r.marks.push({ id: 'k' + (++r.mk), x: num(m.x, -1800, 3700), z: num(m.z, -1800, 1800), c: num(m.c | 0, 0, 5) });
    else if (m.a === 'del') r.marks = r.marks.filter(k => k.id !== m.id); else return; pushRoom(r); saveSoon(r);
  },
  // progreso de cada jugador: se guarda en el servidor y confirma lo que ya recibió
  prog(p, m, r) {
    if (r.br) return;
    if (m.p && typeof m.p === 'object' && JSON.stringify(m.p).length < 20000) { r.prog[p.id] = m.p; r.ckw.delete(p.id); }
    if (Array.isArray(m.ack) && r.inbox[p.id]) r.inbox[p.id] = r.inbox[p.id].filter(e => !m.ack.includes(e.seq));
    saveSoon(r);
  },
  // botín: solo un jugador puede llevarse cada objeto; el servidor lo decide
  loot(p, m, r) {
    const id = String(m.id || '').slice(0, 48), w = r.world, c = r.claims.get(id), mine = c && c.id === p.id;
    if (!id) return;
    if (m.done) {
      if (!mine) return; r.claims.delete(id); w.taken[id] = p.id; delete w.loot[id]; delete w.partial[id];
      if (!r.br && m.p && JSON.stringify(m.p).length < 20000) r.prog[p.id] = m.p; saveSoon(r); { const o = { t: 'x', k: 'lt', id, from: 'srv' }; if (r.br) toSim(r, o); return cast(r, o, p); }
    }
    if (m.cancel) {
      if (!mine) return; r.claims.delete(id);
      if (Number.isFinite(m.n) && m.n > 0) { w.partial[id] = m.n; if (w.loot[id]) w.loot[id][3].n = m.n; if (m.p) r.prog[p.id] = m.p; saveSoon(r); cast(r, { t: 'x', k: 'ln', id, n: m.n, from: 'srv' }, p); }
      return;
    }
    if (w.taken[id]) { send(p, { t: 'x', k: 'lt', id, from: 'srv' }); return send(p, { t: 'lootr', id, ok: false }); }
    if (c && !mine && Date.now() - c.t < 5000) return send(p, { t: 'lootr', id, ok: false });
    r.claims.set(id, { id: p.id, t: Date.now() }); send(p, { t: 'lootr', id, ok: true, n: w.partial[id] });
  },
  // bases, cofres y jefes (el daño de los zombis a una base solo lo manda el mundo): se aplican aquí con las mismas reglas que el juego y se reparten a todos
  fb(p, m, r) {
    const key = m.rid ? p.id + '|' + String(m.rid).slice(0, 24) : null;
    if (key && r.rids.has(key)) return send(p, r.rids.get(key));
    const inside = b => { const [w, d] = R.fbFoot(b.lv, b.r); return !!p.s && Math.abs(p.s[0] - b.x) < w / 2 && Math.abs(p.s[2] - b.z) < d / 2; };
    const res = R.fbApply(r.fb, m, { pid: p.id, name: p.name, host: p.id === 'srv' || (r.host === p.id && !SIMOPS.has(m.op)), players: [...r.players.values()].map(q => ({ id: q.id, name: q.name })), inside, near: (x, z, d) => !!p.s && Math.hypot(p.s[0] - x, p.s[2] - z) < d });
    if (res.events.length) {
      for (const e of res.events) if (e.k === 'gone') for (const d of e.drops || []) storeLoot(r, d.id, d.x, 0, d.z, d.item);
      cast(r, { t: 'fb', ev: res.events }); toSim(r, { t: 'fb', ev: res.events });
    }
    if (res.ok) {
      saveSoon(r);
      if (m.prog && JSON.stringify(m.prog).length < 20000) r.prog[p.id] = m.prog;
      const give = item => { const seq = ++r.seq; (r.inbox[p.id] || (r.inbox[p.id] = [])).push({ seq, item }); if (r.inbox[p.id].length > 60) r.inbox[p.id].shift(); return seq; };
      if (m.op === 'take') res.seq = give(res.item);
      if (m.op === 'bosschest' && res.loot) res.seqs = res.loot.map(give);
    }
    if (!key) return;
    const { events, ...out } = res, msg = { t: 'fbr', rid: m.rid, ...out };
    r.rids.set(key, msg); if (r.rids.size > 200) r.rids.delete(r.rids.keys().next().value); send(p, msg);
  },
  // daño a un zombi: el mundo comprueba que existe y la distancia, y es quien decide si muere
  zd(p, m, r) { const d = num(m.d, 0, 2500); if (d > 0 && Number.isInteger(m.id) && budget(p, d)) toSim(r, { t: 'zd', id: m.id, d, s: m.s ? 1 : 0, from: p.id }); },
  // cosas que solo puede llevarse uno
  ask(p, m, r) {
    const w = r.world, id = String(m.id || '').slice(0, 48), no = msg => send(p, { t: 'askr', n: m.n, ok: 0, msg }), yes = () => send(p, { t: 'askr', n: m.n, ok: 1 }), all = o => { o = { t: 'x', from: 'srv', ...o }; cast(r, o, p); toSim(r, o); };
    if (m.k === 'ws') { if (w.wrecks.includes(id) || w.wrecks.length >= 200) return no('Otro jugador ya lo desguazó'); w.wrecks.push(id); saveSoon(r); all({ k: 'ws', id }); return yes(); }
    if (m.k === 'cl') { if (w.camp && w.camp[1]) return no('Otro jugador ya abrió el alijo'); w.camp = [w.camp ? w.camp[0] : -99, 1]; saveSoon(r); all({ k: 'cl' }); return yes(); }
    if (m.k === 'vp') { // subir de copiloto: auto reparado, con conductor, puesto libre y cerca
      const v = w.veh[id], d = r.drv.get(id), o = r.pas.get(id); if (!v || !v[1] || !d || d === p.id || id.startsWith('bici')) return no('Ese auto no lleva conductor');
      if (o && o !== p.id) return no('El otro puesto ya está ocupado'); if (!p.s || (p.s[8] & 33) || Math.hypot(p.s[0] - v[2], p.s[2] - v[3]) > 14 || [...r.drv.values()].includes(p.id)) return no('Acércate más al auto');
      for (const [k, q] of r.pas) if (q === p.id && k !== id) seatFree(r, k); r.pas.set(id, p.id); all({ k: 'vp', id, by: p.id }); return yes(); }
    if (m.k === 'mu') { // revisar un mueble: se lo lleva uno solo y se vuelve a llenar a las 3 noches
      if (!/^m\d{1,3}-\d{1,3}$/.test(id) || !p.s || (p.s[8] & 33)) return no('Ahora no puedes'); const d = w.tm && Number.isFinite(w.tm.n) ? w.tm.n | 0 : 0, e = w.mu[id];
      if (e !== undefined ? d - e < 3 : Object.keys(w.mu).length > 2500) return no('Otro jugador ya lo revisó'); w.mu[id] = d; saveSoon(r); all({ k: 'mu', id, d }); return yes(); }
    if (m.k === 'ni') { // «Novio Inservible»: solo se contrata una vez por partida
      if (w.ni && w.ni.s) return no('Ya lo contrataron. No lo despiertes'); w.ni = { s: 1, d: 0, o: p.id, n: 0 }; saveSoon(r); all({ k: 'ni', ...w.ni }); return yes(); }
    if (m.k === 'hc') { const o = r.hum.get(id); if (o && o !== p.id) return no('Ya se fue con otro jugador'); r.hum.set(id, p.id); return yes(); }
  },
  // Helicóptero: una sola entidad por sala; el servidor decide asientos y quién puede pilotar
  hl(p, m, r) {
    if (m.op === 'sync') return send(p, { t: 'hl', h: r.hl });
    const res = hlRules(r.hl, p.id, m, { char: p.char, pos: p.s, now: Date.now() });
    if (res.err) return send(p, { t: 'hlerr', msg: res.err });
    r.hl = res.h;
    if (res.moved) { r.hlT = Date.now(); const hp = { t: 'hp', x: r.hl.x, y: r.hl.y, z: r.hl.z, a: r.hl.a, v: r.hl.v, g: r.hl.g }; cast(r, hp, p); toSim(r, hp); }
    else if (res.changed || m.op === 'call') { r.hlT = Date.now(); pushHeli(r); }
  },
  // Mundo compartido. Cada cosa tiene un solo dueño: lo que un jugador no puede tocar, no pasa de aquí
  x(p, m, r) {
    const w = r.world, fin = (...v) => v.every(Number.isFinite), id = typeof m.id === 'string' ? m.id.slice(0, 48) : null; m.from = p.id;
    if (m.to !== undefined) { // dirigido: daño a un animal, saqueador o compañero; o pedir el estado
      if (m.k === 'wi' || m.k === 'wr') {
        const q = r.players.get(m.to), n = Date.now(); if (!q || q === p || !q.s || !p.s || typeof m.a !== 'string' || m.a.length > 6 || Math.hypot(q.s[0] - p.s[0], q.s[2] - p.s[2]) > 9) return;
        if (m.k === 'wi') { if (p.char !== 2 || n - (p.wiT || 0) < 300) return; p.wiT = n; p.wiQ = q.id; return send(q, { t: 'x', k: 'wi', w: m.w | 0, a: m.a, from: p.id }); }
        if (q.wiQ !== p.id) return; q.wiQ = null; return send(q, { t: 'x', k: 'wr', o: m.o ? 1 : 0, a: m.a, from: p.id });
      }
      if (m.k !== 'ah' && m.k !== 'hd') return; if (!budget(p, m.d = num(m.d, 0, 2500))) return;
      const to = m.to; delete m.to; return to === 'srv' ? toSim(r, m) : m.k === 'hd' ? send(r.players.get(to), m) : undefined;
    }
    let echo = false;
    switch (m.k) {
      case 'la': { // objeto soltado: identificador propio y nuevo, para que no se pueda duplicar
        const i = m.i; if (!id || !id.startsWith(p.id + '-') || w.taken[id] || w.loot[id] || !fin(m.x, m.z) || !i || typeof i !== 'object' || typeof i.k !== 'string' || JSON.stringify(i).length > 400 || (i.n !== undefined && !(i.n >= 0 && i.n <= 999))) return;
        storeLoot(r, id, m.x, +m.y || 0, m.z, i); saveSoon(r); break; }
      // puertas y ascensores: se devuelven también a quien los usó para que todos acaben igual
      case 'dr': { const i = m.i | 0; if (i < 0 || i > 200) return; if (w.doors[i] === 2) return send(p, { t: 'x', k: 'db', i, from: 'srv' }); w.doors[i] = m.o ? 1 : 0; echo = true; saveSoon(r); break; }
      case 'el': if (!fin(m.v) || (m.i | 0) < 0 || (m.i | 0) > 200) return; w.elev[m.i | 0] = m.v = num(m.v, 0, 8); echo = true; break;
      case 'vh': { // vehículos: solo los mueve quien los conduce
        const v = m.v; if (!Array.isArray(v) || typeof v[0] !== 'string' || !fin(...v.slice(1, 7)) || (!w.veh[v[0]] && Object.keys(w.veh).length >= 60)) return;
        const d = r.drv.get(v[0]); if (d && d !== p.id) { if (v[7]) send(p, { t: 'x', k: 'vh', v: [...w.veh[v[0]].slice(0, 7), d, w.veh[v[0]][8] | 0], from: 'srv' }); return; }
        if (v[7]) { r.drv.set(v[0], p.id); v[7] = p.id; } else { r.drv.delete(v[0]); v[7] = null; }
        { const o = w.veh[v[0]], a = p.char === 2 && Number.isInteger(v[8]) ? v[8] & 255 : o ? o[8] | 0 : 0; v[8] = a; v.length = 9; w.veh[v[0]] = [...v.slice(0, 7), null, a]; } saveSoon(r); if (!v[1]) seatFree(r, v[0]); break; }
      case 'vp': if (r.pas.get(id) === p.id) seatFree(r, id); return; // el copiloto se baja
      case 'hc': if (!id || (r.hum.get(id) !== p.id && (r.hum.has(id) || !id.startsWith(p.id + 'h')))) return; r.hum.set(id, p.id); break;
      case 'hm': if (!Array.isArray(m.l)) return; m.l = m.l.filter(e => Array.isArray(e) && r.hum.get(e[0]) === p.id).map(e => (e[1] = 'fol', e)).slice(0, 9); break;
      case 'hf': if (r.hum.get(id) !== p.id) return; r.hum.delete(id); break; // un ayudante vuelve al castillo
      case 'fs': { const t = Date.now(); if (m.o && t - (p.fsT || 0) < 2000) return; p.fsT = t; return toSim(r, { t: 'x', k: 'fs', o: m.o ? 1 : 0, from: p.id }); } // asedio del castillo
      case 'hk': if (r.hum.get(id) !== p.id) return; r.hum.delete(id); break;
      case 'pg': { // marca para los amigos: dónde estoy o dónde hay enemigos. En el todos contra todos no hay amigos
        const t = Date.now(); if (r.br === 1 || !p.s || !['y', 'e', 'c'].includes(m.o) || !fin(m.x, m.y, m.z) || t - (p.pgT || 0) < 700) return; const e = m.o !== 'y'; if (e && Math.hypot(m.x - p.s[0], m.z - p.s[2]) > 190) return; p.pgT = t;
        return cast(r, { t: 'x', k: 'pg', from: p.id, o: m.o, x: e ? +m.x : p.s[0], y: e ? num(m.y, -60, 260) : p.s[1], z: e ? +m.z : p.s[2], n: Math.trunc(num(m.n, 0, 99)), b: typeof m.b === 'string' ? m.b.slice(0, 18) : '', l: (Array.isArray(m.l) ? m.l : []).filter(i => Number.isInteger(i) || typeof i === 'string' && i.length < 49).slice(0, 6) }, p); }
      case 'td': if (!Array.isArray(m.v) || m.v[0] !== p.id) return; break;
      case 'fd': if (!Array.isArray(m.f) || m.f[0] !== p.id || !fin(...m.f.slice(1, 7))) return; p.fld = { x: m.f[1], y: m.f[2], z: m.f[3], r: num(m.f[4], 1, 14.5), t: Date.now() + num(m.f[5], 0, 60) * 1000 }; break;
      case 'ma': break;
      case 'bd': { const n = Date.now(); if (!r.br || n - (p.bdT || 0) < 1500) return; p.bdT = n; return toSim(r, { t: 'x', k: 'bd', by: String(m.by || '').slice(0, 24), w: typeof m.w === 'number' ? m.w | 0 : String(m.w || '').slice(0, 4), from: p.id }); } // cayó en Battle Royale
      case 'ni': { // quien lo contrató lo lleva a su casa; si se va, sigue quien esté cerca
        const q = w.ni; if (!q || !q.s || q.s > 1) return; const o = r.players.get(q.o); if (q.o !== p.id && o && o.ws) return; q.o = p.id; q.s = (m.s | 0) >= 2 ? 2 : 1; q.d = Math.max(q.d, num(m.d, 0, 200)); if (q.s > 1) saveSoon(r); m = { t: 'x', k: 'ni', ...q, from: p.id }; break; }
      case 'nw': { const q = w.ni, n = Date.now(); if (!q || q.s < 2 || n - (p.nwT || 0) < 900) return; p.nwT = n; q.n = Math.min(1e5, (q.n | 0) + 1); m = { t: 'x', k: 'nw', n: q.n, from: p.id }; break; }
      case 'ml': case 'mp': { // luces, tele, radio, chimenea y rocola quedan como las dejan; las melodías solo se oyen
        const n = Date.now(), o = m.o | 0; if (!id || !/^(m\d{1,3}-\d{1,3}|b\d{1,3})$/.test(id) || o < 0 || o > 9 || n - (p.mlT || 0) < 70) return; p.mlT = n; m = { t: 'x', k: m.k, id, o, from: p.id }; if (m.k === 'mp') { cast(r, m, p); return; }
        if (!o && id[0] !== 'b') delete w.ml[id]; else if (w.ml[id] !== undefined || Object.keys(w.ml).length < 600) w.ml[id] = o; saveSoon(r); break; }
      case 'gb': { const n = Date.now(); if (!Number.isInteger(m.i) || m.i < 0 || m.i > 20 || !p.s || n - (p.gbT || 0) < 60) return; p.gbT = n; m = { t: 'x', k: 'gb', i: m.i, from: p.id }; break; } // barril de gasolinera
      case 'bo': { const n = Date.now(); if (n - (p.boT || 0) < 300) return; p.boT = n; cast(r, { t: 'x', k: 'bo', from: p.id }, p); return; }
      case 'md': if (!fin(m.x, m.y, m.z)) return; break;
      case 'sn': if (!Array.isArray(m.l) || m.l.length > 80) return; break;
      case 'hs': case 'sw': break;
      case 'cn': { const n = Date.now(); if (p.char !== 6 || !Array.isArray(m.p) || m.p.length !== 3 || !fin(...m.p) || !p.s || Math.hypot(m.p[0] - p.s[0], m.p[2] - p.s[2]) > 90 || n - (p.cnT || 0) < 30 && m.s < 2) return; p.cnT = n;
        if (m.b) { if (n - (p.cbT || 0) < 500) delete m.b; else p.cbT = n; } m.s = num(m.s | 0, 0, 3); m.T = num(+m.T, 0, 24); m.n = num(m.n | 0, 0, 5); break; }
      case 'ch': m.s = String(m.s || '').slice(0, 120); break;
      case 'sy?': return toSim(r, m);
      case 'bt': return Number.isInteger(m.i) && (m.c === 1 || m.c === 2) ? toSim(r, { t: 'x', k: 'bt', i: m.i, c: m.c, from: p.id }) : undefined; // retar o sobornar al jefe de una horda
      default: return; // zombis, animales, saqueadores, campamento y efectos de jefes: solo el mundo
    }
    cast(r, m, echo ? null : p); toSim(r, m);
  }
};
/* ----- lo que dice el mundo de la sala: es la única fuente de zombis, hordas y daño de enemigos ----- */
const SIMOPS = new Set(['hit', 'dawn', 'bossdead', 'wake']), WORLD = { id: 'srv', name: 'mundo', s: null, ws: null };
function simMsg(r, s) {
  if (s.startsWith('{"t":"zs"')) return cast(r, s);
  const m = JSON.parse(s), w = r.world;
  switch (m.t) {
    case 'zk': return cast(r, s);
    case 'zh': return send(r.players.get(m.id), { t: 'zh', d: num(m.d, 0, 400), x: m.x, z: m.z, b: m.b ? 1 : undefined });
    case 'tm': w.tm = m; saveSoon(r); return cast(r, s);
    case 'ev': if (m.k === 'hend' && w.tm) { w.tm.hd = null; w.tm.q = []; } return cast(r, s);
    case 'ck': return ckStart(r, m);
    case 'fb': return SIMOPS.has(m.op) ? G.fb(WORLD, m, r) : undefined;
    case 'x': {
      m.from = 'srv';
      if (m.to) { const q = r.players.get(m.to); delete m.to; return send(q, m); }
      switch (m.k) {
        case 'la': storeLoot(r, m.id, m.x, m.y, m.z, m.i); saveSoon(r); break;
        case 'db': w.doors[m.i | 0] = 2; saveSoon(r); break;
        case 'cc': w.camp = [m.n, 0]; saveSoon(r); break;
        case 'hk': r.hum.delete(m.id); break;
        case 'lt': w.taken[m.id] = 'srv'; delete w.loot[m.id]; delete w.partial[m.id]; break; // lo recogió un rival
        case 'br': if (m.s === 3) r.brF = 1; break;
        case 'be': if (m.e === 'f') r.brF = 1; break;
      }
      return cast(r, m);
    }
  }
}

/* ===== AMIGOS =====
   Cada persona tiene un ID de nueve cifras: sale de su cuenta o, si no hay cuentas, de la clave de su aparato.
   Aquí solo están los que entraron desde que arrancó el servidor. La lista de cada quien la guarda su propio
   juego (y su cuenta, si la tiene), así que un reinicio no borra a los amigos. Dos personas son amigas cuando
   las dos se quieren: «w» es a quién quiere cada una y «x» a quién dijo que no, con la hora de cada decisión. */
const AM_MAX = 60, AM_DIR = 4000, AM_INV = 300000, AM_ASK = 120000, AM_GR = 12000;
const amg = new Map(), amgN = new Map(), amgP = new Map(), amgQ = new Map(), amgA = new Map(), amgS = new Set();
const AM_F = /^(d[0-9a-f]{15}|u[\w-]{1,128})$/, amSha = (s, n) => crypto.createHash('sha1').update(s).digest('hex').slice(0, n);
// la última cifra del ID comprueba las otras ocho: un número mal escrito se nota
const amCtl = s => { let t = 0; for (let i = 0; i < s.length; i++) { let d = +s[s.length - 1 - i]; if (i % 2 === 0 && (d *= 2) > 9) d -= 9; t += d; } return (10 - t % 10) % 10; };
const amNum = f => { const s = String(10000000 + parseInt(amSha('id|' + f, 12), 16) % 90000000); return +(s + amCtl(s)); };
const amNumOk = n => Number.isInteger(n) && n > 99999999 && n < 1e9 && amCtl(String(n).slice(0, 8)) === n % 10;
const amDev = key => 'd' + amSha('amigo|' + key, 15);
// para buscar: sin mayúsculas, tildes ni adornos
const amB = s => { const q = String(s || '').toLowerCase().trim(), b = q.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim(); return b || q; };
const amTell = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'am', ...o })); };
const amAll = (a, o) => { for (const ws of a.ws) amTell(ws, o); };
const amAv = (a, m, g) => amAll(a, { k: 'av', m, g: g ? 1 : 0 });
const amPut = (M, k, v) => { let s = M.get(k); if (!s) M.set(k, s = new Set()); s.add(v); }, amCut = (M, k, v) => { const s = M.get(k); if (s && s.delete(v) && !s.size) M.delete(k); };
function amRec(f) {
  let a = amg.get(f); if (a) return a; if (amg.size >= AM_DIR) amSweep();
  a = { f, i: amNum(f), n: 'Jugador', b: 'jugador', c: 0, l: 1, v: [0, 0, 0], t: 0, ok: false, ws: new Set(), w: new Map(), x: new Map(), rj: new Map(), fr: new Set(), iv: new Map(), ak: new Map(), m: 0, pid: '', uid: '', tk: null, tkE: 0, sent: '', bT: 0, bQ: null, aL: [] };
  amg.set(f, a); amPut(amgN, a.i, f); return a;
}
// demasiada gente apuntada: se olvidan los que hace más tiempo que no entran
function amSweep() {
  for (const a of [...amg.values()].filter(q => !q.ws.size).sort((p, q) => p.t - q.t).slice(0, AM_DIR >> 3)) {
    amg.delete(a.f); amCut(amgN, a.i, a.f); if (amgP.get(a.pid) === a.f) amgP.delete(a.pid); for (const k of a.w.keys()) amCut(amgQ, k, a.f);
  }
}
function amWant(a, k, t) { a.w.set(k, t); a.x.delete(k); amPut(amgQ, k, a.f); }
function amDrop(a, k, t) { if (a.w.delete(k)) amCut(amgQ, k, a.f); a.fr.delete(k); if (t) { a.x.delete(k); a.x.set(k, t); if (a.x.size > 80) a.x.delete(a.x.keys().next().value); } }
const amPar = (a, b) => !!a && !!b && a.w.has(b.f) && b.w.has(a.f);
// b le mandó una solicitud a «a» y todavía no la contesta
const amPide = (a, b) => b.w.has(a.f) && !a.w.has(b.f) && !(a.x.get(b.f) >= b.w.get(a.f));
/* ----- dónde está cada quien ----- */
// (al empezar la partida cada página se recarga: esos segundos siguen contando como dentro de la sala)
const amWhere = () => { const M = new Map(), n = Date.now(); for (const r of rooms.values()) for (const p of r.players.values()) if (p.ws || n - p.gone < AM_GR && !M.has(p.id)) M.set(p.id, r); return M; };
const amOn = (a, M) => a.ws.size > 0 || M.has(a.pid) || a.ok && Date.now() - a.t < AM_GR; // al recargar la página se cae un momento: no parpadea
// 0 desconectado · 1 en el menú · 2 Historia · 3 Battle Royale solo · 4 en un lobby · 5 en partida · 6 Battle Royale en línea
function amSt(a, M) {
  const r = M.get(a.pid), p = r && r.players.get(a.pid); if (p) return { s: r.started && p.play ? r.br ? 6 : 5 : 4, r: [r.players.size, MAX, r.br, r.started ? 1 : 0] };
  return amOn(a, M) ? { s: 1 + a.m } : { s: 0, t: a.t };
}
const amCard = a => ({ f: a.f, i: a.i, n: a.n, c: a.c, l: a.l, v: a.v });
/* ----- lo que ve cada persona en su lista ----- */
function amView(a, M) {
  const F = [], R = [], E = [], V = [], P = [], my = M.get(a.pid), n = Date.now(), pi = b => my && M.get(b.pid) === my ? { p: b.pid } : {};
  for (const [k, t] of [...a.w]) {
    const b = k[0] === '#' ? null : amg.get(k);
    if (!b) { (a.fr.has(k) ? F : E).push(k[0] === '#' ? { i: +k.slice(1) } : { f: k, i: amNum(k) }); continue; } // aún no ha entrado desde que arrancó el servidor
    if (b.x.get(a.f) >= t) { amDrop(a, k); continue; } // dijo que no, o me quitó de su lista
    if (b.w.has(a.f)) { a.fr.add(k); F.push({ ...amCard(b), ...amSt(b, M), ...pi(b), ...(my && b.iv.get(a.f) && b.iv.get(a.f).sid === my.sid ? { o: 1 } : {}) }); }
    else if (b.ok || !a.fr.has(k)) { a.fr.delete(k); E.push({ ...amCard(b), ...pi(b) }); }
    else F.push({ ...amCard(b), s: 0, t: b.t });
  }
  for (const f of amgQ.get(a.f) || []) { const b = amg.get(f); if (b && amPide(a, b) && R.length < 40) R.push({ ...amCard(b), ...pi(b), t: b.w.get(a.f) }); }
  for (const [f, e] of [...a.iv]) {
    const b = amg.get(f), r = rooms.get(e.code); if (!b || !r || r.sid !== e.sid || n - e.t > AM_INV || r === my || !r.players.has(b.pid)) { a.iv.delete(f); continue; }
    V.push({ ...amCard(b), id: e.id, au: e.au, q: r.players.size, x: MAX, br: r.br, st: r.started ? 1 : 0 });
  }
  for (const [f, e] of [...a.ak]) { const b = amg.get(f); if (!b || !my || n - e.t > AM_ASK || M.get(b.pid) === my || !amOn(b, M)) { a.ak.delete(f); continue; } P.push({ ...amCard(b), id: e.id }); }
  return { F, R, E, V, P, W: [...a.w].map(([k, t]) => [k, t, a.fr.has(k) ? 1 : 0]), X: [...a.x] };
}
let amT = null; const amSoon = () => { if (!amT) amT = setTimeout(amFlush, 180); };
function amFlush() {
  amT = null; if (!amgS.size) return; const M = amWhere();
  for (const a of amgS) { let s; try { s = JSON.stringify(amView(a, M)); } catch (e) { console.error('amigos', e); continue; } if (s === a.sent) continue; a.sent = s; const o = '{"t":"am","k":"ls","T":' + Date.now() + ',' + s.slice(1); for (const ws of a.ws) if (ws.readyState === 1) ws.send(o); }
}
setInterval(amSoon, 5000);
/* ----- entrar y salir ----- */
const amInt = (v, a, b) => Math.trunc(num(Number(v) || 0, a, b));
function amMe(a, m) {
  if (m.n !== undefined) { a.n = cleanName(a.uid && CTA.nombre && CTA.nombre(a.uid) || m.n); a.b = amB(a.n); } if (m.c !== undefined) a.c = charOf(m.c); if (m.l !== undefined) a.l = amInt(m.l, 1, 10); if (m.m !== undefined) a.m = amInt(m.m, 0, 2);
  if (Array.isArray(m.v)) a.v = [0, 1, 2].map(i => amInt(m.v[i], 0, 99999));
}
const amKey = k => { k = String(k); return k[0] === '#' ? amNumOk(+k.slice(1)) ? k : '' : AM_F.test(k) ? amgA.get(k) || k : ''; };
// se junta lo que recuerda el aparato con lo que ya sabía el servidor: en cada nombre vale la decisión más nueva
function amMerge(a, m) {
  const T = Date.now(), L = v => (Array.isArray(v) ? v : []).filter(Array.isArray).slice(0, 160);
  for (const e of L(m.W)) { const k = amKey(e[0]), t = num(Math.trunc(Number(e[1])) || 1, 1, T); if (!k || k === a.f || a.x.get(k) >= t || !a.w.has(k) && a.w.size >= AM_MAX) continue; if (!(a.w.get(k) >= t)) amWant(a, k, t); if (e[2]) a.fr.add(k); }
  for (const e of L(m.X)) { const k = amKey(e[0]), t = num(Math.trunc(Number(e[1])) || 1, 1, T); if (!k || a.w.get(k) > t || a.x.get(k) >= t) continue; amDrop(a, k, t); }
}
// quien fue agregado por su número, o cuando jugaba sin cuenta, pasa a su ficha de verdad
function amSolve(b) {
  const fix = k => { for (const f of [...amgQ.get(k) || []]) { const a = amg.get(f); if (!a) continue; const t = a.w.get(k), fr = a.fr.has(k); amDrop(a, k); if (a === b || a.w.has(b.f) || a.x.get(b.f) >= t) continue; amWant(a, b.f, t); if (fr) a.fr.add(b.f); } };
  fix('#' + b.i); for (const [o, f] of amgA) if (f === b.f) fix(o);
}
function amEnter(ws, a, m, pid) {
  if (ws.f && ws.f !== a) amExit(ws); ws.f = a; a.ws.add(ws); amgS.add(a); a.ok = true; a.pid = pid; amgP.set(pid, a.f); a.t = Date.now(); a.sent = '';
  amMe(a, m); amMerge(a, m); amSolve(a); amTell(ws, { k: 'yo', f: a.f, i: a.i, ...(a.uid && CTA.falta && CTA.falta(a.uid) ? { nd: 1 } : {}) }); amFlush(); amKeep();
}
function amExit(ws) { const a = ws.f; ws.f = null; if (!a || !a.ws.delete(ws) || a.ws.size) return; amgS.delete(a); a.t = Date.now(); amSoon(); setTimeout(amSoon, AM_GR + 300); amKeep(); }
function amIn(ws, m) {
  const n = Date.now(); if (n - (ws.amT || 0) < 400) return; ws.amT = n;
  if (!BUILD || m.b !== BUILD) return amTell(ws, { k: 'ver' });
  if (!CTA.on) { if (typeof m.key === 'string' && m.key.length >= 16 && m.key.length <= 64) amEnter(ws, amRec(amDev(m.key)), m, pidOf(m.key)); return; }
  if (!m.tk) return amTell(ws, { k: 'cta' });
  CTA.verificar(m.tk).then(u => {
    if (ws.readyState !== 1) return; const a = amRec('u' + u.uid); a.uid = u.uid; a.tk = m.tk; a.tkE = u.exp;
    // jugó antes sin cuenta en ese aparato: sus amigos de entonces lo siguen encontrando
    if (typeof m.old === 'string' && m.old.length >= 16 && m.old.length <= 64) { const o = amDev(m.old); if (!amgA.has(o) && amgA.size < AM_DIR) amgA.set(o, a.f); }
    amEnter(ws, a, m, pidOf('u:' + u.uid)); amCloud(a);
  }, () => amTell(ws, { k: 'cta' }));
}
/* ----- lo que puede hacer ----- */
const amGone = (a, f, t) => { amAv(a, t || 'Esa invitación ya no vale'); a.iv.delete(f); amSoon(); };
const AMH = {
  me(a, m) { amMe(a, m); amSoon(); amSave(a); amKeep(); },
  // buscar por nombre o por ID
  bus(a, m, ws) {
    const n = Date.now(); clearTimeout(a.bQ); if (n - a.bT < 250) { a.bQ = setTimeout(() => AMH.bus(a, m, ws), 260); return; } a.bT = n; const q = String(m.q || '').trim().slice(0, 24), d = q.replace(/[\s.#-]/g, ''), b = amB(q), H = new Map(), M = amWhere();
    const add = (e, r) => { if (e && e.n && (e.ok || e.w.size || e.db)) { const o = H.get(e.f); if (!o || r < o[0]) H.set(e.f, [r, e]); } }, num9 = /^\d{9}$/.test(d);
    const done = () => { const L = [...H.values()].sort((x, y) => x[0] - y[0] || (amOn(y[1], M) ? 1 : 0) - (amOn(x[1], M) ? 1 : 0) || y[1].t - x[1].t).slice(0, 15).map(([, e]) => ({ ...amCard(e), on: amOn(e, M) ? 1 : 0 })); amTell(ws, { k: 'rs', q, L, ...(num9 && !L.length ? amNumOk(+d) ? { i: +d } : { bad: 1 } : {}) }); };
    if (num9) for (const f of amgN.get(+d) || []) add(amg.get(f), 0);
    if (b.length < 2 && !num9) return amTell(ws, { k: 'rs', q, L: [], co: 1 });
    for (const e of amg.values()) if (e.ok || e.db) { const i = e.b.indexOf(b); if (i >= 0) add(e, e.b === b ? 1 : i === 0 ? 2 : 3); }
    // con cuentas también aparecen los que no han entrado hoy
    if (!CTA.on || !CTA.fichas || !a.tk || a.tkE < n || num9 && H.size) return done();
    CTA.fichas(num9 ? { i: +d } : { b }, a.tk).then(L => { for (const o of L) add(amDb(o), num9 ? 0 : amB(o.n) === b ? 1 : 2); }, amNo).then(done);
  },
  // agregar: por ficha, por ID o a alguien de mi lobby. Si la otra persona ya me lo había pedido, quedamos de amigos
  add(a, m) {
    const n = Date.now(); a.aL = a.aL.filter(t => n - t < 60000); if (a.aL.length >= 20) return amAv(a, 'Vas muy rápido: espera un momento'); a.aL.push(n);
    let k = ''; if (m.p) { const r = amWhere().get(a.pid), q = r && r.players.get(String(m.p)); k = q && amgP.get(q.id) || ''; if (!k) return amAv(a, 'No se pudo agregar. Pídele su ID y búscalo'); }
    else if (m.f) k = amKey(m.f); else if (amNumOk(+m.i)) { const s = [...amgN.get(+m.i) || []]; k = s.length ? s[0] : '#' + +m.i; }
    if (!k) return amAv(a, 'Ese ID no es correcto: revisa los números'); if (k === a.f || k === '#' + a.i) return amAv(a, 'Ese eres tú 😄');
    const b = k[0] === '#' ? null : amg.get(k); if (a.w.has(k)) return amAv(a, b && amPar(a, b) ? 'Ya son amigos' : 'Ya le mandaste la solicitud');
    if (a.w.size >= AM_MAX) return amAv(a, 'Tu lista está llena: caben ' + AM_MAX + ' amigos'); // tras un «no» hay que esperar un minuto; si insiste, cada vez más (5, 25, 125…)
    const z = b && !b.w.has(a.f) ? 60000 * 5 ** Math.min(4, (b.rj.get(a.f) || 1) - 1) - (n - (b.x.get(a.f) || 0)) : 0; if (z > 0) return amAv(a, b.n + ' no aceptó tu solicitud. Prueba en ' + (z > 60000 ? Math.ceil(z / 60000) + ' minutos' : 'un minuto'));
    amWant(a, k, n); if (b && amPar(a, b)) { a.fr.add(b.f); b.fr.add(a.f); amAv(a, '🤝 ' + b.n + ' y tú ya son amigos', 1); amAv(b, '🤝 ' + a.n + ' aceptó tu solicitud: ya son amigos', 1); } else amAv(a, b ? '📨 Solicitud enviada a ' + b.n : '📨 Le llegará cuando entre al juego', 1);
    amSoon(); amSave(a); amKeep();
  },
  // quitar a un amigo, rechazar una solicitud o cancelar la que mandé
  del(a, m) { const k = m.i ? '#' + +m.i : amKey(m.f); if (!k) return; const b = amg.get(k); if (b && amPide(a, b)) a.rj.set(k, (a.rj.get(k) || 0) + 1); amDrop(a, k, Date.now()); a.iv.delete(k); a.ak.delete(k); if (b) { b.iv.delete(a.f); b.ak.delete(a.f); } amSoon(); amSave(a); amKeep(); },
  // invitar a mi lobby
  inv(a, m) {
    const b = amg.get(amKey(m.f)), M = amWhere(), r = M.get(a.pid), n = Date.now(); if (!amPar(a, b)) return amAv(a, 'Primero tienen que ser amigos'); if (!r) return amAv(a, 'Abre tu lobby para invitar'); if (r === M.get(b.pid)) return amAv(a, b.n + ' ya está contigo');
    if (r.players.size >= MAX) return amAv(a, 'Tu lobby está lleno'); if (!b.ws.size) return amAv(a, b.n + ' no está en línea'); const e = b.iv.get(a.f); if (e && e.sid === r.sid && n - e.t < 4000) return;
    b.iv.set(a.f, { code: r.code, sid: r.sid, t: n, id: amSha(a.f + n, 8) }); amAv(a, '📨 Invitación enviada a ' + b.n, 1); amSoon();
  },
  // acepto su invitación
  si(a, m, ws) {
    const f = amKey(m.f), e = a.iv.get(f), b = amg.get(f), r = e && rooms.get(e.code); if (!e || !b || !r || r.sid !== e.sid || !r.players.has(b.pid)) return amGone(a, f); if (r.players.size >= MAX && !r.players.has(a.pid)) return amGone(a, f, 'El lobby de ' + b.n + ' se llenó');
    a.iv.delete(f); for (const w of a.ws) if (w !== ws) amTell(w, { k: 'ya', id: e.id }); amTell(ws, { k: 'go', code: r.code, n: b.n }); if (!e.au) amAv(b, '✔ ' + a.n + ' aceptó tu invitación', 1); amSoon();
  },
  no(a, m) { const f = amKey(m.f), e = a.iv.get(f), b = amg.get(f); if (!e) return; a.iv.delete(f); if (b && !m.z) amAv(b, '✖ ' + a.n + ' no puede ahora'); amSoon(); },
  // pedir entrar al lobby de un amigo
  ask(a, m) {
    const b = amg.get(amKey(m.f)), M = amWhere(), r = b && M.get(b.pid), n = Date.now(); if (!amPar(a, b)) return; if (!r) return amAv(a, b.n + ' ya no está en un lobby'); if (r === M.get(a.pid)) return; if (r.players.size >= MAX) return amAv(a, 'El lobby de ' + b.n + ' está lleno');
    const e = b.ak.get(a.f); if (e && n - e.t < 4000) return; b.ak.set(a.f, { t: n, id: amSha(a.f + n, 8) }); amAv(a, '🙋 Le avisamos a ' + b.n + '. Si acepta, entras automáticamente', 1); amSoon();
  },
  dsi(a, m) {
    const f = amKey(m.f), b = amg.get(f), r = amWhere().get(a.pid), n = Date.now(); if (!a.ak.delete(f) || !b || !r) return; if (r.players.size >= MAX) return amAv(a, 'Tu lobby está lleno'); if (!b.ws.size) return amAv(a, b.n + ' ya no está en línea');
    b.iv.set(a.f, { code: r.code, sid: r.sid, t: n, id: amSha(a.f + n, 8), au: 1 }); amSoon();
  },
  dno(a, m) { const f = amKey(m.f), b = amg.get(f); if (a.ak.delete(f) && b && !m.z) amAv(b, '✖ ' + a.n + ' no puede ahora'); amSoon(); },
  tk() {}
};
H.am = (ws, m) => {
  const k = String(m.k || ''); if (k === 'in') return amIn(ws, m); const a = ws.f, go = () => { if (ws.f === a && Object.hasOwn(AMH, k)) AMH[k](a, m, ws); }; if (!a) return;
  if (!CTA.on || !m.tk || m.tk === a.tk) return go(); // el pase de la cuenta dura una hora: llega uno nuevo de vez en cuando
  CTA.verificar(m.tk).then(u => { if (u.uid === a.uid) { a.tk = m.tk; a.tkE = u.exp; if (a.cl) amSave(a); else amCloud(a); } go(); }, go);
};
/* ----- con cuentas: ficha pública y lista en la base de datos, para encontrar también a quien no está ----- */
let amBad = 0; const amNo = e => { if (e && e.http === 403) { if (++amBad === 1) console.error('Amigos: faltan las reglas nuevas en Firebase (reglas-firebase.txt)'); } else if (e) console.error('amigos en la nube:', e.message); };
const amDb = o => { const b = amRec('u' + o.uid); if (!b.ok) { b.uid = o.uid; b.db = true; b.n = cleanName(o.n); b.b = amB(b.n); b.c = charOf(o.c); b.l = amInt(o.l, 1, 10); b.t = Math.max(b.t, +o.t || 0); } return b; };
async function amCloud(a) {
  if (!CTA.quienes) return; const tk = a.tk; try {
    // lo guardado en mi cuenta se junta con lo que traía este aparato. Hasta haberlo leído no se escribe nada encima
    const m = await CTA.miLista(a.uid, tk); if (m) amMerge(a, { W: m.q.map((u, i) => ['u' + u, m.h[i]]), X: m.x.map((u, i) => ['u' + u, m.y[i]]) }); a.cl = true;
    const L = await CTA.quienes(a.uid, tk), Q = new Set(L.map(o => 'u' + o.uid));
    for (const o of L) { const b = amDb(o); if (!b.ok) o.q.forEach((u, i) => { const k = 'u' + u, t = +o.h[i] || 1; if (AM_F.test(k) && !(b.w.get(k) >= t) && b.w.size < AM_MAX) amWant(b, k, t); }); }
    // éramos amigos y ya no estoy en su lista: me quitó mientras yo no estaba
    if (L.length < 200) for (const k of [...a.fr]) { const b = amg.get(k); if (k[0] === 'u' && !Q.has(k) && !(b && b.ok)) amDrop(a, k); } amBad = 0;
  } catch (e) { amNo(e); }
  amSoon(); amSave(a);
}
function amSave(a) {
  if (!CTA.on || !CTA.guardarAmigo || !a.cl || amBad > 3) return; clearTimeout(a.sv); a.sv = setTimeout(() => {
    if (!a.tk || a.tkE < Date.now()) return; const U = M => [...M].filter(([k]) => k[0] === 'u'), W = U(a.w), X = U(a.x).slice(-60), o = { n: a.n, b: a.b, i: a.i, c: a.c, l: a.l, q: W.map(([k]) => k.slice(1)), h: W.map(e => e[1]), x: X.map(([k]) => k.slice(1)), y: X.map(e => e[1]) }, s = JSON.stringify(o); if (s === a.sg) return;
    CTA.guardarAmigo(a.uid, { ...o, t: Date.now() }, a.tk).then(() => { a.sg = s; amBad = 0; }, amNo);
  }, 1500);
}
/* ----- copia en el disco, por si solo se reinicia el programa ----- */
let amK = null; const amFile = path.join(DATA_DIR, 'amigos.json');
const amDisk = () => { clearTimeout(amK); amK = null; try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(amFile + '.tmp', JSON.stringify([...amg.values()].filter(a => a.ok).map(a => [a.f, a.n, a.c, a.l, a.v, a.t, [...a.w].map(([k, t]) => [k, t, a.fr.has(k) ? 1 : 0]), [...a.x], a.pid]))); fs.renameSync(amFile + '.tmp', amFile); } catch (e) { console.error('amigos.json', e.message); } };
const amKeep = () => { if (!amK) amK = setTimeout(amDisk, 5000); };
try {
  for (const [f, n, c, l, v, t, w, x, pid] of JSON.parse(fs.readFileSync(amFile, 'utf8'))) { if (!AM_F.test(f) || (f[0] === 'u') !== CTA.on) continue; const a = amRec(f); amMe(a, { n, c, l, v }); a.t = +t || 0; a.pid = String(pid || ''); if (a.pid) amgP.set(a.pid, f); if (f[0] === 'u') a.uid = f.slice(1); a.ok = true; for (const [k, q, z] of w) if (amKey(k)) { amWant(a, k, +q || 1); if (z) a.fr.add(k); } a.x = new Map(x); }
} catch (e) { if (e.code !== 'ENOENT') console.error('amigos.json', e.message); }

/* ===== COMERCIO ENTRE AMIGOS =====
   El servidor hace de árbitro. Guarda lo que ofrece cada quien; si alguien cambia algo, los dos «acepto» se borran.
   Cuando los dos aceptan, pide a cada uno que aparte lo suyo (c → r) y solo entonces reparte (h). Si uno no puede,
   se anula (x) y cada quien recupera lo que apartó. El que se desconecte a la mitad pregunta después cómo terminó.
   Solo dinero (d): uno dice cuánto da y el otro lo acepta; se cierra con los mismos dos pasos. */
const TRA = new Map(), TR_MAX = 12, TR_SUP = new Set(['raw', 'cooked', 'dirty', 'clean', 'kit', 'med', 'anti']), TR_ACC = new Set(['scope', 'scope4', 'ext', 'grip', 'sil', 'bay', 'inc', 'tam', 'gat', 'tub', 'lin', 'pua', 'bat', 'cal']);
// solo pasan objetos que existen, con cantidades posibles
const traIt = it => {
  if (!it || typeof it !== 'object') return null;
  const n = Math.trunc(Number(it.n)), N = n > 0 && n <= 99999, w = it.w, i = (v, m) => Number.isInteger(v) && v >= 0 && v <= m, ac = o => { const q = {}; for (const a of TR_ACC) if (o && typeof o === 'object' && o[a] !== undefined) q[a] = o[a] ? 1 : 0; return q; };
  switch (it.k) {
    case 'gun': { if (!i(w, 14) || w === 7 || w === 8 || !i(it.rar, 4)) return null; const q = ac(it.acc), acc = {}; for (const a in q) if (q[a]) acc[a] = true; return { k: 'gun', w, rar: it.rar, acc, mag: Math.trunc(num(it.mag, 0, 400)), n: 0, dur: Number.isFinite(it.dur) ? Math.max(1, Math.min(99999, Math.trunc(it.dur))) : null }; }
    case 'arm': return i(w, 14) && w && w !== 7 && w !== 8 && i(it.q, 4) ? { k: 'arm', w, q: it.q, ac: ac(it.ac) } : null;
    case 'ammo': return i(w, 14) && N ? { k: 'ammo', w, n } : null;
    case 'sup': return TR_SUP.has(it.t) && N ? { k: 'sup', t: it.t, n } : null;
    case 'acc': return TR_ACC.has(it.t) && N ? { k: 'acc', t: it.t, n } : null;
    case 'part': case 'fuel': return N ? { k: it.k, n } : null;
    case 'rop': return i(it.s, 4) && i(it.i, 20) && it.i ? { k: 'rop', s: it.s, i: it.i } : null;
  }
  return null;
};
const traP = (T, i) => T.r && T.r.players.get(T.u[i]), traVivo = T => T.st === 'a' || T.st === 'c';
const traOf = p => { for (const T of TRA.values()) if (T.r === p.room && traVivo(T) && T.u.includes(p.id)) return T; return null; };
const traRes = (T, i) => ({ t: 'tr', id: T.id, m: T.m, ...(T.sd ? { sd: 1, n: T.n[1 - i] } : {}), ...(T.st === 'h' ? { k: 'h', got: T.o[1 - i] } : T.st === 'x' ? { k: 'x', why: T.why } : { k: 'w' }) });
const traSt = (T, solo) => { for (const i of [0, 1]) if (solo === undefined || solo === i) send(traP(T, i), { t: 'tr', k: 'st', id: T.id, rv: T.rv, q: T.q[i], me: T.o[i], he: T.o[1 - i], ok: [T.ok[i], T.ok[1 - i]], by: solo === undefined && T.by === 1 - i ? 1 : 0 }); };
const traFin = (T, st, why) => { if (!traVivo(T)) return; T.st = st; T.why = why || ''; T.t = Date.now(); for (const i of [0, 1]) send(traP(T, i), traRes(T, i)); T.r = null; };
// ¿por qué no pueden comerciar estos dos ahora?
function traNo(r, p, q) {
  if (r.br && r.started) return 'En Battle Royale no se comercia';
  if (!q || !q.ws || q === p) return 'Ya no está aquí';
  const a = !!(r.started && p.play), b = !!(r.started && q.play); if (a !== b) return q.name + (b ? ' ya está en la partida' : ' todavía está en el lobby');
  if (a) { if (!p.s || !q.s || (p.s[8] | q.s[8]) & 33) return 'Ahora no se puede: hay alguien caído'; if (Math.hypot(p.s[0] - q.s[0], p.s[2] - q.s[2]) > 14) return 'Acércate más a ' + q.name; }
  if (traOf(p)) return 'Ya estás comerciando'; if (traOf(q)) return q.name + ' está comerciando con otra persona';
  return '';
}
function traAbre(r, a, b, d) {
  a.trQ = b.trQ = null; const T = { id: 't' + Date.now().toString(36) + crypto.randomBytes(5).toString('hex'), r, m: r.started && a.play ? 'j' : 'l', u: [a.id, b.id], s: [crypto.randomBytes(9).toString('hex'), crypto.randomBytes(9).toString('hex')], o: [{ i: [], d: 0 }, { i: [], d: 0 }], ok: [0, 0], rd: [0, 0], q: [0, 0], rv: 0, by: -1, st: 'a', t: Date.now(), c: [0, 0], why: '', n: [a.name, b.name] };
  if (d) { T.sd = 1; T.o[0].d = d; T.ok = [1, 1]; T.rv = 1; T.st = 'c'; }
  if (TRA.size > 3000) for (const [k, v] of TRA) { if (!traVivo(v)) TRA.delete(k); if (TRA.size < 2500) break; }
  TRA.set(T.id, T); [a, b].forEach((p, i) => { const o = i ? a : b; send(p, { t: 'tr', k: 'o', id: T.id, s: T.s[i], m: T.m, w: o.id, n: o.name, c: o.col, ...(d ? { sd: d } : {}) }); }); if (d) traCierra(T); else traSt(T);
}
const traCierra = T => { for (const k of [0, 1]) send(traP(T, k), { t: 'tr', k: 'c', id: T.id, rv: T.rv, me: T.o[k], he: T.o[1 - k] }); };
G.tr = (p, m, r) => {
  const n = Date.now(), no = why => send(p, { t: 'tr', k: 'x', why });
  if (m.k === 'q' || m.k === 'd') { // pedir (q) u ofrecer solo dinero (d)
    const q = r.players.get(String(m.to)); const d = m.k === 'd' ? Math.trunc(num(Number(m.d), 0, 1e9)) : 0; if (n - (p.trT || 0) < 1200 || m.k === 'd' && d < 1) return; p.trT = n; const e = traNo(r, p, q); if (e) return no(e);
    if (!d && q.trQ && !q.trQ.d && q.trQ.to === p.id && n - q.trQ.t < 25000) return traAbre(r, q, p); p.trQ = { to: q.id, t: n, d }; send(q, { t: 'tr', k: 'q', id: p.id, n: p.name, ...(d ? { d } : {}) }); return send(p, { t: 'tr', k: 'e', n: q.name, ...(d ? { d } : {}) });
  }
  if (m.k === 'a') { // contestar
    const q = r.players.get(String(m.to)); if (!q || !q.trQ || q.trQ.to !== p.id || n - q.trQ.t > 25000) return m.v ? no('Esa invitación ya venció') : undefined; const d = q.trQ.d || 0;
    if (m.v && d !== Math.trunc(Number(m.d) || 0)) return send(p, { t: 'tr', k: 'q', id: q.id, n: q.name, ...(d ? { d } : {}) }); // cambió la cantidad: que la vea antes de aceptar
    if (!m.v) { q.trQ = null; return send(q, { t: 'tr', k: 'x', why: p.name + (d ? ' no aceptó el dinero' : ' no quiere comerciar ahora') }); }
    const e = traNo(r, p, q); if (e) { q.trQ = null; return no(e); } return traAbre(r, q, p, d);
  }
  const T = TRA.get(String(m.id)), i = T ? T.u.indexOf(p.id) : -1; if (i < 0) return m.id ? send(p, { t: 'tr', k: 'x', id: String(m.id).slice(0, 40), why: '' }) : undefined; if (!traVivo(T)) return send(p, traRes(T, i));
  switch (m.k) {
    case 's': return T.st === 'a' ? traSt(T, i) : undefined;
    case 'of': { if (T.st !== 'a') return; const L = (Array.isArray(m.i) ? m.i : []).slice(0, TR_MAX).map(traIt); if (L.some(x => !x)) return traSt(T); T.o[i] = { i: L, d: Math.trunc(num(Number(m.d), 0, 1e9)) }; T.q[i] = Math.trunc(num(Number(m.q), 0, 1e9)); T.rv++; T.ok = [0, 0]; T.c[i] = n; T.by = i; T.t = n; return traSt(T); }
    case 'ok': { if (T.st !== 'a') return; const v = m.v ? 1 : 0; if (v && (m.rv !== T.rv || n - T.c[1 - i] < 1500 || !T.o.some(o => o.i.length || o.d))) return traSt(T); T.ok[i] = v; T.by = -1; T.t = n; if (!T.ok[0] || !T.ok[1]) return traSt(T); T.st = 'c'; return traCierra(T); }
    case 'r': if (T.st !== 'c') return; T.rd[i] = 1; if (T.rd[0] && T.rd[1]) traFin(T, 'h'); return;
    case 'n': if (T.st !== 'c' || T.rd[i]) return; return traFin(T, 'x', p.name + ': ' + (cleanWhy(m.why) || 'no se pudo completar'));
    case 'z': if (T.st === 'a') traFin(T, 'x', p.name + ' canceló el intercambio'); return;
  }
};
const cleanWhy = s => String(s || '').replace(/[<>&"'`]/g, '').slice(0, 80);
setInterval(() => {
  const n = Date.now();
  for (const [k, T] of TRA) {
    if (T.st === 'c') { if (n - T.t > 9000) traFin(T, 'x', 'Se cortó la conexión: cada quien recupera lo suyo'); continue; }
    if (T.st !== 'a') { if (n - T.t > 6048e5) TRA.delete(k); continue; }
    const a = traP(T, 0), b = traP(T, 1), f = p => !p || !p.ws && n - p.gone > 6000; if (f(a) || f(b)) { traFin(T, 'x', 'La otra persona se desconectó'); continue; }
    if (T.m === 'l' ? a.play || b.play : !T.r.started) { traFin(T, 'x', T.m === 'l' ? 'La partida empezó: el intercambio se canceló' : 'La partida terminó'); continue; }
    if (T.m === 'j' && a.s && b.s && Math.hypot(a.s[0] - b.s[0], a.s[2] - b.s[2]) > 22) { traFin(T, 'x', 'Se alejaron demasiado'); continue; }
    if (n - T.t > 600000) traFin(T, 'x', 'Pasó mucho tiempo sin cambios');
  }
}, 1000);

// el administrador ve a cada quien y puede sacarlo de la partida
if (CTA.gancho) CTA.gancho({
  ver: uid => { const f = 'u' + uid, a = amg.get(f); return a ? { i: a.i, l: a.l, ...amSt(a, amWhere()) } : { i: amNum(f), s: 0 }; },
  estado: () => ({ v: BUILD, on: amgS.size, mem: Math.round(process.memoryUsage().rss / 1048576), salas: [...rooms.values()].filter(r => r.players.size).length }),
  sacar: uid => { const id = pidOf('u:' + uid); let n = 0; for (const r of [...rooms.values()]) { const p = r.players.get(id); if (!p) continue; n++; send(p, { t: 'closed', msg: 'El administrador te sacó de la partida' }); removePlayer(p); } return n; }
});
wss.on('connection', ws => {
  ws.alive = true; ws.n = 0; ws.on('pong', () => { ws.alive = true; }); ws.on('error', () => {});
  ws.send(JSON.stringify({ t: 'hello', v: 5, x: 1, hl: 1, fb: 1, w: 1, big: 1, sim: BUILD ? 1 : 0, build: BUILD }));
  ws.on('message', d => {
    if (++ws.n > 400) return; // límite por segundo
    let m; try { m = JSON.parse(d); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return; if (ws.p) ws.p.seenT = Date.now();
    try { if (Object.hasOwn(H, m.t)) H[m.t](ws, m); else if (ws.p && Object.hasOwn(G, m.t)) G[m.t](ws.p, m, ws.p.room); } catch (e) { console.error('mensaje', m.t, e); }
  });
  ws.on('close', () => { if (ws.f) amExit(ws); const p = ws.p; if (!p || p.ws !== ws) return; p.ws = null; p.play = false; p.gone = Date.now(); freeThings(p.room, p); pushRoom(p.room); });
});
setInterval(() => { for (const r of rooms.values()) if (r.dirty) { r.dirty = false; const m = { t: 'ps', p: [...r.players.values()].filter(p => p.s && p.ws).map(p => [p.id, ...p.s]) }; cast(r, m); toSim(r, m); } }, 80);
setInterval(() => {
  const n = Date.now(); for (const ws of wss.clients) ws.n = 0;
  for (const r of [...rooms.values()]) {
    // un móvil que se duerme deja de hablar sin despedirse: se corta para que no quede un cuerpo inmóvil; al despertar vuelve solo
    for (const p of [...r.players.values()]) { if (p.ws && p.play && n - p.seenT > QUIET) p.ws.terminate(); if (!p.ws && n - p.gone > GRACE) removePlayer(p); }
    if (!r.players.size) { if (n - r.emptyT > 600000) { if (r.saveT) save(r); simKill(r); rooms.delete(r.code); } continue; }
    if (!r.started) continue;
    if (n - r.preT > (CTA.own ? 60000 : 180000) && r.sim && r.sim.ready && r.snap) { if (r.preT) ckPre(r); else r.preT = n - 150000; }
    // si quien mueve un helicóptero en el aire deja de responder, lo aterriza otro jugador
    if (r.hl && !r.hl.g && n - r.hlT > 4000) { const ids = online(r); ids.delete(r.hl.sim); const q = hlNext(r.hl, ids) || ids.values().next().value; if (q) { const i = r.hl.seats.indexOf(r.hl.sim); if (i === 0) r.hl.seats[0] = null; r.hl.sim = q; r.hl.auto = 1; r.hlT = n; pushHeli(r); } }
    // anfitrión = quien puede empezar y cambiar el fuego amigo. El mundo no depende de él
    const h = r.players.get(r.host); if (!h || (!h.ws && n - h.gone > HOST_GONE)) { const q = pickHost(r, h); if (q) setHost(r, q); }
    // vigilancia del mundo: si se cae o se queda colgado, se levanta desde la última copia
    if (r.sim && n - r.sim.hb > (r.sim.ready ? 12000 : 120000)) { console.error('el mundo de la sala', r.code, 'no responde: se reinicia'); const S = r.sim; r.sim = null; r.simT = n; r.simN++; S.w.terminate(); }
    if (!r.sim && online(r).size && n - r.simT > Math.min(30000, 1000 * r.simN)) simStart(r);
  }
}, 1000);
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch (e) {} } }, 25000);
server.listen(PORT, () => console.log('Zombie Blocks en el puerto ' + PORT + (PAGE ? ' · ' + PAGE : ' · falta index.html')));
