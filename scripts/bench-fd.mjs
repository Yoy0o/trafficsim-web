#!/usr/bin/env node
/**
 * Emergent fundamental diagram of the pedestrian engine.
 *
 *   node scripts/bench-fd.mjs [param=value ...]
 *
 * A 40 x 4 m corridor walked left to right. The right end is closed down to a
 * gate of width b; a narrower gate backs the crowd up, so each b gives one
 * steady state of the congested branch (use multiples of the 0.5 m cell: an
 * opening is rasterised to whole cells, so 1.5 m off-grid becomes 2 m). The free branch comes from feeding
 * the open corridor at a limited rate instead. Per state, measured over the
 * section x = 14..26 m once it has settled:
 *
 *   density   people in the section / its area (what an observer would count)
 *   speed     their mean speed along the corridor
 *   engine    the engine's own density estimate for the same people — the
 *             number its Weidmann speed cap is driven by
 *
 * and, for comparison, the Weidmann speed at the measured density. The model
 * caps *desired* speed with Weidmann, so the emergent curve should sit on or a
 * little under it; a point far above it means the cap is not biting there.
 * Any PedParams field can be overridden on the command line.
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
  const overrides = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')).map(([k, v]) => [k, Number(v)]));
  const params = { ...ped.DEFAULT_PED_PARAMS, ...overrides };

  /** `gate`: exit width, m. `rate`: arrivals per second, or 0 to keep the entry saturated. */
  function run(gate, rate, seconds = 300) {
    const cell = 0.5;
    const L = 40, Wd = 4, pad = 1;
    const H = Wd + 2 * pad;
    const grid = new Grid(L / cell, H / cell, cell, 0, 0);
    grid.fillRect(0, 0, L, pad, 1);
    grid.fillRect(0, H - pad, L, pad, 1);
    // End wall with the gate in the middle.
    grid.fillRect(34, pad, 0.5, Wd, 1);
    grid.fillRect(34, H / 2 - gate / 2, 0.5, gate, 0);
    grid.sealBorder();
    const target = Array.from({ length: Wd / cell }, (_, k) => grid.at(38.5, pad + (k + 0.5) * cell));
    const fields = [grid.potential(target)];
    const store = new ped.PedStore(4096);
    const engine = new ped.PedestrianEngine(params, { minX: 0, minY: 0, maxX: L, maxY: H }, 4096);
    const rng = new Rng(7);
    const dt = 0.1;
    const steps = Math.round(seconds / dt);
    const from = Math.round(steps * 0.5);
    const x0 = 14, x1 = 26;
    let samples = 0, people = 0, speedSum = 0, engineSum = 0, due = 0, out = 0;
    for (let s = 0; s < steps; s++) {
      // Entry zone x = 1..5 m.
      let waiting = 0;
      for (let k = 0; k < store.count; k++) if (store.x[k] < 5) waiting++;
      due += rate > 0 ? rate * dt : 0;
      const want = rate > 0 ? Math.floor(due) : Math.max(0, 28 - waiting);
      if (rate > 0) due -= want;
      for (let n = 0; n < want && waiting + n < 40; n++) {
        store.spawn(rng.range(1, 4.5), rng.range(pad + 0.4, H - pad - 0.4), rng.normalClamped(0.24, 0.02, 0.19, 0.3), ped.sampleFreeSpeed(rng), 0, 0);
      }
      engine.step(store, grid, fields, dt, () => false, () => true);
      for (let k = store.count - 1; k >= 0; k--) {
        if (store.x[k] > 37) {
          store.remove(k);
          if (s >= from) out++;
        }
      }
      if (s < from || s % 5 !== 0) continue;
      samples++;
      for (let k = 0; k < store.count; k++) {
        if (store.x[k] < x0 || store.x[k] >= x1) continue;
        people++;
        speedSum += store.vx[k];
        engineSum += engine.density[k];
      }
    }
    const area = (x1 - x0) * Wd;
    const density = people / samples / area;
    const speed = people > 0 ? speedSum / people : 0;
    return {
      density,
      speed,
      engine: people > 0 ? engineSum / people : 0,
      flow: out / ((steps - from) * dt) / Wd,
    };
  }

  console.log('params', JSON.stringify(overrides));
  console.log('state                  density  speed   weidmann  engine-density  flow/m');
  const states = [
    ['feed 0.5 P/s, open', 4, 0.5],
    ['feed 1.5 P/s, open', 4, 1.5],
    ['feed 3 P/s, open', 4, 3],
    ['saturated, gate 4 m', 4, 0],
    ['saturated, gate 3 m', 3, 0],
    ['saturated, gate 2 m', 2, 0],
    ['saturated, gate 1 m', 1, 0],
  ];
  for (const [label, gate, rate] of states) {
    const r = run(gate, rate);
    const w = ped.weidmannSpeed(ped.PED_FREE_SPEED, Math.max(0.05, r.density));
    console.log(
      `${label.padEnd(22)} ${r.density.toFixed(2).padStart(6)}  ${r.speed.toFixed(2).padStart(5)}   ${w.toFixed(2).padStart(6)}    ${r.engine.toFixed(2).padStart(8)}       ${r.flow.toFixed(2)}`,
    );
  }
} finally {
  await server.close();
}
