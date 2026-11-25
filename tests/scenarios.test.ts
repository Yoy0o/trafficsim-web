import { describe, expect, it } from 'vitest';
import { SCENARIOS, createScenario, getScenario, presetValues } from '../src/scenarios';
import { hashNumbers } from '../src/core/rng';
import { POSE_STRIDE, type ParamValues, type Scenario, type SnapshotData } from '../src/core/types';

/** Run a scenario for `seconds` of simulated time and return the summary. */
function run(id: string, values: ParamValues, seed: number, seconds: number): Record<string, number> {
  const sim = createScenario(id, values, seed);
  const steps = Math.round(seconds / sim.dt);
  for (let i = 0; i < steps; i++) sim.step();
  return sim.summary();
}

function fingerprint(summary: Record<string, number>): number {
  return hashNumbers(
    Object.keys(summary)
      .sort()
      .map((k) => summary[k]),
  );
}

/** Minimum centre-to-centre distance between agents in a snapshot. */
function minSeparation(snap: SnapshotData, kind?: number): number {
  let min = Infinity;
  for (let i = 0; i < snap.count; i++) {
    if (kind !== undefined && snap.attr[i * 2] !== kind) continue;
    for (let j = i + 1; j < snap.count; j++) {
      if (kind !== undefined && snap.attr[j * 2] !== kind) continue;
      const dz = Math.abs(snap.pose[i * POSE_STRIDE + 2] - snap.pose[j * POSE_STRIDE + 2]);
      if (dz > 1) continue; // different floors never interact
      const dx = snap.pose[i * POSE_STRIDE] - snap.pose[j * POSE_STRIDE];
      const dy = snap.pose[i * POSE_STRIDE + 1] - snap.pose[j * POSE_STRIDE + 1];
      min = Math.min(min, Math.hypot(dx, dy));
    }
  }
  return min;
}

describe('scenario registry', () => {
  it('exposes three packs with unique ids', () => {
    expect(SCENARIOS.length).toBe(3);
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(3);
    expect(getScenario('nope').id).toBe(SCENARIOS[0].id);
  });

  it('declares a default for every parameter, and no orphan defaults', () => {
    for (const mod of SCENARIOS) {
      const paramKeys = new Set(mod.params.map((p) => p.key));
      for (const p of mod.params) {
        expect(mod.defaults[p.key], `${mod.id}.${p.key} missing default`).toBeDefined();
        if (p.type === 'enum') {
          const allowed = (p.options ?? []).map((o) => o.value);
          expect(allowed).toContain(mod.defaults[p.key] as string);
        }
        if (p.type === 'number') {
          const v = mod.defaults[p.key] as number;
          expect(typeof v).toBe('number');
          if (p.min !== undefined) expect(v).toBeGreaterThanOrEqual(p.min);
          if (p.max !== undefined) expect(v).toBeLessThanOrEqual(p.max);
        }
      }
      for (const key of Object.keys(mod.defaults)) {
        expect(paramKeys.has(key), `${mod.id}: default ${key} has no parameter`).toBe(true);
      }
    }
  });

  it('keeps every preset inside the declared parameter domain', () => {
    for (const mod of SCENARIOS) {
      for (const preset of mod.presets) {
        const values = presetValues(mod.id, preset.id);
        for (const p of mod.params) {
          const v = values[p.key];
          if (p.type === 'number' && typeof v === 'number') {
            if (p.min !== undefined) expect(v, `${mod.id}/${preset.id}/${p.key}`).toBeGreaterThanOrEqual(p.min);
            if (p.max !== undefined) expect(v, `${mod.id}/${preset.id}/${p.key}`).toBeLessThanOrEqual(p.max);
          }
        }
      }
    }
  });

  it('reports every declared KPI in its summary', () => {
    for (const mod of SCENARIOS) {
      const sim = mod.create(mod.defaults, 1);
      for (let i = 0; i < 50; i++) sim.step();
      const summary = sim.summary();
      for (const kpi of mod.kpis) {
        expect(summary[kpi.key], `${mod.id}: KPI ${kpi.key} missing`).toBeDefined();
        expect(Number.isFinite(summary[kpi.key]), `${mod.id}: KPI ${kpi.key} not finite`).toBe(true);
      }
    }
  });

  it('produces a drawable world and snapshot for every pack', () => {
    for (const mod of SCENARIOS) {
      const sim: Scenario = mod.create(mod.defaults, 3);
      const world = sim.world();
      expect(world.scenarioId).toBe(mod.id);
      expect(world.agentKinds.length).toBeGreaterThan(0);
      expect(world.levels.length).toBeGreaterThan(0);
      expect(world.bounds.maxX).toBeGreaterThan(world.bounds.minX);
      for (const field of world.fields) {
        expect(field.nx * field.ny).toBeGreaterThan(0);
        expect(field.vmax).toBeGreaterThan(0);
      }
      for (let i = 0; i < 200; i++) sim.step();
      const snap = sim.snapshot();
      expect(snap.pose.length).toBe(snap.count * POSE_STRIDE);
      expect(snap.ids.length).toBe(snap.count);
      // Every field declared in the world must appear in the snapshot.
      for (const field of world.fields) {
        const found = snap.fields.find((f) => f.id === field.id);
        expect(found, `${mod.id}: field ${field.id} not emitted`).toBeDefined();
        expect(found!.data.length).toBe(field.nx * field.ny);
      }
      // Agents stay inside the declared bounds.
      for (let i = 0; i < snap.count; i++) {
        const x = snap.pose[i * POSE_STRIDE];
        const y = snap.pose[i * POSE_STRIDE + 1];
        expect(x).toBeGreaterThanOrEqual(world.bounds.minX - 5);
        expect(x).toBeLessThanOrEqual(world.bounds.maxX + 5);
        expect(y).toBeGreaterThanOrEqual(world.bounds.minY - 5);
        expect(y).toBeLessThanOrEqual(world.bounds.maxY + 5);
      }
    }
  });

  it('is reproducible from a seed, and sensitive to it', () => {
    for (const mod of SCENARIOS) {
      const a = run(mod.id, mod.defaults, 12345, 120);
      const b = run(mod.id, mod.defaults, 12345, 120);
      const c = run(mod.id, mod.defaults, 999, 120);
      expect(fingerprint(a), `${mod.id} not reproducible`).toBe(fingerprint(b));
      expect(fingerprint(a), `${mod.id} ignores its seed`).not.toBe(fingerprint(c));
    }
  });
});

describe('intersection', () => {
  const mod = getScenario('intersection');

  it('moves vehicles through and reports delay in a plausible range', () => {
    const summary = run(
      'intersection',
      { ...mod.defaults, volN: 500, volE: 400, volS: 500, volW: 400, warmup: 120 },
      7,
      900,
    );
    expect(summary.departed).toBeGreaterThan(100);
    expect(summary.delayMean).toBeGreaterThan(0);
    // Under-saturated with Webster timing: LOS A-D, i.e. under 55 s/veh.
    expect(summary.delayMean).toBeLessThan(55);
    expect(summary.throughput).toBeGreaterThan(900);
    expect(summary.queueP95).toBeGreaterThan(0);
    expect(summary.minTtc).toBeGreaterThan(0);
  });

  it('serves roughly the offered demand when under capacity', () => {
    const offered = 400 * 4;
    const summary = run(
      'intersection',
      { ...mod.defaults, volN: 400, volE: 400, volS: 400, volW: 400, warmup: 300 },
      11,
      1200,
    );
    expect(summary.throughput).toBeGreaterThan(offered * 0.8);
    expect(summary.throughput).toBeLessThan(offered * 1.2);
    expect(summary.denied).toBeLessThan(50);
  });

  it('delays more under heavier demand (monotonic response)', () => {
    const light = run('intersection', { ...mod.defaults, volN: 400, volS: 400, volE: 300, volW: 300, warmup: 120 }, 5, 900);
    const heavy = run('intersection', { ...mod.defaults, volN: 1300, volS: 1300, volE: 900, volW: 900, warmup: 120 }, 5, 900);
    expect(heavy.delayMean).toBeGreaterThan(light.delayMean);
    expect(heavy.queueP95).toBeGreaterThan(light.queueP95);
  });

  it('never stacks vehicles on top of each other', () => {
    const sim = createScenario('intersection', { ...mod.defaults, volN: 1200, volS: 1200 }, 23);
    let worst = Infinity;
    for (let i = 0; i < 6000; i++) {
      sim.step();
      if (i % 200 === 0) worst = Math.min(worst, minSeparation(sim.snapshot(), 0));
    }
    expect(worst).toBeGreaterThan(0.8);
  });

  it('gives pedestrians a crossing and a bounded wait', () => {
    const summary = run('intersection', { ...mod.defaults, pedRate: 600, warmup: 120 }, 31, 900);
    expect(summary.pedThroughput).toBeGreaterThan(100);
    expect(summary.pedDelay).toBeGreaterThan(0);
    expect(summary.pedDelay).toBeLessThan(120); // bounded by one cycle plus slack
  });

  it('responds to the control strategy', () => {
    const base = { ...mod.defaults, volN: 1200, volS: 1150, volE: 500, volW: 480, warmup: 300 };
    const fixed = run('intersection', { ...base, control: 'fixed' }, 77, 1200);
    const adaptive = run('intersection', { ...base, control: 'maxpressure' }, 77, 1200);
    // Both must be stable and report a cycle; we assert they differ rather than
    // asserting which wins, since that is exactly what the tool is for.
    expect(fixed.delayMean).toBeGreaterThan(0);
    expect(adaptive.delayMean).toBeGreaterThan(0);
    expect(adaptive.delayMean).not.toBe(fixed.delayMean);
  });
});

describe('building', () => {
  const mod = getScenario('building');

  it('admits, circulates and releases visitors', () => {
    // Dwell is shortened so a full entry -> shop -> exit cycle completes inside
    // the test horizon; with the 420 s default almost nobody has left by 1200 s.
    const summary = run('building', { ...mod.defaults, arrivalRate: 4000, dwellMean: 150, visitsMean: 1.4, warmup: 120 }, 9, 1500);
    expect(summary.occupancy).toBeGreaterThan(50);
    expect(summary.exited).toBeGreaterThan(10);
    expect(summary.walkTime).toBeGreaterThan(5);
    expect(summary.density95).toBeGreaterThan(0);
    expect(summary.density95).toBeLessThan(5.4); // below jam density
  });

  it('builds a queue at a starved security bank, and relieves it with lanes', () => {
    // 6000 P/h over two banks = 0.83 P/s each: 2 lanes at 9 s (0.22 P/s) is
    // heavily oversaturated, 10 lanes (1.11 P/s) has spare capacity.
    const starved = run('building', { ...mod.defaults, arrivalRate: 6000, securityLanes: 2, securityTime: 9, warmup: 120 }, 13, 1200);
    const relieved = run('building', { ...mod.defaults, arrivalRate: 6000, securityLanes: 10, securityTime: 9, warmup: 120 }, 13, 1200);
    expect(starved.secQueue).toBeGreaterThan(relieved.secQueue);
    expect(starved.secWait).toBeGreaterThan(relieved.secWait);
    // With spare capacity the wait stays bounded; instantaneous utilisation is
    // too noisy at a single sample to assert on.
    expect(relieved.secWait).toBeLessThan(90);
    expect(starved.secWait).toBeGreaterThan(120);
  });

  it('keeps pedestrians out of walls and apart from each other', () => {
    const sim = createScenario('building', { ...mod.defaults, arrivalRate: 8000 }, 41);
    let worst = Infinity;
    for (let i = 0; i < 4000; i++) {
      sim.step();
      if (i % 500 === 0 && i > 0) worst = Math.min(worst, minSeparation(sim.snapshot()));
    }
    // Bodies may touch in a dense queue, but must not interpenetrate deeply.
    expect(worst).toBeGreaterThan(0.1);
  });

  it('evacuates the building and reports RSET', () => {
    const summary = run(
      'building',
      { ...mod.defaults, arrivalRate: 6000, evacAt: 600, preMovement: 30, warmup: 0, horizon: 2400 },
      17,
      2000,
    );
    expect(summary.alarm).toBe(1);
    expect(summary.evacPct).toBeGreaterThan(90);
    expect(summary.rset95).toBeGreaterThan(0);
    expect(summary.occupancy).toBeLessThan(40);
  });

  it('moves people between floors through the escalators', () => {
    const summary = run('building', { ...mod.defaults, arrivalRate: 6000, upShare: 80, warmup: 120 }, 19, 1200);
    expect(summary.escWait).toBeGreaterThanOrEqual(0);
    expect(summary.exited).toBeGreaterThan(5);
  });
});

describe('warehouse', () => {
  const mod = getScenario('warehouse');

  it('completes orders and reports throughput', () => {
    const summary = run('warehouse', { ...mod.defaults, robots: 16, orderRate: 600, warmup: 120 }, 21, 600);
    expect(summary.completed).toBeGreaterThan(5);
    expect(summary.throughput).toBeGreaterThan(0);
    expect(summary.linesPerHour).toBeGreaterThan(0);
    expect(summary.robotUtil).toBeGreaterThanOrEqual(0);
    expect(summary.robotUtil).toBeLessThanOrEqual(100);
    expect(summary.cycleMean).toBeGreaterThan(0);
  });

  it('never puts two robots in the same place', () => {
    const sim = createScenario('warehouse', { ...mod.defaults, robots: 30, orderRate: 1500 }, 29);
    let worst = Infinity;
    for (let i = 0; i < 1500; i++) {
      sim.step();
      if (i % 100 === 0) worst = Math.min(worst, minSeparation(sim.snapshot()));
    }
    // Cell-locked movement on a 1 m grid: centres stay about a cell apart.
    expect(worst).toBeGreaterThan(0.5);
  });

  it('increases throughput with more robots (until something else binds)', () => {
    const few = run('warehouse', { ...mod.defaults, robots: 6, orderRate: 1200, warmup: 120 }, 33, 600);
    const many = run('warehouse', { ...mod.defaults, robots: 24, orderRate: 1200, warmup: 120 }, 33, 600);
    expect(many.completed).toBeGreaterThan(few.completed);
    expect(many.backlog).toBeLessThanOrEqual(few.backlog);
  });

  it('shows the value of ABC slotting', () => {
    const concentrated = run('warehouse', { ...mod.defaults, abcSkew: 85, orderRate: 900, warmup: 120 }, 37, 600);
    const flat = run('warehouse', { ...mod.defaults, abcSkew: 20, orderRate: 900, warmup: 120 }, 37, 600);
    expect(concentrated.travelPerTask).toBeLessThan(flat.travelPerTask);
  });

  it('does not deadlock in narrow aisles', () => {
    const summary = run(
      'warehouse',
      { ...mod.defaults, aisleWidth: 1, crossAisleEvery: 0, robots: 24, orderRate: 1200, warmup: 60 },
      43,
      600,
    );
    expect(summary.completed).toBeGreaterThan(0);
    // Robots may wait, but the fleet must keep making progress.
    expect(summary.blockedTimeShare).toBeLessThan(85);
  });

  it('parks idle robots out of the aisles at start-up', () => {
    const sim = createScenario('warehouse', { ...mod.defaults, robots: 40, orderRate: 0 }, 47);
    sim.step();
    const snap = sim.snapshot();
    expect(snap.count).toBe(40);
    expect(minSeparation(snap)).toBeGreaterThan(0.5);
  });
});
