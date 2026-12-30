import { rgbToOklab } from './color.js';
import { smoothLab } from './filters.js';

function edgeShareCheck(bg, data, lab, W, H) {
  const thr2 = 12 * 12 / 10000;
  let total = 0, high = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    if (bg[i] || data[i * 4 + 3] < 128) continue;
    const a = i * 3;
    let nb = 0, best = Infinity;
    const test = j => {
      if (!bg[j]) return;
      nb++;
      const b = j * 3;
      const d0 = lab[a] - lab[b];
      const d1 = lab[a + 1] - lab[b + 1];
      const d2 = lab[a + 2] - lab[b + 2];
      const d = d0 * d0 + d1 * d1 + d2 * d2;
      if (d < best) best = d;
    };
    test(i - 1); test(i + 1); test(i - W); test(i + W);
    if (!nb) continue;
    total++;
    if (best >= thr2) high++;
  }
  return { total, share: total > 0 ? high / total : 1 };
}

function removePockets(bg, data, lab, bgLab0, W, H) {
  const N = W * H;
  const bL0 = bgLab0[0], bA0 = bgLab0[1], bB0 = bgLab0[2];
  const allowed = new Uint8Array(N);
  const near2 = 10 * 10 / 10000;
  const shadow2 = 12 * 12 / 10000;
  const chroma2 = 4.5 * 4.5 / 10000;

  for (let i = 0; i < N; i++) {
    if (bg[i] || data[i * 4 + 3] < 128) continue;
    const o = i * 3;
    const dL = lab[o] - bL0;
    const da = lab[o + 1] - bA0;
    const db = lab[o + 2] - bB0;
    const d2 = dL * dL + da * da + db * db;
    if (d2 <= near2) { allowed[i] = 1; continue; }
    const ca = lab[o + 1], cb = lab[o + 2];
    const bgC = Math.hypot(bA0, bB0);
    const pxC = Math.hypot(ca, cb);
    const sameHue = bgC < 0.02 ? pxC < 0.03 : Math.hypot(ca - bA0, cb - bB0) < 0.035;
    if (dL < 0 && dL > -0.10 && d2 <= shadow2 && (pxC * pxC <= chroma2 || sameHue)) {
      allowed[i] = 1;
    }
  }

  const seen = new Uint8Array(N), stack = new Int32Array(N);
  let count = 0, px = 0;
  const maxPocket = Math.floor(N * 0.015);

  for (let s = 0; s < N; s++) {
    if (!allowed[s] || seen[s] || bg[s]) continue;
    const cells = [];
    let sp = 0;
    stack[sp++] = s; seen[s] = 1;
    let touchFrame = false, touchBg = false;
    while (sp > 0) {
      const i = stack[--sp];
      cells.push(i);
      const x = i % W, y = (i / W) | 0;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1) touchFrame = true;
      const scan = j => {
        if (bg[j]) { touchBg = true; return; }
        if (allowed[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
      };
      if (x > 0) scan(i - 1);
      if (x < W - 1) scan(i + 1);
      if (y > 0) scan(i - W);
      if (y < H - 1) scan(i + W);
    }
    const area = cells.length;
    if (area < 12 || area > maxPocket || touchFrame || touchBg) continue;

    let pL = 0, pA = 0, pB = 0;
    for (const i of cells) { const o = i * 3; pL += lab[o]; pA += lab[o + 1]; pB += lab[o + 2]; }
    pL /= area; pA /= area; pB /= area;

    const dL0 = pL - bL0, da0 = pA - bA0, db0 = pB - bB0;
    const pd2 = dL0 * dL0 + da0 * da0 + db0 * db0;
    if (pd2 > shadow2) continue;
    if (dL0 < -0.10 || dL0 > 0.04) continue;

    let bt = 0, bsum = 0;
    for (const i of cells) {
      const x = i % W, y = (i / W) | 0;
      const edge = j => {
        if (allowed[j] || bg[j] || data[j * 4 + 3] < 128) return;
        const o = j * 3;
        const d0 = lab[o] - pL, d1 = lab[o + 1] - pA, d2 = lab[o + 2] - pB;
        bt++;
        bsum += Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2) * 100;
      };
      if (x > 0) edge(i - 1);
      if (x < W - 1) edge(i + 1);
      if (y > 0) edge(i - W);
      if (y < H - 1) edge(i + W);
    }
    if (bt < 4 || bsum / bt < 8) continue;
    for (const i of cells) bg[i] = 1;
    count++; px += area;
  }
  return { count, px };
}

function eatAA(bg, data, lab, W, H, rim, bgLab0, bgRgb) {
  if (rim <= 0) return 0;
  const N = W * H;
  const [bgR0, bgG0, bgB0] = bgRgb;
  const bgCore = Uint8Array.from(bg);
  const bL0 = bgLab0[0], bA0 = bgLab0[1], bB0 = bgLab0[2];
  const maxDepth = rim;

  const depth = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  for (let i = 0; i < N; i++) if (bgCore[i]) { depth[i] = 0; q[qt++] = i; }
  while (qh < qt) {
    const i = q[qh++], d = depth[i];
    if (d >= maxDepth) continue;
    const x = i % W, nd = d + 1;
    const push = j => {
      if (depth[j] > nd && data[j * 4 + 3] >= 128) { depth[j] = nd; q[qt++] = j; }
    };
    if (x > 0) push(i - 1);
    if (x < W - 1) push(i + 1);
    if (i >= W) push(i - W);
    if (i < N - W) push(i + W);
  }

  const cand = [];
  const inQ = new Uint8Array(N);
  const pushCand = i => {
    if (bg[i] || data[i * 4 + 3] < 128 || depth[i] === 255 || depth[i] > maxDepth || inQ[i]) return;
    inQ[i] = 1; cand.push(i);
  };
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    if (bgCore[i] || data[i * 4 + 3] < 128) continue;
    if (bgCore[i - 1] || bgCore[i + 1] || bgCore[i - W] || bgCore[i + W]) pushCand(i);
  }

  let ptr = 0, eaten = 0;
  while (ptr < cand.length) {
    const p = cand[ptr++];
    inQ[p] = 0;
    if (bg[p] || depth[p] > maxDepth) continue;
    const x = p % W, y = (p / W) | 0;

    const o = p * 4, pr = data[o], pg = data[o + 1], pb = data[o + 2];
    const po = p * 3, pL = lab[po], pA = lab[po + 1], pB = lab[po + 2];
    const dL = pL - bL0, da = pA - bA0, db = pB - bB0;
    const dEbg = Math.sqrt(dL * dL + da * da + db * db) * 100;

    let isAA = false;
    if (dEbg <= 9) {
      isAA = true;
    } else {
      let bestRes = Infinity;
      const y0 = Math.max(0, y - 2), y1 = Math.min(H - 1, y + 2);
      const x0 = Math.max(0, x - 2), x1 = Math.min(W - 1, x + 2);
      for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) {
        const j = yy * W + xx;
        if (j === p || bgCore[j] || data[j * 4 + 3] < 128) continue;
        if (lab[j * 3] > 0.55) continue;
        const jo = j * 4, cr = data[jo], cg = data[jo + 1], cb = data[jo + 2];
        const vr = cr - bgR0, vg = cg - bgG0, vb = cb - bgB0;
        const vd = vr * vr + vg * vg + vb * vb;
        if (vd < 35 * 35) continue;
        const t = ((pr - bgR0) * vr + (pg - bgG0) * vg + (pb - bgB0) * vb) / vd;
        if (!(t > 0.02 && t < 0.72)) continue;
        const er = pr - (bgR0 + t * vr);
        const eg = pg - (bgG0 + t * vg);
        const eb = pb - (bgB0 + t * vb);
        const res = er * er + eg * eg + eb * eb;
        if (res < bestRes) bestRes = res;
      }
      if (bestRes <= 16 * 16) isAA = true;
    }

    if (isAA) {
      bg[p] = 1; eaten++;
      if (x > 0) pushCand(p - 1);
      if (x < W - 1) pushCand(p + 1);
      if (y > 0) pushCand(p - W);
      if (y < H - 1) pushCand(p + W);
    }
  }
  return eaten;
}

export function computeBg(data, lab, W, H, opts = {}) {
  const { tol = 1.5, rim = 2, shadowFlood = true } = opts;
  const N = W * H;
  const sl = smoothLab(lab, W, H);

  const bins = new Uint32Array(4096), border = [];
  const addBorder = i => {
    if (data[i * 4 + 3] < 128) return;
    border.push(i);
    const o = i * 4;
    bins[((data[o] >> 4) << 8) | ((data[o + 1] >> 4) << 4) | (data[o + 2] >> 4)]++;
  };
  for (let x = 0; x < W; x++) { addBorder(x); addBorder((H - 1) * W + x); }
  for (let y = 1; y < H - 1; y++) { addBorder(y * W); addBorder(y * W + W - 1); }

  let bestKey = -1, bestCnt = 0;
  for (let k = 0; k < 4096; k++) if (bins[k] > bestCnt) { bestCnt = bins[k]; bestKey = k; }

  const emptyBg = new Uint8Array(N);
  const emptyInfo = { mode: 'none', edgeShare: 1, pockets: 0, pocketPx: 0, eaten: 0, bgFrac: 0 };
  const defaultLab = new Float32Array([1, 0, 0]);
  if (bestKey < 0) return { bg: emptyBg, info: emptyInfo, bgLab0: defaultLab, bgRgb: [255, 255, 255] };

  let mL = 0, mA = 0, mB = 0, mc = 0, bgR = 0, bgG = 0, bgB = 0;
  for (const i of border) {
    const o = i * 4;
    if ((((data[o] >> 4) << 8) | ((data[o + 1] >> 4) << 4) | (data[o + 2] >> 4)) !== bestKey) continue;
    const p = i * 3;
    mL += sl[p]; mA += sl[p + 1]; mB += sl[p + 2];
    bgR += data[o]; bgG += data[o + 1]; bgB += data[o + 2];
    mc++;
  }
  mL /= mc; mA /= mc; mB /= mc;
  bgR /= mc; bgG /= mc; bgB /= mc;
  const bgLab0 = new Float32Array(3);
  rgbToOklab(bgR, bgG, bgB, bgLab0, 0);
  const bgRgb = [bgR, bgG, bgB];

  const SEED2 = 8 * 8 / 10000;
  const TOL2 = tol * tol / 10000;
  const CAP_SHADOW2 = 26 * 26 / 10000;
  const CAP_STRICT2 = (2.2 * tol) * (2.2 * tol) / 10000;
  const stack = new Int32Array(N);

  function flood(cap2) {
    const bg = new Uint8Array(N);
    let sp = 0;
    for (const i of border) {
      if (bg[i] || data[i * 4 + 3] < 128) continue;
      const p = i * 3;
      const d0 = sl[p] - mL, d1 = sl[p + 1] - mA, d2 = sl[p + 2] - mB;
      if (d0 * d0 + d1 * d1 + d2 * d2 <= SEED2) { bg[i] = 1; stack[sp++] = i; }
    }
    const tryPush = (i, j) => {
      if (bg[j] || data[j * 4 + 3] < 128) return;
      const a = i * 3, b = j * 3;
      const d0 = sl[a] - sl[b], d1 = sl[a + 1] - sl[b + 1], d2 = sl[a + 2] - sl[b + 2];
      if (d0 * d0 + d1 * d1 + d2 * d2 > TOL2) return;

      // жёсткий барьер по сырому скачку — тонкий контур останавливает flood
      const r0 = lab[a] - lab[b], r1 = lab[a + 1] - lab[b + 1], r2 = lab[a + 2] - lab[b + 2];
      const rawDE = Math.sqrt(r0 * r0 + r1 * r1 + r2 * r2) * 100;
      if (rawDE > Math.max(18, tol * 4)) return;

      // глобальный предел удаления от цвета фона
      const e0 = sl[b] - mL, e1 = sl[b + 1] - mA, e2 = sl[b + 2] - mB;
      if (e0 * e0 + e1 * e1 + e2 * e2 > cap2) return;

      // дополнительно: не уходим в глубокую тень/тёмную заливку объекта
      const jL = lab[b];
      if (jL < bgLab0[0] - 0.42 || jL < 0.12) return;

      bg[j] = 1; stack[sp++] = j;
    };
    while (sp > 0) {
      const i = stack[--sp], x = i % W;
      if (x > 0) tryPush(i, i - 1);
      if (x < W - 1) tryPush(i, i + 1);
      if (i >= W) tryPush(i, i - W);
      if (i < N - W) tryPush(i, i + W);
    }
    return bg;
  }

  const cap2 = shadowFlood ? CAP_SHADOW2 : CAP_STRICT2;
  let bg = flood(cap2);
  let es = edgeShareCheck(bg, data, lab, W, H);

  if (shadowFlood && es.total > 50 && es.share < 0.42) {
    const bgS = flood(CAP_STRICT2);
    const es2 = edgeShareCheck(bgS, data, lab, W, H);
    if (es2.share > es.share) { bg = bgS; es = es2; }
  }

  const pk = removePockets(bg, data, lab, bgLab0, W, H);
  const eaten = eatAA(bg, data, lab, W, H, rim, bgLab0, bgRgb);

  let bgCount = 0;
  for (let i = 0; i < N; i++) if (bg[i]) bgCount++;

  return {
    bg,
    info: {
      mode: 'full',
      edgeShare: es.share,
      edgePx: es.total,
      pockets: pk.count,
      pocketPx: pk.px,
      eaten,
      bgFrac: bgCount / N
    },
    bgLab0,
    bgRgb
  };
}