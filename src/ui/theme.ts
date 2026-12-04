/**
 * Colour scheme: follow the system unless the user pins one.
 *
 * The state lives in `<meta name="color-scheme">` — "light dark" means follow
 * the system, "light" or "dark" is a pinned choice — and the stylesheet maps
 * that meta back onto the `color-scheme` property, which is what
 * `light-dark()` and the native controls key off. So there is no theme class
 * to keep in sync, and with scripting off the page simply follows the system.
 *
 * A pinned choice is stored in localStorage and removed again when the user
 * goes back to "system". It is never cleared just because the system happens
 * to match it: an OS that switches by time of day would otherwise make
 * pinning impossible.
 */

export type ThemeChoice = 'system' | 'light' | 'dark';
export type Scheme = 'light' | 'dark';

const KEY = 'color-scheme';
const listeners = new Set<() => void>();
let systemQuery: MediaQueryList | null = null;

function meta(): HTMLMetaElement | null {
  return document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
}

function notify(): void {
  for (const fn of listeners) fn();
}

function pinned(value: string | null | undefined): Scheme | null {
  return value === 'light' || value === 'dark' ? value : null;
}

export function themeChoice(): ThemeChoice {
  return pinned(meta()?.content) ?? 'system';
}

export function systemScheme(): Scheme {
  return systemQuery?.matches ? 'dark' : 'light';
}

/** The scheme actually on screen. */
export function resolvedScheme(): Scheme {
  return pinned(meta()?.content) ?? systemScheme();
}

export function setThemeChoice(choice: ThemeChoice): void {
  const node = meta();
  if (node) node.content = choice === 'system' ? 'light dark' : choice;
  try {
    if (choice === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // Storage blocked: the choice still applies to this page, it just won't persist.
  }
  notify();
}

/**
 * Start listening for scheme changes from outside this page's controls: the
 * system preference, and the same setting changed in another tab.
 */
export function initTheme(onChange: () => void): void {
  listeners.add(onChange);
  if (systemQuery) return;
  systemQuery = window.matchMedia('(prefers-color-scheme: dark)');
  systemQuery.addEventListener('change', notify);
  window.addEventListener('storage', (event) => {
    if (event.key !== KEY && event.key !== null) return;
    const node = meta();
    if (node) node.content = pinned(event.newValue) ?? 'light dark';
    notify();
  });
}
