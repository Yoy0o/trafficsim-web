import type { ParamValues, Scenario, ScenarioModule, ScenarioPreset } from '../core/types';
import { BUILTIN_CASES } from '../cases';
import { Catalog } from './catalog';
import { intersectionModule } from './intersection';
import { buildingModule } from './building';
import { warehouseModule } from './warehouse';

/**
 * Scenario registry.
 *
 * This is the whole extension surface of the platform: a pack provides a
 * parameter schema, a KPI schema, presets and a factory, and gets the kernel,
 * the renderer, the chart panel, the replay controls and the experiment runner
 * for free. Adding a fourth domain (rail platform, airport terminal, port
 * yard) means adding one module here.
 *
 * Modules are never modified after load. What can be *picked* for a scenario
 * — its own what-if presets, the built-in real-data cases, files imported in
 * this session — is the catalog's business (see catalog.ts).
 */
export const SCENARIOS: readonly ScenarioModule[] = [intersectionModule, buildingModule, warehouseModule];

/** The application's catalog: module presets plus the built-in case files. */
export const catalog = new Catalog(SCENARIOS, BUILTIN_CASES);

export function getScenario(id: string): ScenarioModule {
  return SCENARIOS.find((s) => s.id === id) ?? SCENARIOS[0];
}

export function createScenario(id: string, values: ParamValues, seed: number): Scenario {
  return getScenario(id).create(values, seed);
}

/** Presets and cases of a scenario, in list order. */
export function presetsOf(id: string): readonly ScenarioPreset[] {
  return catalog.presets(id);
}

/** Defaults merged with a preset, ready to hand to `create`. */
export function presetValues(id: string, presetId: string): ParamValues {
  return catalog.values(id, presetId);
}

export function findPreset(id: string, presetId: string): ScenarioPreset | undefined {
  return catalog.find(id, presetId);
}

export { Catalog, intersectionModule, buildingModule, warehouseModule };
