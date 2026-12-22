'use strict';
/* El mundo de una sala. Cada sala tiene uno solo, en su propio hilo, y ejecuta el mismo código del
   juego (index.html) sin pantalla: zombis, jefes, hordas, animales, saqueadores, reloj y daño a las
   bases. Los navegadores nunca generan nada de esto: solo reciben el resultado y piden acciones. */
const { parentPort, workerData } = require('worker_threads'), fs = require('fs'), path = require('path');
const noop = () => {}, post = m => parentPort.postMessage(m);

/* ----- una pantalla de mentira: el juego cree que dibuja, pero no se dibuja nada ----- */
const grad = { addColorStop: noop };
const ctx2d = new Proxy({ createLinearGradient: () => grad, createRadialGradient: () => grad, createPattern: () => null, measureText: () => ({ width: 10 }),
  getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }), createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }) },
  { get: (o, k) => k in o ? o[k] : noop, set: () => true });
const RECT = { left: 0, top: 0, width: 10, height: 10, right: 10, bottom: 10 };
function mkEl(tag) {
  const style = new Proxy({ setProperty: noop, removeProperty: noop }, { get: (o, k) => k in o ? o[k] : '', set: (o, k, v) => (o[k] = v, true) });
  const base = { tagName: String(tag || 'div').toUpperCase(), style, dataset: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, children: [], childNodes: [], width: 300, height: 150, value: '', textContent: '', innerHTML: '', checked: false,
    clientWidth: 800, clientHeight: 400, offsetWidth: 10, offsetHeight: 10, scrollTop: 0, firstChild: null, lastChild: null, parentNode: null, parentElement: null,
    addEventListener: noop, removeEventListener: noop, appendChild: x => x, append: noop, prepend: noop, removeChild: noop, remove: noop, insertBefore: noop, setAttribute: noop, getAttribute: () => null, removeAttribute: noop,
    focus: noop, blur: noop, click: noop, setPointerCapture: noop, closest: () => null, querySelector: () => mkEl(), querySelectorAll: () => [], getBoundingClientRect: () => RECT, getContext: () => ctx2d, toDataURL: () => '', contains: () => false, insertAdjacentHTML: noop };
  return base;
}
const store = () => { const o = {}; return new Proxy({ getItem: k => o[k] === undefined ? null : o[k], setItem: (k, v) => { o[k] = String(v); }, removeItem: k => { delete o[k]; } }, { get: (t, k) => k in t ? t[k] : o[k], set: (t, k, v) => (o[k] = String(v), true), deleteProperty: (t, k) => delete o[k] }); };

function load(page, seed, send) {
  const html = fs.readFileSync(page, 'utf8');
  const src = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).sort((a, b) => b.length - a.length)[0];
  if (!src || !src.includes('__ZBSIM')) throw new Error('index.html no corresponde a este servidor: sube la carpeta «servidor» completa');
  const mod = { exports: {} }, warn = console.warn; console.warn = noop;
  new Function('module', 'exports', 'define', fs.readFileSync(path.join(__dirname, 'three.min.js'), 'utf8')).call({}, mod, mod.exports, undefined); console.warn = warn;
  const THREE = Object.assign({}, mod.exports);
  // el motor 3D gasta números de la semilla al crear cada objeto (4 por identificador): aquí se gastan
  // exactamente los mismos para que el mapa del servidor sea idéntico al de los navegadores
  const burn = n => { for (let i = 0; i < n * 4; i++) Math.random(); };
  // identificadores que crean el dibujante y el mapa de reflejos de three.js r160 (medidos)
  THREE.WebGLRenderer = function () { burn(9); return { domElement: mkEl('canvas'), shadowMap: {}, info: { render: {}, memory: {}, programs: [] }, capabilities: { getMaxAnisotropy: () => 1, isWebGL2: true }, setSize: noop, setPixelRatio: noop, getPixelRatio: () => 1, render: noop, compile: noop, setClearColor: noop, getContext: () => null, dispose: noop, setRenderTarget: noop, clear: noop, initTexture: noop }; };
  THREE.PMREMGenerator = function () { burn(2); return { fromScene: () => { burn(42); return { texture: null }; }, fromEquirectangular: () => ({ texture: null }), compileEquirectangularShader: noop, dispose: noop }; };
  // las formas repetidas se comparten: el servidor no dibuja y así cada sala gasta mucha menos memoria
  let shapes = new Map();
  for (const n of ['BoxGeometry', 'SphereGeometry', 'CylinderGeometry', 'ConeGeometry', 'TorusGeometry', 'PlaneGeometry', 'RingGeometry', 'CircleGeometry', 'DodecahedronGeometry', 'IcosahedronGeometry']) {
    const C = THREE[n]; if (C) THREE[n] = new Proxy(C, { construct(T, args) { if (args.length > 6 && n !== 'CylinderGeometry') return Reflect.construct(T, args); const k = n + args.join(); let g = shapes.get(k); if (g) burn(1); else { if (shapes.size > 400) shapes.clear(); shapes.set(k, g = Reflect.construct(T, args)); } return g; } });
  }
  // las mallas grandes ya unidas solo sirven para dibujar: no se guardan
  const set = THREE.BufferGeometry.prototype.setAttribute, tiny = new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0], 3);
  THREE.BufferGeometry.prototype.setAttribute = function (n, a) { return set.call(this, n, this.type === 'BufferGeometry' && a && a.count > 600 ? tiny : a); };
  const els = {}, localStorage = store(), sessionStorage = store(); sessionStorage.zbMpBoot = JSON.stringify({ seed });
  const document = { getElementById: i => els[i] || (els[i] = mkEl()), createElement: mkEl, createElementNS: (n, t) => mkEl(t), querySelector: () => mkEl(), querySelectorAll: () => Array.from({ length: 12 }, () => mkEl()), addEventListener: noop, removeEventListener: noop,
    body: mkEl('body'), head: mkEl('head'), documentElement: mkEl('html'), hidden: false, visibilityState: 'visible', fonts: { ready: Promise.resolve() }, exitPointerLock: noop, pointerLockElement: null, fullscreenElement: null, write: noop };
  let api = null;
  const G = { document, THREE, localStorage, sessionStorage, navigator: { userAgent: 'servidor', maxTouchPoints: 0, vibrate: noop, getGamepads: () => [] },
    location: { protocol: 'http:', host: 'mundo', hostname: 'mundo', href: 'http://mundo/', search: '', hash: '', reload: noop }, innerWidth: 800, innerHeight: 400, devicePixelRatio: 1,
    addEventListener: noop, removeEventListener: noop, dispatchEvent: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, setInterval: () => 0, setTimeout: () => 0, clearTimeout: noop, clearInterval: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, addListener: noop }), screen: {}, WebSocket: function () {}, alert: noop, confirm: () => false, prompt: () => null, Image: function () { return mkEl('img'); },
    getComputedStyle: () => ({ getPropertyValue: () => '' }), getSelection: () => null };
  const window = { ...G, performance, name: '', __ZBSIM: { send, ready: a => { api = a; } } }; window.window = window.self = window;
  const K = Object.keys(G); new Function('window', ...K, src + '\n//# sourceURL=mundo-de-la-sala.js').call(window, window, ...K.map(k => G[k]));
  if (!api) throw new Error('el juego no arrancó en el servidor');
  shapes = new Map();
  return api;
}

// limpieza de memoria al terminar de crear el mundo
let gc = noop; try { require('v8').setFlagsFromString('--expose-gc'); gc = require('vm').runInNewContext('gc') || noop; } catch (e) {}
let api, on = false, last = performance.now(), errs = 0, cost = 0, stop = false;
const oops = (n, e) => { errs++; if (errs < 8 || errs % 200 === 0) console.error('mundo:', n, e && e.stack || e); if (errs > 2000) throw e; };
const t0 = performance.now(); api = load(workerData.page, workerData.seed, post); post({ c: 'ready', sig: api.sig(), ms: Math.round(performance.now() - t0) });
parentPort.on('message', m => {
  if (m.c === 'init') { api.start(m); on = true; last = performance.now(); setTimeout(() => { try { gc(); } catch (e) {} }, 200); return; }
  if (m.c === 'snap') return post({ c: 'snap', snap: on ? api.snap() : null, end: m.end });
  if (on) try { api.msg(m); } catch (e) { oops(m.t, e); }
});
// 20 pasos por segundo; si el servidor va justo, recupera hasta 1/4 de segundo sin dar saltos grandes
setInterval(() => {
  const n = performance.now(), d = Math.min(.25, (n - last) / 1000); last = n; if (!on) return;
  const k = Math.max(1, Math.ceil(d / .06)); let live = false; for (let i = 0; i < k; i++) try { live = api.step(d / k); } catch (e) { oops('paso', e); }
  cost += (performance.now() - n - cost) * .05; stop = !live;
}, 50);
let hb = 0; setInterval(() => { post({ c: 'hb', ms: +cost.toFixed(2), stop, i: on ? api.info() : null }); if (on && !stop && ++hb % 3 === 0) post({ c: 'snap', snap: api.snap() }); }, 1000);
