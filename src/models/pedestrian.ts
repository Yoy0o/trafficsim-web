import type { Grid } from '../core/grid';
import { SpatialHash } from '../core/spatial-hash';
import { clamp } from '../core/math';
import type { Rng } from '../core/rng';

/**
 * Pedestrian micro-model.
 *
 * Design choice — "FD-anchored social force":
 *   1. Local interactions use the Helbing social-force model (Helbing & Molnar
 *      1995; Helbing, Farkas & Vicsek 2000): an exponential repulsion between
 *      walkers, an anisotropy factor so people mostly react to what is in
 *      front, a wall term, and a contact term once bodies overlap.
 *   2. The *desired* speed is additionally capped by the Weidmann (1993)
 *      speed-density relation evaluated on the local density field.
 *
 * Why both: pure SFM reproduces lane formation, arching at bottlenecks and
 * clogging, but its macroscopic flow depends strongly on (A, B) and on dt, so
 * out of the box it will not match a published fundamental diagram — which is
 * exactly what a capacity study is judged against. Capping desired speed with
 * Weidmann pins the macroscopic branch (free speed ~1.34 m/s, jam density
 * ~5.4 P/m^2) while SFM still decides who goes where. Both parts are exposed as
 * parameters so a calibration run can trade them off.
 *
 * Stability: forces are clamped, speed is clamped, and an explicit overlap
 * resolution pass runs after integration. Without that last pass, any explicit
 * SFM integrator blows up at the densities that matter (>3 P/m^2).
 */

export const PED_FREE_SPEED = 1.34; // m/s, Weidmann mean
export const PED_FREE_SPEED_SD = 0.26;
export const PED_JAM_DENSITY = 5.4; // P/m^2

/** Weidmann 1993 walking speed at a given density (m/s). */
export function weidmannSpeed(vFree: number, density: number, jam = PED_JAM_DENSITY): number {
  const d = clamp(density, 1e-6, jam - 1e-6);
  return vFree * (1 - Math.exp(-1.913 * (1 / d - 1 / jam)));
}

/**
 * Fruin walkway level of service, expressed in density (P/m^2).
 * Converted from Fruin's area-per-person bands (A >3.24 m^2/P ... F <0.46).
 */
export const FRUIN_LOS_BANDS = [
  { max: 0.31, label: 'A 自由流', color: 0x22c55e },
  { max: 0.43, label: 'B 舒适', color: 0x84cc16 },
  { max: 0.72, label: 'C 受限', color: 0xeab308 },
  { max: 1.08, label: 'D 拥挤', color: 0xf97316 },
  { max: 2.17, label: 'E 严重拥挤', color: 0xef4444 },
  { max: Infinity, label: 'F 失效/危险', color: 0x991b1b },
] as const;

export interface PedParams {
  /** Relaxation time of the driving force, s. */
  tau: number;
  /** Repulsion magnitude, m/s^2. */
  socialA: number;
  /** Repulsion range, m. */
  socialB: number;
  /** Anisotropy: 1 = isotropic, 0 = only what is ahead matters. */
  lambda: number;
  /** Wall repulsion magnitude, m/s^2, and range, m. */
  wallA: number;
  wallB: number;
  /** Body contact stiffness, 1/s^2. */
  contactK: number;
  /** Interaction cut-off radius, m. */
  neighbourRadius: number;
  /** Blend factor for the Weidmann speed cap: 0 = pure SFM, 1 = fully capped. */
  fdWeight: number;
  maxAccel: number;
  /**
   * Give-way rule for head-on standoffs: seconds a walker stands blocked by
   * someone coming the other way before the two sides settle who goes first.
   * 0 switches the rule off.
   */
  yieldAfter: number;
  /** How long one direction keeps the right of way when the two sides are evenly matched, s. */
  yieldEpoch: number;
}

/** Reach of the sidestep response beyond body contact, m, and its strength relative to the repulsion. */
const EVADE_RANGE = 1.5;
const EVADE_GAIN = 0.9;

/**
 * `socialA` is the parameter that sets how much a doorway passes. It was 14
 * until the door benchmark (scripts/bench-bottleneck.mjs) measured what that
 * does: one-way specific flow 0.7-0.95 P/(m s), and two crowds holding each
 * other at arm's length across a doorway at a quarter of that — walkers 0.7-1 m
 * apart, barely moving, the summed repulsion of the people opposite cancelling
 * the driving force. At 2 the one-way flow is 1.2-1.3 P/(m s), the figure
 * design codes use, and flat with door width as in experiments (1.5 gives the
 * experimental 1.4-1.7; 3 gives 0.9-1.0).
 */
export const DEFAULT_PED_PARAMS: PedParams = {
  tau: 0.5,
  socialA: 2,
  socialB: 0.3,
  lambda: 0.25,
  wallA: 10,
  wallB: 0.25,
  contactK: 120,
  neighbourRadius: 2.5,
  fdWeight: 0.85,
  maxAccel: 4,
  yieldAfter: 1,
  yieldEpoch: 8,
};

/** How long a walker who gives way stays out of the way, s, and how fast it steps aside, m/s. */
const YIELD_TIME = 3;
const YIELD_SPEED = 1;
/** Radius within which a blocked walker weighs its own side against the other, m. */
const YIELD_RADIUS = 2;
/** With the two sides this close to even, a shared coin decides instead of the head count. */
const YIELD_MARGIN = 2;

/**
 * Whose turn it is when two opposing groups are evenly matched: a coin that
 * depends only on the direction of travel and the current epoch, so everyone
 * walking the same way reaches the same answer and the opposite direction
 * gets the opposite one. Individual coins would send half of each side out of
 * the way and leave the other halves still facing each other.
 */
export function directionHasTurn(hx: number, hy: number, epoch: number): boolean {
  // Opposite headings fall in opposite half-turns; the epoch's parity says
  // which half goes. Strict alternation, like a shuttle signal: fair, and
  // each side knows its wait is bounded.
  const half = Math.atan2(hy, hx) + Math.PI / 8;
  const positive = half >= 0 && half < Math.PI;
  return (epoch % 2 === 0) === positive;
}

/** Agent lifecycle states; also the renderer's colour variant. */
export const PedState = {
  Walking: 0,
  Queueing: 1,
  Served: 2,
  Dwelling: 3,
  Riding: 4,
  Leaving: 5,
} as const;
export type PedStateValue = (typeof PedState)[keyof typeof PedState];

/**
 * Structure-of-arrays pedestrian store with swap-removal.
 *
 * Indices are *not* stable across steps (swap-remove), so anything that
 * remembers a pedestrian between steps — a queue, a lift car, a dwell timer —
 * must hold the stable `id` and resolve it through `indexOf`.
 */
export class PedStore {
  x: Float32Array;
  y: Float32Array;
  vx: Float32Array;
  vy: Float32Array;
  radius: Float32Array;
  vFree: Float32Array;
  /** Index into the scenario's floor-field table (level + destination). */
  field: Int32Array;
  level: Int32Array;
  state: Uint8Array;
  kind: Uint8Array;
  /** Generic countdown used by dwell / service / escalator ride, s. */
  timer: Float32Array;
  /** Time the agent entered the system, s. */
  enterT: Float32Array;
  /** Accumulated time spent at speeds below the stalled threshold, s. */
  waited: Float32Array;
  /** Time spent blocked head-on by someone coming the other way, s. */
  standoff: Float32Array;
  /** Remaining time this walker is stepping aside to let the other side through, s. */
  yielding: Float32Array;
  /** Scenario-defined attributes: current destination id, group id, etc. */
  dest: Int32Array;
  tag: Int32Array;
  id: Uint32Array;
  count = 0;
  private capacity: number;
  private nextId = 1;
  private index = new Map<number, number>();

  constructor(capacity = 4096) {
    this.capacity = capacity;
    this.x = new Float32Array(capacity);
    this.y = new Float32Array(capacity);
    this.vx = new Float32Array(capacity);
    this.vy = new Float32Array(capacity);
    this.radius = new Float32Array(capacity);
    this.vFree = new Float32Array(capacity);
    this.field = new Int32Array(capacity);
    this.level = new Int32Array(capacity);
    this.state = new Uint8Array(capacity);
    this.kind = new Uint8Array(capacity);
    this.timer = new Float32Array(capacity);
    this.enterT = new Float32Array(capacity);
    this.waited = new Float32Array(capacity);
    this.standoff = new Float32Array(capacity);
    this.yielding = new Float32Array(capacity);
    this.dest = new Int32Array(capacity);
    this.tag = new Int32Array(capacity);
    this.id = new Uint32Array(capacity);
  }

  indexOf(id: number): number {
    const i = this.index.get(id);
    return i === undefined ? -1 : i;
  }

  spawn(x: number, y: number, radius: number, vFree: number, level: number, t: number): number {
    if (this.count >= this.capacity) this.grow();
    const i = this.count++;
    const id = this.nextId++;
    this.x[i] = x;
    this.y[i] = y;
    this.vx[i] = 0;
    this.vy[i] = 0;
    this.radius[i] = radius;
    this.vFree[i] = vFree;
    this.field[i] = 0;
    this.level[i] = level;
    this.state[i] = PedState.Walking;
    this.kind[i] = 0;
    this.timer[i] = 0;
    this.enterT[i] = t;
    this.waited[i] = 0;
    this.standoff[i] = 0;
    this.yielding[i] = 0;
    this.dest[i] = -1;
    this.tag[i] = 0;
    this.id[i] = id;
    this.index.set(id, i);
    return i;
  }

  /** Swap-remove by index. Keeps the id->index map consistent. */
  remove(i: number): void {
    const last = this.count - 1;
    this.index.delete(this.id[i]);
    if (i !== last) {
      this.copy(last, i);
      this.index.set(this.id[i], i);
    }
    this.count--;
  }

  private copy(from: number, to: number): void {
    this.x[to] = this.x[from];
    this.y[to] = this.y[from];
    this.vx[to] = this.vx[from];
    this.vy[to] = this.vy[from];
    this.radius[to] = this.radius[from];
    this.vFree[to] = this.vFree[from];
    this.field[to] = this.field[from];
    this.level[to] = this.level[from];
    this.state[to] = this.state[from];
    this.kind[to] = this.kind[from];
    this.timer[to] = this.timer[from];
    this.enterT[to] = this.enterT[from];
    this.waited[to] = this.waited[from];
    this.standoff[to] = this.standoff[from];
    this.yielding[to] = this.yielding[from];
    this.dest[to] = this.dest[from];
    this.tag[to] = this.tag[from];
    this.id[to] = this.id[from];
  }

  speed(i: number): number {
    return Math.hypot(this.vx[i], this.vy[i]);
  }

  private grow(): void {
    const cap = this.capacity * 2;
    const f = (a: Float32Array): Float32Array => {
      const n = new Float32Array(cap);
      n.set(a);
      return n;
    };
    const i32 = (a: Int32Array): Int32Array => {
      const n = new Int32Array(cap);
      n.set(a);
      return n;
    };
    this.x = f(this.x);
    this.y = f(this.y);
    this.vx = f(this.vx);
    this.vy = f(this.vy);
    this.radius = f(this.radius);
    this.vFree = f(this.vFree);
    this.timer = f(this.timer);
    this.enterT = f(this.enterT);
    this.waited = f(this.waited);
    this.standoff = f(this.standoff);
    this.yielding = f(this.yielding);
    this.field = i32(this.field);
    this.level = i32(this.level);
    this.dest = i32(this.dest);
    this.tag = i32(this.tag);
    const s = new Uint8Array(cap);
    s.set(this.state);
    this.state = s;
    const k = new Uint8Array(cap);
    k.set(this.kind);
    this.kind = k;
    const id = new Uint32Array(cap);
    id.set(this.id);
    this.id = id;
    this.capacity = cap;
  }
}

/**
 * Integrates one pedestrian step for a set of agents sharing a walkable grid.
 *
 * The caller supplies, per agent, the floor field it should descend. Agents in
 * non-walking states (queueing, dwelling, riding) are held in place by the
 * scenario and skipped here, except that they still occupy space — which is
 * what makes a queue physically block a corridor instead of magically folding
 * into a counter.
 */
export class PedestrianEngine {
  readonly params: PedParams;
  private hash: SpatialHash;
  private neighbours: number[] = [];
  private desired: [number, number] = [0, 0];
  /** Unit heading each walker's route gives it this step ((0,0): pinned or nowhere to go). */
  private headX = new Float64Array(0);
  private headY = new Float64Array(0);
  /** Simulated time this engine has stepped through, s; drives the give-way epochs. */
  private clock = 0;
  private wallN: [number, number] = [0, 0];
  /** Local density per agent, P/m^2; exported for LOS reporting. */
  density: Float32Array;
  /** Agents put back onto walkable floor. Non-zero means check the geometry. */
  rescues = 0;

  constructor(
    params: PedParams,
    bounds: { minX: number; minY: number; maxX: number; maxY: number },
    capacity = 4096,
  ) {
    this.params = params;
    this.hash = new SpatialHash(
      bounds.minX,
      bounds.minY,
      bounds.maxX,
      bounds.maxY,
      Math.max(1, params.neighbourRadius),
      capacity,
    );
    this.density = new Float32Array(capacity);
  }

  /**
   * @param fields  floor fields indexed by `store.field[i]`
   * @param holds   per-agent flag: true = pinned (queueing/served/dwelling)
   * @param owns    per-agent flag: false = not this pass's agent, skip entirely.
   *                Multi-level buildings run one pass per floor plate, each
   *                against its own grid; without this, agents would collide
   *                with the walls of a floor they are not on.
   */
  step(
    store: PedStore,
    grid: Grid,
    fields: Float32Array[],
    dt: number,
    holds: (i: number) => boolean,
    owns: (i: number) => boolean = () => true,
  ): void {
    const p = this.params;
    const n = store.count;
    if (this.density.length < n) this.density = new Float32Array(n * 2);
    if (this.headX.length < n) {
      this.headX = new Float64Array(n * 2);
      this.headY = new Float64Array(n * 2);
    }
    // Route headings first, for everyone: who is "coming the other way"
    // depends on where the *other* walker means to go, which a single pass
    // over the agents does not know yet.
    for (let i = 0; i < n; i++) {
      let hx = 0;
      let hy = 0;
      if (owns(i) && !holds(i) && !grid.isBlockedAt(store.x[i], store.y[i])) {
        const field = fields[store.field[i]] ?? fields[0];
        if (grid.descent(field, store.x[i], store.y[i], this.desired)) {
          hx = this.desired[0];
          hy = this.desired[1];
        }
      }
      this.headX[i] = hx;
      this.headY[i] = hy;
    }
    this.clock += dt;
    const epoch = Math.floor(this.clock / Math.max(1, p.yieldEpoch));

    this.hash.clear();
    for (let i = 0; i < n; i++) if (owns(i)) this.hash.insert(i, store.x[i], store.y[i]);

    const r = p.neighbourRadius;
    for (let i = 0; i < n; i++) {
      if (!owns(i)) continue;
      const xi = store.x[i];
      const yi = store.y[i];
      const ri = store.radius[i];
      const count = this.hash.query(xi, yi, r, this.neighbours, 48);

      // Local density from the neighbour count inside the query disc; the
      // self term keeps an isolated walker at a sane non-zero density.
      this.density[i] = count / (Math.PI * r * r);

      const pinned = holds(i);
      let ax = 0;
      let ay = 0;
      // Unit heading the agent wants to walk in; (0,0) when it has none.
      let hx = 0;
      let hy = 0;

      // Recovery: an agent inside geometry can never descend its floor field,
      // so it would stand still for the rest of the run and silently bias the
      // occupancy and egress numbers. Put it back on walkable floor instead.
      if (grid.isBlockedAt(xi, yi)) {
        const free = grid.nearestFreeCell(xi, yi);
        if (free >= 0) {
          store.x[i] = grid.centreX(free);
          store.y[i] = grid.centreY(free);
          store.vx[i] = 0;
          store.vy[i] = 0;
          this.rescues++;
          continue;
        }
      }

      // Route heading (what others read as this walker's direction of travel).
      const rx = this.headX[i];
      const ry = this.headY[i];
      if (!pinned) {
        hx = rx;
        hy = ry;
        const ok = hx !== 0 || hy !== 0;
        let vTarget = store.vFree[i];
        if (p.fdWeight > 0) {
          const vFd = weidmannSpeed(store.vFree[i], Math.max(0.05, this.density[i]));
          vTarget = store.vFree[i] * (1 - p.fdWeight) + vFd * p.fdWeight;
        }
        if (!ok) vTarget = 0;
        if (ok && store.yielding[i] > 0) {
          // Giving way: step back and to the right, out of the line the other
          // side needs, instead of pressing on.
          store.yielding[i] -= dt;
          // In the open: back and to the right. Inside a neck there is no
          // "to the right" — walk straight back out of it.
          const tight = grid.wallClearance(xi, yi) - ri < 0.35;
          const bx = tight ? -rx : -0.25 * rx + ry;
          const by = tight ? -ry : -0.25 * ry - rx;
          const bl = Math.hypot(bx, by);
          hx = bx / bl;
          hy = by / bl;
          vTarget = Math.min(vTarget, YIELD_SPEED);
        }
        ax += (hx * vTarget - store.vx[i]) / p.tau;
        ay += (hy * vTarget - store.vy[i]) / p.tau;
      } else {
        // Pinned agents still shed velocity rather than teleport to rest.
        ax += -store.vx[i] / Math.max(0.1, p.tau);
        ay += -store.vy[i] / Math.max(0.1, p.tau);
      }

      // Social repulsion + contact.
      const vi = Math.hypot(store.vx[i], store.vy[i]);
      // Give-way bookkeeping: is someone coming the other way right in front,
      // and how do the two sides compare around here?
      const weighs = p.yieldAfter > 0 && !pinned && (rx !== 0 || ry !== 0) && store.yielding[i] <= 0;
      let facing = false;
      let mine = 1;
      let theirs = 0;
      let follow = 0;
      for (let k = 0; k < count; k++) {
        const j = this.neighbours[k];
        if (j === i) continue;
        if (store.level[j] !== store.level[i]) continue;
        let dx = xi - store.x[j];
        let dy = yi - store.y[j];
        let d = Math.hypot(dx, dy);
        if (d < 1e-4) {
          // Exactly coincident: nudge deterministically by id order.
          dx = store.id[i] > store.id[j] ? 1e-3 : -1e-3;
          dy = 0;
          d = 1e-3;
        }
        const nx = dx / d;
        const ny = dy / d;
        const rsum = ri + store.radius[j];
        if (weighs && d < YIELD_RADIUS) {
          const along = this.headX[j] * rx + this.headY[j] * ry;
          if (along > 0.5) {
            mine++;
            // The person in front of me, going my way, is standing aside: so
            // do I. Otherwise the place they vacate is refilled from behind
            // within a second and the other side never gets through.
            if (d < 1.6 && -(nx * rx + ny * ry) > 0.3 && store.yielding[j] > follow) follow = store.yielding[j];
          } else if (along < -0.5 && store.yielding[j] <= 0) {
            theirs++;
            // In front of me, within a step, and I am going nowhere: a standoff.
            if (d < rsum + 0.7 && -(nx * rx + ny * ry) > 0.5) facing = true;
          }
        }
        let aniso = 1;
        if (p.lambda < 1 && vi > 1e-3) {
          const cosPhi = (-nx * store.vx[i] - ny * store.vy[i]) / vi;
          aniso = p.lambda + (1 - p.lambda) * 0.5 * (1 + cosPhi);
        }
        const mag = p.socialA * Math.exp((rsum - d) / p.socialB) * aniso;
        ax += mag * nx;
        ay += mag * ny;
        // Evasion. Plain social force pushes two people who meet head-on
        // straight back along their line of approach: neither yields
        // sideways, so in a doorway or at a busy node opposing streams lock,
        // the knot's density rises, the fundamental-diagram cap slows
        // everyone inside it, and it grows until the floor is full. People do
        // not do that — they step aside, to a conventional side when someone
        // is coming at them and around whichever side is nearer when someone
        // is standing in the way.
        if ((hx !== 0 || hy !== 0) && d < rsum + EVADE_RANGE) {
          const ahead = -(nx * hx + ny * hy); // > 0: j is in front of me
          if (ahead > 0.35) {
            const closing = store.vx[j] * hx + store.vy[j] * hy; // j's speed along my heading
            if (closing < 0.2) {
              let lx = hy; // my right-hand side
              let ly = -hx;
              if (closing > -0.2 && nx * lx + ny * ly < 0) {
                // Standing obstacle that I am already left of: pass on the left.
                lx = -lx;
                ly = -ly;
              }
              ax += EVADE_GAIN * mag * lx;
              ay += EVADE_GAIN * mag * ly;
            }
          }
        }
        if (d < rsum) {
          const overlap = rsum - d;
          ax += p.contactK * overlap * nx;
          ay += p.contactK * overlap * ny;
        }
      }

      if (weighs && follow > 0.3) {
        store.yielding[i] = follow;
        store.standoff[i] = 0;
      } else if (weighs) {
        if (facing && vi < 0.2) store.standoff[i] += dt;
        else store.standoff[i] = Math.max(0, store.standoff[i] - 2 * dt);
        if (store.standoff[i] > p.yieldAfter) {
          // The larger group keeps going and the smaller one stands aside;
          // when they are about even, the direction whose turn it is goes.
          const lose =
            theirs >= mine + YIELD_MARGIN || (theirs > mine - YIELD_MARGIN && !directionHasTurn(rx, ry, epoch));
          store.standoff[i] = 0;
          // A little spread, so a row of walkers does not step back in unison and return in unison.
          if (lose) store.yielding[i] = YIELD_TIME * (0.75 + 0.5 * ((store.id[i] * 0.618034) % 1));
        }
      }

      // Wall repulsion from the cached obstacle-distance field. The cheap
      // scalar clearance is read first: in an open hall most pedestrians are
      // nowhere near a wall, and computing the gradient for all of them was
      // pure waste (two extra field samples per agent per step).
      const clearance = Math.max(0.02, grid.wallClearance(xi, yi) - ri);
      if (clearance < 1.2) {
        grid.wallPush(xi, yi, this.wallN);
        const mag = p.wallA * Math.exp(-clearance / p.wallB);
        ax += mag * this.wallN[0];
        ay += mag * this.wallN[1];
      }

      // Clamp acceleration, integrate, clamp speed.
      const am = Math.hypot(ax, ay);
      const cap = p.maxAccel * (pinned ? 2 : 1);
      if (am > cap) {
        ax = (ax / am) * cap;
        ay = (ay / am) * cap;
      }
      store.vx[i] += ax * dt;
      store.vy[i] += ay * dt;
      const vm = Math.hypot(store.vx[i], store.vy[i]);
      const vmax = store.vFree[i] * 1.3;
      if (vm > vmax) {
        store.vx[i] = (store.vx[i] / vm) * vmax;
        store.vy[i] = (store.vy[i] / vm) * vmax;
      }
      const nxp = store.x[i] + store.vx[i] * dt;
      const nyp = store.y[i] + store.vy[i] * dt;
      // Reject moves into obstacles axis-by-axis so walls slide, not stick.
      if (!grid.isBlockedAt(nxp, store.y[i])) store.x[i] = nxp;
      else store.vx[i] *= -0.1;
      if (!grid.isBlockedAt(store.x[i], nyp)) store.y[i] = nyp;
      else store.vy[i] *= -0.1;

      if (store.speed(i) < 0.15 && !pinned) store.waited[i] += dt;
    }

    this.resolveOverlaps(store, grid, owns);
  }

  /**
   * Positional relaxation: push apart bodies that still intersect.
   * One Gauss-Seidel sweep is enough at dt<=0.1 s and is what keeps the
   * explicit integrator usable in jam conditions.
   */
  private resolveOverlaps(store: PedStore, grid: Grid, owns: (i: number) => boolean): void {
    const n = store.count;
    this.hash.clear();
    for (let i = 0; i < n; i++) if (owns(i)) this.hash.insert(i, store.x[i], store.y[i]);
    for (let i = 0; i < n; i++) {
      if (!owns(i)) continue;
      const count = this.hash.query(store.x[i], store.y[i], 1.0, this.neighbours, 16);
      for (let k = 0; k < count; k++) {
        const j = this.neighbours[k];
        if (j <= i) continue;
        if (store.level[j] !== store.level[i]) continue;
        const dx = store.x[j] - store.x[i];
        const dy = store.y[j] - store.y[i];
        const d = Math.hypot(dx, dy);
        const rsum = (store.radius[i] + store.radius[j]) * 0.92;
        if (d >= rsum || d < 1e-6) continue;
        const push = (rsum - d) * 0.5;
        const nx = dx / d;
        const ny = dy / d;
        const xi = store.x[i] - nx * push;
        const yi = store.y[i] - ny * push;
        const xj = store.x[j] + nx * push;
        const yj = store.y[j] + ny * push;
        if (!grid.isBlockedAt(xi, yi)) {
          store.x[i] = xi;
          store.y[i] = yi;
        }
        if (!grid.isBlockedAt(xj, yj)) {
          store.x[j] = xj;
          store.y[j] = yj;
        }
      }
    }
  }
}

/** Sample a heterogeneous free walking speed, truncated to a plausible range. */
export function sampleFreeSpeed(rng: Rng, mean = PED_FREE_SPEED, sd = PED_FREE_SPEED_SD): number {
  return rng.normalClamped(mean, sd, 0.6, 2.2);
}

/**
 * Bottleneck capacity from the specific flow rate, persons/(m*s).
 * Weidmann's maximum specific flow is ~1.22 P/(m*s); codes commonly design to
 * 1.3-1.4 P/(m*s) for doors. Used for the analytic cross-check on exits.
 */
export function doorCapacity(widthM: number, specificFlow = 1.22): number {
  return widthM * specificFlow;
}
