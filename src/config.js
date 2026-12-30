const defaults = {
  smoothSigma: 1.8, // масштаб сглаживания при подгонке кривых
  underlayEps: 0.4, // допуск упрощения контура подложки, px
  celEps: 0.4, // допуск упрощения контура заливки, px
  curveEps: 1.3,
  lineEps: 0.35,
  useSubpixel: true,
  cornerAngle: 75,
  upscale: 2,
  needleW: 2,
  needleMinLen: 25
};

// В браузере настройки можно менять из консоли перед пересчётом.
export const FC = (globalThis.FC ??= {});
for (const [name, value] of Object.entries(defaults)) FC[name] ??= value;

export function getVS() {
  const scale = Number(FC.upscale);
  return FC.useSubpixel && Number.isFinite(scale) ? Math.max(1, Math.round(scale)) : 1;
}
