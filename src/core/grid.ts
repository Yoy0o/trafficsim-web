import { MinHeap } from './heap';
import { clamp } from './math';

const SQRT2 = Math.SQRT2;
/**
 * Staleness tolerance for the Dijkstra frontier, *relative*.
 *
 * Distances are stored in Float32Array (half the memory, and the fields are
 * sampled every step by every agent) while heap keys are doubles. A float32
 * round-trip loses ~6e-8 relative, so comparing with an absolute epsilon would
 * reject valid frontier nodes whose exact key is not representable — which
 * silently truncates the flood and leaves whole regions unreachable.
 */
const STALE_TOL = 1e-6;

function isStale(key: number, stored: number): boolean {
  return key > stored * (1 + STALE_TOL) + STALE_TOL;
}
/** 8-neighbourhood offsets with their step costs. */
const NEIGH: readonly [number, number, number][] = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, SQRT2],
  [1, -1, SQRT2],
  [-1, 1, SQRT2],
  [-1, -1, SQRT2],
];

/**
 * Uniform occupancy grid shared by every scenario pack.
 *
 * It carries three layers:
 *   - `blocked`  : hard obstacles (walls, racks, kerbs, closed areas)
 *   - `cost`     : relative traversal cost (>=1); models carpet/queue/steep ramps
 *                  and lets operators discourage areas without closing them
 *   - `wallDist` : distance to the nearest obstacle, cached for wall repulsion
 *
 * From it we derive the navigation primitives:
 *   - `potential()`     : Dijkstra distance-to-target field (the "floor field"
 *                         of pedestrian dynamics; also the AMR heuristic)
 *   - `descent()`       : interpolated steepest-descent direction
 *   - `aStar()`         : single-agent shortest path on cells
 */
export class Grid {
  readonly nx: number;
  readonly ny: number;
  readonly cell: number;
  readonly originX: number;
  readonly originY: number;
  readonly blocked: Uint8Array;
  readonly cost: Float32Array;
  private wallDistCache: Float32Array | null = null;

  constructor(nx: number, ny: number, cell: number, originX = 0, originY = 0) {
    this.nx = nx;
    this.ny = ny;
    this.cell = cell;
    this.originX = originX;
    this.originY = originY;
    this.blocked = new Uint8Array(nx * ny);
    this.cost = new Float32Array(nx * ny).fill(1);
  }

  get length(): number {
    return this.nx * this.ny;
  }

  idx(ix: number, iy: number): number {
    return iy * this.nx + ix;
  }

  inside(ix: number, iy: number): boolean {
    return ix >= 0 && iy >= 0 && ix < this.nx && iy < this.ny;
  }

  cellX(index: number): number {
    return index % this.nx;
  }

  cellY(index: number): number {
    return Math.floor(index / this.nx);
  }

  /** World -> cell index, clamped to the grid. */
  at(x: number, y: number): number {
    const ix = clamp(Math.floor((x - this.originX) / this.cell), 0, this.nx - 1);
    const iy = clamp(Math.floor((y - this.originY) / this.cell), 0, this.ny - 1);
    return this.idx(ix, iy);
  }

  centreX(index: number): number {
    return this.originX + (this.cellX(index) + 0.5) * this.cell;
  }

  centreY(index: number): number {
    return this.originY + (this.cellY(index) + 0.5) * this.cell;
  }

  isBlockedAt(x: number, y: number): boolean {
    const ix = Math.floor((x - this.originX) / this.cell);
    const iy = Math.floor((y - this.originY) / this.cell);
    if (!this.inside(ix, iy)) return true;
    return this.blocked[this.idx(ix, iy)] !== 0;
  }

  /** Stamp a world-space rectangle. Invalidates the wall-distance cache. */
  fillRect(x: number, y: number, w: number, h: number, value: 0 | 1, costValue?: number): void {
    const ix0 = clamp(Math.floor((x - this.originX) / this.cell), 0, this.nx - 1);
    const iy0 = clamp(Math.floor((y - this.originY) / this.cell), 0, this.ny - 1);
    const ix1 = clamp(Math.ceil((x + w - this.originX) / this.cell) - 1, 0, this.nx - 1);
    const iy1 = clamp(Math.ceil((y + h - this.originY) / this.cell) - 1, 0, this.ny - 1);
    for (let iy = iy0; iy <= iy1; iy++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const k = this.idx(ix, iy);
        this.blocked[k] = value;
        if (costValue !== undefined) this.cost[k] = costValue;
      }
    }
    this.wallDistCache = null;
  }

  /** Close the one-cell frame so agents can never leave the domain. */
  sealBorder(): void {
    for (let ix = 0; ix < this.nx; ix++) {
      this.blocked[this.idx(ix, 0)] = 1;
      this.blocked[this.idx(ix, this.ny - 1)] = 1;
    }
    for (let iy = 0; iy < this.ny; iy++) {
      this.blocked[this.idx(0, iy)] = 1;
      this.blocked[this.idx(this.nx - 1, iy)] = 1;
    }
    this.wallDistCache = null;
  }

  /**
   * Multi-source Dijkstra distance (metres) from `targets` over free cells.
   * This is the classic static floor field: agents descend it instead of
   * replanning, which is what makes 10k pedestrians affordable in a browser.
   * Unreachable cells stay at +Infinity.
   */
  potential(targets: readonly number[]): Float32Array {
    const field = new Float32Array(this.length).fill(Infinity);
    const heap = new MinHeap(Math.max(64, targets.length * 4));
    for (const t of targets) {
      if (t < 0 || t >= this.length) continue;
      field[t] = 0;
      heap.push(0, t);
    }
    while (heap.size > 0) {
      const key = heap.peekKey();
      const cur = heap.pop();
      if (cur < 0) break;
      if (isStale(key, field[cur])) continue;
      const cx = this.cellX(cur);
      const cy = this.cellY(cur);
      for (const [dx, dy, w] of NEIGH) {
        const nxx = cx + dx;
        const nyy = cy + dy;
        if (!this.inside(nxx, nyy)) continue;
        const ni = this.idx(nxx, nyy);
        if (this.blocked[ni]) continue;
        // Forbid diagonal moves that clip a wall corner.
        if (dx !== 0 && dy !== 0) {
          if (this.blocked[this.idx(cx + dx, cy)] || this.blocked[this.idx(cx, cy + dy)]) continue;
        }
        const step = w * this.cell * this.cost[ni];
        const nd = field[cur] + step;
        if (nd < field[ni] - 1e-9) {
          field[ni] = nd;
          heap.push(nd, ni);
        }
      }
    }
    return field;
  }

  /** Distance (metres) from every free cell to the nearest obstacle. Cached. */
  wallDistance(): Float32Array {
    if (this.wallDistCache) return this.wallDistCache;
    const sources: number[] = [];
    for (let i = 0; i < this.length; i++) if (this.blocked[i]) sources.push(i);
    const field = new Float32Array(this.length).fill(Infinity);
    const heap = new MinHeap(Math.max(64, sources.length));
    for (const s of sources) {
      field[s] = 0;
      heap.push(0, s);
    }
    while (heap.size > 0) {
      const key = heap.peekKey();
      const cur = heap.pop();
      if (cur < 0) break;
      if (isStale(key, field[cur])) continue;
      const cx = this.cellX(cur);
      const cy = this.cellY(cur);
      for (const [dx, dy, w] of NEIGH) {
        const nxx = cx + dx;
        const nyy = cy + dy;
        if (!this.inside(nxx, nyy)) continue;
        const ni = this.idx(nxx, nyy);
        const nd = field[cur] + w * this.cell;
        if (nd < field[ni] - 1e-9) {
          field[ni] = nd;
          heap.push(nd, ni);
        }
      }
    }
    this.wallDistCache = field;
    return field;
  }

  /**
   * Closest free cell to a world position, searched outward in rings.
   *
   * The recovery path for an agent that ends up inside geometry — a bad spawn,
   * an imported floor plan whose doors do not line up with the grid, or a
   * crowd pushing someone into a wall. Without it such an agent freezes
   * forever (its floor field reads +Infinity) and quietly corrupts every
   * occupancy and egress metric for the rest of the run.
   */
  nearestFreeCell(x: number, y: number, maxRings = 16): number {
    const ix0 = clamp(Math.floor((x - this.originX) / this.cell), 0, this.nx - 1);
    const iy0 = clamp(Math.floor((y - this.originY) / this.cell), 0, this.ny - 1);
    if (!this.blocked[this.idx(ix0, iy0)]) return this.idx(ix0, iy0);
    for (let r = 1; r <= maxRings; r++) {
      let best = -1;
      let bestD = Infinity;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue; // ring only
          const ix = ix0 + dx;
          const iy = iy0 + dy;
          if (!this.inside(ix, iy)) continue;
          const k = this.idx(ix, iy);
          if (this.blocked[k]) continue;
          const d = dx * dx + dy * dy;
          if (d < bestD) {
            bestD = d;
            best = k;
          }
        }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  /** Bilinear sample of a cell-centred field; obstacles read as `blockedValue`. */
  sample(field: Float32Array, x: number, y: number, blockedValue = Infinity): number {
    const fx = (x - this.originX) / this.cell - 0.5;
    const fy = (y - this.originY) / this.cell - 0.5;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    let acc = 0;
    let wsum = 0;
    for (let j = 0; j <= 1; j++) {
      for (let i = 0; i <= 1; i++) {
        const cxi = ix + i;
        const cyi = iy + j;
        const w = (i === 0 ? 1 - tx : tx) * (j === 0 ? 1 - ty : ty);
        if (w <= 0) continue;
        if (!this.inside(cxi, cyi)) continue;
        const k = this.idx(cxi, cyi);
        const v = this.blocked[k] ? blockedValue : field[k];
        if (!Number.isFinite(v)) continue;
        acc += v * w;
        wsum += w;
      }
    }
    if (wsum <= 1e-6) {
      const k = this.at(x, y);
      return Number.isFinite(field[k]) ? field[k] : blockedValue;
    }
    return acc / wsum;
  }

  /**
   * Unit steepest-descent direction of `field` at (x, y) -> `out`.
   * Falls back to the best free neighbour cell when the local stencil is
   * degenerate (inside a wall pocket or at a plateau), which keeps agents from
   * freezing in doorways.
   */
  descent(field: Float32Array, x: number, y: number, out: [number, number]): boolean {
    const h = this.cell;
    const c = this.sample(field, x, y);
    const gx = this.sample(field, x + h, y, c + h) - this.sample(field, x - h, y, c + h);
    const gy = this.sample(field, x, y + h, c + h) - this.sample(field, x, y - h, c + h);
    const m = Math.hypot(gx, gy);
    if (m > 1e-6) {
      out[0] = -gx / m;
      out[1] = -gy / m;
      return true;
    }
    // Plateau / numerically flat: hop to the lowest reachable neighbour.
    const here = this.at(x, y);
    const cx = this.cellX(here);
    const cy = this.cellY(here);
    let best = Infinity;
    let bx = 0;
    let by = 0;
    for (const [dx, dy] of NEIGH) {
      if (!this.inside(cx + dx, cy + dy)) continue;
      const ni = this.idx(cx + dx, cy + dy);
      if (this.blocked[ni]) continue;
      if (field[ni] < best) {
        best = field[ni];
        bx = dx;
        by = dy;
      }
    }
    if (best === Infinity) {
      out[0] = 0;
      out[1] = 0;
      return false;
    }
    const m2 = Math.hypot(bx, by) || 1;
    out[0] = bx / m2;
    out[1] = by / m2;
    return true;
  }

  /** Distance to the nearest obstacle at a world position, metres. */
  wallClearance(x: number, y: number): number {
    return this.sample(this.wallDistance(), x, y, 0);
  }

  /** Outward unit normal away from the nearest obstacle -> `out`. */
  wallPush(x: number, y: number, out: [number, number]): number {
    const wd = this.wallDistance();
    const d = this.sample(wd, x, y, 0);
    const h = this.cell;
    const gx = this.sample(wd, x + h, y, 0) - this.sample(wd, x - h, y, 0);
    const gy = this.sample(wd, x, y + h, 0) - this.sample(wd, x, y - h, 0);
    const m = Math.hypot(gx, gy);
    if (m < 1e-6) {
      out[0] = 0;
      out[1] = 0;
    } else {
      out[0] = gx / m;
      out[1] = gy / m;
    }
    return d;
  }

  /** A* over free cells. Returns cell indices start..goal, or null. */
  aStar(start: number, goal: number, maxExpand = 200000): number[] | null {
    if (start === goal) return [start];
    if (this.blocked[goal] || this.blocked[start]) return null;
    const g = new Float32Array(this.length).fill(Infinity);
    const from = new Int32Array(this.length).fill(-1);
    const closed = new Uint8Array(this.length);
    const heap = new MinHeap(1024);
    const gx = this.cellX(goal);
    const gy = this.cellY(goal);
    const h = (i: number): number => {
      const dx = Math.abs(this.cellX(i) - gx);
      const dy = Math.abs(this.cellY(i) - gy);
      // Octile distance, admissible for the 8-neighbourhood.
      return (Math.max(dx, dy) + (SQRT2 - 1) * Math.min(dx, dy)) * this.cell;
    };
    g[start] = 0;
    heap.push(h(start), start);
    let expanded = 0;
    while (heap.size > 0 && expanded < maxExpand) {
      const cur = heap.pop();
      if (cur < 0) break;
      if (closed[cur]) continue;
      closed[cur] = 1;
      expanded++;
      if (cur === goal) break;
      const cx = this.cellX(cur);
      const cy = this.cellY(cur);
      for (const [dx, dy, w] of NEIGH) {
        const nxx = cx + dx;
        const nyy = cy + dy;
        if (!this.inside(nxx, nyy)) continue;
        const ni = this.idx(nxx, nyy);
        if (this.blocked[ni] || closed[ni]) continue;
        if (dx !== 0 && dy !== 0) {
          if (this.blocked[this.idx(cx + dx, cy)] || this.blocked[this.idx(cx, cy + dy)]) continue;
        }
        const nd = g[cur] + w * this.cell * this.cost[ni];
        if (nd < g[ni] - 1e-9) {
          g[ni] = nd;
          from[ni] = cur;
          heap.push(nd + h(ni), ni);
        }
      }
    }
    if (!Number.isFinite(g[goal])) return null;
    const path: number[] = [];
    let node = goal;
    while (node !== -1) {
      path.push(node);
      if (node === start) break;
      node = from[node];
    }
    path.reverse();
    return path[0] === start ? path : null;
  }
}
