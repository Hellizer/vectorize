// src/graph.js
// Граф сцены: токены = регионы (плашки) и штрихи (скелетные ветви).
// Message passing без обучения: BG/SHADOW/FG/DETAIL для регионов и outer/internal/detail/noise/contour для штрихов.
// Пост-обработка: SHADOW без BG-соседей → FG; DETAIL только «мелкое + сложное + не у фона».

import { estimateBgColor, estimateBgSeeds } from './color.js';

export const LABELS = { BG: 0, SHADOW: 1, FG: 2, DETAIL: 3 };
export const LABEL_NAMES = ['BG', 'SHADOW', 'FG', 'DETAIL'];

export function buildGraph({ reg, la, darkPaths = [], fg, bg, W, H, lab, L, data, opts = {} }) {
  const {
    iterations = 8,
    seedTol = 12,
    sigmaColor = 14,
    priorWeight = 0.6,
    minDetailAreaFrac = 0.004
  } = opts;

  const { comp, R, area, labMean } = reg;
  const N = W * H;
  const valleyMask = la.valleyMask || new Uint8Array(N);
  const skel = la.skel || new Uint8Array(N);

  // ---------- 1) статистика регионов и рёбра ----------
  const perim = new Float32Array(R);
  const frameContact = new Int32Array(R);
  const valleyPix = new Float32Array(R);
  const skelPix = new Float32Array(R);

  let bL = 0, bA = 0, bB = 0, bc = 0;
  const addFrame = i => {
    const c = comp[i]; if (c < 0) return;
    const p = i * 3; bL += lab[p]; bA += lab[p + 1]; bB += lab[p + 2]; bc++;
  };
  for (let x = 0; x < W; x++) { addFrame(x); addFrame((H - 1) * W + x); }
  for (let y = 1; y < H - 1; y++) { addFrame(y * W); addFrame(y * W + W - 1); }
  const bgInfo = opts.bgInfo || estimateBgSeeds(data, lab, W, H);
  const bgSeeds = (bgInfo.seeds && bgInfo.seeds.length) ? bgInfo.seeds : [bgInfo.main];
  const bgL = bgInfo.main.L, bgA = bgInfo.main.a, bgB = bgInfo.main.b;

  const edgeMap = new Map();
  const addEdge = (a, b, de, valleyHere) => {
    if (a === b) return;
    const aa = a < b ? a : b, bb = a < b ? b : a;
    const key = aa * R + bb;
    let e = edgeMap.get(key);
    if (!e) { e = { a: aa, b: bb, len: 0, deSum: 0, valleySum: 0 }; edgeMap.set(key, e); }
    e.len++; e.deSum += de; if (valleyHere) e.valleySum++;
  };

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const c = comp[i]; if (c < 0) continue;
      if (valleyMask[i]) valleyPix[c]++;
      if (skel[i]) skelPix[c]++;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1) frameContact[c]++;

      const oa = c * 3;
      const lA = labMean[oa], aA = labMean[oa + 1], bAr = labMean[oa + 2];

      const checkNb = j => {
        const c2 = comp[j];
        if (c2 < 0) { perim[c]++; return; }
        if (c2 === c) return;
        perim[c]++; perim[c2]++;
        const ob = c2 * 3;
        const d0 = lA - labMean[ob], d1 = aA - labMean[ob + 1], d2 = bAr - labMean[ob + 2];
        const de = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2) * 100;
        addEdge(c, c2, de, !!(valleyMask[i] || valleyMask[j]));
      };
      if (x < W - 1) checkNb(i + 1);
      if (y < H - 1) checkNb(i + W);
    }
  }

  const regFeat = [];
  for (let r = 0; r < R; r++) {
    const ar = Math.max(1, area[r]);
    const o = r * 3;
    const Lr = labMean[o], Ar = labMean[o + 1], Br = labMean[o + 2];
    const chroma = Math.hypot(Ar, Br);
    const dL = Lr - bgL, dA = Ar - bgA, dB = Br - bgB;
    let deBg = Infinity;
        for (const s of bgSeeds) {
          const dL = Lr - s.L, dA = Ar - s.a, dB = Br - s.b;
          const de = Math.sqrt(dL * dL + dA * dA + dB * dB) * 100;
          if (de < deBg) deBg = de;
        }
    const valleyFrac = valleyPix[r] / ar;
    const skelFrac = skelPix[r] / ar;
    const per = Math.max(1, perim[r]);
    const compact = (4 * Math.PI * area[r]) / (per * per);
    const frameFrac = frameContact[r] / per;
    regFeat.push({ area: area[r], L: Lr, chroma, deBg, valleyFrac, skelFrac, per, compact, frameFrac, touchFrame: frameContact[r] > 0 });
  }

  // ---------- 2) prior ----------
  const prior = new Float32Array(R * 4);
  for (let r = 0; r < R; r++) {
    const f = regFeat[r];
    let sBG = 0, sSH = 0, sFG = 0, sDT = 0;
        if (f.touchFrame && f.deBg <= seedTol) sBG += 2.0;
    if (f.deBg <= seedTol) sBG += 1.5;
    if (f.chroma < 0.05) sBG += 0.4;
    if (f.valleyFrac > 0.02) sBG -= 1.0;
    if (f.skelFrac > 0.005) sBG -= 0.8;
    if (f.chroma < 0.06) sSH += 0.5;
    if (f.L < bgL - 0.02 && f.L > bgL - 0.5) sSH += 0.5;
    if (f.valleyFrac < 0.02) sSH += 0.3;
    if (f.touchFrame && f.deBg <= seedTol) sSH -= 1.0;
    if (f.chroma > 0.07) sFG += 1.5;
    if (f.valleyFrac > 0.015) sFG += 1.2;
    if (f.skelFrac > 0.004) sFG += 0.8;
    if (f.touchFrame && f.deBg <= seedTol) sFG -= 1.5;
    if (f.area < N * minDetailAreaFrac) sDT += 0.3;
    if (f.skelFrac > 0.02) sDT += 1.0;
    if (f.valleyFrac > 0.05) sDT += 0.8;
    if (f.area > N * 0.05) sDT -= 0.5;
    const o = r * 4;
    prior[o] = Math.max(0, sBG);
    prior[o + 1] = Math.max(0, sSH);
    prior[o + 2] = Math.max(0, sFG);
    prior[o + 3] = Math.max(0, sDT);
  }

  const priorN = new Float32Array(R * 4);
  const score = new Float32Array(R * 4);
  for (let r = 0; r < R; r++) {
    let s = 0;
    const v = [prior[r * 4] + 0.05, prior[r * 4 + 1] + 0.05, prior[r * 4 + 2] + 0.05, prior[r * 4 + 3] + 0.05];
    for (let k = 0; k < 4; k++) s += v[k];
    for (let k = 0; k < 4; k++) { priorN[r * 4 + k] = v[k] / s; score[r * 4 + k] = v[k] / s; }
  }

  // ---------- 3) соседи ----------
  const neigh = Array.from({ length: R }, () => []);
  for (const e of edgeMap.values()) { neigh[e.a].push(e); neigh[e.b].push(e); }

  // ---------- 4) message passing ----------
  const next = new Float32Array(R * 4);
  for (let it = 0; it < iterations; it++) {
    next.set(score);
    for (let r = 0; r < R; r++) {
      const f = regFeat[r];
      const acc = [0, 0, 0, 0];
      const per = Math.max(1, f.per);
      for (let k = 0; k < 4; k++) acc[k] += priorWeight * priorN[r * 4 + k];
      for (const e of neigh[r]) {
        const nb = e.a === r ? e.b : e.a;
        const share = e.len / per;
        const de = e.deSum / e.len;
        const valleyMean = e.valleySum / e.len;
        const colorSim = Math.exp(-de / sigmaColor);
        const smoothness = Math.max(0, 1 - 0.8 * valleyMean);
        const w = share * colorSim * smoothness;
        if (w <= 1e-6) continue;
        for (let k = 0; k < 4; k++) acc[k] += w * score[nb * 4 + k];
      }
      let s = 0; for (let k = 0; k < 4; k++) s += acc[k];
      if (s > 1e-6) for (let k = 0; k < 4; k++) next[r * 4 + k] = acc[k] / s;
    }
    score.set(next);
  }

  // ---------- 5) классы регионов ----------
  const regionClass = new Uint8Array(R);
  const regionConf = new Float32Array(R);
  for (let r = 0; r < R; r++) {
    let best = 0, bv = -1;
    for (let k = 0; k < 4; k++) if (score[r * 4 + k] > bv) { bv = score[r * 4 + k]; best = k; }
    regionClass[r] = best;
    regionConf[r] = bv;
  }

  const regAdj = Array.from({ length: R }, () => []);
  for (const e of edgeMap.values()) { regAdj[e.a].push(e.b); regAdj[e.b].push(e.a); }

  // ---------- 5a) SHADOW без BG-соседей → FG (внутренняя тень объекта) ----------
  {
    const seen = new Uint8Array(R);
    for (let s = 0; s < R; s++) {
      if (regionClass[s] !== LABELS.SHADOW || seen[s]) continue;
      const comp2 = [];
      const stack2 = [s];
      seen[s] = 1;
      let touchesBG = false;
      while (stack2.length) {
        const r = stack2.pop();
        comp2.push(r);
        for (const nb of regAdj[r]) {
          if (regionClass[nb] === LABELS.BG) touchesBG = true;
          if (regionClass[nb] === LABELS.SHADOW && !seen[nb]) {
            seen[nb] = 1;
            stack2.push(nb);
          }
        }
      }
      if (!touchesBG) for (const r of comp2) regionClass[r] = LABELS.FG;
    }
  }

  // ---------- 5b) DETAIL: мелкое + сложное + не у настоящего фона ----------
  {
    const isTrueBg = c => c === LABELS.BG || c === LABELS.SHADOW;
    const tinyMax = Math.min(N * 0.001, 2000);
    const detailOK = r => {
      const f = regFeat[r];
      const tiny = f.area < tinyMax;
      const complex = f.valleyFrac > 0.04 || f.skelFrac > 0.04;
      const adjBg = regAdj[r].some(nb => isTrueBg(regionClass[nb]));
      return tiny && complex && !adjBg;
    };
    for (let r = 0; r < R; r++) {
      if (regionClass[r] === LABELS.DETAIL && !detailOK(r)) regionClass[r] = LABELS.FG;
    }
    for (let r = 0; r < R; r++) {
      if (regionClass[r] === LABELS.FG && detailOK(r)) regionClass[r] = LABELS.DETAIL;
    }
  }

  // ---------- 6) маски ----------
  const bgMask = new Uint8Array(N);
  const fgMask = new Uint8Array(N);
  const contourMask = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const c = comp[i]; if (c < 0) continue;
    const cl = regionClass[c];
    if (cl === LABELS.BG || cl === LABELS.SHADOW) bgMask[i] = 1; else fgMask[i] = 1;
  }
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const c = comp[i]; if (c < 0) continue;
      const isBg = bgMask[i];
      const test = j => { if (comp[j] < 0) return; if (!!bgMask[j] !== !!isBg) contourMask[i] = 1; };
      test(i - 1); test(i + 1); test(i - W); test(i + W);
    }
  }

  // ---------- 7) классы штрихов ----------
  const lineClasses = [];
  const lineInfo = [];
  const isBgCl = c => c === LABELS.BG || c === LABELS.SHADOW;

  for (let pi = 0; pi < darkPaths.length; pi++) {
    const p = darkPaths[pi];
    const px = p.pixels;
    if (!px || !px.length) { lineClasses.push('unknown'); lineInfo.push(null); continue; }

    const votes = new Map();
    for (let q = 0; q < px.length; q++) {
      const i = px[q];
      const x = i % W, y = (i / W) | 0;
      const check = j => {
        const c = comp[j];
        if (c < 0) return;
        votes.set(c, (votes.get(c) || 0) + 1);
      };
      if (x > 0) check(i - 1);
      if (x < W - 1) check(i + 1);
      if (y > 0) check(i - W);
      if (y < H - 1) check(i + W);
    }
    const arr = Array.from(votes.entries()).sort((a, b) => b[1] - a[1]);
    const A = arr[0] ? arr[0][0] : -1;
    const B = arr[1] ? arr[1][0] : -1;
    const cA = A >= 0 ? regionClass[A] : -1;
    const cB = B >= 0 ? regionClass[B] : -1;

    let cl = 'internal';
    if (cA < 0 && cB < 0) cl = 'unknown';
    else if (isBgCl(cA) && isBgCl(cB)) cl = 'noise';
    else if (isBgCl(cA) || isBgCl(cB)) cl = 'outer';
    else if (cA === LABELS.DETAIL || cB === LABELS.DETAIL) cl = 'detail';
    else cl = 'internal';

    lineClasses.push(cl);
    lineInfo.push({ A, B, cA, cB, votes: arr.slice(0, 3) });
  }

  const classPix = [0, 0, 0, 0];
  for (let i = 0; i < N; i++) {
    const c = comp[i]; if (c < 0) continue;
    classPix[regionClass[c]]++;
  }
  let contourPx = 0; for (let i = 0; i < N; i++) if (contourMask[i]) contourPx++;
  const lineClassCounts = { outer: 0, internal: 0, detail: 0, noise: 0, unknown: 0 };
  for (const c of lineClasses) lineClassCounts[c] = (lineClassCounts[c] || 0) + 1;

  return {
    regionClass, regionConf, regFeat,
    bgMask, fgMask, contourMask,
    lineClasses, lineInfo,
    classPix, contourPx, lineClassCounts,
    stats: { R, edges: edgeMap.size, iterations, bgL, bgA, bgB }
  };
}
