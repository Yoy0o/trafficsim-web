import { createScenario } from '../src/scenarios';
import { hashNumbers } from '../src/core/rng';
import { POSE_STRIDE, type ParamValues, type SnapshotData } from '../src/core/types';

/** Run a scenario for `seconds` of simulated time and return the summary. */
export function run(id: string, values: ParamValues, seed: number, seconds: number): Record<string, number> {
  const sim = createScenario(id, values, seed);
  const steps = Math.round(seconds / sim.dt);
  for (let i = 0; i < steps; i++) sim.step();
  return sim.summary();
}

/** Order-independent fingerprint of a summary, for reproducibility checks. */
export function fingerprint(summary: Record<string, number>): number {
  return hashNumbers(
    Object.keys(summary)
      .sort()
      .map((k) => summary[k]),
  );
}

/** Minimum centre-to-centre distance between agents in a snapshot. */
export function minSeparation(snap: SnapshotData, kind?: number): number {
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
