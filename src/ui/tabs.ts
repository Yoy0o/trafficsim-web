/**
 * Tabbed panels.
 *
 * The markup (index.html) is the whole initial state: `aria-selected` on one
 * tab, `hidden="until-found"` on every other panel. This class only moves that
 * state. Panels are hidden "until found" so the browser's find-in-page still
 * reaches a parameter or a KPI on a tab that is not showing; `beforematch`
 * then selects the tab the match is on.
 *
 * Arrow-key movement between tabs is the platform's job where the
 * `focusgroup` attribute is supported (it also supplies the tablist and tab
 * roles). Elsewhere `fallback()` supplies the same roles and a roving
 * tabindex by hand. Selection follows focus: showing a panel is instant and
 * has no side effects, so there is nothing for the user to opt into.
 */
export class Tabs {
  private readonly tabs: HTMLButtonElement[];
  private readonly panels: HTMLElement[];
  private readonly native = Object.hasOwn(HTMLElement.prototype, 'focusGroup');

  constructor(
    root: HTMLElement,
    private readonly onSelect: (tabId: string) => void = () => {},
  ) {
    const list = root.querySelector<HTMLElement>('.tablist');
    if (!list) throw new Error('tabs: missing .tablist');
    this.tabs = [...list.querySelectorAll<HTMLButtonElement>(':scope > button')];
    this.panels = this.tabs.map((tab) => {
      const panel = root.querySelector<HTMLElement>(`[role="tabpanel"][aria-labelledby="${tab.id}"]`);
      if (!panel) throw new Error(`tabs: no panel for #${tab.id}`);
      return panel;
    });
    this.tabs.forEach((tab, i) => {
      tab.addEventListener('click', () => this.select(tab.id));
      tab.addEventListener('focus', () => this.select(tab.id));
      this.panels[i].addEventListener('beforematch', () => this.select(tab.id));
    });
    if (!this.native) this.fallback(list);
    this.select(this.tabs.find((tab) => tab.ariaSelected === 'true')?.id ?? this.tabs[0].id);
  }

  get selected(): string {
    return this.tabs.find((tab) => tab.ariaSelected === 'true')?.id ?? '';
  }

  select(id: string): void {
    if (!this.tabs.some((tab) => tab.id === id)) return;
    const changed = this.selected !== id;
    this.tabs.forEach((tab, i) => {
      const on = tab.id === id;
      const panel = this.panels[i];
      tab.ariaSelected = String(on);
      // Focus entering the group must land on the selected tab.
      tab.toggleAttribute('focusgroupstart', on);
      if (!this.native) tab.tabIndex = on ? 0 : -1;
      if (on) panel.removeAttribute('hidden');
      else panel.setAttribute('hidden', 'until-found');
      // A panel with nothing focusable in it is itself the stop for keyboard
      // scrolling — but only while it is the one showing.
      if (panel.hasAttribute('data-static')) {
        if (on) panel.tabIndex = 0;
        else panel.removeAttribute('tabindex');
      }
      if (on) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    if (changed) this.onSelect(id);
  }

  /** Roles and arrow keys for browsers without `focusgroup`. */
  private fallback(list: HTMLElement): void {
    list.setAttribute('role', 'tablist');
    for (const tab of this.tabs) tab.setAttribute('role', 'tab');
    list.addEventListener('keydown', (event) => {
      const at = this.tabs.indexOf(document.activeElement as HTMLButtonElement);
      if (at < 0) return;
      const n = this.tabs.length;
      const to =
        event.key === 'ArrowRight' || event.key === 'ArrowDown'
          ? (at + 1) % n
          : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
            ? (at + n - 1) % n
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? n - 1
                : -1;
      if (to < 0) return;
      event.preventDefault();
      this.tabs[to].focus();
    });
  }
}
