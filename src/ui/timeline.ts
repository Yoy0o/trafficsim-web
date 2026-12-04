import { el, fmtClock, icon } from './dom';

const SPEEDS = [0.5, 1, 2, 5, 20, 100];

/** Transport: play controls, the simulated clock, progress and speed. */
export class Timeline {
  readonly root: HTMLElement;
  private readonly clock = el('div', {
    class: 'clock',
    text: '00:00:00',
    'aria-label': '仿真时钟',
  });
  private readonly progress = el('progress', {
    max: 1,
    value: 0,
    'aria-label': '仿真进度',
  });
  private readonly playBtn = el('button', {
    type: 'button',
    class: 'icon-btn primary',
  });
  private readonly speedButtons = new Map<number, HTMLButtonElement>();
  private playing = false;
  private rate = 1;
  private horizon = 3600;

  constructor(
    private readonly onPlay: (playing: boolean) => void,
    private readonly onSpeed: (speed: number) => void,
    private readonly onStep: () => void,
    private readonly onReset: () => void,
  ) {
    const stepBtn = el(
      'button',
      {
        type: 'button',
        class: 'icon-btn',
        title: '单步',
        'aria-label': '单步',
      },
      [icon('step')],
    );
    const resetBtn = el(
      'button',
      {
        type: 'button',
        class: 'icon-btn',
        title: '重置（相同种子）',
        'aria-label': '重置（相同种子）',
      },
      [icon('restart')],
    );
    const speeds = el('div', {
      class: 'segmented',
      role: 'group',
      'aria-label': '播放速度',
    });
    for (const s of SPEEDS) {
      const b = el('button', {
        type: 'button',
        text: `${s}×`,
        'aria-pressed': String(s === 1),
      });
      b.addEventListener('click', () => this.setSpeed(s));
      this.speedButtons.set(s, b);
      speeds.append(b);
    }
    this.playBtn.addEventListener('click', () => this.setPlaying(!this.playing));
    stepBtn.addEventListener('click', () => this.onStep());
    resetBtn.addEventListener('click', () => this.onReset());
    this.paintPlay();
    this.root = el('div', { id: 'transport' }, [this.playBtn, stepBtn, resetBtn, this.clock, this.progress, speeds]);

    // Space toggles playback from anywhere that has no use for the key itself;
    // on a button, field or tab it keeps its normal meaning.
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Space' || e.repeat) return;
      if (e.target instanceof Element && e.target.closest('button, input, select, textarea, summary, a, dialog'))
        return;
      e.preventDefault();
      this.setPlaying(!this.playing);
    });
  }

  private paintPlay(): void {
    const label = this.playing ? '暂停' : '播放';
    this.playBtn.replaceChildren(icon(this.playing ? 'pause' : 'play'));
    this.playBtn.title = `${label}（空格）`;
    this.playBtn.setAttribute('aria-label', label);
  }

  setHorizon(h: number): void {
    this.horizon = Math.max(1, h);
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  /** Selected playback speed, as a multiple of real time. */
  get speed(): number {
    return this.rate;
  }

  setPlaying(playing: boolean): void {
    this.playing = playing;
    this.paintPlay();
    this.onPlay(playing);
  }

  private setSpeed(speed: number): void {
    for (const [s, b] of this.speedButtons) b.setAttribute('aria-pressed', String(s === speed));
    this.rate = speed;
    this.onSpeed(speed);
  }

  update(t: number, finished: boolean): void {
    this.clock.textContent = fmtClock(t);
    this.progress.value = Math.min(1, t / this.horizon);
    if (finished && this.playing) this.setPlaying(false);
  }
}
