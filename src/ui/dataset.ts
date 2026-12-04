import { buildCaseFile, formatIssues, parseCaseText, type ParsedCase } from '../core/casefile';
import { dataOf, type DataIssue, type ParamValues, type ScenarioModule, type ScenarioPreset } from '../core/types';
import { clear, downloadText, el } from './dom';

/**
 * Dataset panel: where a run's data comes from, and the way in for your own.
 *
 * A simulation result is only as defensible as its inputs, so the provenance
 * of the loaded case — publisher, licence, how raw records became parameters,
 * and what is assumed rather than measured — sits in the main panel rather
 * than in a footnote. The same panel imports a case file (validated before it
 * touches the model) and exports the current run as one, which is the whole
 * custom-data workflow: generate or hand-write JSON, import, simulate, export.
 */

export interface DatasetState {
  mod: ScenarioModule;
  values: ParamValues;
  /** The data-driven case the current values came from, if any. */
  active: ScenarioPreset | null;
  seed: number;
}

export interface DatasetHandlers {
  modules: readonly ScenarioModule[];
  onImport(parsed: ParsedCase): void;
  onClear(): void;
}

export class DatasetPanel {
  /** Warnings from the last successful import; failures go to a dialog instead. */
  private issues: DataIssue[] = [];
  private readonly fileInput: HTMLInputElement;

  constructor(
    private readonly root: HTMLElement,
    private readonly getState: () => DatasetState,
    private readonly handlers: DatasetHandlers,
  ) {
    this.fileInput = el('input', {
      type: 'file',
      accept: '.json,application/json',
    }) as HTMLInputElement;
    this.fileInput.hidden = true;
    this.fileInput.addEventListener('change', () => void this.readFile());
  }

  private async readFile(): Promise<void> {
    const file = this.fileInput.files?.[0];
    this.fileInput.value = ''; // allow re-importing the same file after a fix
    if (!file) return;
    this.importText(await file.text());
  }

  /** Validate case-file text and hand it to the app; also used by tests of the flow. */
  importText(text: string): void {
    const parsed = parseCaseText(text, this.handlers.modules);
    if (!parsed.ok) {
      this.reportFailure(parsed.issues);
      return;
    }
    this.issues = parsed.issues;
    this.handlers.onImport(parsed);
  }

  /**
   * A rejected file interrupts: nothing was loaded, and the list of what to
   * fix should not be missed in a side panel. A native modal <dialog> brings
   * focus handling, Esc and the inert page with it.
   */
  private reportFailure(issues: DataIssue[]): void {
    const dialog = document.querySelector<HTMLDialogElement>('#import-report');
    const body = dialog?.querySelector('#import-report-body');
    if (!dialog || !body) return;
    body.textContent = formatIssues(issues);
    if (!dialog.open) dialog.showModal();
  }

  private exportCase(): void {
    const { mod, values, active, seed } = this.getState();
    const stamp = new Date().toISOString().slice(0, 10);
    const doc = buildCaseFile(mod, values, {
      id: active?.id ?? `${mod.id}-${stamp}`,
      label: active?.label ?? `${mod.name} · 自定义方案 ${stamp}`,
      note: active?.note,
      meta: active?.meta ?? {
        source: '（请填写数据来源）',
        license: '（请填写数据许可）',
        retrieved: stamp,
        derivation: '由界面当前参数导出',
      },
      seed,
      observed: active?.observed,
    });
    downloadText(`${doc.id}.case.json`, `${JSON.stringify(doc, null, 2)}\n`, 'application/json;charset=utf-8', false);
  }

  /** Forget import messages (called when the scenario or preset changes). */
  clearIssues(): void {
    this.issues = [];
  }

  render(): void {
    const { mod, values, active } = this.getState();
    clear(this.root);
    const data = dataOf(values);
    const entries = mod.describeData?.(data) ?? [];
    const hasData = Object.keys(data).length > 0;

    if (active?.meta || hasData) {
      const card = el('div', { class: 'dataset-card' });
      card.append(el('div', { class: 'title', text: active?.label ?? '自定义案例数据' }));
      const meta = active?.meta;
      if (meta) {
        const line = (name: string, value: string | undefined): void => {
          if (!value) return;
          card.append(el('div', { class: 'meta' }, [el('b', { text: name }), value]));
        };
        line('来源', meta.source);
        line('许可', meta.license);
        line('取数', meta.retrieved);
        if (meta.url && /^https?:\/\//.test(meta.url)) {
          card.append(
            el('div', { class: 'meta' }, [
              el('b', { text: '链接' }),
              el('a', {
                href: meta.url,
                target: '_blank',
                rel: 'noopener noreferrer',
                text: meta.url,
              }),
            ]),
          );
        }
      }
      if (entries.length > 0) {
        card.append(
          el(
            'ul',
            {},
            entries.map((text) => el('li', { text })),
          ),
        );
      }
      if (meta?.derivation) {
        card.append(
          el('details', {}, [el('summary', { text: '取数口径' }), el('div', { class: 'meta', text: meta.derivation })]),
        );
      }
      if (meta?.caveats && meta.caveats.length > 0) {
        card.append(
          el('details', { open: true }, [
            el('summary', {
              text: `实测与假设的边界（${meta.caveats.length}）`,
            }),
            el(
              'ul',
              { class: 'caveats' },
              meta.caveats.map((text) => el('li', { text })),
            ),
          ]),
        );
      }
      this.root.append(card);
    } else {
      this.root.append(
        el('div', {
          class: 'dataset-card empty',
          text: '当前为纯参数化方案。可在顶部“方案”中选择真实数据案例，或导入自己的案例文件（JSON）进行推演——格式与生成脚本见 docs/DATA-INTEGRATION.md。',
        }),
      );
    }

    const importBtn = el('button', {
      type: 'button',
      class: 'primary',
      text: '导入案例',
      title: '导入 trafficsim-case/1 格式的 JSON 案例文件',
    });
    importBtn.addEventListener('click', () => this.fileInput.click());
    const exportBtn = el('button', {
      type: 'button',
      text: '导出当前',
      title: '把当前参数、案例数据与种子导出为案例文件',
    });
    exportBtn.addEventListener('click', () => this.exportCase());
    const row = el('div', { class: 'toolbar' }, [importBtn, exportBtn]);
    if (hasData) {
      const clearBtn = el('button', {
        type: 'button',
        text: '清除数据',
        title: '移除案例数据，保留当前标量参数，回到纯参数化',
      });
      clearBtn.addEventListener('click', () => this.handlers.onClear());
      row.append(clearBtn);
    }
    this.root.append(row, this.fileInput);

    if (this.issues.length > 0) {
      this.root.append(
        el('div', {
          class: 'dataset-issues',
          role: 'status',
          text: `已导入，注意：\n${formatIssues(this.issues)}`,
        }),
      );
    }
  }
}
