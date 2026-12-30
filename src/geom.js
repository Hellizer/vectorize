// 1D квадратичный дистанционный трансформ (Felzenszwalb & Huttenlocher)
export function dt1d(src, n, dst, z, v) {
  let first = 0;
  while (first < n && src[first] === Infinity) first++;
  if (first === n) {
    dst.fill(Infinity, 0, n);
    return;
  }
  let k = 0;
  v[0] = first; z[0] = -Infinity; z[1] = Infinity;
  for (let q = first + 1; q < n; q++) {
    if (src[q] === Infinity) continue;
    let s = (src[q] + q * q - (src[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (src[q] + q * q - (src[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const d = q - v[k];
    dst[q] = d * d + src[v[k]];
  }
}

// Точное EDT: 0 у целевых пикселей, Infinity у остальных. Результат пишется в f.
export function edt(f, W, H) {
  const z = new Float64Array(Math.max(W, H) + 1);
  const v = new Int32Array(Math.max(W, H) + 1);
  const tmp = new Float64Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    dt1d(f.subarray(row, row + W), W, tmp.subarray(row, row + W), z, v);
  }
  const col = new Float64Array(H), out = new Float64Array(H);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) col[y] = tmp[y * W + x];
    dt1d(col, H, out, z, v);
    for (let y = 0; y < H; y++) f[y * W + x] = out[y];
  }
  return f;
}

// Знаковое поле: >0 внутри объекта, <0 снаружи. Модуль — расстояние
// до центра ближайшего пикселя другого класса или Infinity, если их нет.
export function sdfField(mask, W, H) {
  const fIn = new Float64Array(W * H), fOut = new Float64Array(W * H);
  for (let i = 0; i < W * H; i++) {
    if (mask[i]) { fIn[i] = 0; fOut[i] = Infinity; }
    else         { fIn[i] = Infinity; fOut[i] = 0; }
  }
  const dIn = edt(fIn, W, H);   // квадрат расстояния до объекта
  const dOut = edt(fOut, W, H); // квадрат расстояния до фона
  const g = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) g[i] = Math.sqrt(dOut[i]) - Math.sqrt(dIn[i]);
  return g;
}
