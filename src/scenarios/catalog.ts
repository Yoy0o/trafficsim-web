import type { ParamValues, ScenarioModule, ScenarioPreset } from '../core/types';
import { formatIssues, parseCase } from '../core/casefile';

/**
 * Preset catalog: everything that can be picked from the "方案" list.
 *
 * A scenario module is an immutable description of a model — its schema, its
 * hand-set what-if presets, its factory. Which *cases* are available is a
 * different kind of fact: it grows at run time when the user imports a file.
 * The two used to be the same array (cases were pushed into `module.presets`
 * at load, imports later), which made every reader of a module depend on who
 * had touched it before. The catalog keeps that mutable part in one object
 * that can be constructed fresh — a test gets its own, the app has one.
 *
 * Three sources, in list order:
 *   synthetic : the module's own presets
 *   data      : built-in case files (src/cases), validated like any import
 *   data      : case files imported in this session
 */
export class Catalog {
  private readonly modules: readonly ScenarioModule[];
  private readonly entries = new Map<string, ScenarioPreset[]>();

  constructor(modules: readonly ScenarioModule[], builtinCases: readonly unknown[] = []) {
    this.modules = modules;
    for (const mod of modules) {
      this.entries.set(
        mod.id,
        mod.presets.map((preset) => ({
          ...preset,
          kind: preset.kind ?? 'synthetic',
        })),
      );
    }
    for (const doc of builtinCases) {
      const parsed = parseCase(doc, modules);
      if (!parsed.ok || !parsed.preset || !parsed.scenario) {
        // A broken built-in case is a build defect, not a runtime condition.
        const id = (doc as { id?: string } | null)?.id ?? '?';
        throw new Error(`built-in case "${id}" is invalid:\n${formatIssues(parsed.issues)}`);
      }
      this.add(parsed.scenario, parsed.preset);
    }
  }

  /** Every preset of a scenario: synthetic first, then data cases. */
  presets(scenarioId: string): readonly ScenarioPreset[] {
    return this.entries.get(scenarioId) ?? [];
  }

  find(scenarioId: string, presetId: string): ScenarioPreset | undefined {
    return this.presets(scenarioId).find((p) => p.id === presetId);
  }

  /** Module defaults merged with a preset, ready to hand to `create`. */
  values(scenarioId: string, presetId: string): ParamValues {
    const mod = this.modules.find((m) => m.id === scenarioId);
    return {
      ...(mod?.defaults ?? {}),
      ...(this.find(scenarioId, presetId)?.values ?? {}),
    };
  }

  /**
   * Register a case. One with an id already present replaces it, so
   * re-importing an edited file updates the entry instead of piling up.
   */
  add(scenarioId: string, preset: ScenarioPreset): void {
    const list = this.entries.get(scenarioId);
    if (!list) throw new Error(`unknown scenario "${scenarioId}"`);
    const at = list.findIndex((p) => p.id === preset.id);
    if (at >= 0) list[at] = preset;
    else list.push(preset);
  }
}
