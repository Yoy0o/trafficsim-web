import { describe, expect, it } from 'vitest';
import { Grid } from '../src/core/grid';
import { Rng } from '../src/core/rng';
import {
  DEFAULT_PED_PARAMS,
  PED_FREE_SPEED,
  PedStore,
  PedestrianEngine,
  directionHasTurn,
  sampleFreeSpeed,
  weidmannSpeed,
  type PedParams,
} from '../src/models/pedestrian';

/**
 * Emergent door capacity of the pedestrian engine.
 *
 * Everything else that is checked about pedestrians is a formula (the
 * Weidmann curve, the specific-flow constant). This is the first check of
 * what the engine *does* at a bottleneck, and it exists because a building
 * model silted up at a doorway whose demand was far below any textbook
 * capacity: nobody had measured what the engine itself could pass.
 *
 * Same rig as scripts/bench-bottleneck.mjs, shortened. The one-way figure is
 * a calibration target: `socialA` was set so that it lands in the range
 * design codes use (see DEFAULT_PED_PARAMS and docs/VALIDATION.md 7.1). The
 * two-way figures are regression floors, well under what was measured —
 * opposing crowds are still the engine's weak side.
 */
function doorFlow(
  width: number,
  mode: 'uni' | 'bi',
  waiting: number,
  seconds = 150,
  params: PedParams = DEFAULT_PED_PARAMS,
): { lr: number; rl: number } {
  const cell = 0.5;
  const W = 24;
  const H = 20;
  const grid = new Grid(W / cell, H / cell, cell, 0, 0);
  grid.fillRect(11.75, 0, 0.5, H, 1);
  grid.fillRect(11.75, 10 - width / 2, 0.5, width, 0);
  grid.sealBorder();
  // Line targets, so the stream is not funnelled to a point past the door.
  const column = (x: number): number[] =>
    Array.from({ length: H / cell - 2 }, (_, k) => grid.at(x, (k + 1.5) * cell));
  const fields = [grid.potential(column(22.5)), grid.potential(column(1.5))];
  const store = new PedStore(2048);
  const engine = new PedestrianEngine(params, { minX: 0, minY: 0, maxX: W, maxY: H }, 2048);
  const rng = new Rng(42);
  const dt = 0.1;
  const side = new Map<number, boolean>();
  let lr = 0;
  let rl = 0;
  const feed = (left: boolean): void => {
    let n = 0;
    for (let k = 0; k < store.count; k++) {
      if (store.x[k] < 12 === left && store.field[k] === (left ? 0 : 1)) n++;
    }
    for (; n < waiting; n++) {
      const x = left ? rng.range(3.5, 8) : rng.range(16, 20.5);
      const i = store.spawn(x, rng.range(2, 18), rng.normalClamped(0.24, 0.02, 0.19, 0.3), sampleFreeSpeed(rng), 0, 0);
      store.field[i] = left ? 0 : 1;
    }
  };
  const steps = Math.round(seconds / dt);
  const from = Math.round(steps / 3);
  for (let s = 0; s < steps; s++) {
    feed(true);
    if (mode === 'bi') feed(false);
    engine.step(store, grid, fields, dt, () => false, () => true);
    for (let k = store.count - 1; k >= 0; k--) {
      const id = store.id[k];
      const nowLeft = store.x[k] < 12;
      const was = side.get(id);
      if (was !== undefined && was !== nowLeft && s >= from) {
        if (nowLeft) rl++;
        else lr++;
      }
      side.set(id, nowLeft);
      if (store.field[k] === 0 ? store.x[k] > 21 : store.x[k] < 3) {
        side.delete(id);
        store.remove(k);
      }
    }
  }
  const T = (steps - from) * dt;
  return { lr: lr / T, rl: rl / T };
}

describe('pedestrian engine at a bottleneck', () => {
  it('passes a one-way crowd at the specific flow design codes assume', () => {
    // Codes use 1.2-1.3 P/(m s), experiments report up to 1.9. Measured over
    // three seeds: 1.16, 1.31 and 1.21 at 1, 2 and 4 m. With the old
    // repulsion strength this was 0.95, 0.87 and 0.72 — and falling with width.
    const specific = [1, 2, 4].map((width) => doorFlow(width, 'uni', 100 * width).lr / width);
    for (const [k, value] of specific.entries()) {
      expect(value, `${[1, 2, 4][k]} m door`).toBeGreaterThan(0.95);
      expect(value, `${[1, 2, 4][k]} m door`).toBeLessThan(1.7);
    }
    // Capacity scales with width: a wide door is not worse per metre than a narrow one.
    expect(specific[2]).toBeGreaterThan(specific[0] * 0.85);
  });

  it('carries ordinary two-way use of a doorway in both directions', () => {
    // A handful of people on each side at any time, as at a shop entrance.
    for (const [width, floor] of [
      [2, 0.5],
      [4, 0.65],
    ]) {
      const flow = doorFlow(width, 'bi', 6);
      expect(flow.lr, `${width} m door`).toBeGreaterThan(floor);
      expect(flow.rl, `${width} m door`).toBeGreaterThan(floor);
    }
  });

  it('keeps two opposing crowds moving through a wide doorway, both ways', () => {
    // The case that silted up the mall. With the old repulsion two crowds held
    // each other at arm's length and 0.7 P/s got through a 4 m door; with the
    // repulsion corrected, 1.3 P/s, mostly one way. With the give-way rule
    // about 2.5 P/s over three seeds — half the one-way figure, where real
    // crowds reach most of it. A floor, not a target; how the total splits
    // between the directions still varies a lot from run to run.
    const flow = doorFlow(4, 'bi', 60, 240);
    expect(flow.lr + flow.rl).toBeGreaterThan(1.7);
    expect(Math.min(flow.lr, flow.rl)).toBeGreaterThan(0.25);
    const without = doorFlow(4, 'bi', 60, 240, { ...DEFAULT_PED_PARAMS, yieldAfter: 0 });
    expect(flow.lr + flow.rl).toBeGreaterThan(without.lr + without.rl);
  });

  it('leaves one-way flow exactly as it was: giving way needs someone to give way to', () => {
    const on = doorFlow(2, 'uni', 200);
    const off = doorFlow(2, 'uni', 200, 150, { ...DEFAULT_PED_PARAMS, yieldAfter: 0 });
    expect(on.lr).toBe(off.lr);
  });
});

describe('giving way', () => {
  it('gives opposite directions opposite turns, and swaps them every epoch', () => {
    for (let k = 0; k < 8; k++) {
      const a = (k * Math.PI) / 4 + 0.05;
      const hx = Math.cos(a);
      const hy = Math.sin(a);
      for (const epoch of [0, 1, 2, 7]) {
        expect(directionHasTurn(hx, hy, epoch), `heading ${k}, epoch ${epoch}`).toBe(
          !directionHasTurn(-hx, -hy, epoch),
        );
        expect(directionHasTurn(hx, hy, epoch)).toBe(!directionHasTurn(hx, hy, epoch + 1));
      }
    }
  });

  it('keeps a walker’s give-way state with the walker when the store compacts', () => {
    const store = new PedStore(4);
    for (let k = 0; k < 3; k++) store.spawn(k, 0, 0.24, 1.3, 0, 0);
    const id = store.id[2];
    store.yielding[2] = 2.5;
    store.standoff[2] = 0.4;
    store.remove(0); // the last walker is swapped into slot 0
    const at = store.indexOf(id);
    expect(at).toBe(0);
    expect(store.yielding[at]).toBeCloseTo(2.5, 6);
    expect(store.standoff[at]).toBeCloseTo(0.4, 6);
    // A new walker in a recycled slot starts clean.
    const fresh = store.spawn(9, 9, 0.24, 1.3, 0, 0);
    expect(store.yielding[fresh]).toBe(0);
    expect(store.standoff[fresh]).toBe(0);
  });
});

/**
 * Emergent speed-density relation in a 40 x 4 m corridor (the rig of
 * scripts/bench-fd.mjs): fed at a set rate, or kept saturated behind a gate
 * that backs the crowd up. Density is people counted over area, as an
 * observer would measure it.
 */
function corridor(gate: number, rate: number, seconds = 240): { density: number; speed: number; flow: number } {
  const cell = 0.5;
  const L = 40;
  const Wd = 4;
  const pad = 1;
  const H = Wd + 2 * pad;
  const grid = new Grid(L / cell, H / cell, cell, 0, 0);
  grid.fillRect(0, 0, L, pad, 1);
  grid.fillRect(0, H - pad, L, pad, 1);
  grid.fillRect(34, pad, 0.5, Wd, 1);
  grid.fillRect(34, H / 2 - gate / 2, 0.5, gate, 0);
  grid.sealBorder();
  const fields = [grid.potential(Array.from({ length: Wd / cell }, (_, k) => grid.at(38.5, pad + (k + 0.5) * cell)))];
  const store = new PedStore(2048);
  const engine = new PedestrianEngine(DEFAULT_PED_PARAMS, { minX: 0, minY: 0, maxX: L, maxY: H }, 2048);
  const rng = new Rng(7);
  const dt = 0.1;
  const steps = Math.round(seconds / dt);
  const from = Math.round(steps / 2);
  let samples = 0;
  let people = 0;
  let speedSum = 0;
  let due = 0;
  let out = 0;
  for (let s = 0; s < steps; s++) {
    let waiting = 0;
    for (let k = 0; k < store.count; k++) if (store.x[k] < 5) waiting++;
    due += rate > 0 ? rate * dt : 0;
    const want = rate > 0 ? Math.floor(due) : Math.max(0, 28 - waiting);
    if (rate > 0) due -= want;
    for (let n = 0; n < want && waiting + n < 40; n++) {
      store.spawn(
        rng.range(1, 4.5),
        rng.range(pad + 0.4, H - pad - 0.4),
        rng.normalClamped(0.24, 0.02, 0.19, 0.3),
        sampleFreeSpeed(rng),
        0,
        0,
      );
    }
    engine.step(
      store,
      grid,
      fields,
      dt,
      () => false,
      () => true,
    );
    for (let k = store.count - 1; k >= 0; k--) {
      if (store.x[k] > 37) {
        store.remove(k);
        if (s >= from) out++;
      }
    }
    if (s < from || s % 5 !== 0) continue;
    samples++;
    for (let k = 0; k < store.count; k++) {
      if (store.x[k] < 14 || store.x[k] >= 26) continue;
      people++;
      speedSum += store.vx[k];
    }
  }
  return {
    density: people / samples / (12 * Wd),
    speed: people > 0 ? speedSum / people : 0,
    flow: out / ((steps - from) * dt) / Wd,
  };
}

describe('emergent fundamental diagram', () => {
  it('walks at close to free speed when the corridor is nearly empty', () => {
    const state = corridor(4, 1.5);
    expect(state.density).toBeLessThan(0.45);
    expect(state.speed).toBeGreaterThan(1.1);
  });

  it('stays on or a little under the Weidmann curve as the corridor fills', () => {
    // Desired speed is capped by Weidmann and the repulsion from the people
    // ahead takes a little more off: measured 12-16 % under the curve.
    for (const state of [corridor(4, 3), corridor(4, 0)]) {
      const curve = weidmannSpeed(PED_FREE_SPEED, state.density);
      expect(state.speed, `at ${state.density.toFixed(2)} P/m2`).toBeLessThan(curve * 1.03);
      expect(state.speed, `at ${state.density.toFixed(2)} P/m2`).toBeGreaterThan(curve * 0.75);
    }
  });

  it('carries a saturated corridor at a realistic flow', () => {
    // Weidmann's maximum is 1.22 P/(m s); measured 0.94. The old repulsion
    // strength managed 0.54 — it could not hold more than 0.6 P/m2 in motion.
    expect(corridor(4, 0).flow).toBeGreaterThan(0.8);
  });

  it('queues behind a bottleneck, though more loosely than a real crowd (known gap)', () => {
    const queue = corridor(1, 0);
    // People in the queue stand about 0.6 m apart (2.5 P/m2) where a real
    // queue at this flow would be near 5 P/m2: queue footprints come out
    // roughly twice too large, and the density reported inside a queue is an
    // underestimate. Pinned so that a change is noticed either way.
    expect(queue.density).toBeGreaterThan(1.8);
    expect(queue.density).toBeLessThan(3.6);
    expect(queue.speed).toBeLessThan(0.25);
  });
});
