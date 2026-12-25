'use strict';
/* Cuentas de jugador (Firebase, plan gratis). El servidor solo comprueba quién es cada quien y guarda las
   partidas en línea con el permiso del propio jugador. Nunca recibe ni guarda claves.
   Se activa con un archivo cuentas.json junto a este, con { "apiKey": "AIza...", "projectId": "mi-proyecto" },
   o con las variables FIREBASE_API_KEY y FIREBASE_PROJECT_ID. Sin eso, el juego funciona como siempre, sin cuentas. */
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
module.exports = { on, config, verificar, guardar, abrir, buscar };
