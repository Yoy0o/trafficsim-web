/// <reference lib="webworker" />
import { createScenario, getScenario } from '../scenarios';
import { Runner } from '../core/runner';
import { snapshotTransferables } from '../core/snapshot';
import type { BatchCase, FromWorker, ToWorker } from './protocol';

/**
 * Simulation worker.
 *
 * Interactive mode is driven by a self-rescheduling timer rather than
 * requestAnimationFrame: a worker has no frame clock, and tying the step loop
 * to one would couple determinism to display rate. The Runner decides how much
 * simulated time a tick is worth and when to publish.
 */

let runner: Runner | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let lastTick = 0;
let frameInterval = 33;

function post(msg: FromWorker, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) self.postMessage(msg, transfer);
  else self.postMessage(msg);
}

function fail(err: unknown): void {
  const e = err as Error;
  post({ type: 'error', message: e?.message ?? String(err), stack: e?.stack });
}

function stopLoop(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

function loop(): void {
  timer = null;
  if (!runner) return;
  const now = performanceNow();
  const wall = lastTick === 0 ? 16 : Math.min(250, now - lastTick);
  lastTick = now;
  try {
    const result = runner.tick(wall, now);
    if (result.snapshot) {
      post(
        {
          type: 'frame',
          snapshot: result.snapshot,
          rtf: result.rtf,
          throttled: result.throttled,
          finished: result.finished,
        },
        snapshotTransferables(result.snapshot),
      );
    }
  } catch (err) {
    fail(err);
    runner.playing = false;
  }
  // Keep ticking while playing so the clock stays smooth; idle when paused.
  if (runner.playing && !runner.finished) {
    timer = setTimeout(loop, Math.max(4, Math.floor(frameInterval / 2)));
  }
}

function publishFrame(): void {
  if (!runner) return;
  const snapshot = runner.scenario.snapshot();
  post(
    { type: 'frame', snapshot, rtf: 0, throttled: false, finished: runner.finished },
    snapshotTransferables(snapshot),
  );
}

self.onmessage = (event: MessageEvent<ToWorker>): void => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case 'init':
      case 'params': {
        stopLoop();
        const scenarioId = msg.type === 'init' ? msg.scenario : currentScenario;
        const horizon = msg.type === 'init' ? msg.horizon : currentHorizon;
        if (msg.type === 'init') frameInterval = msg.frameIntervalMs;
        currentScenario = scenarioId;
        currentHorizon = horizon;
        const wasPlaying = msg.type === 'params' ? (runner?.playing ?? false) : false;
        const speed = runner?.speed ?? 1;
        const scenario = createScenario(scenarioId, msg.values, msg.seed);
        runner = new Runner(scenario, { frameIntervalMs: frameInterval, horizon });
        runner.speed = speed;
        lastTick = 0;
        post({ type: 'ready', world: scenario.world(), dt: scenario.dt });
        publishFrame();
        if (wasPlaying) {
          runner.playing = true;
          loop();
        }
        break;
      }
      case 'control': {
        if (!runner) break;
        if (msg.speed !== undefined) runner.speed = msg.speed;
        if (msg.playing !== undefined) {
          runner.playing = msg.playing;
          lastTick = 0;
          if (msg.playing) {
            stopLoop();
            loop();
          } else {
            stopLoop();
            publishFrame();
          }
        }
        if (msg.stepOnce) {
          const snapshot = runner.stepOnce();
          post(
            { type: 'frame', snapshot, rtf: 0, throttled: false, finished: runner.finished },
            snapshotTransferables(snapshot),
          );
        }
        break;
      }
      case 'batch': {
        stopLoop();
        runner = null;
        runBatch(msg.scenario, msg.horizon, msg.cases);
        break;
      }
      default:
        break;
    }
  } catch (err) {
    fail(err);
  }
};

let currentScenario = 'intersection';
let currentHorizon = 3600;

/**
 * Headless sweep. Cases are run sequentially in this worker; the main thread
 * shards the case list across however many workers the machine has cores for,
 * which is the cheapest parallelism available in a browser.
 */
function runBatch(scenarioId: string, horizon: number, cases: BatchCase[]): void {
  const mod = getScenario(scenarioId);
  const total = cases.length;
  let done = 0;
  for (const c of cases) {
    const started = performanceNow();
    try {
      const scenario = mod.create(c.values, c.seed);
      const r = new Runner(scenario, { horizon });
      let lastReport = 0;
      const summary = r.runToHorizon(horizon, (frac) => {
        // Throttle progress messages; they are only for the progress bar.
        if (frac - lastReport >= 0.1) {
          lastReport = frac;
          post({ type: 'batch-progress', caseId: c.id, fraction: frac, done, total });
        }
      });
      done++;
      post({
        type: 'batch-result',
        caseId: c.id,
        label: c.label,
        values: c.values,
        seed: c.seed,
        summary,
        wallMs: Math.round(performanceNow() - started),
      });
    } catch (err) {
      done++;
      fail(err);
    }
  }
  post({ type: 'batch-done' });
}

function performanceNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
