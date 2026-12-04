import uPlot from 'uplot';
import type { KpiDef } from '../core/types';
import { clear, el, fmt, tokenColor } from './dom';

interface Chart {
  kpi: KpiDef;
  card: HTMLElement;
  plot: uPlot;
  now: HTMLElement;
  data: [number[], number[]];
}

const HEIGHT = 92;

/**
 * Live KPI charts, one uPlot per headline metric.
 *
 * Small multiples rather than one combined axis: delay in seconds and
 * throughput in vehicles per hour do not belong on a shared scale, and the
 * shapes are what matter during a run.
 *
 * uPlot draws on a canvas, which knows nothing of the stylesheet, so colours
 * are read from the design tokens when a plot is made and `restyle()` remakes
 * the plots (keeping their data) when the colour scheme changes.
 */
export class ChartDeck {
  private charts: Chart[] = [];

  constructor(private readonly root: HTMLElement) {}

  build(kpis: readonly KpiDef[]): void {
    clear(this.root);
    for (const chart of this.charts) chart.plot.destroy();
    this.charts = [];
    for (const kpi of kpis.filter((k) => k.headline).slice(0, 4)) {
      const now = el('span', { class: 'now', text: '—' });
      const card = el('div', { class: 'chart-card' }, [
        el('div', { class: 't' }, [el('span', { text: `${kpi.label} (${kpi.unit})` }), now]),
      ]);
      this.root.append(card);
      const data: [number[], number[]] = [[], []];
      this.charts.push({
        kpi,
        card,
        now,
        data,
        plot: this.makePlot(kpi, card, data),
      });
    }
  }

  private makePlot(kpi: KpiDef, card: HTMLElement, data: [number[], number[]]): uPlot {
    // "Lower is better" series are drawn in the caution colour, the rest in the accent.
    const stroke = tokenColor(kpi.better === 'lower' ? '--warn' : '--accent', card);
    const axis = tokenColor('--text-faint', card);
    const grid = tokenColor('--line', card);
    return new uPlot(
      {
        width: this.plotWidth(card),
        height: HEIGHT,
        padding: [6, 6, 0, 0],
        cursor: { show: false },
        legend: { show: false },
        series: [
          {},
          {
            stroke,
            fill: `color-mix(in srgb, ${stroke} 14%, transparent)`,
            width: 1.5,
            points: { show: false },
          },
        ],
        axes: [
          {
            stroke: axis,
            grid: { stroke: grid, width: 1 },
            ticks: { stroke: grid, width: 1 },
            size: 22,
            values: (_u, vals) => vals.map((v) => `${Math.round(v / 60)}m`),
          },
          {
            stroke: axis,
            grid: { stroke: grid, width: 1 },
            ticks: { stroke: grid, width: 1 },
            size: 38,
          },
        ],
        scales: { x: { time: false } },
      },
      data,
      card,
    );
  }

  private plotWidth(card: HTMLElement): number {
    const style = getComputedStyle(card);
    const inner = card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return Math.max(120, Math.floor(inner) || 240);
  }

  push(t: number, values: Record<string, number>): void {
    for (const chart of this.charts) {
      const v = values[chart.kpi.key];
      if (v === undefined) continue;
      chart.data[0].push(t);
      chart.data[1].push(v);
      // Keep a bounded window so a long run stays responsive.
      if (chart.data[0].length > 1800) {
        chart.data[0].shift();
        chart.data[1].shift();
      }
      chart.now.textContent = fmt(v, chart.kpi.decimals ?? 1);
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
    for (const chart of this.charts) chart.plot.setSize({ width: this.plotWidth(chart.card), height: HEIGHT });
  }

  /** Redraw with the current scheme's colours. */
  restyle(): void {
    for (const chart of this.charts) {
      chart.plot.destroy();
      chart.plot = this.makePlot(chart.kpi, chart.card, chart.data);
    }
  }
}
