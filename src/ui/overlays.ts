import type { WorldDescriptor } from '../core/types';
import { hexCss, rampCss } from '../viz/palette';
import { clear, el, fmt } from './dom';

/** Controls drawn over the view: field overlay, level filter, camera presets, legends. */
export class OverlayControls {
  constructor(
    private readonly root: HTMLElement,
    private readonly legend: HTMLElement,
    private readonly agentLegend: HTMLElement,
  ) {}

  build(
    world: WorldDescriptor,
    /** Overlay to keep showing across a model rebuild ('' for none). */
    active: string,
    onField: (id: string) => void,
    onLevel: (index: number, visible: boolean) => void,
    onView: (view: 'iso' | 'top') => void,
  ): void {
    clear(this.root);

    // Field overlay: exactly one of these is on.
    const fieldRow = el('div', {
      class: 'chip-row',
      role: 'group',
      'aria-label': '叠加图层',
    });
    const chips: HTMLButtonElement[] = [];
    const addField = (label: string, id: string): void => {
      const chip = el('button', {
        type: 'button',
        class: 'chip',
        text: label,
        'aria-pressed': String(id === active),
      });
      chip.addEventListener('click', () => {
        for (const c of chips) c.setAttribute('aria-pressed', String(c === chip));
        onField(id);
        this.showLegend(world, id);
      });
      chips.push(chip);
      fieldRow.append(chip);
    };
    addField('无叠加', '');
    for (const field of world.fields) addField(field.label, field.id);
    this.root.append(fieldRow);

    // Levels: each toggles on its own.
    if (world.levels.length > 1) {
      const levelRow = el('div', {
        class: 'chip-row',
        role: 'group',
        'aria-label': '显示楼层',
      });
      world.levels.forEach((level, i) => {
        const chip = el('button', {
          type: 'button',
          class: 'chip',
          text: level.label,
          'aria-pressed': 'true',
        });
        chip.addEventListener('click', () => {
          const visible = chip.getAttribute('aria-pressed') !== 'true';
          chip.setAttribute('aria-pressed', String(visible));
          onLevel(i, visible);
        });
        levelRow.append(chip);
      });
      this.root.append(levelRow);
    }

    const viewRow = el('div', {
      class: 'chip-row',
      role: 'group',
      'aria-label': '视角',
    });
    for (const [label, view] of [
      ['俯视', 'top'],
      ['轴测', 'iso'],
    ] as [string, 'iso' | 'top'][]) {
      const chip = el('button', { type: 'button', class: 'chip', text: label });
      chip.addEventListener('click', () => onView(view));
      viewRow.append(chip);
    }
    this.root.append(viewRow);

    this.showLegend(world, active);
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
      this.legend.hidden = true;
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
    this.legend.hidden = false;
  }
}
