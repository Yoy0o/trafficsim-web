import { clamp } from '../core/math';

/**
 * Signal control.
 *
 * Three controllers, deliberately: they are the three answers an operator will
 * actually compare, and they share one interface so the scenario and the KPI
 * layer never branch on control type.
 *
 *   - FixedTime   : ring-barrier style fixed plan, timed by Webster's method
 *   - Actuated    : min/max green with gap-out, i.e. a real cabinet's behaviour
 *   - MaxPressure : queue-feedback adaptive control, provably stabilising
 *                   (Varaiya 2013); the honest baseline for "AI signals"
 *
 * `SignalController.update()` is pure bookkeeping plus a phase decision; the
 * movement-level right of way it exposes is what the vehicle model reads.
 */

export const SignalState = {
  Green: 0,
  Yellow: 1,
  Red: 2,
} as const;
export type SignalStateValue = (typeof SignalState)[keyof typeof SignalState];

export interface Phase {
  id: number;
  label: string;
  /** Signal groups that get green in this phase. */
  groups: number[];
  /** Fixed-time green, s (ignored by adaptive controllers). */
  green: number;
  minGreen: number;
  maxGreen: number;
  yellow: number;
  allRed: number;
}

/** What the controller needs to know about the field, per signal group. */
export interface DetectorReading {
  /** Vehicles waiting at or approaching the stop line. */
  queue: number;
  /** Vehicles on the downstream receiving lane — max-pressure needs it. */
  downstream: number;
  /** Seconds since a vehicle last crossed the detector; Infinity if none. */
  headway: number;
  /** A call is registered (vehicle or pedestrian push-button). */
  demand: boolean;
}

export interface SignalController {
  readonly kind: string;
  /** Current phase index. */
  readonly phase: number;
  /** Seconds the current phase (incl. clearance) has been running. */
  readonly phaseTime: number;
  readonly cycleLength: number;
  update(dt: number, readings: DetectorReading[]): void;
  state(group: number): SignalStateValue;
  /** Seconds until this group next turns green; Infinity if unknown. */
  timeToGreen(group: number): number;
}

abstract class BaseController implements SignalController {
  abstract readonly kind: string;
  phase = 0;
  phaseTime = 0;
  protected interval: 'green' | 'yellow' | 'allred' = 'green';
  protected intervalTime = 0;
  protected readonly phases: Phase[];
  protected readonly groupCount: number;
  /** Cumulative green time per group, for utilisation reporting. */
  readonly greenTime: Float64Array;

  constructor(phases: Phase[], groupCount: number) {
    this.phases = phases;
    this.groupCount = groupCount;
    this.greenTime = new Float64Array(groupCount);
  }

  get cycleLength(): number {
    return this.phases.reduce((a, p) => a + p.green + p.yellow + p.allRed, 0);
  }

  state(group: number): SignalStateValue {
    const active = this.phases[this.phase].groups.includes(group);
    if (!active) return SignalState.Red;
    if (this.interval === 'green') return SignalState.Green;
    if (this.interval === 'yellow') return SignalState.Yellow;
    return SignalState.Red;
  }

  timeToGreen(group: number): number {
    if (this.state(group) === SignalState.Green) return 0;
    let acc = 0;
    const current = this.phases[this.phase];
    acc += Math.max(0, current.green + current.yellow + current.allRed - this.phaseTime);
    for (let k = 1; k <= this.phases.length; k++) {
      const p = this.phases[(this.phase + k) % this.phases.length];
      if (p.groups.includes(group)) return acc;
      acc += p.green + p.yellow + p.allRed;
    }
    return Infinity;
  }

  protected advanceIntervals(dt: number, greenDone: () => boolean): void {
    this.phaseTime += dt;
    this.intervalTime += dt;
    const p = this.phases[this.phase];
    for (const g of p.groups) {
      if (this.interval === 'green') this.greenTime[g] += dt;
    }
    if (this.interval === 'green') {
      if (greenDone()) {
        this.interval = 'yellow';
        this.intervalTime = 0;
      }
    } else if (this.interval === 'yellow') {
      if (this.intervalTime >= p.yellow) {
        this.interval = 'allred';
        this.intervalTime = 0;
      }
    } else if (this.intervalTime >= p.allRed) {
      this.phase = this.nextPhase();
      this.interval = 'green';
      this.intervalTime = 0;
      this.phaseTime = 0;
    }
  }

  protected nextPhase(): number {
    return (this.phase + 1) % this.phases.length;
  }

  abstract update(dt: number, readings: DetectorReading[]): void;
}

export class FixedTimeController extends BaseController {
  readonly kind = 'fixed';

  update(dt: number, _readings: DetectorReading[]): void {
    this.advanceIntervals(dt, () => this.intervalTime >= this.phases[this.phase].green);
  }
}

/**
 * Vehicle-actuated control: extend green while vehicles keep arriving within
 * the passage gap, bounded by min and max green. Skips phases with no call,
 * which is where most of its benefit comes from off-peak.
 */
export class ActuatedController extends BaseController {
  readonly kind = 'actuated';
  /** Passage / gap-out time, s. */
  gapOut: number;
  private lastReadings: DetectorReading[] = [];

  constructor(phases: Phase[], groupCount: number, gapOut = 3) {
    super(phases, groupCount);
    this.gapOut = gapOut;
  }

  update(dt: number, readings: DetectorReading[]): void {
    this.lastReadings = readings;
    const p = this.phases[this.phase];
    this.advanceIntervals(dt, () => {
      if (this.intervalTime < p.minGreen) return false;
      if (this.intervalTime >= p.maxGreen) return true; // max-out
      // Gap-out: no vehicle within the passage time on any served group.
      let minHeadway = Infinity;
      for (const g of p.groups) {
        const r = readings[g];
        if (!r) continue;
        if (r.queue > 0) return false;
        minHeadway = Math.min(minHeadway, r.headway);
      }
      return minHeadway >= this.gapOut;
    });
  }

  protected override nextPhase(): number {
    // Skip phases with no registered call, but never starve: a phase that has
    // been skipped while demand exists elsewhere still comes round next cycle.
    for (let k = 1; k <= this.phases.length; k++) {
      const idx = (this.phase + k) % this.phases.length;
      const p = this.phases[idx];
      const called = p.groups.some((g) => {
        const r = this.lastReadings[g];
        return !r || r.demand || r.queue > 0;
      });
      if (called) return idx;
    }
    return (this.phase + 1) % this.phases.length;
  }
}

/**
 * Max-pressure control (Varaiya 2013; Wongpiromsarn et al. 2012).
 *
 * Each phase's pressure is the sum over its movements of (upstream queue -
 * downstream queue); serve the phase with the highest pressure, subject to min
 * green. Under mild conditions it maximises the stability region without
 * knowing demand — which makes it the right baseline to beat before anyone
 * reaches for reinforcement learning.
 */
export class MaxPressureController extends BaseController {
  readonly kind = 'maxpressure';
  /** Weight on the downstream term; 0 collapses to greedy longest-queue. */
  downstreamWeight: number;
  private pressures: number[] = [];

  constructor(phases: Phase[], groupCount: number, downstreamWeight = 1) {
    super(phases, groupCount);
    this.downstreamWeight = downstreamWeight;
  }

  update(dt: number, readings: DetectorReading[]): void {
    this.pressures = this.phases.map((p) =>
      p.groups.reduce((acc, g) => {
        const r = readings[g];
        if (!r) return acc;
        return acc + r.queue - this.downstreamWeight * r.downstream;
      }, 0),
    );
    const p = this.phases[this.phase];
    this.advanceIntervals(dt, () => {
      if (this.intervalTime < p.minGreen) return false;
      if (this.intervalTime >= p.maxGreen) return true;
      const best = this.bestPhase();
      return best !== this.phase && this.pressures[best] > this.pressures[this.phase] + 0.5;
    });
  }

  protected override nextPhase(): number {
    const best = this.bestPhase();
    // Rotate when everything is empty, so the plan stays predictable.
    if (this.pressures[best] <= 0) return (this.phase + 1) % this.phases.length;
    return best;
  }

  private bestPhase(): number {
    let best = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < this.pressures.length; i++) {
      if (this.pressures[i] > bestVal) {
        bestVal = this.pressures[i];
        best = i;
      }
    }
    return best;
  }

  /** Exposed for the UI's control-diagnostics strip. */
  pressureOf(phase: number): number {
    return this.pressures[phase] ?? 0;
  }
}

/**
 * Webster's optimum cycle length (1958):
 *   C0 = (1.5 L + 5) / (1 - Y)
 * where L is total lost time and Y the sum of critical flow ratios.
 * Green is then split in proportion to the critical ratios.
 */
export function websterCycle(lostTime: number, criticalRatios: readonly number[]): number {
  const Y = criticalRatios.reduce((a, b) => a + Math.max(0, b), 0);
  if (Y >= 0.95) return 150; // oversaturated: cap rather than return nonsense
  return clamp((1.5 * lostTime + 5) / (1 - Y), 30, 150);
}

export function websterSplits(
  cycle: number,
  lostTime: number,
  criticalRatios: readonly number[],
): number[] {
  const Y = criticalRatios.reduce((a, b) => a + Math.max(0, b), 0);
  const effective = Math.max(5, cycle - lostTime);
  if (Y <= 1e-6) return criticalRatios.map(() => effective / criticalRatios.length);
  return criticalRatios.map((r) => Math.max(5, (Math.max(0, r) / Y) * effective));
}

/**
 * Build a standard 4-phase plan (NS through+right, NS left, EW through+right,
 * EW left) from critical flow ratios, timed by Webster.
 * `groupsByPhase` keeps the phase/group mapping with the caller, since that is
 * geometry-specific.
 */
export function websterPlan(
  groupsByPhase: number[][],
  criticalRatios: number[],
  yellow = 3,
  allRed = 2,
  minGreen = 7,
): Phase[] {
  const lostTime = groupsByPhase.length * (yellow + allRed);
  const cycle = websterCycle(lostTime, criticalRatios);
  const splits = websterSplits(cycle, lostTime, criticalRatios);
  return groupsByPhase.map((groups, i) => ({
    id: i,
    label: `P${i + 1}`,
    groups,
    green: Math.max(minGreen, Math.round(splits[i])),
    minGreen,
    maxGreen: Math.max(minGreen, Math.round(splits[i] * 2.2)),
    yellow,
    allRed,
  }));
}
