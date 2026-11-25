import type { Scenario, SnapshotData } from './types';

export interface RunnerOptions {
  /** Minimum wall-clock gap between emitted frames, ms. */
  frameIntervalMs?: number;
  /** Hard CPU budget per tick, ms. Protects the worker's responsiveness. */
  budgetMs?: number;
  /** Stop the run at this simulated time, seconds. 0 = open-ended. */
  horizon?: number;
}

export interface TickResult {
  snapshot: SnapshotData | null;
  /** Simulated seconds achieved per wall second in this tick. */
  rtf: number;
  /** True when the step budget, not the clock, limited progress. */
  throttled: boolean;
  finished: boolean;
}

/**
 * Drives a Scenario in simulated time and decides when to publish a frame.
 *
 * Two separable clocks, which is the whole point:
 *   - the *simulation* advances in fixed `scenario.dt` steps (determinism)
 *   - the *display* samples it at most every `frameIntervalMs` (smoothness)
 *
 * So changing playback speed, or falling behind real time, never changes the
 * result — it only changes how much of it you see. The same class runs the
 * interactive view and the headless sweep workers.
 */
export class Runner {
  readonly scenario: Scenario;
  playing = false;
  /** Simulated seconds per wall second requested by the user. */
  speed = 1;
  t = 0;
  steps = 0;
  private debt = 0;
  private lastFrameAt = -Infinity;
  private readonly frameIntervalMs: number;
  private readonly budgetMs: number;
  readonly horizon: number;

  constructor(scenario: Scenario, opts: RunnerOptions = {}) {
    this.scenario = scenario;
    this.frameIntervalMs = opts.frameIntervalMs ?? 33;
    this.budgetMs = opts.budgetMs ?? 12;
    this.horizon = opts.horizon ?? 0;
  }

  get finished(): boolean {
    return this.horizon > 0 && this.t >= this.horizon - 1e-9;
  }

  /** Advance one native step regardless of play state (frame-stepping). */
  stepOnce(): SnapshotData {
    this.advance(1);
    return this.frame(true);
  }

  /**
   * Called from the worker's timer with the elapsed wall time.
   * Emits a frame when the display interval has passed, or on demand.
   */
  tick(wallMs: number, nowMs: number, forceFrame = false): TickResult {
    const dt = this.scenario.dt;
    let throttled = false;
    if (this.playing && !this.finished) {
      this.debt += (wallMs / 1000) * this.speed;
      const started = nowMs;
      let count = 0;
      const maxSteps = Math.max(1, Math.ceil(this.debt / dt));
      while (count < maxSteps && this.debt >= dt && !this.finished) {
        this.advance(1);
        count++;
        this.debt -= dt;
        if (count % 4 === 0 && performanceNow() - started > this.budgetMs) {
          throttled = true;
          break;
        }
      }
      if (throttled) {
        // Drop the backlog instead of chasing it; a 20x run that cannot keep
        // up should slow down, not stutter and then jump.
        this.debt = 0;
      }
    }
    const due = forceFrame || nowMs - this.lastFrameAt >= this.frameIntervalMs;
    const snapshot = due ? this.frame(false) : null;
    if (snapshot) this.lastFrameAt = nowMs;
    const rtf = wallMs > 0 ? (this.speed * (throttled ? 0.5 : 1)) : 0;
    return { snapshot, rtf, throttled, finished: this.finished };
  }

  /**
   * Headless: run to the horizon as fast as possible, return the summary.
   * `onProgress` is called with a 0..1 fraction so a sweep can report progress
   * without emitting frames.
   */
  runToHorizon(horizon: number, onProgress?: (frac: number) => void): Record<string, number> {
    const dt = this.scenario.dt;
    const total = Math.max(1, Math.ceil(horizon / dt));
    const chunk = Math.max(1, Math.floor(total / 100));
    for (let i = 0; i < total; i++) {
      this.advance(1);
      if (onProgress && i % chunk === 0) onProgress(i / total);
    }
    onProgress?.(1);
    return this.scenario.summary();
  }

  private advance(n: number): void {
    for (let i = 0; i < n; i++) {
      this.scenario.step();
      this.steps++;
      this.t += this.scenario.dt;
    }
  }

  private frame(force: boolean): SnapshotData {
    const s = this.scenario.snapshot();
    if (force) this.lastFrameAt = performanceNow();
    return s;
  }
}

function performanceNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
