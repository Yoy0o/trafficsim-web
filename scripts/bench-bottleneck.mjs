#!/usr/bin/env node
/**
 * Bottleneck benchmark for the pedestrian engine.
 *
 *   node scripts/bench-bottleneck.mjs [seeds=N] [param=value ...]
 *
 * A 24 x 20 m room split by a wall at x = 12 with one door of width b. Three
 * measurements per width (1, 2 and 4 m), each the steady flow over the last
 * two thirds of a 240 s run, averaged over N seeds (default 1; use 3 before
 * comparing two parameter sets — the two-way figures vary a lot run to run):
 *
 *   uni        a crowd is kept waiting on one side and walks through
 *   bi heavy   60 people are kept waiting on *each* side (two crowds swapping)
 *   bi light   6 people are kept waiting on each side (ordinary two-way use)
 *
 * This is the experiment the published bottleneck studies run (Seyfried et
 * al. 2009 and the Juelich archive report 1.6-1.9 P/(m s) one way; design
 * codes use 1.2-1.3), and it is the number that decides whether a doorway in
 * a building model clots. Any PedParams field can be overridden on the
 * command line to see what it does, e.g. `socialA=3 fdWeight=0.5`.
 *
 * Measured with the shipped parameters (2026-11, seeds=3): one way 1.19 /
 * 1.31 / 1.22 P/(m s) at 1 / 2 / 4 m — the design-code range, and flat with
 * width as in experiments; ordinary two-way use passes 0.75 + 0.75 P/s at
 * 2 m and 0.9 + 0.9 P/s at 4 m; two crowds swapping pass 1.0 P/s (2 m) and
 * 2.65 P/s (4 m) in total with the give-way rule (0.9 and 1.4 without it,
 * `yieldAfter=0`) — about half the one-way figure at 4 m. A 1 m door carries
 * next to no two-way traffic (0.07 P/s each way): the rule does not help
 * there. See docs/VALIDATION.md 7.1.
 */
import { createServer } from 'vite';

const server = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: 'custom',
  logLevel: 'error',
  optimizeDeps: { noDiscovery: true },
});
try {
  const { Grid } = await server.ssrLoadModule('/src/core/grid.ts');
  const { Rng } = await server.ssrLoadModule('/src/core/rng.ts');
  const ped = await server.ssrLoadModule('/src/models/pedestrian.ts');
  const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')).map(([k, v]) => [k, Number(v)]));
  // `seeds=N` averages N runs per cell; everything else overrides a PedParams field.
  const { seeds = 1, ...overrides } = args;

  function run(b, mode, supply) {
    let lr = 0, rl = 0;
    for (let k = 0; k < seeds; k++) {
      const one = runOnce(b, mode, supply, 42 + k);
      lr += one.lr / seeds;
      rl += one.rl / seeds;
    }
    return { lr, rl };
  }

  function runOnce(b, mode, supply, seed, seconds = 240) {
    const cell = 0.5;
    const W = 24, H = 20;
    const grid = new Grid(W / cell, H / cell, cell, 0, 0);
    grid.fillRect(11.75, 0, 0.5, H, 1);
    grid.fillRect(11.75, 10 - b / 2, 0.5, b, 0);
    grid.sealBorder();
    // Line targets (a whole column of cells), so the stream leaving the door is
    // not funnelled to a point downstream — that funnel, not the door, was the
    // narrowest place in the first version of this rig.
    const column = (x) => Array.from({ length: H / cell - 2 }, (_, k) => grid.at(x, (k + 1.5) * cell));
    const fields = [grid.potential(column(22.5)), grid.potential(column(1.5))];
    const store = new ped.PedStore(4096);
    const params = { ...ped.DEFAULT_PED_PARAMS, ...overrides };
    const engine = new ped.PedestrianEngine(params, { minX: 0, minY: 0, maxX: W, maxY: H }, 4096);
    const rng = new Rng(seed);
    const dt = 0.1;
    let crossedLR = 0, crossedRL = 0;
    const side = new Map();
    const feed = (left) => {
      // Keep `supply` agents waiting on each fed side, spawned away from the door.
      let waiting = 0;
      for (let k = 0; k < store.count; k++) if ((store.x[k] < 12) === left && store.field[k] === (left ? 0 : 1)) waiting++;
      for (let n = waiting; n < supply; n++) {
        const x = left ? rng.range(3.5, 8) : rng.range(16, 20.5);
        const y = rng.range(2, 18);
        const i = store.spawn(x, y, rng.normalClamped(0.24, 0.02, 0.19, 0.3), ped.sampleFreeSpeed(rng), 0, 0);
        store.field[i] = left ? 0 : 1;
      }
    };
    const steps = Math.round(seconds / dt);
    const startCount = Math.round(steps / 3);
    for (let s = 0; s < steps; s++) {
      feed(true);
      if (mode === 'bi') feed(false);
      engine.step(store, grid, fields, dt, () => false, () => true);
      for (let k = store.count - 1; k >= 0; k--) {
        const id = store.id[k];
        const nowLeft = store.x[k] < 12;
        const was = side.get(id);
        if (was !== undefined && was !== nowLeft && s >= startCount) nowLeft ? crossedRL++ : crossedLR++;
        side.set(id, nowLeft);
        // Remove on reaching the far target zone.
        const done = store.field[k] === 0 ? store.x[k] > 21 : store.x[k] < 3;
        if (done) {
          side.delete(id);
          store.remove(k);
        }
      }
    }
    const T = (steps - startCount) * dt;
    return { lr: crossedLR / T, rl: crossedRL / T };
  }

  console.log('params', JSON.stringify(overrides), `seeds ${seeds}`);
  for (const b of [1, 2, 4]) {
    const u = run(b, "uni", 100 * b);
    const bi = run(b, 'bi', 60);
    const lightBi = run(b, 'bi', 6);
    console.log(
      `door ${b} m | uni: ${u.lr.toFixed(2)} P/s = ${(u.lr / b).toFixed(2)} P/m/s | bi (60 waiting each side): ${bi.lr.toFixed(2)} + ${bi.rl.toFixed(2)} = ${((bi.lr + bi.rl) / b).toFixed(2)} P/m/s | bi (6 each side): ${lightBi.lr.toFixed(2)} + ${lightBi.rl.toFixed(2)} P/s`,
    );
  }
} finally {
  await server.close();
}
