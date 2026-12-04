import type { KpiDef, ParamDef, ParamValues } from '../core/types';
import { Welford } from '../core/metrics';
import { isSuperseded } from '../core/casefile';
import type { BatchCase, FromWorker } from '../worker/protocol';
import { clear, downloadText, el, fmt, toCsv, uid } from './dom';

/**
 * What-if runner.
 *
 * This is the part that turns a simulation into a decision tool. Three modes,
 * each answering a question an operator actually asks:
 *
 *   - sweep      : "how does X respond as I vary this one lever?"
 *   - presets    : "how do these candidate designs compare?"
 *   - replicate  : "is that difference real, or is it the random seed?"
 *
 * Every mode runs the *same* kernel headlessly in parallel workers, with one
 * run per (case, seed). Results are reported as mean +/- 95% CI across seeds,
 * because a single stochastic run is not an answer — and the replicate mode
 * exists precisely so that the width of that interval is visible before anyone
 * reads a 3% improvement as a finding.
 */

export interface ExperimentContext {
  scenarioId: string;
  values: ParamValues;
  params: readonly ParamDef[];
  kpis: readonly KpiDef[];
  presets: readonly {
    id: string;
    label: string;
    values: ParamValues;
    kind?: 'synthetic' | 'data';
  }[];
  horizon: number;
  seed: number;
}

interface RunRow {
  caseId: string;
  label: string;
  seed: number;
  summary: Record<string, number>;
  wallMs: number;
}

type Mode = 'sweep' | 'presets' | 'cases' | 'replicate';

export class ExperimentPanel {
  private readonly root: HTMLElement;
  private readonly getContext: () => ExperimentContext;
  private readonly onApply: (values: ParamValues) => void;
  private workers: Worker[] = [];
  private rows: RunRow[] = [];
  private running = false;

  private modeSelect!: HTMLSelectElement;
  private paramSelect!: HTMLSelectElement;
  private kpiSelect!: HTMLSelectElement;
  private minInput!: HTMLInputElement;
  private maxInput!: HTMLInputElement;
  private stepsInput!: HTMLInputElement;
  private seedsInput!: HTMLInputElement;
  private horizonInput!: HTMLInputElement;
  private runButton!: HTMLButtonElement;
  private progressBar!: HTMLElement;
  private statusLine!: HTMLElement;
  private resultsBox!: HTMLElement;
  private sweepFields!: HTMLElement;

  constructor(root: HTMLElement, getContext: () => ExperimentContext, onApply: (values: ParamValues) => void) {
    this.root = root;
    this.getContext = getContext;
    this.onApply = onApply;
  }

  build(): void {
    clear(this.root);
    const ctx = this.getContext();

    this.modeSelect = el('select');
    const modes: [Mode, string][] = [
      ['sweep', '参数扫描（单因子响应）'],
      ['presets', '方案对比（参数化预设）'],
    ];
    // Comparing real-data cases only makes sense when there is more than one.
    if (ctx.presets.filter((p) => p.kind === 'data').length >= 2) modes.push(['cases', '案例对比（真实数据案例）']);
    modes.push(['replicate', '重复试验（估计置信区间）']);
    for (const [value, label] of modes) {
      this.modeSelect.append(el('option', { value, text: label }));
    }
    this.modeSelect.addEventListener('change', () => this.syncMode());

    this.paramSelect = el('select');
    this.kpiSelect = el('select');
    this.minInput = el('input', { type: 'number' });
    this.maxInput = el('input', { type: 'number' });
    this.stepsInput = el('input', {
      type: 'number',
      value: 5,
      min: 2,
      max: 12,
    });
    this.seedsInput = el('input', {
      type: 'number',
      value: 3,
      min: 1,
      max: 12,
    });
    this.horizonInput = el('input', {
      type: 'number',
      value: Math.min(1800, ctx.horizon),
      min: 300,
      step: 300,
    });

    this.populateSelectors(ctx);
    this.paramSelect.addEventListener('change', () => this.syncParamRange());

    this.runButton = el('button', {
      type: 'button',
      class: 'primary',
      text: '运行推演',
    });
    this.runButton.addEventListener('click', () => (this.running ? this.cancel() : this.run()));
    const exportButton = el('button', { type: 'button', text: '导出 CSV' });
    exportButton.addEventListener('click', () => this.exportCsv());

    this.progressBar = el('i');
    this.statusLine = el('div', {
      class: 'status-line',
      role: 'status',
      text: '选择一个因子，并行跑多组种子后对比均值与置信区间。',
    });
    this.resultsBox = el('div', { class: 'exp-wrap' });

    this.sweepFields = el('div', {}, [
      labelled('扫描因子', this.paramSelect),
      el('div', { class: 'row' }, [
        labelled('下限', this.minInput),
        labelled('上限', this.maxInput),
        labelled('取点', this.stepsInput),
      ]),
    ]);

    this.root.append(
      labelled('推演模式', this.modeSelect),
      this.sweepFields,
      labelled('排序指标', this.kpiSelect),
      el('div', { class: 'row' }, [
        labelled('每组种子数', this.seedsInput),
        labelled('单次时长 (s)', this.horizonInput),
      ]),
      el('div', { class: 'toolbar' }, [this.runButton, exportButton]),
      el('div', { class: 'progress-line' }, [this.progressBar]),
      this.statusLine,
      this.resultsBox,
    );
    this.syncMode();
  }

  private populateSelectors(ctx: ExperimentContext): void {
    clear(this.paramSelect);
    for (const p of ctx.params) {
      if (p.type !== 'number' || p.sweepable === false) continue;
      // A control replaced by case data would sweep without effect.
      if (isSuperseded(p.supersededBy, ctx.values)) continue;
      this.paramSelect.append(el('option', { value: p.key, text: `${p.group} · ${p.label}` }));
    }
    clear(this.kpiSelect);
    for (const k of ctx.kpis) {
      this.kpiSelect.append(el('option', { value: k.key, text: `${k.label} (${k.unit})` }));
    }
    this.syncParamRange();
  }

  /** Default the sweep range to the parameter's declared domain around current. */
  private syncParamRange(): void {
    const ctx = this.getContext();
    const def = ctx.params.find((p) => p.key === this.paramSelect.value);
    if (!def) return;
    const current = Number(ctx.values[def.key] ?? 0);
    const lo = def.min ?? current * 0.5;
    const hi = def.max ?? current * 1.5;
    this.minInput.value = String(Math.max(lo, Math.round(current * 0.6 * 100) / 100));
    this.maxInput.value = String(Math.min(hi, Math.round(current * 1.6 * 100) / 100));
    this.minInput.step = String(def.step ?? 1);
    this.maxInput.step = String(def.step ?? 1);
  }

  private syncMode(): void {
    const mode = this.modeSelect.value as Mode;
    this.sweepFields.hidden = mode !== 'sweep';
  }

  /** Rebuild selectors when the scenario changes. */
  refresh(): void {
    if (!this.modeSelect) return;
    this.populateSelectors(this.getContext());
    this.horizonInput.value = String(Math.min(1800, this.getContext().horizon));
  }

  private buildCases(ctx: ExperimentContext): BatchCase[] {
    const seeds = Math.max(1, Math.min(12, Math.round(Number(this.seedsInput.value))));
    const cases: BatchCase[] = [];
    const mode = this.modeSelect.value as Mode;
    const addCase = (id: string, label: string, values: ParamValues): void => {
      for (let s = 0; s < seeds; s++) {
        cases.push({ id, label, values, seed: ctx.seed + s * 7919 });
      }
    };

    if (mode === 'sweep') {
      const key = this.paramSelect.value;
      const def = ctx.params.find((p) => p.key === key);
      const lo = Number(this.minInput.value);
      const hi = Number(this.maxInput.value);
      const steps = Math.max(2, Math.min(12, Math.round(Number(this.stepsInput.value))));
      for (let i = 0; i < steps; i++) {
        const raw = lo + ((hi - lo) * i) / (steps - 1);
        const step = def?.step ?? 1;
        const value = Math.round(raw / step) * step;
        addCase(`${key}=${value}`, `${def?.label ?? key} = ${fmt(value, step < 1 ? 2 : 0)}`, {
          ...ctx.values,
          [key]: value,
        });
      }
    } else if (mode === 'presets' || mode === 'cases') {
      // Synthetic what-ifs and measured cases answer different questions and
      // are never ranked against each other.
      for (const preset of ctx.presets) {
        if ((preset.kind === 'data') !== (mode === 'cases')) continue;
        addCase(preset.id, preset.label, { ...preset.values });
      }
    } else {
      addCase('current', '当前参数', { ...ctx.values });
    }
    return cases;
  }

  private async run(): Promise<void> {
    const ctx = this.getContext();
    const cases = this.buildCases(ctx);
    if (cases.length === 0) return;
    this.rememberCases(cases);
    const horizon = Math.max(60, Number(this.horizonInput.value));
    this.rows = [];
    this.running = true;
    this.runButton.textContent = '停止';
    this.progressBar.style.width = '0%';
    const started = performance.now();

    // One worker per core, minus one for the UI; each gets a contiguous shard.
    const cores = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
    const shards: BatchCase[][] = Array.from({ length: Math.min(cores, cases.length) }, () => []);
    cases.forEach((c, i) => shards[i % shards.length].push(c));

    let done = 0;
    const total = cases.length;
    this.statusLine.textContent = `正在并行运行 ${total} 次仿真（${shards.length} 个 worker）…`;

    await Promise.all(
      shards.map(
        (shard) =>
          new Promise<void>((resolve) => {
            const worker = new Worker(new URL('../worker/sim.worker.ts', import.meta.url), { type: 'module' });
            this.workers.push(worker);
            worker.onmessage = (event: MessageEvent<FromWorker>): void => {
              const msg = event.data;
              if (msg.type === 'batch-result') {
                this.rows.push({
                  caseId: msg.caseId,
                  label: msg.label,
                  seed: msg.seed,
                  summary: msg.summary,
                  wallMs: msg.wallMs,
                });
                done++;
                this.progressBar.style.width = `${((done / total) * 100).toFixed(1)}%`;
                this.statusLine.textContent = `已完成 ${done}/${total} 次（${((performance.now() - started) / 1000).toFixed(1)}s）`;
                this.render();
              } else if (msg.type === 'batch-done') {
                worker.terminate();
                resolve();
              } else if (msg.type === 'error') {
                this.statusLine.textContent = `运行出错：${msg.message}`;
              }
            };
            worker.onerror = () => {
              worker.terminate();
              resolve();
            };
            worker.postMessage({
              type: 'batch',
              scenario: ctx.scenarioId,
              horizon,
              cases: shard,
            });
          }),
      ),
    );

    this.workers = [];
    this.running = false;
    this.runButton.textContent = '运行推演';
    const elapsed = (performance.now() - started) / 1000;
    this.statusLine.textContent = `完成 ${this.rows.length}/${total} 次仿真，用时 ${elapsed.toFixed(1)}s（模拟 ${((horizon * this.rows.length) / 3600).toFixed(1)} 小时）`;
    this.render();
  }

  private cancel(): void {
    for (const worker of this.workers) worker.terminate();
    this.workers = [];
    this.running = false;
    this.runButton.textContent = '运行推演';
    this.statusLine.textContent = '已停止。';
  }

  /** Group rows by case and summarise the selected KPI across seeds. */
  private render(): void {
    const ctx = this.getContext();
    const kpiKey = this.kpiSelect.value;
    const kpi = ctx.kpis.find((k) => k.key === kpiKey);
    const groups = new Map<
      string,
      {
        label: string;
        values: ParamValues | null;
        stats: Welford;
        runs: RunRow[];
      }
    >();
    for (const row of this.rows) {
      const g = groups.get(row.caseId) ?? {
        label: row.label,
        values: null,
        stats: new Welford(),
        runs: [],
      };
      g.stats.push(row.summary[kpiKey]);
      g.runs.push(row);
      groups.set(row.caseId, g);
    }
    const entries = [...groups.entries()];
    if (kpi && kpi.better !== 'none') {
      entries.sort((a, b) =>
        kpi.better === 'lower' ? a[1].stats.mean - b[1].stats.mean : b[1].stats.mean - a[1].stats.mean,
      );
    }

    clear(this.resultsBox);
    if (entries.length === 0) return;
    const secondary = ctx.kpis.filter((k) => k.headline && k.key !== kpiKey).slice(0, 2);
    const head = el('tr', {}, [
      el('th', { text: '方案' }),
      el('th', { text: `${kpi?.label ?? kpiKey}` }),
      el('th', { text: '±95%CI' }),
      ...secondary.map((k) => el('th', { text: k.label })),
      el('th', { text: 'n' }),
    ]);
    const body = el('tbody');
    entries.forEach(([, g], index) => {
      // Choosing a row loads that configuration back into the live model —
      // the step from "the table says B is better" to "show me B running".
      // It is a real button, so it works from the keyboard too.
      const stored = this.lastCaseValues.get(g.label);
      const name = el('td');
      if (stored) {
        const apply = el('button', {
          type: 'button',
          class: 'link',
          text: g.label,
          title: '把该方案参数载入实时视图',
        });
        apply.addEventListener('click', () => this.onApply(stored));
        name.append(apply);
      } else {
        name.textContent = g.label;
      }
      const cells = [
        name,
        el('td', { text: fmt(g.stats.mean, kpi?.decimals ?? 1) }),
        el('td', { text: fmt(g.stats.ci95, 2) }),
        ...secondary.map((k) => {
          const stats = new Welford();
          for (const run of g.runs) stats.push(run.summary[k.key]);
          return el('td', { text: fmt(stats.mean, k.decimals ?? 1) });
        }),
        el('td', { text: String(g.stats.n) }),
      ];
      const tr = el('tr', {}, cells);
      if (kpi && kpi.better !== 'none' && entries.length > 1) {
        if (index === 0) tr.classList.add('best');
        if (index === entries.length - 1) tr.classList.add('worst');
      }
      body.append(tr);
    });
    this.resultsBox.append(el('table', { class: 'exp-table' }, [el('thead', {}, [head]), body]));
  }

  /** Case label -> parameter set, so a result row can be loaded back. */
  private lastCaseValues = new Map<string, ParamValues>();

  private exportCsv(): void {
    if (this.rows.length === 0) return;
    const keys = [...new Set(this.rows.flatMap((r) => Object.keys(r.summary)))].sort();
    const header = ['case', 'seed', 'wallMs', ...keys];
    const rows: (string | number)[][] = [header];
    for (const row of this.rows) {
      rows.push([row.label, row.seed, row.wallMs, ...keys.map((k) => row.summary[k] ?? '')]);
    }
    const ctx = this.getContext();
    downloadText(`trafficsim-${ctx.scenarioId}-${Date.now()}.csv`, toCsv(rows));
  }

  /** Called by the app when cases are built, so rows can be re-applied. */
  rememberCases(cases: BatchCase[]): void {
    this.lastCaseValues.clear();
    for (const c of cases) this.lastCaseValues.set(c.label, c.values);
  }
}

function labelled(text: string, control: HTMLElement): HTMLElement {
  control.id ||= uid('exp');
  return el('div', { class: 'field' }, [
    el('div', { class: 'field-head' }, [el('label', { for: control.id, text })]),
    control,
  ]);
}
