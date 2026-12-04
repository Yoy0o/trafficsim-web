import { DATA_KEY, dataOf, type KpiDef, type ParamValues, type ScenarioPreset } from '../core/types';
import type { ParsedCase } from '../core/casefile';
import { SCENARIOS, catalog, getScenario } from '../scenarios';
import { SceneRenderer } from '../viz/renderer';
import type { FromWorker, ToWorker } from '../worker/protocol';
import { ChartDeck } from './charts';
import { DatasetPanel } from './dataset';
import { ExperimentPanel } from './experiments';
import { HeadlineStrip, KpiPanel } from './kpis';
import { OverlayControls } from './overlays';
import { ParamPanel } from './params';
import { Tabs } from './tabs';
import { initTheme, setThemeChoice, systemScheme, themeChoice, type ThemeChoice } from './theme';
import { Timeline } from './timeline';
import { clear, debounce, el, fmt, icon, qs } from './dom';

/**
 * What is being simulated. Everything on screen is derived from these four
 * fields; every way of changing the model (a slider, a preset, an imported
 * file, a result row, a new seed) goes through `App.setRun`.
 */
interface RunState {
  scenarioId: string;
  values: ParamValues;
  seed: number;
  /** The data-driven case the values came from; null for a purely parametric run. */
  activeCase: ScenarioPreset | null;
}

/**
 * Application shell.
 *
 * Owns three things and nothing else: the worker that runs the simulation, the
 * renderer that draws its snapshots, and the panels that read and write the
 * run state. All simulation state lives in the worker; the shell keeps only
 * what the UI needs to redraw itself, which is why switching scenarios is just
 * "build a new world, rebuild the panels".
 */
export class App {
  private run: RunState = {
    scenarioId: SCENARIOS[0].id,
    values: { ...SCENARIOS[0].defaults },
    seed: 20261125,
    activeCase: null,
  };
  private kpis: readonly KpiDef[] = SCENARIOS[0].kpis;

  private worker: Worker | null = null;
  private renderer!: SceneRenderer;
  private leftTabs!: Tabs;
  private readonly paramPanel: ParamPanel;
  private readonly headline: HeadlineStrip;
  private readonly kpiPanel: KpiPanel;
  private readonly charts: ChartDeck;
  private readonly timeline: Timeline;
  private readonly overlays: OverlayControls;
  private readonly experiments: ExperimentPanel;
  private readonly dataset: DatasetPanel;

  private readonly statusEls: Record<string, HTMLElement> = {};
  private frameCount = 0;
  private lastFpsAt = performance.now();
  private activeField = '';

  constructor() {
    this.paramPanel = new ParamPanel(
      qs('#params'),
      debounce((key, value) => {
        this.setRun({ values: { ...this.run.values, [key]: value } }, { syncParams: false });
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
        scenarioId: this.run.scenarioId,
        values: this.run.values,
        params: this.mod.params,
        kpis: this.kpis,
        presets: catalog.presets(this.run.scenarioId),
        horizon: this.horizon,
        seed: this.run.seed,
      }),
      (values) => {
        // A result row may belong to a different case than the one on screen;
        // recover it from the data payload it carries.
        const data = values[DATA_KEY];
        const activeCase =
          Object.keys(dataOf(values)).length > 0
            ? (catalog.presets(this.run.scenarioId).find((p) => p.kind === 'data' && p.values[DATA_KEY] === data) ??
              this.run.activeCase)
            : null;
        this.setRun({ values: { ...values }, activeCase });
      },
    );
    this.dataset = new DatasetPanel(
      qs('#dataset'),
      () => ({
        mod: this.mod,
        values: this.run.values,
        active: this.run.activeCase,
        seed: this.run.seed,
      }),
      {
        modules: SCENARIOS,
        onImport: (parsed) => this.applyImportedCase(parsed),
        onClear: () => {
          this.dataset.clearIssues();
          this.setRun({
            values: { ...this.run.values, [DATA_KEY]: {} },
            activeCase: null,
          });
        },
      },
    );
  }

  private get mod() {
    return getScenario(this.run.scenarioId);
  }

  private get horizon(): number {
    return Number(this.run.values.horizon ?? this.mod.horizon);
  }

  // --------------------------------------------------------------- run state
  /**
   * The one place the run changes. A different scenario rebuilds the panels
   * from its schema; anything else refreshes them in place. Either way a
   * fresh worker is started on the new state.
   */
  private setRun(patch: Partial<RunState>, opts: { syncParams?: boolean } = {}): void {
    const scenarioChanged = patch.scenarioId !== undefined && patch.scenarioId !== this.run.scenarioId;
    this.run = { ...this.run, ...patch };
    if (scenarioChanged) this.buildScenarioPanels();
    else if (opts.syncParams !== false) this.paramPanel.sync(this.run.values);
    this.refreshCasePanels();
    this.rebuild();
  }

  /** Load a validated case file: add it to the catalog and switch to it. */
  private applyImportedCase(parsed: ParsedCase): void {
    if (!parsed.preset || !parsed.scenario) return;
    catalog.add(parsed.scenario, parsed.preset);
    // Same scenario: the list gained (or replaced) an entry and nothing else
    // will rebuild it. A different one rebuilds every panel anyway.
    if (parsed.scenario === this.run.scenarioId) this.fillPresetPicker();
    this.setRun({
      scenarioId: parsed.scenario,
      values: { ...parsed.preset.values },
      seed: parsed.seed ?? this.run.seed,
      activeCase: parsed.preset,
    });
    this.leftTabs.select('tab-data'); // show where the numbers come from
  }

  /** Everything that depends on which case (if any) is loaded. */
  private refreshCasePanels(): void {
    this.dataset.render();
    this.kpiPanel.setObserved(this.kpis, this.run.activeCase?.observed);
    const picker = qs<HTMLSelectElement>('#preset');
    const id = this.run.activeCase?.id ?? '';
    if (id || picker.value === '' || catalog.find(this.run.scenarioId, picker.value)?.kind === 'data') {
      picker.value = id;
    }
    for (const button of qs('#scenario-switch').children) {
      button.setAttribute('aria-pressed', String((button as HTMLElement).dataset.scenario === this.run.scenarioId));
    }
  }

  start(): void {
    this.buildChrome();
    this.renderer = new SceneRenderer(qs<HTMLCanvasElement>('#view'));
    qs('#dock').prepend(this.timeline.root);
    this.buildScenarioPanels();
    this.refreshCasePanels();
    this.spawnWorker();
    this.installResize();
    this.loop();
    qs('#boot').classList.add('hidden');
  }

  // ------------------------------------------------------------------ chrome
  private buildChrome(): void {
    this.leftTabs = new Tabs(qs('#left'));
    new Tabs(qs('#right'));

    const scenarios = qs('#scenario-switch');
    for (const mod of SCENARIOS) {
      const button = el('button', {
        type: 'button',
        text: mod.name,
        title: mod.blurb,
        'data-scenario': mod.id,
      });
      button.addEventListener('click', () => {
        if (mod.id === this.run.scenarioId) return;
        this.dataset.clearIssues();
        this.setRun({
          scenarioId: mod.id,
          values: { ...mod.defaults },
          activeCase: null,
        });
      });
      scenarios.append(button);
    }

    for (const key of ['clock', 'agents', 'rtf', 'fps', 'seed', 'note']) {
      const node = el('span', { id: `status-${key}` });
      this.statusEls[key] = node;
      qs('#statusbar').append(node, el('span', { class: 'sep', text: '·' }));
    }

    const picker = qs<HTMLSelectElement>('#preset');
    picker.addEventListener('change', () => {
      const preset = catalog.find(this.run.scenarioId, picker.value);
      if (!preset) return;
      this.dataset.clearIssues();
      this.setRun({
        values: catalog.values(this.run.scenarioId, preset.id),
        activeCase: preset.kind === 'data' ? preset : null,
      });
    });

    qs('#seed-new').addEventListener('click', () => this.setRun({ seed: Math.floor(Math.random() * 1e9) }));
    qs('#reset-defaults').addEventListener('click', () => {
      this.dataset.clearIssues();
      picker.value = '';
      this.setRun({ values: { ...this.mod.defaults }, activeCase: null });
    });

    this.buildSettings();
  }

  /** Settings panel: the colour scheme, as three explicit choices. */
  private buildSettings(): void {
    qs('#settings-open').append(icon('settings'));
    qs('#settings-close').append(icon('close'));
    const radios = [...document.querySelectorAll<HTMLInputElement>('#settings input[name="theme"]')];
    const paint = (): void => {
      for (const radio of radios) radio.checked = radio.value === themeChoice();
      // Say what "system" currently resolves to, so the choice is not a guess.
      qs('#theme-system-label').textContent = `跟随系统（当前${systemScheme() === 'dark' ? '深色' : '浅色'}）`;
      this.charts.restyle();
    };
    for (const radio of radios) {
      radio.addEventListener('change', () => setThemeChoice(radio.value as ThemeChoice));
    }
    initTheme(paint);
    paint();
  }

  private fillPresetPicker(): void {
    const picker = qs<HTMLSelectElement>('#preset');
    clear(picker);
    picker.append(el('option', { value: '', text: '自定义参数' }));
    const groups: [string, boolean][] = [
      ['参数化预设', false],
      ['真实数据案例', true],
    ];
    for (const [label, isData] of groups) {
      const presets = catalog.presets(this.run.scenarioId).filter((p) => (p.kind === 'data') === isData);
      if (presets.length === 0) continue;
      const group = el('optgroup', { label });
      for (const preset of presets) {
        group.append(
          el('option', {
            value: preset.id,
            text: preset.label,
            title: preset.note ?? '',
          }),
        );
      }
      picker.append(group);
    }
  }

  /** Rebuild every schema-driven panel for the current scenario. */
  private buildScenarioPanels(): void {
    const mod = this.mod;
    this.kpis = mod.kpis;
    this.fillPresetPicker();
    this.paramPanel.build(mod.params, this.run.values, mod.defaults);
    this.headline.build(mod.kpis);
    this.kpiPanel.build(mod.kpis);
    this.charts.build(mod.kpis);
    this.experiments.build();
    qs('#blurb').textContent = mod.blurb;
  }

  // ------------------------------------------------------------------ worker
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
      scenario: this.run.scenarioId,
      values: this.run.values,
      seed: this.run.seed,
      horizon: this.horizon,
      frameIntervalMs: 33,
    });
    // A rebuilt model starts paused at 1x in its new worker; carry the
    // transport state over so the controls never claim what is not happening.
    this.send({ type: 'control', speed: this.timeline.speed });
    if (this.timeline.isPlaying) this.send({ type: 'control', playing: true });
  }

  private rebuild(): void {
    this.timeline.setHorizon(this.horizon);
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
      // A rebuilt model keeps the overlay the user was looking at, if it still has it.
      if (!msg.world.fields.some((f) => f.id === this.activeField)) this.activeField = '';
      this.overlays.build(
        msg.world,
        this.activeField,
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
      const list = msg.world.notes ?? [];
      for (const note of list) notes.append(el('div', { class: 'note', text: note }));
      if (list.length === 0) notes.append(el('div', { class: 'empty-note', text: '该场景没有附加说明。' }));
      this.statusEls.seed.textContent = `seed ${this.run.seed}  dt ${msg.dt}s`;
      this.statusEls.note.textContent = '';
      this.hideError();
    } else if (msg.type === 'frame') {
      this.renderer.update(msg.snapshot);
      this.headline.update(this.kpis, msg.snapshot.kpis);
      this.kpiPanel.update(this.kpis, msg.snapshot.kpis);
      this.charts.push(msg.snapshot.t, msg.snapshot.kpis);
      this.timeline.update(msg.snapshot.t, msg.finished);
      this.statusEls.clock.textContent = `t ${fmt(msg.snapshot.t, 1)}s`;
      this.statusEls.agents.textContent = `实体 ${msg.snapshot.count}`;
      this.statusEls.rtf.textContent = `${msg.throttled ? '算力受限 ' : ''}${fmt(msg.rtf, 1)}× 实时`;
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
    box.hidden = false;
  }

  private hideError(): void {
    qs('#error').hidden = true;
  }

  // ------------------------------------------------------------------ render
  /** Follow the view's own box, not the window: the layout reflows without a window resize too. */
  private installResize(): void {
    const viewport = qs('#viewport');
    const resize = (): void => {
      this.renderer.resize(viewport.clientWidth, viewport.clientHeight);
      this.charts.resize();
    };
    new ResizeObserver(resize).observe(viewport);
    resize();
    this.pauseWhenNotRendered(viewport);
  }

  /**
   * Stop drawing while the view cannot be seen (the narrow layouts scroll it
   * off screen). The simulation keeps running and its frames keep arriving;
   * only the WebGL work is skipped.
   *
   * Two signals, either of which pauses: the browser reporting that it has
   * stopped rendering the element altogether (`content-visibility: auto`),
   * and the element leaving the viewport by more than a small margin. The
   * first only fires when the view is far away — on a page this short it
   * rarely does — so the second does most of the work.
   */
  private pauseWhenNotRendered(viewport: HTMLElement): void {
    let skipped = false;
    let near = true;
    const apply = (): void => this.renderer.setActive(!skipped && near);
    // Fired on the element itself; it does not bubble everywhere.
    viewport.addEventListener('contentvisibilityautostatechange', (event) => {
      skipped = (event as ContentVisibilityAutoStateChangeEvent).skipped;
      apply();
    });
    new IntersectionObserver(
      (entries) => {
        near = entries.some((entry) => entry.isIntersecting);
        apply();
      },
      { rootMargin: '200px' },
    ).observe(viewport);
  }

  /** Display loop: strictly decoupled from the simulation clock. */
  private loop = (): void => {
    this.renderer.render();
    this.frameCount++;
    const now = performance.now();
    if (now - this.lastFpsAt > 500) {
      const fps = (this.frameCount * 1000) / (now - this.lastFpsAt);
      this.frameCount = 0;
      this.lastFpsAt = now;
      this.statusEls.fps.textContent = `${fps.toFixed(0)} fps`;
    }
    requestAnimationFrame(this.loop);
  };
}
