'use strict';
/* Servidor de Zombie Blocks: entrega index.html, conecta a los jugadores y es la única autoridad.
   Cada sala tiene UN mundo (mundo.js, en su propio hilo) que crea y mueve zombis, jefes, hordas,
   animales, saqueadores y el reloj. Los navegadores solo piden acciones: aquí se comprueban, se
   aplican una sola vez y se reparten a todos. La partida se guarda en la carpeta «datos». */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws'), { Worker } = require('worker_threads');
const R = require('./reglas.js');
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

const SOUND = /^\/sonidos\/((?:(?:armas|zombis|autos|helicoptero)\/)?([a-z0-9-]{1,60}\.ogg|LICENCIAS\.txt))$/;
const oggs = d => { try { return fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? oggs(path.join(d, e.name)) : /\.ogg$/.test(e.name) ? 1 : 0), 0); } catch (e) { return 0; } }, SOUNDS = oggs(path.join(__dirname, 'sonidos')) || (fs.readdirSync(__dirname).filter(n => /\.ogg$/.test(n)).length);
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/health') { res.end('ok'); return; }
  if (u === '/estado') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ version: BUILD, sonidos: SOUNDS, memoria: Math.round(process.memoryUsage().rss / 1048576) + ' MB', salas: [...rooms.values()].map(r => ({ jugadores: online(r).size, empezada: r.started, mundo: r.sim ? r.sim.ready ? r.sim.stat : 'creándose' : 'parado' })) })); return; }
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
const charOf = c => num(Math.trunc(Number(c)), 0, 5);

/* ----- guardado en disco: una sala = un archivo ----- */
const file = code => path.join(DATA_DIR, code + '.json');
const newWorld = () => ({ taken: {}, loot: {}, partial: {}, doors: {}, wrecks: [], veh: {}, camp: null, elev: {}, tm: null });
function makeRoom(code, seed) { return { code, seed, started: false, ff: false, marks: [], mk: 0, players: new Map(), host: null, owner: null, hl: null, sim: null, snap: null, simN: 0, simT: 0, drv: new Map(), pas: new Map(), hum: new Map(), asks: new Map(), world: newWorld(), fb: R.fbNewWorld(), prog: {}, inbox: {}, seq: 0, claims: new Map(), rids: new Map(), saveT: null, emptyT: 0 }; }
function save(r) {
  clearTimeout(r.saveT); r.saveT = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const d = { v: 1, code: r.code, seed: r.seed, started: r.started, ff: r.ff, marks: r.marks, mk: r.mk, world: r.world, fb: r.fb, prog: r.prog, inbox: r.inbox, seq: r.seq, rids: [...r.rids], owner: r.owner, snap: r.snap };
    fs.writeFileSync(file(r.code) + '.tmp', JSON.stringify(d)); fs.renameSync(file(r.code) + '.tmp', file(r.code));
  } catch (e) { console.error('no se pudo guardar la sala', r.code, e.message); }
}
const saveSoon = r => { if (!r.saveT) r.saveT = setTimeout(() => save(r), 1500); };
function getRoom(c) {
  const code = String(c || '').toUpperCase(); if (rooms.has(code)) return rooms.get(code); if (!CODE.test(code)) return null;
  let d; try { d = JSON.parse(fs.readFileSync(file(code), 'utf8')); } catch (e) { return null; }
  const r = makeRoom(code, d.seed); r.started = !!d.started; r.ff = !!d.ff; r.marks = Array.isArray(d.marks) ? d.marks : []; r.mk = d.mk | 0; r.seq = d.seq | 0;
  Object.assign(r.world, d.world); r.fb = R.fbLoad(d.fb); r.prog = d.prog || {}; r.inbox = d.inbox || {}; r.rids = new Map(Array.isArray(d.rids) ? d.rids : []); r.owner = d.owner || null; r.snap = d.snap || null; r.emptyT = Date.now(); rooms.set(code, r); return r;
}
try { for (const f of fs.readdirSync(DATA_DIR)) { const p = path.join(DATA_DIR, f); if (/\.json(\.tmp)?$/.test(f) && Date.now() - fs.statSync(p).mtimeMs > KEEP) fs.unlinkSync(p); } } catch (e) {}
function flush() { for (const r of rooms.values()) if (r.saveT || r.sim) save(r); }
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { flush(); process.exit(0); });

function newCode() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let c; do { c = Array.from({ length: 5 }, () => A[crypto.randomInt(A.length)]).join(''); } while (rooms.has(c) || fs.existsSync(file(c))); return c; }
function roomMsg(r) {
  return { t: 'room', code: r.code, seed: r.seed, started: r.started, ff: r.ff, max: MAX, host: r.host, marks: r.marks,
    players: [...r.players.values()].map(p => ({ id: p.id, name: p.name, char: p.char, col: p.col, connected: !!p.ws, host: p.id === r.host })) };
}
const pushRoom = r => { const m = roomMsg(r); cast(r, m); toSim(r, m); };

/* ----- el mundo de la sala: uno y solo uno, en un hilo aparte ----- */
const toSim = (r, m) => { if (r.sim && r.sim.ready) r.sim.w.postMessage(m); };
const worldMsg = r => { const w = r.world; return { t: 'wsync', taken: Object.keys(w.taken), partial: w.partial, loot: Object.entries(w.loot).map(([id, v]) => [id, ...v]), doors: w.doors, wrecks: w.wrecks, veh: Object.values(w.veh), pas: [...r.pas], camp: w.camp, elev: w.elev, tm: w.tm, marks: r.marks, fb: r.fb }; };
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
  if (m.c === 'ready') { S.sig = m.sig; S.ready = true; S.w.postMessage({ c: 'init', room: roomMsg(r), w: worldMsg(r), snap: r.snap, hl: r.hl }); r.dirty = true; console.log('sala', r.code, '· mundo listo en', m.ms, 'ms'); }
  else if (m.c === 'hb') { S.stat = { ms: m.ms, pausa: m.stop, ...m.i }; if (!m.stop) r.simN = 0; }
  else if (m.c === 'snap') { if (m.snap) { r.snap = m.snap; saveSoon(r); } if (m.end) simKill(r); }
}
function simKill(r) { const S = r.sim; if (!S) return; r.sim = null; r.simT = 0; S.w.terminate(); if (rooms.has(r.code)) save(r); }
// sala vacía: se pide la última copia y se libera la memoria
function simStop(r) { const S = r.sim; if (!S || S.ending) return; S.ending = true; if (!S.ready) return simKill(r); S.w.postMessage({ c: 'snap', end: 1 }); setTimeout(() => { if (r.sim === S) simKill(r); }, 3000); }
// la identidad de cada jugador sale de una clave que guarda su navegador: así conserva su progreso y sus cofres
const pidOf = key => typeof key === 'string' && key.length >= 16 ? crypto.createHash('sha1').update(key).digest('hex').slice(0, 8) : crypto.randomBytes(4).toString('hex');
function addPlayer(r, ws, m) {
  let id = pidOf(m.key), old = r.players.get(id);
  if (old && old.ws) { let n = 2; while (r.players.has(id + '-' + n) && r.players.get(id + '-' + n).ws) n++; id = id + '-' + n; old = r.players.get(id); }
  if (old) sessions.delete(old.token);
  const used = new Set([...r.players.values()].filter(p => p !== old).map(p => p.col)); let col = old ? old.col : 0; while (used.has(col)) col++;
  const p = { id, token: crypto.randomBytes(18).toString('hex'), name: cleanName(m.name), char: charOf(m.char), col, ws, room: r, s: old ? old.s : null, gone: 0, shT: 0, seenT: Date.now(), dmg: 0, dmgT: 0 };
  r.players.set(p.id, p); sessions.set(p.token, p); ws.p = p; r.emptyT = 0;
  // el creador es siempre el anfitrión; si no está, lo sustituye alguien mientras vuelve
  if (!r.owner) r.owner = p.id; const h = r.players.get(r.host); if (p.id === r.owner || !h || !h.ws) r.host = p.id;
  return p;
}
const roomFull = (r, m) => { const q = r.players.get(pidOf(m.key)); return !(q && !q.ws) && r.players.size >= MAX; };
// todo lo que un jugador necesita para ponerse al día: el mundo, las bases, su progreso y lo que tenía pendiente de recibir
function sync(p, fresh) {
  const r = p.room; simStart(r);
  send(p, { ...worldMsg(r), fresh, prog: r.prog[p.id] || null, inbox: r.inbox[p.id] || [] });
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
  const r = p.room; freeThings(r, p); r.players.delete(p.id); for (const [id, o] of r.hum) if (o === p.id) r.hum.delete(id); sessions.delete(p.token); if (p.ws) p.ws.p = null;
  if (!r.players.size) { r.emptyT = Date.now(); r.hl = null; save(r); simStop(r); return; }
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
    rooms.set(r.code, r); const p = addPlayer(r, ws, m); r.host = r.owner = p.id; send(p, { t: 'joined', id: p.id, token: p.token }); pushRoom(r); save(r);
  },
  info(ws, m) {
    const r = getRoom(m.code);
    if (!r) return ws.send(JSON.stringify({ t: 'error', code: 'no_room', msg: 'No existe ninguna sala con ese código' }));
    const h = r.players.get(r.host);
    ws.send(JSON.stringify({ t: 'info', code: r.code, host: h ? h.name : '—', count: r.players.size, max: MAX, full: roomFull(r, m), started: r.started }));
  },
  join(ws, m) {
    if (badVer(ws, m)) return; const r = getRoom(m.code), err = msg => ws.send(JSON.stringify({ t: 'error', code: 'join', msg }));
    if (!r) return err('No existe ninguna sala con ese código');
    if (roomFull(r, m)) return err('La sala está llena');
    if (ws.p) removePlayer(ws.p);
    const p = addPlayer(r, ws, m); send(p, { t: 'joined', id: p.id, token: p.token, rejoin: !!m.rejoin }); pushRoom(r); send(p, { t: 'hl', h: r.hl }); sync(p, !m.rejoin); joinBases(p);
  },
  resume(ws, m) {
    if (badVer(ws, m)) return; const p = sessions.get(String(m.token || ''));
    if (!p) return ws.send(JSON.stringify({ t: 'error', code: 'no_session', msg: 'La sala ya no existe' }));
    if (p.ws && p.ws !== ws) { p.ws.p = null; try { p.ws.close(); } catch (e) {} }
    p.ws = ws; ws.p = p; p.gone = 0; p.seenT = Date.now(); if (p.id === p.room.owner) p.room.host = p.id; send(p, { t: 'joined', id: p.id, token: p.token, resumed: true }); pushRoom(p.room); send(p, { t: 'hl', h: p.room.hl }); sync(p, !!m.fresh); joinBases(p);
  }
};
// Mensajes que necesitan estar dentro de una sala
// quien está dentro de un campo de fuerza no recibe disparos ni golpes de fuera; de dentro hacia fuera sí se puede
const inFld = (f, s) => Math.hypot(s[0] - f.x, s[2] - f.z) < f.r && Math.abs(s[1] - f.y) < f.r + 1;
const covered = (r, a, b) => [...r.players.values()].some(o => o.fld && o.fld.t > Date.now() && inFld(o.fld, a) && !inFld(o.fld, b));
const REACH = [69, 87, 46, 115, 30, 14, 230, 14, 90, 14, 14, 14]; // alcance de cada arma con sus accesorios
// nadie puede hacer más daño por segundo del que permite el arma más fuerte
const budget = (p, d) => { const n = Date.now(); p.dmg = Math.max(0, p.dmg - (n - p.dmgT) * 9); p.dmgT = n; if (p.dmg + d > 60000) return false; p.dmg += d; return true; };
const G = {
  leave(p) { const ws = p.ws; removePlayer(p); ws.send(JSON.stringify({ t: 'left' })); },
  char(p, m) { p.char = charOf(m.char); pushRoom(p.room); },
  cfg(p, m, r) { if (r.host !== p.id) return send(p, roomMsg(r)); r.ff = !!m.ff; pushRoom(r); saveSoon(r); },
  start(p, m, r) { if (r.host !== p.id) return; r.started = true; simStart(r); cast(r, { t: 'start', seed: r.seed }); pushRoom(r); save(r); },
  st(p, m) {
    const s = m.s; if (!Array.isArray(s) || s.length < 9 || !s.every(Number.isFinite)) return;
    p.s = [num(s[0], -1720, 1720), num(s[1], -5, 190), num(s[2], -1720, 1800), s[3], num(s[4], 0, 1), Math.trunc(num(s[5], 0, 20)), num(s[6], 0, 999), num(s[7], 1, 999), s[8] | 0]; p.room.dirty = true; p.play = true;
  },
  sh(p, m, r) { const n = Date.now(), v = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite); if (n - p.shT < 30 || !v(m.a) || !v(m.b)) return; p.shT = n; cast(r, { t: 'sh', from: p.id, a: m.a, b: m.b, w: m.w | 0, ...(m.q ? { q: 1 } : {}) }, p); },
  // fuego amigo: decide el servidor. Desactivado, no sale ningún daño entre jugadores
  hit(p, m, r) {
    const q = r.players.get(m.id), d = num(m.d, 0, 600); if (!r.ff || !(d > 0) || !q || q === p || !q.ws || !q.s || !p.s || (q.s[8] & 1) || (p.s[8] & 33)) return;
    const reach = m.w === 'm' ? 14 : m.w === 'v' ? 10 : REACH[m.w | 0] || 0; if (!Number.isFinite(reach) || Math.hypot(q.s[0] - p.s[0], q.s[1] - p.s[1], q.s[2] - p.s[2]) > reach + 10 || covered(r, q.s, p.s) || !budget(p, d)) return;
    q.ffBy = [p.id, Date.now()]; send(q, { t: 'dmg', d, name: p.name, from: p.id });
  },
  // un jugador cae por fuego amigo: quien lo hizo pierde 10 monedas, una vez por caída
  ffk(p, m, r) {
    const f = p.ffBy, n = Date.now(), k = f && r.players.get(f[0]); p.ffBy = null; if (!r.ff || !k || n - f[1] > 4000 || n - (p.ffkT || 0) < 3000) return; p.ffkT = n;
    if (k.ws) send(k, { t: 'ffpen', n: 10, name: p.name }); else if (r.prog[k.id] && r.prog[k.id].money > 0) { r.prog[k.id].money = Math.max(0, r.prog[k.id].money - 10); saveSoon(r); }
    cast(r, { t: 'x', k: 'ms', from: 'srv', s: '💀 ' + k.name + ' mató a su compañero ' + p.name }, k);
  },
  rev(p, m, r) { const q = r.players.get(m.id); if (!q || !q.s || !p.s || !(q.s[8] & 32) || Math.hypot(q.s[0] - p.s[0], q.s[2] - p.s[2]) > 6) return; send(q, { t: 'revived', by: p.name }); send(p, { t: 'revok', name: q.name }); },
  mk(p, m, r) {
    if (m.a === 'add' && r.marks.length < 12 && Number.isFinite(m.x) && Number.isFinite(m.z)) r.marks.push({ id: 'k' + (++r.mk), x: num(m.x, -1800, 1800), z: num(m.z, -1800, 1800), c: num(m.c | 0, 0, 5) });
    else if (m.a === 'del') r.marks = r.marks.filter(k => k.id !== m.id); else return; pushRoom(r); saveSoon(r);
  },
  // progreso de cada jugador: se guarda en el servidor y confirma lo que ya recibió
  prog(p, m, r) {
    if (m.p && typeof m.p === 'object' && JSON.stringify(m.p).length < 20000) r.prog[p.id] = m.p;
    if (Array.isArray(m.ack) && r.inbox[p.id]) r.inbox[p.id] = r.inbox[p.id].filter(e => !m.ack.includes(e.seq));
    saveSoon(r);
  },
  // botín: solo un jugador puede llevarse cada objeto; el servidor lo decide
  loot(p, m, r) {
    const id = String(m.id || '').slice(0, 48), w = r.world, c = r.claims.get(id), mine = c && c.id === p.id;
    if (!id) return;
    if (m.done) {
      if (!mine) return; r.claims.delete(id); w.taken[id] = p.id; delete w.loot[id]; delete w.partial[id];
      if (m.p && JSON.stringify(m.p).length < 20000) r.prog[p.id] = m.p; saveSoon(r); return cast(r, { t: 'x', k: 'lt', id, from: 'srv' }, p);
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
        const d = r.drv.get(v[0]); if (d && d !== p.id) { if (v[7]) send(p, { t: 'x', k: 'vh', v: [...w.veh[v[0]].slice(0, 7), d], from: 'srv' }); return; }
        if (v[7]) { r.drv.set(v[0], p.id); v[7] = p.id; } else { r.drv.delete(v[0]); v[7] = null; }
        w.veh[v[0]] = [...v.slice(0, 7), null]; saveSoon(r); if (!v[1]) seatFree(r, v[0]); break; }
      case 'vp': if (r.pas.get(id) === p.id) seatFree(r, id); return; // el copiloto se baja
      case 'hc': if (!id || (r.hum.get(id) !== p.id && (r.hum.has(id) || !id.startsWith(p.id + 'h')))) return; r.hum.set(id, p.id); break;
      case 'hm': if (!Array.isArray(m.l)) return; m.l = m.l.filter(e => Array.isArray(e) && r.hum.get(e[0]) === p.id).map(e => (e[1] = 'fol', e)).slice(0, 9); break;
      case 'hf': if (r.hum.get(id) !== p.id) return; r.hum.delete(id); break; // un ayudante vuelve al castillo
      case 'fs': { const t = Date.now(); if (m.o && t - (p.fsT || 0) < 2000) return; p.fsT = t; return toSim(r, { t: 'x', k: 'fs', o: m.o ? 1 : 0, from: p.id }); } // asedio del castillo
      case 'hk': if (r.hum.get(id) !== p.id) return; r.hum.delete(id); break;
      case 'td': if (!Array.isArray(m.v) || m.v[0] !== p.id) return; break;
      case 'fd': if (!Array.isArray(m.f) || m.f[0] !== p.id || !fin(...m.f.slice(1, 7))) return; p.fld = { x: m.f[1], y: m.f[2], z: m.f[3], r: num(m.f[4], 1, 14.5), t: Date.now() + num(m.f[5], 0, 60) * 1000 }; break;
      case 'ma': break;
      case 'md': if (!fin(m.x, m.y, m.z)) return; break;
      case 'sn': if (!Array.isArray(m.l) || m.l.length > 80) return; break;
      case 'hs': case 'sw': break;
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
    case 'zh': return send(r.players.get(m.id), { t: 'zh', d: num(m.d, 0, 400), x: m.x, z: m.z });
    case 'tm': w.tm = m; saveSoon(r); return cast(r, s);
    case 'ev': if (m.k === 'hend' && w.tm) { w.tm.hd = null; w.tm.q = []; } return cast(r, s);
    case 'fb': return SIMOPS.has(m.op) ? G.fb(WORLD, m, r) : undefined;
    case 'x': {
      m.from = 'srv';
      if (m.to) { const q = r.players.get(m.to); delete m.to; return send(q, m); }
      switch (m.k) {
        case 'la': storeLoot(r, m.id, m.x, m.y, m.z, m.i); saveSoon(r); break;
        case 'db': w.doors[m.i | 0] = 2; saveSoon(r); break;
        case 'cc': w.camp = [m.n, 0]; saveSoon(r); break;
        case 'hk': r.hum.delete(m.id); break;
      }
      return cast(r, m);
    }
  }
}

wss.on('connection', ws => {
  ws.alive = true; ws.n = 0; ws.on('pong', () => { ws.alive = true; }); ws.on('error', () => {});
  ws.send(JSON.stringify({ t: 'hello', v: 5, x: 1, hl: 1, fb: 1, w: 1, big: 1, sim: BUILD ? 1 : 0, build: BUILD }));
  ws.on('message', d => {
    if (++ws.n > 400) return; // límite por segundo
    let m; try { m = JSON.parse(d); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return; if (ws.p) ws.p.seenT = Date.now();
    try { if (Object.hasOwn(H, m.t)) H[m.t](ws, m); else if (ws.p && Object.hasOwn(G, m.t)) G[m.t](ws.p, m, ws.p.room); } catch (e) { console.error('mensaje', m.t, e); }
  });
  ws.on('close', () => { const p = ws.p; if (!p || p.ws !== ws) return; p.ws = null; p.play = false; p.gone = Date.now(); freeThings(p.room, p); pushRoom(p.room); });
});
setInterval(() => { for (const r of rooms.values()) if (r.dirty) { r.dirty = false; const m = { t: 'ps', p: [...r.players.values()].filter(p => p.s && p.ws).map(p => [p.id, ...p.s]) }; cast(r, m); toSim(r, m); } }, 80);
setInterval(() => {
  const n = Date.now(); for (const ws of wss.clients) ws.n = 0;
  for (const r of [...rooms.values()]) {
    // un móvil que se duerme deja de hablar sin despedirse: se corta para que no quede un cuerpo inmóvil; al despertar vuelve solo
    for (const p of [...r.players.values()]) { if (p.ws && p.play && n - p.seenT > QUIET) p.ws.terminate(); if (!p.ws && n - p.gone > GRACE) removePlayer(p); }
    if (!r.players.size) { if (n - r.emptyT > 600000) { if (r.saveT) save(r); simKill(r); rooms.delete(r.code); } continue; }
    if (!r.started) continue;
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
