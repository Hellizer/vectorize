// src/layers.js
// Слойная векторизация (paint-order): подложка цвета lineart + цветовые слои поверх.
// Каждая область состоит из замкнутых контуров, включая отверстия.
// Ink-барьер исключает линии из цветовых областей,
// поэтому подложка просвечивает в виде контура/линий. Порядок: большие слои ниже.
//
// Апскейл маски → поле расстояний → marching squares → кривые Безье.

import { buildRegions } from './regions.js';
import { oklabToRgb } from './color.js';
import { rdpClosed, traceMaskLoops, traceSmoothLoops } from './trace.js';
import { binaryDilate, loopArea, isNeedle, morphClose } from './cleanup.js';
import { FC, getVS } from './config.js';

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
  for (let i = 0; i <= 24; i++) {
    const c = _cubic(p0, p1, p2, p3, i / 24);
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
function _smoothRunClosed(pts, w) {
  const n = pts.length;
  if (n < 5 || w < 1) return pts;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    let sx = 0, sy = 0;
    for (let j = -w; j <= w; j++) {
      const k = ((i + j) % n + n) % n;
      sx += pts[k].x; sy += pts[k].y;
    }
    out[i] = { x: sx / (2 * w + 1), y: sy / (2 * w + 1) };
  }
  return out;
}

// фитинг открытого прогона: emits ['L', p] или ['C', p1, p2, p3]
// оценка ошибки — по сглаженной копии, сплит и выдача — по исходной
function fitRun(pts, out) {
  const n = pts.length;
  if (n < 2) return;
  if (n === 2) { out.push(['L', pts[1]]); return; }

  const scale = getVS();
  const sp = _smoothRun(pts, Math.max(1, Math.round(FC.smoothSigma * 0.8 * scale)));
  const p0 = sp[0], p3 = sp[n - 1];

  let arc = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = sp[i];
    if (i > 0) arc += Math.hypot(p.x - sp[i - 1].x, p.y - sp[i - 1].y);
    if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
  }

  // 1) прямая
  let cMax = 0, cIdx = 1;
  for (let i = 1; i < n - 1; i++) {
    const e = _chordDist(sp[i], p0, p3);
    if (e > cMax) { cMax = e; cIdx = i; }
  }
  if (cMax <= FC.lineEps) { out.push(['L', p3]); return; }

  // 2) кубик: ручки от длины ДУГИ (не хорды — иначе на полукольцах ручки схлопываются)
  const armT = Math.max(2, Math.round(FC.smoothSigma * 1.5 * scale));
  const i1 = Math.min(armT, n - 2), i2 = Math.max(n - 1 - armT, 1);
  const tl = _norm(_sub(sp[i1], sp[0]));
  const tr = _norm(_sub(sp[i2], sp[n - 1]));
  const chord = Math.hypot(p3.x - p0.x, p3.y - p0.y);
  const h = Math.max(1e-3, Math.min(arc / 3, Math.max(chord, FC.curveEps * 3) / 3));

  // контрольные точки не должны выходить за габариты прогона (+ запас) —
  // защита от «лучей», если угол где-то не пойман
  const pad = Math.max(4, FC.curveEps * 4);
  const bL = minX - pad, bR = maxX + pad, bT = minY - pad, bB = maxY + pad;

  let bestE = Infinity, bestP1 = null, bestP2 = null, bestKIdx = cIdx;
  for (let k = 0.3; k <= 1.8 + 1e-9; k += 0.15) {
    const q1 = _add(p0, _mul(tl, h * k));
    const q2 = _add(p3, _mul(tr, h * k));
    if (q1.x < bL || q1.x > bR || q1.y < bT || q1.y > bB) continue;
    if (q2.x < bL || q2.x > bR || q2.y < bT || q2.y > bB) continue;
    let e = 0, ki = cIdx;
    for (let i = 1; i < n - 1; i++) {
      const d = _cubicDist(sp[i], p0, q1, q2, p3);
      if (d > e) { e = d; ki = i; }
    }
    if (e < bestE) { bestE = e; bestP1 = q1; bestP2 = q2; bestKIdx = ki; }
  }
  if (bestP1 && bestE <= FC.curveEps) { out.push(['C', bestP1, bestP2, p3]); return; }

  // 3) сплит в худшей точке
  const splitI = Math.max(1, Math.min(n - 2, bestP1 ? bestKIdx : cIdx));
  fitRun(pts.slice(0, splitI + 1), out);
  fitRun(pts.slice(splitI), out);
}

function polyToCurve(loop) {
  const n = loop.length - 1;
  if (n < 3) return '';
  const pts = loop.slice(0, n);

  const wrap = (j) => ((j % n) + n) % n;
  const arm = Math.min(Math.floor(n / 3), Math.max(3, Math.round(FC.smoothSigma * 2.5 * getVS())));
  const spts = _smoothRunClosed(pts, arm - 1);

  // поворот контура: 0 — прямая, 90 — прямой угол, 180 — шпилька
  const angs = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v1 = _sub(spts[i], spts[wrap(i - arm)]);
    const v2 = _sub(spts[wrap(i + arm)], spts[i]);
    const l1 = _len(v1), l2 = _len(v2);
    if (l1 < 1e-6 || l2 < 1e-6) { angs[i] = 0; continue; }
    const cos = (v1.x * v2.x + v1.y * v2.y) / (l1 * l2);
    angs[i] = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
  }
  // угол — локальный МАКСИМУМ поворота, и не меньше порога
  const isCorner = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    if (angs[i] < FC.cornerAngle) continue;
    let isMax = true;
    for (let d = -arm; d <= arm; d++) {
      if (d === 0) continue;
      if (angs[wrap(i + d)] > angs[i]) { isMax = false; break; }
    }
    isCorner[i] = isMax;
  }
  let corners = [];
  for (let i = 0; i < n; i++) if (isCorner[i]) corners.push(i);
  if (corners.length === 1) {
    // одного угла мало: ставим второй «искусственный» на противоположной стороне
    corners.push((corners[0] + (n >> 1)) % n);
    corners.sort((a, b) => a - b);
  }

  const fx = p => p.x.toFixed(2), fy = p => p.y.toFixed(2);
  let d = '';
  const emit = (arr) => {
    const segs = [];
    fitRun(arr, segs);
    for (const s of segs) {
      if (s[0] === 'L') d += 'L' + fx(s[1]) + ' ' + fy(s[1]);
      else d += 'C' + fx(s[1]) + ' ' + fy(s[1]) + ' ' + fx(s[2]) + ' ' + fy(s[2]) + ' ' + fx(s[3]) + ' ' + fy(s[3]);
    }
  };

  if (corners.length < 2) {
    const arr = pts.concat([pts[0]]);
    d = 'M' + fx(arr[0]) + ' ' + fy(arr[0]);
    emit(arr);
  } else {
    const s0 = corners[0];
    d = 'M' + fx(pts[s0]) + ' ' + fy(pts[s0]);
    for (let k = 0; k < corners.length; k++) {
      const s = corners[k], e = corners[(k + 1) % corners.length];
      let len = e - s; if (len <= 0) len += n;
      if (len < 1) continue;
      const arr = [];
      for (let i = 0; i <= len; i++) arr.push(pts[wrap(s + i)]);
      emit(arr);
    }
  }
  return d + 'Z';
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
        .filter(l => !isNeedle(l));
    } else {
      loops = traceMaskLoops(m, bw, bh).map(l => rdpClosed(l, celEps));
    }
    if (!loops.length) continue;
    loops = loops.map(loop => loop.map(p => ({ x: p.x + x0, y: p.y + y0 })));
    const d = loops.map(polyToCurve).join('');
    if (!d) continue;
    const poly = largestLoop(loops); // крупнейший контур — только для статистики
    const rgb = oklabToRgb(sL[r] / area[r], sA[r] / area[r], sB[r] / area[r]);
    layers.push({
      area: a,
      rgb: [Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2])],
      poly,
      d
    });
    const nPts = loops.reduce((s, l) => s + l.length, 0);
    ptsSum += nPts;
    if (poly.length > ptsMax) ptsMax = poly.length;
    if (poly.length <= 8) le8++;
    if (poly.length <= 16) le16++;
  }
  layers.sort((p, q) => q.area - p.area);
  const layersCount = layers.length;

  // --- 7) подложка
  let underLoopsArr;
  if (FC.useSubpixel) {
    // морфологическое закрытие: щели в 1 px (штрихи lineart насквозь) затягиваются
    underLoopsArr = traceSmoothLoops(
      morphClose(fg, W, H, 1),
      W, H, { eps: underEps, minArea: underlayMinArea }
    ).filter(l => !isNeedle(l));
  } else {
    underLoopsArr = traceMaskLoops(fg, W, H)
      .filter(l => Math.abs(loopArea(l)) >= underlayMinArea)
      .map(l => rdpClosed(l, underEps));
  }
  const underlayD = underLoopsArr.map(polyToCurve).join('');
  const underLoops = underLoopsArr.length;
  const underPts = underLoopsArr.reduce((s, l) => s + l.length, 0);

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
