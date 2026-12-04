/**
 * Scenario-agnostic data contracts.
 *
 * Everything the renderer and the UI know about a running simulation passes
 * through these shapes:
 *   - WorldDescriptor : static geometry, sent once after init
 *   - SnapshotData    : per-frame agent poses + raster fields + KPI scalars
 *   - ParamDef[]      : parameter schema, drives the auto-generated control panel
 *   - KpiDef[]        : KPI schema, drives charts, LOS bands and sweep ranking
 *
 * Keeping the contract narrow is what lets one renderer and one experiment
 * runner serve pedestrian, warehouse and road scenarios without branching.
 */

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** A z-stacked floor. Road/warehouse scenarios declare a single level. */
export interface LevelDescriptor {
  id: string;
  label: string;
  /** World-space elevation of the walking surface, metres. */
  z: number;
}

/** Extruded polygon: walls, racks, kerb islands, building footprints. */
export interface BlockShape {
  /** Flat [x0,y0, x1,y1, ...] ring, metres. */
  ring: number[];
  z: number;
  height: number;
  color: number;
  opacity?: number;
  role?: string;
}

/** Polyline ribbon: lanes, aisles, crosswalks, escalator runs, conveyors. */
export interface PathShape {
  id: string;
  /** Flat [x0,y0, x1,y1, ...] centreline, metres. */
  points: number[];
  z: number;
  width: number;
  color: number;
  /** Dash length in metres; 0 or undefined = solid. */
  dash?: number;
  role?: string;
}

/** Point marker: exits, pick stations, chargers, signal heads, detectors. */
export interface MarkerShape {
  id: string;
  x: number;
  y: number;
  z: number;
  kind: 'exit' | 'entry' | 'station' | 'charger' | 'signal' | 'portal' | 'label';
  label?: string;
  color: number;
  /** Radius / half-size in metres. */
  size: number;
}

/** Raster overlay (density, cumulative wait, conflict exposure). */
export interface FieldDescriptor {
  id: string;
  label: string;
  nx: number;
  ny: number;
  /** Cell size, metres. */
  cell: number;
  originX: number;
  originY: number;
  z: number;
  unit: string;
  /** Value mapped to the top of the colour ramp. */
  vmax: number;
  palette: 'density' | 'wait' | 'risk' | 'speed';
}

/** How to draw one class of moving entity. */
export interface AgentKindDescriptor {
  id: number;
  label: string;
  shape: 'person' | 'car' | 'truck' | 'bus' | 'bike' | 'amr' | 'amr-loaded' | 'forklift';
  /** [width, length, height] in metres. */
  size: [number, number, number];
  color: number;
  /** Upper bound on simultaneous instances; sizes the InstancedMesh. */
  capacity: number;
}

/**
 * A light whose state changes during the run: a traffic signal head, a
 * pedestrian signal, a status beacon. The world declares where it stands;
 * each snapshot carries one state byte per lamp, in the same order.
 */
export interface LampDescriptor {
  id: string;
  x: number;
  y: number;
  z: number;
  /** Direction the lamp faces, rad (same convention as agent headings). */
  heading: number;
  kind: 'vehicle-signal' | 'arrow-signal' | 'ped-signal' | 'beacon';
  /**
   * Optional strip on the ground lit with the lamp's state — the stop line a
   * signal controls. From the usual high camera a signal head is a few
   * pixels; the strip is what makes the phase readable.
   */
  span?: [number, number, number, number];
}

export const LampState = { Off: 0, Red: 1, Amber: 2, Green: 3 } as const;

export interface WorldDescriptor {
  scenarioId: string;
  bounds: Bounds;
  levels: LevelDescriptor[];
  blocks: BlockShape[];
  paths: PathShape[];
  markers: MarkerShape[];
  fields: FieldDescriptor[];
  agentKinds: AgentKindDescriptor[];
  /** Lights with per-frame state; see `SnapshotData.lamps`. */
  lamps?: LampDescriptor[];
  /** Free-form notes surfaced in the UI (data provenance, calibration source). */
  notes?: string[];
}

export const POSE_STRIDE = 5; // x, y, z, heading, speed
export const ATTR_STRIDE = 2; // kind, state

export interface SnapshotField {
  id: string;
  data: Float32Array;
}

export interface SimEvent {
  t: number;
  severity: 'info' | 'warn' | 'alert';
  text: string;
}

export interface SnapshotData {
  t: number;
  step: number;
  count: number;
  /** POSE_STRIDE floats per agent. */
  pose: Float32Array;
  /** ATTR_STRIDE bytes per agent. */
  attr: Uint8Array;
  /** Stable per-agent id, for trails and picking. */
  ids: Uint32Array;
  /** One `LampState` per entry of `WorldDescriptor.lamps`. */
  lamps?: Uint8Array;
  fields: SnapshotField[];
  kpis: Record<string, number>;
  events: SimEvent[];
}

/**
 * Structured scenario input that a slider cannot express: a turning-movement
 * table, a measured demand curve, a floor plan, a grid map. Always plain JSON,
 * so it survives the worker boundary, a case file and a CSV-less re-run intact.
 * It travels inside `ParamValues` under the `data` key, which keeps the
 * reproducibility contract unchanged: (scenario, values, seed) is still the
 * whole identity of a run.
 */
export type ParamData = { readonly [key: string]: unknown };

export type ParamValue = number | boolean | string | ParamData;
export type ParamValues = Record<string, ParamValue>;

/** Key under which case data rides in `ParamValues`. */
export const DATA_KEY = 'data';

export interface ParamDef {
  key: string;
  label: string;
  group: string;
  /** `data` is the structured payload slot: declared, never drawn as a control. */
  type: 'number' | 'bool' | 'enum' | 'data';
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: { value: string; label: string }[];
  help?: string;
  /** Exposed to the sweep/what-if runner. Numeric params default to true. */
  sweepable?: boolean;
  /**
   * Name of a case-data entry that replaces this control when present (a
   * per-arm turning table replaces the uniform left-turn share, a grid map
   * replaces the rack-block generator). The panel greys the control out rather
   * than letting it move without effect.
   */
  supersededBy?: string;
}

/** One KPI the scenario promises to report, with productisation metadata. */
export interface KpiDef {
  key: string;
  label: string;
  unit: string;
  /** 'lower' = smaller is better; drives sweep ranking and Pareto fronts. */
  better: 'lower' | 'higher' | 'none';
  /** Service-level thresholds, e.g. HCM control-delay LOS or Fruin LOS. */
  bands?: { max: number; label: string; color: number }[];
  decimals?: number;
  /** Show in the compact header strip. */
  headline?: boolean;
}

export interface Scenario {
  /** Native fixed integration step, seconds. */
  readonly dt: number;
  world(): WorldDescriptor;
  /** Advance exactly one native step. */
  step(): void;
  snapshot(): SnapshotData;
  /** Aggregate run result used by the experiment runner. */
  summary(): Record<string, number>;
}

/** Provenance of a data-driven case; shown in the UI and kept in exports. */
export interface CaseMeta {
  /** Who published the data and which record it is. */
  source: string;
  /** Licence under which the source data was published. */
  license: string;
  url?: string;
  /** Date the data was retrieved, ISO yyyy-mm-dd. */
  retrieved?: string;
  /** How raw records became parameters: window, aggregation, exclusions. */
  derivation?: string;
  /** What is measured and what is assumed; read before quoting a result. */
  caveats?: string[];
}

export interface ScenarioPreset {
  id: string;
  label: string;
  note?: string;
  values: ParamValues;
  /** 'data' presets are built from a case file with real-world provenance. */
  kind?: 'synthetic' | 'data';
  meta?: CaseMeta;
  /** Reference measurements carried by the case, for side-by-side reading. */
  observed?: Record<string, number>;
}

/** One problem found while checking a case file or a data payload. */
export interface DataIssue {
  level: 'error' | 'warn';
  path: string;
  message: string;
}

export interface ScenarioModule {
  id: string;
  name: string;
  blurb: string;
  /** Recommended simulated horizon for a batch run, seconds. */
  horizon: number;
  params: ParamDef[];
  defaults: ParamValues;
  kpis: KpiDef[];
  presets: ScenarioPreset[];
  create(values: ParamValues, seed: number): Scenario;
  /**
   * Check a case-data payload before it reaches the model. Packs that accept
   * structured data implement this; errors block the import, warnings do not.
   */
  validateData?(data: ParamData): DataIssue[];
  /** One short line per data entry present, for the dataset panel. */
  describeData?(data: ParamData): string[];
}

/** Read helpers that keep scenario code free of casts. */
export function num(v: ParamValues, key: string, fallback = 0): number {
  const raw = v[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

export function bool(v: ParamValues, key: string, fallback = false): boolean {
  const raw = v[key];
  return typeof raw === 'boolean' ? raw : fallback;
}

export function str(v: ParamValues, key: string, fallback = ''): string {
  const raw = v[key];
  return typeof raw === 'string' ? raw : fallback;
}

/** The case-data payload carried by a parameter set; empty when there is none. */
export function dataOf(v: ParamValues): ParamData {
  const raw = v[DATA_KEY];
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as ParamData) : {};
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** The declared slot for case data; every pack that accepts data adds this. */
export const DATA_PARAM: ParamDef = {
  key: DATA_KEY,
  label: '案例数据',
  group: '数据',
  type: 'data',
  sweepable: false,
};
