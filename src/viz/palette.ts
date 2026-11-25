/**
 * Colour ramps for the raster overlays.
 *
 * Each ramp is perceptually ordered and keeps its meaning in both the 3-D view
 * and the legend. `density` deliberately mirrors the Fruin LOS colours used in
 * the KPI badges — the same red means the same thing in the heatmap and in the
 * table, which is the difference between a figure an engineer trusts and one
 * they have to decode.
 */

export type PaletteId = 'density' | 'wait' | 'risk' | 'speed';

type Stop = [number, number, number, number]; // position, r, g, b (0..255)

const RAMPS: Record<PaletteId, Stop[]> = {
  // Fruin LOS A->F
  density: [
    [0.0, 15, 23, 42],
    [0.08, 34, 197, 94],
    [0.22, 132, 204, 22],
    [0.4, 234, 179, 8],
    [0.6, 249, 115, 22],
    [0.8, 239, 68, 68],
    [1.0, 153, 27, 27],
  ],
  // Cumulative delay / waiting: dark blue -> hot
  wait: [
    [0.0, 15, 23, 42],
    [0.2, 30, 58, 138],
    [0.45, 37, 99, 235],
    [0.7, 251, 191, 36],
    [1.0, 239, 68, 68],
  ],
  // Conflict exposure: transparent -> magenta -> white hot
  risk: [
    [0.0, 15, 23, 42],
    [0.3, 112, 26, 117],
    [0.6, 219, 39, 119],
    [0.85, 251, 113, 133],
    [1.0, 255, 241, 242],
  ],
  // Traffic frequency / speed: cool -> cyan -> white
  speed: [
    [0.0, 15, 23, 42],
    [0.3, 12, 74, 110],
    [0.6, 14, 165, 233],
    [0.85, 125, 211, 252],
    [1.0, 240, 249, 255],
  ],
};

/** Sample a ramp at t in [0, 1] into `out` as RGB bytes. */
export function sampleRamp(palette: PaletteId, t: number, out: [number, number, number]): void {
  const stops = RAMPS[palette] ?? RAMPS.density;
  const x = Math.min(1, Math.max(0, t));
  for (let i = 1; i < stops.length; i++) {
    if (x <= stops[i][0] || i === stops.length - 1) {
      const a = stops[i - 1];
      const b = stops[i];
      const span = Math.max(1e-6, b[0] - a[0]);
      const k = Math.min(1, Math.max(0, (x - a[0]) / span));
      out[0] = Math.round(a[1] + (b[1] - a[1]) * k);
      out[1] = Math.round(a[2] + (b[2] - a[2]) * k);
      out[2] = Math.round(a[3] + (b[3] - a[3]) * k);
      return;
    }
  }
}

/** 256-entry lookup table as RGBA bytes, for a DataTexture. */
export function rampTexture(palette: PaletteId): Uint8Array {
  const data = new Uint8Array(256 * 4);
  const rgb: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 256; i++) {
    sampleRamp(palette, i / 255, rgb);
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    // Fade out the low end so an empty field does not tint the floor.
    data[i * 4 + 3] = Math.round(Math.min(1, (i / 255) * 3) * 215);
  }
  return data;
}

/** CSS colour for a legend swatch. */
export function rampCss(palette: PaletteId, t: number): string {
  const rgb: [number, number, number] = [0, 0, 0];
  sampleRamp(palette, t, rgb);
  return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
}

export function hexCss(color: number): string {
  return `#${color.toString(16).padStart(6, '0')}`;
}
