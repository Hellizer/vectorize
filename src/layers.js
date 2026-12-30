// src/layers.js
// Слойная векторизация (paint-order): подложка цвета lineart + цветовые слои поверх.
// Каждая область — замкнутый полигон; нижние слои заливаются без дырок,
// верхние перекрывают их. Ink-барьер исключает линии из цветовых областей,
// поэтому подложка просвечивает в виде контура/линий. Порядок: большие слои ниже.
//
// Этап A: апскейл маски (FC.upscale) → гауссово поле → marching squares →
// замкнутые субпиксельные полигоны → фитинг кубических Безье с защитой углов.

import { buildRegions } from './regions.js';
import { oklabToRgb } from './color.js';
import { binaryDilate } from './filters.js';

// ============ настройки (крутятся из консоли, затем «Пересчитать») ============
const FC = (globalThis.FC ||= {});
FC.smoothSigma ??= 1.8;  // σ размытия маски перед трассировкой (в пикселях кадра)
FC.isoLevel    ??= 0.5;  // уровень изолинии
FC.underlayEps ??= 0.4;  // RDP-фильтр пыли подложки
FC.celEps      ??= 0.4;  // RDP-фильтр пыли селеев
FC.curveEps    ??= 1.3;  // допуск кубика — главный компромисс кривизны
FC.lineEps     ??= 0.35; // что прямее этого — то прямая
FC.useSubpixel ??= true; // false → старая трассировка traceLoops (fallback)
FC.cornerAngle ??= 100;  // острее этого угла — жёсткий угол, градусы
FC.upscale     ??= 2;    // апскейл маски перед трассировкой (1 = выкл, 2–3 разумно)

// VS — плотность точек контура относительно выходных пикселей.
// Все «окна в точках» умножают на неё, допуски (в px) — нет.
let VS = 1;

// точка — либо массив [x, y] (старая трассировка), либо объект {x, y} (субпиксель)
const PX = p => Array.isArray(p) ? p[0] : p.x;
const PY = p => Array.isArray(p) ? p[1] : p.y;

const _sub  = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const _add  = (a, b) => ({ x: a.x + b.x, y: a.y + b.y });
const _mul  = (a, k) => ({ x: a.x * k, y: a.y * k });
const _len  = (a) => Math.hypot(a.x, a.y);
const _norm = (a) => { const l = _len(a); return l < 1e-9 ? { x: 0, y: 0 } : { x: a.x / l, y: a.y / l }; };

function _chordDist(p, a, b) {
  const abx = b.x - a.x, aby = b.y - a.y;
  const l2 = abx * abx + aby * aby;
  if (l2 < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * abx), p.y - (a.y + t * aby));
}

function _cubic(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return {
    x: u*u*u*p0.x + 3*u*u*t*p1.x + 3*u*t*t*p2.x + t*t*t*p3.x,
    y: u*u*u*p0.y + 3*u*u*t*p1.y + 3*u*t*t*p2.y + t*t*t*p3.y
  };
}

function _cubicDist(p, p0, p1, p2, p3) {
  let best = Infinity;
  for (let i = 0; i <= 16; i++) {
    const c = _cubic(p0, p1, p2, p3, i / 16);
    const dd = Math.hypot(p.x - c.x, p.y - c.y);
    if (dd < best) best = dd;
  }
  return best;
}

// скользящее среднее по прогону; концы фиксируем, чтобы сегменты стыковались точно
function _smoothRun(pts, w) {
  const n = pts.length;
  if (n < 5 || w < 1) return pts;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    let sx = 0, sy = 0;
    for (let j = -w; j <= w; j++) {
      const k = Math.min(n - 1, Math.max(0, i + j));
      sx += pts[k].x; sy += pts[k].y;
    }
    out[i] = { x: sx / (2 * w + 1), y: sy / (2 * w + 1) };
  }
  out[0] = pts[0]; out[n - 1] = pts[n - 1];
  return out;
}

// фитинг открытого прогона: emits ['L', p] или ['C', p1, p2, p3]
// оценка ошибки — по сглаженной копии, сплит и выдача — по исходной
function fitRun(pts, out) {
  const n = pts.length;
  if (n < 2) return;
  if (n === 2) { out.push(['L', pts[1]]); return; }
  const sp = _smoothRun(pts, Math.max(1, Math.round(FC.smoothSigma * 0.8 * VS)));
  const p0 = sp[0], p3 = sp[n - 1];
  // 1) прямая — с жёстким допуском
  let cMax = 0, cIdx = 1;
  for (let i = 1; i < n - 1; i++) {
    const e = _chordDist(sp[i], p0, p3);
    if (e > cMax) { cMax = e; cIdx = i; }
  }
  if (cMax <= FC.lineEps) { out.push(['L', p3]); return; }
  // 2) кубик: касательные по «руке», перебор длины ручек
  const armT = Math.max(2, Math.round(FC.smoothSigma * 1.5 * VS));
  const i1 = Math.min(armT, n - 2), i2 = Math.max(n - 1 - armT, 1);
  const tl = _norm(_sub(sp[i1], sp[0]));
  const tr = _norm(_sub(sp[i2], sp[n - 1]));
  const h  = Math.hypot(p3.x - p0.x, p3.y - p0.y) / 3;
  let bestE = Infinity, bestP1 = null, bestP2 = null, bestKIdx = cIdx;
  for (let k = 0.4; k <= 1.6 + 1e-9; k += 0.15) {
    const q1 = _add(p0, _mul(tl, h * k));
    const q2 = _add(p3, _mul(tr, h * k));
    let e = 0, ki = cIdx;
    for (let i = 1; i < n - 1; i++) {
      const d = _cubicDist(sp[i], p0, q1, q2, p3);
      if (d > e) { e = d; ki = i; }
    }
    if (e < bestE) { bestE = e; bestP1 = q1; bestP2 = q2; bestKIdx = ki; }
  }
  if (bestE <= FC.curveEps) { out.push(['C', bestP1, bestP2, p3]); return; }
  // 3) сплит там, где кубик ошибается сильнее всего
  const splitI = Math.max(1, Math.min(n - 2, bestKIdx));
  fitRun(pts.slice(0, splitI + 1), out);
  fitRun(pts.slice(splitI), out);
}

function polyToCurve(pts) {
  const n = pts.length;
  if (n < 4) return '';

  // углы — по сглаженному контуру, с подавлением не-минимумов
  const arm = Math.max(3, Math.round(FC.smoothSigma * 2.5 * VS));
  const wrap = (j, m) => ((j % m) + m) % m; // кольцевой индекс, безопасный для отрицательных
  const spts = _smoothRun(pts, arm);
  const angs = new Float32Array(n).fill(180);
  for (let i = 0; i < n; i++) {
    const v1 = _sub(spts[i], spts[wrap(i - arm, n)]);
    const v2 = _sub(spts[wrap(i + arm, n)], spts[i]);
    const l1 = _len(v1), l2 = _len(v2);
    if (l1 < 1e-6 || l2 < 1e-6) continue;
    const cos = (v1.x * v2.x + v1.y * v2.y) / (l1 * l2);
    angs[i] = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
  }
  const isCorner = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    if (angs[i] >= FC.cornerAngle) continue;
    let isMin = true;
    for (let d = -arm; d <= arm && isMin; d++) {
      if (d === 0) continue;
      if (angs[wrap(i + d, n)] < angs[i]) isMin = false;
    }
    isCorner[i] = isMin;
  }

  const corners = [];
  for (let i = 0; i < n; i++) if (isCorner[i]) corners.push(i);

  const fx = (p) => PX(p).toFixed(2), fy = (p) => PY(p).toFixed(2);
  let d;
  const s0 = corners.length >= 2 ? corners[0] : 0;
  d = 'M' + fx(pts[s0]) + ' ' + fy(pts[s0]);

  const emit = (arr) => {
    const segs = [];
    fitRun(arr, segs);
    for (const s of segs) {
      if (s[0] === 'L')
        d += 'L' + fx(s[1]) + ' ' + fy(s[1]);
      else
        d += 'C' + fx(s[1]) + ' ' + fy(s[1]) + ' '
                  + fx(s[2]) + ' ' + fy(s[2]) + ' '
                  + fx(s[3]) + ' ' + fy(s[3]);
    }
  };

  if (corners.length < 2) {
    emit(pts); // весь контур — один плавный прогон
  } else {
    for (let k = 0; k < corners.length; k++) {
      const s = corners[k], e = corners[(k + 1) % corners.length];
      const len = (e - s + n) % n;
      if (len === 0) continue;
      if (len === 1) { d += 'L' + fx(pts[e]) + ' ' + fy(pts[e]); continue; }
      const arr = [];
      for (let i = 0; i <= len; i++) arr.push(pts[(s + i) % n]);
      emit(arr);
    }
  }
  return d + 'Z';
}

function loopArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    s += PX(a) * PY(b) - PX(b) * PY(a);
  }
  return s / 2;
}

// Marching squares по сетке углов пикселей (fallback). Возвращает замкнутые
// контуры в координатах пикселей (целые/полуцелые).
function traceLoops(mask, W, H) {
  const adj = new Map();
  const edges = [];
  const add = (a, b) => {
    const id = edges.length;
    edges.push([a, b]);
    const ka = a[0] + ',' + a[1], kb = b[0] + ',' + b[1];
    let la = adj.get(ka); if (!la) { la = []; adj.set(ka, la); } la.push(id);
    let lb = adj.get(kb); if (!lb) { lb = []; adj.set(kb, lb); } lb.push(id);
  };
  const ins = (x, y) => (x < 0 || y < 0 || x >= W || y >= H) ? 0 : mask[y * W + x];
  for (let y = -1; y < H; y++) {
    for (let x = -1; x < W; x++) {
      const tl = ins(x, y), tr = ins(x + 1, y), br = ins(x + 1, y + 1), bl = ins(x, y + 1);
      const c = tl | (tr << 1) | (br << 2) | (bl << 3);
      if (c === 0 || c === 15) continue;
      const T = [2 * x + 1, 2 * y], R = [2 * x + 2, 2 * y + 1], B = [2 * x + 1, 2 * y + 2], L = [2 * x, 2 * y + 1];
      switch (c) {
        case 1: add(L, T); break;
        case 2: add(T, R); break;
        case 3: add(L, R); break;
        case 4: add(R, B); break;
        case 5: add(L, T); add(R, B); break;
        case 6: add(T, B); break;
        case 7: add(L, B); break;
        case 8: add(B, L); break;
        case 9: add(T, B); break;
        case 10: add(T, R); add(B, L); break;
        case 11: add(R, B); break;
        case 12: add(R, L); break;
        case 13: add(T, R); break;
        case 14: add(T, L); break;
      }
    }
  }
  const used = new Uint8Array(edges.length);
  const loops = [];
  for (let e0 = 0; e0 < edges.length; e0++) {
    if (used[e0]) continue;
    const pts = [];
    let e = e0;
    let v = edges[e0][0];
    const startKey = v[0] + ',' + v[1];
    for (;;) {
      used[e] = 1;
      pts.push([edges[e][0][0] / 2, edges[e][0][1] / 2]);
      const a = edges[e][0], b = edges[e][1];
      v = (a[0] === v[0] && a[1] === v[1]) ? b : a;
      if (v[0] + ',' + v[1] === startKey) break;
      const list = adj.get(v[0] + ',' + v[1]) || [];
      let ne = -1;
      for (let q = 0; q < list.length; q++) if (!used[list[q]]) { ne = list[q]; break; }
      if (ne < 0) break;
      e = ne;
    }
    if (pts.length >= 3) loops.push(pts);
  }
  return loops;
}

function rdp(pts, eps) {
  const n = pts.length;
  if (n <= 2) return pts;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]], eps2 = eps * eps;
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a < 2) continue;
    const ax = PX(pts[a]), ay = PY(pts[a]), bx = PX(pts[b]), by = PY(pts[b]);
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let md = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const px = PX(pts[i]), py = PY(pts[i]);
      let d2;
      if (len2 < 1e-9) d2 = (px - ax) ** 2 + (py - ay) ** 2;
      else {
        let t = ((px - ax) * dx + (py - ay) * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        d2 = (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2;
      }
      if (d2 > md) { md = d2; idx = i; }
    }
    if (md > eps2 && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

function rdpClosed(pts, eps) {
  if (pts.length <= 3) return pts;
  const s = rdp(pts.concat([pts[0]]), eps);
  s.pop();
  // замыкаем: копия первой точки в конец (Z в SVG добавит нулевой отрезок)
  s.push(Array.isArray(s[0]) ? s[0].slice() : { x: s[0].x, y: s[0].y, key: s[0].key });
  return s.length >= 4 ? s : pts;
}

function loopsToPath(polys) {
  let d = '', skipped = 0;
  for (const p of polys) {
    const a = p[0], b = p[p.length - 1];
    const dx = PX(a) - PX(b), dy = PY(a) - PY(b);
    if (dx * dx + dy * dy > 4) { skipped++; continue; } // зазор > 2 px — не кольцо
    d += polyToCurve(p);
  }
  if (skipped) console.warn('[FC] незамкнутых полигонов пропущено:', skipped);
  return d;
}

function binaryErode(mask, W, H, r) {
  const inv = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) inv[i] = mask[i] ? 0 : 1;
  const d = binaryDilate(inv, W, H, r);
  const out = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) out[i] = d[i] ? 0 : 1;
  return out;
}
function morphClose(mask, W, H, r) {
  return binaryErode(binaryDilate(mask, W, H, r), W, H, r);
}

// ============ субпиксельная трассировка: апскейл + гаусс + marching squares ===

function _gaussK1D(sigma) {
  const r = Math.max(1, Math.ceil(sigma * 2.5));
  const k = new Float32Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) { const v = Math.exp(-(i * i) / (2 * sigma * sigma)); k[i + r] = v; s += v; }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  return { k, r };
}

// билинейный апскейл маски в S раз (значения 0..1 — мягкие края между пикселями)
function upscaleMask(mask, W, H, S) {
  const w2 = W * S, h2 = H * S;
  const out = new Float32Array(w2 * h2);
  for (let y2 = 0; y2 < h2; y2++) {
    const fy = (y2 + 0.5) / S - 0.5;
    const y0 = Math.floor(fy), ty = Math.max(0, Math.min(1, fy - y0));
    const ya = Math.max(0, Math.min(H - 1, y0));
    const yb = Math.max(0, Math.min(H - 1, y0 + 1));
    const ra = ya * W, rb = yb * W;
    for (let x2 = 0; x2 < w2; x2++) {
      const fx = (x2 + 0.5) / S - 0.5;
      const x0 = Math.floor(fx), tx = Math.max(0, Math.min(1, fx - x0));
      const xa = Math.max(0, Math.min(W - 1, x0));
      const xb = Math.max(0, Math.min(W - 1, x0 + 1));
      const a = mask[ra + xa], b = mask[ra + xb];
      const c = mask[rb + xa], dd = mask[rb + xb];
      out[y2 * w2 + x2] = (a + (b - a) * tx) * (1 - ty) + (c + (dd - c) * tx) * ty;
    }
  }
  return out;
}

// мягкая маска (Uint8 или Float32) → поле 0..1 (разделимое размытие, края replicate)
function maskToField(mask, W, H, sigma) {
  const { k, r } = _gaussK1D(sigma);
  const tmp = new Float32Array(W * H), out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      let a = 0;
      for (let i = -r; i <= r; i++) a += mask[row + Math.min(W - 1, Math.max(0, x + i))] * k[i + r];
      tmp[row + x] = a;
    }
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      let a = 0;
      for (let i = -r; i <= r; i++) a += tmp[Math.min(H - 1, Math.max(0, y + i)) * W + x] * k[i + r];
      out[y * W + x] = a;
    }
  }
  return out;
}

// marching squares по полю → замкнутые субпиксельные полигоны [{x, y}]
// точки адресуются ребром сетки: у каждого ребра ровно одно пересечение
function traceFieldLoops(field, W, H, level) {
  const lerp = (a, b) => {
    const d = b - a;
    if (Math.abs(d) < 1e-6) return 0.5;
    let t = (level - a) / d;
    return t < 0 ? 0 : t > 1 ? 1 : t;
  };
  const pts = new Map();
  const hPt = (x, y, t) => {
    const k = 2 * (y * W + x);
    let p = pts.get(k);
    if (!p) { p = { x: x + t, y, key: k }; pts.set(k, p); }
    return p;
  };
  const vPt = (x, y, t) => {
    const k = 2 * (y * W + x) + 1;
    let p = pts.get(k);
    if (!p) { p = { x, y: y + t, key: k }; pts.set(k, p); }
    return p;
  };

  const segs = [];
  for (let y = 0; y < H - 1; y++) {
    for (let x = 0; x < W - 1; x++) {
      const f00 = field[y * W + x],       f10 = field[y * W + x + 1];
      const f01 = field[(y + 1) * W + x], f11 = field[(y + 1) * W + x + 1];
      const idx = (f00 > level ? 1 : 0) | (f10 > level ? 2 : 0) |
                  (f11 > level ? 4 : 0) | (f01 > level ? 8 : 0);
      if (idx === 0 || idx === 15) continue;
      const T = hPt(x, y,     lerp(f00, f10));
      const B = hPt(x, y + 1, lerp(f01, f11));
      const L = vPt(x,     y, lerp(f00, f01));
      const R = vPt(x + 1, y, lerp(f10, f11));
      switch (idx) {
        case 1:  segs.push([T, L]); break;
        case 14: segs.push([L, T]); break;
        case 2:  segs.push([R, T]); break;
        case 13: segs.push([T, R]); break;
        case 3:  segs.push([R, L]); break;
        case 12: segs.push([L, R]); break;
        case 4:  segs.push([B, R]); break;
        case 11: segs.push([R, B]); break;
        case 6:  segs.push([B, T]); break;
        case 9:  segs.push([T, B]); break;
        case 7:  segs.push([B, L]); break;
        case 8:  segs.push([L, B]); break;
        case 5:  segs.push([T, L], [B, R]); break;
        case 10: segs.push([R, T], [L, B]); break;
      }
    }
  }

  const used = new Uint8Array(segs.length);
  const starts = new Map();
  segs.forEach((s, i) => {
    let a = starts.get(s[0].key); if (!a) starts.set(s[0].key, a = []);
    a.push(i);
  });

  const loops = [];
  let broken = 0;
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const loop = [segs[i][0], segs[i][1]];
    const start = segs[i][0];
    let cur = segs[i][1];
    let guard = segs.length + 8;
    while (guard-- > 0 && cur.key !== start.key) {
      const cands = starts.get(cur.key) || [];
      let ni = -1;
      for (const si of cands) if (!used[si]) { ni = si; break; }
      if (ni < 0) { broken++; break; }
      used[ni] = 1;
      cur = segs[ni][1];
      loop.push(cur);
    }
    if (loop.length >= 4 && cur.key === start.key) loops.push(loop);
  }
  if (broken) console.warn('[FC] разорванных цепочек:', broken);
  return loops;
}

function _polyArea2(loop) {
  let s = 0;
  for (let i = 0, n = loop.length, j = n - 1; i < n; j = i++)
    s += (loop[j].x + loop[i].x) * (loop[j].y - loop[i].y);
  return Math.abs(s) / 2;
}

// вход: бинарная маска → сглаженные субпиксельные упрощённые циклы [{x, y}]
function traceSmoothLoops(mask, W, H, opts = {}) {
  const sigma   = opts.sigma   ?? FC.smoothSigma;
  const level   = opts.level   ?? FC.isoLevel;
  const eps     = opts.eps     ?? FC.underlayEps;
  const minArea = opts.minArea ?? 4;

  const S = Math.max(1, Math.round(FC.upscale || 1));
  VS = S;

  let pw = W, ph = H, src;
  if (S > 1) { src = upscaleMask(mask, W, H, S); pw = W * S; ph = H * S; }
  else src = mask;

  // рамка: толщина должна гасить поле до нуля задолго до края массива
  const padW = Math.max(2, Math.ceil(2.5 * sigma * S));
  const PW = pw + 2 * padW, PH = ph + 2 * padW;
  const padded = new Float32Array(PW * PH);
  for (let y = 0; y < ph; y++) {
    const s = y * pw, d = (y + padW) * PW + padW;
    for (let x = 0; x < pw; x++) padded[d + x] = src[s + x];
  }

  // σ в масштабе апскейла: сглаживание остаётся тем же в пикселях кадра
  const field = maskToField(padded, PW, PH, sigma * S);
  const out = [];
  for (const loop of traceFieldLoops(field, PW, PH, level)) {
    if (_polyArea2(loop) < minArea * S * S) continue;
    // внешний контур рамки — выкидываем касанием края

    let touches = false;
    for (const p of loop) {
      if (p.x < 1 || p.y < 1 || p.x > PW - 1 || p.y > PH - 1) { touches = true; break; }
    }
    if (touches) continue;
    for (let i = 0; i < loop.length; i++) {
      loop[i].x = (loop[i].x - padW) / S;
      loop[i].y = (loop[i].y - padW) / S;
    }
    out.push(rdpClosed(loop, eps));
  }
  return out;
}

function largestLoop(loops) {
  let best = null, bestA = -1;
  for (const l of loops) {
    const a = Math.abs(loopArea(l));
    if (a > bestA) { bestA = a; best = l; }
  }
  return best;
}

export function buildLayerVector({ data, lab, L, W, H, fg, la, opts = {} }) {
  const {
    K = 64,
    mergeDE = 5,
    minArea = 40,
    minCel = 20,
    simplifyEps = 2.0,
    underlayEps = 1.5,
    underlayMinArea = 12,
    inkDarkL = 0.20,
    inkDarkC = 0.08,
    lightInkL = 0.80,
    lightInkC = 0.07,
    dilateR = 1
  } = opts;
  const celEps = FC.useSubpixel ? FC.celEps : simplifyEps;
  const underEps = FC.useSubpixel ? FC.underlayEps : underlayEps;
  const t0 = performance.now();
  const N = W * H;
  const raw = la.rawMask || new Uint8Array(N);

  // --- 1) классификация lineart и барьер
  let objPx = 0, objL = 0;
  let rawCnt = 0, rawLs = 0, rawR = 0, rawG = 0, rawB = 0;
  for (let i = 0; i < N; i++) {
    if (!fg[i]) continue;
    objPx++; objL += L[i];
    if (raw[i]) {
      rawCnt++; rawLs += L[i];
      const o = i * 4; rawR += data[o]; rawG += data[o + 1]; rawB += data[o + 2];
    }
  }
  const objMeanL = objPx ? objL / objPx : 0;
  const rawMeanL = rawCnt ? rawLs / rawCnt : 0;
  const lightInk = rawCnt > 50 && rawMeanL > objMeanL + 0.10;

  const ink = new Uint8Array(N);
  let inkR = 0, inkG = 0, inkB = 0, inkCnt = 0;
  for (let i = 0; i < N; i++) {
    if (!fg[i]) continue;
    const p = i * 3;
    const C = Math.hypot(lab[p + 1], lab[p + 2]);
    let isInk = raw[i] ? 1 : 0;
    if (lightInk) {
      if (L[i] > lightInkL && C < lightInkC) isInk = 1;
    } else {
      if (L[i] < inkDarkL && C < inkDarkC) isInk = 1;
    }
    if (!isInk) continue;
    ink[i] = 1;
    if (raw[i]) {
      const o = i * 4;
      inkR += data[o]; inkG += data[o + 1]; inkB += data[o + 2]; inkCnt++;
    }
  }
  let lineRgb;
  if (inkCnt > 0) lineRgb = [Math.round(inkR / inkCnt), Math.round(inkG / inkCnt), Math.round(inkB / inkCnt)];
  else if (rawCnt > 0) lineRgb = [Math.round(rawR / rawCnt), Math.round(rawG / rawCnt), Math.round(rawB / rawCnt)];
  else lineRgb = lightInk ? [245, 245, 245] : [0, 0, 0];

  const barrier = dilateR > 0 ? binaryDilate(ink, W, H, dilateR) : ink;
  for (let i = 0; i < N; i++) if (!fg[i]) barrier[i] = 0;

  // --- 2) cel-компоненты (fg без барьера)
  const celComp = new Int32Array(N).fill(-1);
  const stack = new Int32Array(N);
  const celAreas = [];
  let nCel = 0;
  for (let s = 0; s < N; s++) {
    if (!fg[s] || barrier[s] || celComp[s] !== -1) continue;
    let sp = 0; stack[sp++] = s; celComp[s] = nCel;
    let a = 0;
    while (sp > 0) {
      const i = stack[--sp]; a++;
      const x = i % W;
      if (x > 0 && fg[i - 1] && !barrier[i - 1] && celComp[i - 1] === -1) { celComp[i - 1] = nCel; stack[sp++] = i - 1; }
      if (x < W - 1 && fg[i + 1] && !barrier[i + 1] && celComp[i + 1] === -1) { celComp[i + 1] = nCel; stack[sp++] = i + 1; }
      if (i >= W && fg[i - W] && !barrier[i - W] && celComp[i - W] === -1) { celComp[i - W] = nCel; stack[sp++] = i - W; }
      if (i < N - W && fg[i + W] && !barrier[i + W] && celComp[i + W] === -1) { celComp[i + W] = nCel; stack[sp++] = i + W; }
    }
    celAreas.push(a); nCel++;
  }
  const celMask = new Uint8Array(N);
  let celsUsed = 0, celPx = 0;
  for (let i = 0; i < N; i++) {
    const c = celComp[i];
    if (c >= 0 && celAreas[c] >= minCel) celMask[i] = 1;
  }
  for (let c = 0; c < nCel; c++) if (celAreas[c] >= minCel) { celsUsed++; celPx += celAreas[c]; }

  // --- 3) квантование внутри селеев
  const reg = buildRegions({
    data, lab, W, H, mask: celMask,
    opts: { method: 'ring', kAuto: false, K: Math.max(2, K), epochs: 20, target: 1.6, minAreaPct: 0.0005, tol: 0, sim: 0, cleanIters: 1, seed: 1 }
  });
  const R0 = reg.R, comp0 = reg.comp, area0 = reg.area, lm = reg.labMean;
  let layersCount = 0, underPts = 0;

  // --- 4) рёбра RAG (только через не-ink границы)
  const emap = new Map();
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const i = row + x, a = comp0[i];
      if (a < 0) continue;
      if (x + 1 < W) {
        const b = comp0[i + 1];
        if (b >= 0 && b !== a) {
          const k = a < b ? a * R0 + b : b * R0 + a;
          emap.set(k, (emap.get(k) || 0) + 1);
        }
      }
      if (y + 1 < H) {
        const b = comp0[i + W];
        if (b >= 0 && b !== a) {
          const k = a < b ? a * R0 + b : b * R0 + a;
          emap.set(k, (emap.get(k) || 0) + 1);
        }
      }
    }
  }
  const edges = [];
  for (const [k, len] of emap) edges.push({ a: Math.floor(k / R0), b: k % R0, len });

  // --- 5) RAG-слияние по цвету + абсорбция мелочи
  const par = new Int32Array(R0);
  const area = new Int32Array(R0);
  const sL = new Float64Array(R0), sA = new Float64Array(R0), sB = new Float64Array(R0);
  for (let r = 0; r < R0; r++) {
    par[r] = r; area[r] = area0[r];
    sL[r] = lm[r * 3] * area0[r];
    sA[r] = lm[r * 3 + 1] * area0[r];
    sB[r] = lm[r * 3 + 2] * area0[r];
  }
  const find = x => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  const de = (a, b) => {
    const aa = area[a], ab = area[b];
    const dL = sL[a] / aa - sL[b] / ab, dA = sA[a] / aa - sA[b] / ab, dB = sB[a] / aa - sB[b] / ab;
    return Math.sqrt(dL * dL + dA * dA + dB * dB) * 100;
  };
  const unite = (a, b) => {
    a = find(a); b = find(b);
    if (a === b) return a;
    if (area[a] < area[b]) { const t = a; a = b; b = t; }
    par[b] = a;
    area[a] += area[b]; sL[a] += sL[b]; sA[a] += sA[b]; sB[a] += sB[b];
    return a;
  };

  if (R0 > 0) {
    // 5a) слияние соседей с малой разницей цветов
    for (let pass = 0; pass < 12; pass++) {
      const seen = new Set();
      const list = [];
      for (const e of edges) {
        const a = find(e.a), b = find(e.b);
        if (a === b) continue;
        const k = a < b ? a * R0 + b : b * R0 + a;
        if (seen.has(k)) continue;
        seen.add(k);
        list.push({ a, b, d: de(a, b) });
      }
      list.sort((p, q) => p.d - q.d);
      let merged = 0;
      for (const e of list) {
        const a = find(e.a), b = find(e.b);
        if (a !== b && de(a, b) <= mergeDE) { unite(a, b); merged++; }
      }
      if (!merged) break;
    }
    // 5b) абсорбция областей меньше minArea в ближайшего соседа
    for (let pass = 0; pass < 12; pass++) {
      const seen = new Set();
      const best = new Map();
      const consider = (r, o) => {
        const d = de(r, o);
        const cur = best.get(r);
        if (!cur || d < cur.d || (d === cur.d && area[o] > area[cur.o])) best.set(r, { o, d });
      };
      for (const e of edges) {
        const a = find(e.a), b = find(e.b);
        if (a === b) continue;
        const k = a < b ? a * R0 + b : b * R0 + a;
        if (seen.has(k)) continue;
        seen.add(k);
        if (area[a] < minArea) consider(a, b);
        if (area[b] < minArea) consider(b, a);
      }
      const tinies = [];
      for (let r = 0; r < R0; r++) if (find(r) === r && area[r] < minArea) tinies.push(r);
      tinies.sort((x, y) => area[x] - area[y]);
      let absorbed = 0;
      for (const r of tinies) {
        if (find(r) !== r || area[r] >= minArea) continue;
        const b = best.get(r);
        if (!b) continue;
        const o = find(b.o);
        if (o === find(r)) continue;
        unite(r, o); absorbed++;
      }
      if (!absorbed) break;
    }
  }

  // --- 6) финальные слои: bbox, средний цвет, контуры, путь
  const rootAt = new Int32Array(N).fill(-1);
  for (let i = 0; i < N; i++) { const c = comp0[i]; if (c >= 0) rootAt[i] = find(c); }
  const bbox = new Map();
  for (let i = 0; i < N; i++) {
    const r = rootAt[i];
    if (r < 0) continue;
    let bb = bbox.get(r);
    if (!bb) { bb = [W, H, -1, -1, 0]; bbox.set(r, bb); }
    const x = i % W, y = (i / W) | 0;
    if (x < bb[0]) bb[0] = x; if (y < bb[1]) bb[1] = y;
    if (x > bb[2]) bb[2] = x; if (y > bb[3]) bb[3] = y;
    bb[4]++;
  }
  const layers = [];
  let ptsSum = 0, ptsMax = 0, le8 = 0, le16 = 0;
  for (const [r, bb] of bbox) {
    const a = bb[4];
    if (a < minArea) continue;
    const x0 = Math.max(0, bb[0] - 1), y0 = Math.max(0, bb[1] - 1);
    const x1 = Math.min(W - 1, bb[2] + 1), y1 = Math.min(H - 1, bb[3] + 1);
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const m = new Uint8Array(bw * bh);
    for (let y = y0; y <= y1; y++) {
      const row = y * W;
      for (let x = x0; x <= x1; x++) if (rootAt[row + x] === r) m[(y - y0) * bw + (x - x0)] = 1;
    }
    let loops;
    if (FC.useSubpixel) {
      loops = traceSmoothLoops(m, bw, bh, { eps: celEps, minArea: 4 })
        .map(l => l.map(p => ({ x: p.x + x0, y: p.y + y0 })));
    } else {
      loops = traceLoops(m, bw, bh).map(l => l.map(p => [p[0] + x0, p[1] + y0]));
    }
    if (!loops.length) continue;
    const poly = largestLoop(loops); // крупнейший контур — только для статистики
    const rgb = oklabToRgb(sL[r] / area[r], sA[r] / area[r], sB[r] / area[r]);
    layers.push({
      area: a,
      rgb: [Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2])],
      poly,
      d: loopsToPath(loops) // ВСЕ циклы региона: evenodd закрывает дырки
    });
    const nPts = loops.reduce((s, l) => s + l.length, 0);
    ptsSum += nPts;
    if (poly.length > ptsMax) ptsMax = poly.length;
    if (poly.length <= 8) le8++;
    if (poly.length <= 16) le16++;
  }
  layers.sort((p, q) => q.area - p.area);
  layersCount = layers.length;

  // --- 7) подложка
  let underLoopsArr;
  if (FC.useSubpixel) {
    // морфологическое закрытие: щели в 1 px (штрихи lineart насквозь) затягиваются
    underLoopsArr = traceSmoothLoops(
      morphClose(fg, W, H, 1),
      W, H, { eps: FC.underlayEps, minArea: underlayMinArea }
    );
  } else {
    underLoopsArr = traceLoops(fg, W, H)
      .filter(l => Math.abs(loopArea(l)) >= underlayMinArea)
      .map(l => rdpClosed(l, underEps));
  }
  const underlayD = loopsToPath(underLoopsArr);
  const underLoops = underLoopsArr.length;
  underPts = underLoopsArr.reduce((s, l) => s + l.length, 0);

  const ms = Math.round(performance.now() - t0);
  return {
    W, H,
    lineRgb,
    lightInk,
    underlay: { d: underlayD, loops: underLoops, pts: underPts },
    layers,
    stats: {
      objPx, cels: nCel, celsUsed, celPx, barrierPx: objPx - celPx,
      rawRegions: R0, layers: layersCount,
      ptsSum, ptsAvg: layersCount ? +(ptsSum / layersCount).toFixed(1) : 0, ptsMax, le8, le16,
      underLoops, underPts, ms
    }
  };
}

export function makeLayerSvg(vec, opts = {}) {
  const { background = null } = opts;
  const { W, H, lineRgb, underlay, layers } = vec;
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
  if (background) parts.push(`<rect id="bg" width="${W}" height="${H}" fill="${background}"/>`);
  parts.push(`<g id="layers">`);
  parts.push(`<path id="underlay" d="${underlay.d}" fill="rgb(${lineRgb[0]},${lineRgb[1]},${lineRgb[2]})" fill-rule="evenodd"/>`);
  parts.push(`<g id="fills">`);
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i];
    parts.push(`<path id="layer-${i}" d="${l.d}" fill="rgb(${l.rgb[0]},${l.rgb[1]},${l.rgb[2]})" fill-rule="evenodd"/>`);
  }
  parts.push(`</g>`);
  parts.push(`</g>`);
  parts.push(`</svg>`);
  return parts.join('\n');
}
