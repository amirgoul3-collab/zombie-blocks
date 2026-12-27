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
const olvida = id => { const u = U.get(id); if (id === ADM.id) return; if (u) { suelta(u); U.delete(id); } REG.delete(id); sinRep(id); IDAS.add(id); ADX.add(id); quita('j-' + id + '.json'); };
let gT = null; const graba = () => { clearTimeout(gT); gT = null; try { escribe('usuarios.json', JSON.stringify({ u: [...U.values()].map(u => [u.id, u.n, u.s, u.h, u.c, u.v, u.r, u.t]), x: [...IDAS].slice(-2000), a: [...ADX].slice(-2000), g: [...REG].map(([u, M]) => [u, [...M.values()]]), gt: [...TOD.values()].filter(g => Date.now() - g.t < SEM), gd: [...RGD].slice(-1500).map(([i, S]) => [i, [...S]]), k: [...COM].slice(-5000), r: REP, m: [...MUD].filter(e => e[1] > Date.now()) })); } catch (e) { console.error('no se pudieron guardar las cuentas:', e.message); } }, pronto = () => { if (!gT) gT = setTimeout(graba, 1500); };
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
/* palabras que no se permiten en el chat ni en los nombres. Se comparan palabras enteras, sin tildes y con los trucos de
   siempre deshechos (h1j0, puuuta): así «computadora» o «Zorro» no se tapan por accidente */
const FEAS = new Set('puta puto pvta pvto hvta mierda mierdas putita putito putas putos putisima hijueputa hijueputas hijoputa hijaputa jueputa hpta hdp ctm csm malparido malparida malnacido malnacida gonorrea pirobo piroba maricon marica maricas maricones mariquita joto culero culera verga vergota pene vagina conchetumare conchadetumadre pendejo pendeja cabron cabrona chingar chinga chingada chingatumadre follar follame mamahuevo mamaguevo mamaverga mamalo ramera prostituta porno pornografia sexo desnuda desnudo tetas culo culos nalgas violar violador pedofilo pederasta nazi hitler sudaca retrasado mongolico suicidate fuck fucker fucking motherfucker shit bitch bitches cunt dick cock pussy whore slut nigger nigga faggot fag rape rapist porn sex nude nudes tits kys retard'.split(' '));
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's' }, junta = w => w.replace(/(.)\1+/g, '$1'), FEA2 = new Set([...FEAS].map(junta));
const base1 = w => w.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''), feaP = w => { const b = base1(w); return /[a-z]/.test(b) && [b.replace(/[0134579@$]/g, c => LEET[c] || c), b.replace(/[^a-z]/g, '')].some(q => q.length > 1 && (FEAS.has(q) || q.length > 3 && FEA2.has(junta(q)))); };
const filtra = t => String(t).replace(/[\p{L}\p{N}@$]+/gu, w => feaP(w) ? w[0] + '*'.repeat(Math.min(12, w.length - 1)) : w), feo = t => filtra(t) !== String(t) || feaP(String(t).replace(/[^\p{L}\p{N}@$]/gu, ''));
const nombreOk = n => { const q = limpio(n); if (igual(q).length < 2) throw mal('NOMBRE'); if (feo(q)) throw mal('FEO'); return q; };
/* Cuenta fija para quien revisa la app en Google Play: en Render, variable CUENTA_REVISOR = nombre:clave. Existe siempre, aunque
   el servidor haya olvidado las cuentas o la hayan borrado, y nadie más puede registrar ese nombre */
const REV = (() => { const m = /^\s*([^:]+?)\s*:\s*(\S.{4,190}\S)\s*$/.exec(String(process.env.CUENTA_REVISOR || '')), n = m && limpio(m[1]), k = n && igual(n); if (!own || !k || k.length < 2 || RESERV.has(k) || k === 'admin') return null; RESERV.add(k); return { n, k, c: m[2].normalize('NFC'), id: sha('rev|' + LLAVE.toString('hex') + '|' + k).slice(0, 30) }; })();
async function revisor() {
  const u = U.get(REV.id), bien = u && await esClave(u, REV.c); if (!u && NOM.has(REV.k) || bien && igual(u.n) === REV.k) return;
  if (u && igual(u.n) !== REV.k) { suelta(u); u.n = REV.n; u.r++; pon(u); }
  if (!bien) { const s = crypto.randomBytes(16).toString('hex'), h = await huella(REV.c, s); if (u) { u.s = s; u.h = h; u.v++; u.r++; } else if (!U.has(REV.id)) { IDAS.delete(REV.id); pon({ id: REV.id, n: REV.n, s, h, c: Date.now(), v: 1, r: 1, t: Date.now() }); } }
  graba();
}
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
    if (REV && k === REV.k && sha(String(b.password || '').normalize('NFC')) === sha(REV.c)) await revisor();
    let u = U.get(NOM.get(k)), v = !!u; if (u && await esClave(u, b.password || '')) { if (u.id === ADM.id) u.p = await huella(b.password, 'p|' + u.s); u.t = Date.now(); pronto(); return sesion(u); }
    if (q && igual(q.n) === k && !IDAS.has(q.id) && !(u && u.id === q.id)) { v = true; if (await esClave(q, b.password || '')) { u = vuelve(q); if (u) return sesion(u); } }
    anota(a); anota('f|' + k); anota('i|' + ip); throw mal(v ? 'INVALID_LOGIN_CREDENTIALS' : 'NO_ESTA');
  },
  // cambiar el nombre o la clave. Con clave nueva se cierran las sesiones de los otros aparatos
  async update(b) {
    const u = dueño(b.idToken); if (b.displayName !== undefined) { const n = nombreOk(b.displayName), o = NOM.get(igual(n)); if (o && o !== u.id || RESERV.has(igual(n))) throw mal('EMAIL_EXISTS'); suelta(u); u.n = n; NOM.set(igual(n), u.id); u.r++; }
    if (b.password !== undefined) { if (u.id === ADM.id) throw mal('ADMIN_FIJA'); claveOk(b.password); const s = crypto.randomBytes(16).toString('hex'), h = await huella(b.password, s); u.s = s; u.h = h; u.v++; u.r++; } graba(); return sesion(u);
  },
  delete(b) { const u = dueño(b.idToken); if (u.id === ADM.id) throw mal('ADMIN_FIJA'); suelta(u); U.delete(u.id); REG.delete(u.id); sinRep(u.id); IDAS.add(u.id); quita('j-' + u.id + '.json'); for (const [id, g] of [...PAR]) if (g.miembros.includes(u.id)) sinMi(id, u.id); graba(); return {}; }
};

/* ----- lo que puede hacer el administrador: ver quién está registrado, dar una clave nueva, sacar de la partida, borrar, mandar regalos y entrar a las partidas en curso ----- */
let GAN = { ver: () => ({}), estado: () => ({}), sacar: () => 0, regalo: () => 0, partidas: () => ({ P: [], E: [], S: [] }) };
const PAL = ['lobo', 'gato', 'tigre', 'puma', 'oso', 'zorro', 'sol', 'luna', 'rayo', 'trueno', 'fuego', 'nieve', 'roca', 'rio', 'mar', 'bosque', 'cielo', 'nube', 'panda', 'mango', 'limon', 'cacao', 'coco', 'maiz', 'barco', 'tren', 'cohete', 'robot', 'pirata', 'ninja', 'torre', 'castillo'], pal = () => PAL[crypto.randomInt(PAL.length)];
const quien = b => { const u = U.get(String(b.id)); if (!u || u.id === ADM.id) throw mal('USER_GONE'); return u; };
const ADMIN = {
  lista: () => ({ L: [...U.values()].filter(u => u.id !== ADM.id).map(u => ({ id: u.id, n: u.n, t: u.t, ...(REG.has(u.id) ? { g: REG.get(u.id).size } : {}), ...GAN.ver(u.id) })).sort((a, b) => (b.s > 0) - (a.s > 0) || b.t - a.t).slice(0, 300), total: U.size - 1, rep: REP.length, ...GAN.estado() }),
  async clave(b) { const u = quien(b), clave = pal() + '-' + pal() + '-' + crypto.randomInt(100, 1000), s = crypto.randomBytes(16).toString('hex'); u.h = await huella(clave, s); u.s = s; u.v++; u.r++; graba(); return { clave, n: u.n }; },
  sacar: b => ({ si: GAN.sacar(quien(b).id) }),
  partidas: () => GAN.partidas(),
  // lo que reportaron los jugadores: revisarlo, silenciar un día a quien molesta (o quitarle el silencio) y descartarlo
  reportes: () => ({ R: REP.map(e => ({ i: e.i, m: e.m, s: e.s, t: e.t, de: { id: e.de, n: nomDe(e.de) }, a: { id: e.a, n: nomDe(e.a) }, mu: mudo(e.a) ? MUD.get(e.a) : 0 })) }),
  callar(b) { const u = quien(b); if (mudo(u.id)) MUD.delete(u.id); else MUD.set(u.id, Date.now() + 86400000); graba(); return { n: u.n, mu: mudo(u.id) ? 1 : 0 }; },
  productos: b => b.id === 'crear' ? TDC || (TDC = productos(1).finally(() => { TDC = null; })) : productos(0),
  visto(b) { const k = REP.findIndex(e => e.i === b.id); if (k >= 0) REP.splice(k, 1); graba(); return {}; },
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

/* ----- reportes: quién, a quién, por qué y lo último que escribió esa persona. Los lee el administrador en su panel ----- */
const REP = [], MUD = new Map(), nomDe = id => { const u = U.get(id); return u ? u.n : '(borrada)'; }, mudo = id => MUD.get(id) > Date.now(), sinRep = id => { MUD.delete(id); for (let k = REP.length; k--;) if (REP[k].a === id || REP[k].de === id) REP.splice(k, 1); for (const c of COM.values()) c.u = c.u.filter(q => q !== id); };
function reporta(de, a, m, s) {
  if (de === a || a === ADM.id || !U.has(a) || !U.has(de)) return false; const o = REP.find(e => e.de === de && e.a === a && Date.now() - e.t < HORA); if (o) { o.m = m; o.s = s; pronto(); return true; }
  if (cuantas('p|' + de, HORA) >= 12) return false; anota('p|' + de); REP.unshift({ i: crypto.randomBytes(6).toString('hex'), de, a, m, s, t: Date.now() }); if (REP.length > 200) REP.length = 200; pronto(); return true;
}

/* ----- tienda con dinero real -----
   El cobro lo hace Google Play dentro de la app: por aquí no pasa ninguna tarjeta. El teléfono manda el recibo de la compra
   y el servidor le pregunta a Google si es de verdad antes de entregar nada. Se enciende con la variable GOOGLE_PLAY_CLAVE:
   el archivo JSON de la «cuenta de servicio» de Google, pegado entero. Sin ella la tienda dice PRÓXIMAMENTE y no cobra.
   Cada tienda es un cobrador de la lista COBRA: para la versión de Windows se añade ahí el de Microsoft y lo demás no cambia. */
// qué vende: nombre y descripción que ve Google, dólares y qué entrega (el número de cada personaje y de cada arma es el del juego)
const TDT = { pase_batalla: ['Pase de batalla', '50 premios para la semana en curso: armas, monedas del juego, objetos y más.', 7, { t: 'pas' }] };
for (const [c, id, n, d] of [[0, 'medico', 'Médico', 'Se cura solo y ayuda a todo el equipo.'], [1, 'tirador', 'Tirador', 'Más daño con todas las armas y balas que atraviesan.'], [2, 'mecanico', 'Mecánico', 'Recarga y repara rápido, y llega en su moto.'], [3, 'cuchilla', 'Experto en cuchillas', 'Se lanza sobre los zombis y se cura al vencerlos.'], [4, 'defensor', 'Defensor', 'Levanta un campo de fuerza para todo el equipo.'], [5, 'torretas', 'Experto en torretas', 'Pone hasta dos torretas que disparan solas.'], [6, 'abuelita', 'Abuelita', 'Parece inofensiva, hasta que lanza la chancla.']])
  TDT['pj_' + id] = ['Personaje: ' + n, 'Personaje para siempre. ' + d, 5, { t: 'pj', c }];
for (const [w, id, n, d] of [[0, 'aguila_dorada', 'Águila Dorada', 'Pistola legendaria'], [1, 'juicio', 'Juicio', 'Revólver legendario'], [2, 'tormenta', 'Tormenta', 'Subfusil legendario'], [3, 'aurora', 'Aurora', 'Rifle legendario'], [4, 'trueno', 'Trueno', 'Escopeta legendaria'], [6, 'ojo_de_halcon', 'Ojo de Halcón', 'Rifle de francotirador legendario'], [12, 'cuervo_negro', 'Cuervo Negro', 'Ballesta legendaria'], [13, 'fin_del_mundo', 'Fin del Mundo', 'Lanzagranadas legendario'], [14, 'aliento_de_dragon', 'Aliento de Dragón', 'Lanzallamas legendario'], [5, 'colmillo', 'Colmillo', 'Cuchillo legendario'], [9, 'segador', 'Segador', 'Machete legendario'], [10, 'verdugo', 'Verdugo', 'Hacha legendaria'], [11, 'luna_roja', 'Luna Roja', 'Katana legendaria']])
  TDT['arma_' + id] = ['Arma: ' + n, d + ' para siempre. Sale contigo en cada partida nueva.', 20, { t: 'gun', w, q: 4 }];
const TD = Object.fromEntries(Object.entries(TDT).map(([p, v]) => [p, v[3]]));
const PAQ = /^[a-z]\w*(\.[a-z]\w*)+$/.test(clean(process.env.APP_PAQUETE)) ? clean(process.env.APP_PAQUETE) : 'com.zombieblocks.supervivencia';
const GP = !own ? null : (() => {
  let t = String(process.env.GOOGLE_PLAY_CLAVE || '').trim(); if (!t) return null;
  try { // vale el JSON tal cual o en base64, aunque al pegarlo desde el teléfono se hayan colado saltos de línea
    if (t[0] !== '{') t = Buffer.from(t, 'base64').toString('utf8'); const o = JSON.parse(t.replace(/[\r\n]+/g, '')), b = String(o.private_key).replace(/-----[^-]+-----|\\n|\s/g, '');
    if (!/^[^@\s]+@[^@\s]+$/.test(o.client_email)) throw 0; return { k: crypto.createPrivateKey({ key: Buffer.from(b, 'base64'), format: 'der', type: 'pkcs8' }), de: o.client_email, id: o.private_key_id };
  } catch (e) { console.error('Tienda apagada: GOOGLE_PLAY_CLAVE no es el archivo JSON completo de la cuenta de servicio de Google'); return null; }
})();
const GPX = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(process.env.GOOGLE_PLAY_PRUEBA || '') ? process.env.GOOGLE_PLAY_PRUEBA : ''; // solo para pruebas en esta misma máquina
const GP_APP = (GPX || 'https://androidpublisher.googleapis.com') + '/androidpublisher/v3/applications/' + PAQ, GP_API = GP_APP + '/purchases/products/'; let gpT = '', gpE = 0, gpP = null;
// pase de una hora para hablar con Google: se pide firmando con la clave de la cuenta de servicio
function gpPase(otro) {
  if (!otro && gpT && Date.now() < gpE) return Promise.resolve(gpT); if (gpP) return gpP;
  const B = o => Buffer.from(JSON.stringify(o)).toString('base64url'), s = Math.floor(Date.now() / 1000), a = B({ alg: 'RS256', typ: 'JWT', ...(GP.id ? { kid: GP.id } : {}) }) + '.' + B({ iss: GP.de, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: 'https://oauth2.googleapis.com/token', iat: s - 30, exp: s + 3500 });
  return gpP = (async () => {
    try {
      const r = await fetch(GPX ? GPX + '/token' : 'https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: a + '.' + crypto.sign('RSA-SHA256', Buffer.from(a), GP.k).toString('base64url') }), signal: AbortSignal.timeout(12000) }), j = await r.json().catch(() => ({}));
      if (!r.ok || !j.access_token) { if (r.status < 500) { console.error('Tienda: Google no aceptó la clave de la cuenta de servicio:', String(j.error_description || j.error || r.status).slice(0, 200)); throw mal('TIENDA_MAL', 503); } throw mal('LUEGO', 503); }
      gpT = j.access_token; gpE = Date.now() + Math.max(60, (+j.expires_in || 3600) - 120) * 1000; return gpT;
    } finally { gpP = null; }
  })();
}
async function gpPide(p, t, q = '', body) {
  for (let z = 0; ; z++) {
    let r, x = ''; try { const tk = await gpPase(z > 0); r = await fetch(GP_API + p + '/tokens/' + encodeURIComponent(t) + q, { method: q ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + tk, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(12000) }); x = await r.text(); } catch (e) { throw e.c ? e : mal('LUEGO', 503); }
    if (r.ok) { try { return q ? {} : JSON.parse(x); } catch (e) { throw mal('LUEGO', 503); } } if (r.status === 401 && !z) continue; x = x.replace(/\s+/g, ' ').slice(0, 300);
    if (r.status === 401 || r.status === 403 || /package name|applicationNotFound/i.test(x)) { console.error('Tienda: Google no dio permiso. Revisa que la cuenta de servicio esté invitada en Play Console y que la app sea ' + PAQ + ':', x); throw mal('TIENDA_MAL', 503); }
    throw r.status >= 500 || r.status === 429 ? mal('LUEGO', 503) : mal('COMPRA_NO', 409);
  }
}
const COBRA = { play: GP && {
  // ¿está pagada?, ¿sigue esperando el pago?, ¿ya se gastó?, ¿Google ya sabe que se entregó? y de qué cuenta del juego es
  async ver(p, t) { const o = await gpPide(p, t), e = Math.trunc(Number(o.purchaseState)) || 0; return { paga: +o.purchaseTimeMillis > 0 && e === 0 && (!o.productId || o.productId === p), espera: e === 2, uso: +o.consumptionState === 1, visto: +o.acknowledgementState === 1, de: String(o.obfuscatedExternalAccountId || '') }; },
  visto: (p, t) => gpPide(p, t, ':acknowledge', {}), gasta: (p, t) => gpPide(p, t, ':consume')
} };
/* ----- los productos en Play Console: el administrador los crea desde su panel, sin escribirlos uno por uno -----
   Crea los que falten y enciende los que quedaron apagados. Los que ya existen no se tocan: ni su nombre ni su precio. */
async function gpApi(p, body) {
  for (let z = 0; ; z++) {
    let r, x = '', o = null; try { const tk = await gpPase(z > 0); r = await fetch(GP_APP + p, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + tk, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) }); x = await r.text(); } catch (e) { throw e.c ? e : mal('LUEGO', 503); }
    if (r.status === 401 && !z) continue; try { o = JSON.parse(x); } catch (e) {} if (r.ok) return o || {};
    const g = String(o && o.error && o.error.message || x).replace(/[<>\s]+/g, ' ').trim().slice(0, 260); console.error('Productos: Google respondió ' + r.status + ' a ' + p.split('?')[0] + ':', g); throw Object.assign(mal('GOOGLE', 502), { g, s: r.status });
  }
}
let TDC = null; // una creación a la vez
async function productos(crear) {
  if (!COBRA.play) return { no: process.env.GOOGLE_PLAY_CLAVE ? 'mala' : 'clave' }; const L = Object.entries(TDT).map(([p, [n, , u]]) => ({ p, n, u, e: 'falta' })), Q = new Map(L.map(q => [q.p, q])); let no = '', m = '';
  const ve = e => { if (e.c === 'TIENDA_MAL') { no = 'mala'; return; } if (!e.s) throw e; if (!no) { no = e.s === 401 || e.s === 403 ? 'permiso' : e.s === 404 || /package name|application.{0,20}not/i.test(e.g) ? 'app' : 'google'; m = e.g; } }, fin = () => ({ L: L.map(({ o, ...q }) => q), ...(no ? { no, m } : {}) });
  try { let k = ''; do { const r = await gpApi('/oneTimeProducts?pageSize=200' + (k ? '&pageToken=' + encodeURIComponent(k) : '')); for (const o of r.oneTimeProducts || []) { const q = Q.get(o.productId), O = o.purchaseOptions || []; if (!q) continue; q.e = O.some(v => v.state === 'ACTIVE') ? 'listo' : 'apagado'; q.o = (O.find(v => v.buyOption) || O[0] || {}).purchaseOptionId; } k = r.nextPageToken || ''; } while (k); } catch (e) { ve(e); return fin(); }
  if (!crear) return fin();
  for (const u of new Set(L.filter(q => q.e === 'falta').map(q => q.u))) { // un grupo por precio: Google dice cuánto es en la moneda de cada país, con sus impuestos
    const G = L.filter(q => q.e === 'falta' && q.u === u), usd = { currencyCode: 'USD', units: String(u) };
    try {
      const c = await gpApi('/pricing:convertRegionPrices', { price: usd }), o = c.convertedOtherRegionsPrice, version = c.regionVersion && c.regionVersion.version;
      const P = Object.entries(c.convertedRegionPrices || {}).filter(([, r]) => r && r.price).map(([k, r]) => ({ regionCode: r.regionCode || k, price: k === 'US' ? usd : r.price, availability: 'AVAILABLE' }));
      const manda = I => gpApi('/oneTimeProducts:batchUpdate', { requests: G.map(q => ({ allowMissing: true, updateMask: 'listings,purchaseOptions', regionsVersion: { version }, oneTimeProduct: { packageName: PAQ, productId: q.p, listings: I.map(languageCode => ({ languageCode, title: q.n, description: TDT[q.p][1] })), purchaseOptions: [{ purchaseOptionId: 'comprar', buyOption: { legacyCompatible: true }, regionalPricingAndAvailabilityConfigs: P, ...(o && o.usdPrice && o.eurPrice ? { newRegionsConfig: { usdPrice: o.usdPrice, eurPrice: o.eurPrice, availability: 'AVAILABLE' } } : {}) }] } })) });
      try { await manda(['es-419']); } catch (e) { if (e.s !== 400) throw e; await manda(['es-419', 'es-ES', 'es-US', 'en-US']); } // la app pudo quedar creada en otro idioma
      for (const q of G) { q.e = 'apagado'; q.o = 'comprar'; q.nu = 1; }
    } catch (e) { ve(e); if (no === 'permiso' || no === 'app') return fin(); }
  }
  const A = L.filter(q => q.e === 'apagado' && q.o); if (A.length) try { await gpApi('/oneTimeProducts/-/purchaseOptions:batchUpdateStates', { requests: A.map(q => ({ activatePurchaseOptionRequest: { packageName: PAQ, productId: q.p, purchaseOptionId: q.o } })) }); for (const q of A) q.e = 'listo'; } catch (e) { ve(e); }
  return fin();
}
// COM: compras ya entregadas (id → producto, cuentas que la tienen y cuándo). El id sale del recibo: la misma compra siempre es el mismo regalo
const COM = new Map(), marcaC = uid => sha('zombie-blocks|compra|' + uid).slice(0, 32);
async function comprar(u, b) {
  const p = String(b.p), t = String(b.t || ''), k = String(b.v || 'play'), q = Object.hasOwn(TD, p) ? TD[p] : null, C = Object.hasOwn(COBRA, k) && COBRA[k]; if (!C) throw mal('TIENDA_NO', 503);
  if (!q || !/^[\w.-]{16,2000}$/.test(t)) throw mal('COMPRA_NO', 409); if (cuantas('t|' + u.id, M10) >= 60) throw mal('TOO_MANY_ATTEMPTS', 429); anota('t|' + u.id);
  const i = 'gc' + sha(k + '|' + t).slice(0, 22), o = await C.ver(p, t), c = COM.get(i) || { p, u: [], t: Date.now() }, ya = c.u.includes(u.id), mia = o.de ? o.de === marcaC(u.id) : ya || !c.u.length; if (o.espera) throw mal('COMPRA_ESPERA', 409); if (!o.paga) throw mal('COMPRA_NO', 409); let pte = 0;
  if (q.t === 'pas') { // el pase se gasta: es de la cuenta que lo pagó. Cuando su teléfono avisa que ya lo guardó (fin), se cierra en Google y se puede volver a comprar otra semana
    if (!mia) throw mal('COMPRA_OTRA', 409); if (b.fin) { if (!o.uso) await C.gasta(p, t); return { fin: 1 }; } if (o.uso && !ya) throw mal('COMPRA_USADA', 409);
  } else { // un personaje o un arma es para siempre: se recupera en otro teléfono, y vale hasta en tres cuentas de la misma persona
    if (!ya && !mia && c.u.length >= 3) throw mal('COMPRA_MAX', 409); if (!o.visto) try { await C.visto(p, t); } catch (e) { pte = 1; }
  }
  if (!ya) { c.u.push(u.id); COM.set(i, c); graba(); } return { i, k: 'c', L: [{ ...q }], ...(ya ? { ya } : {}), ...(pte ? { pte } : {}) };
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
    if (q === 'tienda') { const v = Object.keys(COBRA).filter(k => COBRA[k]); return fin(200, { on: v.length ? 1 : 0, v, q: PAQ }); }
    if (P && q === 'compra') { const c = dueño(String(req.headers.authorization || '').replace(/^Bearer /, '')); return fin(200, await comprar(c, json(await leer(req, 20000)))); }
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
  if (o) { for (const x of o.x || []) IDAS.add(x); for (const x of o.a || []) ADX.add(x); for (const [x, L] of o.g || []) REG.set(x, new Map(L.map(g => [g.i, g]))); for (const g of o.gt || []) TOD.set(g.i, g); for (const [x, L] of o.gd || []) RGD.set(x, new Set(L)); for (const [i, c] of o.k || []) COM.set(i, c); REP.push(...(o.r || [])); for (const [x, t] of o.m || []) MUD.set(x, t); for (const [id, n, s, h, c, v, r, t] of o.u || []) if (id === ADM.id) { suelta(a); a.n = n; a.r = r; a.t = t; pon(a); } else pon({ id, n, s, h, c, v, r, t }); }
  try { for (const f of fs.readdirSync(DIR)) { const m = /^p-(.+)\.json$/.exec(f), g = m && IDP.test(m[1]) && lee(f); if (g && Array.isArray(g.miembros)) PAR.set(m[1], ficha(g)); } } catch (e) {}
}
// quién es el dueño de este pase. El servidor de partidas usa lo mismo con Firebase o sin él
const PROPIAS = {
  on: own, own, fijo: !!own && (process.env.CUENTAS_SECRETO || process.env.RENDER_SERVICE_ID || '').length >= 12, config: () => own ? { own: 1, td: COBRA.play ? 1 : 0, pq: PAQ } : {}, http, paquete: PAQ, tienda: () => COBRA.play ? 'lista' : 'sin conectar con Google Play', filtra, mudo, reporta, cierra: () => { if (gT) graba(); }, total: () => U.size - 1, gancho: o => { GAN = o; }, falta: id => own && !fs.existsSync(arch('j-' + id + '.json')), nombre: id => { const u = U.get(id); return u ? u.n : ''; },
  esAdm: id => id === ADM.id, conRevisor: !!REV, regalos, recibido,
  verificar: async tk => { const u = vuelve(abreS(tk, 's')); if (!u) throw Error('pase no válido'); return { uid: u.id, exp: Date.now() + 30 * 86400000, n: u.n }; },
  copia: (id, o) => ({ id, c: o.codigo, h: o.t, s: sellaPar(id, o) }), guardar: async (id, o) => { ponPar(id, o); return PROPIAS.copia(id, o); },
  abrir: async (id, tk) => { const u = vuelve(abreS(tk, 's')), g = u && lee('p-' + id + '.json'); if (!g) throw Object.assign(Error('no está'), { http: 404 }); if (!g.miembros.includes(u.id)) throw Object.assign(Error('no es suya'), { http: 403 }); return { id, ...g }; },
  buscar: async (code, uid) => { const e = [...PAR].filter(([, g]) => g.codigo === code && g.miembros.includes(uid)).sort((a, b) => b[1].t - a[1].t)[0]; return e ? { id: e[0], ...e[1] } : null; }
};
module.exports = on ? { on, config, verificar, guardar, abrir, buscar, guardarAmigo, miLista, quienes, fichas } : PROPIAS;
