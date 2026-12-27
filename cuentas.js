'use strict';
/* Cuentas de jugador, con nombre y clave. Sin configurar nada funcionan las cuentas propias de este servidor
   (segunda parte de este archivo). La primera parte es para quien quiera guardarlas en Firebase (plan gratis):
   se activa con un archivo cuentas.json junto a este, con { "apiKey": "AIza...", "projectId": "mi-proyecto" },
   o con las variables FIREBASE_API_KEY y FIREBASE_PROJECT_ID. Con Firebase la clave no pasa por aquí. */
const crypto = require('crypto'), fs = require('fs'), path = require('path');
// vale tanto un JSON como el bloque «firebaseConfig» que da la consola de Firebase, pegado tal cual
let txt = ''; try { txt = fs.readFileSync(path.join(__dirname, 'cuentas.json'), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') console.error('cuentas.json no se puede leer:', e.message); }
const de = k => (new RegExp('\\b' + k + '["\']?\\s*:\\s*["\']([^"\']+)["\']').exec(txt) || [])[1];
const clean = v => String(v || '').trim().replace(/^["']|["'],?$/g, '').trim();
const key = clean(process.env.FIREBASE_API_KEY || de('apiKey')), pr = clean(process.env.FIREBASE_PROJECT_ID || de('projectId'));
const emuA = process.env.FIREBASE_AUTH_EMULATOR_HOST, emuF = process.env.FIRESTORE_EMULATOR_HOST; // solo para pruebas
const on = /^[\w-]{20,80}$/.test(key) && /^[a-z0-9][a-z0-9-]{3,40}$/.test(pr);
if (!on && (key || pr)) console.error('Cuentas apagadas: revisa FIREBASE_API_KEY y FIREBASE_PROJECT_ID');
const AU = emuA ? 'http://' + emuA + '/identitytoolkit.googleapis.com/v1' : 'https://identitytoolkit.googleapis.com/v1', TK = emuA ? 'http://' + emuA + '/securetoken.googleapis.com/v1' : 'https://securetoken.googleapis.com/v1', FS = emuF ? 'http://' + emuF + '/v1' : 'https://firestore.googleapis.com/v1';
const KEYS = process.env.FIREBASE_JWKS || 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const config = () => on ? { key, pr, au: AU, tk: TK, fs: FS } : {};

/* el pase del jugador (idToken) va firmado por Google: se comprueba la firma, el proyecto y la hora */
let keys = {}, keysT = 0, askT = 0;
async function jwks(force) {
  const n = Date.now(); if (!force && n < keysT || force && n - askT < 60000) return keys; askT = n;
  const r = await fetch(KEYS, { signal: AbortSignal.timeout(8000) }); if (!r.ok) throw Error('Google no respondió'); const j = await r.json(), age = /max-age=(\d+)/.exec(r.headers.get('cache-control') || ''), q = {};
  for (const k of j.keys || []) q[k.kid] = crypto.createPublicKey({ key: k, format: 'jwk' }); keys = q; keysT = n + Math.min(86400, Math.max(300, age ? +age[1] : 3600)) * 1000; return keys;
}
async function verificar(tk) {
  const p = typeof tk === 'string' && tk.length < 5000 ? tk.split('.') : [], no = () => Error('pase no válido'); if (p.length !== 3) throw no();
  let h, d; try { h = JSON.parse(Buffer.from(p[0], 'base64url')); d = JSON.parse(Buffer.from(p[1], 'base64url')); } catch (e) { throw no(); }
  const n = Date.now() / 1000; if (!h || !d || d.aud !== pr || d.iss !== 'https://securetoken.google.com/' + pr || !(d.exp > n) || !(d.iat < n + 300) || typeof d.sub !== 'string' || !/^[\w-]{1,128}$/.test(d.sub)) throw no();
  if (!emuA) { if (h.alg !== 'RS256' || typeof h.kid !== 'string') throw no(); const own = (q, k) => Object.hasOwn(q, k) ? q[k] : null, k = own(await jwks(), h.kid) || own(await jwks(true), h.kid); if (!k || !crypto.verify('RSA-SHA256', Buffer.from(p[0] + '.' + p[1]), k, Buffer.from(p[2], 'base64url'))) throw no(); }
  return { uid: d.sub, exp: d.exp * 1000 };
}

/* partidas guardadas: un documento por partida en «partidas». Se leen y escriben con el pase del jugador */
const doc = p => FS + '/projects/' + pr + '/databases/(default)/documents' + p, S = s => ({ stringValue: String(s) }), I = n => ({ integerValue: String(n | 0) }), A = l => ({ arrayValue: { values: l.map(S) } });
async function call(p, tk, o = {}) {
  const r = await fetch(doc(p), { ...o, headers: { Authorization: 'Bearer ' + tk, ...(o.body ? { 'Content-Type': 'application/json' } : {}) }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) { const e = Error('base de datos ' + r.status + ': ' + (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160)); e.http = r.status; throw e; } return r.json();
}
const list = f => f && f.arrayValue && f.arrayValue.values ? f.arrayValue.values.map(v => String(v.stringValue || '')) : [];
const read = d => { const f = d.fields || {}, i = k => +(f[k] && f[k].integerValue) || 0; return { id: d.name.split('/').pop(), codigo: f.codigo ? String(f.codigo.stringValue) : '', horda: i('horda'), dia: i('dia'), t: i('t'), fase: f.fase ? String(f.fase.stringValue) : 'pre', nombres: list(f.nombres), miembros: list(f.miembros), d: f.d && f.d.bytesValue || '' }; };
const guardar = (id, o, tk) => call('/partidas/' + id, tk, { method: 'PATCH', body: JSON.stringify({ fields: { codigo: S(o.codigo), horda: I(o.horda), fase: S(o.fase), dia: I(o.dia), t: { integerValue: String(o.t) }, version: S(o.version), nombres: A(o.nombres), miembros: A(o.miembros), d: { bytesValue: o.d } } }) });
const abrir = async (id, tk) => read(await call('/partidas/' + id, tk));
// una partida de este jugador por su código de sala (para quien solo recuerda el código)
async function buscar(code, uid, tk) {
  const q = await call(':runQuery', tk, { method: 'POST', body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'partidas' }], select: { fields: ['codigo', 'horda', 'fase', 'dia', 't', 'nombres', 'miembros'].map(fieldPath => ({ fieldPath })) }, where: { fieldFilter: { field: { fieldPath: 'miembros' }, op: 'ARRAY_CONTAINS', value: S(uid) } }, limit: 60 } }) });
  return q.filter(e => e.document).map(e => read(e.document)).filter(g => g.codigo === code).sort((a, b) => b.t - a.t)[0] || null;
}

/* amigos: «perfiles» es la ficha que ven los demás (nombre, ID, clase y nivel) y «amigos» dice a quién
   quiere cada uno: solo la leen él y las personas de esa lista. Todo se escribe con el pase de su dueño */
const N = n => ({ integerValue: String(Math.trunc(Number(n)) || 0) }), int = (f, k) => +(f[k] && f[k].integerValue) || 0;
const nums = L => ({ arrayValue: { values: L.map(N) } }), horas = f => f && f.arrayValue && f.arrayValue.values ? f.arrayValue.values.map(v => +v.integerValue || 1) : [];
const guardarAmigo = (uid, o, tk) => Promise.all([
  call('/perfiles/' + uid, tk, { method: 'PATCH', body: JSON.stringify({ fields: { nombre: S(o.n), b: S(o.b), i: N(o.i), c: N(o.c), l: N(o.l), t: N(o.t) } }) }),
  call('/amigos/' + uid, tk, { method: 'PATCH', body: JSON.stringify({ fields: { q: A(o.q), h: nums(o.h), x: A(o.x), y: nums(o.y), nombre: S(o.n), c: N(o.c), l: N(o.l), t: N(o.t) } }) })]);
const query = (q, tk) => call(':runQuery', tk, { method: 'POST', body: JSON.stringify({ structuredQuery: q }) }).then(L => L.filter(e => e.document).map(e => { const f = e.document.fields || {}; return { uid: e.document.name.split('/').pop(), n: f.nombre ? String(f.nombre.stringValue || '') : '', c: int(f, 'c'), l: int(f, 'l'), t: int(f, 't'), q: list(f.q), h: horas(f.h) }; }));
const cond = (k, op, value) => ({ fieldFilter: { field: { fieldPath: k }, op, value } });
// mi propia lista: a quién quiero (q, desde h) y a quién quité o rechacé (x, desde y)
const miLista = (uid, tk) => call('/amigos/' + uid, tk).then(d => { const f = d.fields || {}; return { q: list(f.q), h: horas(f.h), x: list(f.x), y: horas(f.y) }; }, e => { if (e.http === 404) return null; throw e; });
// quiénes me quieren de amigo: con eso se sabe quién aceptó y quién mandó una solicitud mientras yo no estaba
const quienes = (uid, tk) => query({ from: [{ collectionId: 'amigos' }], where: cond('q', 'ARRAY_CONTAINS', S(uid)), limit: 200 }, tk);
// buscar por ID o por el comienzo del nombre
const fichas = (o, tk) => query({ from: [{ collectionId: 'perfiles' }], ...(o.i ? { where: cond('i', 'EQUAL', N(o.i)) } : { where: { compositeFilter: { op: 'AND', filters: [cond('b', 'GREATER_THAN_OR_EQUAL', S(o.b)), cond('b', 'LESS_THAN', S(o.b + '\uf8ff'))] } }, orderBy: [{ field: { fieldPath: 'b' } }] }), limit: 12 }, tk);

/* =====================================================================
   CUENTAS PROPIAS: solo nombre y clave, sin correo y sin depender de ninguna otra página.
   Es lo que se usa si no hay Firebase. Todo vive en la carpeta datos/cuentas de este servidor. La clave no se
   guarda en ningún lado: solo una huella (scrypt) que no se puede volver atrás.
   En el plan gratis de Render el disco se borra cuando el servidor se duerme. Por eso cada teléfono guarda una
   copia de su cuenta y de sus últimas partidas en línea, sellada: nadie puede leerla ni cambiarla, y al abrir
   el juego se la devuelve al servidor.
   ===================================================================== */
const own = !on && process.env.CUENTAS !== 'no', DIR = path.join(process.env.DATA_DIR || path.join(__dirname, 'datos'), 'cuentas');
const U = new Map(), NOM = new Map(), IDAS = new Set(), ADX = new Set(), PAR = new Map(); // cuentas, nombres en uso, borradas (y las que borró el administrador) y partidas guardadas
const MAX_CTA = 5000, MAX_PAR = 300, mal = (m, c = 400) => Object.assign(Error(m), { c }), arch = f => path.join(DIR, f);
const escribe = (f, s) => { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(arch(f) + '.tmp', s); fs.renameSync(arch(f) + '.tmp', arch(f)); }, quita = f => { try { fs.unlinkSync(arch(f)); } catch (e) {} };
// el sello sale de algo que no cambia aunque se borre el disco; en una computadora se inventa uno y se guarda
const LLAVE = !own ? null : (() => {
  let s = process.env.CUENTAS_SECRETO || process.env.RENDER_SERVICE_ID || '';
  if (s.length < 12) { try { s = fs.readFileSync(arch('llave'), 'utf8'); } catch (e) { s = ''; } if (s.length < 32) { s = crypto.randomBytes(32).toString('hex'); try { escribe('llave', s); } catch (e) { console.error('cuentas:', e.message); } } }
  return crypto.scryptSync('zombie-blocks|cuentas|' + s, 'sello', 32);
})();
const cierraB = b => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', LLAVE, iv), d = Buffer.concat([c.update(b), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]); };
const abreB = b => { const d = crypto.createDecipheriv('aes-256-gcm', LLAVE, b.subarray(0, 12), { authTagLength: 16 }); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]); };
/* El administrador. Este archivo es público: aquí solo está la huella de su clave, que no se puede volver atrás.
   Para ponerle otra clave: en Render, Environment, variable ADMIN_CLAVE. «p» prueba que quien trae un sello de
   administrador entró de verdad con la clave. */
const ADM = { id: 'a97a9ee403f9e635ff9607c65d5800', s: 'd3c7c31a8402c69962cff83993a60328', h: '9fb4fd77f5c47ae758eadc7f2894ee10468ff34d6dbbd8ca1a3beb24e5aa5c10', p: '12f8e1c48514782a43f12c059ee6c1e08257f56cf68959467ac8bb2b93e8d351' }, sha = s => crypto.createHash('sha256').update(s).digest('hex');
if (own && String(process.env.ADMIN_CLAVE || '').trim().length >= 6) { const c = process.env.ADMIN_CLAVE.trim().normalize('NFC'); ADM.s = sha('adm|' + ADM.id).slice(0, 32); ADM.h = crypto.scryptSync(c, ADM.s, 32).toString('hex'); ADM.p = sha(crypto.scryptSync(c, 'p|' + ADM.s, 32).toString('hex')); }
const RESERV = new Set(['administrador', 'administradora', 'moderador', 'moderadora', 'sistema', 'jugador']);
// 's' es una sesión abierta; 'c' es la copia de la cuenta, que solo sirve junto con la clave
const sella = (k, u) => cierraB(Buffer.from(JSON.stringify([k, u.id, u.n, u.s, u.h, u.c, u.v, u.r, ...(u.id === ADM.id ? [u.p, [...ADX].slice(-40)] : [])]))).toString('base64url');
const abreS = (s, k) => { if (typeof s !== 'string' || s.length > 6000) return null; try { const [q, id, n, sal, h, c, v, r, p, x] = JSON.parse(abreB(Buffer.from(s, 'base64url'))); return q === k ? { id, n, s: sal, h, c, v, r, ...(p ? { p, x } : {}) } : null; } catch (e) { return null; } };

const limpio = n => String(n || '').replace(/[<>&"'`\u0000-\u001f\u007f\u2028-\u202e]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16).trim();
// Ana, ANA y aná son el mismo nombre
const igual = n => { const q = String(n || '').toLowerCase().trim(), b = q.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim(); return b || q; };
const libre = n => { for (let i = 2; ; i++) { const q = n.slice(0, 16 - String(i).length).trim() + i; if (!NOM.has(igual(q))) return q; } };
// si dos cuentas tienen el mismo nombre (el servidor había olvidado una), se lo queda la más antigua
function pon(u) {
  const k = igual(u.n), o = U.get(NOM.get(k)); U.set(u.id, u); if (!o || o.id === u.id) { NOM.set(k, u.id); return u; }
  const w = o.c <= u.c ? u : o; NOM.set(k, w === u ? o.id : u.id); w.n = libre(w.n); w.r++; NOM.set(igual(w.n), w.id); return u;
}
const suelta = u => { const k = igual(u.n); if (k !== 'admin' && NOM.get(k) === u.id) NOM.delete(k); };
// el administrador borra a alguien: queda apuntado también en su propio sello, por si el servidor lo olvida
const olvida = id => { const u = U.get(id); if (id === ADM.id) return; if (u) { suelta(u); U.delete(id); } REG.delete(id); IDAS.add(id); ADX.add(id); quita('j-' + id + '.json'); };
let gT = null; const graba = () => { clearTimeout(gT); gT = null; try { escribe('usuarios.json', JSON.stringify({ u: [...U.values()].map(u => [u.id, u.n, u.s, u.h, u.c, u.v, u.r, u.t]), x: [...IDAS].slice(-2000), a: [...ADX].slice(-2000), g: [...REG].map(([u, M]) => [u, [...M.values()]]), gt: [...TOD.values()].filter(g => Date.now() - g.t < SEM), gd: [...RGD].slice(-1500).map(([i, S]) => [i, [...S]]) })); } catch (e) { console.error('no se pudieron guardar las cuentas:', e.message); } }, pronto = () => { if (!gT) gT = setTimeout(graba, 1500); };
// una cuenta que llega con su sello: si el servidor la había olvidado vuelve tal cual; si la clave cambió, esa sesión ya no vale
function vuelve(q) {
  if (!q || IDAS.has(q.id)) return null; let u = U.get(q.id); const n = Date.now();
  if (q.id === ADM.id) { if (sha(String(q.p)) !== ADM.p) return null; u.p = q.p; u.t = n; for (const x of q.x || []) if (!IDAS.has(x)) olvida(x); if (q.r > u.r) { suelta(u); u.n = q.n; u.r = q.r; pon(u); } return u; }
  if (!u) { u = pon({ ...q, t: n }); pronto(); return u; } if (q.v < u.v) return null;
  if (q.v > u.v || q.r > u.r) { suelta(u); Object.assign(u, { n: q.n, s: q.s, h: q.h, v: q.v, r: q.r }); pon(u); pronto(); }
  u.t = n; return u;
}
const sesion = u => { const s = sella('s', u); return { localId: u.id, displayName: u.n, idToken: s, refreshToken: s, expiresIn: '3600', copia: sella('c', u), ...(u.id === ADM.id ? { admin: 1 } : {}) }; };

/* la clave se comprueba de una en una (cuesta trabajo a propósito) y con un límite de intentos */
let fila = Promise.resolve(), esperan = 0;
const huella = (pw, sal) => { if (esperan > 30) return Promise.reject(mal('TOO_MANY_ATTEMPTS', 429)); esperan++; const p = fila.then(() => new Promise((si, no) => crypto.scrypt(String(pw).normalize('NFC'), sal, 32, (e, b) => e ? no(e) : si(b.toString('hex'))))); fila = p.catch(() => {}); return p.finally(() => { esperan--; }); };
const esClave = async (u, pw) => crypto.timingSafeEqual(Buffer.from(await huella(pw, u.s), 'hex'), Buffer.from(u.h, 'hex'));
const VEC = new Map(), cuantas = (k, ms) => { const n = Date.now(), L = (VEC.get(k) || []).filter(t => n - t < ms); if (L.length) VEC.set(k, L); else VEC.delete(k); return L.length; }, anota = k => { const L = VEC.get(k); if (L) L.push(Date.now()); else VEC.set(k, [Date.now()]); };
if (own) setInterval(() => { for (const k of [...VEC.keys()]) cuantas(k, 3600000); }, 600000).unref();
const M10 = 600000, HORA = 3600000, claveOk = p => { if (typeof p !== 'string' || p.length < 6) throw mal('WEAK_PASSWORD'); if (p.length > 200) throw mal('INVALID_PASSWORD'); };
const nombreOk = n => { const q = limpio(n); if (igual(q).length < 2) throw mal('NOMBRE'); return q; };
const dueño = s => { const u = vuelve(abreS(s, 's')); if (!u) throw mal('TOKEN_EXPIRED'); return u; };
const CUENTA = {
  async signUp(b, ip) {
    const n = nombreOk(b.name), k = igual(n), q = abreS(b.copia, 'c'); claveOk(b.password); if (RESERV.has(k)) throw mal('EMAIL_EXISTS');
    if (q && igual(q.n) === k && !IDAS.has(q.id)) { if (await esClave(q, b.password)) { const u = vuelve(q); if (u) return sesion(u); } throw mal('EMAIL_EXISTS'); } // ya la tenía en este aparato
    if (NOM.has(k)) throw mal('EMAIL_EXISTS'); if (cuantas('r|' + ip, HORA) >= 20 || cuantas('r', HORA) >= 400) throw mal('TOO_MANY_ATTEMPTS', 429); if (U.size >= MAX_CTA) throw mal('QUOTA', 429); anota('r|' + ip); anota('r');
    const s = crypto.randomBytes(16).toString('hex'), h = await huella(b.password, s); if (NOM.has(k)) throw mal('EMAIL_EXISTS');
    const u = pon({ id: crypto.randomBytes(15).toString('hex'), n, s, h, c: Date.now(), v: 1, r: 1, t: Date.now() }); graba(); return sesion(u);
  },
  async signInWithPassword(b, ip) {
    const k = igual(limpio(b.name)), a = 'f|' + k + '|' + ip, q = abreS(b.copia, 'c'); if (cuantas(a, M10) >= 10 || k !== 'admin' && cuantas('f|' + k, M10) >= 60 || cuantas('i|' + ip, M10) >= 80) throw mal('TOO_MANY_ATTEMPTS', 429);
    let u = U.get(NOM.get(k)), v = !!u; if (u && await esClave(u, b.password || '')) { if (u.id === ADM.id) u.p = await huella(b.password, 'p|' + u.s); u.t = Date.now(); pronto(); return sesion(u); }
    if (q && igual(q.n) === k && !IDAS.has(q.id) && !(u && u.id === q.id)) { v = true; if (await esClave(q, b.password || '')) { u = vuelve(q); if (u) return sesion(u); } }
    anota(a); anota('f|' + k); anota('i|' + ip); throw mal(v ? 'INVALID_LOGIN_CREDENTIALS' : 'NO_ESTA');
  },
  // cambiar el nombre o la clave. Con clave nueva se cierran las sesiones de los otros aparatos
  async update(b) {
    const u = dueño(b.idToken); if (b.displayName !== undefined) { const n = nombreOk(b.displayName), o = NOM.get(igual(n)); if (o && o !== u.id || RESERV.has(igual(n))) throw mal('EMAIL_EXISTS'); suelta(u); u.n = n; NOM.set(igual(n), u.id); u.r++; }
    if (b.password !== undefined) { if (u.id === ADM.id) throw mal('ADMIN_FIJA'); claveOk(b.password); const s = crypto.randomBytes(16).toString('hex'), h = await huella(b.password, s); u.s = s; u.h = h; u.v++; u.r++; } graba(); return sesion(u);
  },
  delete(b) { const u = dueño(b.idToken); if (u.id === ADM.id) throw mal('ADMIN_FIJA'); suelta(u); U.delete(u.id); REG.delete(u.id); IDAS.add(u.id); quita('j-' + u.id + '.json'); for (const [id, g] of [...PAR]) if (g.miembros.includes(u.id)) sinMi(id, u.id); graba(); return {}; }
};

/* ----- lo que puede hacer el administrador: ver quién está registrado, dar una clave nueva, sacar de la partida, borrar, mandar regalos y entrar a las partidas en curso ----- */
let GAN = { ver: () => ({}), estado: () => ({}), sacar: () => 0, regalo: () => 0, partidas: () => ({ P: [], E: [], S: [] }) };
const PAL = ['lobo', 'gato', 'tigre', 'puma', 'oso', 'zorro', 'sol', 'luna', 'rayo', 'trueno', 'fuego', 'nieve', 'roca', 'rio', 'mar', 'bosque', 'cielo', 'nube', 'panda', 'mango', 'limon', 'cacao', 'coco', 'maiz', 'barco', 'tren', 'cohete', 'robot', 'pirata', 'ninja', 'torre', 'castillo'], pal = () => PAL[crypto.randomInt(PAL.length)];
const quien = b => { const u = U.get(String(b.id)); if (!u || u.id === ADM.id) throw mal('USER_GONE'); return u; };
const ADMIN = {
  lista: () => ({ L: [...U.values()].filter(u => u.id !== ADM.id).map(u => ({ id: u.id, n: u.n, t: u.t, ...(REG.has(u.id) ? { g: REG.get(u.id).size } : {}), ...GAN.ver(u.id) })).sort((a, b) => (b.s > 0) - (a.s > 0) || b.t - a.t).slice(0, 300), total: U.size - 1, ...GAN.estado() }),
  async clave(b) { const u = quien(b), clave = pal() + '-' + pal() + '-' + crypto.randomInt(100, 1000), s = crypto.randomBytes(16).toString('hex'); u.h = await huella(clave, s); u.s = s; u.v++; u.r++; graba(); return { clave, n: u.n }; },
  sacar: b => ({ si: GAN.sacar(quien(b).id) }),
  partidas: () => GAN.partidas(),
  borrar(b) { const u = quien(b); GAN.sacar(u.id); olvida(u.id); graba(); return { n: u.n, ses: sesion(U.get(ADM.id)) }; }, // el sello nuevo recuerda a quién borró
  // manda regalos nuevos y vuelve a apuntar los que el servidor olvidó al dormirse (el teléfono del administrador los recuerda)
  regalo(b) {
    const n = Date.now(), R = []; for (const [i, g] of TOD) if (n - g.t >= SEM) TOD.delete(i);
    for (const q of (Array.isArray(b.G) ? b.G : []).slice(0, 40)) {
      const g = q && typeof q === 'object' ? q : {}, i = String(g.i), id = String(g.id), all = id === '*', t = Math.min(n, Math.trunc(Number(g.t)) || n), L = (Array.isArray(g.L) ? g.L : []).slice(0, 12).map(regE).filter(Boolean), m = String(g.m || '').replace(/[<>&"'`\u0000-\u001f\u007f\u2028-\u202e]/g, '').trim().slice(0, 80);
      if (!IDR.test(i) || !L.length || !all && (!/^[0-9a-f]{30}$/.test(id) || id === ADM.id)) { R.push({ i, no: 1 }); continue; } if (IDAS.has(id)) { R.push({ i, no: 2 }); continue; }
      if (all ? n - t > SEM : RGD.has(i) && RGD.get(i).has(id)) { R.push({ i, ya: 1 }); continue; }
      const o = { i, L, t, ...(m ? { m } : {}) }, M = all ? TOD : REG.get(id) || REG.set(id, new Map()).get(id); if (!M.has(i) && M.size >= 40) { R.push({ i, no: 3 }); continue; }
      M.set(i, o); R.push({ i, on: GAN.regalo(id) });
    }
    graba(); return { R };
  }
};
/* ----- regalos: REG lo que espera a cada quien, TOD lo que es para todos (dura una semana) y RGD a quién le llegó ya ----- */
const REG = new Map(), TOD = new Map(), RGD = new Map(), SEM = 7 * 86400000, IDR = /^g[a-z0-9]{8,24}$/, R_COSA = { sup: ['raw', 'cooked', 'dirty', 'clean', 'kit', 'med', 'anti'], acc: ['scope', 'scope4', 'ext', 'grip', 'sil', 'bay', 'inc', 'tam', 'gat', 'tub', 'lin', 'pua', 'bat', 'cal'] };
// solo pasan cosas que existen, en cantidades posibles
function regE(e) {
  const ent = (v, a, b) => Number.isInteger(v) && v >= a && v <= b; if (!e || typeof e !== 'object') return null;
  switch (e.t) {
    case 'pas': case 'las': return { t: e.t }; case 'niv': return ent(e.n, 1, 49) ? { t: 'niv', n: e.n } : null; case '$': return ent(e.n, 1, 10000000) ? { t: '$', n: e.n } : null;
    case 'pj': return ent(e.c, 0, 6) ? { t: 'pj', c: e.c } : null; case 'cl': return ent(e.c, 0, 6) || e.c === 9 ? { t: 'cl', c: e.c } : null;
    case 'gun': return ent(e.w, 0, 14) && e.w !== 7 && e.w !== 8 && ent(e.q, 0, 4) ? { t: 'gun', w: e.w, q: e.q } : null; case 'rop': return ent(e.s, 0, 4) && ent(e.i, 1, 20) ? { t: 'rop', s: e.s, i: e.i } : null; case 'moc': return ent(e.l, 2, 5) ? { t: 'moc', l: e.l } : null;
    case 'all': return ['pj', 'gun', 'rop'].includes(e.k) ? { t: 'all', k: e.k } : null;
    case 'it': { const o = e.o || {}, k = o.k, n = o.n; if (!ent(n, 1, 9999)) return null; if (k === 'part' || k === 'fuel') return { t: 'it', o: { k, n } }; if (k === 'ammo') return ent(o.w, 0, 14) ? { t: 'it', o: { k, w: o.w, n } } : null; return Object.hasOwn(R_COSA, k) && R_COSA[k].includes(o.t) ? { t: 'it', o: { k, t: o.t, n } } : null; }
  }
  return null;
}
// lo que le falta por recibir a alguien. Lo que es para todos, solo a quien ya tenía cuenta cuando se mandó
const regalos = uid => { const u = U.get(uid), n = Date.now(); if (!u || uid === ADM.id) return []; return [...(REG.get(uid) || new Map()).values(), ...[...TOD.values()].filter(g => n - g.t < SEM && u.c <= g.t && !(RGD.has(g.i) && RGD.get(g.i).has(uid)))].slice(0, 40).map(({ i, L, m }) => ({ i, L, m })); };
// su teléfono avisa que ya lo tiene guardado: no se le vuelve a mandar
function recibido(uid, L) {
  const M = REG.get(uid), S = []; if (uid === ADM.id) return S;
  for (const i of (Array.isArray(L) ? L : []).slice(0, 60)) { if (typeof i !== 'string' || !(M && M.has(i)) && !TOD.has(i)) continue; const d = RGD.get(i) || RGD.set(i, new Set()).get(i); if (M) M.delete(i); if (d.has(uid)) continue; d.add(uid); S.push({ i }); }
  if (M && !M.size) REG.delete(uid); if (S.length) pronto(); return S;
}

/* ----- partidas en línea guardadas ----- */
const pasada = g => ({ codigo: S(g.codigo), horda: I(g.horda), fase: S(g.fase), dia: I(g.dia), t: { integerValue: String(g.t) }, nombres: A(g.nombres), miembros: A(g.miembros) }), ficha = g => { const { d, ...m } = g; return m; }, IDP = /^[A-HJ-NP-Z2-9]{5}-[0-9a-f]{8}$/;
function ponPar(id, g) {
  escribe('p-' + id + '.json', JSON.stringify(g)); PAR.set(id, ficha(g));
  if (PAR.size > MAX_PAR) for (const [k] of [...PAR].sort((a, b) => a[1].t - b[1].t).slice(0, PAR.size - MAX_PAR)) { PAR.delete(k); quita('p-' + k + '.json'); }
}
const lee = f => { try { return JSON.parse(fs.readFileSync(arch(f), 'utf8')); } catch (e) { return null; } };
// alguien quita la partida de su lista; el último la borra
function sinMi(id, uid) { const g = lee('p-' + id + '.json'); if (!g) { PAR.delete(id); return; } const i = g.miembros.indexOf(uid); if (i < 0) return; g.miembros.splice(i, 1); g.nombres.splice(i, 1); if (g.miembros.length) ponPar(id, g); else { PAR.delete(id); quita('p-' + id + '.json'); } }
const sellaPar = (id, g) => cierraB(Buffer.concat([Buffer.from(JSON.stringify({ id, ...ficha(g) }) + '\n'), Buffer.from(g.d, 'base64')])).toString('base64');
function abrePar(s) { const b = abreB(Buffer.from(String(s), 'base64')), i = b.indexOf(10), { id, ...g } = JSON.parse(b.subarray(0, i)); return [id, { ...g, d: b.subarray(i + 1).toString('base64') }]; }

/* ----- lo que pide el juego por internet (mismas palabras que Firebase, para que el juego sea uno solo) ----- */
const leer = (req, max) => new Promise((si, no) => { let n = 0; const L = []; req.on('data', b => { n += b.length; if (n > max) no(mal('TOO_BIG', 413)); else L.push(b); }); req.on('end', () => si(Buffer.concat(L).toString('utf8'))); req.on('error', no); });
const json = s => { try { const o = JSON.parse(s || '{}'); if (o && typeof o === 'object') return o; } catch (e) {} throw mal('INVALID_JSON'); };
let nV = 0; const marca = () => Date.now().toString(36) + '-' + (++nV).toString(36) + crypto.randomBytes(3).toString('hex');
async function papeles(req, col, id) {
  const u = dueño(String(req.headers.authorization || '').replace(/^Bearer /, '')), M = req.method;
  if (col === ':runQuery') { await leer(req, 20000); return [...PAR].filter(([, g]) => g.miembros.includes(u.id)).map(([k, g]) => ({ document: { name: 'partidas/' + k, fields: pasada(g) } })); }
  if (col === 'partidas') { const g = PAR.get(id); if (!g || !g.miembros.includes(u.id)) throw mal('NOT_FOUND', 404); if (M === 'PATCH') await leer(req, 20000); if (M === 'PATCH' || M === 'DELETE') sinMi(id, u.id); return { name: 'partidas/' + id, fields: M === 'GET' ? pasada(g) : {} }; }
  if (col !== 'jugadores') return {}; if (id !== u.id) throw mal('PERMISSION_DENIED', 403); const f = 'j-' + id + '.json', name = 'jugadores/' + id;
  if (M === 'GET') { const d = lee(f); if (!d) throw mal('NOT_FOUND', 404); d.fields.nombre = S(u.n); return { name, ...d }; } if (M === 'DELETE') { quita(f); return {}; } if (M !== 'PATCH') throw mal('NOT_FOUND', 404);
  // la hora la pone el servidor. «viejo» es la hora de un guardado que el servidor había olvidado: así no pasa por más nuevo de lo que es
  const b = json(await leer(req, 1200000)), n = Date.now(), v = Math.trunc(Number(b.viejo)), t = v > 0 && v < n ? v : n, F = b.fields && typeof b.fields === 'object' ? b.fields : {}, d = { fields: { nombre: S(u.n), t: { integerValue: String(t) }, ...(F.z ? { z: F.z } : { d: F.d }) }, updateTime: marca() };
  escribe(f, JSON.stringify(d)); return { name, updateTime: d.updateTime, t };
}
const deDonde = req => String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim().slice(0, 60) || req.socket.remoteAddress || '';
async function http(req, res, u) {
  const fin = (c, o) => { if (res.writableEnded) return; res.writeHead(c, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', ...(c === 413 ? { Connection: 'close' } : {}) }); res.end(JSON.stringify(o)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE', 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Max-Age': '86400' }); return res.end(); }
  try {
    const q = u.slice(5), P = req.method === 'POST'; let m; if (!own) throw mal('NOT_FOUND', 404);
    if (P && (m = /^accounts:(signUp|signInWithPassword|update|delete)$/.exec(q))) return fin(200, await CUENTA[m[1]](json(await leer(req, 20000)), deDonde(req)));
    if (P && q === 'token') { const c = dueño(new URLSearchParams(await leer(req, 20000)).get('refresh_token')), s = sesion(c); return fin(200, { id_token: s.idToken, refresh_token: s.refreshToken, expires_in: s.expiresIn, nombre: c.n, copia: s.copia, ...(s.admin ? { admin: 1 } : {}) }); }
    // un teléfono devuelve la copia de una partida que el servidor había olvidado
    if (P && q === 'partida') { const c = dueño(String(req.headers.authorization || '').replace(/^Bearer /, '')), b = json(await leer(req, 3000000)); let r; try { r = abrePar(b.s); } catch (e) { throw mal('INVALID_COPIA'); } const [id, g] = r, o = PAR.get(id); if (!IDP.test(id) || !g.miembros.includes(c.id)) throw mal('PERMISSION_DENIED', 403); const si = !o || g.t > o.t; if (si) ponPar(id, g); return fin(200, { si }); }
    if ((m = /^partida\/([\w-]{14})$/.exec(q))) { const c = dueño(String(req.headers.authorization || '').replace(/^Bearer /, '')), g = PAR.has(m[1]) && lee('p-' + m[1] + '.json'); if (!g || !g.miembros.includes(c.id)) throw mal('NOT_FOUND', 404); return fin(200, PROPIAS.copia(m[1], g)); }
    if (P && q === 'admin') { const c = dueño(String(req.headers.authorization || '').replace(/^Bearer /, '')), b = json(await leer(req, 100000)); if (c.id !== ADM.id || !Object.hasOwn(ADMIN, b.q)) throw mal('PERMISSION_DENIED', 403); return fin(200, await ADMIN[b.q](b)); }
    // al abrir el juego, un teléfono devuelve las cuentas que se usaron en él, por si el servidor las había olvidado. Dice cuáles no tienen progreso
    if (P && q === 'copias') {
      const ip = deDonde(req), b = json(await leer(req, 5000000)), f = []; if (cuantas('c|' + ip, M10) >= 60) throw mal('TOO_MANY_ATTEMPTS', 429); anota('c|' + ip);
      for (const e of (Array.isArray(b.L) ? b.L : []).slice(0, 6)) { const c = vuelve(abreS(e && e.s, 'c')), t = Math.trunc(Number(e && e.t)); if (!c || lee('j-' + c.id + '.json')) continue; if (typeof e.z === 'string' && e.z.length < 1200000 && t > 0) escribe('j-' + c.id + '.json', JSON.stringify({ fields: { nombre: S(c.n), t: { integerValue: String(Math.min(t, Date.now())) }, z: { bytesValue: e.z } }, updateTime: marca() })); else f.push(c.id); } return fin(200, { f });
    }
    if ((m = /\/documents(?:\/(jugadores|partidas|amigos|perfiles)\/([\w-]{1,128})|(:runQuery))$/.exec(q))) return fin(200, await papeles(req, m[1] || m[3], m[2]));
    throw mal('NOT_FOUND', 404);
  } catch (e) { if (!e.c) console.error('cuentas:', e); fin(e.c || 500, { error: { message: e.c ? e.message : 'ERROR' } }); }
}
if (own) {
  const o = lee('usuarios.json'), a = pon({ id: ADM.id, n: 'Admin', s: ADM.s, h: ADM.h, c: 1, v: 1, r: 1, t: 0 });
  if (o) { for (const x of o.x || []) IDAS.add(x); for (const x of o.a || []) ADX.add(x); for (const [x, L] of o.g || []) REG.set(x, new Map(L.map(g => [g.i, g]))); for (const g of o.gt || []) TOD.set(g.i, g); for (const [x, L] of o.gd || []) RGD.set(x, new Set(L)); for (const [id, n, s, h, c, v, r, t] of o.u || []) if (id === ADM.id) { suelta(a); a.n = n; a.r = r; a.t = t; pon(a); } else pon({ id, n, s, h, c, v, r, t }); }
  try { for (const f of fs.readdirSync(DIR)) { const m = /^p-(.+)\.json$/.exec(f), g = m && IDP.test(m[1]) && lee(f); if (g && Array.isArray(g.miembros)) PAR.set(m[1], ficha(g)); } } catch (e) {}
}
// quién es el dueño de este pase. El servidor de partidas usa lo mismo con Firebase o sin él
const PROPIAS = {
  on: own, own, fijo: !!own && (process.env.CUENTAS_SECRETO || process.env.RENDER_SERVICE_ID || '').length >= 12, config: () => own ? { own: 1 } : {}, http, cierra: () => { if (gT) graba(); }, total: () => U.size - 1, gancho: o => { GAN = o; }, falta: id => own && !fs.existsSync(arch('j-' + id + '.json')), nombre: id => { const u = U.get(id); return u ? u.n : ''; },
  esAdm: id => id === ADM.id, regalos, recibido,
  verificar: async tk => { const u = vuelve(abreS(tk, 's')); if (!u) throw Error('pase no válido'); return { uid: u.id, exp: Date.now() + 30 * 86400000, n: u.n }; },
  copia: (id, o) => ({ id, c: o.codigo, h: o.t, s: sellaPar(id, o) }), guardar: async (id, o) => { ponPar(id, o); return PROPIAS.copia(id, o); },
  abrir: async (id, tk) => { const u = vuelve(abreS(tk, 's')), g = u && lee('p-' + id + '.json'); if (!g) throw Object.assign(Error('no está'), { http: 404 }); if (!g.miembros.includes(u.id)) throw Object.assign(Error('no es suya'), { http: 403 }); return { id, ...g }; },
  buscar: async (code, uid) => { const e = [...PAR].filter(([, g]) => g.codigo === code && g.miembros.includes(uid)).sort((a, b) => b[1].t - a[1].t)[0]; return e ? { id: e[0], ...e[1] } : null; }
};
module.exports = on ? { on, config, verificar, guardar, abrir, buscar, guardarAmigo, miLista, quienes, fichas } : PROPIAS;
