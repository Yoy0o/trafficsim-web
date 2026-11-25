import { clamp } from './math';

/**
 * Uniform-bucket neighbour index, rebuilt every step.
 *
 * Positions live in the caller's SoA arrays; this only stores ids, in a
 * head/next linked list over typed arrays, so a step costs no allocations.
 * Pedestrian repulsion, AMR proximity braking and vehicle conflict checks all
 * query through here.
 */
export class SpatialHash {
  readonly cell: number;
  readonly nx: number;
  readonly ny: number;
  private readonly originX: number;
  private readonly originY: number;
  private head: Int32Array;
  private next: Int32Array;
  private xs: Float32Array;
  private ys: Float32Array;
  private count = 0;

  constructor(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    cell: number,
    capacity = 4096,
  ) {
    this.cell = Math.max(0.25, cell);
    this.originX = minX;
    this.originY = minY;
    this.nx = Math.max(1, Math.ceil((maxX - minX) / this.cell));
    this.ny = Math.max(1, Math.ceil((maxY - minY) / this.cell));
    this.head = new Int32Array(this.nx * this.ny).fill(-1);
    this.next = new Int32Array(capacity).fill(-1);
    this.xs = new Float32Array(capacity);
    this.ys = new Float32Array(capacity);
  }

  clear(): void {
    this.head.fill(-1);
    this.count = 0;
  }

  insert(id: number, x: number, y: number): void {
    if (id >= this.next.length) this.grow(id + 1);
    const ix = clamp(Math.floor((x - this.originX) / this.cell), 0, this.nx - 1);
    const iy = clamp(Math.floor((y - this.originY) / this.cell), 0, this.ny - 1);
    const b = iy * this.nx + ix;
    this.next[id] = this.head[b];
    this.head[b] = id;
    this.xs[id] = x;
    this.ys[id] = y;
    this.count++;
  }

  get size(): number {
    return this.count;
  }

  /**
   * Ids within `radius` of (x, y), appended to `out` (cleared first).
   * Returns the number written; caps at `out`'s declared limit to bound the
   * worst case in dense crowds.
   */
  query(x: number, y: number, radius: number, out: number[], limit = 64): number {
    out.length = 0;
    const r2 = radius * radius;
    const ix0 = clamp(Math.floor((x - radius - this.originX) / this.cell), 0, this.nx - 1);
    const ix1 = clamp(Math.floor((x + radius - this.originX) / this.cell), 0, this.nx - 1);
    const iy0 = clamp(Math.floor((y - radius - this.originY) / this.cell), 0, this.ny - 1);
    const iy1 = clamp(Math.floor((y + radius - this.originY) / this.cell), 0, this.ny - 1);
    for (let iy = iy0; iy <= iy1; iy++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        let id = this.head[iy * this.nx + ix];
        while (id !== -1) {
          const dx = this.xs[id] - x;
          const dy = this.ys[id] - y;
          if (dx * dx + dy * dy <= r2) {
            out.push(id);
            if (out.length >= limit) return out.length;
          }
          id = this.next[id];
        }
      }
    }
    return out.length;
  }

  private grow(min: number): void {
    const size = Math.max(min, this.next.length * 2);
    const next = new Int32Array(size).fill(-1);
    next.set(this.next);
    const xs = new Float32Array(size);
    xs.set(this.xs);
    const ys = new Float32Array(size);
    ys.set(this.ys);
    this.next = next;
    this.xs = xs;
    this.ys = ys;
  }
}
