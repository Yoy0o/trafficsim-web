import { type Phase, websterCycle, websterSplits } from '../../models/signal';
import { PED_GROUP, VEH_GROUP, movementsForLane } from './geometry';

/**
 * Automatic signal timing for the four-arm junction.
 *
 * Pure functions of demand and geometry — no simulation state — so the rules
 * can be tested directly. They used to live inside the scenario class, where
 * the only way to notice a starved left-turn phase was to run an hour of
 * traffic and wonder about the delay.
 *
 * The plan is Webster's, with three corrections that measured turning counts
 * made necessary (see docs/ALGORITHMS.md 2.5):
 *   - critical flows are per lane group, so a shared through+right lane counts
 *     both movements;
 *   - phases are re-balanced after pedestrian minimums stretch the cycle;
 *   - a phase needs START_LOSS seconds before it discharges at saturation
 *     flow, and the saturation flow used is the one the simulated queue
 *     actually achieves, not the HCM base value.
 */

/**
 * Saturation flow the *simulated* queue discharges at over a typical green,
 * veh/s per lane. IDM vehicles leaving a standing queue average ~2.25 s headway
 * (they only reach the 2.0 s steady-state headway after six or seven vehicles).
 */
export const DISCHARGE_FLOW_PER_LANE = 1600 / 3600;
/** Longest cycle the automatic timing will produce, s. */
export const MAX_CYCLE = 150;
/** Target degree of saturation of each phase's critical lane group. */
export const TARGET_X = 0.85;
/** Green lost at the start of a phase before the queue moves at saturation flow, s. */
export const START_LOSS = 3;

export interface TimingInput {
  /** Approach volume per arm [N, E, S, W], veh/h. */
  volumes: readonly number[];
  /** Left-turn share per arm, 0..1. */
  leftShares: readonly number[];
  /** Approach lanes per arm. */
  lanes: readonly number[];
  /** Multiplier from mean to design (peak-interval) flow. */
  designFactor: number;
  protectedLeft: boolean;
  yellow: number;
  allRed: number;
  minGreen: number;
  /** Minimum green of a phase that runs a pedestrian crossing, s. */
  pedMinGreen: number;
  /** A fixed cycle length, s; omit for the automatic (Webster-based) cycle. */
  manualCycle?: number;
}

/**
 * Signal groups served by each phase. With protected lefts this is the
 * familiar four-phase plan; with permissive lefts it collapses to two and the
 * left turns find gaps instead. Pedestrian groups run with the parallel
 * vehicle phase, as on a standard two-stage crossing.
 */
export function phaseGroups(protectedLeft: boolean): number[][] {
  return protectedLeft
    ? [
        [VEH_GROUP(0, false), VEH_GROUP(2, false), PED_GROUP(1), PED_GROUP(3)],
        [VEH_GROUP(0, true), VEH_GROUP(2, true)],
        [VEH_GROUP(1, false), VEH_GROUP(3, false), PED_GROUP(0), PED_GROUP(2)],
        [VEH_GROUP(1, true), VEH_GROUP(3, true)],
      ]
    : [
        [VEH_GROUP(0, false), VEH_GROUP(2, false), PED_GROUP(1), PED_GROUP(3)],
        [VEH_GROUP(1, false), VEH_GROUP(3, false), PED_GROUP(0), PED_GROUP(2)],
      ];
}

/** Lanes of an `n`-lane approach that serve any of the `wanted` movements. */
function lanesServing(n: number, wanted: readonly string[]): number {
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (movementsForLane(i, n).some((mv) => wanted.includes(mv))) count++;
  }
  return Math.max(1, count);
}

/**
 * Critical flow ratio (v/s) per phase.
 *
 * Flows are per *lane group*, not per movement: a shared through+right lane
 * carries both, and drivers balance across the lanes of a group, so the
 * critical lane of the through phase sees (through + right) / lanes. Rating it
 * on the through volume alone undersizes the phase by the right-turn share.
 */
export function criticalRatios(input: TimingInput, groups: readonly number[][]): number[] {
  const groupFlow = (arm: number, leftGroup: boolean): number => {
    const lanes = input.lanes[arm];
    const left = input.leftShares[arm];
    const volume = (input.volumes[arm] * input.designFactor) / 3600;
    if (leftGroup) return (volume * left) / lanesServing(lanes, ['L']);
    // Permissive lefts discharge with the through phase, from every lane.
    if (!input.protectedLeft) return volume / lanes;
    return (volume * (1 - left)) / lanesServing(lanes, ['T', 'R']);
  };
  return groups.map((group) => {
    let critical = 0;
    for (const g of group) {
      if (g >= 8) continue; // pedestrian group
      critical = Math.max(critical, groupFlow(Math.floor(g / 2), g % 2 === 1) / DISCHARGE_FLOW_PER_LANE);
    }
    return critical;
  });
}

/** Build the phase plan: groups, greens, minimums and clearance intervals. */
export function designPhases(input: TimingInput): Phase[] {
  const groups = phaseGroups(input.protectedLeft);
  const ratios = criticalRatios(input, groups);
  const lostTime = groups.length * (input.yellow + input.allRed);
  const manual = input.manualCycle !== undefined;
  const cycle = manual ? (input.manualCycle as number) : websterCycle(lostTime, ratios);
  const splits = websterSplits(cycle, lostTime, ratios);
  const servesPed = groups.map((g) => g.some((x) => x >= 8));
  const mins = servesPed.map((ped) => (ped ? input.pedMinGreen : input.minGreen));
  let greens = splits.map((split, i) => Math.max(mins[i], Math.round(split)));

  if (!manual) {
    // A pedestrian minimum stretches the cycle beyond the Webster optimum.
    // Phases not bound by a minimum must grow with it, or their share of the
    // cycle — and their capacity — quietly shrinks. Grow every phase until its
    // critical lane group fits at the target degree of saturation, at the
    // cycle length that actually results.
    for (let iter = 0; iter < 60; iter++) {
      const cycleNow = lostTime + greens.reduce((a, b) => a + b, 0);
      const next = greens.map((g, i) =>
        ratios[i] > 0 ? Math.min(90, Math.max(g, START_LOSS + (ratios[i] * cycleNow) / TARGET_X)) : g,
      );
      const moved = next.some((g, i) => g - greens[i] > 0.05);
      greens = next;
      if (!moved) break;
    }
    // Over-saturated demand has no finite answer; hold the cycle at a
    // practical maximum and shrink the discretionary green proportionally.
    const total = lostTime + greens.reduce((a, b) => a + b, 0);
    if (total > MAX_CYCLE) {
      const minSum = mins.reduce((a, b) => a + b, 0);
      const scale = Math.max(0, (MAX_CYCLE - lostTime - minSum) / Math.max(1e-6, total - lostTime - minSum));
      greens = greens.map((g, i) => mins[i] + (g - mins[i]) * scale);
    }
    greens = greens.map((g) => Math.ceil(g - 1e-6));
  }

  return groups.map((g, i) => ({
    id: i,
    label: `P${i + 1}`,
    groups: g,
    green: greens[i],
    minGreen: mins[i],
    maxGreen: Math.max(greens[i], Math.round(greens[i] * 2.0)),
    yellow: input.yellow,
    allRed: input.allRed,
  }));
}
