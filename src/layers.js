// src/layers.js
// Слойная векторизация (paint-order): подложка цвета lineart + цветовые слои поверх.
// Каждая область состоит из замкнутых контуров, включая отверстия.
// Ink-барьер исключает линии из цветовых областей,
// поэтому подложка просвечивает в виде контура/линий. Порядок: большие слои ниже.
//
// Апскейл маски → поле расстояний → marching squares → кривые Безье.

import { buildRegions } from './regions.js?v=2';
import { ellipsePath } from './ellipse.js';
import { alignEdges, darkEdges } from './parallel.js';
import { oklabToRgb } from './color.js';
import { rdpClosed, traceMaskLoops, traceSmoothLoops } from './trace.js';
import { binaryDilate, loopArea, isNeedle, morphClose } from './cleanup.js';
import { FC, getVS } from './config.js';
import { maxFilter1D, minFilter1D } from './filters.js';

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

function distanceToSamples(p, samples) {
  let best = Infinity;
  for (const sample of samples) {
    best = Math.min(best, Math.hypot(p.x - sample.x, p.y - sample.y));
  }
  return best;
}

function distanceToCurveSegments(p, samples) {
  let best = Infinity;
  for (let i = 1; i < samples.length; i++) {
    best = Math.min(best, _chordDist(p, samples[i - 1], samples[i]));
  }
  return best;
}

const sampleFit = { distance: distanceToSamples };
const contourFit = {
  distance: distanceToCurveSegments,
  cornerArm: 3,
  lineContourEps: 0.8,
  curveContourEps: 2.5
};
const smallFillFit = {
  distance: distanceToCurveSegments,
  lineContourEps: 0.35,
  curveContourEps: 0.6
};
const fineDetailFit = { ...smallFillFit, cornerArm: 3 };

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
// Для подложки дополнительно ограничиваем ошибку на исходных точках,
// чтобы сглаживание не скрывало узкие выемки.
function fitRun(pts, out, fit) {
  const n = pts.length;
  if (n < 2) return;
  if (n === 2) { out.push(['L', pts[1]]); return; }

  const scale = getVS();
  const sp = _smoothRun(pts, Math.max(1, Math.round(FC.smoothSigma * 0.8 * scale)));
  const p0 = sp[0], p3 = sp[n - 1];
  const lineContourWeight = FC.lineEps / (fit.lineContourEps ?? Infinity);
  const curveContourWeight = FC.curveEps / (fit.curveContourEps ?? Infinity);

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
    let e = _chordDist(sp[i], p0, p3);
    if (fit.lineContourEps) e = Math.max(e, _chordDist(pts[i], p0, p3) * lineContourWeight);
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
    const samples = [];
    for (let i = 0; i <= 24; i++) samples.push(_cubic(p0, q1, q2, p3, i / 24));
    let e = 0, ki = cIdx;
    for (let i = 1; i < n - 1; i++) {
      let d = fit.distance(sp[i], samples);
      if (fit.curveContourEps) {
        const originalDistance = sp[i] === pts[i] ? d : fit.distance(pts[i], samples);
        d = Math.max(d, originalDistance * curveContourWeight);
      }
      if (d > e) { e = d; ki = i; }
      // Ошибка может только расти. При равенстве остаётся предыдущий кубик.
      if (e >= bestE) break;
    }
    if (e < bestE) { bestE = e; bestP1 = q1; bestP2 = q2; bestKIdx = ki; }
  }
  if (bestP1 && bestE <= FC.curveEps) {
    // У разреженного контура между соседними точками может поместиться
    // целая петля Безье. Проверяем расстояние и в обратную сторону.
    let valid = true;
    if (fit.checkSpan && n <= 16) {
      for (let j = 1; j < 16; j++) {
        const q = _cubic(p0, bestP1, bestP2, p3, j/16);
        if (distanceToCurveSegments(q, pts) > fit.checkSpan) { valid = false; break; }
      }
    }
    if (valid) { out.push(['C', bestP1, bestP2, p3]); return; }
  }

  // 3) сплит в худшей точке
  const splitI = Math.max(1, Math.min(n - 2, bestP1 ? bestKIdx : cIdx));
  fitRun(pts.slice(0, splitI + 1), out, fit);
  fitRun(pts.slice(splitI), out, fit);
}

function openCurve(pts, fit) {
  const segs = [];
  fitRun(pts, segs, fit);
  let d = '';
  for (const [type, ...points] of segs) {
    d += type + points.map(p => p.x.toFixed(2) + ' ' + p.y.toFixed(2)).join(' ');
  }
  return d;
}

function polyToCurve(loop, fit) {
  const n = loop.length - 1;
  if (n < 3) return '';
  const pts = loop.slice(0, n);

  const wrap = (j) => ((j % n) + n) % n;
  const arm = Math.min(Math.floor(n / 3), fit.cornerArm ?? Math.max(3, Math.round(FC.smoothSigma * 2.5 * getVS())));
  const spts = fit.cornerArm ? pts : _smoothRunClosed(pts, arm - 1);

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
  // Оба конца прямого ребра обязательны. fitRun выдаёт L для пары точек.
  for (let i = 0; i < n; i++) {
    if (pts[i].straight) isCorner[i] = isCorner[wrap(i + 1)] = true;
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
  const emit = arr => { d += openCurve(arr, fit); };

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

// Ортогональная регрессия по ломаной. Интегрируем вдоль отрезков,
// чтобы густые группы вершин после RDP не перетягивали прямую на себя.
function fitStraight(p, a, b) {
  let w = 0, x = 0, y = 0, xx = 0, yy = 0, xy = 0;
  for (let i = a; i < b; i++) {
    const u = p[i], v = p[i + 1];
    const dx = v.x - u.x, dy = v.y - u.y, len = Math.hypot(dx, dy);
    const mx = u.x + dx / 2, my = u.y + dy / 2;
    w += len; x += len * mx; y += len * my;
    xx += len * (mx * mx + dx * dx / 12);
    yy += len * (my * my + dy * dy / 12);
    xy += len * (mx * my + dx * dy / 12);
  }
  x /= w; y /= w;
  const angle = Math.atan2(2 * (xy - w * x * y), xx - yy - w * (x * x - y * y)) / 2;
  const nx = -Math.sin(angle), ny = Math.cos(angle);
  return { nx, ny, c: nx * x + ny * y, end: b };
}

const lineOffset = (l, p) => l.nx * p.x + l.ny * p.y - l.c;

function joinStraight(p, left, right, tol) {
  if (!left && !right) return p;
  const l = left || right, d = lineOffset(l, p);
  if (!left || !right) return { x: p.x - d * l.nx, y: p.y - d * l.ny };
  const det = left.nx * right.ny - left.ny * right.nx;
  if (Math.abs(det) < 0.3) return p;
  const q = { x: (left.c * right.ny - left.ny * right.c) / det,
              y: (right.c * left.nx - right.nx * left.c) / det };
  return _len(_sub(p, q)) <= tol ? q : p;
}

// Разрезаем кольцо по двум удалённым опорам. Так шов кольца может
// оказаться внутри прямой. Неподходящие участки делим по худшей точке.
function snapStraightLoop(loop, tol, minLen) {
  const n = loop.length - 1;
  if (n < 3 || tol <= 0) return loop;
  function farthest(a) {
    let best = 0, max = 0;
    for (let i = 0; i < n; i++) {
      const d = _len(_sub(loop[a], loop[i]));
      if (d > max) { best = i; max = d; }
    }
    return best;
  }
  const start = farthest(0), mid = (farthest(start) - start + n) % n;
  if (!mid) return loop;
  const p = loop.slice(start, n).concat(loop.slice(0, start + 1));
  if (_len(_sub(p[0], p[mid])) < minLen) return loop;
  // На дуге короткие хорды тоже укладываются в допуск. Смотрим на
  // продолжение с обеих сторон в пикселях, независимо от плотности RDP.
  function endTurn(i, step, other) {
    const origin = p[i], axis = _norm(_sub(p[other], origin));
    for (let k = 1; k < n; k++) {
      const v = _sub(p[(i + step * k + n) % n], origin);
      const len = _len(v);
      if (len >= 16) return Math.atan2(step * (axis.x * v.y - axis.y * v.x),
                                       -(axis.x * v.x + axis.y * v.y));
    }
    return 0;
  }
  const stack = [[mid, n], [0, mid]], lines = new Map();
  while (stack.length) {
    const [a, b] = stack.pop(), u = p[a], v = p[b];
    const len = _len(_sub(v, u));
    let split = a, max = 0;
    for (let i = a + 1; i < b; i++) {
      const e = _chordDist(p[i], u, v);
      if (e > max) { max = e; split = i; }
    }
    if (len >= minLen && max <= 2 * tol) {
      const line = fitStraight(p, a, b);
      let error = 0, signedArea = 0, prev = 0;
      for (let i = a; i <= b; i++) {
        const x = p[i].x - u.x, y = p[i].y - u.y;
        const t = (x * (v.x - u.x) + y * (v.y - u.y)) / len;
        error = Math.max(error, prev - t, Math.abs(lineOffset(line, p[i])));
        prev = Math.max(prev, t);
        if (i < b) signedArea += x * (p[i + 1].y - u.y) - y * (p[i + 1].x - u.x);
      }
      // У пологой дуги отклонения от хорды накапливаются с одним знаком.
      const before = endTurn(a, -1, b), after = endTurn(b, 1, a);
      const sharp = Number(Math.abs(before) > 0.72) + Number(Math.abs(after) > 0.72);
      // Два плавных поворота в одну сторону характерны для эллипса.
      const arc = !sharp && before * after > 0 && Math.min(Math.abs(before), Math.abs(after)) > 0.075;
      const required = sharp === 2 ? minLen : sharp === 1 ? 2 * minLen : 4 * minLen;
      if (!arc && len >= required && error <= tol && Math.abs(signedArea) / (2 * len) <= Math.min(0.65, tol)) {
        lines.set(a, line);
        continue;
      }
    }
    if (split > a && (len >= minLen || max > minLen / 3)) stack.push([split, b], [a, split]);
  }
  if (!lines.size) return loop;
  const indices = [];
  for (let i = 0; i < n; i = lines.get(i)?.end ?? i + 1) indices.push(i);
  if (indices.length < 3) return loop;
  const out = indices.map((i, k) => {
    const left = lines.get(indices[(k + indices.length - 1) % indices.length]);
    const right = lines.get(i);
    const q = joinStraight(p[i], left, right, tol);
    return right ? { ...q, straight: true } : q;
  });
  out.push(out[0]);
  // Пересечение или отказ от него могут сдвинуть концы относительно TLS.
  // Проверяем фактический отрезок перед удалением промежуточных вершин.
  const result = [];
  for (let k = 0; k < indices.length; k++) {
    const a = indices[k], line = lines.get(a);
    if (line) {
      for (let j = a + 1; j < line.end; j++) {
        if (_chordDist(p[j], out[k], out[k + 1]) <= tol) continue;
        out[k].straight = false;
        break;
      }
    }
    if (line && !out[k].straight) {
      // Даже при откате сохраняем уже прямые длинные рёбра исходной ломаной.
      for (let j = a; j < line.end; j++) {
        const q = j === a ? out[k] : p[j];
        const long = _len(_sub(p[j + 1], p[j])) >= 2 * minLen;
        const corner = long && (Math.abs(endTurn(j, -1, j + 1)) > 0.72 || Math.abs(endTurn(j + 1, 1, j)) > 0.72);
        result.push(corner ? { ...q, straight: true } : q);
      }
    } else result.push(out[k]);
  }
  result.push(result[0]);
  return result;
}

function largestLoop(loops) {
  let best = null, bestA = -1;
  for (const l of loops) {
    const a = Math.abs(loopArea(l));
    if (a > bestA) { bestA = a; best = l; }
  }
  return best;
}

// Усредняем только близкие цвета в пределах одного селея. Контрастные края
// сохраняются, а мелкие вариации однотонной заливки не расходуют палитру.
function smoothFillColors(data, lab, W, H, celMask, celComp) {
  const smoothData = new Uint8ClampedArray(data);
  const smoothLab = new Float32Array(lab);
  const radius = 2;
  const maxDE2 = 0.04 ** 2;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!celMask[i]) continue;
      const p = i * 3;
      let n = 0, red = 0, green = 0, blue = 0, lightness = 0, a = 0, b = 0;
      for (let yy = Math.max(0, y - radius); yy <= Math.min(H - 1, y + radius); yy++) {
        for (let xx = Math.max(0, x - radius); xx <= Math.min(W - 1, x + radius); xx++) {
          const j = yy * W + xx;
          if (celComp[j] !== celComp[i]) continue;
          const q = j * 3;
          const dL = lab[q] - lab[p], dA = lab[q + 1] - lab[p + 1], dB = lab[q + 2] - lab[p + 2];
          if (dL * dL + dA * dA + dB * dB > maxDE2) continue;
          const o = j * 4;
          n++;
          red += data[o]; green += data[o + 1]; blue += data[o + 2];
          lightness += lab[q]; a += lab[q + 1]; b += lab[q + 2];
        }
      }
      const o = i * 4;
      smoothData[o] = red / n; smoothData[o + 1] = green / n; smoothData[o + 2] = blue / n;
      smoothLab[p] = lightness / n; smoothLab[p + 1] = a / n; smoothLab[p + 2] = b / n;
    }
  }
  return { data: smoothData, lab: smoothLab };
}

// На исходной яркости тонкие линии заметны даже там, где заливка их поглотила.
function traceFineDetails({ data, L, W, H, fg, outerBand, lightInk, rootAt, sL, area }, addLayer) {
  const N = W * H;
  const extrema = new Float32Array(N), envelope = new Float32Array(N);
  const grow = lightInk ? minFilter1D : maxFilter1D;
  const shrink = lightInk ? maxFilter1D : minFilter1D;
  grow(L, extrema, W, H, 2);
  shrink(extrema, envelope, W, H, 2);

  const candidates = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (!fg[i] || outerBand?.[i]) continue;
    const lineL = lightInk ? 1 - L[i] : L[i];
    const contrast = lightInk ? L[i] - envelope[i] : envelope[i] - L[i];
    if (lineL < 0.65 && contrast >= 0.10) candidates[i] = 1;
  }

  for (let start = 0; start < N; start++) {
    if (!candidates[start]) continue;
    const pixels = [start];
    candidates[start] = 0;
    let minX = W, minY = H, maxX = 0, maxY = 0, missing = 0;
    for (let k = 0; k < pixels.length; k++) {
      const i = pixels[k], x = i % W, y = Math.floor(i / W);
      const r = rootAt[i];
      if (r >= 0) {
        const difference = sL[r] / area[r] - L[i];
        if ((lightInk ? -difference : difference) >= 0.08) missing++;
      }
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
      for (let yy = Math.max(0, y - 1); yy <= Math.min(H - 1, y + 1); yy++) {
        for (let xx = Math.max(0, x - 1); xx <= Math.min(W - 1, x + 1); xx++) {
          const j = yy * W + xx;
          if (!candidates[j]) continue;
          candidates[j] = 0;
          pixels.push(j);
        }
      }
    }

    const count = pixels.length;
    const span = Math.hypot(maxX - minX, maxY - minY);
    // Убираем крап, широкие пятна и линии, уже переданные базовыми заливками.
    if (count < 6 || count > 300 || span < 7 || count > 3.5 * span || missing < 0.3 * count) continue;
    const x0 = Math.max(0, minX - 1), y0 = Math.max(0, minY - 1);
    const bw = Math.min(W - 1, maxX + 1) - x0 + 1;
    const bh = Math.min(H - 1, maxY + 1) - y0 + 1;
    const mask = new Uint8Array(bw * bh), rgb = [0, 0, 0];
    for (const i of pixels) {
      mask[(Math.floor(i / W) - y0) * bw + i % W - x0] = 1;
      for (let c = 0; c < 3; c++) rgb[c] += data[i * 4 + c];
    }
    const loops = FC.useSubpixel
      ? traceSmoothLoops(mask, bw, bh, { minArea: 0.6, eps: 0.22, scale: Math.max(3, getVS()) })
      : traceMaskLoops(mask, bw, bh).map(loop => rdpClosed(loop, 0.22));
    addLayer(loops, x0, y0, count, rgb.map(v => Math.round(v / count)), fineDetailFit, false);
  }
}

export function buildLayerVector({ data, lab, L, W, H, fg, la, opts = {} }) {
  const {
    K = 64,
    mergeDE = 4.5,
    minArea = 18,
    minCel = 7,
    simplifyEps = 2.0,
    underlayEps = 1.5,
    underlayMinArea = 12,
    inkDarkL = 0.20,
    inkDarkC = 0.08,
    lightInkL = 0.80,
    lightInkC = 0.07,
    dilateR = 0,
    trainHalo = 0,
    method = 'ring',
    blendMaxArea = 0,
    blendTol = 18,
    blendPasses = 4,
    snapTol = 0,
    snapMinLen = 18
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
  const lineRgb = rawCnt
    ? [Math.round(rawR / rawCnt), Math.round(rawG / rawCnt), Math.round(rawB / rawCnt)]
    : [0, 0, 0];

  const ink = new Uint8Array(N);
  // Однотонная тёмная панель возле порога может распасться на россыпь
  // ложных штрихов. Оставляем локальные минимумы и тёмные линии на светлом.
  const darkPanel = (i, stride) => {
    for (const step of [stride, -stride]) {
      let k = 1;
      for (; k <= 5; k++) {
        const l = L[i+k*step];
        if (l < inkDarkL-0.03 || l > inkDarkL+0.03) break;
      }
      if (k > 5) return true;
    }
    return false;
  };
  for (let i = 0; i < N; i++) {
    if (!fg[i]) continue;
    const p = i * 3;
    const C = Math.hypot(lab[p + 1], lab[p + 2]);
    // Valley реагирует и на края полутонов. Маску линий ограничиваем по яркости.
    let isInk = raw[i] && (lightInk ? L[i] >= 0.70 : L[i] <= 0.42);
    if (lightInk) {
      if (L[i] > lightInkL && C < lightInkC) isInk = 1;
    } else {
      if (L[i] < inkDarkL && C < inkDarkC) {
        const panel = snapTol > 0 && !raw[i] && L[i] >= inkDarkL-0.03 &&
          i%W >= 5 && i%W < W-5 && i >= 5*W && i < N-5*W &&
          darkPanel(i, 1) && darkPanel(i, W);
        if (!panel) isInk = 1;
      }
    }
    if (isInk) ink[i] = 1;
  }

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
  // trainHalo > 0: палитра обучается без каймы у ink-барьера (AA/полутон перехода),
  // чтобы узлы SOM не тратились на промежуточные цвета; сама кайма получает
  // ближайший цвет из внутренней палитры и сливается с соседями в RAG.
  let trainMask = null;
  if (trainHalo > 0) {
    trainMask = new Uint8Array(N);
    const nearInk = new Uint8Array(N);
    for (let i = 0; i < N; i++) if (barrier[i]) nearInk[i] = 1;
    for (let step = 0; step < trainHalo; step++) {
      const add = [];
      for (let y = 0; y < H; y++) {
        const row = y * W;
        for (let x = 0; x < W; x++) {
          const i = row + x;
          if (!celMask[i] || nearInk[i]) continue;
          if ((x > 0 && nearInk[i - 1]) || (x + 1 < W && nearInk[i + 1]) ||
              (y > 0 && nearInk[i - W]) || (y + 1 < H && nearInk[i + W])) add.push(i);
        }
      }
      for (const i of add) nearInk[i] = 1;
    }
    const interior = new Int32Array(nCel);
    for (let i = 0; i < N; i++) if (celMask[i] && !nearInk[i]) interior[celComp[i]]++;
    for (let i = 0; i < N; i++) {
      const c = celComp[i];
      if (c < 0 || celAreas[c] < minCel) continue;
      const a = celAreas[c], keep = a < 64 || interior[c] < Math.max(4, a * 0.25);
      if (keep || !nearInk[i]) trainMask[i] = 1;
    }
  }
  const smooth = smoothFillColors(data, lab, W, H, celMask, celComp);
  const reg = buildRegions({
    ...smooth, W, H, mask: celMask, trainMask: trainMask || undefined,
    opts: { method, kAuto: false, K: Math.max(2, K), epochs: 20, target: 1.6, minAreaPct: 0.0005, tol: 0, sim: 0, cleanIters: 1, seed: 1 }
  });
  const R0 = reg.R, comp0 = reg.comp, area0 = reg.area;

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
  }
  for (let i = 0; i < N; i++) {
    const r = comp0[i];
    if (r < 0) continue;
    const p = i * 3;
    sL[r] += lab[p]; sA[r] += lab[p + 1]; sB[r] += lab[p + 2];
  }
  const find = x => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  const de = (a, b) => {
    const aa = area[a], ab = area[b];
    const dL = sL[a] / aa - sL[b] / ab, dA = sA[a] / aa - sA[b] / ab, dB = sB[a] / aa - sB[b] / ab;
    return Math.sqrt(dL * dL + dA * dA + dB * dB) * 100;
  };
  // регионы, касающиеся барьера (ink/мелкие селеи): для них возможна абсорбция AA-каймы
  const touchInk = new Uint8Array(R0);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const i = row + x;
      const r = comp0[i];
      if (r < 0 || touchInk[r]) continue;
      for (let yy = Math.max(0, y - 1); yy <= Math.min(H - 1, y + 1); yy++) {
        const r2 = yy * W;
        for (let xx = Math.max(0, x - 1); xx <= Math.min(W - 1, x + 1); xx++) {
          const j = r2 + xx;
          if (fg[j] && !celMask[j]) { touchInk[r] = 1; yy = H; break; }
        }
      }
    }
  }
  const unite = (a, b) => {
    a = find(a); b = find(b);
    if (a === b) return a;
    if (area[a] < area[b]) { const t = a; a = b; b = t; }
    par[b] = a;
    area[a] += area[b]; sL[a] += sL[b]; sA[a] += sA[b]; sB[a] += sB[b];
    touchInk[a] |= touchInk[b];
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
    // 5c) абсорбция AA-каймы/переходных полос (blendMaxArea > 0):
    // небольшой регион, цвет которого лежит на отрезке [ink, сосед] или [сосед A, сосед B],
    // сливается с ближайшим «полюсом»-заливкой. Убирает серые ореолы у контуров и
    // переходные ступени на стыках заливок, не трогая самостоятельные детали.
    if (blendMaxArea > 0) {
      // Протяжённая заливка между двумя линиями может быть планкой или
      // рамой. Проверяем, сколько поперечных сечений ограничено чернилами.
      const protectedBand = new Set();
      if (snapTol > 0) {
        const scan = (width, height, step, stride) => {
          const counts = new Map();
          for (let y = 0; y < height; y++) {
            let start = -1;
            for (let x = 0, i = y * stride; x < width; x++, i += step) {
              if (!ink[i]) continue;
              const span = x - start - 1;
              if (start >= 0 && span >= 4 && span <= 16) {
                const c = comp0[i - Math.ceil(span/2)*step];
                if (c >= 0) {
                  const r = find(c);
                  if (area[r] <= blendMaxArea && area[r] >= 128) {
                    const count = (counts.get(r) || 0) + 1;
                    counts.set(r, count);
                    if (count >= 36 && count * span >= 0.6 * area[r]) protectedBand.add(r);
                  }
                }
              }
              start = x;
            }
          }
        };
        scan(W,H,1,W); scan(H,W,W,1);
      }
      const colCache = new Map();
      const colOf = (r) => {
        let c = colCache.get(r);
        if (!c) {
          const a = area[r];
          const rgb = oklabToRgb(sL[r] / a, sA[r] / a, sB[r] / a);
          c = [Math.round(rgb[0]), Math.round(rgb[1]), Math.round(rgb[2])];
          colCache.set(r, c);
        }
        return c;
      };
      const tol2 = blendTol * blendTol;
      const isBlend = (P, A, B) => {
        const dr = A[0] - B[0], dg = A[1] - B[1], db = A[2] - B[2];
        const len2 = dr * dr + dg * dg + db * db;
        if (len2 < 225) return false;
        const t = ((P[0] - B[0]) * dr + (P[1] - B[1]) * dg + (P[2] - B[2]) * db) / len2;
        if (!(t > 0.06 && t < 0.94)) return false;
        const er = P[0] - (B[0] + t * dr), eg = P[1] - (B[1] + t * dg), eb = P[2] - (B[2] + t * db);
        return er * er + eg * eg + eb * eb <= tol2;
      };
      const dist2 = (P, Q) => (P[0] - Q[0]) ** 2 + (P[1] - Q[1]) ** 2 + (P[2] - Q[2]) ** 2;
      const blendLog = Array.isArray(opts._blendLog) ? opts._blendLog : null;
      let blendMerged = 0;
      for (let pass = 0; pass < blendPasses; pass++) {
        const adj = new Array(R0).fill(null);
        for (const e of edges) {
          const a = find(e.a), b = find(e.b);
          if (a === b) continue;
          (adj[a] || (adj[a] = new Set())).add(b);
          (adj[b] || (adj[b] = new Set())).add(a);
        }
        const cand = [];
        for (let r = 0; r < R0; r++) if (find(r) === r && area[r] <= blendMaxArea) cand.push(r);
        cand.sort((p, q) => area[p] - area[q]);
        let merged = 0;
        for (const r0 of cand) {
          const r = find(r0);
          if (r !== r0 || area[r] > blendMaxArea || protectedBand.has(r)) continue;
          const nbs = adj[r];
          if (!nbs || !nbs.size) continue;
          const list = [];
          const seenN = new Set();
          for (const q of nbs) {
            const n = find(q);
            if (n === r || seenN.has(n) || area[n] < area[r]) continue;
            seenN.add(n);
            list.push(n);
          }
          if (!list.length) continue;
          const P = colOf(r);
          let target = -1;
          if (touchInk[r]) {
            for (const n of list) {
              if (isBlend(P, lineRgb, colOf(n))) { target = n; break; }
            }
          }
          if (target < 0) {
            for (let i = 0; i < list.length && target < 0; i++) {
              for (let j = i + 1; j < list.length; j++) {
                const A = list[i], B = list[j];
                const PA = colOf(A), PB = colOf(B);
                if (!isBlend(P, PA, PB)) continue;
                target = dist2(P, PA) <= dist2(P, PB) ? A : B;
                break;
              }
            }
          }
          if (target < 0) continue;
          if (blendLog) blendLog.push({ area: area[r], rgb: colOf(r), ink: !!touchInk[r], targetRgb: colOf(target), targetArea: area[target] });
          const tRoot = unite(r, target);
          for (const q of nbs) {
            const n = find(q);
            if (n === tRoot || n === r) continue;
            (adj[n] || (adj[n] = new Set())).delete(r);
            (adj[n] || (adj[n] = new Set())).add(tRoot);
            (adj[tRoot] || (adj[tRoot] = new Set())).add(n);
          }
          adj[tRoot]?.delete(r);
          adj[r] = null;
          colCache.delete(r); colCache.delete(tRoot);
          merged++; blendMerged++;
        }
        if (!merged) break;
      }
      // blendMerged используется только для отладки
      opts._blendMerged = blendMerged;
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
  const layers = [], pending = [];
  let ptsSum = 0, ptsMax = 0, le8 = 0, le16 = 0;
  const addLayer = (loops, x0, y0, area, rgb, fit, snap = true) => {
    if (!loops.length) return;
    const placed = loops.map(loop => {
      const sh = loop.map(p => ({ x: p.x + x0, y: p.y + y0 }));
      if (!snap || !(snapTol > 0)) return sh;
      const ellipse = ellipsePath(sh, snapTol, rest => openCurve(rest, fit));
      if (ellipse) { sh.ellipse = ellipse; return sh; }
      return snapStraightLoop(sh, snapTol, snapMinLen);
    });
    if (snap && snapTol > 0) pending.push({placed, area, rgb, fit: { ...fit, checkSpan: Math.min(1.3, fit.curveContourEps ?? 1.3) }});
    else emitLayer(placed, area, rgb, fit);
  };
  const emitLayer = (placed, area, rgb, fit) => {
    const d = placed.map(loop => loop.ellipse || polyToCurve(loop, fit)).join('');
    if (!d) return;
    const poly = largestLoop(placed);
    layers.push({ area, rgb, poly, d });
    ptsSum += placed.reduce((sum, loop) => sum + loop.length, 0);
    ptsMax = Math.max(ptsMax, poly.length);
    if (poly.length <= 8) le8++;
    if (poly.length <= 16) le16++;
  };
  for (const [r, bb] of bbox) {
    const a = bb[4];
    if (a < minArea) continue;
    // У небольших заливок точнее держим контур, сохраняя плавный поиск углов.
    const smallFill = a <= 1600;
    const x0 = Math.max(0, bb[0] - 1), y0 = Math.max(0, bb[1] - 1);
    const x1 = Math.min(W - 1, bb[2] + 1), y1 = Math.min(H - 1, bb[3] + 1);
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const m = new Uint8Array(bw * bh);
    for (let y = y0; y <= y1; y++) {
      const row = y * W;
      for (let x = x0; x <= x1; x++) {
        const i = row + x;
        if (rootAt[i] < 0) continue;
        // Перекрытие на стыках заливок закрывает шов при сглаживании SVG.
        if (rootAt[i] === r || (x > 0 && rootAt[i - 1] === r) ||
            (x + 1 < W && rootAt[i + 1] === r) || (y > 0 && rootAt[i - W] === r) ||
            (y + 1 < H && rootAt[i + W] === r)) m[(y - y0) * bw + (x - x0)] = 1;
      }
    }
    let loops;
    if (FC.useSubpixel) {
      loops = traceSmoothLoops(m, bw, bh, { eps: smallFill ? Math.min(celEps, 0.22) : celEps, minArea: 4 })
        .filter(l => !isNeedle(l));
    } else {
      loops = traceMaskLoops(m, bw, bh).map(l => rdpClosed(l, celEps));
    }
    const fit = FC.useSubpixel ? (smallFill ? smallFillFit : contourFit) : sampleFit;
    const rgb = oklabToRgb(sL[r] / area[r], sA[r] / area[r], sB[r] / area[r]);
    addLayer(loops, x0, y0, a, rgb.map(Math.round), fit);
  }
  if (pending.length) {
    alignEdges(pending.flatMap(l => l.placed), ink, W, H, snapTol);
    for (const l of pending) emitLayer(l.placed, l.area, l.rgb, l.fit);
  }
  layers.sort((p, q) => q.area - p.area);
  traceFineDetails({ data, L, W, H, fg, outerBand: la.outerBand, lightInk, rootAt, sL, area }, addLayer);
  if (!lightInk && pending.length) {
    const before = layers.length;
    darkEdges(pending.flatMap(l => l.placed), data, L, ink, W, H, snapTol, layers);
    const added = layers.length-before;
    ptsSum += 5*added; le8 += added; le16 += added;
  }
  const layersCount = layers.length;

  // --- 7) подложка
  // Морфологическое закрытие затягивает узкие щели перед субпиксельной трассировкой.
  const underlayMask = FC.useSubpixel ? morphClose(fg, W, H, 1) : fg;
  let underLoopsArr;
  if (FC.useSubpixel) {
    underLoopsArr = traceSmoothLoops(
      underlayMask,
      W, H, { eps: underEps, minArea: underlayMinArea }
    ).filter(l => !isNeedle(l));
  } else {
    underLoopsArr = traceMaskLoops(underlayMask, W, H)
      .filter(l => Math.abs(loopArea(l)) >= underlayMinArea)
      .map(l => rdpClosed(l, underEps));
  }
  // Расстояние до отрезков между отсчётами не зависит от того, попала ли
  // ближайшая точка кривой точно в один из отсчётов.
  const fit = FC.useSubpixel ? contourFit : sampleFit;
  const underlayD = underLoopsArr.map(loop => polyToCurve(loop, fit)).join('');
  const underLoops = underLoopsArr.length;
  // В каждом замкнутом пути последний сегмент возвращается к первому узлу.
  const underPts = underlayD.match(/[LC]/g)?.length ?? 0;

  const ms = Math.round(performance.now() - t0);
  return {
    W, H,
    lineRgb,
    lightInk,
    underlay: { d: underlayD, loops: underLoops, pts: underPts, mask: underlayMask },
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
