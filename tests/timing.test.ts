import { describe, expect, it } from 'vitest';
import {
  DISCHARGE_FLOW_PER_LANE,
  MAX_CYCLE,
  START_LOSS,
  criticalRatios,
  designPhases,
  phaseGroups,
  type TimingInput,
} from '../src/scenarios/intersection/timing';

const base: TimingInput = {
  volumes: [900, 650, 900, 650],
  leftShares: [0.18, 0.18, 0.18, 0.18],
  lanes: [3, 3, 3, 3],
  designFactor: 1,
  protectedLeft: true,
  yellow: 3,
  allRed: 2,
  minGreen: 8,
  pedMinGreen: 23,
};

const cycleOf = (phases: { green: number; yellow: number; allRed: number }[]): number =>
  phases.reduce((a, p) => a + p.green + p.yellow + p.allRed, 0);

describe('signal timing', () => {
  it('uses four phases with protected lefts and two without', () => {
    expect(phaseGroups(true).length).toBe(4);
    expect(phaseGroups(false).length).toBe(2);
    // Every vehicle group 0..7 is served exactly once in the protected plan.
    const served = phaseGroups(true)
      .flat()
      .filter((g) => g < 8)
      .sort((a, b) => a - b);
    expect(served).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // Pedestrians cross an arm only while its own traffic is held.
    for (const group of phaseGroups(true)) {
      for (const ped of group.filter((g) => g >= 8)) {
        const arm = ped - 8;
        expect(group).not.toContain(arm * 2);
        expect(group).not.toContain(arm * 2 + 1);
      }
    }
  });

  it('rates the through phase on through + right traffic sharing its lanes', () => {
    const groups = phaseGroups(true);
    const [throughNS, leftNS] = criticalRatios(base, groups);
    // 900 veh/h, 18 % left: 738 veh/h over the two non-left lanes, 162 on the left lane.
    expect(throughNS).toBeCloseTo(738 / 2 / 3600 / DISCHARGE_FLOW_PER_LANE, 6);
    expect(leftNS).toBeCloseTo(162 / 3600 / DISCHARGE_FLOW_PER_LANE, 6);
    // Without a protected phase the lefts discharge with everyone else, over all lanes.
    const [permissive] = criticalRatios({ ...base, protectedLeft: false }, phaseGroups(false));
    expect(permissive).toBeCloseTo(900 / 3 / 3600 / DISCHARGE_FLOW_PER_LANE, 6);
  });

  it('gives every phase the green its critical lane group needs at the resulting cycle', () => {
    for (const input of [
      base,
      { ...base, lanes: [4, 4, 4, 4], volumes: [928, 969, 1102, 806], pedMinGreen: 28.5, designFactor: 1.15 },
      { ...base, lanes: [2, 2, 2, 2], volumes: [650, 580, 575, 430], protectedLeft: false, pedMinGreen: 18 },
    ]) {
      const phases = designPhases(input);
      const cycle = cycleOf(phases);
      const ratios = criticalRatios(input, phaseGroups(input.protectedLeft));
      phases.forEach((phase, i) => {
        // Vehicles the critical lane must discharge per cycle, and how many fit
        // into the green once the start-up loss is taken off.
        const demand = ratios[i] * DISCHARGE_FLOW_PER_LANE * cycle;
        const capacity = Math.max(0, phase.green - START_LOSS) * DISCHARGE_FLOW_PER_LANE;
        expect(capacity, `phase ${phase.label}`).toBeGreaterThanOrEqual(demand * 0.999);
        expect(phase.green).toBeGreaterThanOrEqual(phase.minGreen - 1e-9);
      });
    }
  });

  it('lengthens the protected lefts when a pedestrian minimum stretches the cycle (regression)', () => {
    // The wide-junction case that used to starve its left turns: the through
    // phases are pinned at the pedestrian minimum, so the cycle is far longer
    // than Webster's optimum and a split computed for that optimum is too short.
    const short = designPhases({ ...base, lanes: [4, 4, 4, 4], volumes: [928, 969, 1102, 806], pedMinGreen: 10 });
    const stretched = designPhases({ ...base, lanes: [4, 4, 4, 4], volumes: [928, 969, 1102, 806], pedMinGreen: 30 });
    expect(cycleOf(stretched)).toBeGreaterThan(cycleOf(short));
    expect(stretched[1].green).toBeGreaterThan(short[1].green);
    expect(stretched[1].green).toBeGreaterThanOrEqual(12);
  });

  it('times for the peak interval when a design factor is given', () => {
    const mean = designPhases(base);
    const peak = designPhases({ ...base, designFactor: 1.3 });
    expect(cycleOf(peak)).toBeGreaterThan(cycleOf(mean));
    expect(peak[1].green).toBeGreaterThanOrEqual(mean[1].green);
  });

  it('caps the cycle when demand has no finite answer', () => {
    const phases = designPhases({ ...base, volumes: [2400, 2400, 2400, 2400] });
    // Rounding each green up can add at most a second per phase.
    expect(cycleOf(phases)).toBeLessThanOrEqual(MAX_CYCLE + phases.length);
    for (const p of phases) expect(p.green).toBeGreaterThanOrEqual(p.minGreen - 1e-9);
  });

  it('honours a manual cycle length and still respects the minimums', () => {
    const phases = designPhases({ ...base, manualCycle: 120 });
    for (const p of phases) expect(p.green).toBeGreaterThanOrEqual(p.minGreen - 1e-9);
    // Splits come from the stated cycle, so the plan lands near it.
    expect(cycleOf(phases)).toBeGreaterThan(100);
    expect(cycleOf(phases)).toBeLessThan(140);
  });
});
