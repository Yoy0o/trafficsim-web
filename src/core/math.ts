/** Small 2-D helpers. Allocation-free on the hot paths (callers pass `out`). */

export const TAU = Math.PI * 2;

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function dist(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(ax - bx, ay - by);
}

export function dist2(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
}

/** Shortest signed angular difference a - b, in (-pi, pi]. */
export function angleDelta(a: number, b: number): number {
  let d = (a - b) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return d;
}

export function rotateToward(from: number, to: number, maxStep: number): number {
  return from + clamp(angleDelta(to, from), -maxStep, maxStep);
}

/** Clamp a vector's magnitude, writing into `out`. */
export function limit(x: number, y: number, max: number, out: [number, number]): [number, number] {
  const m = Math.hypot(x, y);
  if (m > max && m > 1e-9) {
    out[0] = (x / m) * max;
    out[1] = (y / m) * max;
  } else {
    out[0] = x;
    out[1] = y;
  }
  return out;
}

/** Cumulative length of a flat polyline [x0,y0,x1,y1,...]. */
export function polylineLength(points: readonly number[]): number {
  let total = 0;
  for (let i = 2; i < points.length; i += 2) {
    total += Math.hypot(points[i] - points[i - 2], points[i + 1] - points[i - 1]);
  }
  return total;
}

/**
 * Point at arc-length `s` along a flat polyline, plus the local heading.
 * Writes [x, y, heading] into `out`. Clamps at both ends.
 */
export function polylineAt(
  points: readonly number[],
  s: number,
  out: [number, number, number],
): void {
  if (points.length < 4) {
    out[0] = points[0] ?? 0;
    out[1] = points[1] ?? 0;
    out[2] = 0;
    return;
  }
  let acc = 0;
  for (let i = 2; i < points.length; i += 2) {
    const x0 = points[i - 2];
    const y0 = points[i - 1];
    const x1 = points[i];
    const y1 = points[i + 1];
    const seg = Math.hypot(x1 - x0, y1 - y0);
    if (seg < 1e-9) continue;
    const last = i + 2 >= points.length;
    if (acc + seg >= s || last) {
      const t = clamp((s - acc) / seg, 0, 1);
      out[0] = x0 + (x1 - x0) * t;
      out[1] = y0 + (y1 - y0) * t;
      out[2] = Math.atan2(y1 - y0, x1 - x0);
      return;
    }
    acc += seg;
  }
}

/** Axis-aligned rectangle ring as a flat array. */
export function rectRing(x: number, y: number, w: number, h: number): number[] {
  return [x, y, x + w, y, x + w, y + h, x, y + h];
}

export function pointInRect(
  px: number,
  py: number,
  x: number,
  y: number,
  w: number,
  h: number,
): boolean {
  return px >= x && px <= x + w && py >= y && py <= y + h;
}

/** Distance from a point to a segment; writes the closest point into `out`. */
export function distToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  out: [number, number],
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 < 1e-12 ? 0 : clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
  out[0] = ax + dx * t;
  out[1] = ay + dy * t;
  return Math.hypot(px - out[0], py - out[1]);
}

/** Round to `d` decimals — keeps reported KPIs stable and readable. */
export function round(v: number, d = 3): number {
  if (!Number.isFinite(v)) return 0;
  const m = 10 ** d;
  return Math.round(v * m) / m;
}

/** Linear interpolation over a sorted (x, y) table, clamped at the ends. */
export function tableLookup(xs: readonly number[], ys: readonly number[], x: number): number {
  if (xs.length === 0) return 0;
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) {
    if (x <= xs[i]) {
      const t = (x - xs[i - 1]) / Math.max(1e-9, xs[i] - xs[i - 1]);
      return lerp(ys[i - 1], ys[i], t);
    }
  }
  return ys[ys.length - 1];
}
