import { maxFilter1D, minFilter1D, chamferDist, gaussianBlur1D } from './filters.js';
import { binaryDilate } from './cleanup.js';

const DX8 = [1, 1, 0, -1, -1, -1, 0, 1];
const DY8 = [0, 1, 1, 1, 0, -1, -1, -1];

function nbIdx(i, d, W, H) {
  const x = i % W, y = (i / W) | 0;
  const nx = x + DX8[d], ny = y + DY8[d];
  if (nx < 0 || ny < 0 || nx >= W || ny >= H) return -1;
  return ny * W + nx;
}

export function n2(v) {
  const r = Math.round(v * 100) / 100;
  return r === 0 ? 0 : r;
}

export function thinZhangSuen(mask, W, H) {
  const N = W * H;
  const img = Uint8Array.from(mask);
  let minX = W, maxX = 0, minY = H, maxY = 0, any = false;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (img[y * W + x]) {
    any = true;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  if (!any) return img;
  minX = Math.max(1, minX); maxX = Math.min(W - 2, maxX);
  minY = Math.max(1, minY); maxY = Math.min(H - 2, maxY);

  let changed = true, iter = 0;
  while (changed && iter < 35) {
    changed = false;
    for (let step = 0; step < 2; step++) {
      const del = [];
      for (let y = minY; y <= maxY; y++) {
        const row = y * W;
        for (let x = minX; x <= maxX; x++) {
          const i = row + x;
          if (!img[i]) continue;
          const p2 = img[i - W], p3 = img[i - W + 1], p4 = img[i + 1], p5 = img[i + W + 1];
          const p6 = img[i + W], p7 = img[i + W - 1], p8 = img[i - 1], p9 = img[i - W - 1];
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          let A = 0;
          if (!p2 && p3) A++;
          if (!p3 && p4) A++;
          if (!p4 && p5) A++;
          if (!p5 && p6) A++;
          if (!p6 && p7) A++;
          if (!p7 && p8) A++;
          if (!p8 && p9) A++;
          if (!p9 && p2) A++;
          if (A !== 1) continue;
          if (step === 0) {
            if (p2 && p4 && p6) continue;
            if (p4 && p6 && p8) continue;
          } else {
            if (p2 && p4 && p8) continue;
            if (p2 && p6 && p8) continue;
          }
          del.push(i);
        }
      }
      if (del.length) {
        changed = true;
        for (const i of del) img[i] = 0;
      }
    }
    iter++;
  }
  return img;
}

export function pruneSkeleton(skel, W, H, minSpur) {
  const N = W * H;
  const out = Uint8Array.from(skel);
  if (minSpur <= 0) return out;

  const countNb = (i, arr) => {
    const x = i % W, y = (i / W) | 0;
    let c = 0;
    for (let d = 0; d < 8; d++) {
      const nx = x + DX8[d], ny = y + DY8[d];
      if (nx >= 0 && ny >= 0 && nx < W && ny < H && arr[ny * W + nx]) c++;
    }
    return c;
  };

  for (let pass = 0; pass < 3; pass++) {
    const toDel = new Uint8Array(N);
    const visited = new Uint8Array(N);
    let removedAny = false;

    for (let i = 0; i < N; i++) {
      if (!out[i] || visited[i]) continue;
      if (countNb(i, out) !== 1) continue;

      const path = [i];
      visited[i] = 1;
      let prev = -1, cur = i, hitJunction = false, length = 1;

      while (length <= minSpur) {
        const x = cur % W, y = (cur / W) | 0;
        let next = -1;
        for (let d = 0; d < 8; d++) {
          const nx = x + DX8[d], ny = y + DY8[d];
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const j = ny * W + nx;
          if (out[j] && j !== prev) { next = j; break; }
        }
        if (next < 0) break;
        if (countNb(next, out) >= 3) { hitJunction = true; break; }
        path.push(next);
        visited[next] = 1;
        length++;
        if (countNb(next, out) === 1) break;
        prev = cur; cur = next;
      }

      if (hitJunction && length <= minSpur) {
        for (const p of path) if (countNb(p, out) <= 2) toDel[p] = 1;
      } else if (!hitJunction && length <= minSpur) {
        for (const p of path) toDel[p] = 1;
      }
    }

    for (let i = 0; i < N; i++) if (toDel[i] && out[i]) { out[i] = 0; removedAny = true; }
    if (!removedAny) break;
  }
  return out;
}

export function filterSkelComponents(skel, W, H, minLen, minDim) {
  const N = W * H;
  const out = new Uint8Array(N), seen = new Uint8Array(N), stack = new Int32Array(N);
  for (let s = 0; s < N; s++) {
    if (!skel[s] || seen[s]) continue;
    const cells = [];
    let sp = 0; stack[sp++] = s; seen[s] = 1;
    let x0 = W, x1 = 0, y0 = H, y1 = 0;
    while (sp > 0) {
      const i = stack[--sp];
      cells.push(i);
      const x = i % W, y = (i / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx;
        if (skel[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
      }
    }
    const maxDim = Math.max(x1 - x0 + 1, y1 - y0 + 1);
    if (cells.length >= minLen && maxDim >= minDim) {
      for (const i of cells) out[i] = 1;
    }
  }
  return out;
}

function hysteresis(strong, weak, W, H) {
  const N = W * H;
  const mask = new Uint8Array(N);
  const stack = new Int32Array(N);
  let sp = 0;
  for (let i = 0; i < N; i++) if (strong[i]) { mask[i] = 1; stack[sp++] = i; }
  while (sp > 0) {
    const i = stack[--sp];
    const x = i % W, y = (i / W) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const j = ny * W + nx;
      if (weak[j] && !mask[j]) { mask[j] = 1; stack[sp++] = j; }
    }
  }
  return mask;
}

export function extractLineart({
  fg, bg, lab, L, W, H,
  smoothL = 1.0,
  outerEnabled = true,
  r = 2,
  valleyT = 0.085,
  outerL = 0.40,
  outerW = 6,
  maxW = 9,
  minLen = 8,
  minDim = 10,
  pruneSpur = 6,
  lightOn = true,
  lightT = 0.09,
  lightMaxW = 4.5,
  lightMinLen = 10,
  lightMinDim = 10
}) {
  const N = W * H;

  const C = new Float32Array(N);
  for (let i = 0; i < N; i++) C[i] = Math.hypot(lab[i * 3 + 1], lab[i * 3 + 2]);

  // ФНЧ по L для valley: давит веснушки/крапу, оставляет длинные долины
  const Ls = new Float32Array(N);
  gaussianBlur1D(L, Ls, W, H, smoothL);

  const tmp = new Float32Array(N), closed = new Float32Array(N);
  maxFilter1D(Ls, tmp, W, H, r);
  minFilter1D(tmp, closed, W, H, r);
  const valley = new Float32Array(N);
  for (let i = 0; i < N; i++) valley[i] = Math.max(0, closed[i] - Ls[i]);

  const strong = new Uint8Array(N), weak = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (!fg[i]) continue;
    const isLineColor = L[i] < 0.58 && (C[i] < 0.11 || L[i] < 0.30);
    if (!isLineColor) continue;
    if (valley[i] > valleyT) strong[i] = 1;
    if (valley[i] > valleyT * 0.62) weak[i] = 1;
  }
  const valleyMask = hysteresis(strong, weak, W, H);

  // 2) расстояние от границы фона
  const distToBg = chamferDist(fg, W, H, true);

  // 3) внешняя обводка в полосе у границы фона
  const outerBand = new Uint8Array(N);
  if (outerEnabled && outerW > 0) {
    let bLsum = 0, bN = 0;
    for (let i = 0; i < N; i++) if (bg[i]) { bLsum += L[i]; bN++; }
    const bgDark = bN > 0 && (bLsum / bN) < 0.45;
    const lim = outerW + 0.5;
    for (let i = 0; i < N; i++) {
      if (!fg[i] || distToBg[i] > lim) continue;
      const isDarkLine = L[i] < outerL && (C[i] < 0.13 || L[i] < 0.30);
      const isLightLine = bgDark && L[i] > 0.78 && C[i] < 0.10;
      if (isDarkLine || isLightLine) outerBand[i] = 1;
    }
  }

  // 4) объединённая маска и скелет
  const rawMask = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (valleyMask[i] || outerBand[i]) rawMask[i] = 1;

  const distRaw = chamferDist(rawMask, W, H);
  const skelAll = thinZhangSuen(rawMask, W, H);
  const skel0 = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (!skelAll[i]) continue;
    if (distRaw[i] * 2 <= maxW || outerBand[i]) skel0[i] = 1;
  }
  const skelPruned = pruneSpur > 0 ? pruneSkeleton(skel0, W, H, pruneSpur) : skel0;
  const skel = filterSkelComponents(skelPruned, W, H, minLen, minDim);
  const lineMask = binaryDilate(skel, W, H, 1);

  // 5) светлые тонкие линии (top-hat L) — на всём кадре, чтобы не терять усы поверх фона
  let lightRaw = new Uint8Array(N);
  let lightDist = new Float32Array(N);
  let lightSkel = new Uint8Array(N);
  let lightMask = new Uint8Array(N);

  if (lightOn && lightT > 0) {
    const tmp2 = new Float32Array(N), opened = new Float32Array(N);
    minFilter1D(L, tmp2, W, H, 2);
    maxFilter1D(tmp2, opened, W, H, 2);

    const lStrong = new Uint8Array(N), lWeak = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      const isLight = L[i] > 0.78 && C[i] < 0.10;
      if (!isLight) continue;
      const th = L[i] - opened[i];
      if (th > lightT) lStrong[i] = 1;
      if (th > lightT * 0.62) lWeak[i] = 1;
    }
    lightRaw = hysteresis(lStrong, lWeak, W, H);
    lightDist = chamferDist(lightRaw, W, H);
    const lsAll = thinZhangSuen(lightRaw, W, H);
    const ls0 = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      if (lsAll[i] && lightDist[i] * 2 <= lightMaxW) ls0[i] = 1;
    }
    const lsPr = pruneSkeleton(ls0, W, H, Math.min(4, pruneSpur));
    lightSkel = filterSkelComponents(lsPr, W, H, lightMinLen, lightMinDim);
    lightMask = binaryDilate(lightSkel, W, H, 1);
  }

  return {
    valley,
    valleyMask,
    outerBand,
    rawMask,
    distRaw,
    skel,
    lineMask,
    distToBg,
    lightRaw,
    lightDist,
    lightSkel,
    lightMask
  };
}

function rdp(points, eps) {
  const n = points.length;
  if (n <= 2) return points;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]], eps2 = eps * eps;
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a < 2) continue;
    const ax = points[a][0], ay = points[a][1];
    const bx = points[b][0], by = points[b][1];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let maxD = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const px = points[i][0], py = points[i][1];
      let d2;
      if (len2 < 1e-9) d2 = (px - ax) ** 2 + (py - ay) ** 2;
      else {
        let t = ((px - ax) * dx + (py - ay) * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const qx = ax + t * dx, qy = ay + t * dy;
        d2 = (px - qx) ** 2 + (py - qy) ** 2;
      }
      if (d2 > maxD) { maxD = d2; idx = i; }
    }
    if (maxD > eps2 && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i]);
  return out;
}

function rdpClosed(pts, eps) {
  if (pts.length <= 2) return pts;
  const s = rdp(pts.concat([pts[0]]), eps);
  s.pop();
  return s.length >= 3 ? s : pts;
}

function turnAngle(a, b, c) {
  const v1x = b[0] - a[0], v1y = b[1] - a[1];
  const v2x = c[0] - b[0], v2y = c[1] - b[1];
  const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
  if (l1 < 1e-9 || l2 < 1e-9) return 0;
  const dot = (v1x * v2x + v1y * v2y) / (l1 * l2);
  return Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI;
}

function runToPath(pts, a, b) {
  const n = b - a + 1;
  if (n < 2) return '';
  if (n === 2) return ` L ${n2(pts[a + 1][0])} ${n2(pts[a + 1][1])}`;
  let d = '';
  for (let i = 0; i < n - 1; i++) {
    const p0 = i > 0 ? pts[a + i - 1] : pts[a + i];
    const p1 = pts[a + i];
    const p2 = pts[a + i + 1];
    const p3 = i + 2 < n ? pts[a + i + 2] : pts[a + i + 1];
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C ${n2(c1x)} ${n2(c1y)} ${n2(c2x)} ${n2(c2y)} ${n2(p2[0])} ${n2(p2[1])}`;
  }
  return d;
}

function pointsToPath(pts, closed, cornerDeg) {
  const m = pts.length;
  if (m < 2) return '';
  if (m === 2) {
    return `M ${n2(pts[0][0])} ${n2(pts[0][1])} L ${n2(pts[1][0])} ${n2(pts[1][1])}` + (closed ? ' Z' : '');
  }
  const isCorner = new Array(m).fill(false);
  if (closed) {
    for (let i = 0; i < m; i++) {
      const p0 = pts[(i - 1 + m) % m], p1 = pts[i], p2 = pts[(i + 1) % m];
      if (turnAngle(p0, p1, p2) > cornerDeg) isCorner[i] = true;
    }
  } else {
    isCorner[0] = isCorner[m - 1] = true;
    for (let i = 1; i < m - 1; i++) {
      if (turnAngle(pts[i - 1], pts[i], pts[i + 1]) > cornerDeg) isCorner[i] = true;
    }
  }
  if (closed && !isCorner.some(Boolean)) {
    let d = `M ${n2(pts[0][0])} ${n2(pts[0][1])}`;
    for (let i = 0; i < m; i++) {
      const p0 = pts[(i - 1 + m) % m], p1 = pts[i];
      const p2 = pts[(i + 1) % m], p3 = pts[(i + 2) % m];
      const c1x = p1[0] + (p2[0] - p0[0]) / 6;
      const c1y = p1[1] + (p2[1] - p0[1]) / 6;
      const c2x = p2[0] - (p3[0] - p1[0]) / 6;
      const c2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += ` C ${n2(c1x)} ${n2(c1y)} ${n2(c2x)} ${n2(c2y)} ${n2(p2[0])} ${n2(p2[1])}`;
    }
    return d + ' Z';
  }
  let startIdx = 0;
  if (closed) {
    const ci = isCorner.findIndex(Boolean);
    startIdx = ci >= 0 ? ci : 0;
  }
  const total = closed ? m + 1 : m;
  const seq = [];
  for (let k = 0; k < total; k++) seq.push(pts[closed ? (startIdx + k) % m : k]);
  const seqCorner = new Array(seq.length).fill(false);
  seqCorner[0] = seqCorner[seq.length - 1] = true;
  for (let i = 1; i < seq.length - 1; i++) {
    const idx = closed ? (startIdx + i) % m : i;
    if (isCorner[idx]) seqCorner[i] = true;
  }
  let d = `M ${n2(seq[0][0])} ${n2(seq[0][1])}`;
  let segStart = 0;
  for (let i = 1; i < seq.length; i++) {
    if (seqCorner[i] || i === seq.length - 1) {
      d += runToPath(seq, segStart, i);
      segStart = i;
    }
  }
  if (closed) d += ' Z';
  return d;
}

export function skeletonToStrokes(skel, distMap, W, H, opts = {}) {
  const {
    eps = 0.8,
    cornerDeg = 55,
    minLen = 8,
    minWidth = 1.0,
    maxWidth = 9,
    maxTurnDeg = 55
  } = opts;

  const N = W * H;
  const skelPix = [];
  const deg = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (skel[i]) {
    skelPix.push(i);
    let c = 0;
    for (let d = 0; d < 8; d++) {
      const j = nbIdx(i, d, W, H);
      if (j >= 0 && skel[j]) c++;
    }
    deg[i] = c;
  }
  if (!skelPix.length) return [];

  const isNodePix = i => deg[i] !== 2;

  // кластеризуем узлы (пиксели deg != 2), чтобы развилка из 2–3 соседних пикселей была одним узлом
  const nodeId = new Int32Array(N).fill(-1);
  let nNodes = 0;
  const stk = new Int32Array(N);
  for (let s = 0; s < N; s++) {
    if (!skel[s] || deg[s] === 2 || nodeId[s] !== -1) continue;
    const id = nNodes++;
    let sp = 0; stk[sp++] = s; nodeId[s] = id;
    while (sp > 0) {
      const i = stk[--sp];
      const x = i % W, y = (i / W) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx;
        if (skel[j] && deg[j] !== 2 && nodeId[j] === -1) {
          nodeId[j] = id; stk[sp++] = j;
        }
      }
    }
  }

  const usedEdge = new Uint8Array(N);

  function traceBranch(start, firstDir) {
    const path = [start];
    let cur = start, dir = firstDir;
    for (let guard = 0; guard < 200000; guard++) {
      const j = nbIdx(cur, dir, W, H);
      if (j < 0 || !skel[j]) break;
      if (usedEdge[cur] & (1 << dir)) break;
      usedEdge[cur] |= (1 << dir);
      usedEdge[j] |= (1 << ((dir + 4) & 7));
      if (j === start) return { path, closed: true };
      path.push(j);
      if (isNodePix(j)) return { path, closed: false };
      const rev = (dir + 4) & 7;
      let nd = -1;
      for (let d = 0; d < 8; d++) {
        if (d === rev) continue;
        const k = nbIdx(j, d, W, H);
        if (k >= 0 && skel[k]) { nd = d; break; }
      }
      if (nd < 0) return { path, closed: false };
      cur = j; dir = nd;
    }
    return { path, closed: false };
  }

  const branches = [];

  for (const i of skelPix) {
    if (deg[i] === 2) continue;
    for (let d = 0; d < 8; d++) {
      const j = nbIdx(i, d, W, H);
      if (j < 0 || !skel[j]) continue;
      if (usedEdge[i] & (1 << d)) continue;
      const br = traceBranch(i, d);
      if (br.path.length >= 2) {
        branches.push({ path: br.path, closed: br.closed, a: br.path[0], b: br.path[br.path.length - 1] });
      }
    }
  }
  for (const i of skelPix) {
    if (deg[i] !== 2) continue;
    for (let d = 0; d < 8; d++) {
      const j = nbIdx(i, d, W, H);
      if (j < 0 || !skel[j]) continue;
      if (usedEdge[i] & (1 << d)) continue;
      const br = traceBranch(i, d);
      branches.push({ path: br.path, closed: true, a: br.path[0], b: br.path[0] });
      break;
    }
  }

  // касательная, направленная из ветви наружу (к узлу)
  function endTangent(br, atEnd) {
    const p = br.path;
    const n = p.length;
    if (n < 2) return [0, 0];
    const k = Math.min(4, n - 1);
    const endPix = atEnd ? p[n - 1] : p[0];
    const inPix = atEnd ? p[n - 1 - k] : p[k];
    const ex = endPix % W, ey = (endPix / W) | 0;
    const ix = inPix % W, iy = (inPix / W) | 0;
    const dx = ex - ix, dy = ey - iy;
    const l = Math.hypot(dx, dy) || 1;
    return [dx / l, dy / l];
  }

  // собираем концы ветвей по кластерам узлов
  const endsAtNode = new Map();
  const keyOf = (bi, end) => bi + ':' + end;

  for (let bi = 0; bi < branches.length; bi++) {
    const br = branches[bi];
    if (br.closed) continue;
    const na = nodeId[br.a];
    if (na >= 0) {
      if (!endsAtNode.has(na)) endsAtNode.set(na, []);
      endsAtNode.get(na).push({ bi, end: 0 });
    }
    const nb = nodeId[br.b];
    if (nb >= 0) {
      if (!endsAtNode.has(nb)) endsAtNode.set(nb, []);
      endsAtNode.get(nb).push({ bi, end: 1 });
    }
  }

  // в каждом узле жадно паруем концы с наиболее «прямым» продолжением
  const pair = new Map();
  const cosThr = -Math.cos(maxTurnDeg * Math.PI / 180);

  for (const [, list] of endsAtNode) {
    if (list.length < 2) continue;
    const tans = list.map(e => endTangent(branches[e.bi], e.end === 1));
    const cand = [];
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const dot = tans[i][0] * tans[j][0] + tans[i][1] * tans[j][1];
      if (dot <= cosThr) cand.push({ i, j, dot });
    }
    cand.sort((a, b) => a.dot - b.dot);
    const used = new Array(list.length).fill(false);
    for (const c of cand) {
      if (used[c.i] || used[c.j]) continue;
      used[c.i] = used[c.j] = true;
      pair.set(keyOf(list[c.i].bi, list[c.i].end), list[c.j]);
      pair.set(keyOf(list[c.j].bi, list[c.j].end), list[c.i]);
    }
  }

  const usedBranch = new Array(branches.length).fill(false);

  function buildStroke(startBi, enterEnd) {
    const pts = [];
    let bi = startBi, inEnd = enterEnd;
    for (let guard = 0; guard < 20000; guard++) {
      if (usedBranch[bi]) break;
      const br = branches[bi];
      usedBranch[bi] = true;
      const p = br.path;
      if (inEnd === 0) {
        for (let k = 0; k < p.length; k++) {
          if (pts.length && pts[pts.length - 1] === p[k]) continue;
          pts.push(p[k]);
        }
      } else {
        for (let k = p.length - 1; k >= 0; k--) {
          if (pts.length && pts[pts.length - 1] === p[k]) continue;
          pts.push(p[k]);
        }
      }
      if (br.closed) return { pts, closed: true };
      const exitEnd = inEnd === 0 ? 1 : 0;
      const nxt = pair.get(keyOf(bi, exitEnd));
      if (!nxt || usedBranch[nxt.bi]) return { pts, closed: false };
      bi = nxt.bi;
      inEnd = nxt.end;
    }
    return { pts, closed: false };
  }

  const rawStrokes = [];

  // начинаем штрихи с непропаренных концов (естественные концы линий)
  for (let bi = 0; bi < branches.length; bi++) {
    const br = branches[bi];
    if (br.closed) continue;
    for (const end of [0, 1]) {
      if (!pair.has(keyOf(bi, end)) && !usedBranch[bi]) {
        rawStrokes.push(buildStroke(bi, end));
      }
    }
  }
  // остатки (циклы без концов)
  for (let bi = 0; bi < branches.length; bi++) {
    if (usedBranch[bi]) continue;
    rawStrokes.push(buildStroke(bi, 0));
  }

  const out = [];
  for (const st of rawStrokes) {
    const path = st.pts;
    if (path.length < minLen) continue;
    const pts = path.map(i => [i % W + 0.5, ((i / W) | 0) + 0.5]);
    const simp = st.closed ? rdpClosed(pts, eps) : rdp(pts, eps);
    if (simp.length < 2) continue;
    const d = pointsToPath(simp, st.closed, cornerDeg);
    if (!d) continue;
    let sumD = 0;
    for (const i of path) sumD += distMap[i];
    const avgD = sumD / path.length;
    const width = Math.max(minWidth, Math.min(maxWidth, 2 * avgD - 0.7));
    out.push({ d, width, closed: st.closed, len: path.length, pixels: Int32Array.from(path) });
  }

  return out;
}
