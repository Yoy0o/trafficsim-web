import type { ParamValues, Scenario, ScenarioModule, ScenarioPreset } from '../core/types';
import { formatIssues, parseCase } from '../core/casefile';
import { BUILTIN_CASES } from '../cases';
import { intersectionModule } from './intersection/scenario';
import { buildingModule } from './building/scenario';
import { warehouseModule } from './warehouse/scenario';

/**
 * Scenario registry.
 *
 * This is the whole extension surface of the platform: a pack provides a
 * parameter schema, a KPI schema, presets and a factory, and gets the kernel,
 * the renderer, the chart panel, the replay controls and the experiment runner
 * for free. Adding a fourth domain (rail platform, airport terminal, port
 * yard) means adding one module here.
 *
 * Presets come in two kinds. `synthetic` ones are the hand-set what-if
 * configurations each pack ships with; `data` ones are case files built from
 * real-world datasets (src/cases) and go through exactly the validation a
 * user's own case file goes through.
 */
export const SCENARIOS: ScenarioModule[] = [intersectionModule, buildingModule, warehouseModule];

for (const mod of SCENARIOS) {
  for (const preset of mod.presets) preset.kind ??= 'synthetic';
}
for (const doc of BUILTIN_CASES) {
  const parsed = parseCase(doc, SCENARIOS);
  if (!parsed.ok || !parsed.preset || !parsed.scenario) {
    // A broken built-in case is a build defect, not a runtime condition.
    const id = (doc as { id?: string } | null)?.id ?? '?';
    throw new Error(`built-in case "${id}" is invalid:\n${formatIssues(parsed.issues)}`);
  }
  getScenario(parsed.scenario).presets.push(parsed.preset);
}

export function getScenario(id: string): ScenarioModule {
  return SCENARIOS.find((s) => s.id === id) ?? SCENARIOS[0];
}

export function createScenario(id: string, values: ParamValues, seed: number): Scenario {
  return getScenario(id).create(values, seed);
}

/** Defaults merged with a preset, ready to hand to `create`. */
export function presetValues(id: string, presetId: string): ParamValues {
  const mod = getScenario(id);
  const preset = mod.presets.find((p) => p.id === presetId);
  return { ...mod.defaults, ...(preset?.values ?? {}) };
}

export function findPreset(id: string, presetId: string): ScenarioPreset | undefined {
  return getScenario(id).presets.find((p) => p.id === presetId);
}

export { intersectionModule, buildingModule, warehouseModule };
