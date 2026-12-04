/** Minimal DOM helpers. No framework: the UI is a handful of panels that each
 *  own their subtree, and the simulation state lives in the worker anyway. */

type Attrs = Record<string, string | number | boolean | undefined>;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (key === 'class') node.className = String(value);
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'html') node.innerHTML = String(value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of children) node.append(child as Node);
  return node;
}

const ICONS: Record<string, { d: string; line?: boolean }> = {
  play: { d: 'M7 4.5v15l13-7.5z' },
  pause: { d: 'M6.5 5h4v14h-4zM13.5 5h4v14h-4z' },
  step: { d: 'M5 4.5v15l10-7.5zM16.5 5H19v14h-2.5z' },
  restart: { d: 'M4 12a8 8 0 1 0 2.6-5.9M4 4v5h5', line: true },
  settings: { d: 'M4 7h9M19 7h1M16 4.5v5M4 17h1M11 17h9M8 14.5v5', line: true },
  close: { d: 'M6 6l12 12M18 6L6 18', line: true },
};

/** Inline SVG icon; decorative, so the button it sits in carries the name. */
export function icon(name: keyof typeof ICONS): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', ICONS[name].line ? 'icon line' : 'icon');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', ICONS[name].d);
  svg.append(path);
  return svg;
}

let uidCounter = 0;
/** Document-unique id, for wiring a label to its control. */
export function uid(prefix: string): string {
  return `${prefix}-${++uidCounter}`;
}

/**
 * A design token resolved to a concrete colour for the current scheme — for
 * canvas drawing (charts), which cannot read `light-dark()` itself.
 */
export function tokenColor(name: string, scope: HTMLElement = document.body): string {
  const probe = document.createElement('span');
  probe.style.color = `var(${name})`;
  probe.style.display = 'none';
  scope.append(probe);
  const colour = getComputedStyle(probe).color;
  probe.remove();
  return colour;
}

export function clear(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function qs<T extends HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`missing element: ${selector}`);
  return node;
}

/** Fixed-decimal format that stays readable for both 0.003 and 18400. */
export function fmt(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 10000) return Math.round(value).toLocaleString('zh-CN');
  return value.toFixed(decimals);
}

export function fmtClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/** Trailing-edge debounce; used for parameter edits that rebuild the model. */
export function debounce<T extends (...args: never[]) => void>(fn: T, ms: number): T {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return ((...args: never[]) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  }) as T;
}

/** Offer a string as a file download (CSV export of a sweep). */
export function downloadText(filename: string, content: string, mime = 'text/csv;charset=utf-8', bom = true): void {
  // The byte-order mark makes Excel read a UTF-8 CSV correctly; JSON parsers
  // reject it, so callers exporting JSON turn it off.
  const blob = new Blob([bom ? `﻿${content}` : content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function toCsv(rows: (string | number)[][]): string {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const s = String(cell ?? '');
          return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(','),
    )
    .join('\n');
}
