import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { Grid } from '../src/core/grid';
import {
  CRITICAL_GAP,
  DEFAULT_IDM,
  gapAccepted,
  idmAccel,
  idmEquilibriumGap,
  laneCapacityPerHour,
  laneFlowAtSpeed,
  mobilChange,
  websterDelay,
} from '../src/models/vehicle';
import {
  FixedTimeController,
  MaxPressureController,
  SignalState,
  websterCycle,
  websterPlan,
  websterSplits,
  type DetectorReading,
} from '../src/models/signal';
import { PED_JAM_DENSITY, doorCapacity, weidmannSpeed } from '../src/models/pedestrian';
import { DEFAULT_MAPF, ReservationTable, dirBetween, spaceTimeAStar } from '../src/models/mapf';
import { ServicePoint } from '../src/models/service-point';
import { TaskPool, dispatchTasks } from '../src/models/dispatch';
import { crossPolylines, segIntersect } from '../src/models/lane-network';
import { mmcWait } from '../src/core/metrics';

describe('IDM', () => {
  it('accelerates towards the desired speed when unobstructed', () => {
    const a = idmAccel(0, Infinity, 0, DEFAULT_IDM);
    expect(a).toBeCloseTo(DEFAULT_IDM.a, 6);
    const atDesired = idmAccel(DEFAULT_IDM.v0, Infinity, 0, DEFAULT_IDM);
    expect(Math.abs(atDesired)).toBeLessThan(1e-9);
  });

  it('has zero acceleration at its equilibrium gap (model self-consistency)', () => {
    for (const v of [2, 5, 8, 11]) {
      const gap = idmEquilibriumGap(v, DEFAULT_IDM);
      const acc = idmAccel(v, gap, 0, DEFAULT_IDM);
      expect(Math.abs(acc)).toBeLessThan(1e-6);
    }
  });

  it('brakes when the gap closes and never exceeds the braking limit', () => {
    const acc = idmAccel(14, 3, 14, DEFAULT_IDM);
    expect(acc).toBeLessThan(-2);
    expect(acc).toBeGreaterThanOrEqual(-7.0001);
  });

  it('is collision-free over a long two-car following simulation', () => {
    // Leader brakes hard from 14 m/s; the follower must not overlap it.
    const dt = 0.1;
    let leadV = 14;
    let leadS = 40;
    let followV = 14;
    let followS = 0;
    let minGap = Infinity;
    for (let i = 0; i < 1200; i++) {
      const brake = i > 100 && i < 220 ? -4 : leadV < 14 ? 1 : 0;
      leadV = Math.max(0, leadV + brake * dt);
      leadS += leadV * dt;
      const gap = leadS - followS - 4.6;
      minGap = Math.min(minGap, gap);
      const acc = idmAccel(followV, gap, followV - leadV, DEFAULT_IDM);
      followV = Math.max(0, followV + acc * dt);
      followS += followV * dt;
    }
    expect(minGap).toBeGreaterThan(0);
  });

  it('derives a saturation flow in the observed range, below free speed', () => {
    // HCM base saturation flow is ~1900 veh/h/lane; it occurs around 30-40 km/h,
    // not at the 50 km/h desired speed where equilibrium spacing diverges.
    const { capacity, atSpeed } = laneCapacityPerHour(DEFAULT_IDM, 4.6);
    expect(capacity).toBeGreaterThan(1500);
    expect(capacity).toBeLessThan(2100);
    expect(atSpeed).toBeGreaterThan(5);
    expect(atSpeed).toBeLessThan(DEFAULT_IDM.v0);
    // Flow collapses at both ends of the speed range.
    expect(laneFlowAtSpeed(DEFAULT_IDM.v0, DEFAULT_IDM, 4.6)).toBe(0);
    expect(laneFlowAtSpeed(0.1, DEFAULT_IDM, 4.6)).toBeLessThan(capacity);
  });
});

describe('MOBIL', () => {
  it('refuses a change that would force the new follower to brake hard', () => {
    expect(mobilChange(0, 1.5, 0, -5, 0, 0, 0.3, 0.2, 4)).toBe(false);
  });

  it('accepts a clearly beneficial and safe change', () => {
    expect(mobilChange(-1, 1, 0, -0.2, 0, 0.2, 0.3, 0.2, 4)).toBe(true);
  });

  it('is blocked by politeness when others lose more than the driver gains', () => {
    expect(mobilChange(0, 0.3, 0, -2.5, 0, 0, 1, 0.2, 4)).toBe(false);
  });
});

describe('gap acceptance', () => {
  it('rejects short gaps and accepts long ones', () => {
    const rng = new Rng(1);
    let accepted = 0;
    for (let i = 0; i < 400; i++) if (gapAccepted(1.5, CRITICAL_GAP.majorLeft, 0, rng)) accepted++;
    expect(accepted).toBeLessThan(20);
    accepted = 0;
    for (let i = 0; i < 400; i++) if (gapAccepted(8, CRITICAL_GAP.majorLeft, 0, rng)) accepted++;
    expect(accepted).toBeGreaterThan(380);
  });

  it('accepts shorter gaps as waiting time grows (impatience)', () => {
    const rng = new Rng(2);
    let fresh = 0;
    let impatient = 0;
    for (let i = 0; i < 2000; i++) {
      if (gapAccepted(3.3, CRITICAL_GAP.majorLeft, 0, rng)) fresh++;
      if (gapAccepted(3.3, CRITICAL_GAP.majorLeft, 60, rng)) impatient++;
    }
    expect(impatient).toBeGreaterThan(fresh);
  });
});

describe('Webster timing', () => {
  it('reproduces the published optimum cycle formula', () => {
    // C0 = (1.5 L + 5) / (1 - Y); L = 16 s, Y = 0.6 -> 72.5 s
    expect(websterCycle(16, [0.3, 0.3])).toBeCloseTo(72.5, 6);
  });

  it('caps the cycle when the intersection is oversaturated', () => {
    expect(websterCycle(16, [0.6, 0.5])).toBe(150);
  });

  it('splits effective green in proportion to critical ratios', () => {
    const splits = websterSplits(90, 16, [0.3, 0.15]);
    expect(splits[0] / splits[1]).toBeCloseTo(2, 2);
    expect(splits[0] + splits[1]).toBeCloseTo(74, 6);
  });

  it('gives finite delay below capacity and infinite at capacity', () => {
    const d = websterDelay(90, 40, 0.15, 0.5);
    expect(d).toBeGreaterThan(5);
    expect(d).toBeLessThan(120);
    expect(websterDelay(90, 10, 0.5, 0.5)).toBe(Infinity);
  });
});

describe('signal controllers', () => {
  const plan = websterPlan([[0], [1]], [0.3, 0.3]);

  it('cycles a fixed-time plan through green, yellow, all-red', () => {
    const c = new FixedTimeController(plan, 2);
    const seen = new Set<number>();
    const empty: DetectorReading[] = [
      { queue: 0, downstream: 0, headway: Infinity, demand: false },
      { queue: 0, downstream: 0, headway: Infinity, demand: false },
    ];
    for (let i = 0; i < Math.round(c.cycleLength * 10) + 10; i++) {
      c.update(0.1, empty);
      seen.add(c.state(0));
    }
    expect(seen.has(SignalState.Green)).toBe(true);
    expect(seen.has(SignalState.Yellow)).toBe(true);
    expect(seen.has(SignalState.Red)).toBe(true);
    // Exactly one phase is ever green for group 0 while group 1 is red.
    expect(c.state(0) === SignalState.Green && c.state(1) === SignalState.Green).toBe(false);
  });

  it('never shows green to two conflicting groups at once', () => {
    const c = new FixedTimeController(plan, 2);
    const empty: DetectorReading[] = [
      { queue: 5, downstream: 0, headway: 1, demand: true },
      { queue: 5, downstream: 0, headway: 1, demand: true },
    ];
    for (let i = 0; i < 4000; i++) {
      c.update(0.1, empty);
      const both = c.state(0) !== SignalState.Red && c.state(1) !== SignalState.Red;
      expect(both).toBe(false);
    }
  });

  it('max-pressure serves the longer queue', () => {
    const c = new MaxPressureController(plan, 2, 1);
    const readings: DetectorReading[] = [
      { queue: 1, downstream: 0, headway: 2, demand: true },
      { queue: 40, downstream: 0, headway: 1, demand: true },
    ];
    let greenForOne = 0;
    let greenForZero = 0;
    for (let i = 0; i < 6000; i++) {
      c.update(0.1, readings);
      if (c.state(1) === SignalState.Green) greenForOne++;
      if (c.state(0) === SignalState.Green) greenForZero++;
    }
    expect(greenForOne).toBeGreaterThan(greenForZero);
  });
});

describe('pedestrian fundamental diagram', () => {
  it('follows Weidmann: free speed when sparse, standstill at jam density', () => {
    expect(weidmannSpeed(1.34, 0.05)).toBeGreaterThan(1.3);
    expect(weidmannSpeed(1.34, 1)).toBeGreaterThan(0.9);
    expect(weidmannSpeed(1.34, 1)).toBeLessThan(1.25);
    expect(weidmannSpeed(1.34, PED_JAM_DENSITY - 0.01)).toBeLessThan(0.02);
  });

  it('is monotonically decreasing in density', () => {
    let prev = Infinity;
    for (let d = 0.1; d < 5; d += 0.1) {
      const v = weidmannSpeed(1.34, d);
      expect(v).toBeLessThanOrEqual(prev + 1e-9);
      prev = v;
    }
  });

  it('scales door capacity with clear width', () => {
    expect(doorCapacity(1)).toBeCloseTo(1.22, 6);
    expect(doorCapacity(3)).toBeCloseTo(3.66, 6);
  });
});

describe('MAPF', () => {
  const corridorGrid = (): Grid => {
    // 11 x 3 hall: a straight corridor with a passing bay in the middle row.
    const g = new Grid(11, 3, 1);
    for (let x = 0; x < 11; x++) {
      g.blocked[g.idx(x, 0)] = 1;
      g.blocked[g.idx(x, 2)] = 1;
    }
    // A real passing bay: three contiguous cells, so (4,1)->(4,2)->(5,2)->
    // (6,2)->(6,1) is a genuine bypass of (5,1).
    for (const x of [4, 5, 6]) g.blocked[g.idx(x, 2)] = 0;
    return g;
  };

  it('finds a time-optimal straight path when the corridor is empty', () => {
    const g = corridorGrid();
    const table = new ReservationTable(g.length, DEFAULT_MAPF.window);
    const path = spaceTimeAStar(g, g.idx(1, 1), g.idx(9, 1), 0, table, 1, 0, DEFAULT_MAPF);
    expect(path).not.toBeNull();
    expect(path!.cells.length).toBe(9);
    expect(path!.steps[0]).toBe(0);
    expect(path!.steps[8]).toBe(8);
  });

  it('never lets two robots swap through each other', () => {
    const g = corridorGrid();
    const table = new ReservationTable(g.length, DEFAULT_MAPF.window);
    const a = spaceTimeAStar(g, g.idx(2, 1), g.idx(8, 1), 0, table, 1, 0, DEFAULT_MAPF);
    expect(a).not.toBeNull();
    table.commit(a!, 1);
    const b = spaceTimeAStar(g, g.idx(8, 1), g.idx(2, 1), 0, table, 2, 1, DEFAULT_MAPF);
    if (b) {
      // No shared (cell, step), and no head-on exchange of adjacent cells.
      for (let i = 0; i < b.cells.length; i++) {
        const k = a!.steps.indexOf(b.steps[i]);
        if (k >= 0) expect(a!.cells[k]).not.toBe(b.cells[i]);
        if (k > 0 && i > 0) {
          const swapped = a!.cells[k] === b.cells[i - 1] && a!.cells[k - 1] === b.cells[i];
          expect(swapped).toBe(false);
        }
      }
    }
  });

  it('respects a standing reservation by routing through the bay', () => {
    const g = corridorGrid();
    const table = new ReservationTable(g.length, DEFAULT_MAPF.window);
    table.reserveStanding(g.idx(5, 1), 9); // a parked robot mid-corridor
    const path = spaceTimeAStar(g, g.idx(1, 1), g.idx(9, 1), 0, table, 1, 0, DEFAULT_MAPF);
    expect(path).not.toBeNull();
    expect(path!.cells).toContain(g.idx(5, 2)); // detoured via the bay
    expect(path!.cells).not.toContain(g.idx(5, 1));
  });

  it('returns null when the goal is inside an obstacle', () => {
    const g = corridorGrid();
    const table = new ReservationTable(g.length, DEFAULT_MAPF.window);
    expect(spaceTimeAStar(g, g.idx(1, 1), g.idx(1, 0), 0, table, 1, 0, DEFAULT_MAPF)).toBeNull();
  });

  it('identifies the direction between adjacent cells', () => {
    const g = corridorGrid();
    expect(dirBetween(g, g.idx(4, 1), g.idx(5, 1))).toBe(0);
    expect(dirBetween(g, g.idx(5, 1), g.idx(4, 1))).toBe(1);
    expect(dirBetween(g, g.idx(4, 1), g.idx(6, 1))).toBe(-1);
  });
});

describe('ServicePoint', () => {
  it('matches the analytic M/M/1 wait within sampling error', () => {
    // Exponential arrivals at 0.5/s, exponential service with mean 1 s.
    const rng = new Rng(17);
    const sp = new ServicePoint('q', 0, 0, 1, { capacity: 100000 });
    const dt = 0.05;
    let t = 0;
    let nextArrival = rng.exponential(0.5);
    let id = 1;
    for (let i = 0; i < 2_000_000; i++) {
      t += dt;
      while (t >= nextArrival) {
        sp.arrive(id++, nextArrival);
        nextArrival += rng.exponential(0.5);
      }
      sp.update(dt, t, () => rng.exponential(1));
    }
    // Analytic Wq = 1.0 s; allow 15% for finite-sample and dt discretisation.
    expect(sp.meanWait).toBeGreaterThan(0.85);
    expect(sp.meanWait).toBeLessThan(1.2);
    expect(Math.abs(sp.meanWait - mmcWait(0.5, 1, 1))).toBeLessThan(0.2);
  });

  it('serves in FIFO order and reports utilisation', () => {
    const sp = new ServicePoint('q', 0, 0, 2);
    sp.arrive(1, 0);
    sp.arrive(2, 0);
    sp.arrive(3, 0);
    sp.update(0.1, 0.1, () => 1);
    expect(sp.inService(1)).toBe(true);
    expect(sp.inService(2)).toBe(true);
    expect(sp.inService(3)).toBe(false);
    expect(sp.utilisation).toBe(1);
    for (let i = 0; i < 20; i++) sp.update(0.1, 1 + i * 0.1, () => 1);
    expect(sp.served).toBeGreaterThanOrEqual(2);
  });

  it('keeps displaced entities when the server bank shrinks', () => {
    const sp = new ServicePoint('q', 0, 0, 3);
    for (let i = 1; i <= 3; i++) sp.arrive(i, 0);
    sp.update(0.1, 0.1, () => 10);
    sp.setServers(1);
    expect(sp.servers).toBe(1);
    expect(sp.queue.length + sp.busyServers()).toBe(3);
  });
});

describe('dispatch', () => {
  it('nearest-first picks the cheapest pairing, fifo the oldest task', () => {
    const pool = new TaskPool();
    const old = pool.create(10, 0, 0, 1, 0, 600);
    const near = pool.create(11, 0, 0, 1, 100, 600);
    const rng = new Rng(4);
    const cost = (robot: number, task: typeof old): number =>
      robot === 0 ? (task === near ? 1 : 50) : task === near ? 60 : 55;

    const nearest = dispatchTasks('nearest', [0], pool.pending, 200, cost, rng);
    expect(nearest[0].task).toBe(near);

    const fifo = dispatchTasks('fifo', [0], pool.pending, 200, cost, rng);
    expect(fifo[0].task).toBe(old);
  });

  it('assigns at most one task per robot', () => {
    const pool = new TaskPool();
    for (let i = 0; i < 5; i++) pool.create(i, 0, 0, 1, 0, 600);
    const rng = new Rng(5);
    const pairs = dispatchTasks('regret', [0, 1], pool.pending, 10, () => 1, rng);
    expect(pairs.length).toBe(2);
    expect(new Set(pairs.map((p) => p.robot)).size).toBe(2);
    expect(new Set(pairs.map((p) => p.task.id)).size).toBe(2);
  });

  it('tracks completion, lateness and mean cycle time', () => {
    const pool = new TaskPool();
    const task = pool.create(1, 2, 0, 3, 0, 100);
    pool.assign(task, 1, 5);
    pool.finish(task, 150);
    expect(pool.completed).toBe(1);
    expect(pool.late).toBe(1);
    expect(pool.meanCycle).toBeCloseTo(150, 6);
    expect(pool.linesDone).toBe(3);
  });
});

describe('lane geometry', () => {
  it('intersects crossing segments and rejects parallel ones', () => {
    expect(segIntersect(0, 0, 10, 0, 5, -5, 5, 5)).not.toBeNull();
    expect(segIntersect(0, 0, 10, 0, 0, 1, 10, 1)).toBeNull();
    expect(segIntersect(0, 0, 10, 0, 20, -5, 20, 5)).toBeNull();
  });

  it('reports the crossing as arc length on both polylines', () => {
    const hit = crossPolylines([0, 0, 10, 0], [4, -3, 4, 3]);
    expect(hit).not.toBeNull();
    expect(hit![0]).toBeCloseTo(4, 6);
    expect(hit![1]).toBeCloseTo(3, 6);
  });
});
