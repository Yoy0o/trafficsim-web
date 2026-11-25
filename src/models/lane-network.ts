import { polylineAt, polylineLength } from '../core/math';

/**
 * Lane-level road network.
 *
 * Shape follows the OpenDRIVE / SUMO convention — a lane is a directed
 * centreline with explicit successor *connections* through the junction — so an
 * imported `net.xml` or `.xodr` maps onto it without a translation layer, and
 * an OSM-derived network only needs lane counts and turn restrictions.
 *
 * Conflicts between internal (junction) lanes are computed geometrically once
 * at build time: every crossing pair gets the arc-length position on both
 * lanes, which is all the right-of-way logic needs at run time.
 */

export type LaneRole = 'approach' | 'connector' | 'exit' | 'crosswalk' | 'bike';
export type Movement = 'L' | 'T' | 'R' | 'U' | 'X';

export interface LaneConflict {
  /** The other lane. */
  lane: number;
  /** Arc length of the crossing on this lane, m. */
  sSelf: number;
  /** Arc length of the crossing on the other lane, m. */
  sOther: number;
  /**
   * Right of way: 0 = this lane yields, 1 = equal (first-come), 2 = this lane
   * has priority. Set by the scenario from the signal plan and turn type.
   */
  priority: 0 | 1 | 2;
}

export interface Lane {
  id: number;
  key: string;
  points: number[];
  length: number;
  width: number;
  role: LaneRole;
  movement: Movement;
  /** Approach/exit arm index (0..3 for a 4-arm junction), -1 if n/a. */
  arm: number;
  /** Successor lanes, in route order. */
  next: number[];
  /** Predecessor lanes. */
  prev: number[];
  /** Adjacent lanes usable for lane changes (same direction). */
  left: number;
  right: number;
  /** Signal group that gates *entry* into this lane; -1 = uncontrolled. */
  signalGroup: number;
  vLimit: number;
  conflicts: LaneConflict[];
  /** Crosswalk lanes reference the pedestrian crossing area they overlap. */
  crossingId: number;
}

export interface LaneSpec {
  key: string;
  points: number[];
  width?: number;
  role: LaneRole;
  movement?: Movement;
  arm?: number;
  signalGroup?: number;
  vLimit?: number;
  crossingId?: number;
}

export class LaneNetwork {
  readonly lanes: Lane[] = [];
  private byKey = new Map<string, number>();
  private tmp: [number, number, number] = [0, 0, 0];

  add(spec: LaneSpec): number {
    const id = this.lanes.length;
    const lane: Lane = {
      id,
      key: spec.key,
      points: spec.points,
      length: polylineLength(spec.points),
      width: spec.width ?? 3.25,
      role: spec.role,
      movement: spec.movement ?? 'X',
      arm: spec.arm ?? -1,
      next: [],
      prev: [],
      left: -1,
      right: -1,
      signalGroup: spec.signalGroup ?? -1,
      vLimit: spec.vLimit ?? 13.9,
      conflicts: [],
      crossingId: spec.crossingId ?? -1,
    };
    this.lanes.push(lane);
    this.byKey.set(spec.key, id);
    return id;
  }

  id(key: string): number {
    const v = this.byKey.get(key);
    if (v === undefined) throw new Error(`unknown lane: ${key}`);
    return v;
  }

  lane(id: number): Lane {
    return this.lanes[id];
  }

  link(from: number, to: number): void {
    const a = this.lanes[from];
    const b = this.lanes[to];
    if (!a.next.includes(to)) a.next.push(to);
    if (!b.prev.includes(from)) b.prev.push(from);
  }

  /** Declare two lanes side by side (left/right of each other). */
  neighbours(leftLane: number, rightLane: number): void {
    this.lanes[leftLane].right = rightLane;
    this.lanes[rightLane].left = leftLane;
  }

  /** World position + heading at arc length `s` on a lane. */
  pose(laneId: number, s: number, out: [number, number, number]): void {
    polylineAt(this.lanes[laneId].points, s, out);
  }

  /** Lateral offset pose, used to draw a vehicle mid lane-change. */
  poseOffset(laneId: number, s: number, lateral: number, out: [number, number, number]): void {
    polylineAt(this.lanes[laneId].points, s, this.tmp);
    const h = this.tmp[2];
    out[0] = this.tmp[0] - Math.sin(h) * lateral;
    out[1] = this.tmp[1] + Math.cos(h) * lateral;
    out[2] = h;
  }

  /**
   * Compute geometric conflicts between every pair of lanes in `roles`.
   * Default priority is 1 (first-come); the scenario overrides it from the
   * signal plan and the turn types.
   */
  computeConflicts(roles: LaneRole[] = ['connector', 'crosswalk']): void {
    const ids = this.lanes.filter((l) => roles.includes(l.role)).map((l) => l.id);
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = this.lanes[ids[i]];
        const b = this.lanes[ids[j]];
        // Lanes that share an origin or a destination merge rather than cross;
        // car-following on the shared successor handles those.
        if (a.prev.some((p) => b.prev.includes(p))) continue;
        const hit = crossPolylines(a.points, b.points);
        if (!hit) continue;
        a.conflicts.push({ lane: b.id, sSelf: hit[0], sOther: hit[1], priority: 1 });
        b.conflicts.push({ lane: a.id, sSelf: hit[1], sOther: hit[0], priority: 1 });
      }
    }
  }

  setConflictPriority(laneId: number, otherId: number, priority: 0 | 1 | 2): void {
    for (const c of this.lanes[laneId].conflicts) {
      if (c.lane === otherId) c.priority = priority;
    }
  }

  /** All lanes with the given role. */
  withRole(role: LaneRole): Lane[] {
    return this.lanes.filter((l) => l.role === role);
  }

  /**
   * Build a route from an approach lane to an exit arm by walking successors.
   * Returns null if no connector serves that movement.
   */
  route(approach: number, exitArm: number): number[] | null {
    const start = this.lanes[approach];
    for (const connId of start.next) {
      const conn = this.lanes[connId];
      for (const exitId of conn.next) {
        if (this.lanes[exitId].arm === exitArm) return [approach, connId, exitId];
      }
    }
    return null;
  }
}

/**
 * First crossing point of two polylines, as arc lengths on each.
 * Returns null when they do not cross.
 */
export function crossPolylines(a: readonly number[], b: readonly number[]): [number, number] | null {
  let sa = 0;
  for (let i = 2; i < a.length; i += 2) {
    const ax0 = a[i - 2];
    const ay0 = a[i - 1];
    const ax1 = a[i];
    const ay1 = a[i + 1];
    const la = Math.hypot(ax1 - ax0, ay1 - ay0);
    let sb = 0;
    for (let j = 2; j < b.length; j += 2) {
      const bx0 = b[j - 2];
      const by0 = b[j - 1];
      const bx1 = b[j];
      const by1 = b[j + 1];
      const lb = Math.hypot(bx1 - bx0, by1 - by0);
      const hit = segIntersect(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1);
      if (hit) return [sa + hit[0] * la, sb + hit[1] * lb];
      sb += lb;
    }
    sa += la;
  }
  return null;
}

/** Segment intersection; returns the two parametric positions or null. */
export function segIntersect(
  ax0: number,
  ay0: number,
  ax1: number,
  ay1: number,
  bx0: number,
  by0: number,
  bx1: number,
  by1: number,
): [number, number] | null {
  const rx = ax1 - ax0;
  const ry = ay1 - ay0;
  const sx = bx1 - bx0;
  const sy = by1 - by0;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-12) return null; // parallel
  const t = ((bx0 - ax0) * sy - (by0 - ay0) * sx) / denom;
  const u = ((bx0 - ax0) * ry - (by0 - ay0) * rx) / denom;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return [t, u];
}

/**
 * Per-lane ordered vehicle lists, rebuilt each step.
 *
 * Car-following needs the immediate leader; maintaining a sorted list per lane
 * costs one pass and removes the need for any spatial search along a lane. The
 * lists hold *store indices*, so they must be rebuilt after any removal.
 */
export class LaneOccupancy {
  /** laneId -> store indices, ordered by decreasing s (front of queue first). */
  readonly lanes: number[][];

  constructor(laneCount: number) {
    this.lanes = Array.from({ length: laneCount }, () => []);
  }

  rebuild(count: number, laneOf: Int32Array, sOf: Float32Array): void {
    for (const list of this.lanes) list.length = 0;
    for (let i = 0; i < count; i++) {
      const l = laneOf[i];
      if (l >= 0 && l < this.lanes.length) this.lanes[l].push(i);
    }
    for (const list of this.lanes) list.sort((p, q) => sOf[q] - sOf[p]);
  }

  /** Vehicle immediately ahead of store index `i` on its lane, or -1. */
  leaderOf(laneId: number, i: number): number {
    const list = this.lanes[laneId];
    const pos = list.indexOf(i);
    if (pos <= 0) return -1;
    return list[pos - 1];
  }

  /** Front-most vehicle on a lane, or -1. */
  front(laneId: number): number {
    const list = this.lanes[laneId];
    return list.length > 0 ? list[0] : -1;
  }

  /** Rear-most vehicle on a lane, or -1. */
  back(laneId: number): number {
    const list = this.lanes[laneId];
    return list.length > 0 ? list[list.length - 1] : -1;
  }

  count(laneId: number): number {
    return this.lanes[laneId].length;
  }
}
