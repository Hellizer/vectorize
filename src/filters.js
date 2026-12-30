export function maxFilter1D(src, dst, w, h, r) {
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = -Infinity;
    const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
    for (let xx = x0; xx <= x1; xx++) { const v = src[y * w + xx]; if (v > m) m = v; }
    tmp[y * w + x] = m;
  }
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) {
    let m = -Infinity;
    const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
    for (let yy = y0; yy <= y1; yy++) { const v = tmp[yy * w + x]; if (v > m) m = v; }
    dst[y * w + x] = m;
  }
}

export function minFilter1D(src, dst, w, h, r) {
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = Infinity;
    const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
    for (let xx = x0; xx <= x1; xx++) { const v = src[y * w + xx]; if (v < m) m = v; }
    tmp[y * w + x] = m;
  }
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) {
    let m = Infinity;
    const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
    for (let yy = y0; yy <= y1; yy++) { const v = tmp[yy * w + x]; if (v < m) m = v; }
    dst[y * w + x] = m;
  }
}

export function binaryDilate(mask, w, h, r) {
  if (r <= 0) return mask;
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
    for (let xx = x0; xx <= x1; xx++) if (mask[y * w + xx]) { v = 1; break; }
    tmp[y * w + x] = v;
  }
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) {
    let v = 0;
    const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
    for (let yy = y0; yy <= y1; yy++) if (tmp[yy * w + x]) { v = 1; break; }
    out[y * w + x] = v;
  }
  return out;
}

export function binaryErode(mask, w, h, r) {
  if (r <= 0) return mask;
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 1;
    const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
    for (let xx = x0; xx <= x1; xx++) if (!mask[y * w + xx]) { v = 0; break; }
    tmp[y * w + x] = v;
  }
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) {
    let v = 1;
    const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
    for (let yy = y0; yy <= y1; yy++) if (!tmp[yy * w + x]) { v = 0; break; }
    out[y * w + x] = v;
  }
  return out;
}

export function binaryClose(mask, w, h, r) {
  return binaryErode(binaryDilate(mask, w, h, r), w, h, r);
}

// distance transform: mask=1 -> distance to nearest 0 pixel.
// borderZero=true: считаем внешнюю рамку изображения нулём.
export function chamferDist(mask, w, h, borderZero = false) {
  const N = w * h, d = new Float32Array(N);
  for (let i = 0; i < N; i++) d[i] = mask[i] ? 1e6 : 0;
  const D1 = 1, D2 = 1.41421356;
  if (borderZero) {
    for (let x = 0; x < w; x++) {
      if (mask[x]) d[x] = 1;
      const b = (h - 1) * w + x;
      if (mask[b]) d[b] = 1;
    }
    for (let y = 1; y < h - 1; y++) {
      const l = y * w;
      if (mask[l]) d[l] = 1;
      if (mask[l + w - 1]) d[l + w - 1] = 1;
    }
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (d[i] === 0) continue;
    let m = d[i];
    if (x > 0 && d[i - 1] + D1 < m) m = d[i - 1] + D1;
    if (y > 0) {
      if (d[i - w] + D1 < m) m = d[i - w] + D1;
      if (x > 0 && d[i - w - 1] + D2 < m) m = d[i - w - 1] + D2;
      if (x < w - 1 && d[i - w + 1] + D2 < m) m = d[i - w + 1] + D2;
    }
    d[i] = m;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    if (d[i] === 0) continue;
    let m = d[i];
    if (x < w - 1 && d[i + 1] + D1 < m) m = d[i + 1] + D1;
    if (y < h - 1) {
      if (d[i + w] + D1 < m) m = d[i + w] + D1;
      if (x < w - 1 && d[i + w + 1] + D2 < m) m = d[i + w + 1] + D2;
      if (x > 0 && d[i + w - 1] + D2 < m) m = d[i + w - 1] + D2;
    }
    d[i] = m;
  }
  return d;
}

export function smoothLab(lab, W, H) {
  const N = W * H, w = W + 1;
  const S0 = new Float64Array(w * (H + 1));
  const S1 = new Float64Array(w * (H + 1));
  const S2 = new Float64Array(w * (H + 1));
  for (let y = 0; y < H; y++) {
    let r0 = 0, r1 = 0, r2 = 0;
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 3;
      r0 += lab[o]; r1 += lab[o + 1]; r2 += lab[o + 2];
      const q = (y + 1) * w + x + 1;
      S0[q] = S0[q - w] + r0;
      S1[q] = S1[q - w] + r1;
      S2[q] = S2[q - w] + r2;
    }
  }
  const sl = new Float32Array(N * 3);
  for (let y = 0; y < H; y++) {
    const y0 = y > 0 ? y - 1 : 0, y1 = y < H - 1 ? y + 1 : H - 1;
    for (let x = 0; x < W; x++) {
      const x0 = x > 0 ? x - 1 : 0, x1 = x < W - 1 ? x + 1 : W - 1;
      const a = y0 * w + x0, b = y0 * w + x1 + 1;
      const c = (y1 + 1) * w + x0, d = (y1 + 1) * w + x1 + 1;
      const inv = 1 / ((x1 - x0 + 1) * (y1 - y0 + 1));
      const o = (y * W + x) * 3;
      sl[o]     = (S0[d] - S0[b] - S0[c] + S0[a]) * inv;
      sl[o + 1] = (S1[d] - S1[b] - S1[c] + S1[a]) * inv;
      sl[o + 2] = (S2[d] - S2[b] - S2[c] + S2[a]) * inv;
    }
  }
  return sl;
}

export function gaussianBlur1D(src, dst, w, h, sigma) {
  if (sigma <= 0) { dst.set(src); return; }
  const r = Math.max(1, Math.ceil(3 * sigma));
  const kernel = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + r] = v; sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) {
        let xx = x + k;
        if (xx < 0) xx = 0; else if (xx >= w) xx = w - 1;
        acc += src[row + xx] * kernel[k + r];
      }
      tmp[row + x] = acc;
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) {
        let yy = y + k;
        if (yy < 0) yy = 0; else if (yy >= h) yy = h - 1;
        acc += tmp[yy * w + x] * kernel[k + r];
      }
      dst[row + x] = acc;
    }
  }
}
