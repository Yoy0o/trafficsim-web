import type { ParamDef, ParamValues } from '../core/types';
import { isSuperseded } from '../core/casefile';
import { clear, el, fmt, uid } from './dom';

type Scalar = number | boolean | string;

interface Field {
  def: ParamDef;
  wrap: HTMLElement;
  control: HTMLInputElement | HTMLSelectElement;
  group: HTMLDetailsElement;
  update: (v: Scalar) => void;
}

/**
 * Parameter panel, generated from the pack's `ParamDef[]`.
 *
 * Generating the controls (rather than hand-writing a form per scenario) is
 * what keeps a new scenario pack cheap: declare the schema and the UI, the
 * sweep runner and the CSV export all follow. Edits are reported immediately;
 * the caller debounces the model rebuild.
 *
 * Controls are the native ones — a labelled range input, select, checkbox —
 * inside native <details> groups, so keyboard, touch and assistive technology
 * behaviour come from the platform rather than from this file.
 */
export class ParamPanel {
  private readonly fields = new Map<string, Field>();
  private defaults: ParamValues = {};

  constructor(
    private readonly root: HTMLElement,
    private readonly onChange: (key: string, value: Scalar) => void,
  ) {}

  build(params: readonly ParamDef[], values: ParamValues, defaults: ParamValues): void {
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
    for (const [name, defs] of groups) {
      const body = el('div', { class: 'group-body' });
      const group = el('details', { class: 'group', open: first }, [
        el('summary', {}, [el('span', { text: name }), el('span', { class: 'count' })]),
        body,
      ]);
      first = false;
      for (const def of defs) body.append(this.buildField(def, values, group));
      this.root.append(group);
    }
    this.sync(values);
  }

  private buildField(def: ParamDef, values: ParamValues, group: HTMLDetailsElement): HTMLElement {
    const id = uid('param');
    const current = values[def.key];
    const help = def.help ? el('div', { class: 'help', id: `${id}-help`, text: def.help }) : null;
    const describe = help ? { 'aria-describedby': help.id } : {};
    let wrap: HTMLElement;
    let control: HTMLInputElement | HTMLSelectElement;
    let update: (v: Scalar) => void;

    if (def.type === 'bool') {
      const input = el('input', { type: 'checkbox', id, ...describe });
      input.checked = Boolean(current);
      input.addEventListener('change', () => this.emit(def, input.checked));
      wrap = el('div', { class: 'field bool' }, [el('label', { for: id }, [el('span', { text: def.label }), input])]);
      control = input;
      update = (v) => {
        input.checked = Boolean(v);
      };
    } else if (def.type === 'enum') {
      const select = el('select', { id, ...describe });
      for (const opt of def.options ?? []) select.append(el('option', { value: opt.value, text: opt.label }));
      select.value = String(current ?? '');
      select.addEventListener('change', () => this.emit(def, select.value));
      wrap = el('div', { class: 'field' }, [
        el('div', { class: 'field-head' }, [el('label', { for: id, text: def.label })]),
        select,
      ]);
      control = select;
      update = (v) => {
        select.value = String(v);
      };
    } else {
      const step = def.step ?? 1;
      const decimals = step < 1 ? (String(step).split('.')[1]?.length ?? 2) : 0;
      const unit = def.unit ? ` ${def.unit}` : '';
      const input = el('input', {
        type: 'range',
        id,
        min: def.min ?? 0,
        max: def.max ?? 100,
        step,
        ...describe,
      });
      const output = el('output', { for: id });
      const show = (v: number): void => {
        const text = `${fmt(v, decimals)}${unit}`;
        output.textContent = text;
        // The bare number means little to a screen reader without its unit.
        input.setAttribute('aria-valuetext', text);
      };
      input.value = String(Number(current));
      show(Number(current));
      input.addEventListener('input', () => {
        show(Number(input.value));
        this.emit(def, Number(input.value));
      });
      wrap = el('div', { class: 'field' }, [
        el('div', { class: 'field-head' }, [el('label', { for: id, text: def.label }), output]),
        input,
      ]);
      control = input;
      update = (v) => {
        input.value = String(Number(v));
        show(Number(v));
      };
    }
    if (help) wrap.append(help);
    this.fields.set(def.key, { def, wrap, control, group, update });
    return wrap;
  }

  private emit(def: ParamDef, value: Scalar): void {
    this.mark(def.key, value);
    this.onChange(def.key, value);
  }

  private mark(key: string, value: Scalar): void {
    const field = this.fields.get(key);
    if (!field) return;
    field.wrap.classList.toggle('dirty', value !== this.defaults[key]);
    this.countDirty(field.group);
  }

  /** "n 项已改" on a group's summary, so a closed group still says it was touched. */
  private countDirty(group: HTMLDetailsElement): void {
    const n = group.querySelectorAll('.field.dirty').length;
    const badge = group.querySelector('summary .count');
    if (badge) badge.textContent = n > 0 ? `${n} 项已改` : '';
  }

  /** Push external values (preset applied, scenario reloaded) into the widgets. */
  sync(values: ParamValues): void {
    for (const [key, field] of this.fields) {
      const v = values[key];
      if (v !== undefined && typeof v !== 'object') {
        field.update(v);
        field.wrap.classList.toggle('dirty', v !== this.defaults[key]);
      }
      // Grey out controls whose job has been taken over by case data, so
      // nobody drags a left-turn share that a turning table is overriding.
      const off = isSuperseded(field.def.supersededBy, values);
      field.wrap.classList.toggle('superseded', off);
      field.control.disabled = off;
      field.wrap.title = off ? '已由案例数据给定；清除案例数据后可手动调节' : '';
    }
    for (const group of this.root.querySelectorAll<HTMLDetailsElement>('details.group')) this.countDirty(group);
  }
}
