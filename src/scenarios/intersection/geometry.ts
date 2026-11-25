import { LaneNetwork, type Movement } from '../../models/lane-network';
import type { BlockShape, Bounds, MarkerShape, PathShape } from '../../core/types';

/**
 * Procedural 4-arm signalised intersection.
 *
 * Arms are indexed 0=N, 1=E, 2=S, 3=W. For arm `a` the inbound travel
 * direction is f_a = (-sin(a*90), -cos(a*90)) and the driver's right-hand side
 * is rotate_right(f_a) — so right-hand traffic falls out of the algebra and the
 * same code builds every arm. Movements: through -> arm (a+2)%4,
 * left -> (a+1)%4, right -> (a+3)%4, which is also the convention
 * `tmcToOd()` uses when turning-movement counts are imported.
 *
 * Signal groups: vehicles use `arm*2 + (left ? 1 : 0)` (0..7), pedestrians use
 * `8 + arm` (8..11) for the crosswalk across that arm's roadway.
 */

export const VEH_GROUP = (arm: number, left: boolean): number => arm * 2 + (left ? 1 : 0);
export const PED_GROUP = (arm: number): number => 8 + arm;
export const SIGNAL_GROUP_COUNT = 12;

export interface IntersectionOptions {
  lanesPerApproach: number;
  /**
   * Approach lanes per arm [N, E, S, W], for junctions where a major road
   * meets a minor one. Missing entries fall back to `lanesPerApproach`.
   */
  lanesByArm?: readonly (number | undefined)[];
  laneWidth: number;
  approachLength: number;
  crosswalkWidth: number;
  speedLimit: number;
  /** Separate protected left phase; when false, lefts are permissive. */
  protectedLeft: boolean;
}

export interface ConnectorInfo {
  laneId: number;
  fromArm: number;
  toArm: number;
  movement: Movement;
  group: number;
}

export interface CrosswalkInfo {
  /** Crosswalk index == the arm whose roadway it crosses. */
  arm: number;
  laneId: number;
  group: number;
  length: number;
  /** Endpoints, for drawing the waiting areas. */
  ax: number;
  ay: number;
  bx: number;
  by: number;
}

export interface IntersectionGeometry {
  net: LaneNetwork;
  opts: IntersectionOptions;
  junctionHalf: number;
  stopLine: number;
  /** [arm][lane] -> lane id, lane 0 nearest the centreline. */
  approaches: number[][];
  exits: number[][];
  connectors: ConnectorInfo[];
  crosswalks: CrosswalkInfo[];
  blocks: BlockShape[];
  paths: PathShape[];
  markers: MarkerShape[];
  bounds: Bounds;
  /** Signal-head positions per vehicle group, for the renderer. */
  signalHeads: { group: number; x: number; y: number }[];
}

function armFrame(a: number): { fx: number; fy: number; rx: number; ry: number } {
  const th = (a * Math.PI) / 2;
  const fx = -Math.sin(th);
  const fy = -Math.cos(th);
  // rotate_right((x, y)) = (y, -x)
  return { fx: round6(fx), fy: round6(fy), rx: round6(fy), ry: round6(-fx) };
}

function round6(v: number): number {
  return Math.abs(v) < 1e-9 ? 0 : Math.round(v * 1e6) / 1e6;
}

/**
 * Movements a given inbound lane may serve.
 *
 * Channelisation follows normal practice: an exclusive left lane next to the
 * centreline, a *shared* through+right kerb lane, and any remaining lanes
 * through-only. An exclusive right-turn lane is only justified by heavy right
 * volumes; assuming one on every approach strands a whole lane of capacity and
 * makes the through movement the artificial bottleneck.
 */
export function movementsForLane(lane: number, lanes: number): Movement[] {
  if (lanes <= 1) return ['L', 'T', 'R'];
  if (lanes === 2) return lane === 0 ? ['L', 'T'] : ['T', 'R'];
  if (lane === 0) return ['L'];
  if (lane === lanes - 1) return ['T', 'R'];
  return ['T'];
}

/** Quadratic Bezier through the tangent intersection, sampled into a polyline. */
function turnCurve(
  x0: number,
  y0: number,
  h0x: number,
  h0y: number,
  x1: number,
  y1: number,
  h1x: number,
  h1y: number,
  segments: number,
): number[] {
  // Control point: intersection of the two tangent rays, falling back to the
  // midpoint when they are parallel (through movements).
  const denom = h0x * h1y - h0y * h1x;
  let cx = (x0 + x1) / 2;
  let cy = (y0 + y1) / 2;
  if (Math.abs(denom) > 1e-9) {
    const t = ((x1 - x0) * h1y - (y1 - y0) * h1x) / denom;
    cx = x0 + h0x * t;
    cy = y0 + h0y * t;
  }
  const pts: number[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const mt = 1 - t;
    pts.push(mt * mt * x0 + 2 * mt * t * cx + t * t * x1);
    pts.push(mt * mt * y0 + 2 * mt * t * cy + t * t * y1);
  }
  return pts;
}

export function buildIntersection(opts: IntersectionOptions): IntersectionGeometry {
  const base = Math.max(1, Math.round(opts.lanesPerApproach));
  // Approach lanes per arm, and the lanes that receive traffic on each arm.
  // An exit carries at least as many lanes as the opposite approach, so every
  // through lane keeps its own receiving lane and no merge is invented inside
  // the junction box.
  const nIn = [0, 1, 2, 3].map((a) => {
    const v = opts.lanesByArm?.[a];
    return Math.max(1, Math.min(6, Math.round(typeof v === 'number' && Number.isFinite(v) ? v : base)));
  });
  const nOut = [0, 1, 2, 3].map((a) => Math.max(nIn[a], nIn[(a + 2) % 4]));
  const w = opts.laneWidth;
  const junctionHalf = Math.max(...nOut) * w;
  const stopLine = junctionHalf + opts.crosswalkWidth;
  const L = opts.approachLength;
  const net = new LaneNetwork();
  const approaches: number[][] = [[], [], [], []];
  const exits: number[][] = [[], [], [], []];
  const connectors: ConnectorInfo[] = [];
  const crosswalks: CrosswalkInfo[] = [];
  const blocks: BlockShape[] = [];
  const paths: PathShape[] = [];
  const markers: MarkerShape[] = [];
  const signalHeads: { group: number; x: number; y: number }[] = [];

  // --- inbound and outbound lanes ------------------------------------------
  for (let a = 0; a < 4; a++) {
    const { fx, fy, rx, ry } = armFrame(a);
    const n = nIn[a];
    for (let i = 0; i < n; i++) {
      const off = (i + 0.5) * w;
      const sx = -fx * (stopLine + L) + rx * off;
      const sy = -fy * (stopLine + L) + ry * off;
      const ex = -fx * stopLine + rx * off;
      const ey = -fy * stopLine + ry * off;
      const movements = movementsForLane(i, n);
      const id = net.add({
        key: `in-${a}-${i}`,
        points: [sx, sy, ex, ey],
        width: w,
        role: 'approach',
        movement: movements.length === 1 ? movements[0] : 'X',
        arm: a,
        vLimit: opts.speedLimit,
      });
      approaches[a].push(id);
    }
    for (let i = 0; i < nOut[a]; i++) {
      const off = (i + 0.5) * w;
      // Departures sit on the right-hand side of the *outbound* direction.
      const sx = -fx * stopLine - rx * off;
      const sy = -fy * stopLine - ry * off;
      const ex = -fx * (stopLine + L) - rx * off;
      const ey = -fy * (stopLine + L) - ry * off;
      const id = net.add({
        key: `out-${a}-${i}`,
        points: [sx, sy, ex, ey],
        width: w,
        role: 'exit',
        arm: a,
        vLimit: opts.speedLimit,
      });
      exits[a].push(id);
    }
    // Lane-change adjacency on the approach (lane 0 is innermost).
    for (let i = 0; i + 1 < n; i++) net.neighbours(approaches[a][i], approaches[a][i + 1]);
  }

  // --- connectors through the junction -------------------------------------
  const movementTargets: Record<string, (a: number) => number> = {
    T: (a) => (a + 2) % 4,
    L: (a) => (a + 1) % 4,
    R: (a) => (a + 3) % 4,
  };
  for (let a = 0; a < 4; a++) {
    const { fx, fy } = armFrame(a);
    const n = nIn[a];
    for (let i = 0; i < n; i++) {
      const inLane = net.lane(approaches[a][i]);
      const p0x = inLane.points[inLane.points.length - 2];
      const p0y = inLane.points[inLane.points.length - 1];
      for (const mv of movementsForLane(i, n)) {
        const b = movementTargets[mv](a);
        // Target exit lane: through keeps its index, left takes the innermost,
        // right the outermost — standard channelisation.
        const exitIdx = mv === 'T' ? Math.min(i, nOut[b] - 1) : mv === 'L' ? 0 : nOut[b] - 1;
        const outLane = net.lane(exits[b][exitIdx]);
        const p1x = outLane.points[0];
        const p1y = outLane.points[1];
        const fb = armFrame(b);
        const pts = turnCurve(p0x, p0y, fx, fy, p1x, p1y, -fb.fx, -fb.fy, mv === 'T' ? 2 : 10);
        const group = VEH_GROUP(a, mv === 'L' && opts.protectedLeft);
        const id = net.add({
          key: `conn-${a}-${i}-${mv}`,
          points: pts,
          width: w,
          role: 'connector',
          movement: mv as Movement,
          arm: a,
          signalGroup: group,
          vLimit: mv === 'T' ? opts.speedLimit : Math.min(opts.speedLimit, 7),
        });
        net.link(approaches[a][i], id);
        net.link(id, exits[b][exitIdx]);
        connectors.push({ laneId: id, fromArm: a, toArm: b, movement: mv as Movement, group });
      }
    }
    signalHeads.push({
      group: VEH_GROUP(a, false),
      x: -armFrame(a).fx * stopLine + armFrame(a).rx * (n * w + 1.2),
      y: -armFrame(a).fy * stopLine + armFrame(a).ry * (n * w + 1.2),
    });
    if (opts.protectedLeft) {
      signalHeads.push({
        group: VEH_GROUP(a, true),
        x: -armFrame(a).fx * stopLine + armFrame(a).rx * (n * w + 2.6),
        y: -armFrame(a).fy * stopLine + armFrame(a).ry * (n * w + 2.6),
      });
    }
  }

  // --- crosswalks ----------------------------------------------------------
  // The crosswalk across arm `a` sits just outside the junction box on that
  // leg and is walked perpendicular to the arm axis.
  for (let a = 0; a < 4; a++) {
    const { fx, fy, rx, ry } = armFrame(a);
    const d = junctionHalf + opts.crosswalkWidth / 2;
    const half = junctionHalf + 1.5;
    const ax = -fx * d + rx * half;
    const ay = -fy * d + ry * half;
    const bx = -fx * d - rx * half;
    const by = -fy * d - ry * half;
    const id = net.add({
      key: `xwalk-${a}`,
      points: [ax, ay, bx, by],
      width: opts.crosswalkWidth,
      role: 'crosswalk',
      movement: 'X',
      arm: a,
      signalGroup: PED_GROUP(a),
      crossingId: a,
    });
    crosswalks.push({
      arm: a,
      laneId: id,
      group: PED_GROUP(a),
      length: Math.hypot(bx - ax, by - ay),
      ax,
      ay,
      bx,
      by,
    });
    paths.push({
      id: `xwalk-${a}`,
      points: [ax, ay, bx, by],
      z: 0.02,
      width: opts.crosswalkWidth,
      color: 0xf1f5f9,
      dash: 0.8,
      role: 'crosswalk',
    });
    markers.push({
      id: `ped-signal-${a}`,
      x: ax * 1.02,
      y: ay * 1.02,
      z: 0,
      kind: 'signal',
      label: `行人相位 ${['N', 'E', 'S', 'W'][a]}`,
      color: 0x38bdf8,
      size: 0.5,
    });
  }

  net.computeConflicts(['connector', 'crosswalk']);

  // --- static geometry for the renderer ------------------------------------
  const extent = stopLine + L;
  // Carriageway slabs per arm plus the junction box.
  for (let a = 0; a < 4; a++) {
    const { fx, fy, rx, ry } = armFrame(a);
    const n = nIn[a];
    // Inbound lanes lie on the +r side of the centre line, outbound on -r.
    const inHalf = n * w;
    const outHalf = nOut[a] * w;
    const cx = -fx * ((stopLine + extent) / 2);
    const cy = -fy * ((stopLine + extent) / 2);
    const len = extent - stopLine + opts.crosswalkWidth;
    const along = len / 2;
    const ring = [
      cx + fx * along + rx * inHalf,
      cy + fy * along + ry * inHalf,
      cx - fx * along + rx * inHalf,
      cy - fy * along + ry * inHalf,
      cx - fx * along - rx * outHalf,
      cy - fy * along - ry * outHalf,
      cx + fx * along - rx * outHalf,
      cy + fy * along - ry * outHalf,
    ];
    blocks.push({ ring, z: -0.02, height: 0.02, color: 0x2b3240, role: 'carriageway' });
    // Lane markings between inbound lanes.
    for (let i = 1; i < n; i++) {
      const off = i * w;
      paths.push({
        id: `mark-in-${a}-${i}`,
        points: [
          -fx * (stopLine + L) + rx * off,
          -fy * (stopLine + L) + ry * off,
          -fx * stopLine + rx * off,
          -fy * stopLine + ry * off,
        ],
        z: 0.01,
        width: 0.14,
        color: 0xcbd5e1,
        dash: 3,
        role: 'lane-mark',
      });
    }
    // Centre line.
    paths.push({
      id: `mark-centre-${a}`,
      points: [-fx * (stopLine + L), -fy * (stopLine + L), -fx * stopLine, -fy * stopLine],
      z: 0.01,
      width: 0.18,
      color: 0xfacc15,
      role: 'centre-line',
    });
    // Stop line.
    paths.push({
      id: `stopline-${a}`,
      points: [
        -fx * stopLine + rx * (n * w),
        -fy * stopLine + ry * (n * w),
        -fx * stopLine,
        -fy * stopLine,
      ],
      z: 0.012,
      width: 0.4,
      color: 0xe2e8f0,
      role: 'stop-line',
    });
    // Corner sidewalk blocks, for visual context and ped waiting areas.
    const cornerX = -fx * (junctionHalf + opts.crosswalkWidth + 6) + rx * (junctionHalf + 7);
    const cornerY = -fy * (junctionHalf + opts.crosswalkWidth + 6) + ry * (junctionHalf + 7);
    blocks.push({
      ring: [
        cornerX - 6,
        cornerY - 6,
        cornerX + 6,
        cornerY - 6,
        cornerX + 6,
        cornerY + 6,
        cornerX - 6,
        cornerY + 6,
      ],
      z: 0,
      height: 0.14,
      color: 0x3f4654,
      role: 'sidewalk',
    });
  }
  blocks.push({
    ring: [
      -junctionHalf,
      -junctionHalf,
      junctionHalf,
      -junctionHalf,
      junctionHalf,
      junctionHalf,
      -junctionHalf,
      junctionHalf,
    ],
    z: -0.015,
    height: 0.02,
    color: 0x323a49,
    role: 'junction',
  });

  const bounds: Bounds = { minX: -extent, minY: -extent, maxX: extent, maxY: extent };
  return {
    net,
    opts,
    junctionHalf,
    stopLine,
    approaches,
    exits,
    connectors,
    crosswalks,
    blocks,
    paths,
    markers,
    bounds,
    signalHeads,
  };
}
