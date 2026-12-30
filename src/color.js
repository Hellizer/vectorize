// src/color.js
export const clamp01 = v => v < 0 ? 0 : (v > 1 ? 1 : v);

export function srgbToLinear(c) {
  c /= 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
export function linearToSrgb(c) {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

export function rgbToOklab(r, g, b, out, o) {
  const lr = srgbToLinear(r), lg = srgbToLinear(g), lb = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  out[o]     = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  out[o + 1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  out[o + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
}

export function oklabToLinear(L, a, b) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  ];
}
export function inGamut(v) {
  return v[0] >= -1e-4 && v[0] <= 1.0001 &&
         v[1] >= -1e-4 && v[1] <= 1.0001 &&
         v[2] >= -1e-4 && v[2] <= 1.0001;
}
export function oklabToRgb(L, a, b) {
  let lin = oklabToLinear(L, a, b);
  if (!inGamut(lin)) {
    let lo = 0, hi = 1;
    for (let it = 0; it < 14; it++) {
      const mid = (lo + hi) / 2;
      if (inGamut(oklabToLinear(L, a * mid, b * mid))) lo = mid; else hi = mid;
    }
    lin = oklabToLinear(L, a * lo, b * lo);
  }
  return [
    Math.round(clamp01(linearToSrgb(clamp01(lin[0]))) * 255),
    Math.round(clamp01(linearToSrgb(clamp01(lin[1]))) * 255),
    Math.round(clamp01(linearToSrgb(clamp01(lin[2]))) * 255)
  ];
}

// Робастная оценка фона: 1px рамка кадра → гистограмма OKLab 8×8×8 →
// отбираем кластеры с долей ≥ minShare и встречающиеся на ≥ minSides сторонах,
// близкие (≤ mergeDE) сливаем. Возвращает несколько seed-цветов (небо + море и т.п.)
// и их взвешенное среднее main.
// Дополнительные seed-кластеры берём только из того же цветового семейства, что и
// доминирующий (близкие по насыщенности и оттенку): иначе объект, обрезанный рамкой
// (футболка, плечи, виолончель), попадает в seed-цвета и целиком уходит в фон.
export function estimateBgSeeds(data, lab, W, H, opts = {}) {
  const {
    minShare = 0.10, minSides = 2, mergeDE = 8, maxSeeds = 4,
    seedChromaTol = 0.035, seedHueTol = 55
  } = opts;
  const B = 8, NB = B * B * B;
  const counts = new Uint32Array(NB);
  const sL = new Float64Array(NB), sA = new Float64Array(NB), sB = new Float64Array(NB);
  const sideMask = new Uint8Array(NB);
  let total = 0;

  const add = (i, sideBit) => {
    const o = i * 4;
    if (data[o + 3] < 128) return;
    const p = i * 3;
    const L = lab[p], a = lab[p + 1], b = lab[p + 2];
    const iL = Math.min(B - 1, Math.max(0, Math.floor(L * B)));
    const iA = Math.min(B - 1, Math.max(0, Math.floor((a + 0.4) / 0.8 * B)));
    const iB = Math.min(B - 1, Math.max(0, Math.floor((b + 0.4) / 0.8 * B)));
    const key = (iL << 6) | (iA << 3) | iB;
    counts[key]++;
    sL[key] += L; sA[key] += a; sB[key] += b;
    sideMask[key] |= sideBit;
    total++;
  };
  for (let x = 0; x < W; x++) { add(x, 1); add((H - 1) * W + x, 2); }
  for (let y = 1; y < H - 1; y++) { add(y * W, 4); add(y * W + W - 1, 8); }

  if (!total) return { seeds: [], main: { L: 0.9, a: 0, b: 0 } };

  const popcount = m => ((m & 1) ? 1 : 0) + ((m & 2) ? 1 : 0) + ((m & 4) ? 1 : 0) + ((m & 8) ? 1 : 0);

  const cand = [];
  for (let k = 0; k < NB; k++) {
    const c = counts[k];
    if (!c) continue;
    if (c / total < minShare * 0.5) continue;
    cand.push({ L: sL[k] / c, a: sA[k] / c, b: sB[k] / c, w: c, sides: popcount(sideMask[k]) });
  }
  cand.sort((p, q) => q.w - p.w);

  const seeds = [];
  for (const c of cand) {
    let merged = false;
    for (const s of seeds) {
      const d0 = c.L - s.L, d1 = c.a - s.a, d2 = c.b - s.b;
      if (Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2) * 100 <= mergeDE) {
        const w = s.w + c.w;
        s.L = (s.L * s.w + c.L * c.w) / w;
        s.a = (s.a * s.w + c.a * c.w) / w;
        s.b = (s.b * s.w + c.b * c.w) / w;
        s.w = w;
        if (c.sides > s.sides) s.sides = c.sides;
        merged = true;
        break;
      }
    }
    if (!merged) seeds.push({ L: c.L, a: c.a, b: c.b, w: c.w, sides: c.sides });
  }

  let kept = seeds.filter(s => s.w / total >= minShare && s.sides >= minSides);
  if (!kept.length) kept = seeds.slice(0, 1);
  kept.sort((p, q) => q.w - p.w);
  // совместимость с доминирующим фоном: та же насыщенность и (если цвет заметный) тот же оттенок
  if (kept.length > 1) {
    const primary = kept[0];
    const c0 = Math.hypot(primary.a, primary.b);
    const h0 = Math.atan2(primary.b, primary.a);
    kept = kept.filter((s, i) => {
      if (i === 0) return true;
      const c1 = Math.hypot(s.a, s.b);
      if (Math.abs(c1 - c0) > seedChromaTol) return false;
      if (c0 > 0.025 && c1 > 0.025) {
        let dh = Math.abs(h0 - Math.atan2(s.b, s.a));
        if (dh > Math.PI) dh = 2 * Math.PI - dh;
        if (dh * 180 / Math.PI > seedHueTol) return false;
      }
      return true;
    });
  }
  kept = kept.slice(0, maxSeeds);

  let sw = 0, sLt = 0, sAt = 0, sBt = 0;
  for (const s of kept) { sw += s.w; sLt += s.L * s.w; sAt += s.a * s.w; sBt += s.b * s.w; }
  const main = sw > 0
    ? { L: sLt / sw, a: sAt / sw, b: sBt / sw }
    : { L: 0.9, a: 0, b: 0 };

  return {
    seeds: kept.map(s => ({ L: s.L, a: s.a, b: s.b, share: s.w / total })),
    main
  };
}

// Совместимость со старым вызовом
export function estimateBgColor(data, lab, W, H) {
  return estimateBgSeeds(data, lab, W, H).main;
}
