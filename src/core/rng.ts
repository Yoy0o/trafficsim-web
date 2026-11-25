/**
 * Seeded PRNG. Every stochastic decision in the kernel draws from one of these,
 * so a (scenario, params, seed) triple reproduces a run exactly — the basis for
 * replay, regression tests and paired-sample what-if comparisons.
 *
 * sfc32: small, fast, passes PractRand.
 */
export class Rng {
  private a = 0;
  private b = 0;
  private c = 0;
  private d = 0;
  private spare: number | null = null;

  constructor(seed: number) {
    this.reseed(seed);
  }

  reseed(seed: number): void {
    // splitmix32 expansion, so nearby integer seeds give unrelated streams.
    let s = seed >>> 0;
    const next = (): number => {
      s = (s + 0x9e3779b9) >>> 0;
      let z = s;
      z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
      z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
      return (z ^ (z >>> 15)) >>> 0;
    };
    this.a = next();
    this.b = next();
    this.c = next();
    this.d = next();
    this.spare = null;
    for (let i = 0; i < 12; i++) this.next();
  }

  /** Uniform in [0, 1). */
  next(): number {
    const t = (this.a + this.b) >>> 0;
    this.a = (this.b ^ (this.b >>> 9)) >>> 0;
    this.b = (this.c + (this.c << 3)) >>> 0;
    this.c = ((this.c << 21) | (this.c >>> 11)) >>> 0;
    this.d = (this.d + 1) >>> 0;
    const r = (t + this.d) >>> 0;
    this.c = (this.c + r) >>> 0;
    return r / 4294967296;
  }

  /** Uniform in [lo, hi). */
  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.next();
  }

  /** Integer in [0, n). */
  int(n: number): number {
    if (n <= 1) return 0;
    return Math.min(n - 1, Math.floor(this.next() * n));
  }

  bool(p = 0.5): boolean {
    return this.next() < p;
  }

  /** Box-Muller with a cached second deviate. */
  normal(mean = 0, sd = 1): number {
    if (this.spare !== null) {
      const v = this.spare;
      this.spare = null;
      return mean + sd * v;
    }
    let u = 0;
    let v = 0;
    let s = 0;
    do {
      u = this.next() * 2 - 1;
      v = this.next() * 2 - 1;
      s = u * u + v * v;
    } while (s === 0 || s >= 1);
    const f = Math.sqrt((-2 * Math.log(s)) / s);
    this.spare = v * f;
    return mean + sd * u * f;
  }

  /** Truncated normal — the usual way to sample driver / walker heterogeneity. */
  normalClamped(mean: number, sd: number, lo: number, hi: number): number {
    for (let i = 0; i < 8; i++) {
      const v = this.normal(mean, sd);
      if (v >= lo && v <= hi) return v;
    }
    return Math.min(hi, Math.max(lo, mean));
  }

  /** Exponential with the given rate (events per unit time). */
  exponential(rate: number): number {
    if (rate <= 0) return Infinity;
    return -Math.log(1 - this.next()) / rate;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)];
  }

  /** Index sampled proportional to `weights` (negatives treated as 0). */
  weighted(weights: readonly number[]): number {
    let total = 0;
    for (const w of weights) total += Math.max(0, w);
    if (total <= 0) return 0;
    let r = this.next() * total;
    for (let i = 0; i < weights.length; i++) {
      r -= Math.max(0, weights[i]);
      if (r <= 0) return i;
    }
    return weights.length - 1;
  }

  /** Fisher-Yates, in place. */
  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      const tmp = items[i];
      items[i] = items[j];
      items[j] = tmp;
    }
    return items;
  }

  /** Derive an independent child stream, so subsystems don't couple. */
  fork(tag: number): Rng {
    return new Rng((Math.imul(this.d ^ tag, 0x9e3779b1) ^ this.a) >>> 0);
  }
}

/**
 * Multinomial logit choice — exit selection, portal selection, route choice.
 * `utilities` are in utility units; `theta` is the scale (larger = more random).
 */
export function logitChoice(utilities: readonly number[], theta: number, rng: Rng): number {
  const scale = Math.max(1e-6, theta);
  let max = -Infinity;
  for (const u of utilities) if (u > max) max = u;
  const w: number[] = [];
  for (const u of utilities) w.push(Math.exp((u - max) / scale));
  return rng.weighted(w);
}

/** Deterministic 32-bit hash of a numeric vector — used to fingerprint runs. */
export function hashNumbers(values: readonly number[]): number {
  let h = 0x811c9dc5;
  const buf = new DataView(new ArrayBuffer(8));
  for (const v of values) {
    buf.setFloat64(0, Number.isFinite(v) ? v : 0);
    for (let b = 0; b < 8; b++) {
      h ^= buf.getUint8(b);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h >>> 0;
}
