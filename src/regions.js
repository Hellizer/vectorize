// src/regions.js
// Сегментация кадра на плашки: гистограмма OKLab 5-5-5 → SOM (кольцо/сетка) или k-means++ →
// finalize (палитра + LUT) → чистка AA-ореолов → 4-связные компоненты → слияние (minArea, AA-смеси, похожие).
// Палитра сохраняет порядок узлов SOM (кольцо = цепочка похожих цветов, сетка = 2D-карта).

import { oklabToRgb } from './color.js';

const NBINS = 32768;

function mulberry32(seed) {
  let t = seed >>> 0;
  return function () {
    t = (t + 0x6D2B79F5) | 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function initPlusPlus(bx, by, bz, bw, U, K, rnd) {
  const cent = new Float64Array(K * 3);
  let totalW = 0; for (let u = 0; u < U; u++) totalW += bw[u];
  let r = rnd() * totalW, pick = U - 1;
  for (let u = 0; u < U; u++) { r -= bw[u]; if (r <= 0) { pick = u; break; } }
  cent[0] = bx[pick]; cent[1] = by[pick]; cent[2] = bz[pick];
  const d2 = new Float64Array(U);
  for (let u = 0; u < U; u++) {
    const d0 = bx[u] - cent[0], d1 = by[u] - cent[1], d2v = bz[u] - cent[2];
    d2[u] = d0 * d0 + d1 * d1 + d2v * d2v;
  }
  for (let k = 1; k < K; k++) {
    let sum = 0; for (let u = 0; u < U; u++) sum += bw[u] * d2[u];
    let idx = -1;
    if (sum > 0) {
      let rr = rnd() * sum;
      for (let u = 0; u < U; u++) { rr -= bw[u] * d2[u]; if (rr <= 0) { idx = u; break; } }
    }
    if (idx < 0) idx = Math.floor(rnd() * U);
    const o = k * 3;
    cent[o] = bx[idx]; cent[o + 1] = by[idx]; cent[o + 2] = bz[idx];
    for (let u = 0; u < U; u++) {
      const d0 = bx[u] - cent[o], d1 = by[u] - cent[o + 1], d2v = bz[u] - cent[o + 2];
      const d = d0 * d0 + d1 * d1 + d2v * d2v;
      if (d < d2[u]) d2[u] = d;
    }
  }
  return cent;
}

function nearestNode(cent, M, x, y, z) {
  let best = 0, bd = Infinity;
  for (let c = 0; c < M; c++) {
    const o = c * 3, d0 = x - cent[o], d1 = y - cent[o + 1], d2 = z - cent[o + 2];
    const d = d0 * d0 + d1 * d1 + d2 * d2;
    if (d < bd) { bd = d; best = c; }
  }
  return best;
}

function kmeansHist(bx, by, bz, bw, U, K, seed) {
  const rnd = mulberry32((seed >>> 0) || 1);
  const cent = initPlusPlus(bx, by, bz, bw, U, K, rnd);
  const assign = new Int32Array(U);
  const Wc = new Float64Array(K), SL = new Float64Array(K), SA = new Float64Array(K), SB = new Float64Array(K);
  let changed = true, iters = 0;
  for (; iters < 40 && changed; iters++) {
    Wc.fill(0); SL.fill(0); SA.fill(0); SB.fill(0); changed = false;
    for (let u = 0; u < U; u++) {
      const x = bx[u], y = by[u], z = bz[u];
      let best = 0, bd = Infinity;
      for (let c = 0; c < K; c++) {
        const o = c * 3, d0 = x - cent[o], d1 = y - cent[o + 1], d2 = z - cent[o + 2];
        const d = d0 * d0 + d1 * d1 + d2 * d2;
        if (d < bd) { bd = d; best = c; }
      }
      if (assign[u] !== best) { assign[u] = best; changed = true; }
      const w = bw[u];
      Wc[best] += w; SL[best] += w * x; SA[best] += w * y; SB[best] += w * z;
    }
    for (let c = 0; c < K; c++) {
      if (Wc[c] > 0) {
        const o = c * 3;
        cent[o] = SL[c] / Wc[c]; cent[o + 1] = SA[c] / Wc[c]; cent[o + 2] = SB[c] / Wc[c];
      } else {
        let worst = -1, we = 0;
        for (let u = 0; u < U; u++) {
          const a = assign[u], o = a * 3;
          const d0 = bx[u] - cent[o], d1 = by[u] - cent[o + 1], d2 = bz[u] - cent[o + 2];
          const err = (d0 * d0 + d1 * d1 + d2 * d2) * bw[u];
          if (err > we) { we = err; worst = u; }
        }
        if (worst >= 0) {
          const o = c * 3;
          cent[o] = bx[worst]; cent[o + 1] = by[worst]; cent[o + 2] = bz[worst];
          assign[worst] = c; Wc[c] = bw[worst];
          SL[c] = bw[worst] * bx[worst]; SA[c] = bw[worst] * by[worst]; SB[c] = bw[worst] * bz[worst];
          changed = true;
        }
      }
    }
  }
  for (let u = 0; u < U; u++) assign[u] = nearestNode(cent, K, bx[u], by[u], bz[u]);
  return { cent, assign, nodeCount: K, cols: K, rows: 1, topo: 'kmeans', iters };
}

function somHist(bx, by, bz, bw, U, Kseq, topo, seed, epochs) {
  let cols, rows;
  if (topo === 'ring') { cols = Kseq; rows = 1; }
  else { cols = Math.ceil(Math.sqrt(Kseq)); rows = Math.ceil(Kseq / cols); }
  const M = cols * rows;
  const rnd = mulberry32((seed >>> 0) || 1);
  const cent = initPlusPlus(bx, by, bz, bw, U, M, rnd);

  const D2 = new Float64Array(M * M);
  for (let a = 0; a < M; a++) {
    const ax = a % cols, ay = (a / cols) | 0;
    for (let b = 0; b < M; b++) {
      const bxx = b % cols, byy = (b / cols) | 0;
      let dx = Math.abs(ax - bxx);
      const dy = Math.abs(ay - byy);
      if (topo === 'ring') dx = Math.min(dx, cols - dx);
      D2[a * M + b] = dx * dx + dy * dy;
    }
  }
  const sigma0 = topo === 'ring' ? Math.max(1, cols / 4) : Math.max(1, Math.max(cols, rows) / 2);
  const sigma1 = topo === 'ring' ? 0.5 : 0.6;
  const assign = new Int32Array(U);
  const Wb = new Float64Array(M), Sb = new Float64Array(M * 3), ncent = new Float64Array(M * 3);
  const E = Math.max(2, epochs);
  for (let e = 0; e < E; e++) {
    const sigma = sigma0 * Math.pow(sigma1 / sigma0, e / (E - 1));
    const inv2s2 = 1 / (2 * sigma * sigma);
    Wb.fill(0); Sb.fill(0);
    for (let u = 0; u < U; u++) {
      const x = bx[u], y = by[u], z = bz[u];
      let best = 0, bd = Infinity;
      for (let c = 0; c < M; c++) {
        const o = c * 3, d0 = x - cent[o], d1 = y - cent[o + 1], d2 = z - cent[o + 2];
        const d = d0 * d0 + d1 * d1 + d2 * d2;
        if (d < bd) { bd = d; best = c; }
      }
      assign[u] = best;
      const w = bw[u];
      Wb[best] += w; Sb[best * 3] += w * x; Sb[best * 3 + 1] += w * y; Sb[best * 3 + 2] += w * z;
    }
    ncent.set(cent);
    for (let k = 0; k < M; k++) {
      let den = 0, nl = 0, na = 0, nb = 0;
      const row = k * M;
      for (let b = 0; b < M; b++) {
        const wb = Wb[b];
        if (wb === 0) continue;
        const h = Math.exp(-D2[row + b] * inv2s2);
        den += h * wb;
        nl += h * Sb[b * 3]; na += h * Sb[b * 3 + 1]; nb += h * Sb[b * 3 + 2];
      }
      if (den > 1e-12) {
        const o = k * 3;
        ncent[o] = nl / den; ncent[o + 1] = na / den; ncent[o + 2] = nb / den;
      }
    }
    cent.set(ncent);
  }
  for (let u = 0; u < U; u++) assign[u] = nearestNode(cent, M, bx[u], by[u], bz[u]);
  return { cent, assign, nodeCount: M, cols, rows, topo, iters: E };
}

function quantError(res, A) {
  let sum = 0, tot = 0;
  for (let u = 0; u < A.U; u++) {
    const c = res.assign[u], o = c * 3;
    const d0 = A.bx[u] - res.cent[o], d1 = A.by[u] - res.cent[o + 1], d2 = A.bz[u] - res.cent[o + 2];
    const d = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2) * 100;
    sum += d * A.bw[u]; tot += A.bw[u];
  }
  return tot > 0 ? sum / tot : 0;
}

function finalizeCluster(res, A) {
  const M = res.nodeCount, cent = res.cent, assign = res.assign;
  const palLab = new Float64Array(M * 3);
  for (let i = 0; i < M * 3; i++) palLab[i] = cent[i];
  const palRgb = new Uint8Array(M * 3);
  for (let c = 0; c < M; c++) {
    const rgb = oklabToRgb(palLab[c * 3], palLab[c * 3 + 1], palLab[c * 3 + 2]);
    palRgb[c * 3] = rgb[0]; palRgb[c * 3 + 1] = rgb[1]; palRgb[c * 3 + 2] = rgb[2];
  }
  const lut = new Uint16Array(NBINS);
  const area = new Float64Array(M);
  for (let u = 0; u < A.U; u++) {
    const c = assign[u];
    lut[A.bkeys[u]] = c;
    area[c] += A.bw[u];
  }
  return { nodeCount: M, palLab, palRgb, lut, area };
}

function labDist2(labAll, oa, palLab, ob) {
  const d0 = labAll[oa] - palLab[ob], d1 = labAll[oa + 1] - palLab[ob + 1], d2 = labAll[oa + 2] - palLab[ob + 2];
  return d0 * d0 + d1 * d1 + d2 * d2;
}

function cleanLabels(labelsIn, src, palLab, palRgb, iters) {
  const W = src.W, H = src.H, N = src.N, labAll = src.labAll, data = src.data;
  if (iters <= 0) return { labels: labelsIn, changed: 0 };
  let cur = Int32Array.from(labelsIn), nxt = new Int32Array(N);
  const nl = new Int32Array(8), nc = new Int32Array(8);
  const BLEND_TOL2 = 16 * 16;
  let totalChanged = 0;
  for (let it = 0; it < iters; it++) {
    nxt.set(cur);
    let changed = 0;
    for (let y = 1; y < H - 1; y++) {
      const row = y * W;
      for (let x = 1; x < W - 1; x++) {
        const i = row + x, L = cur[i];
        if (L < 0) continue;
        let own = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const r2 = i + dy * W;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const li = cur[r2 + dx];
            if (li < 0) continue;
            if (li === L) { own++; continue; }
            let f = -1;
            for (let q = 0; q < n; q++) if (nl[q] === li) { f = q; break; }
            if (f >= 0) nc[f]++; else { nl[n] = li; nc[n] = 1; n++; }
          }
        }
        if (own >= 3 || n === 0) continue;
        let target = -1;
        if (own === 0) {
          let bq = 0;
          for (let q = 1; q < n; q++) {
            if (nc[q] > nc[bq]) bq = q;
            else if (nc[q] === nc[bq] && labDist2(labAll, i * 3, palLab, nl[q] * 3) < labDist2(labAll, i * 3, palLab, nl[bq] * 3)) bq = q;
          }
          target = nl[bq];
        } else {
          let q1 = 0, q2 = -1;
          for (let q = 1; q < n; q++) {
            if (nc[q] > nc[q1]) { q2 = q1; q1 = q; }
            else if (q2 < 0 || nc[q] > nc[q2]) q2 = q;
          }
          if (q2 < 0) {
            if (own === 1) target = nl[q1];
          } else {
            const A = nl[q1], B = nl[q2];
            const pr = data[i * 4], pg = data[i * 4 + 1], pb = data[i * 4 + 2];
            const ar = palRgb[A * 3], ag = palRgb[A * 3 + 1], ab = palRgb[A * 3 + 2];
            const br = palRgb[B * 3], bg = palRgb[B * 3 + 1], bb = palRgb[B * 3 + 2];
            const dr = ar - br, dg = ag - bg, db = ab - bb;
            const len2 = dr * dr + dg * dg + db * db;
            let isBlend = false;
            if (len2 > 100) {
              const t = ((pr - br) * dr + (pg - bg) * dg + (pb - bb) * db) / len2;
              if (t > 0.06 && t < 0.94) {
                const er = pr - (br + t * dr), eg = pg - (bg + t * dg), eb = pb - (bb + t * db);
                if (er * er + eg * eg + eb * eb <= BLEND_TOL2) isBlend = true;
              }
            }
            if (isBlend) {
              if (nc[q1] > nc[q2]) target = A;
              else if (nc[q2] > nc[q1]) target = B;
              else target = labDist2(labAll, i * 3, palLab, A * 3) <= labDist2(labAll, i * 3, palLab, B * 3) ? A : B;
            }
          }
        }
        if (target >= 0 && target !== L) { nxt[i] = target; changed++; }
      }
    }
    totalChanged += changed;
    const tmp = cur; cur = nxt; nxt = tmp;
    if (changed === 0) break;
  }
  return { labels: cur, changed: totalChanged };
}

function labelComponents(labels, W, H) {
  const N = W * H;
  const comp = new Int32Array(N); comp.fill(-1);
  const stack = new Int32Array(N);
  let R = 0;
  for (let s = 0; s < N; s++) {
    const lab = labels[s];
    if (lab < 0 || comp[s] !== -1) continue;
    let sp = 0;
    stack[sp++] = s; comp[s] = R;
    while (sp > 0) {
      const i = stack[--sp];
      const x = i % W;
      if (x > 0) { const ni = i - 1; if (comp[ni] === -1 && labels[ni] === lab) { comp[ni] = R; stack[sp++] = ni; } }
      if (x < W - 1) { const ni = i + 1; if (comp[ni] === -1 && labels[ni] === lab) { comp[ni] = R; stack[sp++] = ni; } }
      if (i >= W) { const ni = i - W; if (comp[ni] === -1 && labels[ni] === lab) { comp[ni] = R; stack[sp++] = ni; } }
      if (i < N - W) { const ni = i + W; if (comp[ni] === -1 && labels[ni] === lab) { comp[ni] = R; stack[sp++] = ni; } }
    }
    R++;
  }
  return { comp, R };
}

function mergeRegions(comp, R, area, sumL, sumA, sumB, adj, minArea, tol, speckMax, simTol = 0) {
  const alive = new Uint8Array(R); alive.fill(1);
  const into = new Int32Array(R);
  for (let r = 0; r < R; r++) into[r] = r;
  const seen = new Int32Array(R);
  let stamp = 0, mergedTotal = 0;
  const AREA_BONUS = 1.0;
  for (let pass = 0; pass < 8; pass++) {
    const cand = [];
    for (let r = 0; r < R; r++) if (alive[r] && area[r] < minArea) cand.push(r);
    if (cand.length === 0) break;
    cand.sort((a, b) => area[a] - area[b]);
    let mergedPass = 0;
    for (let ci = 0; ci < cand.length; ci++) {
      const r = cand[ci];
      if (!alive[r]) continue;
      const ar = area[r];
      if (ar >= minArea) continue;
      const list = adj[r];
      if (!list) continue;
      stamp++;
      const m0 = sumL[r] / ar, m1 = sumA[r] / ar, m2 = sumB[r] / ar;
      const isSpeck = ar <= speckMax;
      let best = -1, bestScore = Infinity;
      for (let q = 0; q < list.length; q++) {
        const nb = list[q];
        if (nb === r || !alive[nb] || seen[nb] === stamp) continue;
        seen[nb] = stamp;
        const an = area[nb];
        const dL = m0 - sumL[nb] / an, dA = m1 - sumA[nb] / an, dB = m2 - sumB[nb] / an;
        const de = Math.sqrt(dL * dL + dA * dA + dB * dB) * 100;
        if (!isSpeck && de > tol) continue;
        const score = de - AREA_BONUS * Math.log2(an / ar);
        if (score < bestScore) { bestScore = score; best = nb; }
      }
      if (best >= 0) {
        alive[r] = 0;
        into[r] = best;
        area[best] += ar; sumL[best] += sumL[r]; sumA[best] += sumA[r]; sumB[best] += sumB[r];
        const lr = adj[r];
        const lb = adj[best] || (adj[best] = []);
        for (let q = 0; q < lr.length; q++) {
          const nb = lr[q];
          if (nb === r || nb === best || !alive[nb]) continue;
          lb.push(nb);
          (adj[nb] || (adj[nb] = [])).push(best);
        }
        adj[r] = null;
        mergedTotal++; mergedPass++;
      }
    }
    if (mergedPass === 0) break;
  }

  const uniq = new Int32Array(R), cnt = new Int32Array(R);
  const AA_TOL2 = 22 * 22, AA_TMIN = 0.08, AA_TMAX = 0.92;
  for (let aaPass = 0; aaPass < 4; aaPass++) {
    let mergedAA = 0;
    for (let r = 0; r < R; r++) {
      if (!alive[r]) continue;
      const ar = area[r];
      if (ar >= minArea) continue;
      const list = adj[r];
      if (!list) continue;
      stamp++;
      let nu = 0;
      for (let q = 0; q < list.length; q++) {
        const nb = list[q];
        if (nb === r || !alive[nb]) continue;
        if (seen[nb] !== stamp) { seen[nb] = stamp; cnt[nb] = 1; uniq[nu++] = nb; }
        else cnt[nb]++;
      }
      if (nu < 2) continue;
      let n1 = uniq[0], n2 = uniq[1];
      if (cnt[n1] < cnt[n2]) { const t = n1; n1 = n2; n2 = t; }
      for (let q = 2; q < nu; q++) {
        const nb = uniq[q];
        if (cnt[nb] > cnt[n1]) { n2 = n1; n1 = nb; }
        else if (cnt[nb] > cnt[n2]) n2 = nb;
      }
      const a1 = area[n1], a2 = area[n2];
      const P = oklabToRgb(sumL[r] / ar, sumA[r] / ar, sumB[r] / ar);
      const A = oklabToRgb(sumL[n1] / a1, sumA[n1] / a1, sumB[n1] / a1);
      const B = oklabToRgb(sumL[n2] / a2, sumA[n2] / a2, sumB[n2] / a2);
      const dr = A[0] - B[0], dg = A[1] - B[1], db = A[2] - B[2];
      const len2 = dr * dr + dg * dg + db * db;
      if (len2 < 225) continue;
      const t = ((P[0] - B[0]) * dr + (P[1] - B[1]) * dg + (P[2] - B[2]) * db) / len2;
      if (!(t > AA_TMIN && t < AA_TMAX)) continue;
      const er = P[0] - (B[0] + t * dr), eg = P[1] - (B[1] + t * dg), eb = P[2] - (B[2] + t * db);
      if (er * er + eg * eg + eb * eb > AA_TOL2) continue;
      const target = t >= 0.5 ? n1 : n2;
      alive[r] = 0; into[r] = target;
      area[target] += ar; sumL[target] += sumL[r]; sumA[target] += sumA[r]; sumB[target] += sumB[r];
      const lt = adj[target] || (adj[target] = []);
      for (let q = 0; q < list.length; q++) {
        const nb = list[q];
        if (nb === r || nb === target || !alive[nb]) continue;
        lt.push(nb);
        (adj[nb] || (adj[nb] = [])).push(target);
      }
      adj[r] = null;
      mergedTotal++; mergedAA++;
    }
    if (mergedAA === 0) break;
  }

  let mergedSim = 0;
  if (simTol > 0) {
    const nb = new Array(R);
    for (let r = 0; r < R; r++) {
      if (!alive[r]) { nb[r] = null; continue; }
      stamp++;
      const s = new Set();
      const list = adj[r];
      if (list) for (let q = 0; q < list.length; q++) {
        const x = list[q];
        if (x !== r && alive[x] && seen[x] !== stamp) { seen[x] = stamp; s.add(x); }
      }
      nb[r] = s;
    }
    const heapD = [], heapA = [], heapB = [];
    const hpush = (d, a, b) => {
      let i = heapD.length; heapD.push(d); heapA.push(a); heapB.push(b);
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heapD[p] <= d) break;
        heapD[i] = heapD[p]; heapA[i] = heapA[p]; heapB[i] = heapB[p];
        i = p;
      }
      heapD[i] = d; heapA[i] = a; heapB[i] = b;
    };
    const hpop = () => {
      const d = heapD[0], a = heapA[0], b = heapB[0];
      const ld = heapD.pop(), la = heapA.pop(), lb = heapB.pop();
      const n = heapD.length;
      if (n > 0) {
        let i = 0;
        for (;;) {
          const l = 2 * i + 1; if (l >= n) break;
          const r2 = l + 1;
          const m = (r2 < n && heapD[r2] < heapD[l]) ? r2 : l;
          if (heapD[m] >= ld) break;
          heapD[i] = heapD[m]; heapA[i] = heapA[m]; heapB[i] = heapB[m];
          i = m;
        }
        heapD[i] = ld; heapA[i] = la; heapB[i] = lb;
      }
      return [d, a, b];
    };
    const deOf = (a, b) => {
      const aa = area[a], ab = area[b];
      const dL = sumL[a] / aa - sumL[b] / ab, dA = sumA[a] / aa - sumA[b] / ab, dB = sumB[a] / aa - sumB[b] / ab;
      return Math.sqrt(dL * dL + dA * dA + dB * dB) * 100;
    };
    const pushEdge = (a, b) => hpush(deOf(a, b), a < b ? a : b, a < b ? b : a);
    for (let a = 0; a < R; a++) if (alive[a]) for (const b of nb[a]) if (b > a) pushEdge(a, b);
    while (heapD.length > 0) {
      const e = hpop();
      const a0 = e[1], b0 = e[2];
      if (!alive[a0] || !alive[b0] || !nb[a0].has(b0)) continue;
      const cur = deOf(a0, b0);
      if (cur > simTol) { if (cur > e[0] + 1e-9) pushEdge(a0, b0); continue; }
      let a = a0, b = b0;
      if (area[a] > area[b] || (area[a] === area[b] && a > b)) { a = b0; b = a0; }
      alive[a] = 0; into[a] = b;
      const ar = area[a];
      area[b] += ar; sumL[b] += sumL[a]; sumA[b] += sumA[a]; sumB[b] += sumB[a];
      nb[b].delete(a);
      for (const c of nb[a]) {
        if (c === b) continue;
        nb[c].delete(a); nb[c].add(b); nb[b].add(c);
        pushEdge(b, c);
      }
      nb[a] = null;
      adj[a] = null;
      mergedTotal++; mergedSim++;
    }
  }

  const remap = new Int32Array(R); remap.fill(-1);
  let R2 = 0;
  for (let r = 0; r < R; r++) if (alive[r]) remap[r] = R2++;
  const finalId = new Int32Array(R);
  for (let r = 0; r < R; r++) {
    let x = r;
    while (!alive[x]) x = into[x];
    finalId[r] = remap[x];
  }
  const comp2 = new Int32Array(comp.length);
  for (let i = 0; i < comp.length; i++) { const c = comp[i]; comp2[i] = c >= 0 ? finalId[c] : -1; }
  const area2 = new Int32Array(R2);
  const lab2 = new Float32Array(R2 * 3);
  const rgb2 = new Uint8Array(R2 * 3);
  for (let r = 0; r < R; r++) {
    if (!alive[r]) continue;
    const n = remap[r], a = area[r];
    area2[n] = a;
    const L = sumL[r] / a, A = sumA[r] / a, B = sumB[r] / a;
    lab2[n * 3] = L; lab2[n * 3 + 1] = A; lab2[n * 3 + 2] = B;
    const rgb = oklabToRgb(L, A, B);
    rgb2[n * 3] = rgb[0]; rgb2[n * 3 + 1] = rgb[1]; rgb2[n * 3 + 2] = rgb[2];
  }
  return { comp: comp2, R: R2, area: area2, lab: lab2, rgb: rgb2, merged: mergedTotal, mergedSim };
}

// mask (необязательно): Uint8Array по пикселям; если задан, в кластеризацию и регионы
// попадают только пиксели с mask[i] != 0 (второй проход SOM по объекту после этапа 1).
export function buildRegions({ data, lab, W, H, mask, trainMask, opts = {} }) {
  const {
    method = 'ring',
    kAuto = true,
    K = 64,
    epochs = 20,
    target = 1.6,
    minAreaPct = 0.02,
    tol = 12,
    sim = 2.5,
    cleanIters = 1,
    seed = 1
  } = opts;
  const N = W * H;

  const counts = new Uint32Array(NBINS);
  const sL = new Float64Array(NBINS), sA = new Float64Array(NBINS), sB = new Float64Array(NBINS);
  const tmask = trainMask || mask;
  let covered = 0;
  for (let i = 0; i < N; i++) {
    const o = i * 4;
    if (data[o + 3] < 128) continue;
    if (tmask && !tmask[i]) continue;
    if (mask && !mask[i]) continue;
    covered++;
    const r = data[o], g = data[o + 1], b = data[o + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    counts[key]++;
    const p = i * 3;
    sL[key] += lab[p]; sA[key] += lab[p + 1]; sB[key] += lab[p + 2];
  }
  const bkeys = [], bx = [], by = [], bz = [], bw = [];
  for (let k = 0; k < NBINS; k++) {
    const c = counts[k];
    if (!c) continue;
    bkeys.push(k); bx.push(sL[k] / c); by.push(sA[k] / c); bz.push(sB[k] / c); bw.push(c);
  }
  const U = bkeys.length;
  if (!U) {
    return {
      comp: new Int32Array(N).fill(-1), R: 0,
      area: new Int32Array(0), labMean: new Float32Array(0), rgb: new Uint8Array(0),
      palette: { palRgb: new Uint8Array(0), palLab: new Float64Array(0), palArea: new Float64Array(0), nodeCount: 0, cols: 0, rows: 0, topo: method },
      merged: 0, mergedSim: 0, cleanChanged: 0
    };
  }

  const A = { U, bkeys, bx, by, bz, bw };
  const runCluster = kk => {
    const Kc = Math.max(2, Math.min(kk, U));
    if (method === 'kmeans') return kmeansHist(bx, by, bz, bw, U, Kc, seed);
    if (method === 'grid') return somHist(bx, by, bz, bw, U, Kc, 'grid', seed, epochs);
    return somHist(bx, by, bz, bw, U, Kc, 'ring', seed, epochs);
  };

  let cluster, Kused;
  if (kAuto) {
    const series = [16, 24, 32, 48, 64, 96, 128, 192];
    let lo = 0, hi = series.length - 1, bestRes = null, bestK = series[0];
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const res = runCluster(series[mid]);
      const err = quantError(res, A);
      if (err <= target) { bestRes = res; bestK = series[mid]; hi = mid - 1; } else lo = mid + 1;
    }
    if (!bestRes) { bestK = series[series.length - 1]; bestRes = runCluster(bestK); }
    cluster = bestRes; Kused = bestK;
  } else {
    Kused = Math.max(2, K);
    cluster = runCluster(Kused);
  }

  const fin = finalizeCluster(cluster, A);
  const labels = new Int32Array(N).fill(-1);
  for (let i = 0; i < N; i++) {
    const o = i * 4;
    if (data[o + 3] < 128) continue;
    if (mask && !mask[i]) continue;
    const r = data[o], g = data[o + 1], b = data[o + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    labels[i] = fin.lut[key];
  }

  const srcForClean = { W, H, N, labAll: lab, data };
  const cleaned = cleanLabels(labels, srcForClean, fin.palLab, fin.palRgb, cleanIters);
  const labels2 = cleaned.labels;

  const lc = labelComponents(labels2, W, H);
  const R0 = lc.R, comp0 = lc.comp;
  const area0 = new Float64Array(R0), sumL = new Float64Array(R0), sumA = new Float64Array(R0), sumB = new Float64Array(R0);
  for (let i = 0; i < N; i++) {
    const c = comp0[i]; if (c < 0) continue;
    area0[c]++;
    const l = labels2[i];
    sumL[c] += fin.palLab[l * 3]; sumA[c] += fin.palLab[l * 3 + 1]; sumB[c] += fin.palLab[l * 3 + 2];
  }
  const adj = Array.from({ length: R0 }, () => []);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, c = comp0[i]; if (c < 0) continue;
    if (x + 1 < W) { const c2 = comp0[i + 1]; if (c2 >= 0 && c2 !== c) { adj[c].push(c2); adj[c2].push(c); } }
    if (y + 1 < H) { const c2 = comp0[i + W]; if (c2 >= 0 && c2 !== c) { adj[c].push(c2); adj[c2].push(c); } }
  }
  const minAreaPx = Math.max(1, Math.round(Math.max(1, covered) * (minAreaPct / 100)));
  const merged = mergeRegions(comp0, R0, area0, sumL, sumA, sumB, adj, minAreaPx, tol, 3, sim);

  return {
    comp: merged.comp, R: merged.R, area: merged.area,
    labMean: merged.lab, rgb: merged.rgb,
    palette: {
      palRgb: fin.palRgb, palLab: fin.palLab, palArea: fin.area,
      nodeCount: fin.nodeCount, cols: cluster.cols, rows: cluster.rows, topo: cluster.topo
    },
    merged: merged.merged, mergedSim: merged.mergedSim, cleanChanged: cleaned.changed
  };
}
