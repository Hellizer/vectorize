// src/mask.js
// Этап 1.
// BG = пиксельный барьерный флуд от рамки по «фоновым» пикселям (семейство seed-цвета + тени
//      того же семейства; вверх по светлоте — только плавно, bgStepUp). Сквозь тёмную обводку
//      и контрастный край объекта флуд не проходит, поэтому белый объект на почти белом фоне
//      (00872/00877), попавший в один SOM-регион с фоном, остаётся OBJECT.
// POCKET = замкнутые компоненты фона (из регионового графа), до которых флуд не добрался:
//          цвет близок к seed-цветам рамки (в т.ч. по насыщенности и оттенку), далеки от OBJECT,
//          без valley внутри, с контрастной границей. Принимаются только настоящие просветы фона:
//          граница — преимущественно тёмная обводка, а сам просвет не тонкий блик
//          (блики цвета фона на объекте → OBJECT).
// OBJECT = всё остальное (внутренние тени/детали заливаются белым).
// contourMask = граница OBJECT ↔ (BG ∪ POCKET).

import { LABELS } from './graph.js';

export const S1 = { BG: 0, POCKET: 1, OBJECT: 2 };

export function buildStage1Mask({ reg, graph, valleyMask, W, H, bgSeeds, bgLab, bg0, lab, L, data, opts = {} }) {
  const {
    bgFamilyDE = 26,
    bgMaxDarker = 0.30,
    bgChromaTol = 0.035,
    bgHueTol = 55,
    bgStepUp = 0.012,
    bgLightDE = 5,
    shadowBgShare = 0.30,
    shadowValleyMax = 0.50,
    shadowBg0Share = 0.30,
    pocketMin = 20,
    pocketMaxFrac = 0.05,
    pocketContrast = 10,
    pocketValley = 0.20,
    pocketTol = 8,
    pocketMinObjectDE = 10,
    pocketValleyInsideMax = 0.02,
    pocketMaxLighter = 0.006,
    pocketMaxDarker = 0.08,
    pocketChromaTol = 0.025,
    pocketHueTol = 55,
    pocketDarkShare = 0.80,
    pocketDarkL = 0.35,
    pocketMinThickness = 8,
    shadowChromaTol = 0.035,
    shadowHueTol = 55,
    shadowMinChroma = 0.012,
    pocketPxChromaTol = 0.020,
    pocketRingMin = 20,
    pocketRingPadOut = 60,
    pocketRingPadIn = 4,
    pocketRingLighter = 0.030,
    pocketRingSoft = 0.012,
    pocketRingShadeStd = 0.070,
    pocketRingChroma = 0.015
  } = opts;

  const { comp, R, area, labMean } = reg;
  const N = W * H;
  const regionClass = graph.regionClass;

  // seeds для проверки цвета кармана: если не переданы — fallback на один bgLab
  const seeds = (bgSeeds && bgSeeds.length) ? bgSeeds : (bgLab ? [bgLab] : []);

  // Тот же ли цвет у региона, что у ближайшего seed-цвета фона: сравниваем не только ΔE,
  // но и насыщенность/оттенок. Серый поднос на жёлтом фоне или бежевая лапа на бирюзовом
  // близки по ΔE, но не являются фоном.
  const hueDiffDeg = (a1, b1, a2, b2) => {
    const h1 = Math.atan2(b1, a1), h2 = Math.atan2(b2, a2);
    let dh = Math.abs(h1 - h2) * 180 / Math.PI;
    if (dh > 180) dh = 360 - dh;
    return dh;
  };
  const inSeedFamily = (Lc, ac, bc, chromaTol, hueTol, minChroma) => {
    if (!seeds.length) return true;
    let best = null, bd = Infinity;
    for (const sd of seeds) {
      const de = Math.hypot(Lc - sd.L, ac - sd.a, bc - sd.b);
      if (de < bd) { bd = de; best = sd; }
    }
    const cc = Math.hypot(ac, bc), cs = Math.hypot(best.a, best.b);
    if (Math.abs(cc - cs) > chromaTol) return false;
    if (cs > 0.025 && cc > minChroma && hueDiffDeg(ac, bc, best.a, best.b) > hueTol) return false;
    return true;
  };

  const edgeMap = new Map();
  const perim = new Float32Array(R);
  const frameContact = new Int32Array(R);
  const valleyPix = new Float32Array(R);
  // сколько пикселей региона уже признаны фоном/тенью фона флудом computeBg (bg0):
  // настоящая падающая тень на земле туда попадает, серая деталь объекта — нет
  const bg0Pix = bg0 ? new Float32Array(R) : null;
  // попиксельные суммы Oklab и bbox по регионам — для проверок карманов по реальному
  // среднему цвету/разбросу (labMean регионов квантован палитрой SOM)
  const sumL = lab ? new Float64Array(R) : null;
  const sumA = lab ? new Float64Array(R) : null;
  const sumB = lab ? new Float64Array(R) : null;
  const sumL2 = lab ? new Float64Array(R) : null;
  const regX0 = new Int32Array(R).fill(W);
  const regY0 = new Int32Array(R).fill(H);
  const regX1 = new Int32Array(R).fill(-1);
  const regY1 = new Int32Array(R).fill(-1);

  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, c = comp[i];
    if (c < 0) continue;
    if (valleyMask[i]) valleyPix[c]++;
    if (bg0Pix && bg0[i]) bg0Pix[c]++;
    if (sumL) {
      const p = i * 3, lp = lab[p];
      sumL[c] += lp; sumA[c] += lab[p + 1]; sumB[c] += lab[p + 2]; sumL2[c] += lp * lp;
    }
    if (x < regX0[c]) regX0[c] = x;
    if (x > regX1[c]) regX1[c] = x;
    if (y < regY0[c]) regY0[c] = y;
    if (y > regY1[c]) regY1[c] = y;
    if (x === 0 || y === 0 || x === W - 1 || y === H - 1) frameContact[c]++;
    const check = j => {
      const c2 = comp[j];
      if (c2 < 0) { perim[c]++; return; }
      if (c2 === c) return;
      perim[c]++; perim[c2]++;
      const aa = c < c2 ? c : c2, bb = c < c2 ? c2 : c;
      const key = aa * R + bb;
      let e = edgeMap.get(key);
      if (!e) { e = { a: aa, b: bb, len: 0, valleySum: 0 }; edgeMap.set(key, e); }
      e.len++;
      if (valleyMask[i] || valleyMask[j]) e.valleySum++;
    };
    if (x < W - 1) check(i + 1);
    if (y < H - 1) check(i + W);
  }

  const neigh = Array.from({ length: R }, () => []);
  for (const e of edgeMap.values()) { neigh[e.a].push(e); neigh[e.b].push(e); }

  // 1) frame-connected BG: BG-регионы с контактом рамки + BFS по BG-соседям
  const isBg = new Uint8Array(R);
  const queue = [];
  for (let r = 0; r < R; r++) {
    if (regionClass[r] === LABELS.BG && frameContact[r] > 0) { isBg[r] = 1; queue.push(r); }
  }
  let qh = 0;
  while (qh < queue.length) {
    const r = queue[qh++];
    for (const e of neigh[r]) {
      const nb = e.a === r ? e.b : e.a;
      if (!isBg[nb] && regionClass[nb] === LABELS.BG) { isBg[nb] = 1; queue.push(nb); }
    }
  }

  // 2) SHADOW, существенно связанный с frame-connected BG
  for (let iter = 0; iter < 10; iter++) {
    let changed = false;
    for (let r = 0; r < R; r++) {
      if (regionClass[r] !== LABELS.SHADOW || isBg[r]) continue;
      // тень фона должна быть того же цветового семейства, что и фон,
      // ЛИБО это падающая тень, которую уже распознал shadowFlood (bg0):
      // затемнение фона может уводить оттенок (бульдог: бирюзовый фон → тёплая тень),
      // но серая деталь объекта в bg0 не попадает
      const oc = r * 3;
      const sameFamily = inSeedFamily(labMean[oc], labMean[oc + 1], labMean[oc + 2], shadowChromaTol, shadowHueTol, shadowMinChroma);
      const castShadow = bg0Pix ? (bg0Pix[r] / Math.max(1, area[r])) >= shadowBg0Share : false;
      if (!sameFamily && !castShadow) continue;
      const per = Math.max(1, perim[r]);
      let bgLen = 0, valleySum = 0;
      for (const e of neigh[r]) {
        const nb = e.a === r ? e.b : e.a;
        if (isBg[nb]) { bgLen += e.len; valleySum += e.valleySum; }
      }
      if (bgLen === 0) continue;
      const share = bgLen / per;
      const valleyFrac = valleySum / bgLen;
      if (share >= shadowBgShare && valleyFrac <= shadowValleyMax) {
        isBg[r] = 1;
        changed = true;
      }
    }
    if (!changed) break;
  }

  // 3) компоненты фона → BG (касается рамки) / POCKET / OBJECT
  // Кандидаты в фон — ВСЕ BG-регионы, включая замкнутые (острова фона, не связанные с рамкой),
  // плюс SHADOW, привязанные к рамке на шаге 2. Раньше обход шёл только по isBg (то есть
  // по компоненте, уже связанной с рамкой), поэтому ветка POCKET была недостижима.
  const isCandBg = new Uint8Array(R);
  for (let r = 0; r < R; r++) {
    if (regionClass[r] === LABELS.BG || isBg[r]) isCandBg[r] = 1;
  }
  const plateLabel = new Uint8Array(R).fill(S1.OBJECT);
  const seen = new Uint8Array(R);

  for (let s = 0; s < R; s++) {
    if (!isCandBg[s] || seen[s]) continue;
    const comp2 = [];
    const stack = [s];
    seen[s] = 1;
    let touchFrame = false;
    while (stack.length) {
      const r = stack.pop();
      comp2.push(r);
      if (frameContact[r] > 0) touchFrame = true;
      for (const e of neigh[r]) {
        const nb = e.a === r ? e.b : e.a;
        if (isCandBg[nb] && !seen[nb]) { seen[nb] = 1; stack.push(nb); }
      }
    }
    if (touchFrame) {
      for (const r of comp2) plateLabel[r] = S1.BG;
      continue;
    }

    // замкнутая компонента: проверяем POCKET
    let areaSum = 0, valleyInside = 0;
    for (const r of comp2) { areaSum += area[r]; valleyInside += valleyPix[r]; }
    if (areaSum < pocketMin || areaSum > N * pocketMaxFrac) {
      for (const r of comp2) plateLabel[r] = S1.OBJECT;
      continue;
    }
    if (valleyInside / areaSum > pocketValleyInsideMax) {
      for (const r of comp2) plateLabel[r] = S1.OBJECT;
      continue;
    }

    // средний цвет компоненты
    let mL = 0, mA = 0, mB = 0;
    for (const r of comp2) {
      const a = area[r], o = r * 3;
      mL += labMean[o] * a; mA += labMean[o + 1] * a; mB += labMean[o + 2] * a;
    }
    mL /= areaSum; mA /= areaSum; mB /= areaSum;

    // цвет близок к одному из seed-цветов рамки?
    let bestSeed = Infinity, bestSeedL = 0, bestSeedObj = null;
    for (const sd of seeds) {
      const d0 = mL - sd.L, d1 = mA - sd.a, d2 = mB - sd.b;
      const de = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2) * 100;
      if (de < bestSeed) { bestSeed = de; bestSeedL = sd.L; bestSeedObj = sd; }
    }
    if (seeds.length && bestSeed > pocketTol) {
      for (const r of comp2) plateLabel[r] = S1.OBJECT;
      continue;
    }
    // и тот же ли это цвет по насыщенности/оттенку (а не просто близкий по ΔE)
    if (bestSeedObj) {
      const cM = Math.hypot(mA, mB), cS = Math.hypot(bestSeedObj.a, bestSeedObj.b);
      if (Math.abs(cM - cS) > pocketChromaTol ||
          (cS > 0.025 && cM > 0.025 && hueDiffDeg(mA, mB, bestSeedObj.a, bestSeedObj.b) > pocketHueTol)) {
        for (const r of comp2) plateLabel[r] = S1.OBJECT;
        continue;
      }
    }
    // карман фона не светлее самого фона: белая шерсть/блик, замкнутые контуром и близкие
    // по цвету к светлому фону, иначе тоже прошли бы проверку цвета
    if (seeds.length && mL > bestSeedL + pocketMaxLighter) {
      for (const r of comp2) plateLabel[r] = S1.OBJECT;
      continue;
    }
    // и не сильно темнее фона (затенённая краска объекта, близкая к цвету фона)
    if (seeds.length && mL < bestSeedL - pocketMaxDarker) {
      for (const r of comp2) plateLabel[r] = S1.OBJECT;
      continue;
    }

    // граница с OBJECT: длина, valley, ΔE; заодно средний ΔE до OBJECT-соседей
    const inComp = new Set(comp2);
    let bt = 0, valleyS = 0, deBorderSum = 0, darkLen = 0;
    let objLen = 0, objDeSum = 0;
    for (const r of comp2) {
      const oa = r * 3;
      for (const e of neigh[r]) {
        const nb = e.a === r ? e.b : e.a;
        if (inComp.has(nb)) continue;
        bt += e.len;
        valleyS += e.valleySum;
        const ob = nb * 3;
        if (labMean[ob] < pocketDarkL) darkLen += e.len;
        const d0 = labMean[oa] - labMean[ob];
        const d1 = labMean[oa + 1] - labMean[ob + 1];
        const d2 = labMean[oa + 2] - labMean[ob + 2];
        const de = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2) * 100;
        deBorderSum += de * e.len;
        // сосед — не фон (OBJECT)
        if (!isCandBg[nb]) {
          objLen += e.len;
          objDeSum += de * e.len;
        }
      }
    }
    const valleyFrac = bt > 0 ? valleyS / bt : 0;
    const avgDeBorder = bt > 0 ? deBorderSum / bt : 0;
    const avgDeObj = objLen > 0 ? objDeSum / objLen : 0;
    const darkShare = bt > 0 ? darkLen / bt : 0;
    // «толщина» области: 2·площадь / периметр; у тонких бликов-полосок она мала
    const thickness = bt > 0 ? 2 * areaSum / bt : 0;

    // POCKET — только настоящий просвет фона: обведён тёмным контуром и не является
    // тонким бликом на объекте (блики цвета фона уходят в OBJECT)
    if (darkShare < pocketDarkShare || thickness < pocketMinThickness) {
      for (const r of comp2) plateLabel[r] = S1.OBJECT;
      continue;
    }
    // POCKET: граница контрастна/valley и цвет кармана далёк от OBJECT-соседей
    if (objLen > 0 && avgDeObj < pocketMinObjectDE) {
      for (const r of comp2) plateLabel[r] = S1.OBJECT;
      continue;
    }
    if (valleyFrac >= pocketValley || avgDeBorder >= pocketContrast) {
      for (const r of comp2) plateLabel[r] = S1.POCKET;
    } else {
      for (const r of comp2) plateLabel[r] = S1.OBJECT;
    }
  }

  // 4) Пиксельный барьерный флуд от рамки: BG = то, что достижимо от рамки по «фоновым»
  // пикселям. Регионы склеивают белый объект с фоном через тонкую обводку, поэтому фон
  // определяется попиксельно, а не по среднему цвету региона. POCKET-регионы из шага 3
  // (со всеми защитами) остаются закрытыми просветами, если флуд до них не добрался.
  const bgReach = new Uint8Array(N);
  if (lab && L && data) {
    // Проходимость: семейство seed-цвета (fam) ИЛИ пиксель региона, признанного BG на шаге 3
    // (regBg: светлые/затенённые участки фона, выбивающиеся из семейства по ΔE/светлоте).
    // Ограничение подъёма по светлоте можно снять для светлого фона из BG-региона
    // и для пикселей, почти совпадающих с цветом фона по всем каналам Oklab.
    // Второе условие позволяет выйти из тени прямо в такой просвет.
    const pass = new Uint8Array(N);
    const famPx = new Uint8Array(N);
    const regBgPx = new Uint8Array(N);
    const allowRisePx = new Uint8Array(N);
    const cap2 = bgFamilyDE * bgFamilyDE / 10000;
    const lightDE2 = bgLightDE * bgLightDE / 10000;
    const seedMatchDE2 = bgStepUp * bgStepUp;
    for (let i = 0; i < N; i++) {
      if (data[i * 4 + 3] < 128) continue;
      const c = comp[i];
      const isRegBg = c >= 0 && plateLabel[c] === S1.BG;
      const p = i * 3, Lp = lab[p], ap = lab[p + 1], bp = lab[p + 2];
      let best = null, bd = Infinity;
      for (const sd of seeds) {
        const d0 = Lp - sd.L, d1 = ap - sd.a, d2 = bp - sd.b;
        const dd = d0 * d0 + d1 * d1 + d2 * d2;
        if (dd < bd) { bd = dd; best = sd; }
      }
      let fam = false;
      if (best && bd <= cap2 && Lp >= best.L - bgMaxDarker) {
        const cc = Math.hypot(ap, bp), cs = Math.hypot(best.a, best.b);
        fam = Math.abs(cc - cs) <= bgChromaTol &&
          !(cs > 0.025 && cc > 0.012 && hueDiffDeg(ap, bp, best.a, best.b) > bgHueTol);
      }
      if (isRegBg) regBgPx[i] = 1;
      if (fam) famPx[i] = 1;
      if (fam || isRegBg) pass[i] = 1;
      if (isRegBg && fam && bd <= lightDE2 && (Lp > best.L + bgStepUp || bd <= seedMatchDE2)) {
        allowRisePx[i] = 1;
      }
    }
    const stack = new Int32Array(N);
    let sp = 0;
    const seedPx = i => { if (pass[i] && !bgReach[i]) { bgReach[i] = 1; stack[sp++] = i; } };
    for (let x = 0; x < W; x++) { seedPx(x); seedPx((H - 1) * W + x); }
    for (let y = 0; y < H; y++) { seedPx(y * W); seedPx(y * W + W - 1); }
    const tryPush = (i, j) => {
      if (bgReach[j] || !pass[j]) return;
      // поперечный барьер: из BG-региона, идущего «в обход семейства» (regBg && !fam), нельзя
      // выходить в регионы, не признанные BG (старые OBJECT/POCKET) — иначе светлый мостик
      // фона протекает вниз по светлоте в объект
      if (regBgPx[i] && !famPx[i]) {
        const cj = comp[j];
        if (cj < 0 || plateLabel[cj] !== S1.BG) return;
      }
      // вверх по светлоте — только плавно (градиенты фона), чтобы не запрыгнуть на белый объект;
      // исключение — подтверждённые пиксели BG-регионов, близкие к цвету фона.
      if (!allowRisePx[j] && L[j] > L[i] + bgStepUp) return;
      bgReach[j] = 1; stack[sp++] = j;
    };
    while (sp > 0) {
      const i = stack[--sp], x = i % W;
      if (x > 0) tryPush(i, i - 1);
      if (x < W - 1) tryPush(i, i + 1);
      if (i >= W) tryPush(i, i - W);
      if (i < N - W) tryPush(i, i + W);
    }
  } else {
    // fallback без lab/L/data — старое регионовое поведение
    for (let i = 0; i < N; i++) { const c = comp[i]; if (c >= 0 && plateLabel[c] === S1.BG) bgReach[i] = 1; }
  }

  // Тёмная тень у пола может перекрыть путь к светлому просвету. Возвращаем
  // только целиком пропущенные BG-регионы, почти полностью подтверждённые bg0.
  // Они не становятся источниками нового обхода через соседние области.
  if (bg0Pix) {
    const recoverBg = new Uint8Array(R);
    for (let r = 0; r < R; r++) {
      if (plateLabel[r] === S1.BG && bg0Pix[r] >= 0.9 * area[r]) recoverBg[r] = 1;
    }
    for (let i = 0; i < N; i++) {
      const r = comp[i];
      if (r >= 0 && bgReach[i]) recoverBg[r] = 0;
    }
    for (let i = 0; i < N; i++) {
      const r = comp[i];
      if (r >= 0 && recoverBg[r] && bg0[i]) bgReach[i] = 1;
    }
  }

  // маски
  const bgMask = new Uint8Array(N);
  const pocketMask = new Uint8Array(N);
  const objectMask = new Uint8Array(N);
  const pocketReg = new Uint8Array(R);
  for (let i = 0; i < N; i++) {
    if (data && data[i * 4 + 3] < 128) continue;
    if (bgReach[i]) { bgMask[i] = 1; continue; }
    const c = comp[i];
    if (c >= 0 && plateLabel[c] === S1.POCKET) { pocketMask[i] = 1; pocketReg[c] = 1; }
    else objectMask[i] = 1;
  }

  // граница OBJECT ↔ (BG ∪ POCKET)
  const contourMask = new Uint8Array(N);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    const isObj = !!objectMask[i];
    const test = j => { if (!!objectMask[j] !== isObj) contourMask[i] = 1; };
    test(i - 1); test(i + 1); test(i - W); test(i + W);
  }

  let objectPx = 0, bgPx = 0, pocketPx = 0, contourPx = 0, pocketCount = 0;
  for (let i = 0; i < N; i++) {
    if (objectMask[i]) objectPx++;
    if (bgMask[i]) bgPx++;
    if (pocketMask[i]) pocketPx++;
    if (contourMask[i]) contourPx++;
  }
  for (let r = 0; r < R; r++) if (pocketReg[r]) pocketCount++;

  return {
    plateLabel, objectMask, bgMask, pocketMask, contourMask,
    stats: { objectPx, bgPx, pocketPx, contourPx, pockets: pocketCount }
  };
}
