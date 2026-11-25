import { clamp } from './math';

/**
 * Raster accumulator behind every heatmap overlay.
 *
 * Two modes, both needed in practice:
 *   - instantaneous  : rebuilt each sample from current agent positions, then
 *                      low-pass filtered in time (crowd density, speed)
 *   - cumulative     : integrates exposure over the run (waiting time, conflict
 *                      exposure, robot congestion) and never forgets
 *
 * Density is written as persons/m^2 using a kernel spread over neighbouring
 * cells, because the raw per-cell count depends on cell size and that makes
 * Fruin/Weidmann level-of-service comparisons meaningless.
 */
export class FieldAccumulator {
  readonly nx: number;
  readonly ny: number;
  readonly cell: number;
  readonly originX: number;
  readonly originY: number;
  readonly data: Float32Array;
  private readonly scratch: Float32Array;
  private readonly cellArea: number;

  constructor(nx: number, ny: number, cell: number, originX = 0, originY = 0) {
    this.nx = nx;
    this.ny = ny;
    this.cell = cell;
    this.originX = originX;
    this.originY = originY;
    this.data = new Float32Array(nx * ny);
    this.scratch = new Float32Array(nx * ny);
    this.cellArea = cell * cell;
  }

  clear(): void {
    this.data.fill(0);
  }

  beginInstant(): void {
    this.scratch.fill(0);
  }

  /** Deposit `weight` at a world position, bilinearly split across 4 cells. */
  deposit(x: number, y: number, weight = 1, target = this.scratch): void {
    const fx = (x - this.originX) / this.cell - 0.5;
    const fy = (y - this.originY) / this.cell - 0.5;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    for (let j = 0; j <= 1; j++) {
      for (let i = 0; i <= 1; i++) {
        const cx = ix + i;
        const cy = iy + j;
        if (cx < 0 || cy < 0 || cx >= this.nx || cy >= this.ny) continue;
        const w = (i === 0 ? 1 - tx : tx) * (j === 0 ? 1 - ty : ty);
        target[cy * this.nx + cx] += weight * w;
      }
    }
  }

  /** Add directly to the persistent layer (cumulative mode). */
  accumulate(x: number, y: number, weight: number): void {
    this.deposit(x, y, weight, this.data);
  }

  /**
   * Blend the instantaneous layer into the persistent one.
   * `tau` is the smoothing time constant in seconds; 0 replaces outright.
   * `perArea` converts counts to per-m^2 (the usual choice for density).
   */
  commitInstant(dt: number, tau = 3, perArea = true): void {
    const scale = perArea ? 1 / this.cellArea : 1;
    const a = tau <= 0 ? 1 : 1 - Math.exp(-dt / Math.max(1e-3, tau));
    for (let i = 0; i < this.data.length; i++) {
      const target = this.scratch[i] * scale;
      this.data[i] += (target - this.data[i]) * a;
    }
  }

  /** 3x3 box blur of the persistent layer; one pass per call. */
  smooth(): void {
    this.scratch.set(this.data);
    for (let y = 0; y < this.ny; y++) {
      for (let x = 0; x < this.nx; x++) {
        let sum = 0;
        let n = 0;
        for (let j = -1; j <= 1; j++) {
          const yy = y + j;
          if (yy < 0 || yy >= this.ny) continue;
          for (let i = -1; i <= 1; i++) {
            const xx = x + i;
            if (xx < 0 || xx >= this.nx) continue;
            sum += this.scratch[yy * this.nx + xx];
            n++;
          }
        }
        this.data[y * this.nx + x] = n > 0 ? sum / n : 0;
      }
    }
  }

  valueAt(x: number, y: number): number {
    const ix = clamp(Math.floor((x - this.originX) / this.cell), 0, this.nx - 1);
    const iy = clamp(Math.floor((y - this.originY) / this.cell), 0, this.ny - 1);
    return this.data[iy * this.nx + ix];
  }

  get max(): number {
    let m = 0;
    for (let i = 0; i < this.data.length; i++) if (this.data[i] > m) m = this.data[i];
    return m;
  }

  /** Fraction of non-empty cells above a threshold — a crowding share metric. */
  shareAbove(threshold: number): number {
    let hit = 0;
    let occupied = 0;
    for (let i = 0; i < this.data.length; i++) {
      if (this.data[i] > 1e-4) {
        occupied++;
        if (this.data[i] >= threshold) hit++;
      }
    }
    return occupied > 0 ? hit / occupied : 0;
  }

  /** Copy for the wire; the worker keeps its own buffer. */
  snapshot(): Float32Array {
    return this.data.slice();
  }
}
