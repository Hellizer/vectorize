const english = {
  tagline: 'Raster images to editable SVG',
  language: 'Interface language',
  chooseFile: 'Choose file',
  size: 'Processing size',
  native: 'Original size',
  mode: 'Mode',
  cutout: 'Remove background',
  full: 'Full image',
  fringe: 'Fringe cleanup',
  fringeHint: 'Maximum area of an anti-aliasing fringe region to merge in Full image mode.',
  straight: 'Straight edges',
  straightHint: 'Straightening tolerance in pixels. Enables line and ellipse fitting in Full image mode. Set to 0 to turn geometry fitting off.',
  run: 'Reprocess',
  downloadLayers: 'Download layered SVG',
  backgroundRemoval: 'Background removal',
  flood: 'Detect background from image edges',
  shadows: 'Include shadows and gradients',
  refine: 'Refine mask and remove enclosed background',
  backgroundTolerance: 'Background color tolerance',
  rim: 'Border width, px',
  shadowBoundary: 'Shadow boundary shared with background',
  pocketContrast: 'Pocket edge contrast, ΔE',
  pocketTolerance: 'Pocket color tolerance, ΔE',
  linework: 'Lines and contours',
  darkRadius: 'Dark line search radius',
  darkThreshold: 'Dark line threshold',
  smoothing: 'Lightness smoothing, px',
  outerLightness: 'Outer contour L <',
  outerBand: 'Outer band, px',
  lineWidth: 'Max line width, px',
  lineLength: 'Min line length, px',
  lightLines: 'Light lines',
  lightThreshold: 'Light line threshold',
  lineTolerance: 'Line tolerance ε',
  corner: 'Corner angle >',
  analysisPalette: 'Background and line analysis palette',
  paletteNote: 'K sets the number of colors for image and subject analysis. SVG fills use a separate palette with K = 64.',
  method: 'Method',
  somRing: 'SOM ring',
  somGrid: 'SOM grid',
  autoK: 'Choose K automatically',
  analysisK: 'Analysis K',
  epochs: 'Epochs',
  aaCleanup: 'AA cleanup',
  minArea: 'Min region area',
  colorTolerance: 'Color tolerance, ΔE',
  colorSimilarity: 'Color similarity, ΔE',
  downloadLines: 'Download line SVG',
  downloadOverlay: 'Download overlay PNG',
  original: 'Original',
  layeredSvg: 'Layered SVG',
  underlayOverlay: 'Underlay overlay',
  overlayZoom: 'Underlay overlay. Press Enter to zoom.',
  background: 'Background',
  underlayMask: 'Underlay mask',
  opacity: 'Opacity',
  loupe: '4× magnifier',
  results: 'Processing results',
  diagnostics: 'Background, region and line diagnostics',
  debugPreviews: 'Diagnostic previews and analysis palette',
  pocketMap: 'Background and pocket map',
  silhouette: 'Silhouette',
  darkResponse: 'Dark line response',
  lineMask: 'Line mask and contour',
  regionMap: 'Region map',
  regionClasses: 'Region classes',
  skeleton: 'Line skeleton',
  vectorLines: 'Vector lines',
  lineOverlay: 'Lines over original'
};

const dynamic = {
  noFile: ['Файл не выбран', 'No file selected'],
  idle: ['Загрузите изображение.', 'Upload an image.'],
  processing: ['Считаю…', 'Processing…'],
  ready: ['Готово.', 'Ready.'],
  auto: ['авто', 'auto'],
  off: ['выкл', 'off'],
  seconds: ['с', 's'],
  palette: ['Палитра анализа', 'Analysis palette'],
  subjectPalette: ['Палитра объекта', 'Subject palette'],
  fills: ['Цветовые заливки', 'Color fills'],
  fillNodes: ['Узлы заливок в SVG', 'SVG fill nodes'],
  underlayNodes: ['Узлы подложки в SVG', 'SVG underlay nodes'],
  totalTime: ['Общее время', 'Total time'],
  frameAnalysis: ['Анализ кадра', 'Image analysis'],
  maskAnalysis: ['Маска и выделение линий', 'Mask and line detection'],
  subjectAnalysis: ['Анализ объекта', 'Subject analysis'],
  lineGraph: ['Граф штрихов', 'Line graph'],
  svgAssembly: ['Сборка слоёв SVG', 'SVG layer construction'],
  subject: ['Объект', 'Subject'],
  pockets: ['Просветы', 'Pockets'],
  boundary: ['Граница', 'Boundary'],
  refineOff: ['Уточнение маски выключено', 'Mask refinement is off'],
  frame: ['Кадр', 'Image'],
  regions: ['регионов', 'regions'],
  merged: ['слито', 'merged'],
  lines: ['Штрихи', 'Lines'],
  outer: ['внешние', 'outer'],
  contour: ['контур', 'contour'],
  inner: ['внутренние', 'inner'],
  detail: ['детали', 'detail'],
  noise: ['шум', 'noise'],
  light: ['светлые', 'light'],
  underlay: ['Подложка', 'Underlay'],
  loops: ['контуров', 'contours']
};

const translations = [
  ['data-i18n', 'textContent'],
  ['data-i18n-title', 'title'],
  ['data-i18n-aria', 'aria-label']
].flatMap(([attribute, target]) => [...document.querySelectorAll(`[${attribute}]`)].map(element => ({
  element,
  target,
  key: element.getAttribute(attribute),
  russian: target === 'textContent' ? element.textContent : element.getAttribute(target)
})));
const russian = Object.fromEntries(translations.map(({ key, russian }) => [key, russian]));
const storageKey = 'flat-colors.language';

export let language = 'ru';
export function t(key) {
  if (Object.hasOwn(dynamic, key)) return dynamic[key][language === 'en' ? 1 : 0];
  return (language === 'en' ? english : russian)[key];
}

export function initialLanguage() {
  try {
    const stored = localStorage.getItem(storageKey);
    if (stored === 'ru' || stored === 'en') return stored;
  } catch {
    // The interface also works when storage is disabled.
  }
  return navigator.language.toLowerCase().split('-')[0] === 'ru' ? 'ru' : 'en';
}

export function setLanguage(value) {
  language = value === 'en' ? 'en' : 'ru';
  document.documentElement.lang = language;
  for (const { element, key, target } of translations) {
    if (target === 'textContent') element.textContent = t(key);
    else element.setAttribute(target, t(key));
  }
  try { localStorage.setItem(storageKey, language); } catch { /* Optional preference. */ }
}
