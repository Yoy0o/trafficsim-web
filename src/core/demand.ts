import { Rng } from './rng';
import { tableLookup } from './math';
import { isFiniteNumber, isPlainObject, type DataIssue, type ParamData } from './types';

/**
 * Demand generation, shared by all three packs.
 *
 * Every scenario is ultimately driven by an arrival process: shoppers entering
 * a mall, order lines dropping into a WMS, vehicles reaching a stop line. We
 * model them as non-homogeneous Poisson processes — a base hourly rate times a
 * piecewise-linear shape factor — because that is both the standard assumption
 * in capacity analysis and the form open count data actually comes in
 * (15-minute or hourly volumes).
 */

export interface DemandProfile {
  id: string;
  label: string;
  /** Multiplier samples over normalised run time [0, 1]. */
  points: { t: number; f: number }[];
}

export const DEMAND_PROFILES: DemandProfile[] = [
  {
    id: 'flat',
    label: '恒定需求（稳态标定用）',
    points: [
      { t: 0, f: 1 },
      { t: 1, f: 1 },
    ],
  },
  {
    id: 'ramp',
    label: '线性加载（找拐点/通行能力）',
    points: [
      { t: 0, f: 0.3 },
      { t: 1, f: 1.8 },
    ],
  },
  {
    id: 'am-peak',
    label: '早高峰（单峰，30 分钟上升）',
    points: [
      { t: 0, f: 0.35 },
      { t: 0.3, f: 1.0 },
      { t: 0.5, f: 1.35 },
      { t: 0.75, f: 0.9 },
      { t: 1, f: 0.5 },
    ],
  },
  {
    id: 'double-peak',
    label: '双峰（早/晚通勤）',
    points: [
      { t: 0, f: 0.4 },
      { t: 0.18, f: 1.3 },
      { t: 0.4, f: 0.6 },
      { t: 0.62, f: 0.7 },
      { t: 0.82, f: 1.4 },
      { t: 1, f: 0.6 },
    ],
  },
  {
    id: 'surge',
    label: '脉冲（散场/批量波次）',
    points: [
      { t: 0, f: 0.25 },
      { t: 0.44, f: 0.3 },
      { t: 0.5, f: 2.6 },
      { t: 0.6, f: 2.4 },
      { t: 0.68, f: 0.4 },
      { t: 1, f: 0.3 },
    ],
  },
];

const PROFILE_INDEX = new Map(DEMAND_PROFILES.map((p) => [p.id, p]));

export function demandProfile(id: string): DemandProfile {
  return PROFILE_INDEX.get(id) ?? DEMAND_PROFILES[0];
}

/**
 * Measured demand curves.
 *
 * A count series (15-minute turning counts, hourly gate entries, order lines
 * per hour) becomes a profile whose time-average over the run is exactly 1, so
 * the pack's rate parameter keeps one meaning whichever profile is selected:
 * the *mean* arrival rate over the simulated window. The curve itself rides in
 * the case data as `profile` and is selected with the profile id `custom`.
 */
export const CUSTOM_PROFILE_ID = 'custom';

/** Profile options for a pack's parameter schema: built-ins plus `custom`. */
export const PROFILE_OPTIONS: { value: string; label: string }[] = [
  ...DEMAND_PROFILES.map((p) => ({ value: p.id, label: p.label })),
  { value: CUSTOM_PROFILE_ID, label: '实测曲线（来自案例数据）' },
];

/** Time-average of a piecewise-linear profile over [0, 1]. */
export function profileMean(points: readonly { t: number; f: number }[]): number {
  if (points.length === 0) return 1;
  let area = points[0].f * points[0].t; // clamped left of the first sample
  for (let i = 1; i < points.length; i++) {
    area += ((points[i].f + points[i - 1].f) / 2) * (points[i].t - points[i - 1].t);
  }
  const last = points[points.length - 1];
  area += last.f * (1 - last.t); // clamped right of the last sample
  return area;
}

/**
 * Equal-width count bins -> normalised profile points.
 *
 * Each bin contributes one sample at its centre, with the first and last bins
 * extended to the ends of the run; the result is rescaled so its mean is 1.
 */
export function profileFromCounts(counts: readonly number[]): { t: number; f: number }[] {
  const clean = counts.map((c) => (Number.isFinite(c) && c > 0 ? c : 0));
  const n = clean.length;
  if (n === 0 || clean.every((c) => c === 0)) {
    return [
      { t: 0, f: 1 },
      { t: 1, f: 1 },
    ];
  }
  const points: { t: number; f: number }[] = [{ t: 0, f: clean[0] }];
  for (let i = 0; i < n; i++) points.push({ t: (i + 0.5) / n, f: clean[i] });
  points.push({ t: 1, f: clean[n - 1] });
  const mean = profileMean(points) || 1;
  return points.map((p) => ({ t: Math.round(p.t * 1e5) / 1e5, f: Math.round((p.f / mean) * 1e4) / 1e4 }));
}

/** Parse and sanitise `data.profile`; null when absent or unusable. */
export function parseProfilePoints(raw: unknown): { t: number; f: number }[] | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const points: { t: number; f: number }[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || !isFiniteNumber(item.t) || !isFiniteNumber(item.f)) return null;
    if (item.t < 0 || item.t > 1 || item.f < 0) return null;
    points.push({ t: item.t, f: item.f });
  }
  points.sort((a, b) => a.t - b.t);
  return profileMean(points) > 0 ? points : null;
}

/** Shared validation for the `profile` entry every pack accepts. */
export function validateProfileData(data: ParamData, issues: DataIssue[]): void {
  if (data.profile === undefined) return;
  const points = parseProfilePoints(data.profile);
  if (!points) {
    issues.push({
      level: 'error',
      path: 'data.profile',
      message: '需为至少 2 个 {t, f} 点的数组，t 在 [0,1]、f ≥ 0，且不能全为 0',
    });
    return;
  }
  const mean = profileMean(points);
  if (Math.abs(mean - 1) > 0.05) {
    issues.push({
      level: 'warn',
      path: 'data.profile',
      message: `曲线时间均值为 ${mean.toFixed(3)}（约定为 1）：到达率参数将不再等于窗口平均到达率`,
    });
  }
}

/**
 * Resolve a pack's `profile` parameter against its case data. Selecting
 * `custom` without a usable curve falls back to flat demand rather than
 * failing: a missing curve should cost fidelity, not the whole run.
 */
export function resolveProfile(id: string, data: ParamData): DemandProfile {
  if (id !== CUSTOM_PROFILE_ID) return demandProfile(id);
  const points = parseProfilePoints(data.profile);
  if (!points) return DEMAND_PROFILES[0];
  return { id: CUSTOM_PROFILE_ID, label: '实测曲线', points };
}

/** Shape factor at absolute time `t` for a run of length `horizon`. */
export function profileFactor(profile: DemandProfile, t: number, horizon: number): number {
  const frac = horizon > 0 ? Math.min(1, Math.max(0, t / horizon)) : 0;
  const xs = profile.points.map((p) => p.t);
  const ys = profile.points.map((p) => p.f);
  return tableLookup(xs, ys, frac);
}

/**
 * Non-homogeneous Poisson source.
 *
 * Per step we draw Poisson(lambda*dt) by Knuth's method: lambda*dt is well
 * under 1 at the step sizes we use, so this is both exact and cheap. Keeping
 * the draw inside the source (rather than a global clock) means a source can be
 * added or retuned mid-run without disturbing other random streams.
 */
export class PoissonSource {
  ratePerHour: number;
  profile: DemandProfile;
  horizon: number;
  private rng: Rng;
  generated = 0;

  constructor(ratePerHour: number, rng: Rng, profile = DEMAND_PROFILES[0], horizon = 3600) {
    this.ratePerHour = ratePerHour;
    this.rng = rng;
    this.profile = profile;
    this.horizon = horizon;
  }

  /** Current instantaneous rate, arrivals per hour. */
  rateAt(t: number): number {
    return this.ratePerHour * profileFactor(this.profile, t, this.horizon);
  }

  /** Arrival count in [t, t + dt). */
  sample(t: number, dt: number): number {
    const lambda = (this.rateAt(t) / 3600) * dt;
    if (lambda <= 0) return 0;
    if (lambda > 8) {
      // Normal approximation keeps the loop bounded if someone dials demand up.
      return Math.max(0, Math.round(this.rng.normal(lambda, Math.sqrt(lambda))));
    }
    const limit = Math.exp(-lambda);
    let p = 1;
    let k = 0;
    do {
      k++;
      p *= this.rng.next();
    } while (p > limit);
    const n = k - 1;
    this.generated += n;
    return n;
  }
}

/**
 * Origin-destination sampler. Rows are origins, columns destinations; values
 * are relative weights (counts work directly). Row totals drive origin choice,
 * which is how turning-movement counts and mall entry/exit surveys are given.
 */
export class OdMatrix {
  readonly labels: string[];
  readonly rows: number[][];
  private readonly rowTotals: number[];

  constructor(labels: string[], rows: number[][]) {
    this.labels = labels;
    this.rows = rows;
    this.rowTotals = rows.map((r) => r.reduce((a, b) => a + Math.max(0, b), 0));
  }

  /** Sample a destination index given an origin. */
  destinationFrom(origin: number, rng: Rng): number {
    const row = this.rows[origin];
    if (!row || this.rowTotals[origin] <= 0) return 0;
    return rng.weighted(row);
  }

  /** Sample an (origin, destination) pair. */
  sample(rng: Rng): [number, number] {
    const o = rng.weighted(this.rowTotals);
    return [o, this.destinationFrom(o, rng)];
  }

  get total(): number {
    return this.rowTotals.reduce((a, b) => a + b, 0);
  }

  /** Share of trips leaving each origin — handy for diagnostics. */
  originShares(): number[] {
    const total = this.total || 1;
    return this.rowTotals.map((v) => v / total);
  }
}

/**
 * Turning-movement counts -> OD rows for a 4-arm intersection.
 * `counts[arm] = [right, through, left]` in vehicles/hour, the exact shape of a
 * published turning-movement count (TMC) sheet.
 */
export function tmcToOd(counts: number[][]): OdMatrix {
  const labels = ['N', 'E', 'S', 'W'];
  const rows: number[][] = [];
  for (let arm = 0; arm < 4; arm++) {
    const row = [0, 0, 0, 0];
    const [right = 0, through = 0, left = 0] = counts[arm] ?? [];
    // Approach from arm N heads south: through -> opposite arm, etc.
    row[(arm + 3) % 4] = right;
    row[(arm + 2) % 4] = through;
    row[(arm + 1) % 4] = left;
    rows.push(row);
  }
  return new OdMatrix(labels, rows);
}
