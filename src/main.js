import { rgbToOklab, estimateBgColor, estimateBgSeeds} from './color.js';
import { computeBg } from './bg.js';
import { extractLineart, skeletonToStrokes, thinZhangSuen } from './lineart.js';
import { chamferDist } from './filters.js';
import { binaryDilate } from './cleanup.js';
import { buildRegions } from './regions.js';
import { buildGraph } from './graph.js';
import { buildStage1Mask, S1 } from './mask.js';
import { buildLayerVector, makeLayerSvg } from './layers.js';

const $ = id => document.getElementById(id);
const state = { img: null, fileName: 'image', last: null };
let runTimer = null;

function setStatus(t) { $('status').textContent = t; }
function paint() { return new Promise(r => requestAnimationFrame(() => setTimeout(r, 0))); }

function syncLabels() {
  $('bgtolv').textContent = (+$('bgtol').value).toFixed(1);
  $('bgrimv').textContent = $('bgrim').value;
  $('lineRv').textContent = $('lineR').value;
  $('lineTv').textContent = (+$('lineT').value).toFixed(3);
  $('smoothLv').textContent = (+$('smoothL').value).toFixed(2);
  $('outerLv').textContent = (+$('outerL').value).toFixed(2);
  $('outerWv').textContent = $('outerW').value;
  $('maxWv').textContent = (+$('maxW').value).toFixed(1);
  $('lineMinv').textContent = $('lineMin').value;
  $('lightTv').textContent = (+$('lightT').value).toFixed(2);
  $('epsLv').textContent = (+$('epsL').value).toFixed(1);
  $('cornerLv').textContent = $('cornerL').value + '°';
  $('regEpochsv').textContent = $('regEpochs').value;
  $('regCleanv').textContent = $('regClean').value;
  $('regMinAreav').textContent = (+$('regMinArea').value).toFixed(3) + '%';
  $('regTolv').textContent = (+$('regTol').value).toFixed(1);
  $('regSimv').textContent = (+$('regSim').value).toFixed(1);
  $('s1_valleyv').textContent = (+$('s1_valley').value).toFixed(2);
  $('s1_deltav').textContent = (+$('s1_delta').value).toFixed(0);
  $('s1_pocketv').textContent = (+$('s1_pocket').value).toFixed(0);
  const auto = $('regKauto').checked;
  $('regK').disabled = auto;
  $('regKv').textContent = auto ? 'авто' : $('regK').value;
}

function scheduleRun() { clearTimeout(runTimer); runTimer = setTimeout(() => runPipeline(), 150); }

function putImage(id, W, H, imgData) {
  const c = $(id); c.width = W; c.height = H; c.getContext('2d').putImageData(imgData, 0, 0);
}

function makeMaskImage(W, H, mask) {
  const out = new ImageData(W, H), d = out.data;
  for (let i = 0; i < W * H; i++) {
    const v = mask[i] ? 255 : 0, o = i * 4;
    d[o] = v; d[o + 1] = v; d[o + 2] = v; d[o + 3] = 255;
  }
  return out;
}

function makeCombinedMaskImage(W, H, la, contourMask) {
  const out = new ImageData(W, H), d = out.data;
  for (let i = 0; i < W * H; i++) {
    let r = 0, g = 0, b = 0;
    if (la.valleyMask[i]) { r = 235; g = 235; b = 235; }
    if (la.outerBand[i]) { r = 255; g = 210; b = 50; }
    if (la.lightMask[i]) { r = 70; g = 220; b = 255; }
    if (contourMask && contourMask[i] && !la.valleyMask[i] && !la.outerBand[i]) { r = 0; g = 255; b = 120; }
    const o = i * 4;
    d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = 255;
  }
  return out;
}

function makeValleyImage(W, H, valley, valleyT) {
  const out = new ImageData(W, H), d = out.data;
  const ref = Math.max(1e-6, valleyT * 2.5);
  for (let i = 0; i < W * H; i++) {
    let v = valley[i] / ref; if (v > 1) v = 1; v = Math.pow(v, 0.7);
    const c = Math.round(v * 255), o = i * 4;
    d[o] = c; d[o + 1] = c; d[o + 2] = c; d[o + 3] = 255;
  }
  return out;
}

function hashRegionColors(R) {
  const rgb = new Uint8Array(R * 3);
  for (let r = 0; r < R; r++) {
    let h = Math.imul(r + 1, 2654435761) >>> 0;
    const hue = (h % 360) / 360;
    const sat = 0.55 + ((h >>> 9) % 30) / 100;
    const lig = 0.45 + ((h >>> 17) % 25) / 100;
    const q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat;
    const p = 2 * lig - q;
    const hue2 = t => {
      if (t < 0) t += 1; if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    rgb[r * 3] = Math.round(hue2(hue + 1 / 3) * 255);
    rgb[r * 3 + 1] = Math.round(hue2(hue) * 255);
    rgb[r * 3 + 2] = Math.round(hue2(hue - 1 / 3) * 255);
  }
  return rgb;
}

function renderRegionMap(W, H, reg) {
  const out = new ImageData(W, H), d = out.data;
  const { comp, R } = reg;
  const hc = hashRegionColors(R);
  for (let i = 0; i < W * H; i++) {
    const c = comp[i], o = i * 4;
    if (c < 0) { d[o + 3] = 0; continue; }
    const p = c * 3;
    d[o] = hc[p]; d[o + 1] = hc[p + 1]; d[o + 2] = hc[p + 2]; d[o + 3] = 255;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, c = comp[i];
    if (c < 0) continue;
    let edge = false;
    if (x > 0 && comp[i - 1] !== c) edge = true;
    else if (x < W - 1 && comp[i + 1] !== c) edge = true;
    else if (y > 0 && comp[i - W] !== c) edge = true;
    else if (y < H - 1 && comp[i + W] !== c) edge = true;
    if (edge) {
      const o = i * 4;
      d[o] = Math.round(d[o] * 0.35);
      d[o + 1] = Math.round(d[o + 1] * 0.35);
      d[o + 2] = Math.round(d[o + 2] * 0.35);
    }
  }
  return out;
}

function renderStage1(W, H, reg, stage1) {
  const out = new ImageData(W, H), d = out.data;
  // POCKET (замкнутые просветы фона) показываем тем же цветом, что и BG:
  // и то и другое — фон, который убирается; OBJECT — всё, что остаётся
  const colors = [
    [90, 90, 90],    // BG
    [90, 90, 90],    // POCKET
    [60, 140, 200]   // OBJECT
  ];
  const objM = stage1.objectMask, bgM = stage1.bgMask, pkM = stage1.pocketMask;
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    if (objM[i]) { d[o] = 60; d[o + 1] = 140; d[o + 2] = 200; d[o + 3] = 255; }
    else if (bgM[i] || pkM[i]) { d[o] = 90; d[o + 1] = 90; d[o + 2] = 90; d[o + 3] = 255; }
    else { d[o + 3] = 0; }
  }
  for (let i = 0; i < W * H; i++) {
    if (stage1.contourMask[i]) {
      const o = i * 4;
      d[o] = 255; d[o + 1] = 255; d[o + 2] = 255;
    }
  }
  return out;
}

function renderRegionClasses(W, H, reg, graph) {
  const out = new ImageData(W, H), d = out.data;
  const colors = [
    [90, 90, 90],    // BG
    [130, 80, 160],  // SHADOW
    [60, 140, 200],  // FG
    [230, 150, 40]   // DETAIL
  ];
  const { comp } = reg;
  for (let i = 0; i < W * H; i++) {
    const c = comp[i], o = i * 4;
    if (c < 0) { d[o + 3] = 0; continue; }
    const cl = graph.regionClass[c];
    const col = colors[cl] || [0, 0, 0];
    d[o] = col[0]; d[o + 1] = col[1]; d[o + 2] = col[2]; d[o + 3] = 255;
  }
  return out;
}

function renderPalette(pal, objectOnly) {
  const box = $('palette');
  box.innerHTML = '';
  box.className = 'palette' + (pal.topo === 'grid' ? ' grid' : '');
  if (pal.topo === 'grid') box.style.gridTemplateColumns = `repeat(${pal.cols}, 22px)`;
  else box.style.gridTemplateColumns = '';
  for (let c = 0; c < pal.nodeCount; c++) {
    const o = c * 3;
    const sw = document.createElement('div');
    sw.className = 'swatch' + (pal.palArea[c] === 0 ? ' dead' : '');
    sw.style.background = `rgb(${pal.palRgb[o]},${pal.palRgb[o + 1]},${pal.palRgb[o + 2]})`;
    sw.title = `#${c} · ${Math.round(pal.palArea[c])} px`;
    box.appendChild(sw);
  }
  $('palTitle').textContent = `ПАЛИТРА${objectOnly ? ' (по объекту)' : ''} · K=${pal.nodeCount} · ${pal.topo.toUpperCase()}`;
}

const LINE_CLASS_COLORS = {
  outer: '#e53935',
  contour: '#00e676',
  internal: '#222222',
  detail: '#ff9800',
  noise: '#888888',
  unknown: '#666666'
};

function drawVectorPanel(canvasId, W, H, darkPaths, darkClasses, lightPaths, lightColor) {
  const c = $(canvasId);
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#6f7378';
  ctx.fillRect(0, 0, W, H);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (let i = 0; i < darkPaths.length; i++) {
    const p = darkPaths[i];
    const cl = darkClasses ? darkClasses[i] : 'internal';
    ctx.strokeStyle = LINE_CLASS_COLORS[cl] || LINE_CLASS_COLORS.internal;
    ctx.lineWidth = Math.max(1, p.width);
    ctx.stroke(new Path2D(p.d));
  }
  if (lightPaths && lightPaths.length) {
    ctx.strokeStyle = lightColor;
    for (const p of lightPaths) {
      ctx.lineWidth = Math.max(1, p.width);
      ctx.stroke(new Path2D(p.d));
    }
  }
}

function drawOverlayPanel(canvasId, W, H, origData, darkPaths, darkClasses, lightPaths) {
  const c = $(canvasId);
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const tmp = document.createElement('canvas');
  tmp.width = W; tmp.height = H;
  tmp.getContext('2d').putImageData(origData, 0, 0);
  ctx.fillStyle = '#1e1e1e';
  ctx.fillRect(0, 0, W, H);
  ctx.globalAlpha = 0.55;
  ctx.drawImage(tmp, 0, 0);
  ctx.globalAlpha = 1;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (let i = 0; i < darkPaths.length; i++) {
    const p = darkPaths[i];
    const cl = darkClasses ? darkClasses[i] : 'internal';
    ctx.strokeStyle = LINE_CLASS_COLORS[cl] || LINE_CLASS_COLORS.internal;
    ctx.lineWidth = Math.max(1.2, p.width * 0.75);
    ctx.stroke(new Path2D(p.d));
  }
  ctx.strokeStyle = '#22d3ee';
  for (const p of lightPaths) {
    ctx.lineWidth = Math.max(1.2, p.width * 0.75);
    ctx.stroke(new Path2D(p.d));
  }
}

function drawLayerPanel(canvasId, vec) {
  const c = $(canvasId);
  c.width = vec.W; c.height = vec.H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#e8e8e8';
  ctx.fillRect(0, 0, vec.W, vec.H);
  ctx.fillStyle = `rgb(${vec.lineRgb[0]},${vec.lineRgb[1]},${vec.lineRgb[2]})`;
  if (vec.underlay.d) ctx.fill(new Path2D(vec.underlay.d), 'evenodd');
  for (const l of vec.layers) {
    ctx.fillStyle = `rgb(${l.rgb[0]},${l.rgb[1]},${l.rgb[2]})`;
    ctx.fill(new Path2D(l.d), 'evenodd');
  }
}

function drawSkelPanel(canvasId, W, H, fg, la) {
  const c = $(canvasId);
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const bg = ctx.createImageData(W, H), d = bg.data;
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    const v = fg[i] ? 55 : 16;
    d[o] = v; d[o + 1] = v; d[o + 2] = v; d[o + 3] = 255;
  }
  ctx.putImageData(bg, 0, 0);
  ctx.fillStyle = '#ff8a3d';
  for (let i = 0; i < W * H; i++) if (la.skel[i]) {
    const x = i % W, y = (i / W) | 0;
    ctx.fillRect(x, y, 2, 2);
  }
  if (la.lightSkel) {
    ctx.fillStyle = '#38d6ff';
    for (let i = 0; i < W * H; i++) if (la.lightSkel[i]) {
      const x = i % W, y = (i / W) | 0;
      ctx.fillRect(x, y, 2, 2);
    }
  }
}

function makeLineSvg(W, H, darkPaths, darkClasses, lightPaths, lightColor) {
  const groups = { outer: [], contour: [], internal: [], detail: [], noise: [], unknown: [] };
  for (let i = 0; i < darkPaths.length; i++) {
    const cl = darkClasses && darkClasses[i] ? darkClasses[i] : 'internal';
    (groups[cl] || groups.internal).push(darkPaths[i]);
  }
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`];
  for (const cl of ['outer', 'contour', 'internal', 'detail', 'noise', 'unknown']) {
    const arr = groups[cl];
    if (!arr.length) continue;
    parts.push(`<g id="lines-${cl}" fill="none" stroke="${LINE_CLASS_COLORS[cl]}" stroke-linecap="round" stroke-linejoin="round">`);
    for (const p of arr) parts.push(`<path d="${p.d}" stroke-width="${p.width.toFixed(2)}"/>`);
    parts.push('</g>');
  }
  if (lightPaths && lightPaths.length) {
    parts.push(`<g id="lines-light" fill="none" stroke="${lightColor}" stroke-linecap="round" stroke-linejoin="round">`);
    for (const p of lightPaths) parts.push(`<path d="${p.d}" stroke-width="${p.width.toFixed(2)}"/>`);
    parts.push('</g>');
  }
  parts.push('</svg>');
  return parts.join('\n');
}

function computeLightColor(data, L, la, W, H) {
  const N = W * H;
  const lightPix = [];
  for (let i = 0; i < N; i++) if (la.lightRaw && la.lightRaw[i]) lightPix.push(i);
  lightPix.sort((a, b) => L[b] - L[a]);
  let lr = 245, lg = 245, lb = 245;
  if (lightPix.length) {
    const take = Math.max(1, Math.floor(lightPix.length * 0.5));
    let sr = 0, sg = 0, sb = 0;
    for (let k = 0; k < take; k++) {
      const o = lightPix[k] * 4;
      sr += data[o]; sg += data[o + 1]; sb += data[o + 2];
    }
    lr = Math.round(sr / take); lg = Math.round(sg / take); lb = Math.round(sb / take);
  }
  return `rgb(${lr},${lg},${lb})`;
}

function download(name, href) {
  const a = document.createElement('a'); a.download = name; a.href = href; a.click();
}

function loadFile(file) {
  const img = new Image();
  img.onload = () => {
    state.img = img;
    state.fileName = file.name.replace(/\.[^.]+$/, '') || 'image';
    runPipeline();
  };
  img.src = URL.createObjectURL(file);
}

async function runPipeline() {
  if (!state.img) return;
  setStatus('Считаю…');
  await paint();
  const t0 = performance.now();

  const img = state.img;
  const maxDim = parseInt($('maxdim').value, 10);
  const scale = maxDim > 0 ? Math.min(1, maxDim / Math.max(img.width, img.height)) : 1;
  const W = Math.max(1, Math.round(img.width * scale));
  const H = Math.max(1, Math.round(img.height * scale));

  const off = document.createElement('canvas');
  off.width = W; off.height = H;
  const octx = off.getContext('2d');
  octx.drawImage(img, 0, 0, W, H);
  const origData = octx.getImageData(0, 0, W, H);
  putImage('orig', W, H, origData);

  const N = W * H;
  const data = origData.data;
  const lab = new Float32Array(N * 3), L = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const o = i * 4;
    rgbToOklab(data[o], data[o + 1], data[o + 2], lab, i * 3);
    L[i] = lab[i * 3];
  }

  // робастная оценка цвета фона по 1px рамке (softmax по корзинам)
  const bgSeedsInfo = estimateBgSeeds(data, lab, W, H);

  const regOpts = {
    method: $('regMethod').value,
    kAuto: $('regKauto').checked,
    K: parseInt($('regK').value, 10),
    epochs: parseInt($('regEpochs').value, 10),
    target: 1.6,
    minAreaPct: parseFloat($('regMinArea').value),
    tol: parseFloat($('regTol').value),
    sim: parseFloat($('regSim').value),
    cleanIters: parseInt($('regClean').value, 10),
    seed: 1
  };
  const tReg = performance.now();
  const reg = buildRegions({ data, lab, W, H, opts: regOpts });
  const regMs = performance.now() - tReg;
  let regS2 = reg, regS2Ms = 0;

  let bg0 = new Uint8Array(N), bgInfo0 = null;
  if ($('removeBg').checked) {
    const res = computeBg(data, lab, W, H, {
      tol: parseFloat($('bgtol').value),
      rim: parseInt($('bgrim').value, 10),
      shadowFlood: $('shadowFlood').checked
    });
    bg0 = res.bg; bgInfo0 = res.info;
  }

  const fg0 = new Uint8Array(N);
  let fgCount0 = 0, hasTransparent = false, bgAny0 = false;
  for (let i = 0; i < N; i++) {
    const a = data[i * 4 + 3];
    if (a < 128) hasTransparent = true;
    if (bg0[i]) bgAny0 = true;
    if (a >= 128 && !bg0[i]) { fg0[i] = 1; fgCount0++; }
  }

  const runExtract = (fg, bg, bgAny) => extractLineart({
    fg, bg, lab, L, W, H,
    smoothL: parseFloat($('smoothL').value),
    outerEnabled: bgAny || hasTransparent,
    r: parseInt($('lineR').value, 10),
    valleyT: parseFloat($('lineT').value),
    outerL: parseFloat($('outerL').value),
    outerW: parseFloat($('outerW').value),
    maxW: parseFloat($('maxW').value),
    minLen: parseInt($('lineMin').value, 10),
    minDim: 10,
    pruneSpur: 6,
    lightOn: $('lightOn').checked,
    lightT: parseFloat($('lightT').value),
    lightMaxW: 4.5,
    lightMinLen: 10,
    lightMinDim: 10
  });

  let fg = fg0, bg = bg0, bgInfo = bgInfo0, fgCount = fgCount0;
  let la, stage1 = null;
  const useStage1 = $('useGraphSil').checked;

  if (useStage1) {
    // проход 1: lineart по flood-фону + граф классов регионов (с робастным bgEst)
    const la0 = runExtract(fg0, bg0, bgAny0);
    const graph0 = buildGraph({
      reg, la: la0, darkPaths: [], fg: fg0, bg: bg0, W, H, lab, L, data,
      opts: { iterations: 8, seedTol: 12, bgInfo: bgSeedsInfo }
    });
    // этап 1 на основе классов регионов: BG + существенный SHADOW → фон; замкнутые → POCKET
    stage1 = buildStage1Mask({
      reg, graph: graph0, valleyMask: la0.valleyMask, W, H,
      bgSeeds: bgSeedsInfo.seeds, bgLab: bgSeedsInfo.main,
      bg0, lab, L, data,
      opts: {
        shadowBgShare: parseFloat($('s1_valley').value),
        shadowValleyMax: 0.5,
        pocketContrast: parseFloat($('s1_delta').value),
        pocketTol: parseFloat($('s1_pocket').value)
      }
    });
    fg = stage1.objectMask;
    bg = new Uint8Array(N);
    let bgAny1 = false, fgCount1 = 0;
    for (let i = 0; i < N; i++) {
      if (!fg[i]) { bg[i] = 1; bgAny1 = true; } else fgCount1++;
    }
    la = runExtract(fg, bg, bgAny1);
    fgCount = fgCount1;
    bgInfo = { ...(bgInfo0 || { eaten: 0, edgeShare: 1 }), bgFrac: 1 - fgCount1 / N, fromGraph: true, pockets: stage1.stats.pockets };
    putImage('stage1', W, H, renderStage1(W, H, reg, stage1));

    // ПРОХОД 2: SOM с тем же K по одному объекту (фон исключён из гистограммы).
    // На этапе 1 палитра тратилась на фон и его градиенты; теперь те же K цветов
    // уходят на детали объекта, поэтому внутренние классы и плашки точнее.
    const tReg2 = performance.now();
    regS2 = buildRegions({
      data, lab, W, H, mask: fg,
      opts: { ...regOpts, kAuto: false, K: Math.max(2, reg.palette.nodeCount) }
    });
    regS2Ms = performance.now() - tReg2;
    putImage('platesReg', W, H, renderRegionMap(W, H, regS2));
    renderPalette(regS2.palette, true);
  } else {
    la = runExtract(fg0, bg0, bgAny0);
    putImage('platesReg', W, H, renderRegionMap(W, H, reg));
    renderPalette(reg.palette, false);
  }

  const eps = parseFloat($('epsL').value);
  const cornerDeg = parseFloat($('cornerL').value);

  const darkPaths = skeletonToStrokes(la.skel, la.distRaw, W, H, {
    eps, cornerDeg,
    minLen: parseInt($('lineMin').value, 10),
    maxWidth: parseFloat($('maxW').value),
    maxTurnDeg: 55
  });
  const lightPaths = la.lightSkel
    ? skeletonToStrokes(la.lightSkel, la.lightDist, W, H, {
        eps, cornerDeg: Math.min(110, cornerDeg + 10),
        minLen: parseInt($('lineMin').value, 10),
        maxWidth: 5.0,
        maxTurnDeg: 65
      })
    : [];

  // этап 2: граф внутренних классов (по объекту; регионы — из прохода 2, если этап 1 включён)
  const tGraph = performance.now();
  const graph = buildGraph({
    reg: regS2, la, darkPaths, fg, bg, W, H, lab, L, data,
    opts: { iterations: 8, seedTol: 12, bgInfo: bgSeedsInfo }
  });
  const graphMs = performance.now() - tGraph;

  // слойная векторизация: подложка цвета lineart + цветовые слои (замкнутые полигоны)
  const layersVec = buildLayerVector({
    data, lab, L, W, H, fg, la,
    opts: { K: 64, mergeDE: 5, minArea: 40, minCel: 20, simplifyEps: 2.0, underlayEps: 1.5 }
  });

  // контур силуэта из этапа 1, с дедупликацией против valley-скелета
  let contourPaths = [];
  if (stage1) {
    const skelDil = binaryDilate(la.skel, W, H, 3);
    const contourOnly = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      if (stage1.contourMask[i] && !skelDil[i] && !la.outerBand[i]) contourOnly[i] = 1;
    }
    const contourSkel = thinZhangSuen(contourOnly, W, H);
    const distContour = chamferDist(contourOnly, W, H);
    contourPaths = skeletonToStrokes(contourSkel, distContour, W, H, {
      eps, cornerDeg,
      minLen: Math.max(6, parseInt($('lineMin').value, 10)),
      maxWidth: 3.5,
      maxTurnDeg: 70
    });
  }

  const allDarkPaths = darkPaths.concat(contourPaths);
  const allClasses = graph.lineClasses.concat(new Array(contourPaths.length).fill('contour'));

  putImage('matte', W, H, makeMaskImage(W, H, fg));
  putImage('valley', W, H, makeValleyImage(W, H, la.valley, parseFloat($('lineT').value)));
  putImage('mask', W, H, makeCombinedMaskImage(W, H, la, stage1 ? stage1.contourMask : null));
  putImage('regionClasses', W, H, renderRegionClasses(W, H, regS2, graph));
  drawSkelPanel('skel', W, H, fg, la);

  const lightColor = computeLightColor(data, L, la, W, H);
  drawVectorPanel('vector', W, H, allDarkPaths, allClasses, lightPaths, lightColor);
  drawOverlayPanel('overlay', W, H, origData, allDarkPaths, allClasses, lightPaths);
  drawLayerPanel('layersVec', layersVec);

  const classPct = graph.classPix.map(v => (v / N * 100).toFixed(1) + '%');
  const lc = graph.lineClassCounts;
  const s1Text = stage1
    ? `этап 1: OBJECT ${(stage1.stats.objectPx / N * 100).toFixed(1)}% · BG ${(stage1.stats.bgPx / N * 100).toFixed(1)}% · POCKET ${stage1.stats.pockets} (${stage1.stats.pocketPx} px) · contour ${stage1.stats.contourPx} px`
    : 'этап 1 выключен (flood)';

  const regTime = (regMs + regS2Ms) / 1000;
  const passNote = stage1
    ? ` · пасс 1 по кадру: ${reg.R} рег./${regMs.toFixed(0)} мс · пасс 2 по объекту: ${regS2Ms.toFixed(0)} мс`
    : '';
  $('stats').innerHTML =
    `<b>${W}×${H}</b> · ${s1Text}<br>` +
    `регионы: <b>${regS2.R}</b> · K=${regS2.palette.nodeCount} ${regS2.palette.topo.toUpperCase()} · слито ${regS2.merged} · ${regTime.toFixed(2)} с${passNote}<br>` +
    `этап 2 (граф по объекту): BG ${classPct[0]} · SHADOW ${classPct[1]} · FG ${classPct[2]} · DETAIL ${classPct[3]} · рёбер ${graph.stats.edges} · ${(graphMs / 1000).toFixed(2)} с<br>` +
    `штрихи: outer ${lc.outer} · contour <b>${contourPaths.length}</b> · internal ${lc.internal} · detail ${lc.detail} · noise ${lc.noise} · светлых ${lightPaths.length}<br>` +
    `слои: <b>${layersVec.layers.length}</b> (K=64, ≤8 т.: ${layersVec.stats.le8}, ≤16 т.: ${layersVec.stats.le16}, avg ${layersVec.stats.ptsAvg}, max ${layersVec.stats.ptsMax}) · подложка ${layersVec.underlay.loops} конт. (${layersVec.underlay.pts} т., rgb ${layersVec.lineRgb.join(',')}) · ${(layersVec.stats.ms / 1000).toFixed(2)} с<br>` +
    `время: ${((performance.now() - t0) / 1000).toFixed(2)} с`;

  state.last = { W, H, darkPaths: allDarkPaths, lineClasses: allClasses, lightPaths, lightColor, layersVec };
  setStatus('Готово.');
}

$('file').addEventListener('change', e => { const f = e.target.files[0]; if (f) loadFile(f); });
$('run').addEventListener('click', () => runPipeline());

const autoIds = [
  'maxdim', 'removeBg', 'shadowFlood', 'useGraphSil', 'bgtol', 'bgrim',
  'lineR', 'lineT', 'smoothL', 'outerL', 'outerW', 'maxW', 'lineMin',
  'lightOn', 'lightT', 'epsL', 'cornerL',
  'regMethod', 'regKauto', 'regK', 'regEpochs', 'regClean', 'regMinArea', 'regTol', 'regSim',
  's1_valley', 's1_delta', 's1_pocket'
];
for (const id of autoIds) {
  const el = $(id);
  el.addEventListener('input', () => { syncLabels(); scheduleRun(); });
  el.addEventListener('change', () => { syncLabels(); scheduleRun(); });
}

$('dlSvg').addEventListener('click', () => {
  const last = state.last; if (!last) return;
  const svg = makeLineSvg(last.W, last.H, last.darkPaths, last.lineClasses, last.lightPaths, last.lightColor);
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  download(`${state.fileName}_lines.svg`, url);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('dlLayers').addEventListener('click', () => {
  const last = state.last; if (!last || !last.layersVec) return;
  const svg = makeLayerSvg(last.layersVec);
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  download(`${state.fileName}_layers.svg`, url);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('dlPng').addEventListener('click', () => {
  const c = $('overlay'); if (!c.width) return;
  download(`${state.fileName}_lines_overlay.png`, c.toDataURL('image/png'));
});

const modal = $('modal'), modalCanvas = $('modalCanvas');
function openModal(src) {
  if (!src || !src.width) return;
  modalCanvas.width = src.width; modalCanvas.height = src.height;
  const ctx = modalCanvas.getContext('2d');
  ctx.clearRect(0, 0, modalCanvas.width, modalCanvas.height);
  ctx.drawImage(src, 0, 0);
  modal.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}
function closeModal() { modal.classList.add('hidden'); document.body.style.overflow = ''; }
document.querySelectorAll('.panel canvas').forEach(c => {
  c.addEventListener('click', e => { e.stopPropagation(); openModal(c); });
});
modal.addEventListener('click', e => { if (e.target !== modalCanvas) closeModal(); });
window.addEventListener('keydown', e => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeModal(); });

syncLabels();
