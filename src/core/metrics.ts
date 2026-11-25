/**
 * Measurement primitives. Scenario packs only ever report through these, which
 * is why the chart panel, the LOS banding and the sweep runner can stay generic.
 *
 * Deliberately includes the analytic cross-checks (Little's law, M/M/c) that a
 * simulation result should be reconciled against before anyone trusts it.
 */

/** Numerically stable streaming mean / variance (Welford). */
export class Welford {
  n = 0;
  mean = 0;
  private m2 = 0;
  min = Infinity;
  max = -Infinity;
  sum = 0;

  push(v: number): void {
    if (!Number.isFinite(v)) return;
    this.n++;
    const d = v - this.mean;
    this.mean += d / this.n;
    this.m2 += d * (v - this.mean);
    this.sum += v;
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
  }

  get variance(): number {
    return this.n > 1 ? this.m2 / (this.n - 1) : 0;
  }

  get sd(): number {
    return Math.sqrt(this.variance);
  }

  /** Half-width of the 95% CI of the mean; the honest error bar for a run. */
  get ci95(): number {
    return this.n > 1 ? 1.96 * (this.sd / Math.sqrt(this.n)) : 0;
  }

  reset(): void {
    this.n = 0;
    this.mean = 0;
    this.m2 = 0;
    this.sum = 0;
    this.min = Infinity;
    this.max = -Infinity;
  }
}

/**
 * Fixed-bin histogram with an overflow bin. Percentiles from bins (rather than
 * a sorted sample) keep memory flat over a long run; bin width is the accuracy
 * you are buying, so queue-length and delay histograms are configured coarsely
 * on purpose.
 */
export class Histogram {
  readonly lo: number;
  readonly hi: number;
  readonly bins: Uint32Array;
  private readonly width: number;
  private total = 0;
  private stats = new Welford();

  constructor(lo: number, hi: number, binCount = 60) {
    this.lo = lo;
    this.hi = hi;
    this.bins = new Uint32Array(binCount + 1); // last bin = overflow
    this.width = (hi - lo) / binCount;
  }

  push(v: number): void {
    if (!Number.isFinite(v)) return;
    this.stats.push(v);
    const i = Math.floor((v - this.lo) / this.width);
    if (i < 0) this.bins[0]++;
    else if (i >= this.bins.length - 1) this.bins[this.bins.length - 1]++;
    else this.bins[i]++;
    this.total++;
  }

  get count(): number {
    return this.total;
  }

  get mean(): number {
    return this.stats.mean;
  }

  get max(): number {
    return this.stats.n > 0 ? this.stats.max : 0;
  }

  /** `p` in [0, 1]. Linear interpolation inside the containing bin. */
  percentile(p: number): number {
    if (this.total === 0) return 0;
    const target = p * this.total;
    let acc = 0;
    for (let i = 0; i < this.bins.length; i++) {
      const c = this.bins[i];
      if (acc + c >= target) {
        if (i >= this.bins.length - 1) return this.hi;
        const within = c > 0 ? (target - acc) / c : 0;
        return this.lo + (i + within) * this.width;
      }
      acc += c;
    }
    return this.hi;
  }

  reset(): void {
    this.bins.fill(0);
    this.total = 0;
    this.stats.reset();
  }
}

/** Ring-buffer time series for the live charts. */
export class TimeSeries {
  readonly ts: Float64Array;
  readonly vs: Float64Array;
  private head = 0;
  private filled = 0;

  constructor(capacity = 3600) {
    this.ts = new Float64Array(capacity);
    this.vs = new Float64Array(capacity);
  }

  push(t: number, v: number): void {
    this.ts[this.head] = t;
    this.vs[this.head] = Number.isFinite(v) ? v : 0;
    this.head = (this.head + 1) % this.ts.length;
    if (this.filled < this.ts.length) this.filled++;
  }

  get length(): number {
    return this.filled;
  }

  /** Chronological copies, ready for uPlot. */
  toArrays(): [number[], number[]] {
    const t: number[] = [];
    const v: number[] = [];
    const start = this.filled === this.ts.length ? this.head : 0;
    for (let i = 0; i < this.filled; i++) {
      const k = (start + i) % this.ts.length;
      t.push(this.ts[k]);
      v.push(this.vs[k]);
    }
    return [t, v];
  }

  get last(): number {
    if (this.filled === 0) return 0;
    return this.vs[(this.head - 1 + this.ts.length) % this.ts.length];
  }

  clear(): void {
    this.head = 0;
    this.filled = 0;
  }
}

/**
 * Throughput meter.
 *
 * `perHour` is an exponentially smoothed *instantaneous* rate — the right thing
 * for a live chart, where you want to see a peak arrive. It is the wrong thing
 * for a report: the smoothing lags, and on a spiky arrival stream a single
 * window can sit well below the run average. Use `average(elapsed)` for any
 * number that goes into a summary, a sweep or a comparison.
 */
export class RateMeter {
  private acc = 0;
  private smoothed = 0;
  private readonly tau: number;
  total = 0;

  /** `tau` is the smoothing time constant in seconds. */
  constructor(tau = 120) {
    this.tau = Math.max(1, tau);
  }

  mark(n = 1): void {
    this.acc += n;
    this.total += n;
  }

  /** Call once per step; returns the smoothed hourly rate. */
  update(dt: number): number {
    const instant = (this.acc / Math.max(1e-6, dt)) * 3600;
    const a = 1 - Math.exp(-dt / this.tau);
    this.smoothed += (instant - this.smoothed) * a;
    this.acc = 0;
    return this.smoothed;
  }

  get perHour(): number {
    return this.smoothed;
  }

  /** Time-averaged rate over `elapsed` seconds of measurement. */
  average(elapsed: number): number {
    return elapsed > 0 ? (this.total / elapsed) * 3600 : 0;
  }
}

/** Time-weighted average of a level variable (queue length, occupancy). */
export class TimeAverage {
  private area = 0;
  private elapsed = 0;
  peak = 0;

  observe(value: number, dt: number): void {
    this.area += value * dt;
    this.elapsed += dt;
    if (value > this.peak) this.peak = value;
  }

  get mean(): number {
    return this.elapsed > 0 ? this.area / this.elapsed : 0;
  }
}

/**
 * Little's law residual: L = lambda * W.
 * Returned as a relative error; anything above ~0.1 on a settled run means the
 * warm-up window is wrong or entities are leaking. Cheap, and it catches real
 * modelling bugs that KPI plots alone hide.
 */
export function littlesLawError(
  meanInSystem: number,
  arrivalRatePerHour: number,
  meanTimeInSystemSec: number,
): number {
  const predicted = (arrivalRatePerHour / 3600) * meanTimeInSystemSec;
  if (predicted < 1e-6) return 0;
  return Math.abs(meanInSystem - predicted) / predicted;
}

/**
 * Erlang-C M/M/c queue: analytic waiting time for `c` servers.
 * Used to sanity-check pick stations, security checks and escalator portals
 * before any micro-simulation result is reported as capacity.
 */
export function mmcWait(arrivalRate: number, serviceRate: number, servers: number): number {
  const c = Math.max(1, Math.floor(servers));
  const a = arrivalRate / serviceRate; // offered load in erlangs
  const rho = a / c;
  if (rho >= 1) return Infinity;
  let sum = 0;
  let term = 1;
  for (let k = 0; k < c; k++) {
    if (k > 0) term *= a / k;
    sum += term;
  }
  const last = (term * a) / c; // a^c / c!
  const pWait = last / (1 - rho) / (sum + last / (1 - rho));
  return pWait / (c * serviceRate - arrivalRate);
}

/** Map a value to the first matching band label (LOS-style). */
export function bandOf(
  value: number,
  bands: readonly { max: number; label: string; color: number }[],
): { label: string; color: number } {
  for (const b of bands) if (value <= b.max) return { label: b.label, color: b.color };
  const last = bands[bands.length - 1];
  return last ? { label: last.label, color: last.color } : { label: '-', color: 0x888888 };
}
