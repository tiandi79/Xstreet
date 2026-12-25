// 我的 X 关注街区 — three.js 俯视 3D 小镇
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { PointerLockControls } from 'three/addons/controls/PointerLockControls.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/* ------------------------------------------------------------------ utils */
const SH = 2.6;                         // 每层楼高（世界单位）
const MAX_HOUSES = 200;                // 安全上限；数量由 data.json 决定
const isTouch = matchMedia('(pointer: coarse)').matches;
const isSmall = () => innerWidth < 700;
const $ = (id) => document.getElementById(id);

function hashStr(s) { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function mulberry(seed) { return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const pick = (r, a) => a[Math.floor(r() * a.length) % a.length];
const trimNum = (v, d) => String(+v.toFixed(d));
function fmtCN(n) {
  if (n >= 1e8) return trimNum(n / 1e8, n >= 1e9 ? 1 : 2) + '亿';
  if (n >= 1e4) return trimNum(n / 1e4, n >= 1e6 ? 0 : 1) + '万';
  return n.toLocaleString('en-US');
}
function fmtRatio(r) {
  if (r < 1) return '×' + (r < 0.01 ? r.toFixed(3) : r.toFixed(2));
  if (r < 100) return '×' + r.toFixed(1);
  return '×' + Math.round(r).toLocaleString('en-US');
}
function shade(hex, amt) { const c = new THREE.Color(hex); const hsl = {}; c.getHSL(hsl); c.setHSL(hsl.h, hsl.s, Math.min(1, Math.max(0, hsl.l + amt))); return '#' + c.getHexString(); }

/* ------------------------------------------------------------- classify：按绝对粉丝数定档 + 占地 */
// 类型：classifyByFollowers(绝对粉丝数) → 8 档（与相对 me 无关）
// 占地：sizeRatio = followers / SIZE_REF，地块边长 = LOT_BASE × lotScale(sizeRatio)；面积 = 边长²
// 边长 ≈ sizeRatio^0.38，封顶 ×14
// 尺度锚点：刚够「大庄园」门槛（30 万粉）的地块面积 = 2 个网球场（设施网球场 80×54）
const SIZE_REF = 5000;
const LOT_EXP = 0.38, LOT_MIN = 0.35, LOT_MAX = 14;
function lotScale(r) { return Math.min(LOT_MAX, Math.max(LOT_MIN, Math.pow(Math.max(r, 1e-6), LOT_EXP))); }
const TENNIS_COURT_W = 80, TENNIS_COURT_D = 54;
const PALACE_FOLLOWERS = 300000;
const LOT_BASE = Math.sqrt(2 * TENNIS_COURT_W * TENNIS_COURT_D) / lotScale(PALACE_FOLLOWERS / SIZE_REF);
function classifyByFollowers(f) {
  // shack <1000 · cottage <3000 · townhouse <8000 · house <20000 · villa <50000 · mansion <100000 · estate <300000 · else palace
  if (f < 1000) return 'shack';
  if (f < 3000) return 'cottage';
  if (f < 8000) return 'townhouse';
  if (f < 20000) return 'house';
  if (f < 50000) return 'villa';
  if (f < 100000) return 'mansion';
  if (f < 300000) return 'estate';
  return 'palace';
}
const TYPE_CN = {
  shack: '小棚屋', cottage: '小屋', townhouse: '联排小宅', house: '独栋住宅',
  villa: '别墅', mansion: '大宅', estate: '庄园', palace: '大庄园'
};
const TYPE_ORDER = ['shack', 'cottage', 'townhouse', 'house', 'villa', 'mansion', 'estate', 'palace'];
const TYPE_DOT = { shack: 2.2, cottage: 2.6, townhouse: 2.8, house: 3.2, villa: 3.8, mansion: 4.4, estate: 5.2, palace: 6.2 };

/* ------------------------------------------------------------- data */
const DEFAULT_HANDLE = 'tiandi_zhang';
const DEFAULT_TARGET = 50;

class StreetLoadError extends Error {
  constructor(reason, message, handle) {
    super(message);
    this.reason = reason;
    this.handle = handle || '';
  }
}

function normalizeHandle(raw) {
  const h = String(raw || '').trim().replace(/^@+/, '');
  if (!/^[A-Za-z0-9_]{1,15}$/.test(h)) return '';
  return h;
}

function clampTarget(raw, fallback = DEFAULT_TARGET) {
  const n = Number(raw);
  let value = Number.isFinite(n) ? Math.round(n) : fallback;
  let clamped = !Number.isFinite(n);
  if (value < 1) { value = 1; clamped = true; }
  if (value > 100) { value = 100; clamped = true; }
  return { value, clamped };
}

function currentStreetFromUrl() {
  const sp = new URLSearchParams(location.search);
  const raw = sp.get('me') || sp.get('handle') || '';
  const handle = normalizeHandle(raw);
  const rawN = sp.get('n');
  const nFromUrl = rawN != null && rawN !== '';
  const t = nFromUrl ? clampTarget(rawN, DEFAULT_TARGET) : { value: DEFAULT_TARGET, clamped: false };
  return {
    raw,
    handle: handle || (!raw ? DEFAULT_HANDLE : ''),
    invalid: !!(raw && !handle),
    target: t.value,
    nFromUrl,
  };
}

// Current street lives in JS state + URL, not header inputs.
let streetState = { handle: DEFAULT_HANDLE, target: DEFAULT_TARGET };

function currentStreetState() {
  const urlInfo = currentStreetFromUrl();
  const handle = normalizeHandle(streetState.handle) || urlInfo.handle || DEFAULT_HANDLE;
  const rawTarget = streetState.target != null && streetState.target !== '' ? streetState.target : urlInfo.target;
  const t = clampTarget(rawTarget, urlInfo.target || DEFAULT_TARGET);
  return { handle, target: t.value, clamped: t.clamped, invalid: !handle };
}

function readFormStreet() {
  return currentStreetState();
}

function initStreetStateFromUrl() {
  const urlInfo = currentStreetFromUrl();
  streetState = {
    handle: urlInfo.handle || DEFAULT_HANDLE,
    target: urlInfo.target || DEFAULT_TARGET,
  };
}
initStreetStateFromUrl();


function syncLogLink() {
  const a = document.getElementById('btn-log');
  if (!a) return;
  try {
    const form = readFormStreet();
    const urlInfo = currentStreetFromUrl();
    const handle = form.handle || urlInfo.handle || DEFAULT_HANDLE;
    const n = form.target || urlInfo.target || DEFAULT_TARGET;
    a.href = 'log?me=' + encodeURIComponent(handle) + '&n=' + encodeURIComponent(String(n));
  } catch (_) {}
}

function fillStreetForm(handle, target) {
  const h = normalizeHandle(handle);
  if (h) streetState.handle = h;
  if (target != null && target !== '') streetState.target = clampTarget(target, streetState.target || DEFAULT_TARGET).value;
  const meEl = $('build-me-input');
  const nEl = $('build-n-input');
  if (meEl && streetState.handle) meEl.value = streetState.handle;
  if (nEl && streetState.target != null) nEl.value = String(streetState.target);
  syncLogLink();
}

function buildShareUrl({ focus } = {}) {
  const qs = new URLSearchParams(location.search);
  const form = readFormStreet();
  const urlInfo = currentStreetFromUrl();
  const handle = form.handle || urlInfo.handle || DEFAULT_HANDLE;
  const n = form.handle ? form.target : urlInfo.target;
  qs.set('me', handle);
  qs.set('n', String(n || DEFAULT_TARGET));
  qs.delete('handle');
  if (focus) {
    qs.set('focus', String(focus).replace(/^@/, ''));
    qs.delete('h');
  }
  const q = qs.toString();
  return location.origin + location.pathname + (q ? '?' + q : '');
}

function replaceStreetUrl({ handle, target, keepFocus = true }) {
  try {
    const qs = new URLSearchParams(location.search);
    qs.set('me', handle);
    qs.set('n', String(target));
    qs.delete('handle');
    if (!keepFocus) {
      qs.delete('focus');
      qs.delete('h');
    }
    const q = qs.toString();
    history.replaceState(null, '', location.pathname + (q ? '?' + q : ''));
    syncLogLink();
  } catch (_) {}
}

// 数据来源：?data=<url> 优先；无查询参数时读默认 data.json（主人和线上 KV）。
// 指定 ?me= / ?handle= 时只读该账号，缺失时不回退到主人小镇。
async function loadData() {
  // 单文件版：数据直接内嵌在 HTML 里（<script id="xstreet-data" type="application/json">），可双击用 file:// 打开
  const emb = document.getElementById('xstreet-data');
  if (emb && emb.textContent.trim()) {
    const data = JSON.parse(emb.textContent);
    if (data && data.me && data.me.handle) return data;
  }
  if (location.protocol === 'file:') throw new Error('页面是用 file:// 打开的，浏览器不允许读取 data.json。请在 index.html 所在目录运行 python3 -m http.server 8000，然后访问 http://127.0.0.1:8000/');
  const street = currentStreetFromUrl();
  if (street.invalid) {
    throw new StreetLoadError('invalid_handle', '账号格式不对：只要 1–15 位字母、数字或下划线', street.raw.replace(/^@+/, ''));
  }
  const param = new URLSearchParams(location.search).get('data');
  const handle = street.handle || DEFAULT_HANDLE;
  let urls;
  if (param) urls = [param];
  else if (street.raw) urls = [`data.json?handle=${encodeURIComponent(handle)}`];
  else urls = ['data.json', '../data.json'];
  // 无参数首页走默认 data.json（KV + 站点回退）；显式 me=默认账号也由 Worker 回退；其他账号绝不回退站点 data.json
  const errs = [];
  for (const url of urls) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (res.status === 404 && !param) {
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        if (body && body.reason === 'not_found') {
          const h = body.handle || handle;
          throw new StreetLoadError('not_found', `还没有 @${h} 的街区，点刷新生成`, h);
        }
        if (String(url).includes('handle=') && handle.toLowerCase() !== DEFAULT_HANDLE) {
          throw new StreetLoadError('not_found', `还没有 @${handle} 的街区，点刷新生成`, handle);
        }
        errs.push(`${url} → HTTP 404`);
        continue;
      }
      if (!res.ok) { errs.push(`${url} → HTTP ${res.status}`); continue; }
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch { errs.push(`${url} 不是有效的 JSON`); continue; }
      if (data && data.ok === false && data.reason === 'not_found') {
        throw new StreetLoadError('not_found', `还没有 @${data.handle || handle} 的街区，点刷新生成`, data.handle || handle);
      }
      if (!data || typeof data !== 'object' || !data.me || !data.me.handle) { errs.push(`${url} 缺少 me.handle（格式见说明）`); continue; }
      return data;
    } catch (e) {
      if (e instanceof StreetLoadError) throw e;
      errs.push(`${url} → ${e.message || e}`);
    }
  }
  throw new Error(`没有找到可用的数据文件（${errs.join('；')}）。请把 data.json 放在 index.html 同一目录（或用 ?data=<url> 指定），格式：{"me":{"handle","name","followers"},"following":[{"handle","name","followers"}, …]}`);
}
const norm = (p, i) => ({
  ...p,
  rank: p.rank ?? i + 1,
  handle: String(p.handle || '').trim().replace(/^@/, ''),
  name: String(p.name || p.handle || '').trim() || String(p.handle || ''),
  followers: Math.max(0, Math.round(Number(p.followers) || 0)),
  mutual: false,
});

/* ------------------------------------------------------------- renderer / scene */
const canvas = $('scene');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, isTouch ? 1.75 : 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.outputColorSpace = THREE.SRGBColorSpace;
const maxAniso = renderer.capabilities.getMaxAnisotropy();
window.__renderInfo = () => ({ calls: renderer.info.render.calls, triangles: renderer.info.render.triangles });   // 调试用

const scene = new THREE.Scene();
const SKY = '#cfe3f0';
scene.background = new THREE.Color(SKY);
scene.fog = new THREE.Fog(SKY, 300, 700);

const camera = new THREE.PerspectiveCamera(20, innerWidth / innerHeight, 1, 2000);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.minPolarAngle = 0;
controls.maxPolarAngle = 1.2;
controls.minDistance = 25;
controls.screenSpacePanning = false;
controls.autoRotateSpeed = 0.6;

const hemi = new THREE.HemisphereLight('#eef6ff', '#5f7d47', 1.05);
scene.add(hemi);
const sun = new THREE.DirectionalLight('#fff1d6', 2.6);
sun.position.set(-80, 150, 55);
sun.castShadow = true;
sun.shadow.mapSize.set(isTouch ? 2048 : 4096, isTouch ? 2048 : 4096);
Object.assign(sun.shadow.camera, { left: -75, right: 75, top: 75, bottom: -75, near: 10, far: 420 });
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.04;
sun.shadow.radius = 3;
scene.add(sun);
const fill = new THREE.DirectionalLight('#cfe0ff', 0.45);
fill.position.set(70, 60, -40);
scene.add(fill);
const DAY = {
  bg: SKY, fog: SKY,
  hemiSky: '#eef6ff', hemiGround: '#5f7d47', hemiI: 1.05,
  sunI: 2.6, fillI: 0.45, exposure: 1.05,
};
const NIGHT_BG = '#0a1424';
let nightOn = false;
let windowGlassMat = null;

/* ------------------------------------------------------------- textures */
function canvasTex(size, draw, repeat = 1) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = maxAniso; t.repeat.set(repeat, repeat);
  return t;
}
function noise(ctx, s, n, colors, rmin, rmax, alpha) {
  const r = mulberry(n);
  for (let i = 0; i < n; i++) {
    ctx.globalAlpha = alpha * (0.4 + r() * 0.6); ctx.fillStyle = colors[Math.floor(r() * colors.length)];
    const x = r() * s, y = r() * s, rad = rmin + r() * (rmax - rmin);
    ctx.fillRect(x, y, rad, rad);
  }
  ctx.globalAlpha = 1;
}
const grassTex = canvasTex(256, (ctx, s) => { ctx.fillStyle = '#76a24e'; ctx.fillRect(0, 0, s, s); noise(ctx, s, 5000, ['#5e8c3b', '#86b35a', '#6c9946', '#93bd66', '#557f34'], 1, 3, 0.55); }, 1);
const lawnTex = canvasTex(128, (ctx, s) => { ctx.fillStyle = '#86b85a'; ctx.fillRect(0, 0, s, s); for (let i = 0; i < 8; i++) { ctx.fillStyle = i % 2 ? 'rgba(255,255,255,.05)' : 'rgba(0,0,0,.035)'; ctx.fillRect(0, i * s / 8, s, s / 8); } noise(ctx, s, 900, ['#6f9f45', '#9ccb6d'], 1, 2, 0.5); });
const asphaltTex = canvasTex(256, (ctx, s) => { ctx.fillStyle = '#50565c'; ctx.fillRect(0, 0, s, s); noise(ctx, s, 6000, ['#41464b', '#5f666c', '#4a5055', '#686e73'], 1, 2, 0.6); });
const paveTex = canvasTex(256, (ctx, s) => {
  ctx.fillStyle = '#d9d1c1'; ctx.fillRect(0, 0, s, s);
  const r = mulberry(7); const n = 8, t = s / n;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { ctx.fillStyle = shade('#d6cdbb', (r() - 0.5) * 0.06); ctx.fillRect(x * t + 1, y * t + 1, t - 2, t - 2); }
  noise(ctx, s, 1500, ['#bfb6a4', '#e8e1d3'], 1, 2, 0.4);
});
const stoneTex = canvasTex(128, (ctx, s) => { ctx.fillStyle = '#cbc6bb'; ctx.fillRect(0, 0, s, s); ctx.strokeStyle = 'rgba(0,0,0,.08)'; ctx.lineWidth = 2; for (let i = 0; i <= 4; i++) { ctx.beginPath(); ctx.moveTo(0, i * s / 4); ctx.lineTo(s, i * s / 4); ctx.moveTo(i * s / 4, 0); ctx.lineTo(i * s / 4, s); ctx.stroke(); } });


/* ------------------------------------------------------------- materials / helpers */
const matCache = new Map();
function mat(color, o = {}) {
  const key = color + JSON.stringify(o);
  if (!matCache.has(key)) matCache.set(key, new THREE.MeshStandardMaterial({ color, roughness: 0.85, metalness: 0, ...o }));
  return matCache.get(key);
}
function mesh(geo, material, { cast = true, receive = true } = {}) { const m = new THREE.Mesh(geo, material); m.castShadow = cast; m.receiveShadow = receive; return m; }
function box(w, h, d, material, x = 0, y = 0, z = 0, o) { const m = mesh(new THREE.BoxGeometry(w, h, d), material, o); m.position.set(x, y, z); return m; }
function flat(w, d, material, y = 0.02) { const m = mesh(new THREE.PlaneGeometry(w, d), material, { cast: false }); m.rotation.x = -Math.PI / 2; m.position.y = y; return m; }
const polar = (R, theta) => new THREE.Vector3(R * Math.sin(theta), 0, -R * Math.cos(theta));   // θ: 自北顺时针

/* instanced windows (collected, built at the end) */
const windowJobs = [];
function addWindow(group, x, y, z, rotY, s = 1) { windowJobs.push({ group, x, y, z, rotY, s }); }
function flushWindows() {
  if (!windowJobs.length) return;
  scene.updateMatrixWorld(true);
  const frame = new THREE.InstancedMesh(new THREE.BoxGeometry(1.0, 1.25, 0.1), mat('#f7f4ee'), windowJobs.length);
  windowGlassMat = new THREE.MeshStandardMaterial({ color: '#3f6c8c', roughness: 0.15, metalness: 0.35, envMapIntensity: 1, emissive: '#000000', emissiveIntensity: 0 });
  const glass = new THREE.InstancedMesh(new THREE.BoxGeometry(0.8, 1.04, 0.12), windowGlassMat, windowJobs.length);
  const bar = new THREE.InstancedMesh(new THREE.BoxGeometry(0.06, 1.04, 0.14), mat('#f7f4ee'), windowJobs.length);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), v = new THREE.Vector3(), sc = new THREE.Vector3();
  windowJobs.forEach((j, i) => {
    q.setFromEuler(e.set(0, j.rotY, 0)); m.compose(v.set(j.x, j.y, j.z), q, sc.setScalar(j.s));
    m.premultiply(j.group.matrixWorld);
    frame.setMatrixAt(i, m); glass.setMatrixAt(i, m); bar.setMatrixAt(i, m);
  });
  for (const im of [frame, glass, bar]) { im.castShadow = false; im.receiveShadow = true; scene.add(im); }
}

/* ------------------------------------------------------------- palettes */
const WALLS = ['#f3e3c3', '#efe0cc', '#f7f1e6', '#dde8ec', '#f2d9cb', '#e9e1cf', '#d4e4d4', '#f4e7b2', '#e6d3c2', '#dfe2ea'];
const ROOFS = ['#b5523b', '#94402f', '#5c6870', '#404b53', '#7b5135', '#a8653f', '#4f6b5a', '#c06c43', '#6b4a6e', '#8a6a3c'];
const APT_WALLS = ['#e6dfd2', '#d9d2c4', '#efe8dc', '#cfd6d9', '#e8d8c6', '#d8cfc0'];
const GLASS = ['#4f7fa6', '#3f7f88', '#5a7393', '#7d6a55', '#4a6d8c'];
const CAR = ['#e74c3c', '#2f80ed', '#f2c94c', '#ffffff', '#27ae60', '#333a40', '#9b51e0', '#e67e22'];

/* ------------------------------------------------------------- building blocks */
function gabledBlock({ w, d, h, rise, wallMat, roofMat, overhang = 0.45, t = 0.22 }) {
  const g = new THREE.Group();
  g.add(box(w, h, d, wallMat, 0, h / 2, 0));
  const shape = new THREE.Shape(); shape.moveTo(-d / 2, 0); shape.lineTo(d / 2, 0); shape.lineTo(0, rise); shape.closePath();
  const pg = new THREE.ExtrudeGeometry(shape, { depth: w, bevelEnabled: false }); pg.translate(0, 0, -w / 2); pg.rotateY(Math.PI / 2);
  const prism = mesh(pg, wallMat); prism.position.y = h; g.add(prism);
  const s = d / 2 + overhang, a = Math.atan2(rise, d / 2), L = s / Math.cos(a);
  for (const side of [1, -1]) {
    const slab = box(w + overhang * 2, t, L, roofMat);
    slab.rotation.x = side * a;
    slab.position.set(0, h + rise - (s * Math.tan(a)) / 2 + t / 2 / Math.cos(a), side * s / 2);
    g.add(slab);
  }
  g.add(box(w + overhang * 2 + 0.05, 0.22, 0.38, mat(shade('#' + roofMat.color.getHexString(), -0.12)), 0, h + rise + 0.12, 0));
  return { group: g, top: h + rise, slope: a };
}

function addTreeAt(list, x, z, s = 1, kind) { list.push({ x, z, s, kind: kind ?? (Math.random() < 0.3 ? 1 : 0) }); }

/* ------------------------------------------------------------- building blocks (low-rise, 1–3 storeys) */
// 一个带坡屋顶的矩形体块：sx × sz 占地（局部坐标），floors 层；自动在四面开窗
function block(g, { cx = 0, cz = 0, sx, sz, floors, ridgeZ = false, wallMat, roofMat, hide = '', ws = 1, door = null, pitch = 0.55, overhang = 0.4 }) {
  const h = floors * SH, w = ridgeZ ? sz : sx, d = ridgeZ ? sx : sz;
  const rise = (d / 2) * Math.tan(pitch);
  const b = gabledBlock({ w, d, h, rise, wallMat, roofMat, overhang });
  if (ridgeZ) b.group.rotation.y = Math.PI / 2;
  b.group.position.set(cx, 0, cz); g.add(b.group);
  b.group.traverse((o) => { o.userData.bld = true; });
  const fnd = box(sx + 0.3, 0.25, sz + 0.3, mat('#9d968a'), cx, 0.12, cz); fnd.userData.bld = true; g.add(fnd);
  const nx = Math.max(1, Math.floor(sx / 2.1)), nz = Math.max(1, Math.floor(sz / 2.1));
  for (let f = 0; f < floors; f++) {
    const y = (f + 0.55) * SH;
    for (let i = 0; i < nx; i++) {
      const x = cx - sx / 2 + (i + 0.5) * (sx / nx);
      if (!hide.includes('f') && !(door && f === 0 && Math.abs(x - cx) < 1.1)) addWindow(g, x, y, cz + sz / 2 + 0.03, 0, ws);
      if (!hide.includes('b')) addWindow(g, x, y, cz - sz / 2 - 0.03, Math.PI, ws);
    }
    for (let i = 0; i < nz; i++) {
      const z = cz - sz / 2 + (i + 0.5) * (sz / nz);
      if (!hide.includes('r')) addWindow(g, cx + sx / 2 + 0.03, y, z, Math.PI / 2, ws);
      if (!hide.includes('l')) addWindow(g, cx - sx / 2 - 0.03, y, z, -Math.PI / 2, ws);
    }
  }
  if (door) {
    const doorH = 2.1;
    g.add(box(1.0, doorH, 0.12, mat(door), cx, doorH / 2 + 0.2, cz + sz / 2 + 0.04));
    g.add(box(1.7, 0.12, 0.9, mat('#e9e4da'), cx, doorH + 0.42, cz + sz / 2 + 0.45));
    g.add(box(1.7, 0.2, 0.8, mat('#bdb6aa'), cx, 0.1, cz + sz / 2 + 0.4));
  }
  return { top: h + rise, h, rise };
}
function chimney(g, x, z, base, rise) {
  const ch = rise + 1.0;
  g.add(box(0.75, ch, 0.75, mat('#8a4b3a'), x, base + ch / 2, z));
  g.add(box(0.95, 0.15, 0.95, mat('#5d3529'), x, base + ch + 0.07, z));
  return base + ch;
}
const DOORS = ['#6b4426', '#2f4f6f', '#3d5a40', '#7a2e2e', '#4a3a2a'];

// 地块：草坪 + 树篱（后/左/右，可选前面留门）
function lotBase(g, W, D, rnd, { frontHedge = false, gate = 3, hedgeH = 0.7 } = {}) {
  const lt = lawnTex.clone(); lt.needsUpdate = true; lt.repeat.set(Math.max(1, Math.round(W / 11)), Math.max(1, Math.round(D / 11)));
  g.add(flat(W, D, new THREE.MeshStandardMaterial({ map: lt, color: shade('#ffffff', -rnd() * 0.06), roughness: 1 }), 0.025));
  const hm = mat('#3f6e33'), t = W < 7 ? 0.35 : 0.55, ex = W / 2 - t / 2, ez = D / 2 - t / 2;
  g.add(box(W, hedgeH, t, hm, 0, hedgeH / 2, -ez));
  g.add(box(t, hedgeH, D - t, hm, -ex, hedgeH / 2, 0));
  g.add(box(t, hedgeH, D - t, hm, ex, hedgeH / 2, 0));
  const fences = [
    { x: 0, z: -ez, hw: W / 2, hd: t / 2 },
    { x: -ex, z: 0, hw: t / 2, hd: (D - t) / 2 },
    { x: ex, z: 0, hw: t / 2, hd: (D - t) / 2 },
  ];
  if (frontHedge) {
    const sw = (W - gate) / 2;
    for (const s of [-1, 1]) {
      const fx = s * (gate / 2 + sw / 2);
      g.add(box(sw, hedgeH, t, hm, fx, hedgeH / 2, ez));
      fences.push({ x: fx, z: ez, hw: sw / 2, hd: t / 2 });
    }
  }
  g.userData.fenceColliders = fences;
}
function path(g, x, z0, z1, w, color = '#d8cfbf', y = 0.04) { const p = flat(w, Math.abs(z1 - z0), mat(color), y); p.position.set(x, y, (z0 + z1) / 2); g.add(p); }
function bushes(g, rnd, n, x0, x1, z0, z1) { const bm = mat('#4f8a3c'); for (let i = 0; i < n; i++) { const b = mesh(new THREE.IcosahedronGeometry(0.45 + rnd() * 0.2, 1), bm); b.position.set(x0 + rnd() * (x1 - x0), 0.35, z0 + rnd() * (z1 - z0)); g.add(b); } }
function pool(g, x, z, pw, pd) {
  g.add(box(pw + 1.6, 0.12, pd + 1.6, mat('#e6dfd1'), x, 0.06, z, { cast: false }));
  g.add(box(pw + 0.5, 0.2, pd + 0.5, mat('#f4f1ea'), x, 0.1, z, { cast: false }));
  const water = flat(pw, pd, mat('#3fb4d8', { roughness: 0.1, metalness: 0.1 }), 0.215); water.position.set(x, 0.215, z); g.add(water);
  for (const s of [-1, 1]) { const ch = box(0.7, 0.25, 1.6, mat('#ffffff'), x + s * (pw / 2 + 0.2) * 0 + (s * pw) / 4, 0.25, z + pd / 2 + 0.55); ch.rotation.y = 0; g.add(ch); }
}

/* 小棚屋：迷你披屋/棚屋，低矮单坡感 */
function buildShack(g, info, rnd, trees, L, W = L, D = L) {
  const wallMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ['#a07850', '#8c6a48', '#b08a60', '#9a8a70', '#7a6848']), roughness: 0.95 });
  const roofMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ['#6d6f72', '#5b5f63', '#7a5a3a', '#555860']), roughness: 0.85 });
  const sx = 0.42 * L, sz = 0.34 * L, cz = -0.05 * L;
  lotBase(g, W, D, rnd, { hedgeH: 0.32 });
  const main = block(g, { cx: 0, cz, sx, sz, floors: 1, wallMat, roofMat, ws: 0.55, overhang: 0.15, door: pick(rnd, ['#5a4030', '#4a3828']), pitch: 0.28, hide: 'b' });
  // 侧面披屋（lean-to）
  const lx = sx / 2 + 0.12 * L / 2 - 0.02, lsx = 0.14 * L, lsz = sz * 0.85;
  block(g, { cx: lx, cz: cz + 0.02 * L, sx: lsx, sz: lsz, floors: 1, wallMat, roofMat, hide: 'l', pitch: 0.18, overhang: 0.12, ws: 0.4 });
  // 柴堆
  const wood = mat('#6b4e32');
  for (let i = 0; i < 4; i++) g.add(box(0.55, 0.22, 0.22, wood, -sx / 2 - 0.7, 0.15 + i * 0.2, cz - sz / 2 + 0.4 + (i % 2) * 0.15));
  path(g, 0, cz + sz / 2 + 0.5, D / 2, 0.7, '#c4b8a0');
  if (L >= 5) bushes(g, rnd, 2, -sx / 2, sx / 2, cz + sz / 2 + 0.8, cz + sz / 2 + 1.4);
  return { top: main.top, floors: 1 };
}

/* 小屋：单层简单小宅 + 烟囱 */
function buildCottage(g, info, rnd, trees, L, W = L, D = L) {
  const wallMat = new THREE.MeshStandardMaterial({ color: pick(rnd, WALLS), roughness: 0.9 });
  const roofMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ROOFS), roughness: 0.75 });
  const sx = 0.5 * L, sz = 0.4 * L, cz = -0.06 * L;
  lotBase(g, W, D, rnd, { hedgeH: 0.5 });
  const main = block(g, { cx: 0, cz, sx, sz, floors: 1, wallMat, roofMat, ws: 0.85, overhang: 0.35, door: pick(rnd, DOORS), pitch: 0.55 });
  let top = Math.max(main.top, chimney(g, (rnd() < 0.5 ? -1 : 1) * sx * 0.28, cz - sz * 0.2, main.h, main.rise));
  path(g, 0, cz + sz / 2 + 0.7, D / 2, 1.0);
  bushes(g, rnd, 3, -sx / 2, sx / 2, cz + sz / 2 + 0.9, cz + sz / 2 + 1.7);
  for (const s of [-1, 1]) if (L >= 7 && rnd() < 0.75) trees.push({ group: g, lx: s * (W / 2 - 1.5), lz: -D / 2 + 1.5, s: 0.55, kind: rnd() < 0.3 ? 1 : 0 });
  return { top, floors: 1 };
}

/* 联排小宅：窄面宽两层、共享墙感 */
function buildTownhouse(g, info, rnd, trees, L, W = L, D = L) {
  const wallMat = new THREE.MeshStandardMaterial({ color: pick(rnd, WALLS), roughness: 0.9 });
  const roofMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ROOFS), roughness: 0.75 });
  const sx = 0.36 * L, sz = 0.5 * L, cz = -0.04 * L;
  const sharedHide = rnd() < 0.5 ? 'l' : 'r';
  lotBase(g, W, D, rnd, { hedgeH: 0.55 });
  const main = block(g, { cx: 0, cz, sx, sz, floors: 2, wallMat, roofMat, ws: 0.9, overhang: 0.22, door: pick(rnd, DOORS), pitch: 0.42, hide: sharedHide });
  let top = Math.max(main.top, chimney(g, (sharedHide === 'l' ? 1 : -1) * sx * 0.22, cz - sz * 0.25, main.h, main.rise));
  // 门前小台阶 + 窄路
  g.add(box(sx * 0.7, 0.18, 0.7, mat('#cfc7b8'), 0, 0.1, cz + sz / 2 + 0.35));
  path(g, 0, cz + sz / 2 + 0.7, D / 2, 0.95);
  bushes(g, rnd, 2, -sx / 2, sx / 2, cz + sz / 2 + 0.9, cz + sz / 2 + 1.5);
  if (L >= 6 && rnd() < 0.55) trees.push({ group: g, lx: (rnd() < 0.5 ? -1 : 1) * (W / 2 - 1.4), lz: -D / 2 + 1.4, s: 0.58, kind: 0 });
  return { top, floors: 2 };
}

/* 独栋住宅（也用于中央的我家）：两层主楼 + 侧翼 + 车道 */
function buildHouse(g, info, rnd, trees, L, W = L, D = L) {
  const { isMe } = info;
  const wallMat = new THREE.MeshStandardMaterial({ color: isMe ? '#f6ead2' : pick(rnd, WALLS), roughness: 0.9 });
  const roofMat = new THREE.MeshStandardMaterial({ color: isMe ? '#c44d34' : pick(rnd, ROOFS), roughness: 0.75 });
  const sx = 0.5 * L, sz = 0.42 * L, cz = -0.08 * L;
  const main = block(g, { cx: 0, cz, sx, sz, floors: 2, wallMat, roofMat, ws: 1, overhang: 0.4, door: isMe ? '#b8322a' : pick(rnd, DOORS), pitch: 0.6 });
  let top = main.top;
  const wingSide = rnd() < 0.5 ? -1 : 1;
  const ww = 0.18 * L, wd = sz;
  block(g, { cx: wingSide * (sx / 2 + ww / 2 - 0.05), cz, sx: ww, sz: wd, floors: 1, ridgeZ: true, wallMat, roofMat, hide: wingSide > 0 ? 'l' : 'r', pitch: 0.6, overhang: 0.35 });
  top = Math.max(top, chimney(g, (rnd() < 0.5 ? -1 : 1) * sx * 0.28, cz - sz * 0.22, main.h, main.rise));
  lotBase(g, W, D, rnd, { hedgeH: 0.7 });
  path(g, 0, cz + sz / 2 + 0.8, D / 2, 1.2);
  const dx = -wingSide * (sx / 2 - 1.3);
  path(g, dx, cz + sz / 2 + 0.3, D / 2, 2.4, '#a9a49b', 0.035);
  if (rnd() < 0.7) { const car = makeCar(pick(rnd, CAR)); car.position.set(dx, 0, cz + sz / 2 + 1.7); g.add(car); }
  for (const sx2 of [-1, 1]) if (L >= 7 && rnd() < 0.8) trees.push({ group: g, lx: sx2 * (W / 2 - 1.6), lz: -D / 2 + 1.6, s: 0.7 + rnd() * 0.2, kind: rnd() < 0.3 ? 1 : 0 });
  if (L >= 6) bushes(g, rnd, 2, wingSide * 0.8, wingSide * (sx / 2), cz + sz / 2 + 1.0, cz + sz / 2 + 1.8);
  return { top, floors: 2 };
}

/* 别墅：两层主楼 + 侧翼 + 车库 + 后院泳池 + 花园点缀 */
function buildVilla(g, info, rnd, trees, L, W = L, D = L) {
  const wallMat = new THREE.MeshStandardMaterial({ color: pick(rnd, WALLS), roughness: 0.9 });
  const roofMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ROOFS), roughness: 0.75 });
  const flip = rnd() < 0.5 ? -1 : 1;
  const msx = 0.44 * L, msz = 0.3 * L, mcz = -0.05 * L;
  lotBase(g, W, D, rnd, { frontHedge: true, gate: 0.42 * L });
  const main = block(g, { cz: mcz, sx: msx, sz: msz, floors: 2, wallMat, roofMat, door: pick(rnd, DOORS), pitch: 0.5 });
  const wsx = 0.18 * L, wsz = 0.46 * L;
  block(g, { cx: flip * -(msx / 2 + wsx / 2 - 0.05), cz: mcz + 0.03 * L, sx: wsx, sz: wsz, floors: 1, ridgeZ: true, wallMat, roofMat, hide: flip > 0 ? 'r' : 'l', pitch: 0.55 });
  const gsx = 0.18 * L, gsz = 0.2 * L, gx = flip * (msx / 2 + gsx / 2 + 0.2), gz = mcz;
  block(g, { cx: gx, cz: gz, sx: gsx, sz: gsz, floors: 1, wallMat, roofMat: mat('#6d6f72'), hide: 'f', pitch: 0.35, overhang: 0.3 });
  g.add(box(gsx * 0.7, 2.0, 0.1, mat('#e9e6df'), gx, 1.15, gz + gsz / 2 + 0.04));
  path(g, gx, gz + gsz / 2, D / 2, Math.min(gsx, 4), '#a9a49b', 0.035);
  const car = makeCar(pick(rnd, CAR)); car.position.set(gx, 0, gz + gsz / 2 + 2.2); g.add(car);
  path(g, 0, mcz + msz / 2 + 0.8, D / 2, 1.5, '#e3dccd');
  // 小花园花坛点缀
  const fl = mat('#d4687a', { roughness: 0.8 });
  g.add(box(1.6, 0.35, 0.7, mat('#356a2f'), -flip * msx * 0.28, 0.18, mcz + msz / 2 + 1.5));
  const bed = flat(1.2, 0.45, fl, 0.36); bed.position.set(-flip * msx * 0.28, 0.36, mcz + msz / 2 + 1.5); g.add(bed);
  const pw = 0.34 * L, pd = 0.1 * L, pz = mcz - msz / 2 - pd / 2 - 1.2;
  pool(g, flip * 0.06 * L, pz, pw, pd);
  for (const sx2 of [-1, 1]) trees.push({ group: g, lx: sx2 * (W / 2 - 1.7), lz: -D / 2 + 1.7, s: 0.8 + rnd() * 0.2, kind: rnd() < 0.3 ? 1 : 0 });
  trees.push({ group: g, lx: -flip * (W / 2 - 1.8), lz: D / 2 - 2.2, s: 0.75, kind: 0 });
  bushes(g, rnd, 6, -msx / 2, msx / 2, mcz + msz / 2 + 1.0, mcz + msz / 2 + 2.0);
  return { top: main.top, floors: 2 };
}

/* 大宅：更大主楼 + 双层侧翼 + 双车库感 + 大泳池 + 更密庭木 */
function buildMansion(g, info, rnd, trees, L, W = L, D = L) {
  const wallMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ['#f3ead8', '#efe6d6', '#e8e3da', '#f2e2c8', '#dde4ea']), roughness: 0.88 });
  const roofMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ['#5c4030', '#404b53', '#7b5135', '#6b4a6e']), roughness: 0.7 });
  const flip = rnd() < 0.5 ? -1 : 1;
  const msx = 0.5 * L, msz = 0.34 * L, mcz = -0.06 * L;
  lotBase(g, W, D, rnd, { frontHedge: true, gate: 0.34 * L, hedgeH: 0.85 });
  const main = block(g, { cz: mcz, sx: msx, sz: msz, floors: 2, wallMat, roofMat, door: '#3b2a1e', pitch: 0.48 });
  // 双侧翼：一侧 2 层主翼，一侧 2 层副翼
  const wsx = 0.2 * L, wsz = 0.52 * L;
  block(g, { cx: flip * -(msx / 2 + wsx / 2 - 0.05), cz: mcz + 0.02 * L, sx: wsx, sz: wsz, floors: 2, ridgeZ: true, wallMat, roofMat, hide: flip > 0 ? 'r' : 'l', pitch: 0.5 });
  block(g, { cx: flip * (msx / 2 + wsx * 0.45), cz: mcz - 0.02 * L, sx: wsx * 0.85, sz: wsz * 0.7, floors: 2, ridgeZ: true, wallMat, roofMat, hide: flip > 0 ? 'l' : 'r', pitch: 0.48 });
  // 双车位车库
  const gsx = 0.28 * L, gsz = 0.22 * L, gx = flip * (msx / 2 + gsx / 2 + 0.15), gz = mcz + msz / 2 - gsz / 2;
  block(g, { cx: gx, cz: gz, sx: gsx, sz: gsz, floors: 1, wallMat, roofMat: mat('#6d6f72'), hide: 'f', pitch: 0.32, overhang: 0.28 });
  g.add(box(gsx * 0.38, 2.0, 0.1, mat('#e9e6df'), gx - gsx * 0.22, 1.15, gz + gsz / 2 + 0.04));
  g.add(box(gsx * 0.38, 2.0, 0.1, mat('#e9e6df'), gx + gsx * 0.22, 1.15, gz + gsz / 2 + 0.04));
  path(g, gx, gz + gsz / 2, D / 2, Math.min(gsx, 5), '#a9a49b', 0.035);
  for (const ox of [-0.9, 0.9]) { const car = makeCar(pick(rnd, CAR)); car.position.set(gx + ox, 0, gz + gsz / 2 + 2.0); g.add(car); }
  path(g, 0, mcz + msz / 2 + 0.8, D / 2, 1.7, '#e3dccd');
  // 门廊柱
  const pz = mcz + msz / 2 + 0.55;
  g.add(box(3.6, 0.2, 1.2, mat('#f7f4ee'), 0, 2.9, pz));
  for (const px of [-1.2, 1.2]) { const c = mesh(new THREE.CylinderGeometry(0.14, 0.16, 2.7, 10), mat('#f7f4ee')); c.position.set(px, 1.45, pz + 0.4); g.add(c); }
  const pw = 0.42 * L, pd = 0.13 * L, poolZ = mcz - msz / 2 - pd / 2 - 1.3;
  pool(g, 0, poolZ, pw, pd);
  for (const sx2 of [-1, 1]) trees.push({ group: g, lx: sx2 * (W / 2 - 1.7), lz: -D / 2 + 1.7, s: 0.85 + rnd() * 0.2, kind: rnd() < 0.35 ? 1 : 0 });
  for (let i = 0; i < 6; i++) trees.push({ group: g, lx: (rnd() < 0.5 ? -1 : 1) * (W / 2 - 2 - rnd() * 0.05 * L), lz: -D / 2 + 2 + rnd() * 0.28 * D, s: 0.8 + rnd() * 0.3, kind: rnd() < 0.4 ? 1 : 0 });
  bushes(g, rnd, 8, -msx / 2, msx / 2, mcz + msz / 2 + 1.0, mcz + msz / 2 + 2.1);
  return { top: main.top, floors: 2 };
}

/* 庄园：主楼两层 + 两翼围合前庭 + 喷泉 + 泳池 + 法式花坛 */
function buildEstate(g, info, rnd, trees, L, W = L, D = L) {
  const wallMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ['#f3ead8', '#efe6d6', '#ece4d4', '#f2e2c8', '#e8e3da']), roughness: 0.9 });
  const roofMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ['#5c6870', '#404b53', '#94402f', '#4f6b5a', '#6b5a4e']), roughness: 0.7 });
  const floors = 2;
  lotBase(g, W, D, rnd, { frontHedge: true, gate: 0.16 * L, hedgeH: L > 30 ? 1.2 : 0.9 });
  const msx = 0.42 * L, msz = 0.2 * L, mcz = -0.15 * L;
  const main = block(g, { cz: mcz, sx: msx, sz: msz, floors, wallMat, roofMat, door: '#3b2a1e', pitch: 0.45 });
  const pz = mcz + msz / 2 + 0.7;
  g.add(box(4.2, 0.25, 1.4, mat('#f7f4ee'), 0, 3.6, pz));
  for (const px of [-1.8, -0.6, 0.6, 1.8]) { const c = mesh(new THREE.CylinderGeometry(0.16, 0.18, 3.4, 10), mat('#f7f4ee')); c.position.set(px, 1.8, pz + 0.5); g.add(c); }
  const wsx = 0.2 * L, wsz = 0.5 * L, wx = msx / 2 + wsx / 2 - 0.05, wcz = mcz - msz / 2 + wsz / 2;
  for (const s of [-1, 1]) block(g, { cx: s * wx, cz: wcz, sx: wsx, sz: wsz, floors: 1, ridgeZ: true, wallMat, roofMat, hide: s > 0 ? 'l' : 'r', pitch: 0.5 });
  const courtZ0 = mcz + msz / 2, courtZ1 = wcz + wsz / 2;
  const court = flat(2 * wx - wsx, courtZ1 - courtZ0 + 0.3, new THREE.MeshStandardMaterial({ map: paveTex, roughness: 1 }), 0.03); court.position.set(0, 0.03, (courtZ0 + courtZ1) / 2); g.add(court);
  path(g, 0, courtZ1, D / 2, 0.14 * L, '#d9d1c1', 0.032);
  const fr = Math.min(0.06 * L, (courtZ1 - courtZ0) / 2 - 0.9), fz = courtZ1 - fr - 0.6;
  const basin = mesh(new THREE.CylinderGeometry(fr, fr + 0.1, 0.5, 32), mat('#e8e2d6')); basin.position.set(0, 0.25, fz); g.add(basin);
  const wat = mesh(new THREE.CircleGeometry(fr - 0.3, 32), mat('#4fbfe0', { roughness: 0.1 }), { cast: false }); wat.rotation.x = -Math.PI / 2; wat.position.set(0, 0.51, fz); g.add(wat);
  const sp = mesh(new THREE.CylinderGeometry(0.25, 0.4, 1.4, 12), mat('#e8e2d6')); sp.position.set(0, 0.9, fz); g.add(sp);
  for (const [cx2, cc] of [[-0.11 * L, pick(rnd, CAR)], [0.11 * L, pick(rnd, CAR)]]) { const car = makeCar(cc); car.position.set(cx2, 0, courtZ1 - 2.2); g.add(car); }
  for (const s of [-1, 1]) g.add(box(0.8, 1.6, 0.8, mat('#d8d2c6'), s * (0.08 * L + 0.4), 0.8, D / 2 - 0.3));
  const pw = 0.3 * L, pd = 0.09 * L;
  pool(g, 0, mcz - msz / 2 - 1.6 - pd / 2, pw, pd);
  const ps = 0.13 * L, pzc = (courtZ1 + D / 2) / 2 - 0.01 * L, pxc = 0.3 * L;
  const hm = mat('#356a2f'), fl = mat('#d4687a', { roughness: 0.8 }), fl2 = mat('#f2d06b', { roughness: 0.8 });
  for (const s of [-1, 1]) {
    const cx2 = s * pxc;
    g.add(box(ps, 0.45, 0.4, hm, cx2, 0.22, pzc - ps / 2)); g.add(box(ps, 0.45, 0.4, hm, cx2, 0.22, pzc + ps / 2));
    g.add(box(0.4, 0.45, ps, hm, cx2 - ps / 2, 0.22, pzc)); g.add(box(0.4, 0.45, ps, hm, cx2 + ps / 2, 0.22, pzc));
    const bed = flat(ps * 0.6, ps * 0.6, s > 0 ? fl : fl2, 0.05); bed.position.set(cx2, 0.05, pzc); g.add(bed);
    trees.push({ group: g, lx: cx2, lz: pzc, s: 0.5, kind: 1 });
  }
  const tz = -D / 2 + 1.8, nT = Math.max(5, Math.round(W / 6));
  for (let x = -W / 2 + 1.8; x <= W / 2 - 1.8 + 0.01; x += (W - 3.6) / nT) if (Math.abs(x) > pw / 2 + 1.2) trees.push({ group: g, lx: x, lz: tz, s: 0.85, kind: rnd() < 0.5 ? 1 : 0 });
  if (L > 30) {
    const nExtra = Math.round(L / 8);
    for (let i = 0; i < nExtra; i++) { const sd = i % 2 ? 1 : -1; trees.push({ group: g, lx: sd * (W / 2 - 2 - rnd() * 0.04 * L), lz: courtZ1 + 1.5 + rnd() * Math.max(0.5, D / 2 - courtZ1 - 4), s: 0.8 + rnd() * 0.4, kind: rnd() < 0.5 ? 1 : 0 }); }
  }
  return { top: main.top, floors };
}

/* 大庄园：必须与庄园明显不同 — 3 层高厅、穹顶、角塔、更长侧翼、深蓝/金铜顶、更大庭院与林荫 */
function buildPalace(g, info, rnd, trees, L, W = L, D = L) {
  const wallMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ['#f7f1e6', '#f0e8d8', '#efe6dc', '#e8dff0']), roughness: 0.85 });
  // 固定偏深石板蓝 / 铜金顶色，与庄园灰石/砖红顶区分
  const roofMat = new THREE.MeshStandardMaterial({ color: pick(rnd, ['#2f4a6e', '#3a5578', '#8b5a2b', '#6e4a2f']), roughness: 0.55, metalness: 0.12 });
  const floors = 3;
  lotBase(g, W, D, rnd, { frontHedge: true, gate: 0.2 * L, hedgeH: 1.35 });
  // 更高更宽主厅
  const msx = 0.48 * L, msz = 0.24 * L, mcz = -0.18 * L;
  const main = block(g, { cz: mcz, sx: msx, sz: msz, floors, wallMat, roofMat, door: '#2a1c14', pitch: 0.4, overhang: 0.5 });
  // 中央穹顶/亭顶
  const domeY = main.top + 0.2;
  const domeR = Math.min(3.2, 0.08 * L);
  const dome = mesh(new THREE.SphereGeometry(domeR, 20, 12, 0, Math.PI * 2, 0, Math.PI / 2), roofMat);
  dome.position.set(0, domeY, mcz); dome.userData.bld = true; g.add(dome);
  const drum = mesh(new THREE.CylinderGeometry(domeR * 0.92, domeR * 0.95, 1.1, 20), wallMat);
  drum.position.set(0, domeY - 0.4, mcz); drum.userData.bld = true; g.add(drum);
  const spire = mesh(new THREE.ConeGeometry(0.35, 1.6, 10), mat('#c9a227', { metalness: 0.4, roughness: 0.45 }));
  spire.position.set(0, domeY + domeR + 0.5, mcz); spire.userData.bld = true; g.add(spire);
  // 角塔（一侧）
  const towerSide = rnd() < 0.5 ? -1 : 1;
  const tx = towerSide * (msx / 2 + 0.06 * L), tz = mcz - msz / 2 + 0.05 * L;
  const tw = 0.1 * L;
  block(g, { cx: tx, cz: tz, sx: tw, sz: tw, floors: 4, wallMat, roofMat, pitch: 0.7, overhang: 0.25, ws: 0.7, hide: towerSide > 0 ? 'l' : 'r' });
  const cap = mesh(new THREE.ConeGeometry(tw * 0.7, 2.2, 8), roofMat);
  cap.position.set(tx, 4 * SH + 1.0, tz); cap.userData.bld = true; g.add(cap);
  // 宏伟门廊（更高柱列）
  const pz = mcz + msz / 2 + 0.9;
  g.add(box(6.2, 0.3, 1.8, mat('#f7f4ee'), 0, floors * SH * 0.55, pz));
  for (const px of [-2.4, -0.8, 0.8, 2.4]) { const c = mesh(new THREE.CylinderGeometry(0.2, 0.22, floors * SH * 0.52, 12), mat('#f7f4ee')); c.position.set(px, floors * SH * 0.28, pz + 0.55); g.add(c); }
  // 更长两翼（2 层）围合更大前庭 + 后方第三翼
  const wsx = 0.18 * L, wsz = 0.58 * L, wx = msx / 2 + wsx / 2 - 0.05, wcz = mcz - msz / 2 + wsz / 2;
  for (const s of [-1, 1]) block(g, { cx: s * wx, cz: wcz, sx: wsx, sz: wsz, floors: 2, ridgeZ: true, wallMat, roofMat, hide: s > 0 ? 'l' : 'r', pitch: 0.48 });
  // 后侧横翼（闭合庭院感）
  const rear = block(g, { cx: 0, cz: mcz - msz / 2 - 0.12 * L, sx: msx * 0.7, sz: 0.14 * L, floors: 2, wallMat, roofMat, pitch: 0.42, hide: 'f' });
  // 两侧小亭
  for (const s of [-1, 1]) {
    const px = s * (W / 2 - 0.12 * L), pz2 = D / 2 - 0.14 * L;
    block(g, { cx: px, cz: pz2, sx: 0.1 * L, sz: 0.1 * L, floors: 1, wallMat, roofMat, pitch: 0.6, overhang: 0.2, ws: 0.6 });
  }
  const courtZ0 = mcz + msz / 2, courtZ1 = wcz + wsz / 2;
  const court = flat(2 * wx - wsx, courtZ1 - courtZ0 + 0.4, new THREE.MeshStandardMaterial({ map: paveTex, roughness: 1 }), 0.03); court.position.set(0, 0.03, (courtZ0 + courtZ1) / 2); g.add(court);
  path(g, 0, courtZ1, D / 2, 0.18 * L, '#d4cbb8', 0.032);
  // 更大喷泉
  const fr = Math.min(0.09 * L, (courtZ1 - courtZ0) / 2 - 0.7), fz = courtZ1 - fr - 0.5;
  const basin = mesh(new THREE.CylinderGeometry(fr, fr + 0.15, 0.55, 32), mat('#e8e2d6')); basin.position.set(0, 0.28, fz); g.add(basin);
  const wat = mesh(new THREE.CircleGeometry(fr - 0.35, 32), mat('#4fbfe0', { roughness: 0.1 }), { cast: false }); wat.rotation.x = -Math.PI / 2; wat.position.set(0, 0.56, fz); g.add(wat);
  const sp = mesh(new THREE.CylinderGeometry(0.3, 0.5, 1.8, 12), mat('#e8e2d6')); sp.position.set(0, 1.1, fz); g.add(sp);
  const orb = mesh(new THREE.SphereGeometry(0.35, 12, 10), mat('#c9a227', { metalness: 0.5, roughness: 0.4 })); orb.position.set(0, 2.15, fz); g.add(orb);
  for (const [cx2, cc] of [[-0.14 * L, pick(rnd, CAR)], [0.14 * L, pick(rnd, CAR)], [0, pick(rnd, CAR)]]) { const car = makeCar(cc); car.position.set(cx2, 0, courtZ1 - 2.4); g.add(car); }
  for (const s of [-1, 1]) {
    g.add(box(1.0, 2.2, 1.0, mat('#d8d2c6'), s * (0.1 * L + 0.5), 1.1, D / 2 - 0.35));
    g.add(box(0.7, 0.35, 0.7, mat('#c9a227', { metalness: 0.35 }), s * (0.1 * L + 0.5), 2.35, D / 2 - 0.35));
  }
  // 更长反射泳池
  const pw = 0.36 * L, pd = 0.12 * L;
  pool(g, 0, mcz - msz / 2 - 0.14 * L - pd / 2 - 1.8, pw, pd);
  // 法式花坛（更大）
  const ps = 0.15 * L, pzc = (courtZ1 + D / 2) / 2 - 0.01 * L, pxc = 0.32 * L;
  const hm = mat('#356a2f'), fl = mat('#d4687a', { roughness: 0.8 }), fl2 = mat('#f2d06b', { roughness: 0.8 });
  for (const s of [-1, 1]) {
    const cx2 = s * pxc;
    g.add(box(ps, 0.5, 0.45, hm, cx2, 0.25, pzc - ps / 2)); g.add(box(ps, 0.5, 0.45, hm, cx2, 0.25, pzc + ps / 2));
    g.add(box(0.45, 0.5, ps, hm, cx2 - ps / 2, 0.25, pzc)); g.add(box(0.45, 0.5, ps, hm, cx2 + ps / 2, 0.25, pzc));
    const bed = flat(ps * 0.65, ps * 0.65, s > 0 ? fl : fl2, 0.05); bed.position.set(cx2, 0.05, pzc); g.add(bed);
    trees.push({ group: g, lx: cx2, lz: pzc, s: 0.55, kind: 1 });
  }
  // 密林：后排 + 侧院 + 第二排
  const tz2 = -D / 2 + 1.8, nT = Math.max(7, Math.round(W / 5));
  for (let x = -W / 2 + 1.8; x <= W / 2 - 1.8 + 0.01; x += (W - 3.6) / nT) if (Math.abs(x) > pw / 2 + 1.0) trees.push({ group: g, lx: x, lz: tz2, s: 0.95, kind: rnd() < 0.45 ? 1 : 0 });
  const nExtra = Math.round(L / 5) + 6;
  for (let i = 0; i < nExtra; i++) { const sd = i % 2 ? 1 : -1; trees.push({ group: g, lx: sd * (W / 2 - 2 - rnd() * 0.05 * L), lz: courtZ1 + 1.2 + rnd() * Math.max(0.5, D / 2 - courtZ1 - 3.5), s: 0.85 + rnd() * 0.4, kind: rnd() < 0.5 ? 1 : 0 }); }
  for (let x = -W / 2 + 3.5; x <= W / 2 - 3.5; x += 4.5) if (Math.abs(x) > pw / 2 + 2) trees.push({ group: g, lx: x + rnd(), lz: tz2 + 3.2, s: 0.95, kind: 0 });
  for (let i = 0; i < 8; i++) trees.push({ group: g, lx: (rnd() < 0.5 ? -1 : 1) * (W / 2 - 2.0 - rnd() * 0.05 * L), lz: -D / 2 + 2 + rnd() * 0.32 * D, s: 0.9 + rnd() * 0.35, kind: rnd() < 0.45 ? 1 : 0 });
  const top = Math.max(main.top + domeR + 1.6, rear.top, 4 * SH + 2.2);
  return { top, floors };
}

/* 地块 → 建筑 分派（每档独立 builder，palace 不落回 estate） */
function buildLot(g, info, rnd, trees, W, D) {
  const L = info.L;            // 建筑尺寸只取决于粉丝数（同一公式），地块长宽比只影响院子形状
  switch (info.type) {
    case 'shack': return buildShack(g, info, rnd, trees, L, W, D);
    case 'cottage': return buildCottage(g, info, rnd, trees, L, W, D);
    case 'townhouse': return buildTownhouse(g, info, rnd, trees, L, W, D);
    case 'villa': return buildVilla(g, info, rnd, trees, L, W, D);
    case 'mansion': return buildMansion(g, info, rnd, trees, L, W, D);
    case 'estate': return buildEstate(g, info, rnd, trees, L, W, D);
    case 'palace': return buildPalace(g, info, rnd, trees, L, W, D);
    default: return buildHouse(g, info, rnd, trees, L, W, D); // house / me
  }
}

/* car */
const carBodyGeo = new THREE.BoxGeometry(1.15, 0.55, 2.3), carCabGeo = new THREE.BoxGeometry(1.0, 0.45, 1.25);
function makeCar(color) {
  const c = new THREE.Group();
  const b = mesh(carBodyGeo, mat(color, { roughness: 0.4, metalness: 0.2 })); b.position.y = 0.45; c.add(b);
  const cab = mesh(carCabGeo, mat('#2b3640', { roughness: 0.2, metalness: 0.4 })); cab.position.set(0, 0.92, -0.15); c.add(cab);
  return c;
}

/* ------------------------------------------------------------- layout（有机布局：种子化初始位置 + 松弛推开，互不重叠、不压路） */
const PLAZA_R_DEFAULT = 9.5;
const ROAD_A_DEFAULT = [11, 15];
const SIDEWALK = 1.2, ROAD_W = 4, LOT_GAP = 1.2;
let PLAZA_R = PLAZA_R_DEFAULT;
let ROAD_A = ROAD_A_DEFAULT.slice();
let LAYOUT_R = 63;                      // 所有地块外缘的最大半径（相机取景 / 阴影 / 平移范围）
let ROADS = [];                         // 蜿蜒的放射道路：{ a0, pts:[{x,z}] }
const DRIVEWAYS = [];                   // 各家车道：{ pts, w }

// 中央广场和内环路按主人房屋占地自动撑开，邻居从环路外侧开始排。
function fitCenterForMe(meL) {
  const half = Math.max(0, Number(meL) || 0) / 2;
  // 普通体量仍用原来的小广场；只有主人房子开始顶到内环时才撑开。
  const defaultYard = ROAD_A_DEFAULT[0] - SIDEWALK;
  if (half + 0.6 <= defaultYard) {
    ROAD_A = ROAD_A_DEFAULT.slice();
    PLAZA_R = PLAZA_R_DEFAULT;
    return;
  }
  const gap = 2.4; // 撑开后，屋缘到人行道内侧的空隙
  const needInner = half + gap + SIDEWALK;
  const roadSpan = ROAD_A_DEFAULT[1] - ROAD_A_DEFAULT[0];
  ROAD_A = [needInner, needInner + roadSpan];
  PLAZA_R = Math.max(PLAZA_R_DEFAULT, needInner - SIDEWALK - 0.3);
}

function makeRoads(seed) {
  const r = mulberry(seed), n = 4, base = r() * Math.PI * 2;
  const ringMid = (ROAD_A[0] + ROAD_A[1]) / 2;
  ROADS = [];
  for (let k = 0; k < n; k++) {
    const a0 = base + (k / n) * Math.PI * 2 + (r() - 0.5) * 0.6;
    const amp = 0.16 + r() * 0.16, freq = 1 / (22 + r() * 18), ph = r() * 6.28, drift = (r() - 0.5) * 0.003;
    const th = (R) => a0 + amp * (Math.sin(R * freq + ph) - Math.sin(ringMid * freq + ph)) + drift * (R - ringMid);
    const pts = [];
    for (let R = ringMid; R <= 460; R += 2.5) { const t = th(R); pts.push({ x: R * Math.sin(t), z: -R * Math.cos(t) }); }
    ROADS.push({ a0, pts });
  }
}
// 到最近道路中心线的距离 + 最近点
function roadNearest(x, z) {
  let best = Infinity, bx = 0, bz = 0;
  for (const rd of ROADS) {
    const p = rd.pts;
    for (let i = 0; i < p.length - 1; i++) {
      const ax = p[i].x, az = p[i].z, vx = p[i + 1].x - ax, vz = p[i + 1].z - az;
      const t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / (vx * vx + vz * vz)));
      const px = ax + vx * t, pz = az + vz * t, d = (x - px) ** 2 + (z - pz) ** 2;
      if (d < best) { best = d; bx = px; bz = pz; }
    }
  }
  return { d: Math.sqrt(best), x: bx, z: bz };
}
// 沿折线生成扁平带状网格（道路 / 人行道 / 车道）
function ribbon(pts, w, y, material) {
  const pos = [], uv = [], idx = [];
  let acc = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    let tx = b.x - a.x, tz = b.z - a.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
    const nx = -tz, nz = tx;
    if (i > 0) acc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
    pos.push(pts[i].x + nx * w / 2, y, pts[i].z + nz * w / 2, pts[i].x - nx * w / 2, y, pts[i].z - nz * w / 2);
    uv.push(0, acc / w, 1, acc / w);
    if (i > 0) { const o = (i - 1) * 2; idx.push(o, o + 2, o + 1, o + 1, o + 2, o + 3); }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx); geo.computeVertexNormals();
  const m = new THREE.Mesh(geo, material); m.receiveShadow = true;
  if (m.geometry.attributes.normal.array[1] < 0) { material.side = THREE.DoubleSide; }
  return m;
}

function layoutLots(items, fixedObstacles = []) {
  const minR = ROAD_A[1] + SIDEWALK + 0.8;
  // 混合自然落位：按种子打乱，不按占地排序——去掉「越大越靠边」与「大宅全挤中心」两种强制偏向
  const sorted = [...items];
  const shuf = mulberry(0xA11A7 ^ sorted.length * 2654435761);
  for (let i = sorted.length - 1; i > 0; i--) { const j = Math.floor(shuf() * (i + 1)); const t = sorted[i]; sorted[i] = sorted[j]; sorted[j] = t; }
  const GA = 2.39996323;
  let cum = 0;
  sorted.forEach((it, i) => {
    const hr = mulberry(hashStr(it.handle) + 5);
    it.c = 0.5 * Math.hypot(it.W, it.D) + LOT_GAP / 2;
    const th = i * GA + (hr() - 0.5) * 1.1;
    cum += Math.PI * it.c * it.c * 1.25;                          // 仅按放置次序累积密度，与档位无关
    const r = Math.sqrt((minR + it.c) ** 2 + cum / Math.PI) + hr() * 8;
    it.tx = r * Math.sin(th); it.tz = -r * Math.cos(th);
    it.x = it.tx; it.z = it.tz; it.hr = hr;
  });
  const roadPush = (it) => {
    const n = roadNearest(it.x, it.z), need = it.c + ROAD_W / 2 + SIDEWALK + 0.3;
    if (n.d < need) {
      let dx = it.x - n.x, dz = it.z - n.z, d = Math.hypot(dx, dz);
      if (d < 1e-4) { dx = it.x; dz = it.z; d = Math.hypot(dx, dz) || 1; }
      it.x += dx / d * (need - n.d); it.z += dz / d * (need - n.d);
    }
  };
  const ITERS = 700 + 12 * sorted.length, PULL_END = Math.round(ITERS * 0.65);
  for (let iter = 0; iter < ITERS; iter++) {
    const pull = iter < PULL_END ? 0.04 : 0;
    if (pull) for (const it of sorted) { it.x += (it.tx - it.x) * pull; it.z += (it.tz - it.z) * pull; const r = Math.hypot(it.x, it.z); const k = 0.02 * pull / 0.04; it.x -= it.x * k * Math.max(0, 1 - (minR + it.c) / r); it.z -= it.z * k * Math.max(0, 1 - (minR + it.c) / r); }
    for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) {
      const A = sorted[i], B = sorted[j];
      let dx = B.x - A.x, dz = B.z - A.z, d = Math.hypot(dx, dz); const need = A.c + B.c;
      if (d >= need) continue;
      if (d < 1e-4) { dx = 1; dz = 0; d = 1; }
      const over = need - d, wa = B.c * B.c / (A.c * A.c + B.c * B.c);   // 小的让大的
      A.x -= dx / d * over * wa; A.z -= dz / d * over * wa;
      B.x += dx / d * over * (1 - wa); B.z += dz / d * over * (1 - wa);
    }
    // 预留公共设施脚打印：房屋被推开，设施本身不动
    for (const it of sorted) {
      for (const f of fixedObstacles) {
        let dx = it.x - f.x, dz = it.z - f.z, d = Math.hypot(dx, dz);
        const need = it.c + f.c + 0.8;
        if (d >= need) continue;
        if (d < 1e-4) { dx = it.x || 1; dz = it.z || 0; d = Math.hypot(dx, dz) || 1; }
        const over = need - d;
        it.x += dx / d * over; it.z += dz / d * over;
      }
    }
    for (const it of sorted) {
      const r = Math.hypot(it.x, it.z), need = minR + it.c;
      if (r < need) { const k = need / (r || 1); it.x *= k; it.z *= k; }
      roadPush(it);
    }
  }
  // 收尾：房屋互推 + 设施推开；设施清除放在最后（不被 roadPush 抵消），并带一点外扩
  for (let iter = 0; iter < 240; iter++) {
    for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) {
      const A = sorted[i], B = sorted[j];
      let dx = B.x - A.x, dz = B.z - A.z, d = Math.hypot(dx, dz); const need = A.c + B.c;
      if (d >= need) continue;
      if (d < 1e-4) { dx = 1; dz = 0; d = 1; }
      const over = need - d, wa = B.c * B.c / (A.c * A.c + B.c * B.c);
      A.x -= dx / d * over * wa; A.z -= dz / d * over * wa;
      B.x += dx / d * over * (1 - wa); B.z += dz / d * over * (1 - wa);
    }
    for (const it of sorted) {
      const r = Math.hypot(it.x, it.z), need = minR + it.c;
      if (r < need) { const k = need / (r || 1); it.x *= k; it.z *= k; }
      roadPush(it);
    }
    for (const it of sorted) {
      for (const f of fixedObstacles) {
        let dx = it.x - f.x, dz = it.z - f.z, d = Math.hypot(dx, dz);
        const need = it.c + f.c + 1.5;
        if (d >= need) continue;
        if (d < 1e-4) { dx = it.x || 1; dz = it.z || 0; d = Math.hypot(dx, dz) || 1; }
        const over = need - d;
        it.x += dx / d * over; it.z += dz / d * over;
        const rr = Math.hypot(it.x, it.z) || 1;
        it.x += it.x / rr * over * 0.4; it.z += it.z / rr * over * 0.4;
      }
    }
  }
  // 朝向：正面对着最近的道路（或中心环路），带一点随机偏转
  let overlaps = 0;
  for (const it of sorted) {
    const n = roadNearest(it.x, it.z), r = Math.hypot(it.x, it.z);
    const ringD = r - (ROAD_A[1] + 0.2);
    let vx, vz, ex, ez;
    if (ringD < n.d - ROAD_W / 2) { vx = -it.x / r; vz = -it.z / r; ex = it.x / r * (ROAD_A[1] + 0.2); ez = it.z / r * (ROAD_A[1] + 0.2); }
    else { vx = n.x - it.x; vz = n.z - it.z; const l = Math.hypot(vx, vz) || 1; vx /= l; vz /= l; ex = n.x - vx * (ROAD_W / 2 - 0.2); ez = n.z - vz * (ROAD_W / 2 - 0.2); }
    it.rot = Math.atan2(vx, vz) + (it.hr() - 0.5) * 0.35;
    // 车道：从地块正门口弯到路边
    const fx = it.x + Math.sin(it.rot) * it.D / 2, fz = it.z + Math.cos(it.rot) * it.D / 2;
    const dist = Math.hypot(ex - fx, ez - fz);
    if (dist > 0.6 && dist < 45) {
      const k = Math.min(4, dist / 2), cx = fx + Math.sin(it.rot) * k, cz = fz + Math.cos(it.rot) * k, pts = [];
      for (let t = 0; t <= 1.0001; t += 1 / 16) { const u = 1 - t; pts.push({ x: u * u * fx + 2 * u * t * cx + t * t * ex, z: u * u * fz + 2 * u * t * cz + t * t * ez }); }
      it.drive = { pts, w: Math.min(2.4, Math.max(1.0, it.L * 0.14)) };
    }
    for (const o of sorted) if (o !== it && Math.hypot(o.x - it.x, o.z - it.z) < o.c + it.c - 0.05) overlaps++;
  }
  // 车道不能穿过别人家的地块 / 预留设施
  const driveBlockers = sorted.concat(fixedObstacles.map((f) => ({
    x: f.x, z: f.z, rot: f.rot || 0,
    W: f.W != null ? f.W : f.c * 1.5,
    D: f.D != null ? f.D : f.c * 1.5,
  })));
  for (const it of sorted) {
    if (!it.drive) continue;
    const ok = it.drive.pts.every((p, i) => i < 2 || driveBlockers.every((o) => {
      if (o === it) return true;
      const dx = p.x - o.x, dz = p.z - o.z, c = Math.cos(o.rot), s = Math.sin(o.rot);
      return Math.abs(dx * c - dz * s) > o.W / 2 + 0.6 || Math.abs(dx * s + dz * c) > o.D / 2 + 0.6;
    }));
    if (ok) DRIVEWAYS.push(it.drive);
  }
  LAYOUT_R = Math.max(
    40,
    ...sorted.map((it) => Math.hypot(it.x, it.z) + it.c),
    ...fixedObstacles.map((f) => Math.hypot(f.x, f.z) + f.c),
  ) + 2;
  console.log('[layout] lots=%d overlaps=%d extent=%s', sorted.length, overlaps / 2, LAYOUT_R.toFixed(1));
}

function buildGround() {
  grassTex.repeat.set(700, 700);
  const ground = mesh(new THREE.PlaneGeometry(6000, 6000, 150, 150), new THREE.MeshStandardMaterial({ map: grassTex, roughness: 1 }), { cast: false }); ground.rotation.x = -Math.PI / 2; scene.add(ground);   // 细分：避免超大三角形导致阴影错位
  // plaza
  paveTex.repeat.set(1, 1);
  const plazaTex = paveTex.clone(); plazaTex.needsUpdate = true; plazaTex.repeat.set(4, 4);
  plazaTex.repeat.set(Math.max(4, Math.round(PLAZA_R / 2.4)), Math.max(4, Math.round(PLAZA_R / 2.4)));
  const plaza = mesh(new THREE.CircleGeometry(PLAZA_R + 0.3, 96), new THREE.MeshStandardMaterial({ map: plazaTex, roughness: 1 }), { cast: false });
  plaza.rotation.x = -Math.PI / 2; plaza.position.y = 0.02; scene.add(plaza);
  const ring = mesh(new THREE.RingGeometry(Math.max(0.4, PLAZA_R - 0.2), PLAZA_R + 0.1, 96), mat('#e2b04a', { roughness: 0.5, metalness: 0.3 }), { cast: false });
  ring.rotation.x = -Math.PI / 2; ring.position.y = 0.03; scene.add(ring);

  const asphalt = new THREE.MeshStandardMaterial({ map: asphaltTex, roughness: 0.95 });
  const side = new THREE.MeshStandardMaterial({ map: stoneTex, color: '#d2cdc2', roughness: 1 });
  stoneTex.repeat.set(1, 1);
  const ringMesh = (r0, r1, m, y) => { const rm = mesh(new THREE.RingGeometry(r0, r1, 160, 1), m, { cast: false }); rm.rotation.x = -Math.PI / 2; rm.position.y = y; scene.add(rm); };
  const roadTex = asphaltTex.clone(); roadTex.needsUpdate = true; roadTex.repeat.set(12, 12);
  const asphaltRing = new THREE.MeshStandardMaterial({ map: roadTex, roughness: 0.95 });
  {
    const [r0, r1] = ROAD_A;
    ringMesh(r0 - SIDEWALK, r0, side, 0.03); ringMesh(r1, r1 + SIDEWALK, side, 0.03);
    ringMesh(r0, r1, asphaltRing, 0.035);
    ringMesh(r0 - 0.12, r0, mat('#efece6'), 0.045); ringMesh(r1, r1 + 0.12, mat('#efece6'), 0.045);
  }
  const dashes = [];
  // 蜿蜒的放射状道路（带人行道）
  const roadTexR = asphaltTex.clone(); roadTexR.needsUpdate = true; roadTexR.repeat.set(1, 1);
  const roadMat = new THREE.MeshStandardMaterial({ map: roadTexR, roughness: 0.95 });
  for (const rd of ROADS) {
    const pts = rd.pts.filter((p, i) => i === 0 || Math.hypot(p.x, p.z) < LAYOUT_R + 160);
    scene.add(ribbon(pts, ROAD_W + SIDEWALK * 2, 0.03, side));
    scene.add(ribbon(pts, ROAD_W, 0.04, roadMat));
    let acc = 0;
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 1], p1 = pts[i], len = Math.hypot(p1.x - p0.x, p1.z - p0.z);
      acc += len; if (acc < 3.6 || Math.hypot(p1.x, p1.z) < ROAD_A[1] + 2) continue; acc = 0;
      dashes.push({ p: { x: p1.x, z: p1.z }, rot: Math.atan2(p1.x - p0.x, p1.z - p0.z) });
    }
  }
  {
    const [r0, r1] = ROAD_A, rc = (r0 + r1) / 2, n = Math.floor((2 * Math.PI * rc) / 3.6);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      if (ROADS.some((rd) => Math.abs(Math.atan2(Math.sin(a - rd.a0), Math.cos(a - rd.a0))) * rc < 3.5)) continue;
      dashes.push({ p: polar(rc, a), rot: -a + Math.PI / 2 });
    }
  }
  // 各家车道（弯曲，连到最近的道路）
  const dwMat = mat('#cbc3b2');
  for (const dw of DRIVEWAYS) scene.add(ribbon(dw.pts, dw.w, 0.036, dwMat));
  const dm = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.22, 1.5).rotateX(-Math.PI / 2), mat('#f4f1e8'), dashes.length);
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion();
  dashes.forEach((d, i) => { q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), d.radial ? d.rot : d.rot); m4.compose(new THREE.Vector3(d.p.x, 0.05, d.p.z), q, new THREE.Vector3(1, 1, 1)); dm.setMatrixAt(i, m4); });
  dm.receiveShadow = true; scene.add(dm);

  // plaza planters + flowers + benches：小广场沿用原半径；大宅撑开后放到屋缘和环路之间。
  const flowers = [];
  const planterR = PLAZA_R <= PLAZA_R_DEFAULT + 0.2 ? 8.15 : Math.max(8.15, PLAZA_R - 0.85);
  const planterN = planterR <= 9 ? 8 : Math.max(8, Math.round((2 * Math.PI * planterR) / 6.4));
  for (let i = 0; i < planterN; i++) {
    const a = (i / planterN) * Math.PI * 2 + Math.PI / planterN, p = polar(planterR, a);
    const pl = mesh(new THREE.CylinderGeometry(0.8, 0.85, 0.5, 20), mat('#b9b1a2')); pl.position.set(p.x, 0.25, p.z); scene.add(pl);
    const soil = mesh(new THREE.CircleGeometry(0.85, 20), mat('#5a4330'), { cast: false }); soil.rotation.x = -Math.PI / 2; soil.position.set(p.x, 0.51, p.z); scene.add(soil);
    for (let k = 0; k < 9; k++) { const r = Math.sqrt(Math.random()) * 0.7, t = Math.random() * 6.28; flowers.push([p.x + r * Math.cos(t), 0.62, p.z + r * Math.sin(t)]); }
  }
  const fm = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(0.16, 0), new THREE.MeshStandardMaterial({ roughness: 0.7 }), flowers.length);
  const fc = ['#ff6b6b', '#ffd166', '#ff9ff3', '#ffffff', '#c084fc', '#ff8c42'];
  flowers.forEach((f, i) => { m4.makeTranslation(f[0], f[1], f[2]); fm.setMatrixAt(i, m4); fm.setColorAt(i, new THREE.Color(fc[i % fc.length])); });
  fm.castShadow = true; scene.add(fm);
}

/* trees (instanced) */
function buildTrees(trees, lots) {
  const rnd = mulberry(42);
  const onRoad = (x, z, pad = 0) => {
    const R = Math.hypot(x, z);
    if (R < PLAZA_R + 1.2 + pad) return true;
    if (R > ROAD_A[0] - SIDEWALK - 0.6 - pad && R < ROAD_A[1] + SIDEWALK + 0.6 + pad) return true;
    if (roadNearest(x, z).d < ROAD_W / 2 + SIDEWALK + 0.8 + pad) return true;
    if (DRIVEWAYS.some((dw) => dw.pts.some((p) => (p.x - x) ** 2 + (p.z - z) ** 2 < (dw.w / 2 + 1 + pad) ** 2))) return true;
    return false;
  };
  const inLot = (x, z, pad = 0) => lots.some((l) => { const dx = x - l.x, dz = z - l.z; const lx = dx * Math.cos(l.rot) - dz * Math.sin(l.rot), lz = dx * Math.sin(l.rot) + dz * Math.cos(l.rot); return Math.abs(lx) < l.hw + pad && Math.abs(lz) < l.hd + pad; });
  const pts = [];
  scene.updateMatrixWorld(true);
  for (const t of trees) { if (t.group) { const v = new THREE.Vector3(t.lx, 0, t.lz).applyMatrix4(t.group.matrixWorld); pts.push({ x: v.x, z: v.z, s: t.s, kind: t.kind }); } else pts.push(t); }
  const CELL = 4, grid = new Map(), key = (i, j) => i * 100003 + j;
  const addPt = (p) => { const k = key(Math.floor(p.x / CELL), Math.floor(p.z / CELL)); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(p); };
  const far = (x, z, d) => {
    const ci = Math.floor(x / CELL), cj = Math.floor(z / CELL), r = Math.ceil(d / CELL);
    for (let i = ci - r; i <= ci + r; i++) for (let j = cj - r; j <= cj + r; j++) { const c = grid.get(key(i, j)); if (c) for (const p of c) if ((p.x - x) ** 2 + (p.z - z) ** 2 <= d * d) return false; }
    return true;
  };
  const push0 = pts.push.bind(pts);
  pts.push = (...a) => { for (const p of a) addPt(p); return push0(...a); };
  for (const p of pts) addPt(p);
  const TREE_MAX = Math.round(Math.min(2600, 900 + LAYOUT_R * 9));
  // street trees along sidewalks
  {
    const R = ROAD_A[1] + SIDEWALK + 0.9, n = Math.floor((2 * Math.PI * R) / 6);
    for (let i = 0; i < n; i++) { const p = polar(R, (i / n) * Math.PI * 2 + 0.05); if (!inLot(p.x, p.z, 0.3) && !onRoad(p.x, p.z, -0.6) && far(p.x, p.z, 3)) pts.push({ x: p.x, z: p.z, s: 0.8 + rnd() * 0.25, kind: 0 }); }
  }
  for (const rd of ROADS) {   // 行道树
    let acc = 0;
    for (let i = 1; i < rd.pts.length; i++) {
      const p0 = rd.pts[i - 1], p1 = rd.pts[i], len = Math.hypot(p1.x - p0.x, p1.z - p0.z);
      acc += len; if (acc < 7) continue; acc = 0;
      if (Math.hypot(p1.x, p1.z) > LAYOUT_R + 40) break;
      const nx = -(p1.z - p0.z) / len, nz = (p1.x - p0.x) / len, off = ROAD_W / 2 + SIDEWALK + 1.4;
      for (const sd of [-1, 1]) { const x = p1.x + nx * off * sd, z = p1.z + nz * off * sd; if (!inLot(x, z, 0.5) && !onRoad(x, z, -0.9) && far(x, z, 3)) pts.push({ x, z, s: 0.8 + rnd() * 0.25, kind: 0 }); }
    }
  }
  // fill: neighbourhood + forest edge
  for (let i = 0; i < TREE_MAX * 13 && pts.length < TREE_MAX; i++) {
    const R = (ROAD_A[1] + SIDEWALK + 2) + Math.sqrt(rnd()) * (LAYOUT_R + 130), a = rnd() * Math.PI * 2, p = polar(R, a);
    const density = R < LAYOUT_R - 8 ? 0.35 : R < LAYOUT_R + 12 ? 0.55 : 0.8;
    if (rnd() > density) continue;
    if (onRoad(p.x, p.z) || inLot(p.x, p.z, 0.6)) continue;
    if (!far(p.x, p.z, R < LAYOUT_R - 6 ? 3.4 : 2.8)) continue;
    pts.push({ x: p.x, z: p.z, s: 0.75 + rnd() * 0.6, kind: rnd() < (R > 60 ? 0.45 : 0.25) ? 1 : 0 });
  }
  const leafCols = ['#4f8f3a', '#5d9c41', '#3f7d33', '#6aa84f', '#73a843', '#487f2f'];
  const coniferCols = ['#2f6b3a', '#3a7743', '#2a5f35'];
  const kinds = [0, 1].map((k) => pts.filter((p) => p.kind === k));
  const trunkGeo = new THREE.CylinderGeometry(0.18, 0.26, 1.6, 6).translate(0, 0.8, 0);
  const leafGeo = new THREE.IcosahedronGeometry(1.5, 1).translate(0, 2.7, 0);
  const coneGeo = new THREE.ConeGeometry(1.25, 3.6, 8).translate(0, 3.0, 0);
  const trunkM = mat('#6d4c33'), leafM = new THREE.MeshStandardMaterial({ roughness: 0.9, flatShading: true });
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
  const trunk = new THREE.InstancedMesh(trunkGeo, trunkM, pts.length);
  trunk.castShadow = true;
  let ti = 0;
  kinds.forEach((list, k) => {
    const im = new THREE.InstancedMesh(k ? coneGeo : leafGeo, leafM, list.length);
    list.forEach((p, i) => {
      q.setFromAxisAngle(up, rnd() * 6.28);
      const s = p.s, sy = s * (k ? 1 + rnd() * 0.3 : 0.9 + rnd() * 0.25);
      m4.compose(new THREE.Vector3(p.x, 0, p.z), q, new THREE.Vector3(s, sy, s));
      im.setMatrixAt(i, m4); trunk.setMatrixAt(ti++, m4);
      im.setColorAt(i, new THREE.Color(pick(rnd, k ? coniferCols : leafCols)));
    });
    im.castShadow = true; im.receiveShadow = true; scene.add(im);
  });
  scene.add(trunk);
}

/* ------------------------------------------------------------- public amenities（湖/公园/商场等，仅场景道具，不进图例） */
const AMENITIES = [];                   // { kind, name, x, z, rot, W, D, c, group }
const BUILD_ID = 'amenity-lake-wide-v7';  // wide XZ ellipse lake (CircleGeometry XY→scale rx,rz,1)

/** 公共设施设计规格（脚打印大，默认相机可读） */
function amenitySpecs() {
  return [
    { kind: 'lake',   name: '湖',   W: 170, D: 130, dW: 36, dD: 28, build: buildAmenityLake },
    { kind: 'park',   name: '公园', W: 86,  D: 68, dW: 22, dD: 18, build: buildAmenityPark },
    { kind: 'mall',   name: '商场', W: 104, D: 82, dW: 28, dD: 22, build: buildAmenityMall },
    { kind: 'school', name: '学校', W: 76,  D: 63, dW: 18, dD: 16, build: buildAmenitySchool },
    { kind: 'sports', name: '运动场', W: 94,  D: 68, dW: 26, dD: 18, build: buildAmenitySports },
    { kind: 'tennis', name: '网球场', W: TENNIS_COURT_W, D: TENNIS_COURT_D, dW: 24, dD: 16, build: buildAmenityTennis },
  ];
}

/**
 * 先占中环 6 个大脚打印（房屋 layoutLots 会绕开）。
 * 角度均分 + 半径交错；自碰推开；失败则强制 mid-ring，保证永远 6 个。
 */
function reserveAmenities() {
  const specs = amenitySpecs();
  const n = specs.length;
  const rnd = mulberry(0xA7E171 ^ (n * 9973));
  const baseA = rnd() * Math.PI * 2;
  const reserved = [];

  for (let i = 0; i < n; i++) {
    const spec = specs[i];
    const c = 0.5 * Math.hypot(spec.W, spec.D) + LOT_GAP / 2;
    // 中环：越过环路+设施半径，但不贴外圈（约 130–170）
    const R = 198 + (i % 2) * 32 + (rnd() - 0.5) * 8;
    const a = baseA + (i / n) * Math.PI * 2 + (rnd() - 0.5) * 0.1;
    const x = R * Math.sin(a), z = -R * Math.cos(a);
    reserved.push({
      kind: spec.kind, name: spec.name,
      W: spec.W, D: spec.D, dW: spec.dW, dD: spec.dD, build: spec.build,
      x, z, c, rot: 0,
    });
  }

  // 设施彼此推开，并夹在环路外侧 / 中环上限内侧
  for (let iter = 0; iter < 120; iter++) {
    for (let i = 0; i < reserved.length; i++) {
      for (let j = i + 1; j < reserved.length; j++) {
        const A = reserved[i], B = reserved[j];
        let dx = B.x - A.x, dz = B.z - A.z, d = Math.hypot(dx, dz);
        const need = A.c + B.c + 3;
        if (d >= need) continue;
        if (d < 1e-4) { dx = 1; dz = 0; d = 1; }
        const over = (need - d) * 0.5;
        A.x -= dx / d * over; A.z -= dz / d * over;
        B.x += dx / d * over; B.z += dz / d * over;
      }
      const it = reserved[i];
      const r = Math.hypot(it.x, it.z);
      const minR = ROAD_A[1] + SIDEWALK + it.c + 3;
      if (r < minR) { const k = minR / (r || 1); it.x *= k; it.z *= k; }
      const maxR = 245;
      const r2 = Math.hypot(it.x, it.z);
      if (r2 > maxR) { const k = maxR / r2; it.x *= k; it.z *= k; }
      // 避开放射道路中心线
      const rn = roadNearest(it.x, it.z);
      const needRoad = it.c + ROAD_W / 2 + SIDEWALK + 1.2;
      if (rn.d < needRoad) {
        let dx = it.x - rn.x, dz = it.z - rn.z, d = Math.hypot(dx, dz);
        if (d < 1e-4) { dx = it.x; dz = it.z; d = Math.hypot(dx, dz) || 1; }
        it.x += dx / d * (needRoad - rn.d);
        it.z += dz / d * (needRoad - rn.d);
      }
    }
  }

  // 朝向最近道路；若仍重叠则强制 mid-ring 角度兜底
  for (let i = 0; i < reserved.length; i++) {
    const it = reserved[i];
    const rn = roadNearest(it.x, it.z);
    let rot = Math.atan2(rn.x - it.x, rn.z - it.z);
    if (!Number.isFinite(rot)) rot = Math.atan2(it.x, -it.z) + Math.PI;
    it.rot = rot + (rnd() - 0.5) * 0.3;
  }

  // 兜底：任何仍与同伴严重重叠的槽位，强制到干净 mid-ring 角
  for (let i = 0; i < reserved.length; i++) {
    const it = reserved[i];
    let bad = false;
    const minR = ROAD_A[1] + SIDEWALK + it.c + 3;
    if (Math.hypot(it.x, it.z) < minR - 0.5) bad = true;
    for (let j = 0; j < reserved.length; j++) {
      if (i === j) continue;
      const o = reserved[j];
      if (Math.hypot(it.x - o.x, it.z - o.z) < it.c + o.c - 1) { bad = true; break; }
    }
    if (!bad && roadNearest(it.x, it.z).d < it.c + ROAD_W / 2 + SIDEWALK + 0.5) bad = true;
    if (!bad) continue;
    const R = 210 + (i % 2) * 32;
    const a = baseA + (i / n) * Math.PI * 2 + 0.2;
    it.x = R * Math.sin(a); it.z = -R * Math.cos(a);
    const rn = roadNearest(it.x, it.z);
    it.rot = Math.atan2(rn.x - it.x, rn.z - it.z) || (Math.atan2(it.x, -it.z) + Math.PI);
    console.warn('[amenities] forced mid-ring fallback for', it.kind, 'at', it.x.toFixed(1), it.z.toFixed(1));
  }

  console.log('[amenities] reserved=%d radii=%s', reserved.length,
    reserved.map((r) => Math.hypot(r.x, r.z).toFixed(0)).join(','));
  return reserved;
}

function buildAmenityLake(g, rnd) {
  // 宽椭圆湖面：CircleGeometry 在 XY，.scale(rx, rz, 1) 后 rotation.x=-PI/2 落到 XZ
  // 设计尺寸约 36×28（shore ±18×±14），落位放大到 ~170×130
  const shore = mesh(new THREE.CircleGeometry(1.08, 48).scale(18, 14, 1), mat('#c9b896', { roughness: 1 }), { cast: false });
  shore.rotation.x = -Math.PI / 2; shore.position.y = 0.03; g.add(shore);
  const water = mesh(new THREE.CircleGeometry(1, 48).scale(16.5, 12.8, 1), mat('#2f9fd6', { roughness: 0.08, metalness: 0.15 }), { cast: false });
  water.rotation.x = -Math.PI / 2; water.position.y = 0.055; g.add(water);
  const deep = mesh(new THREE.CircleGeometry(1, 32).scale(10, 7.8, 1), mat('#1e7eb0', { roughness: 0.05, metalness: 0.2 }), { cast: false });
  deep.rotation.x = -Math.PI / 2; deep.position.y = 0.06; g.add(deep);
  // 岸边石块 / 芦苇点（沿水面椭圆边缘）
  const rockM = mat('#8a8578'), reedM = mat('#5a8a3a');
  for (let i = 0; i < 14; i++) {
    const t = rnd() * Math.PI * 2, rr = 0.7 + rnd() * 0.35;
    const x = Math.cos(t) * 16.5 * rr, z = Math.sin(t) * 12.8 * rr;
    const rk = mesh(new THREE.IcosahedronGeometry(0.35 + rnd() * 0.25, 0), rockM);
    rk.position.set(x, 0.2, z); rk.scale.y = 0.6 + rnd() * 0.4; g.add(rk);
    if (rnd() < 0.5) {
      const reed = box(0.12, 0.9 + rnd() * 0.5, 0.12, reedM, x * 0.92, 0.5, z * 0.92, { cast: false });
      g.add(reed);
    }
  }
  // 小木码头（靠南岸 +Z）
  const dock = box(2.2, 0.18, 5.5, mat('#8b6914'), 0, 0.12, 13.5, { cast: false }); g.add(dock);
  g.add(box(0.2, 0.9, 0.2, mat('#6b4e28'), -0.9, 0.5, 15.8));
  g.add(box(0.2, 0.9, 0.2, mat('#6b4e28'), 0.9, 0.5, 15.8));
}

function buildAmenityPark(g, rnd) {
  // 深绿草坪 + 弯道 + 树木 + 长椅
  const lawn = flat(20, 16, mat('#4a9a3c', { roughness: 1 }), 0.04); g.add(lawn);
  const pathM = mat('#d5cbb8');
  // 十字小径
  g.add(flat(2.0, 14, pathM, 0.05));
  const cross = flat(16, 1.8, pathM, 0.05); g.add(cross);
  // 中心小花坛
  const bed = mesh(new THREE.CylinderGeometry(1.6, 1.7, 0.35, 20), mat('#b9b1a2')); bed.position.y = 0.2; g.add(bed);
  const soil = mesh(new THREE.CircleGeometry(1.55, 20), mat('#5a4330'), { cast: false });
  soil.rotation.x = -Math.PI / 2; soil.position.y = 0.39; g.add(soil);
  const fm = ['#ff6b6b', '#ffd166', '#ff9ff3', '#ffffff'];
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2, fl = mesh(new THREE.IcosahedronGeometry(0.18, 0), mat(fm[i % fm.length]));
    fl.position.set(Math.cos(a) * 0.9, 0.55, Math.sin(a) * 0.9); g.add(fl);
  }
  // 树木（公园自带，不依赖全局 fill）
  const leafM = new THREE.MeshStandardMaterial({ color: '#4f8f3a', roughness: 0.9, flatShading: true });
  const trunkM = mat('#6d4c33');
  const spots = [[-6, -4], [6, -5], [-7, 4], [7, 3.5], [-3, 6], [4, 5.5], [-5, 0], [5, -1]];
  for (const [x, z] of spots) {
    const s = 0.85 + rnd() * 0.35;
    const tr = mesh(new THREE.CylinderGeometry(0.18 * s, 0.26 * s, 1.6 * s, 6), trunkM);
    tr.position.set(x, 0.8 * s, z); g.add(tr);
    const leaf = mesh(new THREE.IcosahedronGeometry(1.4 * s, 1), leafM);
    leaf.position.set(x, 2.5 * s, z); g.add(leaf);
  }
  // 长椅
  const benchM = mat('#6b5344');
  for (const [x, z, ry] of [[-3.5, -2.2, 0], [3.5, 2.2, Math.PI / 2]]) {
    const b = new THREE.Group();
    b.add(box(1.6, 0.12, 0.45, benchM, 0, 0.45, 0));
    b.add(box(1.6, 0.45, 0.1, benchM, 0, 0.7, -0.2));
    b.position.set(x, 0, z); b.rotation.y = ry; g.add(b);
  }
}

function buildAmenityMall(g, rnd) {
  // 大体量商业盒 + 彩色招牌条 + 侧翼 + 停车场
  const wall = mat('#d8d2c8', { roughness: 0.85 });
  const accent = mat(pick(rnd, ['#e85d4c', '#3d8bfd', '#f0a202', '#7b5ea7']));
  const glass = mat('#7ec8e3', { roughness: 0.15, metalness: 0.35 });
  // 主楼
  const mallMain = box(16, 7.2, 10, wall, 0, 3.6, -1.5); mallMain.userData.bld = true; g.add(mallMain);
  g.add(box(16.4, 0.5, 10.4, mat('#9aa0a6'), 0, 7.35, -1.5));           // 平屋顶
  g.add(box(14, 1.2, 0.35, accent, 0, 5.8, 3.55));                         // 招牌条
  // 玻璃幕墙带
  for (let i = -2; i <= 2; i++) g.add(box(2.4, 2.8, 0.2, glass, i * 2.9, 3.2, 3.52));
  // 入口雨棚
  g.add(box(5, 0.25, 2.2, mat('#6a7076'), 0, 2.6, 4.6));
  g.add(box(0.25, 2.5, 0.25, mat('#6a7076'), -2.2, 1.25, 5.4));
  g.add(box(0.25, 2.5, 0.25, mat('#6a7076'), 2.2, 1.25, 5.4));
  // 侧翼矮馆
  const mallWing = box(6, 4.2, 7, wall, -11, 2.1, -1); mallWing.userData.bld = true; g.add(mallWing);
  g.add(box(6.2, 0.35, 7.2, mat('#9aa0a6'), -11, 4.35, -1));
  // 屋顶空调机
  for (const [x, z] of [[-4, -2], [3, -3], [5, 0]]) g.add(box(1.4, 0.9, 1.1, mat('#8a9096'), x, 7.9, z + -1.5));
  // 停车场（前方）
  const lot = flat(22, 9, mat('#4a4e52', { roughness: 0.95 }), 0.035); lot.position.set(0, 0.035, 8.5); g.add(lot);
  const lineM = mat('#e8e4dc');
  for (let i = -4; i <= 4; i++) {
    const ln = flat(0.12, 4.2, lineM, 0.045); ln.position.set(i * 2.2, 0.045, 7.2); g.add(ln);
  }
  // 几辆停着的车
  for (let i = 0; i < 5; i++) {
    const car = makeCar(pick(rnd, ['#c0392b', '#2980b9', '#27ae60', '#f39c12', '#7f8c8d']));
    car.position.set(-8 + i * 3.5 + rnd() * 0.3, 0.04, 7.0 + (i % 2) * 2.2);
    car.rotation.y = Math.PI + (rnd() - 0.5) * 0.1;
    g.add(car);
  }
}

function buildAmenitySchool(g, rnd) {
  // 砖红教学楼 + 操场沙地 + 旗杆
  const brick = mat('#c4714a', { roughness: 0.9 });
  const roof = mat('#5a6068');
  const schoolMain = box(14, 5.5, 7, brick, 0, 2.75, -2); schoolMain.userData.bld = true; g.add(schoolMain);
  g.add(box(14.4, 0.4, 7.4, roof, 0, 5.7, -2));
  // 窗户
  const glass = mat('#a8d4e8', { roughness: 0.2, metalness: 0.25 });
  for (let row = 0; row < 2; row++) for (let col = -2; col <= 2; col++) {
    g.add(box(1.5, 1.3, 0.15, glass, col * 2.4, 1.6 + row * 2.2, 1.55));
  }
  // 门廊
  g.add(box(3.2, 2.4, 1.5, mat('#d4cfc4'), 0, 1.2, 2.2));
  g.add(box(3.6, 0.2, 1.8, roof, 0, 2.5, 2.2));
  // 操场
  const yard = flat(12, 8, mat('#d2b48c', { roughness: 1 }), 0.04); yard.position.set(0, 0.04, 6); g.add(yard);
  // 简易滑梯 / 攀爬架色块
  g.add(box(0.3, 2.2, 0.3, mat('#e74c3c'), -3, 1.1, 6));
  g.add(box(2.5, 0.15, 0.8, mat('#e74c3c'), -2.0, 2.0, 6));
  g.add(box(0.3, 1.2, 0.3, mat('#3498db'), 2.5, 0.6, 5.5));
  g.add(box(0.3, 1.2, 0.3, mat('#3498db'), 3.5, 0.6, 5.5));
  g.add(box(1.3, 0.12, 0.12, mat('#2c3e50'), 3.0, 1.2, 5.5));
  // 旗杆
  g.add(box(0.1, 5, 0.1, mat('#d9dde0', { metalness: 0.4 }), 5.5, 2.5, 2.5));
  g.add(box(1.2, 0.7, 0.08, mat('#e74c3c'), 6.15, 4.6, 2.5));
}

function buildAmenitySports(g, rnd) {
  // 运动场：绿茵 + 白线 + 球门
  g.add(flat(24, 16, mat('#c45c3e', { roughness: 0.95 }), 0.03));         // 外圈跑道底色
  g.add(flat(18, 10, mat('#3d8f3a', { roughness: 1 }), 0.045));            // 球场
  const line = mat('#f4f1ea');
  const mid = flat(17.5, 0.18, line, 0.055); g.add(mid);
  const circle = mesh(new THREE.RingGeometry(2.2, 2.4, 32), line, { cast: false });
  circle.rotation.x = -Math.PI / 2; circle.position.y = 0.055; g.add(circle);
  for (const [x, z, w, d] of [[-8.7, 0, 0.18, 10], [8.7, 0, 0.18, 10], [0, -5, 17.5, 0.18], [0, 5, 17.5, 0.18]]) {
    const ln = flat(w, d, line, 0.055); ln.position.set(x, 0.055, z); g.add(ln);
  }
  const post = mat('#eceff1');
  for (const s of [-1, 1]) {
    g.add(box(0.18, 2.2, 0.18, post, s * 8.5, 1.1, -2.2));
    g.add(box(0.18, 2.2, 0.18, post, s * 8.5, 1.1, 2.2));
    g.add(box(0.18, 0.18, 4.4, post, s * 8.5, 2.2, 0));
  }
}


function buildAmenityTennis(g, rnd) {
  // 俯视可读：蓝硬地球场 + 绿缓冲带 + 白线 + 球网 + 围网（设计约 24×16）
  g.add(flat(24, 16, mat('#4f8f45', { roughness: 1 }), 0.03));             // 外围草坪缓冲
  g.add(flat(18, 10, mat('#3a6fb5', { roughness: 0.82 }), 0.045));         // 蓝色硬地球场
  const line = mat('#f4f1ea');
  // 外框 + 双打边线 + 发球线 + 中线
  for (const [x, z, w, d] of [
    [0, -5, 18, 0.16], [0, 5, 18, 0.16], [-9, 0, 0.16, 10], [9, 0, 0.16, 10],
    [-6.4, 0, 0.12, 10], [6.4, 0, 0.12, 10],
    [0, -1.8, 12.8, 0.12], [0, 1.8, 12.8, 0.12],
    [0, 0, 0.12, 3.6],
  ]) {
    const ln = flat(w, d, line, 0.055); ln.position.set(x, 0.055, z); g.add(ln);
  }
  // 球网
  const post = mat('#eceff1');
  g.add(box(0.22, 1.55, 0.22, post, -9.15, 0.78, 0));
  g.add(box(0.22, 1.55, 0.22, post, 9.15, 0.78, 0));
  g.add(box(18.3, 1.05, 0.05, mat('#1c1c1c', { roughness: 0.65, transparent: true, opacity: 0.5 }), 0, 0.72, 0));
  g.add(box(18.3, 0.08, 0.08, mat('#f0f0f0'), 0, 1.25, 0));
  // 围网（矩形围栏 + 立柱，俯视清楚）
  const fence = mat('#9aa3a8', { metalness: 0.4, roughness: 0.5 });
  const fh = 2.5, halfW = 11.5, halfD = 7.5;
  const tennisFences = [];
  for (const [x, z, w, d] of [
    [0, -halfD, halfW * 2, 0.1], [0, halfD, halfW * 2, 0.1],
    [-halfW, 0, 0.1, halfD * 2], [halfW, 0, 0.1, halfD * 2],
  ]) {
    g.add(box(w, fh, d, fence, x, fh / 2, z, { cast: false }));
    tennisFences.push({ x, z, hw: w / 2, hd: d / 2 });
  }
  g.userData.fenceColliders = tennisFences;
  for (let i = -2; i <= 2; i++) {
    g.add(box(0.16, fh + 0.2, 0.16, post, i * 4.5, (fh + 0.2) / 2, -halfD));
    g.add(box(0.16, fh + 0.2, 0.16, post, i * 4.5, (fh + 0.2) / 2, halfD));
  }
  for (let i = -1; i <= 1; i++) {
    g.add(box(0.16, fh + 0.2, 0.16, post, -halfW, (fh + 0.2) / 2, i * 3.5));
    g.add(box(0.16, fh + 0.2, 0.16, post, halfW, (fh + 0.2) / 2, i * 3.5));
  }
  // 入口缺口标记（一侧矮门）
  g.add(box(2.2, 0.15, 0.15, post, 0, 0.15, halfD));
}

/** 在预留槽位上建造可见网格；槽位不足时强制 mid-ring，绝不静默跳过 */
function placeAmenities(reserved) {
  const rnd = mulberry(0xA7E171 ^ 424242);
  const specs = amenitySpecs();
  const slots = (reserved && reserved.length) ? reserved.slice() : [];

  // 保证 6 个：缺则强制 mid-ring
  while (slots.length < specs.length) {
    const i = slots.length;
    const spec = specs[i];
    const c = 0.5 * Math.hypot(spec.W, spec.D) + LOT_GAP / 2;
    const R = 212 + (i % 2) * 30;
    const a = (i / specs.length) * Math.PI * 2 + 0.4;
    console.warn('[amenities] placeAmenities forced slot for', spec.kind);
    slots.push({
      ...spec, x: R * Math.sin(a), z: -R * Math.cos(a), c, rot: a + Math.PI,
    });
  }

  const placedLots = [];
  AMENITIES.length = 0;
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    let slot = slots.find((s) => s.kind === spec.kind) || slots[i];
    if (!slot) {
      // 理论上不会到这；再兜一层
      const c = 0.5 * Math.hypot(spec.W, spec.D) + LOT_GAP / 2;
      const R = 220, a = (i / specs.length) * Math.PI * 2;
      slot = { x: R * Math.sin(a), z: -R * Math.cos(a), rot: a + Math.PI, W: spec.W, D: spec.D, c };
      console.warn('[amenities] ultimate fallback for', spec.kind);
    }
    const g = new THREE.Group();
    g.position.set(slot.x, 0, slot.z);
    g.rotation.y = slot.rot || 0;
    g.userData.amenity = spec.kind;
    spec.build(g, rnd);
    const sx = spec.W / spec.dW, sz = spec.D / spec.dD;
    g.scale.set(sx, Math.min(1.65, Math.sqrt(sx * sz)), sz);
    scene.add(g);
    const c = slot.c != null ? slot.c : (0.5 * Math.hypot(spec.W, spec.D) + LOT_GAP / 2);
    const rec = { kind: spec.kind, name: spec.name, x: slot.x, z: slot.z, rot: slot.rot || 0, W: spec.W, D: spec.D, c, group: g };
    AMENITIES.push(rec);
    placedLots.push({ x: slot.x, z: slot.z, rot: slot.rot || 0, hw: spec.W / 2, hd: spec.D / 2 });
    LAYOUT_R = Math.max(LAYOUT_R, Math.hypot(slot.x, slot.z) + c + 2);
  }
  console.log('[amenities] build=%s placed=%d kinds=%s extents=%s', BUILD_ID, AMENITIES.length, AMENITIES.map((a) => a.kind).join(','), LAYOUT_R.toFixed(1));
  if (AMENITIES.length !== 6) console.error('[amenities] expected 6, got', AMENITIES.length);
  return placedLots;
}

/* ------------------------------------------------------------- state */
const houses = [];       // {info, group, anchor, label, top, footR}
const pickables = [];
let labelsAll = false;   // 默认只显示我家的标签；其他房子悬停/轻点时显示浮层
const selRing = mesh(new THREE.RingGeometry(1, 1.12, 72), new THREE.MeshBasicMaterial({ color: '#2f80ed', transparent: true, opacity: 0.9, depthWrite: false }), { cast: false, receive: false });
selRing.rotation.x = -Math.PI / 2; selRing.visible = false; scene.add(selRing);

function makeLabel(info) {
  const el = document.createElement('div');
  el.className = 'lbl' + (info.isMe ? ' me' : '') + (info.ratio < 1 ? ' down' : '');
  // Unified plate: circular avatar + name/@handle in one DOM chip (no separate 3D sprite in walk).
  const av = document.createElement('span');
  av.className = 'av';
  const initial = ((info.name || info.handle || '?') + '').trim().charAt(0).toUpperCase() || '?';
  if (info.avatar_url) {
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.src = info.avatar_url;
    img.onerror = () => { img.remove(); av.textContent = initial; av.classList.add('av-fallback'); };
    av.appendChild(img);
  } else {
    av.textContent = initial;
    av.classList.add('av-fallback');
  }
  const meta = document.createElement('span');
  meta.className = 'meta';
  const n = document.createElement('span'); n.className = 'n'; n.textContent = info.isMe ? '🏠 ' + info.name + '（我）' : info.name;
  const rc = document.createElement('em'); rc.className = 'rc'; rc.textContent = TYPE_CN[info.type] || '';
  const h = document.createElement('span'); h.className = 'h'; h.textContent = '@' + info.handle;
  const f = document.createElement('span'); f.className = 'f'; f.textContent = '粉丝 ' + fmtCN(info.followers);
  if (!info.isMe) {
    const r = document.createElement('em'); r.className = 'r'; r.textContent = '是我的 ' + fmtRatio(info.ratio); f.appendChild(r);
  }
  meta.append(n, rc, h, f);
  el.append(av, meta);
  $('labels').appendChild(el);
  return el;
}

/* 每栋房子按材质合并静态网格，大幅减少 draw call（几十栋时手机也流畅） */
function mergeHouse(g) {
  g.updateMatrixWorld(true);
  const buckets = new Map();
  g.traverse((o) => {
    if (!o.isMesh || o.isInstancedMesh || Array.isArray(o.material)) return;
    const k = o.material.uuid + '|' + (o.userData.bld ? 1 : 0) + (o.castShadow ? 1 : 0) + (o.receiveShadow ? 1 : 0);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(o);
  });
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    const geos = list.map((m) => {
      const gg = m.geometry.index ? m.geometry.toNonIndexed() : m.geometry.clone();
      gg.applyMatrix4(m.matrixWorld);
      for (const a of Object.keys(gg.attributes)) if (a !== 'position' && a !== 'normal' && a !== 'uv') gg.deleteAttribute(a);
      if (!gg.attributes.uv) gg.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(gg.attributes.position.count * 2), 2));
      if (!gg.attributes.normal) gg.computeVertexNormals();
      gg.clearGroups();
      return gg;
    });
    const merged = mergeGeometries(geos, false);
    geos.forEach((x) => x.dispose());
    if (!merged) continue;
    const mm = new THREE.Mesh(merged, list[0].material);
    mm.castShadow = list[0].castShadow; mm.receiveShadow = list[0].receiveShadow; mm.userData.bld = !!list[0].userData.bld;
    for (const m of list) m.parent.remove(m);
    g.add(mm);
  }
}

function placeHouse(info, slot) {
  const g = new THREE.Group();
  const rnd = mulberry(hashStr(info.handle) + 11);
  const trees = [];
  const res = buildLot(g, info, rnd, trees, info.W ?? info.L, info.D ?? info.L);
  mergeHouse(g);
  const p = slot ? new THREE.Vector3(slot.x, 0, slot.z) : new THREE.Vector3();
  g.position.copy(p);
  g.rotation.y = slot ? slot.rot : 0;
  scene.add(g);
  const h = { info, group: g, top: res.top, footR: 0.5 * Math.hypot(info.W ?? info.L, info.D ?? info.L) + 0.3, floors: res.floors, slot, trees, anchor: info.isMe ? new THREE.Vector3(p.x, 0.5, p.z - (info.D ?? info.L) / 2 - 0.6) : new THREE.Vector3(p.x, res.top + 1.0, p.z) };   // 我的标签挂在地块北缘，不遮住房子
  g.traverse((o) => { if (o.isMesh) { o.userData.house = h; pickables.push(o); } });
  h.label = makeLabel(info);
  h.label.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') { setActive(h); showTooltip(h, e.clientX, e.clientY); } });
  h.label.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') showTooltip(h, e.clientX, e.clientY); });
  h.label.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { hideTooltip(); setActive(selected); } });
  h.label.addEventListener('click', (e) => { e.stopPropagation(); openCard(h); showTooltip(h, e.clientX, e.clientY); });
  enqueueAvatarPlate(h);
  houses.push(h);
  return h;
}

// 调试：每栋建筑主体（墙+屋顶+地基）在本地坐标下的包围盒
window.__houseStats = () => houses.map((h) => {
  const g = h.group, pos = g.position.clone(), rot = g.rotation.y;
  g.position.set(0, 0, 0); g.rotation.y = 0; g.updateMatrixWorld(true);
  const bb = new THREE.Box3();
  g.traverse((o) => { if (o.isMesh && o.userData.bld) bb.expandByObject(o); });
  g.position.copy(pos); g.rotation.y = rot; g.updateMatrixWorld(true);
  const i = h.info;
  return { handle: i.handle, followers: i.followers, r: +i.ratio.toFixed(3), type: i.type, L: +i.L.toFixed(2), lotW: +(i.W ?? i.L).toFixed(2), lotD: +(i.D ?? i.L).toFixed(2), bw: +(bb.max.x - bb.min.x).toFixed(4), bd: +(bb.max.z - bb.min.z).toFixed(4) };
});

/* ------------------------------------------------------------- tooltip / card / selection */
let active = null, selected = null;
function setActive(h) {
  if (active && active.label) active.label.classList.remove('active');
  active = h || null;
  if (active) {
    active.label.classList.add('active');
    selRing.visible = true;
    selRing.position.set(active.group.position.x, 0.07, active.group.position.z);
    selRing.scale.setScalar(active.footR);
    selRing.material.color.set(active.info.isMe ? '#ff7a3d' : '#2f80ed');
  } else selRing.visible = false;
}
const tt = $('tooltip');
let ttHouse = null;
function showTooltip(h, x, y) {
  if (ttHouse !== h) {
    ttHouse = h;
    $('tt-name').textContent = h.info.name + (h.info.isMe ? '（我）' : '');
    $('tt-handle').textContent = '@' + h.info.handle;
    $('tt-followers').textContent = h.info.followers.toLocaleString('en-US');
    $('tt-ratio').textContent = h.info.isMe ? '' : '是我的 ' + fmtRatio(h.info.ratio);
    $('tt-area').textContent = `${TYPE_CN[h.info.type]} · 面积 ×${trimNum(h.info.area, h.info.area < 10 ? 2 : 1)}`;
  }
  tt.classList.remove('hidden');
  const W = tt.offsetWidth, H = tt.offsetHeight;
  let lx = x + 16, ly = y + 18;
  if (lx + W > innerWidth - 8) lx = x - W - 16;
  if (ly + H > innerHeight - 8) ly = y - H - 14;
  tt.style.transform = `translate(${Math.max(8, lx)}px, ${Math.max(8, ly)}px)`;
}
function hideTooltip() { tt.classList.add('hidden'); ttHouse = null; }

function openCard(h) {
  selected = h; setActive(h);
  const i = h.info;
  $('card-name').textContent = i.name + (i.isMe ? '（我）' : '');
  $('card-handle').textContent = '@' + i.handle;
  $('card-followers').textContent = i.followers.toLocaleString('en-US');
  // stats 第二列：我 →「档位」；别人 →「是我的」（对比，不定档）
  const ratioKeys = document.querySelectorAll('#card .stats > div > .k');
  if (ratioKeys[1]) ratioKeys[1].textContent = i.isMe ? '档位' : '是我的';
  $('card-ratio').textContent = i.isMe ? (TYPE_CN[i.type] || '') : fmtRatio(i.ratio);
  const parts = [];
  if (!i.isMe) parts.push(`第 ${i.rank} 位`);
  parts.push(`${TYPE_CN[i.type]} · 占地 ×${trimNum(i.area, i.area < 10 ? 2 : 1)} · ${h.floors} 层`);
  if (!i.isMe) parts.push(i.followers === i.me ? '与我粉丝数相同' : i.ratio >= 1 ? `比我多 ${(i.followers - i.me).toLocaleString('en-US')} 粉丝` : `比我少 ${(i.me - i.followers).toLocaleString('en-US')} 粉丝`);
  if (i.example) parts.push('示例数据');
  $('card-meta').textContent = parts.join(' · ');
  const av = $('card-avatar'); av.textContent = '';
  const initials = (i.name || i.handle).trim().slice(0, 1).toUpperCase();
  av.style.background = `linear-gradient(135deg, hsl(${hashStr(i.handle) % 360} 70% 62%), hsl(${(hashStr(i.handle) + 40) % 360} 65% 48%))`;
  if (i.avatar_url) {
    const img = new Image(); img.alt = i.name; img.referrerPolicy = 'no-referrer'; img.src = i.avatar_url;
    img.onerror = () => { av.textContent = initials; };
    av.appendChild(img);
  } else av.textContent = initials;
  const a = $('card-link'); a.href = 'https://x.com/' + encodeURIComponent(i.handle); a.textContent = `在 X 上查看 @${i.handle} ↗`;
  const copyBtn = $('card-copy-link');
  if (copyBtn) {
    copyBtn.onclick = () => {
      const url = buildShareUrl({ focus: String(i.handle || '').replace(/^@/, '') });
      const done = () => showToast('已复制邻居链接');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done).catch(() => {
          try {
            const ta = document.createElement('textarea');
            ta.value = url; document.body.appendChild(ta); ta.select();
            document.execCommand('copy'); ta.remove(); done();
          } catch { showToast('复制失败'); }
        });
      } else {
        try {
          const ta = document.createElement('textarea');
          ta.value = url; document.body.appendChild(ta); ta.select();
          document.execCommand('copy'); ta.remove(); done();
        } catch { showToast('复制失败'); }
      }
    };
  }
  $('card').classList.remove('hidden');
}
function closeCard() { $('card').classList.add('hidden'); selected = null; setActive(null); hideTooltip(); }
$('card-close').addEventListener('click', closeCard);

/* picking */
const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
function houseAt(x, y) {
  ndc.set((x / innerWidth) * 2 - 1, -(y / innerHeight) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  const hit = ray.intersectObjects(pickables, false)[0];
  return hit ? hit.object.userData.house : null;
}
let down = null, dragging = false;
let pendingCardTimer = 0;
function cancelPendingCard() {
  if (pendingCardTimer) { clearTimeout(pendingCardTimer); pendingCardTimer = 0; }
}
canvas.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; dragging = false; });
canvas.addEventListener('pointermove', (e) => {
  if (walkMode) return;
  if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) { dragging = true; }
  if (e.pointerType !== 'mouse') { if (dragging) hideTooltip(); return; }
  if (dragging) { hideTooltip(); return; }
  const h = houseAt(e.clientX, e.clientY);
  canvas.style.cursor = h ? 'pointer' : '';
  if (h) { if (active !== h) setActive(h); showTooltip(h, e.clientX, e.clientY); }
  else { hideTooltip(); if (active !== selected) setActive(selected); }
});
canvas.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { hideTooltip(); setActive(selected); } });
canvas.addEventListener('pointerup', (e) => {
  if (walkMode) { down = null; dragging = false; return; }
  const wasDrag = dragging || !down; down = null; dragging = false;
  if (wasDrag) return;
  const h = houseAt(e.clientX, e.clientY);
  if (e.pointerType === 'mouse') {
    // 延迟开卡，避免双击时先弹卡片再 flyTo
    cancelPendingCard();
    if (h) {
      pendingCardTimer = setTimeout(() => { pendingCardTimer = 0; openCard(h); }, 250);
    } else {
      closeCard();
    }
    return;
  }
  // touch: 第一次轻点显示悬浮信息，再点同一栋打开详情卡
  if (!h) { closeCard(); return; }
  if (ttHouse === h || selected === h) { openCard(h); showTooltip(h, e.clientX, e.clientY); }
  else { setActive(h); showTooltip(h, e.clientX, e.clientY); }
});
// 大地图双击邻居 → 与顶栏「随机」相同：flyToHouse 俯视飞到 + 开卡片
canvas.addEventListener('dblclick', (e) => {
  if (walkMode) return;
  if (e.pointerType && e.pointerType !== 'mouse') return;
  cancelPendingCard();
  const h = houseAt(e.clientX, e.clientY);
  if (!h) return;
  e.preventDefault();
  flyToHouse(h, true);
});
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !walkMode) closeCard(); });

/* ------------------------------------------------------------- labels projection + declutter */
const tmp = new THREE.Vector3();
function updateLabels() {
  const W = innerWidth, H = innerHeight, placed = [];
  const items = [];
  const cam = camera.position;
  // Walk: show nearby unified plates (avatar+name/@handle) without requiring labelsAll (~48 wu).
  const walkMaxDist = 48;
  for (const h of houses) {
    if (h.dimmed && !h.info.isMe && h !== active && h !== selected) {
      if (h.label.style.display !== 'none') h.label.style.display = 'none';
      continue;
    }
    if (walkMode) {
      if (!h.info.isMe) {
        const gp = h.group.position;
        const distXZ = Math.hypot(gp.x - cam.x, gp.z - cam.z);
        if (distXZ >= walkMaxDist) {
          if (h.label.style.display !== 'none') h.label.style.display = 'none';
          continue;
        }
      }
    } else if (!h.info.isMe && !labelsAll) {
      if (h.label.style.display !== 'none') h.label.style.display = 'none';
      continue;
    }
    tmp.copy(h.anchor).project(camera);
    const vis = tmp.z < 1 && tmp.x > -1.2 && tmp.x < 1.2 && tmp.y > -1.2 && tmp.y < 1.3;
    items.push({ h, x: (tmp.x + 1) / 2 * W, y: (1 - tmp.y) / 2 * H, z: tmp.z, vis });
  }
  // priority: me, active, then follower count
  items.sort((a, b) => (b.h.info.isMe - a.h.info.isMe) || ((b.h === active) - (a.h === active)) || (b.h.info.followers - a.h.info.followers));
  for (const it of items) {
    const el = it.h.label;
    if (!it.vis) { el.style.display = 'none'; continue; }
    el.style.display = '';
    if (!it.h.size) { el.classList.remove('collapsed', 'gone'); it.h.size = { w: el.offsetWidth, h: el.offsetHeight }; }
    const { w, h } = it.h.size;
    const rect = { l: it.x - w / 2, r: it.x + w / 2, t: it.y - h - 6, b: it.y - 6 };
    const overlaps = (rc) => placed.some((p) => !(rc.r < p.l || rc.l > p.r || rc.b < p.t || rc.t > p.b));
    const free = it.h === active || it.h.info.isMe;
    let state = 'full';
    if (!free && overlaps(rect)) {
      if (!it.h.sizeC) { el.classList.add('collapsed'); el.classList.remove('gone'); it.h.sizeC = { w: el.offsetWidth, h: el.offsetHeight }; }
      const rc = { l: it.x - it.h.sizeC.w / 2, r: it.x + it.h.sizeC.w / 2, t: it.y - it.h.sizeC.h - 6, b: it.y - 6 };
      if (overlaps(rc)) state = 'gone'; else { state = 'collapsed'; placed.push(rc); }
    } else placed.push(rect);
    const hit = state !== 'full';
    el.classList.toggle('collapsed', state === 'collapsed');
    el.classList.toggle('gone', state === 'gone');
    el.style.transform = `translate(${it.x}px, ${it.y - 6}px) translate(-50%, -100%)`;
    el.style.zIndex = it.h === active ? 9999 : it.h.info.isMe ? 9000 : String(Math.round((1 - it.z) * 5000) + (hit ? 0 : 3000));
  }
}

/* ------------------------------------------------------------- camera views */
let homeView = null;
function computeHome() {
  const aspect = innerWidth / innerHeight;
  const fitR = LAYOUT_R * (aspect < 0.8 ? 1.04 : 1.12);
  const v = THREE.MathUtils.degToRad(camera.fov);
  const dist = fitR / Math.tan(v / 2) / Math.min(1, aspect) * 1.0;
  const tilt = 0.32;
  homeView = { pos: new THREE.Vector3(0, dist * Math.cos(tilt), dist * Math.sin(tilt)), target: new THREE.Vector3(0, 0, -LAYOUT_R * (aspect < 0.8 ? 0.095 : 0.11)) };
  controls.maxDistance = dist * 1.7;
  camera.far = dist * 4; camera.near = Math.max(1, dist / 400); camera.updateProjectionMatrix();
  scene.fog.near = dist * 1.6; scene.fog.far = dist * 3.6;
}
let tween = null;
function flyTo(pos, target, dur = 900) {
  tween = {
    t0: performance.now(), dur,
    p0: camera.position.clone(), t0v: controls.target.clone(),
    p1: pos.clone(), t1: target.clone(),
  };
}
function goHome(animate = true) {
  computeHome();
  if (!animate) { camera.position.copy(homeView.pos); controls.target.copy(homeView.target); controls.update(); return; }
  flyTo(homeView.pos, homeView.target, 900);
}
function flyToHouse(h, open = true) {
  if (!h) return;
  if (walkMode) exitWalkMode(false);
  const target = h.group.position.clone();
  target.y = Math.min(2.2, Math.max(0.4, (h.top || 4) * 0.18));
  const dist = Math.max(16, Math.min(52, (h.footR || 6) * 4.2 + 8));
  const dir = new THREE.Vector3().subVectors(camera.position, controls.target);
  if (dir.lengthSq() < 1e-6) dir.set(0.35, 0.75, 0.55);
  dir.normalize();
  // 略抬高俯视感，拉近一点
  dir.y = Math.max(0.42, Math.min(0.85, dir.y + 0.08));
  dir.normalize();
  const pos = target.clone().addScaledVector(dir, dist);
  flyTo(pos, target, 950);
  setActive(h);
  if (open) openCard(h);
}
function stepTween(now) {
  if (!tween) return;
  let k = Math.min(1, (now - tween.t0) / tween.dur); const e = 1 - Math.pow(1 - k, 3);
  const destP = tween.p1 || homeView.pos;
  const destT = tween.t1 || homeView.target;
  camera.position.lerpVectors(tween.p0, destP, e);
  controls.target.lerpVectors(tween.t0v, destT, e);
  if (k >= 1) tween = null;
}
controls.addEventListener('start', () => { tween = null; });
controls.addEventListener('change', () => { // 限制平移范围
  const t = controls.target; const r = Math.hypot(t.x, t.z);
  if (r > LAYOUT_R) { t.x *= LAYOUT_R / r; t.z *= LAYOUT_R / r; }
});


/* ------------------------------------------------------------- toast */
let toastTimer = null;
function showToast(msg, ms = 1800) {
  const el = $('toast'); if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden'); el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.classList.add('hidden'); el.classList.remove('show'); }, ms);
}

/* ------------------------------------------------------------- night mode */
const NIGHT_KEY = 'x-street-night';
function applyNightLook(on) {
  nightOn = !!on;
  if (nightOn) {
    scene.background.set(NIGHT_BG);
    if (scene.fog) scene.fog.color.set(NIGHT_BG);
    hemi.color.set('#1a2a48');
    hemi.groundColor.set('#0c1512');
    hemi.intensity = 0.62;
    sun.intensity = 0.38;
    fill.intensity = 0.58;
    renderer.toneMappingExposure = 0.72;
    if (windowGlassMat) {
      windowGlassMat.emissive.setHex(0xffb45a);
      windowGlassMat.emissiveIntensity = 0.65;
      windowGlassMat.color.setHex(0x1a3048);
    }
    document.body.classList.add('night');
  } else {
    scene.background.set(DAY.bg);
    if (scene.fog) scene.fog.color.set(DAY.fog);
    hemi.color.set(DAY.hemiSky);
    hemi.groundColor.set(DAY.hemiGround);
    hemi.intensity = DAY.hemiI;
    sun.intensity = DAY.sunI;
    fill.intensity = DAY.fillI;
    renderer.toneMappingExposure = DAY.exposure;
    if (windowGlassMat) {
      windowGlassMat.emissive.setHex(0x000000);
      windowGlassMat.emissiveIntensity = 0;
      windowGlassMat.color.setHex(0x3f6c8c);
    }
    document.body.classList.remove('night');
  }
  const btn = $('btn-night');
  if (btn) btn.setAttribute('aria-pressed', String(nightOn));
}
function setNight(on, persist = true) {
  applyNightLook(on);
  if (persist) {
    try { localStorage.setItem(NIGHT_KEY, nightOn ? '1' : '0'); } catch (_) {}
  }
}
function toggleNight() { setNight(!nightOn); }
function initNightFromStorage() {
  let v = '0';
  try { v = localStorage.getItem(NIGHT_KEY) || '0'; } catch (_) {}
  setNight(v === '1', false);
}

/* ------------------------------------------------------------- doorplate avatars (Sprite) */
const AVATAR_MAX_VISIBLE = 48;
const AVATAR_MAX_LOAD = 6;
const AVATAR_TEX = 64;
const avatarQueue = [];
let avatarLoading = 0;
const _avTmp = new THREE.Vector3();

function makeAvatarTexture(img) {
  const c = document.createElement('canvas');
  c.width = c.height = AVATAR_TEX;
  const ctx = c.getContext('2d');
  const r = AVATAR_TEX / 2;
  ctx.clearRect(0, 0, AVATAR_TEX, AVATAR_TEX);
  ctx.save();
  ctx.beginPath();
  ctx.arc(r, r, r - 1.5, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  ctx.drawImage(img, 0, 0, AVATAR_TEX, AVATAR_TEX);
  ctx.restore();
  ctx.beginPath();
  ctx.arc(r, r, r - 2, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255,255,255,.95)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(r, r, r - 1, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(20,40,60,.28)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.min(4, maxAniso || 1);
  return tex;
}

function createAvatarSprite(tex, h) {
  if (h.avatarSprite) return;
  const mat = new THREE.SpriteMaterial({
    map: tex, transparent: true, depthTest: true, depthWrite: false,
    sizeAttenuation: true,
  });
  const spr = new THREE.Sprite(mat);
  // Base world scale; updateAvatarPlates re-scales by camera distance for readable on-screen size.
  const s = Math.max(1.4, Math.min(2.8, (h.footR || 6) * 0.28));
  spr.scale.set(s, s, 1);
  const D = h.info.D ?? h.info.L ?? 10;
  // 门口正前方略抬高；大宅则偏屋顶
  const roofY = (h.top || 4) + 0.9;
  const doorY = Math.max(2.5, Math.min(3.6, (h.top || 4) * 0.28 + 1.6));
  const useRoof = (h.info.type === 'palace' || h.info.type === 'estate' || h.info.type === 'mansion');
  spr.position.set(0, useRoof ? roofY : doorY, useRoof ? 0 : (D * 0.28));
  spr.visible = false;
  spr.userData.house = h;
  h.group.add(spr);
  h.avatarSprite = spr;
}

function pumpAvatarQueue() {
  while (avatarLoading < AVATAR_MAX_LOAD && avatarQueue.length) {
    const h = avatarQueue.shift();
    const url = h && h.info && h.info.avatar_url;
    if (!url || h.avatarSprite) continue;
    avatarLoading++;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.referrerPolicy = 'no-referrer';
    img.onload = () => {
      avatarLoading--;
      try { createAvatarSprite(makeAvatarTexture(img), h); } catch (_) {}
      pumpAvatarQueue();
    };
    img.onerror = () => { avatarLoading--; pumpAvatarQueue(); };
    img.src = url;
  }
}

function enqueueAvatarPlate(h) {
  if (!h || !h.info || !h.info.avatar_url || h._avatarQueued || h.avatarSprite) return;
  h._avatarQueued = true;
  avatarQueue.push(h);
  pumpAvatarQueue();
}

function updateAvatarPlates() {
  // Walk mode: unified DOM plates (.lbl with avatar) only — keep 3D doorplate sprites off.
  if (walkMode) {
    for (const h of houses) {
      if (h.avatarSprite) h.avatarSprite.visible = false;
    }
    return;
  }
  const cam = camera.position;
  const scored = [];
  const fovRad = THREE.MathUtils.degToRad(camera.fov);
  const frustumH1 = 2 * Math.tan(fovRad * 0.5); // visible height at dist=1
  // Orbit: ~36 CSS px target on-screen size.
  const targetPx = 36;
  const scaleMin = 1.8;
  const scaleMax = 9;
  for (const h of houses) {
    if (!h.avatarSprite) continue;
    const spr = h.avatarSprite;
    const gp = h.group.position;
    const distXZ = Math.hypot(gp.x - cam.x, gp.z - cam.z);
    spr.getWorldPosition(_avTmp);
    const dist3 = cam.distanceTo(_avTmp);
    // Keep readable on-screen size; clamp so near zoom / far stay sane.
    let world = (targetPx / Math.max(1, innerHeight)) * frustumH1 * dist3;
    world = Math.max(scaleMin, Math.min(scaleMax, world));
    spr.scale.set(world, world, 1);
    _avTmp.project(camera);
    const onScreen = _avTmp.z < 1 && _avTmp.x > -1.2 && _avTmp.x < 1.2 && _avTmp.y > -1.25 && _avTmp.y < 1.25;
    scored.push({ h, dist: distXZ, onScreen });
  }
  scored.sort((a, b) => a.dist - b.dist);
  let shown = 0;
  // Orbit: wide overhead cull.
  const maxDist = Math.max(90, (typeof LAYOUT_R === 'number' ? LAYOUT_R : 80) * 1.85);
  const maxVis = AVATAR_MAX_VISIBLE;
  for (const it of scored) {
    const show = it.onScreen && it.dist < maxDist && shown < maxVis;
    it.h.avatarSprite.visible = !!show;
    if (show) shown++;
  }
}

/* ------------------------------------------------------------- tier filter */
let filterOn = false;
let filterTypes = new Set(); // when filterOn, only these types are bright

function ensureHouseMats(h) {
  if (h._matsOwned) return;
  h.group.traverse((o) => {
    if (!o.isMesh || !o.material || Array.isArray(o.material)) return;
    o.material = o.material.clone();
    o.userData._baseColor = o.material.color.clone();
    o.userData._baseOpacity = o.material.opacity;
    o.userData._baseTransparent = !!o.material.transparent;
    o.userData._baseDepthWrite = o.material.depthWrite;
  });
  h._matsOwned = true;
}
function setHouseDimmed(h, dim) {
  if (h.info.isMe) { h.dimmed = false; return; }
  ensureHouseMats(h);
  h.dimmed = !!dim;
  h.group.traverse((o) => {
    if (!o.isMesh || !o.material || !o.userData._baseColor) return;
    const m = o.material;
    if (dim) {
      m.color.copy(o.userData._baseColor).lerp(new THREE.Color('#8a939a'), 0.78).multiplyScalar(0.55);
      m.transparent = true;
      m.opacity = Math.min(0.42, (o.userData._baseOpacity || 1) * 0.45);
      m.depthWrite = true;
      if (m.emissive) m.emissive.setHex(0x000000);
    } else {
      m.color.copy(o.userData._baseColor);
      m.opacity = o.userData._baseOpacity ?? 1;
      m.transparent = o.userData._baseTransparent;
      m.depthWrite = o.userData._baseDepthWrite;
    }
  });
}
function applyFilter() {
  for (const h of houses) {
    const keep = !filterOn || h.info.isMe || filterTypes.has(h.info.type);
    setHouseDimmed(h, filterOn && !keep);
    h.size = null; h.sizeC = null;
  }
  syncFilterUI();
}
function clearFilter() {
  filterOn = false;
  filterTypes = new Set();
  applyFilter();
}
function setFilterPreset(kind) {
  if (kind === 'all' || kind === 'clear') { clearFilter(); return; }
  filterOn = true;
  if (kind.startsWith('min:')) {
    const t = kind.slice(4);
    const i = TYPE_ORDER.indexOf(t);
    filterTypes = new Set(i >= 0 ? TYPE_ORDER.slice(i) : TYPE_ORDER);
  } else if (kind.startsWith('only:')) {
    filterTypes = new Set([kind.slice(5)]);
  }
  applyFilter();
}
function toggleFilterType(type) {
  if (!filterOn) {
    filterOn = true;
    filterTypes = new Set([type]);
  } else if (filterTypes.has(type)) {
    filterTypes.delete(type);
    if (!filterTypes.size) { clearFilter(); return; }
  } else {
    filterTypes.add(type);
    if (filterTypes.size === TYPE_ORDER.length) { clearFilter(); return; }
  }
  applyFilter();
}
function syncFilterUI() {
  const box = $('lg-filter');
  if (box) {
    for (const btn of box.querySelectorAll('.lg-chip')) {
      const f = btn.dataset.filter;
      let on = false;
      if (f === 'all') on = !filterOn;
      else if (f === 'clear') on = false;
      else if (f.startsWith('min:')) {
        const t = f.slice(4); const i = TYPE_ORDER.indexOf(t);
        const expect = TYPE_ORDER.slice(i);
        on = filterOn && filterTypes.size === expect.length && expect.every((x) => filterTypes.has(x));
      } else if (f.startsWith('only:')) {
        const t = f.slice(5);
        on = filterOn && filterTypes.size === 1 && filterTypes.has(t);
      }
      btn.classList.toggle('active', on);
    }
  }
  const list = $('lg-types');
  if (list) {
    list.classList.toggle('filtering', filterOn);
    for (const li of list.querySelectorAll('.lg-type')) {
      const t = li.dataset.type;
      li.classList.toggle('on', filterOn && filterTypes.has(t));
      li.classList.toggle('off', filterOn && !filterTypes.has(t));
    }
  }
}
function wireFilterUI() {
  const box = $('lg-filter');
  if (box) box.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    setFilterPreset(btn.dataset.filter);
  });
  const list = $('lg-types');
  if (list) list.addEventListener('click', (e) => {
    const li = e.target.closest('.lg-type');
    if (!li) return;
    toggleFilterType(li.dataset.type);
  });
}

/* ------------------------------------------------------------- search neighbor */
function normQ(s) { return String(s || '').trim().replace(/^@+/, '').toLowerCase(); }
function matchHouses(q) {
  const n = normQ(q);
  if (!n) return [];
  const scored = [];
  for (const h of houses) {
    const handle = String(h.info.handle || '').toLowerCase();
    const name = String(h.info.name || '').toLowerCase();
    let score = -1;
    if (handle === n) score = 100;
    else if (handle.startsWith(n)) score = 80;
    else if (name === n) score = 70;
    else if (name.startsWith(n)) score = 60;
    else if (handle.includes(n)) score = 40;
    else if (name.includes(n)) score = 30;
    if (score >= 0) scored.push({ h, score, followers: h.info.followers || 0 });
  }
  scored.sort((a, b) => b.score - a.score || b.followers - a.followers);
  return scored.slice(0, 8).map((x) => x.h);
}
function renderSearchDD(list, q) {
  const dd = $('search-dd'); if (!dd) return;
  dd.innerHTML = '';
  if (!normQ(q)) { dd.classList.add('hidden'); return; }
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'dd-empty';
    empty.textContent = '没有匹配的邻居';
    dd.appendChild(empty);
    dd.classList.remove('hidden');
    return;
  }
  list.forEach((h, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'option');
    b.dataset.i = String(i);
    const name = document.createElement('span'); name.className = 'dd-name';
    name.textContent = h.info.isMe ? (h.info.name + '（我）') : h.info.name;
    const meta = document.createElement('span'); meta.className = 'dd-meta';
    meta.textContent = `@${h.info.handle} · ${TYPE_CN[h.info.type] || ''} · 粉丝 ${fmtCN(h.info.followers)}`;
    b.append(name, meta);
    b.addEventListener('mousedown', (e) => { e.preventDefault(); pickSearchHouse(h); });
    dd.appendChild(b);
  });
  dd.classList.remove('hidden');
}
function pickSearchHouse(h) {
  const input = $('search-input');
  const dd = $('search-dd');
  if (input) input.value = h.info.isMe ? h.info.name : ('@' + h.info.handle);
  if (dd) { dd.classList.add('hidden'); dd.innerHTML = ''; }
  flyToHouse(h, true);
}
function locateFromSearch() {
  const input = $('search-input');
  const q = input ? input.value : '';
  const list = matchHouses(q);
  if (!list.length) { showToast(normQ(q) ? '找不到这位邻居' : '先输入昵称或 @handle'); return; }
  pickSearchHouse(list[0]);
}
function wireSearchUI() {
  const input = $('search-input');
  const dd = $('search-dd');
  const btn = $('btn-locate');
  if (!input) return;
  let ddIdx = -1;
  input.addEventListener('input', () => {
    ddIdx = -1;
    renderSearchDD(matchHouses(input.value), input.value);
  });
  input.addEventListener('focus', () => {
    if (normQ(input.value)) renderSearchDD(matchHouses(input.value), input.value);
  });
  input.addEventListener('keydown', (e) => {
    const buttons = dd ? [...dd.querySelectorAll('button')] : [];
    if (e.key === 'ArrowDown' && buttons.length) {
      e.preventDefault();
      ddIdx = Math.min(buttons.length - 1, ddIdx + 1);
      buttons.forEach((b, i) => b.setAttribute('aria-selected', String(i === ddIdx)));
    } else if (e.key === 'ArrowUp' && buttons.length) {
      e.preventDefault();
      ddIdx = Math.max(0, ddIdx - 1);
      buttons.forEach((b, i) => b.setAttribute('aria-selected', String(i === ddIdx)));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (ddIdx >= 0 && buttons[ddIdx]) buttons[ddIdx].dispatchEvent(new Event('mousedown'));
      else locateFromSearch();
    } else if (e.key === 'Escape') {
      if (dd) { dd.classList.add('hidden'); dd.innerHTML = ''; }
      input.blur();
    }
  });
  input.addEventListener('blur', () => {
    setTimeout(() => { if (dd) { dd.classList.add('hidden'); } }, 160);
  });
  if (btn) btn.addEventListener('click', locateFromSearch);
  const rnd = $('btn-random');
  if (rnd) rnd.addEventListener('click', flyToRandomNeighbor);
}

function findHouseByFocus(raw) {
  const n = normQ(raw);
  if (!n) return null;
  const exact = houses.find((h) => String(h.info.handle || '').toLowerCase() === n);
  if (exact) return exact;
  const starts = houses.filter((h) => String(h.info.handle || '').toLowerCase().startsWith(n));
  return starts.length === 1 ? starts[0] : null;
}

function flyToRandomNeighbor() {
  const others = houses.filter((h) => h.info && !h.info.isMe);
  const pool = others.length ? others : houses;
  if (!pool.length) { showToast('还没有邻居'); return; }
  if (!others.length) showToast('只有我自己');
  const h = pool[Math.floor(Math.random() * pool.length)];
  flyToHouse(h, true);
}

function applyFocusFromUrl() {
  let raw = '';
  try {
    const sp = new URLSearchParams(location.search);
    raw = sp.get('focus') || sp.get('h') || '';
  } catch { return; }
  if (!normQ(raw)) return;
  const h = findHouseByFocus(raw);
  if (!h) { showToast('找不到这位邻居'); return; }
  const fly = () => {
    flyToHouse(h, true);
    try {
      const handle = String(h.info.handle || '').replace(/^@/, '');
      const qs = new URLSearchParams(location.search);
      qs.set('focus', handle);
      qs.delete('h');
      const q = qs.toString();
      history.replaceState(null, '', location.pathname + (q ? '?' + q : ''));
    } catch {}
  };
  // Wait until first paint marks body ready (loading overlay gone), then a short beat for goHome.
  const start = performance.now();
  const tick = () => {
    const ready = document.body.dataset.ready === '1';
    const timedOut = performance.now() - start > 8000;
    if (ready || timedOut) setTimeout(fly, ready ? 280 : 0);
    else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/* ------------------------------------------------------------- minimap */
let mmHits = [];
function syncCtaClass() {
  const cta = document.getElementById('build-cta');
  document.body.classList.toggle('cta-gone', !cta || cta.classList.contains('hidden'));
}
function drawMinimap() {
  const canvas = $('mm-canvas');
  if (!canvas || canvas.closest('.minimap')?.classList.contains('hidden')) return;
  const mm = canvas.closest('.minimap');
  if (mm && mm.classList.contains('folded')) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const R = Math.max(LAYOUT_R * 1.08, 40);
  const cx = W / 2, cy = H / 2;
  const scale = (Math.min(W, H) * 0.46) / R;
  const toXY = (x, z) => [cx + x * scale, cy + z * scale];

  ctx.clearRect(0, 0, W, H);
  // soft rings
  ctx.strokeStyle = 'rgba(255,255,255,.35)';
  ctx.lineWidth = 1;
  for (const f of [0.35, 0.7, 1]) {
    ctx.beginPath(); ctx.arc(cx, cy, R * scale * f, 0, Math.PI * 2); ctx.stroke();
  }

  mmHits = [];
  // dimmed first, then bright, me last
  const ordered = [...houses].sort((a, b) => (a.info.isMe - b.info.isMe) || ((b.dimmed ? 0 : 1) - (a.dimmed ? 0 : 1)) || ((a.info.followers || 0) - (b.info.followers || 0)));
  for (const h of ordered) {
    const p = h.group.position;
    const [x, y] = toXY(p.x, p.z);
    const rad = TYPE_DOT[h.info.type] || 3;
    ctx.beginPath();
    ctx.arc(x, y, rad, 0, Math.PI * 2);
    if (h.info.isMe) {
      ctx.fillStyle = '#ff7a3d';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.fill(); ctx.stroke();
    } else if (h.dimmed) {
      ctx.fillStyle = 'rgba(90,100,110,.28)';
      ctx.fill();
    } else {
      const t = TYPE_ORDER.indexOf(h.info.type);
      const hue = 210 - Math.max(0, t) * 12;
      ctx.fillStyle = `hsla(${hue},55%,42%,0.9)`;
      ctx.fill();
    }
    if (h === active || h === selected) {
      ctx.beginPath();
      ctx.arc(x, y, rad + 2.2, 0, Math.PI * 2);
      ctx.strokeStyle = h.info.isMe ? '#ff7a3d' : '#2f80ed';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
    mmHits.push({ h, x, y, r: rad + 3 });
  }

  // camera view wedge
  const cam = camera.position;
  const tgt = controls.target;
  const [cxp, cyp] = toXY(cam.x, cam.z);
  const [tx, ty] = toXY(tgt.x, tgt.z);
  let ang = Math.atan2(ty - cyp, tx - cxp);
  // if camera almost above, use facing from spherical
  if (Math.hypot(cam.x - tgt.x, cam.z - tgt.z) < 2) {
    const sph = new THREE.Spherical().setFromVector3(new THREE.Vector3().subVectors(cam, tgt));
    ang = sph.theta - Math.PI / 2;
  }
  const fov = THREE.MathUtils.degToRad(camera.fov) * 0.55;
  const len = Math.min(W, H) * 0.22;
  ctx.beginPath();
  ctx.moveTo(tx, ty);
  ctx.arc(tx, ty, len, ang - fov, ang + fov);
  ctx.closePath();
  ctx.fillStyle = 'rgba(47,128,237,.18)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(47,128,237,.55)';
  ctx.lineWidth = 1;
  ctx.stroke();
  // cross at target
  ctx.strokeStyle = 'rgba(31,42,51,.45)';
  ctx.beginPath();
  ctx.moveTo(tx - 4, ty); ctx.lineTo(tx + 4, ty);
  ctx.moveTo(tx, ty - 4); ctx.lineTo(tx, ty + 4);
  ctx.stroke();
}
function houseAtMinimap(clientX, clientY) {
  const canvas = $('mm-canvas'); if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  const x = (clientX - rect.left) * (canvas.width / rect.width);
  const y = (clientY - rect.top) * (canvas.height / rect.height);
  let best = null, bestD = 1e9;
  for (const it of mmHits) {
    const d = Math.hypot(it.x - x, it.y - y);
    if (d <= it.r && d < bestD) { best = it.h; bestD = d; }
  }
  return best;
}

function wireLegendClose() {
  const leg = $('legend');
  const close = $('legend-close');
  const reopen = $('lg-reopen');
  if (!leg || !close) return;
  close.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    leg.classList.add('hidden');
    if (reopen) reopen.classList.remove('hidden');
  });
  if (reopen) reopen.addEventListener('click', () => {
    leg.classList.remove('hidden');
    reopen.classList.add('hidden');
  });
}

function wireMinimap() {
  syncCtaClass();
  const mm = $('minimap');
  const canvas = $('mm-canvas');
  const fold = $('mm-fold');
  const close = $('mm-close');
  const reopen = $('mm-reopen');
  if (!mm || !canvas) return;
  // observe CTA hide
  const cta = document.getElementById('build-cta');
  if (cta) {
    const obs = new MutationObserver(syncCtaClass);
    obs.observe(cta, { attributes: true, attributeFilter: ['class'] });
  }
  if (fold) fold.addEventListener('click', () => {
    const on = mm.classList.toggle('folded');
    fold.setAttribute('aria-pressed', String(on));
    fold.textContent = on ? '▸' : '▾';
  });
  if (close) close.addEventListener('click', () => {
    mm.classList.add('hidden');
    if (reopen) reopen.classList.remove('hidden');
  });
  if (reopen) reopen.addEventListener('click', () => {
    mm.classList.remove('hidden');
    reopen.classList.add('hidden');
  });
  const onPick = (e) => {
    const h = houseAtMinimap(e.clientX, e.clientY);
    if (h) { e.preventDefault(); e.stopPropagation(); flyToHouse(h, true); }
  };
  canvas.addEventListener('click', onPick);
  canvas.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'touch') onPick(e);
  });
}

$('btn-reset').addEventListener('click', () => { if (walkMode) exitWalkMode(true); else goHome(true); });
const btnWalk = $('btn-walk');
if (btnWalk) btnWalk.addEventListener('click', () => toggleWalkMode());
$('btn-labels').addEventListener('click', (e) => { labelsAll = !labelsAll; for (const h of houses) { h.size = null; h.sizeC = null; } e.currentTarget.setAttribute('aria-pressed', String(labelsAll)); });
$('btn-rotate').addEventListener('click', (e) => { controls.autoRotate = !controls.autoRotate; e.currentTarget.setAttribute('aria-pressed', String(controls.autoRotate)); });
const btnNight = $('btn-night');
if (btnNight) btnNight.addEventListener('click', () => toggleNight());
wireFilterUI();
wireSearchUI();
wireMinimap();
wireLegendClose();
if (isSmall()) $('legend').open = false;

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  for (const h of houses) { h.size = null; h.sizeC = null; }
  if (!walkMode) computeHome();
});


/* ------------------------------------------------------------- first-person walk (outdoor) */
const EYE_H = 1.7;
const PLAYER_R = 0.38;
const WALK_SPEED = 7.5;
const SPRINT_SPEED = 13;
const walkColliders = [];   // {x,z,rot,hw,hd,c,s}  OBB on XZ
let walkMode = false;
let walkKeys = { w: false, a: false, s: false, d: false, shift: false };
let orbitSnapshot = null;
const fpControls = new PointerLockControls(camera, canvas);
fpControls.unlock(); // ensure not locked at start

/** Real browser lock state — prefer this over fpControls.isLocked alone. */
function isWalkPointerLocked() {
  const el = document.pointerLockElement;
  return !!(el && (el === canvas || el === document.body || fpControls.domElement === el));
}

function pushOBB(list, wx, wz, rot, lx, lz, hw, hd) {
  if (!(hw > 0.05 && hd > 0.05)) return;
  const c = Math.cos(rot), s = Math.sin(rot);
  const x = wx + lx * c + lz * s;
  const z = wz - lx * s + lz * c;
  list.push({ x, z, rot, hw: hw + 0.05, hd: hd + 0.05, c, s });
}

/** 量本地 bld AABB（临时清零位移/旋转，保留 scale） */
function measureLocalBldAABB(group) {
  const p = group.position.clone();
  const ry = group.rotation.y;
  group.position.set(0, 0, 0);
  group.rotation.y = 0;
  group.updateMatrixWorld(true);
  const bb = new THREE.Box3();
  group.traverse((o) => { if (o.isMesh && o.userData.bld) bb.expandByObject(o); });
  group.position.copy(p);
  group.rotation.y = ry;
  group.updateMatrixWorld(true);
  return bb;
}

function rebuildWalkColliders() {
  walkColliders.length = 0;
  for (const h of houses) {
    const g = h.group;
    const wx = g.position.x, wz = g.position.z, rot = g.rotation.y;
    const bb = measureLocalBldAABB(g);
    if (!bb.isEmpty()) {
      pushOBB(walkColliders, wx, wz, rot,
        (bb.min.x + bb.max.x) * 0.5, (bb.min.z + bb.max.z) * 0.5,
        (bb.max.x - bb.min.x) * 0.5, (bb.max.z - bb.min.z) * 0.5);
    } else {
      const hw = (h.info.W ?? h.info.L) * 0.22, hd = (h.info.D ?? h.info.L) * 0.2;
      pushOBB(walkColliders, wx, wz, rot, 0, -0.05 * (h.info.L || 10), hw, hd);
    }
    const fences = g.userData.fenceColliders;
    if (fences) for (const f of fences) pushOBB(walkColliders, wx, wz, rot, f.x, f.z, f.hw, f.hd);
  }
  for (const a of AMENITIES) {
    const g = a.group;
    const wx = g.position.x, wz = g.position.z, rot = g.rotation.y;
    const bb = measureLocalBldAABB(g);
    if (!bb.isEmpty()) {
      pushOBB(walkColliders, wx, wz, rot,
        (bb.min.x + bb.max.x) * 0.5, (bb.min.z + bb.max.z) * 0.5,
        (bb.max.x - bb.min.x) * 0.5, (bb.max.z - bb.min.z) * 0.5);
    }
    const fences = g.userData.fenceColliders;
    if (fences) {
      // amenity groups are scaled; fence colliders are in pre-scale design units
      const sx = g.scale.x || 1, sz = g.scale.z || 1;
      for (const f of fences) pushOBB(walkColliders, wx, wz, rot, f.x * sx, f.z * sz, f.hw * sx, f.hd * sz);
    }
  }
  console.log('[walk] colliders=%d', walkColliders.length);
}

function pointHitsSolid(px, pz, rad) {
  for (const b of walkColliders) {
    const dx = px - b.x, dz = pz - b.z;
    const lx = dx * b.c - dz * b.s;
    const lz = dx * b.s + dz * b.c;
    if (Math.abs(lx) <= b.hw + rad && Math.abs(lz) <= b.hd + rad) return true;
  }
  return false;
}

function resolveWalk(px, pz, dx, dz) {
  let nx = px + dx, nz = pz + dz;
  const lim = LAYOUT_R + 40;
  if (Math.hypot(nx, nz) > lim) {
    const k = lim / (Math.hypot(nx, nz) || 1);
    nx *= k; nz *= k;
  }
  if (!pointHitsSolid(nx, nz, PLAYER_R)) return [nx, nz];
  if (!pointHitsSolid(px + dx, pz, PLAYER_R)) return [px + dx, pz];
  if (!pointHitsSolid(px, pz + dz, PLAYER_R)) return [px, pz + dz];
  return [px, pz];
}

function meSpawnPose() {
  const me = houses.find((h) => h.info && h.info.isMe);
  if (!me) return { x: 0, z: 6.5, yaw: 0 };
  const D = me.info.D ?? me.info.L ?? 10;
  // 门朝本地 +Z；我家无旋转，站在地块前缘外侧，面朝街道（+Z → yaw=π 因相机默认看 -Z）
  const localZ = D / 2 + 1.35;
  const rot = me.group.rotation.y || 0;
  const c = Math.cos(rot), s = Math.sin(rot);
  const x = me.group.position.x + localZ * s; // lx=0,lz=localZ → x = wx + lz*s
  const z = me.group.position.z + localZ * c; // z = wz + lz*c  (with lx=0: z = wz -0 + lz*c)
  // Face outward along local +Z: camera looks -Z by default, so yaw = rot + π
  const yaw = rot + Math.PI;
  return { x, z, yaw };
}

let walkEverLocked = false;
let walkEscGrace = false;
let walkEscGraceTimer = 0;
let walkRelockBlockUntil = 0;

function setWalkHud(on) {
  const hud = $('walk-hud');
  if (hud) hud.classList.toggle('hidden', !on);
  document.body.classList.toggle('walk-mode', !!on);
  if (!on) document.body.classList.remove('walk-locked');
  const btn = $('btn-walk');
  if (btn) {
    btn.setAttribute('aria-pressed', String(!!on));
    btn.textContent = on ? '🚶 漫游中' : '🚶 进入漫游';
  }
  const reset = $('btn-reset');
  if (reset) reset.title = on ? '退出漫游并回到俯视' : '回到俯视视角';
  syncWalkLockUI();
}

/** Gate overlay + HUD hint: hide fully while pointer is locked; show continue/exit when unlocked. */
function syncWalkLockUI() {
  const locked = !!(walkMode && (isWalkPointerLocked() || fpControls.isLocked));
  document.body.classList.toggle('walk-locked', locked);
  const gate = $('walk-gate');
  const title = $('walk-gate-title');
  const hint = $('walk-hud-hint');
  const cont = $('walk-gate-continue');
  // While locked: gate must be fully hidden (no modal on top of WASD walk).
  if (gate) {
    if (!walkMode || locked) gate.classList.add('hidden');
    else gate.classList.remove('hidden');
  }
  if (title) title.textContent = walkEverLocked ? '指针已解锁' : '点击继续开始漫游';
  if (cont) cont.textContent = walkEverLocked ? '继续漫游' : '开始漫游';
  if (hint) {
    if (!walkMode) hint.textContent = '点击画面锁定指针';
    else if (locked) hint.textContent = '指针已锁定';
    else hint.textContent = walkEverLocked ? '点击「继续漫游」或画面' : '点击「开始漫游」锁定指针';
  }
}

function requestWalkPointerLock() {
  if (!walkMode || isWalkPointerLocked() || fpControls.isLocked) return;
  try {
    // Prefer canvas lock (user-gesture safe); PointerLockControls.lock() targets its domElement.
    if (canvas && typeof canvas.requestPointerLock === 'function') {
      const p = canvas.requestPointerLock();
      if (p && typeof p.catch === 'function') p.catch(() => { try { fpControls.lock(); } catch (_) {} });
    } else {
      fpControls.lock();
    }
  } catch (_) {
    try { fpControls.lock(); } catch (__) {}
  }
}

function enterWalkMode() {
  if (walkMode) {
    requestWalkPointerLock();
    syncWalkLockUI();
    return;
  }
  if (isTouch) {
    showToast('漫游模式需要键鼠（WASD + 鼠标），触屏设备请继续用俯视', 2600);
    return;
  }
  tween = null;
  controls.autoRotate = false;
  const btnR = $('btn-rotate');
  if (btnR) btnR.setAttribute('aria-pressed', 'false');
  orbitSnapshot = {
    pos: camera.position.clone(),
    target: controls.target.clone(),
    fov: camera.fov,
    near: camera.near,
    far: camera.far,
    fogNear: scene.fog ? scene.fog.near : 300,
    fogFar: scene.fog ? scene.fog.far : 700,
  };
  controls.enabled = false;
  const pose = meSpawnPose();
  let sx = pose.x, sz = pose.z;
  if (pointHitsSolid(sx, sz, PLAYER_R)) {
    const me = houses.find((h) => h.info && h.info.isMe);
    const ox = me ? me.group.position.x : 0, oz = me ? me.group.position.z : 0;
    let dx = sx - ox, dz = sz - oz, L = Math.hypot(dx, dz) || 1;
    dx /= L; dz /= L;
    for (let i = 0; i < 20 && pointHitsSolid(sx, sz, PLAYER_R); i++) {
      sx += dx * 0.55; sz += dz * 0.55;
    }
  }
  camera.fov = 72;
  camera.near = 0.08;
  camera.far = Math.max(420, LAYOUT_R * 3);
  camera.updateProjectionMatrix();
  if (scene.fog) { scene.fog.near = 40; scene.fog.far = Math.max(180, LAYOUT_R * 1.4); }
  camera.position.set(sx, EYE_H, sz);
  camera.rotation.order = 'YXZ';
  camera.rotation.set(0, pose.yaw, 0);
  controls.target.set(sx - Math.sin(pose.yaw) * 4, EYE_H, sz - Math.cos(pose.yaw) * 4);
  walkMode = true;
  walkEverLocked = false;
  setWalkHud(true);
  hideTooltip();
  closeCard();
  // Button click is a user gesture — try auto-lock; gate stays if browser denies.
  requestWalkPointerLock();
  syncWalkLockUI();
  showToast('WASD 移动 · 鼠标视角 · Shift 跑 · Esc 解锁 / 再 Esc 退出', 2800);
}

function exitWalkMode(goHomeView = true) {
  if (!walkMode) return;
  walkMode = false;
  walkEverLocked = false;
  walkEscGrace = false;
  walkRelockBlockUntil = 0;
  if (walkEscGraceTimer) { clearTimeout(walkEscGraceTimer); walkEscGraceTimer = 0; }
  if (fpControls.isLocked || isWalkPointerLocked()) {
    try { fpControls.unlock(); } catch (_) {}
    try { if (document.exitPointerLock) document.exitPointerLock(); } catch (_) {}
  }
  walkKeys = { w: false, a: false, s: false, d: false, shift: false };
  controls.enabled = true;
  if (orbitSnapshot) {
    camera.fov = orbitSnapshot.fov;
    camera.near = orbitSnapshot.near;
    camera.far = orbitSnapshot.far;
    camera.updateProjectionMatrix();
    if (scene.fog) { scene.fog.near = orbitSnapshot.fogNear; scene.fog.far = orbitSnapshot.fogFar; }
  } else {
    camera.fov = 20;
    camera.updateProjectionMatrix();
  }
  setWalkHud(false);
  if (goHomeView) goHome(true);
  else if (orbitSnapshot) {
    camera.position.copy(orbitSnapshot.pos);
    controls.target.copy(orbitSnapshot.target);
    controls.update();
  }
  orbitSnapshot = null;
  showToast('已回到俯视', 1400);
}

function toggleWalkMode() {
  if (walkMode) exitWalkMode(true);
  else enterWalkMode();
}

let promoWalkUnlocked = false; // promo capture may walk without pointer lock
function stepWalk(dt) {
  if (!walkMode) return;
  camera.position.y = EYE_H;
  if (!(isWalkPointerLocked() || fpControls.isLocked || promoWalkUnlocked)) return;
  const fwd = (walkKeys.w ? 1 : 0) - (walkKeys.s ? 1 : 0);
  const str = (walkKeys.d ? 1 : 0) - (walkKeys.a ? 1 : 0);
  if (!fwd && !str) return;
  const sp = (walkKeys.shift ? SPRINT_SPEED : WALK_SPEED) * dt;
  const len = Math.hypot(fwd, str) || 1;
  const f = fwd / len * sp, r = str / len * sp;
  // Three.js camera local -Z; with rot.y=yaw: forward = (-sin(yaw), 0, -cos(yaw))
  const yaw = camera.rotation.y;
  const sin = Math.sin(yaw), cos = Math.cos(yaw);
  const dx = -sin * f + cos * r;
  const dz = -cos * f - sin * r;
  const [nx, nz] = resolveWalk(camera.position.x, camera.position.z, dx, dz);
  camera.position.x = nx;
  camera.position.z = nz;
  camera.position.y = EYE_H;
}

fpControls.addEventListener('lock', () => {
  if (!walkMode) return;
  walkEverLocked = true;
  walkEscGrace = false;
  if (walkEscGraceTimer) { clearTimeout(walkEscGraceTimer); walkEscGraceTimer = 0; }
  walkRelockBlockUntil = 0;
  syncWalkLockUI();
});

fpControls.addEventListener('unlock', () => {
  // Stay in walk mode; show gate so the next click re-locks. Esc that caused unlock must not exit.
  if (!walkMode) return;
  walkEscGrace = true;
  if (walkEscGraceTimer) clearTimeout(walkEscGraceTimer);
  walkEscGraceTimer = setTimeout(() => { walkEscGrace = false; walkEscGraceTimer = 0; }, 320);
  // Brief block only for the Esc unlock gesture itself — intentional gate buttons clear this.
  walkRelockBlockUntil = performance.now() + 150;
  walkKeys = { w: false, a: false, s: false, d: false, shift: false };
  syncWalkLockUI();
  showToast('已解锁 · 点「继续漫游」或「退出漫游」', 2400);
});

// Keep UI in sync with the real pointer-lock element (fpControls.isLocked can desync).
document.addEventListener('pointerlockchange', () => {
  if (!walkMode) { syncWalkLockUI(); return; }
  if (isWalkPointerLocked()) {
    walkEverLocked = true;
    walkEscGrace = false;
    if (walkEscGraceTimer) { clearTimeout(walkEscGraceTimer); walkEscGraceTimer = 0; }
    walkRelockBlockUntil = 0;
  }
  syncWalkLockUI();
});

/** Re-lock from a real user click. force=true skips the post-Esc block (gate buttons). */
function tryWalkRelockFromClick(e, force = false) {
  if (!walkMode || isWalkPointerLocked() || fpControls.isLocked) return;
  if (!force && performance.now() < walkRelockBlockUntil) return;
  walkRelockBlockUntil = 0;
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }
  // Must run inside the click handler (user gesture) for requestPointerLock to succeed.
  requestWalkPointerLock();
}
canvas.addEventListener('click', (e) => { tryWalkRelockFromClick(e, false); });

const walkGateContinue = $('walk-gate-continue');
if (walkGateContinue) {
  walkGateContinue.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    tryWalkRelockFromClick(e, true);
  });
}
const walkGateExit = $('walk-gate-exit');
if (walkGateExit) {
  walkGateExit.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    walkRelockBlockUntil = 0;
    exitWalkMode(true);
  });
}
// Legacy single-card button (older mirrors): treat as continue.
const walkGateBtn = $('walk-gate-btn');
if (walkGateBtn) {
  walkGateBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    tryWalkRelockFromClick(e, true);
  });
}

addEventListener('keydown', (e) => {
  if (e.code === 'KeyV' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    e.preventDefault();
    toggleWalkMode();
    return;
  }
  if (!walkMode) return;
  if (e.code === 'Escape') {
    // Esc #1 (while locked, or the same Esc that just unlocked): unlock only, stay in walk.
    // Esc #2 (already unlocked, grace expired): exit to orbit.
    if (isWalkPointerLocked() || fpControls.isLocked) {
      e.preventDefault();
      try { fpControls.unlock(); } catch (_) {}
      try { if (document.exitPointerLock) document.exitPointerLock(); } catch (_) {}
      return;
    }
    if (walkEscGrace) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    exitWalkMode(true);
    return;
  }
  if (e.code === 'KeyW' || e.code === 'ArrowUp') walkKeys.w = true;
  if (e.code === 'KeyS' || e.code === 'ArrowDown') walkKeys.s = true;
  if (e.code === 'KeyA' || e.code === 'ArrowLeft') walkKeys.a = true;
  if (e.code === 'KeyD' || e.code === 'ArrowRight') walkKeys.d = true;
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') walkKeys.shift = true;
});
addEventListener('keyup', (e) => {
  if (e.code === 'KeyW' || e.code === 'ArrowUp') walkKeys.w = false;
  if (e.code === 'KeyS' || e.code === 'ArrowDown') walkKeys.s = false;
  if (e.code === 'KeyA' || e.code === 'ArrowLeft') walkKeys.a = false;
  if (e.code === 'KeyD' || e.code === 'ArrowRight') walkKeys.d = false;
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') walkKeys.shift = false;
});

/* ------------------------------------------------------------- cars */
const cars = [];
function buildCars() {
  const rnd = mulberry(99);
  const lanes = [[ROAD_A, 1], [ROAD_A, -1]];
  lanes.forEach(([road, dir], li) => {
    const R = (road[0] + road[1]) / 2 + dir * 1.0;
    const n = road === ROAD_A ? 3 : 4;
    for (let i = 0; i < n; i++) {
      const c = makeCar(pick(rnd, CAR)); scene.add(c);
      cars.push({ c, R, a: (i / n) * Math.PI * 2 + rnd() * 0.8 + li, speed: dir * (5 + rnd() * 2) / R });
    }
  });
}
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
function stepCars(dt) {
  for (const k of cars) {
    if (!reduceMotion) k.a += k.speed * dt;
    const p = polar(k.R, k.a); k.c.position.set(p.x, 0.04, p.z);
    k.c.rotation.y = Math.atan2(Math.cos(k.a), Math.sin(k.a)) + (k.speed < 0 ? Math.PI : 0);
  }
}


let _streetAutoRefresh = false;
function queueStreetAutoRefresh() {
  _streetAutoRefresh = true;
  window.dispatchEvent(new CustomEvent('xstreet-autorefresh'));
}

function showCollectWarning(warnings) {
  const box = $('collect-warning');
  const textEl = $('collect-warning-text') || box;
  if (!box) return;
  const lines = Array.isArray(warnings)
    ? warnings.map((w) => (typeof w === 'string' ? w : (w && w.message) || '')).filter(Boolean)
    : (warnings ? [String(warnings)] : []);
  if (!lines.length) {
    box.classList.add('hidden');
    box.hidden = true;
    if (textEl && textEl !== box) textEl.textContent = '';
    return;
  }
  if (textEl && textEl !== box) textEl.textContent = lines.join('\n');
  else box.textContent = lines.join('\n');
  box.classList.remove('hidden');
  box.hidden = false;
}
{
  const close = $('collect-warning-close');
  if (close) close.addEventListener('click', () => showCollectWarning([]));
}

/* ------------------------------------------------------------- main */
async function main() {
  try {
    if (document.fonts && document.fonts.load) {
      await document.fonts.load('700 92px "Noto Sans CJK SC"');
      await document.fonts.load('700 92px "Noto Sans SC"');
      await document.fonts.load('700 92px "PingFang SC"');
    }
  } catch (_) {}
  let data;
  try { data = await loadData(); }
  catch (e) {
    $('loading').classList.add('done');
    const er = $('error');
    const hint = e && (e.reason === 'not_found' || e.reason === 'invalid_handle');
    const urlInfo = currentStreetFromUrl();
    const h = (e && e.handle) || urlInfo.handle;
    fillStreetForm(h || DEFAULT_HANDLE, urlInfo.nFromUrl ? urlInfo.target : DEFAULT_TARGET);
    if (h) {
      $('sub-me').textContent = '@' + h;
      document.title = `@${h} 的 X 关注街区`;
    }
    const willAuto = !!(e && e.reason === 'not_found' && urlInfo.nFromUrl && !urlInfo.invalid);
    if (willAuto) {
      if (er) er.classList.add('hidden');
      queueStreetAutoRefresh();
      return;
    }
    if (er) {
      er.classList.remove('hidden');
      er.classList.toggle('is-hint', !!hint);
      er.textContent = hint ? (e.message || e) : ('无法加载数据：' + (e.message || e));
    }
    return;
  }
  const me = norm(data.me, 0);
  {
    const urlInfo = currentStreetFromUrl();
    const n = urlInfo.nFromUrl ? urlInfo.target : (data.target != null ? clampTarget(data.target).value : DEFAULT_TARGET);
    fillStreetForm(me.handle || urlInfo.handle || DEFAULT_HANDLE, n);
  }
  const urlInfoForList = currentStreetFromUrl();
  const savedNeighbors = (data.following || []).map(norm).filter((p) => p.handle).sort((a, b) => a.rank - b.rank);
  let displayN = Math.min(savedNeighbors.length, MAX_HOUSES, 100);
  if (urlInfoForList.nFromUrl) {
    if (savedNeighbors.length >= urlInfoForList.target) {
      // 已有足够邻居：按 URL n 只展示前 n 人，不要因为 data.target !== n 再自动刷新。
      displayN = Math.min(urlInfoForList.target, MAX_HOUSES, 100);
    } else {
      const collectedTarget = data && data.target != null ? clampTarget(data.target).value : 0;
      if (collectedTarget < urlInfoForList.target) {
        // 上次采集目标更低（例如 50→100）才自动补齐。
        queueStreetAutoRefresh();
      } else {
        // 已经按这个数量采过，今天人不够也只展示已有邻居，避免完成后重载再开一轮。
        displayN = Math.min(savedNeighbors.length, MAX_HOUSES, 100);
      }
    }
  }
  const base = Math.max(1, me.followers);   // 仅用于「比我多/少」「是我的 ×N」对比，不定档
  const list = savedNeighbors.slice(0, displayN);

  $('sub-me').textContent = '@' + me.handle;
  document.title = `${me.name} 的 X 关注街区 · @${me.handle}`;
  $('title').textContent = `${me.name} 的 X 关注街区`;
  $('sub-n').textContent = String(list.length);
  const day = String(data.day || (data.collected_at || '').toString().slice(0, 10) || '').trim();
  const subDate = $('sub-date');
  const subDateWrap = $('sub-date-wrap');
  if (subDate) subDate.textContent = day;
  showCollectWarning(data && data.warnings);
  if (subDateWrap) {
    if (day) subDateWrap.removeAttribute('hidden');
    else subDateWrap.setAttribute('hidden', '');
  }
  const md = document.querySelector('meta[name="description"]');
  if (md) md.setAttribute('content', `把 @${me.handle} 今天回过他的人（不足再补他今天回复过的人）画成一座 3D 小镇，共 ${list.length} 位邻居：按绝对粉丝数定档，粉丝越多房子占地越大。`);
  const lgBase = $('lg-base');
  if (lgBase) lgBase.textContent = SIZE_REF.toLocaleString('en-US');
  if (data.example || data.example_note || list.some((p) => p.example)) $('example-banner').classList.remove('hidden');

  // 地块大小 → 动态布局（混合落位 + 碰撞推开，互不重叠、不压路；不按占地把大宅赶到外圈）
  const infos = list.map((p) => {
    const ratio = p.followers / base;                          // 对比用（相对我）
    const sizeRatio = p.followers / SIZE_REF;                  // 占地租子（绝对参照粉）
    const f = lotScale(sizeRatio), L = LOT_BASE * f;
    const hr = mulberry(hashStr(p.handle) + 77), asp = 0.85 + hr() * 0.33;     // 非正方形地块
    return { ...p, ratio, type: classifyByFollowers(p.followers), L, W: L * Math.sqrt(asp), D: L / Math.sqrt(asp), area: f * f, me: base };
  });
  const meSize = lotScale(me.followers / SIZE_REF), meL = LOT_BASE * meSize;
  const meInfo = { ...me, isMe: true, mutual: false, ratio: 1, type: classifyByFollowers(me.followers), L: meL, W: meL, D: meL, area: meSize * meSize, me: base };
  fitCenterForMe(meL);
  makeRoads(hashStr(me.handle));
  // 先占中环公共设施脚打印，房屋 layout 绕开（保证湖/公园/商场等始终可见）
  const reservedAmenities = reserveAmenities();
  layoutLots(infos, reservedAmenities);
  const amenityLots = placeAmenities(reservedAmenities);
  const sr = LAYOUT_R + 6;
  Object.assign(sun.shadow.camera, { left: -sr, right: sr, top: sr, bottom: -sr }); sun.shadow.camera.updateProjectionMatrix();

  buildGround();
  const meHouse = placeHouse(meInfo, null);
  // flag next to my house
  const flagZ = meL / 2 + 1.2;
  const pole = mesh(new THREE.CylinderGeometry(0.07, 0.07, 7, 8), mat('#d9dde0', { metalness: 0.5, roughness: 0.3 })); pole.position.set(0, 3.5, flagZ); scene.add(pole);
  const flag = mesh(new THREE.PlaneGeometry(1.8, 1.1), new THREE.MeshStandardMaterial({ color: '#ff7a3d', side: THREE.DoubleSide })); flag.position.set(0.9, 6.35, flagZ); scene.add(flag);

  const lots = [];
  for (const info of infos) {
    const slot = { x: info.x, z: info.z, rot: info.rot };
    placeHouse(info, slot);
    lots.push({ x: info.x, z: info.z, rot: info.rot, hw: info.W / 2, hd: info.D / 2 });
  }
  lots.push({ x: 0, z: 0, rot: 0, hw: meInfo.W / 2 + 0.3, hd: meInfo.D / 2 + 0.3 });
  lots.push(...amenityLots);
  const allTrees = houses.flatMap((h) => h.trees);
  buildTrees(allTrees, lots);
  buildCars();
  flushWindows();
  rebuildWalkColliders();
  goHome(false);
  initNightFromStorage();

  // 调试 / promo：暴露相机与场景（无副作用）
  window.__promoApi = {
    camera, controls, scene, renderer, houses, amenities: AMENITIES, BUILD_ID, THREE,
    getHomeView: () => homeView,
    getLayoutR: () => LAYOUT_R,
    clearTween: () => { tween = null; },
    goHome,
    setCamera(pos, target) {
      tween = null;
      camera.position.set(pos.x, pos.y, pos.z);
      controls.target.set(target.x, target.y, target.z);
      controls.update();
    },
    findHouse(handle) {
      const h = String(handle || '').replace(/^@/, '').toLowerCase();
      return houses.find((x) => x.info && String(x.info.handle).toLowerCase() === h) || null;
    },
    flyToHouse, flyTo, matchHouses, findHouseByFocus, flyToRandomNeighbor, applyFocusFromUrl, clearFilter, setFilterPreset, showToast,
    enterWalkMode, exitWalkMode, toggleWalkMode, walkColliders,
    openCard, closeCard, showTooltip, hideTooltip, setActive,
    setNight, toggleNight, updateAvatarPlates, enqueueAvatarPlate,
    stepCars, drawMinimap, updateLabels, renderSearchDD, pickSearchHouse, locateFromSearch,
    enablePromoWalk() {
      promoWalkUnlocked = true;
      walkMode = true;
      controls.enabled = false;
      const gate = $('walk-gate'); if (gate) gate.classList.add('hidden');
      setWalkHud(true);
      const btn = $('btn-walk'); if (btn) { btn.setAttribute('aria-pressed', 'true'); btn.textContent = '🚶 漫游中'; }
      document.body.classList.add('walk-mode');
      document.body.classList.add('walk-locked');
    },
    disablePromoWalk() {
      promoWalkUnlocked = false;
      if (walkMode) exitWalkMode(false);
      document.body.classList.remove('walk-locked');
    },
    setWalkKeys(partial) { Object.assign(walkKeys, partial || {}); },
    getWalkKeys: () => ({ ...walkKeys }),
    stepWalkForce(dt) { promoWalkUnlocked = true; stepWalk(dt); },
    meSpawnPose, resolveWalk, EYE_H, WALK_SPEED, SPRINT_SPEED,
    getCameraYaw: () => camera.rotation.y,
    setCameraYaw(yaw) { camera.rotation.order = 'YXZ'; camera.rotation.y = yaw; camera.rotation.x = 0; },
    forceAllLabels() {
      const btn = $('btn-labels');
      if (btn && btn.getAttribute('aria-pressed') !== 'true') btn.click();
      updateLabels();
      updateAvatarPlates();
    },
    syncFilterUI, applyFilter,
    tick(dt) {
      stepCars(dt);
      // flag wave for a bit of life
      if (typeof flag !== 'undefined' && flag) flag.rotation.y = Math.sin(performance.now() / 600) * 0.15;
      renderer.render(scene, camera);
      updateLabels();
      drawMinimap();
      updateAvatarPlates();
    },
    projectAnchor(house) {
      if (!house) return null;
      const v = house.anchor.clone().project(camera);
      return {
        x: (v.x * 0.5 + 0.5) * innerWidth,
        y: (-v.y * 0.5 + 0.5) * innerHeight,
        visible: v.z <= 1,
      };
    },
  };

  applyFocusFromUrl();

  const clock = new THREE.Clock();
  let first = true;
  renderer.setAnimationLoop((now) => {
    const dt = Math.min(0.05, clock.getDelta());
    if (walkMode) {
      stepWalk(dt);
    } else {
      stepTween(now);
      controls.update();
    }
    stepCars(dt);
    flag.rotation.y = Math.sin(now / 600) * 0.15;
    renderer.render(scene, camera);
    if (walkMode) {
      if (!updateLabels._t || now - updateLabels._t > 100) { updateLabels._t = now; updateLabels(); }
    } else {
      updateLabels();
    }
    if (!drawMinimap._t || now - drawMinimap._t > (walkMode ? 160 : 80)) { drawMinimap._t = now; drawMinimap(); }
    const avCadence = walkMode ? 100 : 120;
    if (!updateAvatarPlates._t || now - updateAvatarPlates._t > avCadence) { updateAvatarPlates._t = now; updateAvatarPlates(); }
    if (first) { first = false; $('loading').classList.add('done'); document.body.dataset.ready = '1'; syncCtaClass(); }
  });
}
main();


/* ------------------------------------------------------------- build-your-own street card + modal */
(function initBuildStreet() {
  const cta = $('build-cta');
  const reopen = $('build-cta-reopen');
  const closeCta = $('build-cta-close');
  const openBtn = $('build-cta-open');
  const modal = $('build-modal');
  const backdrop = $('build-modal-backdrop');
  const closeModal = $('build-modal-close');
  const confirmBtn = $('build-modal-confirm');
  const meEl = $('build-me-input');
  const nEl = $('build-n-input');

  const urlInfo = currentStreetFromUrl();
  fillStreetForm(urlInfo.handle || DEFAULT_HANDLE, urlInfo.target);

  function setCtaHidden(hidden) {
    if (cta) cta.classList.toggle('hidden', hidden);
    if (reopen) reopen.classList.toggle('hidden', !hidden);
    syncCtaClass();
  }

  function fillModalFromStreet() {
    const st = currentStreetState();
    if (meEl) meEl.value = st.handle || '';
    if (nEl) nEl.value = String(st.target || DEFAULT_TARGET);
  }

  function openModal() {
    if (!modal) return;
    fillModalFromStreet();
    modal.classList.remove('hidden');
    try { if (meEl) { meEl.focus(); meEl.select(); } } catch (_) {}
  }

  function hideModal() {
    if (modal) modal.classList.add('hidden');
  }

  function applySettings() {
    if (!meEl || !nEl) return;
    const h = normalizeHandle(meEl.value);
    if (!h) {
      showToast('账号格式不对：只要 1–15 位字母、数字或下划线');
      try { meEl.focus(); meEl.select(); } catch (_) {}
      return;
    }
    const rawN = String(nEl.value || '').trim();
    const t = clampTarget(rawN === '' ? DEFAULT_TARGET : nEl.value, DEFAULT_TARGET);
    if (t.clamped) {
      nEl.value = String(t.value);
      showToast(`房屋数量已调整为 ${t.value}（范围 1–100）`);
    }
    meEl.value = h;
    fillStreetForm(h, t.value);
    const prev = currentStreetFromUrl();
    const handleChanged = h.toLowerCase() !== String(prev.handle || '').toLowerCase();
    replaceStreetUrl({ handle: h, target: t.value, keepFocus: !handleChanged });
    location.reload();
  }

  if (cta) {
    cta.addEventListener('click', (e) => {
      if (e.target.closest('#build-cta-close')) return;
      openModal();
    });
  }
  if (closeCta) closeCta.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setCtaHidden(true);
  });
  if (reopen) reopen.addEventListener('click', () => {
    setCtaHidden(false);
  });
  if (openBtn) openBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openModal();
  });
  if (closeModal) closeModal.addEventListener('click', (e) => {
    e.preventDefault();
    hideModal();
  });
  if (backdrop) backdrop.addEventListener('click', hideModal);
  if (confirmBtn) confirmBtn.addEventListener('click', (e) => {
    e.preventDefault();
    applySettings();
  });
  const onEnter = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applySettings();
    }
  };
  if (meEl) meEl.addEventListener('keydown', onEnter);
  if (nEl) nEl.addEventListener('keydown', onEnter);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!modal || modal.classList.contains('hidden')) return;
    e.preventDefault();
    hideModal();
  });
})();

/* ------------------------------------------------------------- refresh (fxtwitter via Worker) */
(function initRefresh() {
  const btn = $('btn-refresh');
  const panel = $('refresh-panel');
  const title = $('rf-title');
  const msg = $('rf-msg');
  const fill = $('rf-bar-fill');
  const closeBtn = $('rf-close');
  if (!btn || !panel) return;

  let pollTimer = 0;
  let reloading = false;
  let watchedRun = false;

  function doneReloadKey(st) {
    const handle = streetHandleForApi();
    const at = st && st.last_success_at ? st.last_success_at : 0;
    return 'xstreet-done-reload:' + handle + ':' + at;
  }
  function alreadyReloadedForDone(st) {
    try { return sessionStorage.getItem(doneReloadKey(st)) === '1'; } catch { return false; }
  }
  function markReloadedForDone(st) {
    try { sessionStorage.setItem(doneReloadKey(st), '1'); } catch {}
  }

  function setBar(pct) {
    if (!fill) return;
    const n = Math.max(0, Math.min(100, Number(pct) || 0));
    fill.style.width = n + '%';
  }
  function hideLoadError() {
    const er = $('error');
    if (er) er.classList.add('hidden');
  }
  function showPanel() {
    panel.classList.remove('hidden');
  }
  function hidePanel() {
    panel.classList.add('hidden');
    panel.classList.remove('is-error');
    if (closeBtn) closeBtn.classList.add('hidden');
  }
  function remainText(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const mins = Math.max(1, Math.ceil(s / 60));
    return `刚刚刷过，还要等 ${mins} 分钟才能再刷`;
  }
  function renderStatus(st, opts = {}) {
    if (!st) return;
    const state = st.state || '';
    showPanel();
    if (closeBtn) closeBtn.classList.toggle('hidden', !(state === 'error' || state === 'cooldown' || opts.forceClose));
    panel.classList.toggle('is-error', state === 'error');
    if (state === 'running') {
      watchedRun = true;
      hideLoadError();
      if (title) title.textContent = '正在刷新街区';
      if (msg) msg.textContent = st.message || '正在拉数据…';
      setBar(st.progress || 4);
      btn.disabled = true;
      return;
    }
    if (state === 'done') {
      hideLoadError();
      if (title) title.textContent = '刷新完成';
      if (msg) msg.textContent = st.message || '完成，正在更新街区…';
      setBar(100);
      btn.disabled = true;
      // 只在这次页面里盯过正在跑的任务时才整页重载一次；
      // 重载后 status 仍是 done，不能再 reload，否则会一直刷。
      const already = alreadyReloadedForDone(st);
      if (already) {
        hidePanel();
        btn.disabled = false;
        return;
      }
      if (watchedRun && !reloading) {
        reloading = true;
        markReloadedForDone(st);
        setTimeout(() => { location.reload(); }, 400);
      } else if (!watchedRun) {
        hidePanel();
        btn.disabled = false;
      }
      return;
    }
    if (state === 'error') {
      if (title) title.textContent = '刷新失败';
      if (msg) msg.textContent = st.message || st.error || '刷新失败，过一会儿再试';
      setBar(st.progress || 0);
      btn.disabled = false;
      return;
    }
    if (state === 'cooldown' || (st.cooldown_remain_sec > 0 && opts.fromClick)) {
      if (title) title.textContent = '还不能刷新';
      if (msg) msg.textContent = st.message || remainText(st.cooldown_remain_sec);
      setBar(100);
      btn.disabled = false;
      if (closeBtn) closeBtn.classList.remove('hidden');
      return;
    }
  }
  function stopPoll() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
  }
  function streetHandleForApi() {
    const st = currentStreetState();
    const urlInfo = currentStreetFromUrl();
    return (st.handle || urlInfo.handle || DEFAULT_HANDLE).toLowerCase();
  }
  async function fetchStatus() {
    const handle = streetHandleForApi();
    const res = await fetch('/api/refresh/status?handle=' + encodeURIComponent(handle), { cache: 'no-store' });
    const data = await res.json();
    return data && data.status ? data.status : data;
  }
  let pollFails = 0;
  async function pollOnce() {
    try {
      const st = await fetchStatus();
      pollFails = 0;
      renderStatus(st);
      if (st && st.state === 'running') return;
      if (st && st.state === 'done') { stopPoll(); return; }
      stopPoll();
      if (st && st.state === 'error') return;
    } catch (e) {
      pollFails += 1;
      // 刷新可能还在跑，进度请求偶发失败时不要立刻当成整次失败。
      if (pollFails < 5) return;
      if (title && msg && (title.textContent || '').includes('正在刷新')) {
        msg.textContent = '进度暂时看不全，仍在重试…';
        return;
      }
      stopPoll();
      renderStatus({ state: 'error', message: '看刷新进度失败：' + (e.message || e), error: String(e) });
    }
  }
  function startPoll() {
    stopPoll();
    pollFails = 0;
    pollOnce();
    pollTimer = setInterval(pollOnce, 2000);
  }

  function tryAutoRefresh() {
    if (!_streetAutoRefresh) return;
    if (btn.disabled) return;
    if (pollTimer) { _streetAutoRefresh = false; return; }
    _streetAutoRefresh = false;
    btn.click();
  }
  window.addEventListener('xstreet-autorefresh', tryAutoRefresh);

  async function resumeIfRunning() {
    try {
      const st = await fetchStatus();
      if (st && st.state === 'running') {
        _streetAutoRefresh = false;
        renderStatus(st);
        startPoll();
        return true;
      }
      // 完成状态会一直留在存储里。页面刚加载时已经在读 data.json，
      // 不要再走「完成，正在更新街区」的整页重载。
    } catch (_) {}
    return false;
  }

  resumeIfRunning().then((resumed) => { if (!resumed) tryAutoRefresh(); });

  btn.addEventListener('click', async () => {
    const st = currentStreetState();
    const handle = normalizeHandle(st.handle);
    if (!handle) {
      showToast('账号格式不对：只要 1–15 位字母、数字或下划线');
      return;
    }
    const t = clampTarget(st.target, DEFAULT_TARGET);
    if (t.clamped) {
      showToast(`房屋数量已调整为 ${t.value}（范围 1–100）`);
    }
    const target = t.value;
    fillStreetForm(handle, target);
    const prev = currentStreetFromUrl();
    const handleChanged = handle.toLowerCase() !== String(prev.handle || '').toLowerCase();
    replaceStreetUrl({ handle, target, keepFocus: !handleChanged });

    hidePanel();
    panel.classList.remove('is-error');
    showPanel();
    if (title) title.textContent = '正在刷新街区';
    if (msg) msg.textContent = `正在读取 @${handle} 的账号资料，随后按 ${target} 位邻居生成`;
    setBar(2);
    btn.disabled = true;
    try {
      const res = await fetch('/api/refresh', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handle, target }),
      });
      const data = await res.json().catch(() => null);
      const st = data && data.status ? data.status : null;
      if (data && data.reason === 'fresh') {
        const freshMsg = (st && st.message) || '1小时内已有这份街区，直接使用已有数据';
        hidePanel();
        btn.disabled = false;
        showToast(freshMsg);
        // 页面已在展示这份街区时不必整页重载；若刚进来还没加载到数据，只重载一次去读 data.json。
        if (!document.body.dataset.ready) {
          const key = 'xstreet-fresh-reload:' + handle;
          let already = false;
          try { already = sessionStorage.getItem(key) === '1'; } catch (_) {}
          if (!already) {
            try { sessionStorage.setItem(key, '1'); } catch (_) {}
            location.reload();
          }
        }
        return;
      }
      if (data && data.reason === 'cooldown') {
        // 1 小时新鲜度应走 reason=fresh；这里只兜底旧接口。
        renderStatus({ ...(st || {}), state: 'cooldown' }, { fromClick: true });
        btn.disabled = false;
        return;
      }
      if (data && data.reason === 'busy') {
        renderStatus({ state: 'error', message: (data && data.message) || '现在有人在刷新，请稍后再试' });
        btn.disabled = false;
        return;
      }
      if (data && (data.reason === 'invalid_handle' || data.reason === 'invalid_target')) {
        renderStatus({ state: 'error', message: data.message || '参数不对' });
        btn.disabled = false;
        return;
      }
      if (st && (st.state === 'running' || data.accepted || data.reason === 'running')) {
        renderStatus({ ...st, state: 'running' });
        startPoll();
        return;
      }
      if (st && st.state === 'error') {
        renderStatus(st);
        btn.disabled = false;
        return;
      }
      renderStatus({ state: 'error', message: (data && (data.message || (data.status && data.status.message) || data.error)) || `刷新没开始（HTTP ${res.status}）` });
      btn.disabled = false;
    } catch (e) {
      renderStatus({ state: 'error', message: '刷新请求失败：' + (e.message || e), error: String(e) });
      btn.disabled = false;
    }
  });
  if (closeBtn) closeBtn.addEventListener('click', hidePanel);
})();
