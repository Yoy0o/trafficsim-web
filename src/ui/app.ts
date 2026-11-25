import { DATA_KEY, dataOf, type KpiDef, type ParamValues, type ScenarioPreset } from '../core/types';
import type { ParsedCase } from '../core/casefile';
import { SCENARIOS, findPreset, getScenario, presetValues } from '../scenarios';
import { DatasetPanel } from './dataset';
import { SceneRenderer } from '../viz/renderer';
import type { FromWorker, ToWorker } from '../worker/protocol';
import { ChartDeck, HeadlineStrip, KpiPanel, OverlayControls, ParamPanel, Timeline } from './panels';
import { ExperimentPanel } from './experiments';
import { clear, debounce, el, fmt, qs } from './dom';

/**
 * Application shell.
 *
 * Owns three things and nothing else: the worker that runs the simulation, the
 * renderer that draws its snapshots, and the panels that read and write
 * parameters. All simulation state lives in the worker; the shell keeps only
 * what the UI needs to redraw itself, which is why switching scenarios is just
 * "build a new world, rebuild the panels".
 */
export class App {
  private scenarioId = SCENARIOS[0].id;
  private values: ParamValues = { ...SCENARIOS[0].defaults };
  private seed = 20261125;
  private kpis: KpiDef[] = SCENARIOS[0].kpis;

  private worker: Worker | null = null;
  private renderer!: SceneRenderer;
  private readonly paramPanel: ParamPanel;
  private readonly headline: HeadlineStrip;
  private readonly kpiPanel: KpiPanel;
  private readonly charts: ChartDeck;
  private readonly timeline: Timeline;
  private readonly overlays: OverlayControls;
  private readonly experiments: ExperimentPanel;
  private readonly dataset: DatasetPanel;
  /** The data-driven case the current values came from; null when synthetic. */
  private activeCase: ScenarioPreset | null = null;

  private readonly statusEls: Record<string, HTMLElement> = {};
  private frameCount = 0;
  private lastFpsAt = performance.now();
  private fps = 0;
  private rtf = 0;
  private activeField = '';

  constructor() {
    this.paramPanel = new ParamPanel(
      qs('#params'),
      debounce((key, value) => {
        this.values = { ...this.values, [key]: value };
        this.rebuild();
      }, 180) as (key: string, value: number | boolean | string) => void,
    );
    this.headline = new HeadlineStrip(qs('#headline'));
    this.kpiPanel = new KpiPanel(qs('#kpis'));
    this.charts = new ChartDeck(qs('#charts'));
    this.timeline = new Timeline(
      (playing) => this.send({ type: 'control', playing }),
      (speed) => this.send({ type: 'control', speed }),
      () => this.send({ type: 'control', stepOnce: true }),
      () => this.rebuild(),
    );
    this.overlays = new OverlayControls(qs('#overlay-controls'), qs('#legend'), qs('#agent-legend'));
    this.experiments = new ExperimentPanel(
      qs('#experiments'),
      () => ({
        scenarioId: this.scenarioId,
        values: this.values,
        params: getScenario(this.scenarioId).params,
        kpis: this.kpis,
        presets: getScenario(this.scenarioId).presets,
        horizon: Number(this.values.horizon ?? getScenario(this.scenarioId).horizon),
        seed: this.seed,
      }),
      (values) => {
        this.values = { ...values };
        // A result row may belong to a different case than the one on screen;
        // recover it from the data payload it carries.
        const data = values[DATA_KEY];
        this.activeCase =
          Object.keys(dataOf(values)).length > 0
            ? (getScenario(this.scenarioId).presets.find((p) => p.kind === 'data' && p.values[DATA_KEY] === data) ??
              this.activeCase)
            : null;
        this.paramPanel.sync(this.values);
        this.afterCaseChange();
        this.rebuild();
      },
    );
    this.dataset = new DatasetPanel(
      qs('#dataset'),
      () => ({
        mod: getScenario(this.scenarioId),
        values: this.values,
        active: this.activeCase,
        seed: this.seed,
      }),
      {
        modules: SCENARIOS,
        onImport: (parsed) => this.applyImportedCase(parsed),
        onClear: () => {
          this.values = { ...this.values, [DATA_KEY]: {} };
          this.activeCase = null;
          this.dataset.clearIssues();
          this.paramPanel.sync(this.values);
          this.afterCaseChange();
          this.rebuild();
        },
      },
    );
  }

  /** Load a validated case file: register it as a preset and switch to it. */
  private applyImportedCase(parsed: ParsedCase): void {
    if (!parsed.preset || !parsed.scenario) return;
    const mod = getScenario(parsed.scenario);
    const preset = parsed.preset;
    // Re-importing an edited file replaces the earlier copy instead of piling up.
    const existing = mod.presets.findIndex((p) => p.id === preset.id);
    if (existing >= 0) mod.presets[existing] = preset;
    else mod.presets.push(preset);
    if (parsed.seed !== undefined) this.seed = parsed.seed;
    this.values = { ...preset.values };
    this.activeCase = preset;
    for (const tab of qs('#scenario-tabs').children) {
      tab.classList.toggle('active', (tab as HTMLElement).dataset.scenario === mod.id);
    }
    this.loadScenario(mod.id, false);
    qs<HTMLSelectElement>('#preset').value = preset.id;
  }

  /** Refresh everything that depends on which case (if any) is loaded. */
  private afterCaseChange(): void {
    this.dataset.render();
    this.kpiPanel.setObserved(this.kpis, this.activeCase?.observed);
  }

  start(): void {
    this.buildChrome();
    this.renderer = new SceneRenderer(qs<HTMLCanvasElement>('#view'));
    qs('#dock').prepend(this.timeline.root);
    this.loadScenario(this.scenarioId, true);
    this.installResize();
    this.loop();
    qs('#boot').classList.add('hidden');
  }

  // ------------------------------------------------------------------ chrome
  private buildChrome(): void {
    // Static sections in the markup get the same collapse behaviour as the
    // generated ones.
    for (const heading of document.querySelectorAll('.section > h3')) {
      heading.addEventListener('click', () => heading.parentElement?.classList.toggle('collapsed'));
    }

    const tabs = qs('#scenario-tabs');
    clear(tabs);
    for (const mod of SCENARIOS) {
      const tab = el('button', { class: 'tab', text: mod.name, title: mod.blurb, 'data-scenario': mod.id });
      if (mod.id === this.scenarioId) tab.classList.add('active');
      tab.addEventListener('click', () => {
        for (const other of tabs.children) other.classList.remove('active');
        tab.classList.add('active');
        this.loadScenario(mod.id, true);
      });
      tabs.append(tab);
    }

    for (const key of ['clock', 'agents', 'rtf', 'fps', 'seed', 'note']) {
      const node = el('span', { id: `status-${key}` });
      this.statusEls[key] = node;
      qs('#statusbar').append(node, el('span', { class: 'sep', text: '·' }));
    }

    const presetSelect = qs<HTMLSelectElement>('#preset');
    presetSelect.addEventListener('change', () => {
      if (!presetSelect.value) return;
      this.values = presetValues(this.scenarioId, presetSelect.value);
      const preset = findPreset(this.scenarioId, presetSelect.value);
      this.activeCase = preset?.kind === 'data' ? preset : null;
      this.dataset.clearIssues();
      this.paramPanel.sync(this.values);
      this.afterCaseChange();
      this.rebuild();
    });

    qs('#seed-new').addEventListener('click', () => {
      this.seed = Math.floor(Math.random() * 1e9);
      this.rebuild();
    });
    qs('#reset-defaults').addEventListener('click', () => {
      this.values = { ...getScenario(this.scenarioId).defaults };
      this.activeCase = null;
      this.dataset.clearIssues();
      qs<HTMLSelectElement>('#preset').value = '';
      this.paramPanel.sync(this.values);
      this.afterCaseChange();
      this.rebuild();
    });
    qs('#reset-view').addEventListener('click', () => this.renderer.resetView());
  }

  private loadScenario(id: string, resetValues: boolean): void {
    const mod = getScenario(id);
    this.scenarioId = id;
    if (resetValues) {
      this.values = { ...mod.defaults };
      this.activeCase = null;
      this.dataset.clearIssues();
    }
    this.kpis = mod.kpis;

    const presetSelect = qs<HTMLSelectElement>('#preset');
    clear(presetSelect);
    presetSelect.append(el('option', { value: '', text: '— 预设场景 —' }));
    const groups: [string, boolean][] = [
      ['参数化预设', false],
      ['真实数据案例', true],
    ];
    for (const [label, isData] of groups) {
      const presets = mod.presets.filter((p) => (p.kind === 'data') === isData);
      if (presets.length === 0) continue;
      const group = el('optgroup', { label });
      for (const preset of presets) {
        group.append(el('option', { value: preset.id, text: preset.label, title: preset.note ?? '' }));
      }
      presetSelect.append(group);
    }

    this.paramPanel.build(mod.params, this.values, mod.defaults);
    this.headline.build(mod.kpis);
    this.kpiPanel.build(mod.kpis);
    this.charts.build(mod.kpis);
    this.experiments.build();
    this.afterCaseChange();
    qs('#blurb').textContent = mod.blurb;
    this.timeline.setHorizon(Number(this.values.horizon ?? mod.horizon));
    this.spawnWorker();
  }

  /** A fresh worker per model build: no stale state, no reset protocol. */
  private spawnWorker(): void {
    this.worker?.terminate();
    const worker = new Worker(new URL('../worker/sim.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<FromWorker>) => this.onMessage(event.data);
    worker.onerror = (event) => this.showError(event.message || 'worker failed');
    this.worker = worker;
    this.charts.reset();
    this.send({
      type: 'init',
      scenario: this.scenarioId,
      values: this.values,
      seed: this.seed,
      horizon: Number(this.values.horizon ?? getScenario(this.scenarioId).horizon),
      frameIntervalMs: 33,
    });
    // A rebuilt model starts paused in its new worker; carry the transport
    // state over so the play button never claims a run that is not happening.
    if (this.timeline.isPlaying) this.send({ type: 'control', playing: true });
  }

  private rebuild(): void {
    this.timeline.setHorizon(Number(this.values.horizon ?? getScenario(this.scenarioId).horizon));
    this.experiments.refresh();
    this.spawnWorker();
  }

  /** Test hook: import case-file text exactly as the file picker would. */
  importCaseText(text: string): void {
    this.dataset.importText(text);
  }

  private send(msg: ToWorker): void {
    this.worker?.postMessage(msg);
  }

  // ---------------------------------------------------------------- messages
  private onMessage(msg: FromWorker): void {
    if (msg.type === 'ready') {
      this.renderer.setWorld(msg.world);
      this.overlays.build(
        msg.world,
        (id) => {
          this.activeField = id;
          this.renderer.showOnlyField(id);
        },
        (index, visible) => this.renderer.setLevelVisible(index, visible),
        (view) => (view === 'top' ? this.renderer.topView() : this.renderer.resetView()),
      );
      if (this.activeField) this.renderer.showOnlyField(this.activeField);
      const notes = qs('#notes');
      clear(notes);
      for (const note of msg.world.notes ?? []) notes.append(el('div', { class: 'note', text: note }));
      this.statusEls.seed.textContent = `seed ${this.seed}  dt ${msg.dt}s`;
      this.hideError();
    } else if (msg.type === 'frame') {
      this.rtf = msg.rtf;
      this.renderer.update(msg.snapshot);
      this.headline.update(this.kpis, msg.snapshot.kpis);
      this.kpiPanel.update(this.kpis, msg.snapshot.kpis);
      this.charts.push(msg.snapshot.t, msg.snapshot.kpis, (key) => {
        const kpi = this.kpis.find((k) => k.key === key);
        return kpi?.decimals ?? 1;
      });
      this.timeline.update(msg.snapshot.t, msg.finished);
      this.statusEls.clock.textContent = `t ${fmt(msg.snapshot.t, 1)}s`;
      this.statusEls.agents.textContent = `实体 ${msg.snapshot.count}`;
      this.statusEls.rtf.textContent = `${msg.throttled ? '算力受限 ' : ''}${fmt(this.rtf, 1)}× 实时`;
      if (msg.snapshot.events.length > 0) {
        this.statusEls.note.textContent = msg.snapshot.events[msg.snapshot.events.length - 1].text;
      }
    } else if (msg.type === 'error') {
      this.showError(`${msg.message}\n${msg.stack ?? ''}`);
    }
  }

  private showError(text: string): void {
    const box = qs('#error');
    box.textContent = text;
    box.style.display = '';
  }

  private hideError(): void {
    qs('#error').style.display = 'none';
  }

  // ------------------------------------------------------------------ render
  private installResize(): void {
    const resize = (): void => {
      const viewport = qs('#viewport');
      this.renderer.resize(viewport.clientWidth, viewport.clientHeight);
      this.charts.resize();
    };
    window.addEventListener('resize', resize);
    setTimeout(resize, 0);
    resize();
  }

  /** Display loop: strictly decoupled from the simulation clock. */
  private loop = (): void => {
    this.renderer.render();
    this.frameCount++;
    const now = performance.now();
    if (now - this.lastFpsAt > 500) {
      this.fps = (this.frameCount * 1000) / (now - this.lastFpsAt);
      this.frameCount = 0;
      this.lastFpsAt = now;
      this.statusEls.fps.textContent = `${this.fps.toFixed(0)} fps`;
    }
    requestAnimationFrame(this.loop);
  };
}
