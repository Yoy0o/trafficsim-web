import uPlot from 'uplot';
import type { KpiDef, ParamDef, ParamValues, WorldDescriptor } from '../core/types';
import { bandOf } from '../core/metrics';
import { isSuperseded } from '../core/casefile';
import { clear, el, fmt, fmtClock } from './dom';
import { hexCss, rampCss } from '../viz/palette';

/**
 * Parameter panel, generated from the pack's `ParamDef[]`.
 *
 * Generating the controls (rather than hand-writing a form per scenario) is
 * what keeps a new scenario pack cheap: declare the schema and the UI, the
 * sweep runner and the CSV export all follow. Edits are reported immediately;
 * the caller debounces the model rebuild.
 */
export class ParamPanel {
  private readonly root: HTMLElement;
  private readonly onChange: (key: string, value: number | boolean | string) => void;
  private readonly fields = new Map<
    string,
    {
      update: (v: number | boolean | string) => void;
      mark: (dirty: boolean) => void;
      wrap: HTMLElement;
      control: HTMLInputElement | HTMLSelectElement;
      def: ParamDef;
    }
  >();
  private defaults: ParamValues = {};

  constructor(root: HTMLElement, onChange: (key: string, value: number | boolean | string) => void) {
    this.root = root;
    this.onChange = onChange;
  }

  build(params: ParamDef[], values: ParamValues, defaults: ParamValues): void {
    clear(this.root);
    this.fields.clear();
    this.defaults = defaults;
    const groups = new Map<string, ParamDef[]>();
    for (const p of params) {
      if (p.type === 'data') continue; // the payload slot has its own panel
      const list = groups.get(p.group) ?? [];
      list.push(p);
      groups.set(p.group, list);
    }
    let first = true;
    for (const [group, defs] of groups) {
      const body = el('div', { class: 'body' });
      const section = el('div', { class: first ? 'section' : 'section collapsed' }, [
        el('h3', { text: group }),
        body,
      ]);
      first = false;
      section.querySelector('h3')?.addEventListener('click', () => section.classList.toggle('collapsed'));
      for (const def of defs) body.append(this.buildField(def, values));
      this.root.append(section);
    }
    this.markSuperseded(values);
  }

  /**
   * Grey out controls whose job has been taken over by case data, so nobody
   * drags a left-turn share that a turning table is overriding.
   */
  private markSuperseded(values: ParamValues): void {
    for (const field of this.fields.values()) {
      const off = isSuperseded(field.def.supersededBy, values);
      field.wrap.classList.toggle('superseded', off);
      field.control.disabled = off;
      field.wrap.title = off ? '已由案例数据给定；清除案例数据后可手动调节' : '';
    }
  }

  private buildField(def: ParamDef, values: ParamValues): HTMLElement {
    const current = values[def.key];
    if (def.type === 'bool') {
      const input = el('input', { type: 'checkbox' }) as HTMLInputElement;
      input.checked = Boolean(current);
      const wrap = el('div', { class: 'field bool' }, [
        el('label', {}, [el('span', { text: def.label }), input]),
      ]);
      if (def.help) wrap.append(el('div', { class: 'help', text: def.help }));
      input.addEventListener('change', () => this.emit(def, input.checked, wrap));
      this.fields.set(def.key, {
        update: (v) => {
          input.checked = Boolean(v);
        },
        mark: (dirty) => wrap.classList.toggle('dirty', dirty),
        wrap,
        control: input,
        def,
      });
      return wrap;
    }

    if (def.type === 'enum') {
      const select = el('select') as HTMLSelectElement;
      for (const opt of def.options ?? []) {
        select.append(el('option', { value: opt.value, text: opt.label }));
      }
      select.value = String(current ?? '');
      const wrap = el('div', { class: 'field' }, [
        el('label', {}, [el('span', { text: def.label })]),
        select,
      ]);
      if (def.help) wrap.append(el('div', { class: 'help', text: def.help }));
      select.addEventListener('change', () => this.emit(def, select.value, wrap));
      this.fields.set(def.key, {
        update: (v) => {
          select.value = String(v);
        },
        mark: (dirty) => wrap.classList.toggle('dirty', dirty),
        wrap,
        control: select,
        def,
      });
      return wrap;
    }

    const step = def.step ?? 1;
    const decimals = step < 1 ? String(step).split('.')[1]?.length ?? 2 : 0;
    const valueSpan = el('span', { class: 'val', text: fmt(Number(current), decimals) });
    const unitSpan = el('span', { class: 'unit', text: def.unit ? ` ${def.unit}` : '' });
    const input = el('input', {
      type: 'range',
      min: def.min ?? 0,
      max: def.max ?? 100,
      step,
    }) as HTMLInputElement;
    input.value = String(Number(current));
    const wrap = el('div', { class: 'field' }, [
      el('label', {}, [el('span', { text: def.label }), el('span', {}, [valueSpan, unitSpan])]),
      input,
    ]);
    if (def.help) wrap.append(el('div', { class: 'help', text: def.help }));
    const push = (): void => {
      const v = Number(input.value);
      valueSpan.textContent = fmt(v, decimals);
      this.emit(def, v, wrap);
    };
    input.addEventListener('input', push);
    this.fields.set(def.key, {
      update: (v) => {
        input.value = String(Number(v));
        valueSpan.textContent = fmt(Number(v), decimals);
      },
      mark: (dirty) => wrap.classList.toggle('dirty', dirty),
      wrap,
      control: input,
      def,
    });
    return wrap;
  }

  private emit(def: ParamDef, value: number | boolean | string, wrap: HTMLElement): void {
    wrap.classList.toggle('dirty', value !== this.defaults[def.key]);
    this.onChange(def.key, value);
  }

  /** Push external values (preset applied, scenario reloaded) into the widgets. */
  sync(values: ParamValues): void {
    for (const [key, field] of this.fields) {
      const v = values[key];
      if (v === undefined || typeof v === 'object') continue;
      field.update(v);
      field.mark(v !== this.defaults[key]);
    }
    this.markSuperseded(values);
  }
}

/** Compact headline strip in the top bar. */
export class HeadlineStrip {
  private readonly root: HTMLElement;
  private cells = new Map<string, HTMLElement>();

  constructor(root: HTMLElement) {
    this.root = root;
  }

  build(kpis: KpiDef[]): void {
    clear(this.root);
    this.cells.clear();
    for (const kpi of kpis.filter((k) => k.headline)) {
      const value = el('div', { class: 'v', text: '—' });
      const cell = el('div', { class: 'cell' }, [
        el('div', { class: 'k', text: kpi.label }),
        el('div', {}, [value, el('span', { class: 'u', text: kpi.unit })]),
      ]);
      this.cells.set(kpi.key, value);
      this.root.append(cell);
    }
  }

  update(kpis: KpiDef[], values: Record<string, number>): void {
    for (const kpi of kpis) {
      const cell = this.cells.get(kpi.key);
      if (!cell) continue;
      const v = values[kpi.key];
      cell.textContent = v === undefined ? '—' : fmt(v, kpi.decimals ?? 1);
      if (kpi.bands && v !== undefined) {
        const band = bandOf(v, kpi.bands);
        cell.style.color = hexCss(band.color);
      }
    }
  }
}

/** Full KPI list with level-of-service badges. */
export class KpiPanel {
  private readonly root: HTMLElement;
  private rows = new Map<string, { value: HTMLElement; badge: HTMLElement; obs: HTMLElement }>();

  constructor(root: HTMLElement) {
    this.root = root;
  }

  build(kpis: KpiDef[]): void {
    clear(this.root);
    this.rows.clear();
    for (const kpi of kpis) {
      const value = el('span', { class: 'v', text: '—' });
      const badge = el('span', { class: 'badge' });
      badge.style.display = 'none';
      const obs = el('span', { class: 'obs' });
      const row = el('div', { class: 'kpi' }, [
        el('span', { class: 'k', text: kpi.label }),
        el('span', {}, [value, el('span', { class: 'u', text: kpi.unit }), badge, obs]),
      ]);
      this.rows.set(kpi.key, { value, badge, obs });
      this.root.append(row);
    }
  }

  /** Show a case's field measurements beside the simulated values. */
  setObserved(kpis: KpiDef[], observed: Record<string, number> | undefined): void {
    for (const kpi of kpis) {
      const row = this.rows.get(kpi.key);
      if (!row) continue;
      const v = observed?.[kpi.key];
      row.obs.textContent = v === undefined ? '' : `实测 ${fmt(v, kpi.decimals ?? 1)}`;
    }
  }

  update(kpis: KpiDef[], values: Record<string, number>): void {
    for (const kpi of kpis) {
      const row = this.rows.get(kpi.key);
      if (!row) continue;
      const v = values[kpi.key];
      row.value.textContent = v === undefined ? '—' : fmt(v, kpi.decimals ?? 1);
      if (kpi.bands && v !== undefined) {
        const band = bandOf(v, kpi.bands);
        row.badge.textContent = band.label;
        row.badge.style.background = hexCss(band.color);
        row.badge.style.display = '';
      }
    }
  }
}

/** Play controls and the simulated clock. */
export class Timeline {
  readonly root: HTMLElement;
  private readonly clock = el('div', { class: 'clock', text: '00:00:00' });
  private readonly bar = el('i');
  private readonly playBtn = el('button', { class: 'icon primary', text: '▶', title: '播放 / 暂停 (空格)' });
  private readonly speedButtons: HTMLButtonElement[] = [];
  private playing = false;
  private horizon = 3600;

  constructor(
    private readonly onPlay: (playing: boolean) => void,
    private readonly onSpeed: (speed: number) => void,
    private readonly onStep: () => void,
    private readonly onReset: () => void,
  ) {
    const stepBtn = el('button', { class: 'icon', text: '⏭', title: '单步' });
    const resetBtn = el('button', { class: 'icon', text: '↺', title: '重置（相同种子）' });
    const speeds = el('div', { class: 'speed-group' });
    for (const s of [0.5, 1, 2, 5, 20, 100]) {
      const b = el('button', { text: `${s}×` }) as HTMLButtonElement;
      if (s === 1) b.classList.add('active');
      b.addEventListener('click', () => this.setSpeed(s));
      this.speedButtons.push(b);
      speeds.append(b);
    }
    this.playBtn.addEventListener('click', () => this.setPlaying(!this.playing));
    stepBtn.addEventListener('click', () => this.onStep());
    resetBtn.addEventListener('click', () => this.onReset());
    this.root = el('div', { id: 'timeline' }, [
      this.playBtn,
      stepBtn,
      resetBtn,
      this.clock,
      el('div', { class: 'progress' }, [this.bar]),
      speeds,
    ]);
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && !(e.target instanceof HTMLInputElement)) {
        e.preventDefault();
        this.setPlaying(!this.playing);
      }
    });
  }

  setHorizon(h: number): void {
    this.horizon = Math.max(1, h);
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  setPlaying(playing: boolean): void {
    this.playing = playing;
    this.playBtn.textContent = playing ? '⏸' : '▶';
    this.onPlay(playing);
  }

  private setSpeed(s: number): void {
    for (const b of this.speedButtons) b.classList.toggle('active', b.textContent === `${s}×`);
    this.onSpeed(s);
  }

  update(t: number, finished: boolean): void {
    this.clock.textContent = fmtClock(t);
    this.bar.style.width = `${Math.min(100, (t / this.horizon) * 100).toFixed(1)}%`;
    if (finished && this.playing) this.setPlaying(false);
  }
}

/**
 * Live KPI charts, one uPlot per headline metric.
 *
 * Small multiples rather than one combined axis: delay in seconds and
 * throughput in vehicles per hour do not belong on a shared scale, and the
 * shapes are what matter during a run.
 */
export class ChartDeck {
  private readonly root: HTMLElement;
  private charts: { key: string; plot: uPlot; now: HTMLElement; data: [number[], number[]] }[] = [];

  constructor(root: HTMLElement) {
    this.root = root;
  }

  build(kpis: KpiDef[]): void {
    clear(this.root);
    for (const chart of this.charts) chart.plot.destroy();
    this.charts = [];
    const selected = kpis.filter((k) => k.headline).slice(0, 4);
    for (const kpi of selected) {
      const now = el('span', { class: 'now', text: '—' });
      const card = el('div', { class: 'chart-card' }, [
        el('div', { class: 't' }, [el('span', { text: `${kpi.label} (${kpi.unit})` }), now]),
      ]);
      this.root.append(card);
      const data: [number[], number[]] = [[], []];
      const plot = new uPlot(
        {
          width: card.clientWidth || 240,
          height: 92,
          padding: [6, 6, 0, 0],
          cursor: { show: false },
          legend: { show: false },
          series: [
            {},
            {
              stroke: kpi.better === 'lower' ? '#f59e0b' : '#22d3ee',
              fill: kpi.better === 'lower' ? 'rgba(245,158,11,0.12)' : 'rgba(34,211,238,0.12)',
              width: 1.5,
              points: { show: false },
            },
          ],
          axes: [
            { stroke: '#64748b', grid: { stroke: '#172032', width: 1 }, size: 22, values: (_u, vals) => vals.map((v) => `${Math.round(v / 60)}m`) },
            { stroke: '#64748b', grid: { stroke: '#172032', width: 1 }, size: 34 },
          ],
          scales: { x: { time: false } },
        },
        data,
        card,
      );
      this.charts.push({ key: kpi.key, plot, now, data });
    }
  }

  push(t: number, values: Record<string, number>, decimalsFor: (key: string) => number): void {
    for (const chart of this.charts) {
      const v = values[chart.key];
      if (v === undefined) continue;
      chart.data[0].push(t);
      chart.data[1].push(v);
      // Keep a bounded window so a long run stays responsive.
      if (chart.data[0].length > 1800) {
        chart.data[0].shift();
        chart.data[1].shift();
      }
      chart.now.textContent = fmt(v, decimalsFor(chart.key));
      chart.plot.setData(chart.data);
    }
  }

  reset(): void {
    for (const chart of this.charts) {
      chart.data[0].length = 0;
      chart.data[1].length = 0;
      chart.plot.setData(chart.data);
      chart.now.textContent = '—';
    }
  }

  resize(): void {
    for (const chart of this.charts) {
      const parent = chart.plot.root.parentElement;
      if (parent) chart.plot.setSize({ width: parent.clientWidth - 14, height: 92 });
    }
  }
}

/** Overlay chips (field selection, level filter, camera presets) and legends. */
export class OverlayControls {
  constructor(
    private readonly root: HTMLElement,
    private readonly legend: HTMLElement,
    private readonly agentLegend: HTMLElement,
  ) {}

  build(
    world: WorldDescriptor,
    onField: (id: string) => void,
    onLevel: (index: number, visible: boolean) => void,
    onView: (view: 'iso' | 'top') => void,
  ): void {
    clear(this.root);
    const fieldRow = el('div', { class: 'chip-row' });
    const chips: HTMLButtonElement[] = [];
    const makeChip = (label: string, id: string): HTMLButtonElement => {
      const chip = el('button', { class: 'chip', text: label }) as HTMLButtonElement;
      chip.addEventListener('click', () => {
        for (const c of chips) c.classList.toggle('active', c === chip);
        onField(id);
        this.showLegend(world, id);
      });
      chips.push(chip);
      fieldRow.append(chip);
      return chip;
    };
    const none = makeChip('无叠加', '');
    none.classList.add('active');
    for (const field of world.fields) makeChip(field.label, field.id);
    this.root.append(fieldRow);

    if (world.levels.length > 1) {
      const levelRow = el('div', { class: 'chip-row' });
      world.levels.forEach((level, i) => {
        const chip = el('button', { class: 'chip active', text: level.label }) as HTMLButtonElement;
        chip.addEventListener('click', () => {
          const visible = !chip.classList.contains('active');
          chip.classList.toggle('active', visible);
          onLevel(i, visible);
        });
        levelRow.append(chip);
      });
      this.root.append(levelRow);
    }

    const viewRow = el('div', { class: 'chip-row' });
    for (const [label, view] of [
      ['俯视', 'top'],
      ['轴测', 'iso'],
    ] as [string, 'iso' | 'top'][]) {
      const chip = el('button', { class: 'chip', text: label }) as HTMLButtonElement;
      chip.addEventListener('click', () => onView(view));
      viewRow.append(chip);
    }
    this.root.append(viewRow);

    this.legend.style.display = 'none';
    clear(this.agentLegend);
    for (const kind of world.agentKinds) {
      const sw = el('span', { class: 'sw' });
      sw.style.background = hexCss(kind.color);
      this.agentLegend.append(el('div', { class: 'item' }, [sw, el('span', { text: kind.label })]));
    }
  }

  private showLegend(world: WorldDescriptor, id: string): void {
    const field = world.fields.find((f) => f.id === id);
    if (!field) {
      this.legend.style.display = 'none';
      return;
    }
    clear(this.legend);
    const bar = el('div', { class: 'bar' });
    const stops: string[] = [];
    for (let i = 0; i <= 10; i++) stops.push(`${rampCss(field.palette, i / 10)} ${i * 10}%`);
    bar.style.background = `linear-gradient(90deg, ${stops.join(',')})`;
    this.legend.append(
      el('div', { text: `${field.label} (${field.unit})` }),
      bar,
      el('div', { class: 'ends' }, [el('span', { text: '0' }), el('span', { text: fmt(field.vmax, 1) })]),
    );
    this.legend.style.display = '';
  }
}
