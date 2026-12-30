import { FC } from './config.js';

// точка — либо массив [x, y] (старая трассировка), либо объект {x, y} (субпиксель)
export const PX = p => Array.isArray(p) ? p[0] : p.x;
export const PY = p => Array.isArray(p) ? p[1] : p.y;

export function binaryErode(mask, W, H, r) {
  if (r <= 0) return mask;
  const inv = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) inv[i] = mask[i] ? 0 : 1;
  const d = binaryDilate(inv, W, H, r);
  const out = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) out[i] = d[i] ? 0 : 1;
  return out;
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

export function morphClose(mask, W, H, r) {
  return binaryErode(binaryDilate(mask, W, H, r), W, H, r);
}

export function loopArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    s += PX(a) * PY(b) - PX(b) * PY(a);
  }
  return s / 2;
}

export function loopPerimPts(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    s += Math.hypot(PX(a) - PX(b), PY(a) - PY(b));
  }
  return s;
}

// средняя ширина области = 2·площадь / периметр; игла → ширина → 0
export function isNeedle(l) {
  const P = loopPerimPts(l);
  if (P < (FC.needleMinLen ?? 50)) return false;          // мелочь не трогаем
  return 2 * Math.abs(loopArea(l)) / P < (FC.needleW ?? 1.5);
}
