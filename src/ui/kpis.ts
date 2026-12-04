import type { KpiDef } from '../core/types';
import { bandOf } from '../core/metrics';
import { hexCss } from '../viz/palette';
import { clear, el, fmt } from './dom';

/** Level-of-service badge: the band's letter on its colour. */
function paintBadge(badge: HTMLElement, kpi: KpiDef, value: number | undefined): void {
  if (!kpi.bands || value === undefined || !Number.isFinite(value)) {
    badge.hidden = true;
    return;
  }
  const band = bandOf(value, kpi.bands);
  badge.textContent = band.label;
  badge.style.background = hexCss(band.color);
  badge.hidden = false;
}

/** Headline tiles above the view: the few numbers a run is judged by. */
export class HeadlineStrip {
  private cells = new Map<string, { value: HTMLElement; badge: HTMLElement }>();

  constructor(private readonly root: HTMLElement) {}

  build(kpis: readonly KpiDef[]): void {
    clear(this.root);
    this.cells.clear();
    for (const kpi of kpis.filter((k) => k.headline)) {
      const value = el('span', { class: 'v', text: '—' });
      const badge = el('span', { class: 'badge', hidden: true });
      this.root.append(
        el('div', { class: 'tile' }, [
          el('div', { class: 'k', text: kpi.label, title: kpi.label }),
          el('div', { class: 'line' }, [value, el('span', { class: 'u', text: kpi.unit }), badge]),
        ]),
      );
      this.cells.set(kpi.key, { value, badge });
    }
  }

  update(kpis: readonly KpiDef[], values: Record<string, number>): void {
    for (const kpi of kpis) {
      const cell = this.cells.get(kpi.key);
      if (!cell) continue;
      const v = values[kpi.key];
      cell.value.textContent = v === undefined ? '—' : fmt(v, kpi.decimals ?? 1);
      paintBadge(cell.badge, kpi, v);
    }
  }
}

/** Full KPI list with level-of-service badges and, for a case, its field measurements. */
export class KpiPanel {
  private rows = new Map<string, { value: HTMLElement; badge: HTMLElement; obs: HTMLElement }>();

  constructor(private readonly root: HTMLElement) {}

  build(kpis: readonly KpiDef[]): void {
    clear(this.root);
    this.rows.clear();
    for (const kpi of kpis) {
      const value = el('span', { class: 'v', text: '—' });
      const badge = el('span', { class: 'badge', hidden: true });
      const obs = el('span', { class: 'obs' });
      this.root.append(
        el('div', { class: 'kpi' }, [
          el('span', { class: 'k', text: kpi.label }),
          el('span', {}, [value, el('span', { class: 'u', text: kpi.unit }), badge]),
          obs,
        ]),
      );
      this.rows.set(kpi.key, { value, badge, obs });
    }
  }

  /** Show a case's field measurements beside the simulated values. */
  setObserved(kpis: readonly KpiDef[], observed: Record<string, number> | undefined): void {
    for (const kpi of kpis) {
      const row = this.rows.get(kpi.key);
      if (!row) continue;
      const v = observed?.[kpi.key];
      row.obs.textContent = v === undefined ? '' : `实测 ${fmt(v, kpi.decimals ?? 1)} ${kpi.unit}`;
    }
  }

  update(kpis: readonly KpiDef[], values: Record<string, number>): void {
    for (const kpi of kpis) {
      const row = this.rows.get(kpi.key);
      if (!row) continue;
      const v = values[kpi.key];
      row.value.textContent = v === undefined ? '—' : fmt(v, kpi.decimals ?? 1);
      paintBadge(row.badge, kpi, v);
    }
  }
}
