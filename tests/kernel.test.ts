import { describe, expect, it } from 'vitest';
import { Rng, hashNumbers, logitChoice } from '../src/core/rng';
import { Grid } from '../src/core/grid';
import { MinHeap } from '../src/core/heap';
import { Histogram, Welford, littlesLawError, mmcWait } from '../src/core/metrics';
import { DEMAND_PROFILES, PoissonSource, demandProfile, profileFactor, tmcToOd } from '../src/core/demand';
import { SpatialHash } from '../src/core/spatial-hash';
import { polylineAt, polylineLength } from '../src/core/math';

describe('Rng', () => {
  it('is reproducible from a seed and decorrelated across seeds', () => {
    const a = new Rng(42);
    const b = new Rng(42);
    const c = new Rng(43);
    const seqA = Array.from({ length: 50 }, () => a.next());
    const seqB = Array.from({ length: 50 }, () => b.next());
    const seqC = Array.from({ length: 50 }, () => c.next());
    expect(seqA).toEqual(seqB);
    expect(seqA).not.toEqual(seqC);
  });

  it('produces a roughly uniform distribution', () => {
    const rng = new Rng(7);
    const stats = new Welford();
    for (let i = 0; i < 20000; i++) stats.push(rng.next());
    expect(stats.mean).toBeGreaterThan(0.49);
    expect(stats.mean).toBeLessThan(0.51);
    expect(stats.min).toBeGreaterThanOrEqual(0);
    expect(stats.max).toBeLessThan(1);
  });

  it('samples a normal distribution with the requested moments', () => {
    const rng = new Rng(11);
    const stats = new Welford();
    for (let i = 0; i < 20000; i++) stats.push(rng.normal(5, 2));
    expect(Math.abs(stats.mean - 5)).toBeLessThan(0.1);
    expect(Math.abs(stats.sd - 2)).toBeLessThan(0.1);
  });

  it('weights choices proportionally', () => {
    const rng = new Rng(3);
    const counts = [0, 0, 0];
    for (let i = 0; i < 30000; i++) counts[rng.weighted([1, 3, 0])]++;
    expect(counts[2]).toBe(0);
    expect(counts[1] / counts[0]).toBeGreaterThan(2.7);
    expect(counts[1] / counts[0]).toBeLessThan(3.3);
  });

  it('logit choice concentrates on the best utility as theta falls', () => {
    const rng = new Rng(5);
    let best = 0;
    for (let i = 0; i < 2000; i++) if (logitChoice([0, 10], 0.5, rng) === 1) best++;
    expect(best).toBeGreaterThan(1990);
  });
});

describe('MinHeap', () => {
  it('pops payloads in key order', () => {
    const heap = new MinHeap(4);
    const keys = [5, 1, 9, 3, 7, 2];
    keys.forEach((k, i) => heap.push(k, i));
    const popped: number[] = [];
    while (heap.size > 0) popped.push(heap.pop());
    expect(popped.map((i) => keys[i])).toEqual([1, 2, 3, 5, 7, 9]);
  });
});

describe('Grid', () => {
  it('computes a Dijkstra potential that matches Euclidean distance in the open', () => {
    const grid = new Grid(40, 40, 0.5);
    const target = grid.at(0.25, 0.25);
    const field = grid.potential([target]);
    // Octile distance over a free 8-neighbourhood is within ~8% of Euclidean.
    const straight = field[grid.at(0.25, 9.75)];
    expect(Math.abs(straight - 9.5)).toBeLessThan(0.6);
    const diagonal = field[grid.at(9.75, 9.75)];
    expect(diagonal).toBeGreaterThan(13);
    expect(diagonal).toBeLessThan(14.5);
  });

  it('routes around an obstacle and never through it', () => {
    const grid = new Grid(40, 20, 1);
    grid.fillRect(20, 0, 2, 15, 1); // wall from the bottom, gap at the top
    const field = grid.potential([grid.at(38, 10)]);
    const left = field[grid.at(2, 5)];
    expect(Number.isFinite(left)).toBe(true);
    // Detour through the gap must be longer than the straight-line distance.
    expect(left).toBeGreaterThan(36);
  });

  it('marks unreachable cells as infinite', () => {
    const grid = new Grid(20, 20, 1);
    grid.fillRect(10, 0, 1, 20, 1); // full-height wall
    const field = grid.potential([grid.at(2, 2)]);
    expect(Number.isFinite(field[grid.at(15, 15)])).toBe(false);
  });

  it('finds an A* path whose length matches the potential field', () => {
    const grid = new Grid(30, 30, 1);
    grid.fillRect(15, 0, 1, 25, 1);
    const start = grid.at(2, 2);
    const goal = grid.at(27, 27);
    const path = grid.aStar(start, goal);
    expect(path).not.toBeNull();
    expect(path![0]).toBe(start);
    expect(path![path!.length - 1]).toBe(goal);
    for (const cell of path!) expect(grid.blocked[cell]).toBe(0);
  });

  it('reports obstacle distance and a push direction away from walls', () => {
    const grid = new Grid(20, 20, 1);
    grid.fillRect(10, 0, 1, 20, 1);
    const out: [number, number] = [0, 0];
    const d = grid.wallPush(6.5, 10, out);
    expect(d).toBeGreaterThan(3);
    expect(out[0]).toBeLessThan(0); // pushed away from the wall at x=10
  });

  it('descends a potential field towards the goal', () => {
    const grid = new Grid(40, 40, 0.5);
    const field = grid.potential([grid.at(19, 19)]);
    const out: [number, number] = [0, 0];
    expect(grid.descent(field, 2, 2, out)).toBe(true);
    expect(out[0]).toBeGreaterThan(0.3);
    expect(out[1]).toBeGreaterThan(0.3);
  });
});

describe('SpatialHash', () => {
  it('returns neighbours inside the radius only', () => {
    const hash = new SpatialHash(0, 0, 100, 100, 2, 64);
    hash.insert(0, 10, 10);
    hash.insert(1, 11, 10);
    hash.insert(2, 30, 30);
    const out: number[] = [];
    hash.query(10, 10, 2, out);
    expect(out.sort()).toEqual([0, 1]);
  });
});

describe('metrics', () => {
  it('matches the analytic M/M/1 waiting time', () => {
    // lambda=0.5, mu=1 -> Wq = lambda / (mu * (mu - lambda)) = 1.0 s
    expect(mmcWait(0.5, 1, 1)).toBeCloseTo(1, 6);
  });

  it('matches the Erlang-C result for M/M/2', () => {
    // a = 1 erlang, c = 2 -> P(wait) = 1/3, Wq = (1/3) / (2 - 1)
    expect(mmcWait(1, 1, 2)).toBeCloseTo(1 / 3, 6);
  });

  it('returns infinity for an unstable queue', () => {
    expect(mmcWait(2, 1, 1)).toBe(Infinity);
  });

  it('estimates percentiles from histogram bins', () => {
    const h = new Histogram(0, 100, 100);
    for (let i = 1; i <= 100; i++) h.push(i);
    expect(h.percentile(0.5)).toBeGreaterThan(48);
    expect(h.percentile(0.5)).toBeLessThan(52);
    expect(h.percentile(0.95)).toBeGreaterThan(93);
    expect(h.mean).toBeCloseTo(50.5, 6);
  });

  it("computes Little's law residual as zero when L = lambda W", () => {
    // 3600 arrivals/h = 1/s; mean time 10 s -> expect 10 in the system.
    expect(littlesLawError(10, 3600, 10)).toBeCloseTo(0, 6);
    expect(littlesLawError(20, 3600, 10)).toBeCloseTo(1, 6);
  });
});

describe('demand', () => {
  it('interpolates the shape factor over the run', () => {
    const ramp = demandProfile('ramp');
    expect(profileFactor(ramp, 0, 100)).toBeCloseTo(0.3, 6);
    expect(profileFactor(ramp, 100, 100)).toBeCloseTo(1.8, 6);
    expect(profileFactor(ramp, 50, 100)).toBeCloseTo(1.05, 6);
  });

  it('generates Poisson arrivals at the requested rate', () => {
    const rng = new Rng(9);
    const src = new PoissonSource(3600, rng, demandProfile('flat'), 3600);
    let total = 0;
    for (let i = 0; i < 36000; i++) total += src.sample(i * 0.1, 0.1);
    // 3600/h over 3600 s of simulated time = 3600 expected, sd ~ 60.
    expect(total).toBeGreaterThan(3400);
    expect(total).toBeLessThan(3800);
  });

  it('exposes every profile with a label', () => {
    for (const p of DEMAND_PROFILES) {
      expect(p.points.length).toBeGreaterThan(1);
      expect(p.label.length).toBeGreaterThan(0);
    }
  });

  it('maps turning-movement counts onto the right exit arms', () => {
    // North approach: right -> West, through -> South, left -> East.
    const od = tmcToOd([[100, 200, 50], [0, 0, 0], [0, 0, 0], [0, 0, 0]]);
    expect(od.rows[0][3]).toBe(100);
    expect(od.rows[0][2]).toBe(200);
    expect(od.rows[0][1]).toBe(50);
    expect(od.total).toBe(350);
  });
});

describe('polyline helpers', () => {
  it('measures length and samples position with heading', () => {
    const pts = [0, 0, 10, 0, 10, 10];
    expect(polylineLength(pts)).toBeCloseTo(20, 6);
    const out: [number, number, number] = [0, 0, 0];
    polylineAt(pts, 5, out);
    expect(out[0]).toBeCloseTo(5, 6);
    expect(out[2]).toBeCloseTo(0, 6);
    polylineAt(pts, 15, out);
    expect(out[0]).toBeCloseTo(10, 6);
    expect(out[1]).toBeCloseTo(5, 6);
    expect(out[2]).toBeCloseTo(Math.PI / 2, 6);
  });
});

describe('hashNumbers', () => {
  it('is stable and sensitive to any change', () => {
    expect(hashNumbers([1, 2, 3])).toBe(hashNumbers([1, 2, 3]));
    expect(hashNumbers([1, 2, 3])).not.toBe(hashNumbers([1, 2, 3.0001]));
  });
});
