import { FC, getVS } from './config.js';
import { loopArea, PX, PY } from './cleanup.js';

const MASK_PADDING = 2;
const DIAGONAL_DISTANCE = Math.fround(Math.SQRT2);

// В ячейке с переходом 0↔1 ближайший пиксель другого класса всегда
// соседствует по стороне или диагонали. Значения совпадают с Float32 SDF.
function boundaryDistance(mask, W, H, x, y) {
  const i = y * W + x, bit = mask[i];
  const hasSideNeighbor = (x > 0 && mask[i - 1] !== bit) || (x + 1 < W && mask[i + 1] !== bit) ||
    (y > 0 && mask[i - W] !== bit) || (y + 1 < H && mask[i + W] !== bit);
  const distance = hasSideNeighbor ? 1 : DIAGONAL_DISTANCE;
  return bit ? distance : -distance;
}

// marching squares по полю → замкнутые субпиксельные полигоны [{x, y}]
// точки адресуются ребром сетки: у каждого ребра ровно одно пересечение
export function traceFieldLoops(field, W, H, level, binarySdf = false) {
  const fieldLevel = binarySdf ? 0 : level;
  const lerp = (a, b) => {
    const d = b - a;
    if (Math.abs(d) < 1e-9) return 0.5;
    let t = (fieldLevel - a) / d;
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

  const segA = [], segB = [];
  const add = (a, b) => { segA.push(a); segB.push(b); };

  for (let y = 0; y < H - 1; y++) {
    for (let x = 0; x < W - 1; x++) {
      let f00 = field[y * W + x];
      let f10 = field[y * W + x + 1];
      let f11 = field[(y + 1) * W + x + 1];
      let f01 = field[(y + 1) * W + x];
      const idx = (f00 > level ? 1 : 0) | (f10 > level ? 2 : 0) |
                  (f11 > level ? 4 : 0) | (f01 > level ? 8 : 0);
      if (idx === 0 || idx === 15) continue;

      if (binarySdf) {
        f00 = boundaryDistance(field, W, H, x, y);
        f10 = boundaryDistance(field, W, H, x + 1, y);
        f11 = boundaryDistance(field, W, H, x + 1, y + 1);
        f01 = boundaryDistance(field, W, H, x, y + 1);
      }

      const T = hPt(x, y, lerp(f00, f10));
      const B = hPt(x, y + 1, lerp(f01, f11));
      const L = vPt(x, y, lerp(f00, f01));
      const R = vPt(x + 1, y, lerp(f10, f11));
      const centerIn = (f00 + f10 + f11 + f01) * 0.25 > fieldLevel;

      switch (idx) {
        case 1:  add(T.key, L.key); break;
        case 2:  add(T.key, R.key); break;
        case 3:  add(L.key, R.key); break;
        case 4:  add(R.key, B.key); break;
        case 5: // TL + BR внутри
          if (centerIn) { add(T.key, R.key); add(B.key, L.key); }
          else          { add(T.key, L.key); add(R.key, B.key); }
          break;
        case 6:  add(T.key, B.key); break;
        case 7:  add(L.key, B.key); break;
        case 8:  add(B.key, L.key); break;
        case 9:  add(T.key, B.key); break;
        case 10: // TR + BL внутри
          if (centerIn) { add(T.key, L.key); add(R.key, B.key); }
          else          { add(T.key, R.key); add(B.key, L.key); }
          break;
        case 11: add(R.key, B.key); break;
        case 12: add(L.key, R.key); break;
        case 13: add(T.key, R.key); break;
        case 14: add(T.key, L.key); break;
      }
    }
  }

  // У внутренних точек два сегмента. Незамкнутые цепочки у края пропускаем.
  const adj = new Map();
  for (let i = 0; i < segA.length; i++) {
    let la = adj.get(segA[i]); if (!la) adj.set(segA[i], la = []); la.push(i);
    let lb = adj.get(segB[i]); if (!lb) adj.set(segB[i], lb = []); lb.push(i);
  }

  const used = new Uint8Array(segA.length);
  const loops = [];
  for (let s0 = 0; s0 < segA.length; s0++) {
    if (used[s0]) continue;
    used[s0] = 1;
    const startKey = segA[s0];
    const seq = [pts.get(startKey), pts.get(segB[s0])];
    let prev = s0, curKey = segB[s0];
    let guard = segA.length + 4;
    while (curKey !== startKey && guard-- > 0) {
      const list = adj.get(curKey) || [];
      let next = -1;
      for (let q = 0; q < list.length; q++) {
        const si = list[q];
        if (si !== prev && !used[si]) { next = si; break; }
      }
      if (next < 0) break;
      used[next] = 1;
      const nk = segA[next] === curKey ? segB[next] : segA[next];
      seq.push(pts.get(nk));
      prev = next; curKey = nk;
    }
    if (curKey === startKey && seq.length >= 4) loops.push(seq);
  }

  return loops;
}

function toSvgLoop(loop, scale) {
  // Отсчёт от угла кадра: первый отсчёт поля расположен в центре пикселя.
  return loop.map(({ x, y }) => ({
    x: (x - MASK_PADDING + 0.5) / scale,
    y: (y - MASK_PADDING + 0.5) / scale
  }));
}

// Бинарная трассировка без апскейла и дистанционного поля.
export function traceMaskLoops(mask, W, H) {
  const PW = W + 2 * MASK_PADDING;
  const PH = H + 2 * MASK_PADDING;
  const field = new Uint8Array(PW * PH);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    const paddedRow = (y + MASK_PADDING) * PW + MASK_PADDING;
    for (let x = 0; x < W; x++) field[paddedRow + x] = Number(Boolean(mask[row + x]));
  }
  return traceFieldLoops(field, PW, PH, 0.5).map(loop => toSvgLoop(loop, 1));
}

// Бинарная маска → упрощённые субпиксельные кольца в координатах SVG.
export function traceSmoothLoops(mask, W, H, opts = {}) {
  const eps     = opts.eps ?? FC.underlayEps;
  const minArea = opts.minArea ?? 4;

  const S = opts.scale ?? getVS();

  const pw = W * S, ph = H * S;
  const PW = pw + 2 * MASK_PADDING, PH = ph + 2 * MASK_PADDING;

  // 1) маска: билинейный апскейл + порог 0.5 (граница остаётся на границе пикселей),
  //    затем рамка из нулей — синтетический фон, замыкающий контуры у края кадра
  const m2 = new Uint8Array(PW * PH);
  for (let y = 0; y < ph; y++) {
    const fy = (y + 0.5) / S - 0.5;
    const y0 = Math.floor(fy), ty = Math.max(0, Math.min(1, fy - y0));
    const ya = Math.max(0, Math.min(H - 1, y0));
    const yb = Math.max(0, Math.min(H - 1, y0 + 1));
    const ra = ya * W, rb = yb * W, r2 = (MASK_PADDING + y) * PW + MASK_PADDING;
    for (let x = 0; x < pw; x++) {
      const fx = (x + 0.5) / S - 0.5;
      const x0 = Math.floor(fx), tx = Math.max(0, Math.min(1, fx - x0));
      const xa = Math.max(0, Math.min(W - 1, x0));
      const xb = Math.max(0, Math.min(W - 1, x0 + 1));
      const top = (mask[ra + xa] ? 1 - tx : 0) + (mask[ra + xb] ? tx : 0);
      const bottom = (mask[rb + xa] ? 1 - tx : 0) + (mask[rb + xb] ? tx : 0);
      if (top + (bottom - top) * ty > 0.5) m2[r2 + x] = 1;
    }
  }

  // 2) Значения SDF нужны только вокруг пересечений изолинии с сеткой.
  return traceFieldLoops(m2, PW, PH, 0.5, true)
    .filter(loop => Math.abs(loopArea(loop)) >= minArea * S * S)
    .map(loop => rdpClosed(toSvgLoop(loop, S), eps));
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

export function rdpClosed(pts, eps) {
  if (pts.length < 3) return pts;
  const first = pts[0], last = pts[pts.length - 1];
  const closed = PX(first) === PX(last) && PY(first) === PY(last)
    ? pts
    : pts.concat([first]);
  const simplified = rdp(closed, eps);
  return simplified.length >= 4 ? simplified : closed;
}
