import {
  DATA_PARAM,
  type DataIssue,
  type KpiDef,
  type ParamData,
  type ParamDef,
  type ParamValues,
  type Scenario,
  type ScenarioModule,
  type SnapshotData,
  type WorldDescriptor,
  bool,
  dataOf,
  isFiniteNumber,
  isPlainObject,
  num,
  str,
} from '../../core/types';
import { Rng } from '../../core/rng';
import { round } from '../../core/math';
import { Histogram, RateMeter, TimeAverage, Welford, bandOf } from '../../core/metrics';
import { PROFILE_OPTIONS, PoissonSource, resolveProfile, validateProfileData } from '../../core/demand';
import { FieldAccumulator } from '../../core/field-accumulator';
import { SnapshotBuilder } from '../../core/snapshot';
import { LaneOccupancy } from '../../models/lane-network';
import {
  CRITICAL_GAP,
  DEFAULT_IDM,
  HCM_LOS_BANDS,
  VEHICLE_CLASSES,
  VehClass,
  VehState,
  VehicleStore,
  type IdmParams,
  type VehClassValue,
  co2RatePerSecond,
  gapAccepted,
  idmAccel,
  timeToCollision,
  websterDelay,
} from '../../models/vehicle';
import {
  ActuatedController,
  FixedTimeController,
  MaxPressureController,
  type DetectorReading,
  type Phase,
  type SignalController,
  SignalState,
  websterCycle,
  websterSplits,
} from '../../models/signal';
import {
  PED_GROUP,
  SIGNAL_GROUP_COUNT,
  VEH_GROUP,
  buildIntersection,
  movementsForLane,
  type IntersectionGeometry,
} from './geometry';

/** Agent kinds in the snapshot stream. */
const KIND_CAR = 0;
const KIND_TRUCK = 1;
const KIND_BUS = 2;
const KIND_PED = 3;

const SAT_FLOW_PER_LANE = 1800 / 3600; // veh/s, HCM base saturation flow
/**
 * Saturation flow the *simulated* queue actually discharges at over a typical
 * green, veh/s. IDM vehicles leaving a standing queue average ~2.25 s headway
 * (they only reach the 2.0 s steady-state headway after six or seven
 * vehicles), so plans are timed against this, while the analytic Webster
 * cross-check keeps the HCM figure — the gap between the two is the point of
 * reporting both.
 */
const DISCHARGE_FLOW_PER_LANE = 1600 / 3600;
/** Longest cycle the automatic timing will produce, s. */
const MAX_CYCLE = 150;
const FIELD_CELL = 2;
const PED_WIDTH = 0.45;

const ARM_KEYS = ['N', 'E', 'S', 'W'] as const;
/** Order of the per-movement entry queues. */
const MOVEMENTS: readonly Movement[] = ['L', 'T', 'R'];
/** Arrivals held outside one entry before further ones are turned away. */
const ENTRY_QUEUE_CAP = 600;

/**
 * Case data accepted by this pack (all entries optional):
 *
 *   turns   { N: {L, T, R}, E: ..., S: ..., W: ... }
 *           Turning movements per approach, in any consistent unit — only the
 *           ratios within an approach are used; the approach totals stay on
 *           the volN/volE/volS/volW parameters so they remain sweepable.
 *           Replaces the uniform leftShare / rightShare.
 *   peds    { N, E, S, W }  pedestrians per hour on the crosswalk across that
 *           arm (both directions). Replaces the uniform pedRate.
 *   lanes   { N, E, S, W }  approach lanes per arm. Replaces `lanes`.
 *   profile [{t, f}]        measured demand curve, used when profile = custom.
 *
 * Arm N is the approach whose traffic arrives from the north (southbound) —
 * the convention of a turning-movement count sheet.
 */
interface ArmShares {
  left: number;
  right: number;
}

function armRecord(raw: unknown): (number | undefined)[] | null {
  if (!isPlainObject(raw)) return null;
  return ARM_KEYS.map((k) => (isFiniteNumber(raw[k]) ? (raw[k] as number) : undefined));
}

function parseTurns(raw: unknown): (ArmShares | undefined)[] | null {
  if (!isPlainObject(raw)) return null;
  return ARM_KEYS.map((k) => {
    const row = raw[k];
    if (!isPlainObject(row)) return undefined;
    const l = isFiniteNumber(row.L) ? Math.max(0, row.L) : 0;
    const t = isFiniteNumber(row.T) ? Math.max(0, row.T) : 0;
    const r = isFiniteNumber(row.R) ? Math.max(0, row.R) : 0;
    const total = l + t + r;
    return total > 0 ? { left: l / total, right: r / total } : undefined;
  });
}

function validateIntersectionData(data: ParamData): DataIssue[] {
  const issues: DataIssue[] = [];
  const known = new Set(['turns', 'peds', 'lanes', 'profile']);
  for (const key of Object.keys(data)) {
    if (!known.has(key)) issues.push({ level: 'warn', path: `data.${key}`, message: '交叉口场景不识别该数据项，已忽略' });
  }
  if (data.turns !== undefined) {
    if (!isPlainObject(data.turns)) {
      issues.push({ level: 'error', path: 'data.turns', message: '应为 { N: {L,T,R}, E: ..., S: ..., W: ... }' });
    } else {
      for (const arm of ARM_KEYS) {
        const row = data.turns[arm];
        if (row === undefined) {
          issues.push({ level: 'warn', path: `data.turns.${arm}`, message: '缺少该进口，将回退到统一的左/右转比例' });
          continue;
        }
        if (!isPlainObject(row)) {
          issues.push({ level: 'error', path: `data.turns.${arm}`, message: '应为 {L, T, R} 三个非负数' });
          continue;
        }
        for (const mv of ['L', 'T', 'R']) {
          const v = row[mv];
          if (v !== undefined && (!isFiniteNumber(v) || v < 0)) {
            issues.push({ level: 'error', path: `data.turns.${arm}.${mv}`, message: '应为非负数' });
          }
        }
        if (['L', 'T', 'R'].every((mv) => !isFiniteNumber(row[mv]) || (row[mv] as number) <= 0)) {
          issues.push({ level: 'warn', path: `data.turns.${arm}`, message: '三个转向量都为 0，将回退到统一比例' });
        }
      }
    }
  }
  for (const key of ['peds', 'lanes'] as const) {
    const raw = data[key];
    if (raw === undefined) continue;
    if (!isPlainObject(raw)) {
      issues.push({ level: 'error', path: `data.${key}`, message: '应为 { N, E, S, W } 四个数' });
      continue;
    }
    for (const arm of ARM_KEYS) {
      const v = raw[arm];
      if (v === undefined) continue;
      const bad = key === 'lanes' ? !isFiniteNumber(v) || v < 1 || v > 6 : !isFiniteNumber(v) || v < 0;
      if (bad) {
        issues.push({
          level: 'error',
          path: `data.${key}.${arm}`,
          message: key === 'lanes' ? '车道数应在 1–6 之间' : '行人量应为非负数（人/小时）',
        });
      }
    }
  }
  validateProfileData(data, issues);
  return issues;
}

function describeIntersectionData(data: ParamData): string[] {
  const out: string[] = [];
  if (isPlainObject(data.turns)) out.push('分进口转向量表（取代统一左/右转比例）');
  if (isPlainObject(data.peds)) out.push('分横道行人量（取代统一过街行人量）');
  if (isPlainObject(data.lanes)) out.push('分进口车道数（取代统一车道数）');
  if (Array.isArray(data.profile)) out.push(`实测需求曲线（${data.profile.length} 个采样点）`);
  return out;
}

interface PedAgent {
  id: number;
  crossing: number;
  /** +1 = from endpoint A to B, -1 = reverse. */
  dir: 1 | -1;
  /** Arc position along the crosswalk, m. */
  s: number;
  lateral: number;
  v: number;
  /** 0 = waiting at kerb, 1 = crossing, 2 = clearing on red. */
  state: 0 | 1 | 2;
  arriveT: number;
  waited: number;
}

export class IntersectionScenario implements Scenario {
  readonly dt = 0.1;
  private t = 0;
  private stepIndex = 0;
  private readonly rng: Rng;
  private readonly geo: IntersectionGeometry;
  private readonly veh = new VehicleStore(2048);
  private readonly occ: LaneOccupancy;
  private readonly controller: SignalController;
  private readonly phases: Phase[];
  private readonly sources: PoissonSource[] = [];
  private readonly pedSources: PoissonSource[] = [];
  private readonly builder = new SnapshotBuilder(2048);
  private readonly delayField: FieldAccumulator;
  private readonly riskField: FieldAccumulator;
  private readonly values: ParamValues;

  // Behaviour parameters.
  private readonly idm: IdmParams;
  private readonly rtor: boolean;
  private readonly protectedLeft: boolean;
  private readonly truckShare: number;
  private readonly busShare: number;
  /** Turning shares per arm: from the case's turning table, else uniform. */
  private readonly shares: ArmShares[];
  private readonly dataNotes: string[] = [];
  /**
   * Design-flow multiplier for signal timing. With a measured demand curve the
   * plan is timed for the peak interval, not the window mean — the HCM
   * peak-hour-factor convention (design flow = volume / PHF). Synthetic
   * profiles keep the base rate as the design flow.
   */
  private designFactor = 1;
  private readonly warmup: number;
  private readonly horizon: number;
  private readonly criticalGapLeft: number;
  private readonly pedSpeedMean: number;

  // Routing index: approach lane -> movement -> connector lane.
  private readonly connectorOf = new Map<string, number>();
  private readonly laneMovements: Movement[][] = [];

  // Pedestrians.
  private peds: PedAgent[] = [];
  private nextPedId = 1;

  // Detector state.
  private readonly lastCrossing = new Float64Array(SIGNAL_GROUP_COUNT).fill(-1e9);
  private readonly pedCall = new Uint8Array(SIGNAL_GROUP_COUNT);

  // Metrics.
  private readonly delay = new Welford();
  private readonly delayHist = new Histogram(0, 240, 48);
  private readonly delayByArm = [new Welford(), new Welford(), new Welford(), new Welford()];
  private readonly queueHist = [
    new Histogram(0, 200, 40),
    new Histogram(0, 200, 40),
    new Histogram(0, 200, 40),
    new Histogram(0, 200, 40),
  ];
  private readonly queueNow = [0, 0, 0, 0];
  private readonly throughput = new RateMeter(180);
  private readonly pedThroughput = new RateMeter(180);
  private readonly pedDelay = new Welford();
  private readonly stopsPerVeh = new Welford();
  private readonly travelTime = new Welford();
  private readonly inSystem = new TimeAverage();
  private conflictEvents = 0;
  private minTtcSeen = Infinity;
  private co2Total = 0;
  private deniedEntry = 0;
  private departed = 0;
  private lastQueueSampleT = -1;
  private conflictCooldown = new Map<number, number>();
  private readonly pendingRemoval: number[] = [];
  private readonly volumes: number[];
  /** [arm][L, T, R] arrival times of vehicles waiting to enter the approach. */
  private readonly entryQueue: number[][][] = [0, 1, 2, 3].map(() => [[], [], []]);

  constructor(values: ParamValues, seed: number) {
    this.values = values;
    this.rng = new Rng(seed);
    this.protectedLeft = bool(values, 'protectedLeft', true);
    this.rtor = bool(values, 'rightTurnOnRed', true);
    const data = dataOf(values);
    const lanes = Math.round(num(values, 'lanes', 3));
    const lanesByArm = armRecord(data.lanes);
    if (lanesByArm) this.dataNotes.push('车道数按案例数据分进口设置');
    this.geo = buildIntersection({
      lanesPerApproach: lanes,
      lanesByArm: lanesByArm ?? undefined,
      laneWidth: num(values, 'laneWidth', 3.3),
      approachLength: num(values, 'approachLength', 140),
      crosswalkWidth: 4,
      speedLimit: num(values, 'speedLimit', 50) / 3.6,
      protectedLeft: this.protectedLeft,
    });
    this.occ = new LaneOccupancy(this.geo.net.lanes.length);
    this.idm = {
      ...DEFAULT_IDM,
      v0: num(values, 'speedLimit', 50) / 3.6,
      T: num(values, 'idmT', 1.2),
      a: num(values, 'idmA', 1.4),
      b: num(values, 'idmB', 2.0),
      s0: num(values, 'idmS0', 2.0),
    };
    this.truckShare = num(values, 'truckShare', 4) / 100;
    this.busShare = num(values, 'busShare', 2) / 100;
    const uniform: ArmShares = {
      left: num(values, 'leftShare', 18) / 100,
      right: num(values, 'rightShare', 14) / 100,
    };
    const turns = parseTurns(data.turns);
    this.shares = [0, 1, 2, 3].map((a) => turns?.[a] ?? uniform);
    if (turns) this.dataNotes.push('转向比例按案例数据的分进口转向量表（TMC）设置');
    this.warmup = num(values, 'warmup', 300);
    this.horizon = num(values, 'horizon', 3600);
    this.criticalGapLeft = num(values, 'criticalGapLeft', CRITICAL_GAP.majorLeft);
    this.pedSpeedMean = num(values, 'pedSpeed', 1.25);

    this.volumes = [
      num(values, 'volN', 900),
      num(values, 'volE', 650),
      num(values, 'volS', 900),
      num(values, 'volW', 650),
    ];
    const profile = resolveProfile(str(values, 'profile', 'flat'), data);
    if (profile.id === 'custom') {
      this.designFactor = Math.min(1.5, Math.max(1, ...profile.points.map((p) => p.f)));
      this.dataNotes.push(
        `需求时变曲线为案例数据中的实测曲线（时间均值归一为 1）；信号按峰值时段流率配时（设计系数 ${this.designFactor.toFixed(2)}，相当于 PHF ${(1 / this.designFactor).toFixed(2)}）`,
      );
    }
    const pedByArm = armRecord(data.peds);
    if (pedByArm) this.dataNotes.push('过街行人量按案例数据分横道设置');
    for (let a = 0; a < 4; a++) {
      this.sources.push(new PoissonSource(this.volumes[a], this.rng.fork(100 + a), profile, this.horizon));
      this.pedSources.push(
        new PoissonSource(
          Math.max(0, pedByArm?.[a] ?? num(values, 'pedRate', 300)),
          this.rng.fork(200 + a),
          profile,
          this.horizon,
        ),
      );
    }

    // Route index and conflict priorities.
    for (let a = 0; a < 4; a++) {
      const n = this.geo.approaches[a].length;
      for (let i = 0; i < n; i++) {
        const laneId = this.geo.approaches[a][i];
        this.laneMovements[laneId] = movementsForLane(i, n) as Movement[];
      }
    }
    for (const c of this.geo.connectors) {
      const from = this.geo.net.lane(c.laneId).prev[0];
      this.connectorOf.set(`${from}:${c.movement}`, c.laneId);
    }
    this.applyConflictPriorities();

    this.phases = this.buildPhases();
    const control = str(values, 'control', 'fixed');
    if (control === 'actuated') {
      this.controller = new ActuatedController(this.phases, SIGNAL_GROUP_COUNT, num(values, 'gapOut', 3));
    } else if (control === 'maxpressure') {
      this.controller = new MaxPressureController(this.phases, SIGNAL_GROUP_COUNT, 1);
    } else {
      this.controller = new FixedTimeController(this.phases, SIGNAL_GROUP_COUNT);
    }

    const b = this.geo.bounds;
    const nx = Math.ceil((b.maxX - b.minX) / FIELD_CELL);
    const ny = Math.ceil((b.maxY - b.minY) / FIELD_CELL);
    this.delayField = new FieldAccumulator(nx, ny, FIELD_CELL, b.minX, b.minY);
    this.riskField = new FieldAccumulator(nx, ny, FIELD_CELL, b.minX, b.minY);
  }

  // ---------------------------------------------------------------- signals
  /**
   * Phase structure. With protected lefts this is the familiar 4-phase plan;
   * with permissive lefts it collapses to 2 phases and the left turns find
   * gaps instead. Pedestrian groups run concurrently with the parallel
   * vehicle phase, which is how a standard two-stage crossing works.
   */
  private buildPhases(): Phase[] {
    const yellow = num(this.values, 'yellow', 3);
    const allRed = num(this.values, 'allRed', 2);
    const minGreen = num(this.values, 'minGreen', 8);
    const groups: number[][] = this.protectedLeft
      ? [
          [VEH_GROUP(0, false), VEH_GROUP(2, false), PED_GROUP(1), PED_GROUP(3)],
          [VEH_GROUP(0, true), VEH_GROUP(2, true)],
          [VEH_GROUP(1, false), VEH_GROUP(3, false), PED_GROUP(0), PED_GROUP(2)],
          [VEH_GROUP(1, true), VEH_GROUP(3, true)],
        ]
      : [
          [VEH_GROUP(0, false), VEH_GROUP(2, false), PED_GROUP(1), PED_GROUP(3)],
          [VEH_GROUP(1, false), VEH_GROUP(3, false), PED_GROUP(0), PED_GROUP(2)],
        ];

    const ratios = this.criticalRatios(groups);
    const lostTime = groups.length * (yellow + allRed);
    const mode = str(this.values, 'cycleMode', 'webster');
    const cycle =
      mode === 'manual' ? num(this.values, 'cycleLength', 90) : websterCycle(lostTime, ratios);
    const splits = websterSplits(cycle, lostTime, ratios);
    // Minimum pedestrian green: crossing length / walking speed + start-up.
    const pedMin = Math.max(
      minGreen,
      this.geo.crosswalks[0].length / Math.max(0.8, num(this.values, 'pedSpeed', 1.25)) + 5,
    );
    const mins = groups.map((g) => (g.some((x) => x >= 8) ? pedMin : minGreen));
    let greens = splits.map((split, i) => Math.max(mins[i], Math.round(split)));
    if (mode !== 'manual') {
      // Two corrections to the textbook split, both found by loading measured
      // turning counts onto a four-lane junction:
      //
      // 1. A pedestrian minimum stretches the cycle beyond the Webster
      //    optimum. Phases not bound by a minimum must grow with it, or their
      //    share of the cycle — and their capacity — quietly shrinks.
      // 2. Webster treats displayed green as effective green. The simulated
      //    queue does not: the first vehicles discharge at ~3 s headways and
      //    nobody enters on yellow from a standing start, so a phase needs
      //    about START_LOSS seconds before it serves at saturation flow. On a
      //    9 s protected left that is the difference between 5 vehicles per
      //    cycle on paper and 3 in the model.
      //
      // Grow every phase until its critical movement fits at the target
      // degree of saturation, at the cycle length that actually results.
      const TARGET_X = 0.85;
      const START_LOSS = 3;
      for (let iter = 0; iter < 60; iter++) {
        const cycleNow = lostTime + greens.reduce((a, b) => a + b, 0);
        const next = greens.map((g, i) =>
          ratios[i] > 0 ? Math.min(90, Math.max(g, START_LOSS + (ratios[i] * cycleNow) / TARGET_X)) : g,
        );
        const moved = next.some((g, i) => g - greens[i] > 0.05);
        greens = next;
        if (!moved) break;
      }
      // Over-saturated demand has no finite answer; hold the cycle at a
      // practical maximum and shrink the discretionary green proportionally.
      const total = lostTime + greens.reduce((a, b) => a + b, 0);
      if (total > MAX_CYCLE) {
        const minSum = mins.reduce((a, b) => a + b, 0);
        const scale = Math.max(0, (MAX_CYCLE - lostTime - minSum) / Math.max(1e-6, total - lostTime - minSum));
        greens = greens.map((g, i) => mins[i] + (g - mins[i]) * scale);
      }
      greens = greens.map((g) => Math.ceil(g - 1e-6));
    }
    return groups.map((g, i) => {
      const servesPed = g.some((x) => x >= 8);
      const green = greens[i];
      return {
        id: i,
        label: `P${i + 1}`,
        groups: g,
        green,
        minGreen: servesPed ? pedMin : minGreen,
        maxGreen: Math.max(green, Math.round(green * 2.0)),
        yellow,
        allRed,
      };
    });
  }

  /**
   * Critical flow ratio (v/s) per phase, from the demand parameters.
   *
   * Flows are per *lane group*, not per movement: a shared through+right lane
   * carries both, and drivers balance across the lanes of a group, so the
   * critical lane of the through phase sees (through + right) / lanes — rating
   * it on the through volume alone undersizes the phase by the right-turn share.
   */
  private criticalRatios(groups: number[][]): number[] {
    const groupFlow = (arm: number, leftGroup: boolean): number => {
      const lanes = this.geo.approaches[arm].length;
      const { left } = this.shares[arm];
      const volume = (this.volumes[arm] * this.designFactor) / 3600;
      const serving = (wanted: Movement[]): number =>
        Math.max(
          1,
          this.geo.approaches[arm].filter((_, i) =>
            movementsForLane(i, lanes).some((mv) => wanted.includes(mv as Movement)),
          ).length,
        );
      if (leftGroup) return (volume * left) / serving(['L']);
      // Permissive lefts discharge with the through phase, from every lane.
      if (!this.protectedLeft) return volume / lanes;
      return (volume * (1 - left)) / serving(['T', 'R']);
    };
    return groups.map((g) => {
      let crit = 0;
      for (const grp of g) {
        if (grp >= 8) continue;
        crit = Math.max(crit, groupFlow(Math.floor(grp / 2), grp % 2 === 1) / DISCHARGE_FLOW_PER_LANE);
      }
      return crit;
    });
  }

  private applyConflictPriorities(): void {
    const net = this.geo.net;
    for (const lane of net.lanes) {
      if (lane.role !== 'connector' && lane.role !== 'crosswalk') continue;
      for (const c of lane.conflicts) {
        const other = net.lane(c.lane);
        if (lane.role === 'crosswalk') {
          c.priority = 2; // pedestrians in the crossing have right of way
          continue;
        }
        if (other.role === 'crosswalk') {
          c.priority = 0; // turning/through vehicles yield to pedestrians
          continue;
        }
        if (!this.protectedLeft && lane.movement === 'L' && other.movement === 'T') {
          c.priority = 0; // permissive left yields to opposing through
        } else if (!this.protectedLeft && lane.movement === 'T' && other.movement === 'L') {
          c.priority = 2;
        } else if (lane.movement === 'R' && other.movement === 'T') {
          c.priority = 0; // right turn merging across a through path
        } else {
          c.priority = 1; // signal-separated: first-come safety net
        }
      }
    }
  }

  private detectorReadings(): DetectorReading[] {
    const readings: DetectorReading[] = [];
    for (let g = 0; g < SIGNAL_GROUP_COUNT; g++) {
      if (g >= 8) {
        const arm = g - 8;
        const waiting = this.peds.filter((p) => p.crossing === arm && p.state === 0).length;
        readings.push({
          queue: waiting,
          downstream: 0,
          headway: waiting > 0 ? 0 : Infinity,
          demand: waiting > 0 || this.pedCall[g] === 1,
        });
        continue;
      }
      const arm = Math.floor(g / 2);
      const isLeft = g % 2 === 1;
      let queue = 0;
      let downstream = 0;
      for (let i = 0; i < this.geo.approaches[arm].length; i++) {
        const laneId = this.geo.approaches[arm][i];
        const movements = this.laneMovements[laneId] ?? [];
        const serves = this.protectedLeft
          ? isLeft
            ? movements.includes('L')
            : movements.includes('T') || movements.includes('R')
          : !isLeft;
        if (!serves) continue;
        const lane = this.geo.net.lane(laneId);
        for (const i2 of this.occ.lanes[laneId]) {
          if (this.veh.v[i2] < 2 && lane.length - this.veh.s[i2] < 80) queue++;
        }
      }
      // Downstream occupancy on the receiving exit lanes (max-pressure term).
      const targetArm = isLeft ? (arm + 1) % 4 : (arm + 2) % 4;
      for (const exitLane of this.geo.exits[targetArm]) {
        for (const i2 of this.occ.lanes[exitLane]) {
          if (this.veh.s[i2] < 60 && this.veh.v[i2] < 4) downstream++;
        }
      }
      readings.push({
        queue,
        downstream,
        headway: this.t - this.lastCrossing[g],
        demand: queue > 0,
      });
    }
    return readings;
  }

  // ------------------------------------------------------------------ demand
  /**
   * Vehicle arrivals, through a vertical queue at each entry.
   *
   * An arrival that finds the first metres of its lane occupied waits outside
   * the modelled approach and enters as soon as there is room, keeping its
   * original arrival time — so the wait shows up in its delay and every
   * arrival is eventually served. Dropping such arrivals (as this used to)
   * loses 3–5 % of demand even in free flow, simply because two Poisson
   * arrivals can fall within one car length of each other, and it hides delay
   * exactly when the junction is saturated.
   */
  private spawnVehicles(): void {
    for (let a = 0; a < 4; a++) {
      const lanes = this.geo.approaches[a].length;
      const { left, right } = this.shares[a];
      const n = this.sources[a].sample(this.t, this.dt);
      for (let k = 0; k < n; k++) {
        const r = this.rng.next();
        const queue = this.entryQueue[a][r < left ? 0 : r < left + right ? 2 : 1];
        // Bounded: beyond this the run is so far over capacity that the
        // backlog itself is the finding.
        if (queue.length < ENTRY_QUEUE_CAP) queue.push(this.t);
        else this.deniedEntry++;
      }
      for (let m = 0; m < 3; m++) {
        const queue = this.entryQueue[a][m];
        const mv = MOVEMENTS[m];
        while (queue.length > 0) {
          // Lane choice: shortest queue among lanes serving the movement that
          // have room at the entry point.
          let bestLane = -1;
          let bestCount = Infinity;
          let served = false;
          for (let i = 0; i < lanes; i++) {
            const laneId = this.geo.approaches[a][i];
            if (!(this.laneMovements[laneId] ?? []).includes(mv)) continue;
            served = true;
            const back = this.occ.back(laneId);
            if (back >= 0 && this.veh.s[back] < this.veh.length[back] + this.idm.s0 + 1) continue;
            const c = this.occ.count(laneId);
            if (c < bestCount) {
              bestCount = c;
              bestLane = laneId;
            }
          }
          if (!served) {
            queue.length = 0; // no lane serves this movement on this arm
            break;
          }
          if (bestLane < 0) break; // entry blocked; try again next step
          const connector = this.connectorOf.get(`${bestLane}:${mv}`);
          const arrivedT = queue.shift() as number;
          if (connector === undefined) continue;
          const exitLane = this.geo.net.lane(connector).next[0];
          const roll = this.rng.next();
          const cls =
            roll < this.truckShare
              ? VehClass.Truck
              : roll < this.truckShare + this.busShare
                ? VehClass.Bus
                : VehClass.Car;
          const spec = VEHICLE_CLASSES[cls];
          const v0 = this.rng.normalClamped(this.idm.v0 * spec.speedFactor, this.idm.v0 * 0.12, 3, 40);
          const back = this.occ.back(bestLane);
          const entrySpeed = back >= 0 ? Math.min(v0, this.veh.v[back]) : v0;
          const idx = this.veh.spawn([bestLane, connector, exitLane], spec, v0, entrySpeed, arrivedT, a);
          // Keep the occupancy list live: two arrivals in one step must still
          // see each other, otherwise vehicles can be stacked at the entry.
          this.occ.lanes[bestLane].push(idx);
        }
      }
    }
  }

  private spawnPeds(): void {
    for (let a = 0; a < 4; a++) {
      const n = this.pedSources[a].sample(this.t, this.dt);
      for (let k = 0; k < n; k++) {
        const dir: 1 | -1 = this.rng.bool() ? 1 : -1;
        this.peds.push({
          id: this.nextPedId++,
          crossing: a,
          dir,
          s: dir === 1 ? 0 : this.geo.crosswalks[a].length,
          lateral: this.rng.range(-1.4, 1.4),
          v: this.rng.normalClamped(this.pedSpeedMean, 0.2, 0.7, 2),
          state: 0,
          arriveT: this.t,
          waited: 0,
        });
        this.pedCall[PED_GROUP(a)] = 1;
      }
    }
  }

  // --------------------------------------------------------------- stepping
  step(): void {
    this.occ.rebuild(this.veh.count, this.veh.lane, this.veh.s);
    this.controller.update(this.dt, this.detectorReadings());
    this.spawnVehicles();
    this.spawnPeds();
    this.updatePeds();
    this.updateVehicles();
    this.sampleMetrics();
    this.t += this.dt;
    this.stepIndex++;
  }

  private collecting(): boolean {
    return this.t >= this.warmup;
  }

  private updateVehicles(): void {
    const net = this.geo.net;
    const pose: [number, number, number] = [0, 0, 0];
    for (let i = this.veh.count - 1; i >= 0; i--) {
      const laneId = this.veh.lane[i];
      const lane = net.lane(laneId);
      const v = this.veh.v[i];
      const s = this.veh.s[i];

      // --- leader on this lane, then look ahead down the route -------------
      let gap = Infinity;
      let dv = 0;
      const leader = this.occ.leaderOf(laneId, i);
      if (leader >= 0) {
        gap = this.veh.s[leader] - this.veh.length[leader] - s;
        dv = v - this.veh.v[leader];
      } else {
        let remaining = lane.length - s;
        const route = this.veh.routes[i];
        for (let k = this.veh.routeStep[i] + 1; k < route.length; k++) {
          const ahead = route[k];
          const front = this.occ.back(ahead); // rear-most vehicle on that lane
          if (front >= 0) {
            gap = remaining + this.veh.s[front] - this.veh.length[front];
            dv = v - this.veh.v[front];
            break;
          }
          remaining += net.lane(ahead).length;
          if (remaining > 120) break;
        }
      }

      let state: number = leader >= 0 && gap < v * 2 + 6 ? VehState.Follow : VehState.Cruise;

      // --- hard stop points: signal, conflicts, crosswalks, box blocking ---
      let stopGap = Infinity;
      const brakeDist = (v * v) / (2 * 3.0) + v * 1.0;

      if (lane.role === 'approach') {
        const route = this.veh.routes[i];
        const connId = route[this.veh.routeStep[i] + 1];
        if (connId !== undefined) {
          const conn = net.lane(connId);
          const sig = this.controller.state(conn.signalGroup);
          const distToStop = lane.length - s;
          let mustStop = false;
          if (sig === SignalState.Red) {
            mustStop = true;
            if (this.rtor && conn.movement === 'R') {
              // Right turn on red: permitted after yielding, handled by the
              // conflict logic below, so do not hold at the stop line.
              mustStop = !this.conflictBlocked(i, connId, 0, true);
            }
          } else if (sig === SignalState.Yellow) {
            // Dilemma zone: stop only if it can be done comfortably.
            mustStop = distToStop > brakeDist;
          }
          if (!mustStop && sig !== SignalState.Red) {
            // Do not block the box: require space on the receiving exit lane.
            const exitId = conn.next[0];
            if (exitId !== undefined) {
              const rear = this.occ.back(exitId);
              // Spillback only: the receiving lane's last vehicle is still in
              // the mouth of the exit *and* barely moving. A vehicle that has
              // just turned in and is pulling away is ordinary discharge —
              // holding its follower at the stop line for it (as this did)
              // cut turning saturation flow roughly in half.
              if (
                rear >= 0 &&
                this.veh.s[rear] < this.veh.length[rear] + this.idm.s0 + 1.5 &&
                this.veh.v[rear] < 2
              ) {
                mustStop = true;
              }
            }
          }
          if (mustStop) {
            stopGap = Math.min(stopGap, Math.max(0, distToStop - 0.5));
            state = VehState.Queued;
          }
        }
      } else if (lane.role === 'connector') {
        const blockDist = this.conflictDistance(i, laneId);
        if (blockDist !== null) {
          stopGap = Math.min(stopGap, blockDist);
          state = VehState.Yielding;
        } else {
          state = VehState.Clearing;
        }
      }

      // --- acceleration: most restrictive of free / leader / stop point ----
      const p: IdmParams = { ...this.idm, v0: this.veh.v0[i], a: this.idm.a * this.veh.accelScale[i] };
      let acc = idmAccel(v, gap, dv, p);
      if (Number.isFinite(stopGap)) {
        acc = Math.min(acc, idmAccel(v, Math.max(0.1, stopGap), v, p));
      }
      this.veh.acc[i] = acc;

      // --- integrate (ballistic, clamped at zero speed) --------------------
      const nextV = Math.max(0, v + acc * this.dt);
      const ds = Math.max(0, ((v + nextV) / 2) * this.dt);
      this.veh.v[i] = nextV;
      this.veh.s[i] = s + ds;
      this.veh.odometer[i] += ds;
      this.veh.state[i] = state;
      if (nextV < 0.3) {
        if (this.veh.stoppedTime[i] === 0) this.veh.stops[i]++;
        this.veh.stoppedTime[i] += this.dt;
        if (this.collecting()) {
          net.pose(laneId, this.veh.s[i], pose);
          this.delayField.accumulate(pose[0], pose[1], this.dt);
        }
      } else if (nextV > 1.0) {
        this.veh.stoppedTime[i] = 0;
      }
      if (this.collecting()) {
        const pce = VEHICLE_CLASSES[this.veh.cls[i] as VehClassValue].pce;
        this.co2Total += co2RatePerSecond(nextV, acc, pce) * this.dt;
      }

      // --- lane / route progression ---------------------------------------
      if (this.veh.s[i] >= lane.length) {
        const route = this.veh.routes[i];
        const nextStep = this.veh.routeStep[i] + 1;
        if (nextStep >= route.length) {
          this.recordDeparture(i);
          this.pendingRemoval.push(i);
          continue;
        }
        this.veh.s[i] -= lane.length;
        this.veh.routeStep[i] = nextStep;
        this.veh.lane[i] = route[nextStep];
        const entered = net.lane(route[nextStep]);
        if (entered.role === 'connector' && entered.signalGroup >= 0) {
          this.lastCrossing[entered.signalGroup] = this.t;
        }
      }
    }

    // Removal is deferred to the end of the sweep: the store swap-removes, so
    // deleting mid-loop would leave the occupancy lists pointing at the wrong
    // vehicle and corrupt leader lookups for anyone not yet stepped.
    if (this.pendingRemoval.length > 0) {
      this.pendingRemoval.sort((a, b) => b - a);
      for (const idx of this.pendingRemoval) this.veh.remove(idx);
      this.pendingRemoval.length = 0;
    }
  }

  /**
   * Distance at which vehicle `i` on connector `laneId` must stop to respect a
   * conflicting movement, or null when it may proceed. Combines signal-free
   * right of way, HCM gap acceptance for permissive lefts, and pedestrian
   * presence in a crosswalk.
   */
  private conflictDistance(i: number, laneId: number): number | null {
    const net = this.geo.net;
    const lane = net.lane(laneId);
    const s = this.veh.s[i];
    const v = this.veh.v[i];
    let worst: number | null = null;
    for (const c of lane.conflicts) {
      if (c.priority === 2) continue;
      const dist = c.sSelf - s;
      if (dist < 0.8) continue; // committed: already in the conflict area
      const other = net.lane(c.lane);
      const tSelf = dist / Math.max(0.7, v);
      let blocked = false;
      if (other.role === 'crosswalk') {
        for (const ped of this.peds) {
          if (ped.crossing !== other.crossingId || ped.state === 0) continue;
          if (Math.abs(ped.s - c.sOther) < 2.6) {
            blocked = true;
            break;
          }
        }
      } else {
        for (const j of this.occ.lanes[c.lane]) {
          const sj = this.veh.s[j];
          if (sj > c.sOther + 1) continue; // already cleared
          const tOther = (c.sOther - sj) / Math.max(0.7, this.veh.v[j]);
          if (tOther > 9) continue;
          if (c.priority === 0) {
            const waited = this.veh.stoppedTime[i];
            const tc = lane.movement === 'L' ? this.criticalGapLeft : CRITICAL_GAP.minorRight;
            if (!gapAccepted(tOther - tSelf + tc, tc, waited, this.rng)) blocked = true;
          } else if (tOther < tSelf - 0.6) {
            blocked = true;
          }
          if (blocked) break;
        }
      }
      if (blocked) {
        const allowed = Math.max(0, dist - 1.6);
        worst = worst === null ? allowed : Math.min(worst, allowed);
      }
    }
    return worst;
  }

  /** Boolean form used for the right-turn-on-red check at the stop line. */
  private conflictBlocked(i: number, connId: number, _s: number, atStopLine: boolean): boolean {
    const net = this.geo.net;
    const lane = net.lane(connId);
    for (const c of lane.conflicts) {
      const other = net.lane(c.lane);
      if (other.role === 'crosswalk') {
        for (const ped of this.peds) {
          if (ped.crossing === other.crossingId && ped.state !== 0) return true;
        }
        continue;
      }
      if (c.priority === 2) continue;
      for (const j of this.occ.lanes[c.lane]) {
        if (this.veh.s[j] > c.sOther + 1) continue;
        const tOther = (c.sOther - this.veh.s[j]) / Math.max(0.7, this.veh.v[j]);
        const need = atStopLine ? CRITICAL_GAP.minorRight : CRITICAL_GAP.followUp;
        if (tOther < need) return true;
      }
    }
    return false;
  }

  private recordDeparture(i: number): void {
    const route = this.veh.routes[i];
    let length = 0;
    for (const laneId of route) length += this.geo.net.lane(laneId).length;
    const travel = this.t - this.veh.enterT[i];
    const free = length / Math.max(1, this.veh.v0[i]);
    if (this.collecting()) {
      const controlDelay = Math.max(0, travel - free);
      this.delay.push(controlDelay);
      this.delayHist.push(controlDelay);
      this.delayByArm[this.veh.arm[i]].push(controlDelay);
      this.travelTime.push(travel);
      this.stopsPerVeh.push(this.veh.stops[i]);
      this.throughput.mark();
      this.departed++;
    }
  }

  private updatePeds(): void {
    const kept: PedAgent[] = [];
    for (const ped of this.peds) {
      const xw = this.geo.crosswalks[ped.crossing];
      const sig = this.controller.state(xw.group);
      if (ped.state === 0) {
        ped.waited += this.dt;
        if (sig === SignalState.Green) {
          // Enough green left to finish? Otherwise wait for the next cycle —
          // which is exactly the behaviour short pedestrian phases punish.
          ped.state = 1;
          if (this.collecting()) this.pedDelay.push(ped.waited);
          this.pedCall[xw.group] = 0;
        } else if (this.collecting()) {
          this.delayField.accumulate(
            ped.dir === 1 ? xw.ax : xw.bx,
            ped.dir === 1 ? xw.ay : xw.by,
            this.dt * 0.25,
          );
        }
      } else {
        if (sig !== SignalState.Green) ped.state = 2; // clearing on flashing/red
        ped.s += ped.dir * ped.v * this.dt;
        if ((ped.dir === 1 && ped.s >= xw.length) || (ped.dir === -1 && ped.s <= 0)) {
          if (this.collecting()) this.pedThroughput.mark();
          continue; // crossed; drop
        }
      }
      kept.push(ped);
    }
    this.peds = kept;
  }

  private sampleMetrics(): void {
    this.throughput.update(this.dt);
    this.pedThroughput.update(this.dt);
    this.inSystem.observe(this.veh.count, this.dt);

    // Queue length per approach, sampled at 1 Hz, measured in metres back from
    // the stop line — the form a signal timing report uses.
    if (this.t - this.lastQueueSampleT >= 1) {
      this.lastQueueSampleT = this.t;
      for (let a = 0; a < 4; a++) {
        let maxQ = 0;
        for (const laneId of this.geo.approaches[a]) {
          const lane = this.geo.net.lane(laneId);
          for (const i of this.occ.lanes[laneId]) {
            if (this.veh.v[i] < 2) maxQ = Math.max(maxQ, lane.length - this.veh.s[i]);
          }
        }
        this.queueNow[a] = maxQ;
        if (this.collecting()) this.queueHist[a].push(maxQ);
      }
    }

    // Surrogate safety: minimum TTC across active conflict pairs.
    if (this.collecting() && this.stepIndex % 5 === 0) this.scanConflicts();
  }

  private scanConflicts(): void {
    const net = this.geo.net;
    const pose: [number, number, number] = [0, 0, 0];
    for (const lane of net.lanes) {
      if (lane.role !== 'connector') continue;
      for (const c of lane.conflicts) {
        if (c.lane < lane.id) continue; // each pair once
        const other = net.lane(c.lane);
        if (other.role !== 'connector') continue;
        for (const i of this.occ.lanes[lane.id]) {
          const di = c.sSelf - this.veh.s[i];
          if (di < -2 || di > 25) continue;
          for (const j of this.occ.lanes[c.lane]) {
            const dj = c.sOther - this.veh.s[j];
            if (dj < -2 || dj > 25) continue;
            const ti = di / Math.max(0.5, this.veh.v[i]);
            const tj = dj / Math.max(0.5, this.veh.v[j]);
            // Post-encroachment time: how close in time they occupy the point.
            const pet = Math.abs(ti - tj);
            const ttc = timeToCollision(Math.abs(di - dj), Math.abs(this.veh.v[i] - this.veh.v[j]));
            const metric = Math.min(pet, ttc);
            if (metric < this.minTtcSeen) this.minTtcSeen = metric;
            if (metric < 1.5) {
              const key = lane.id * 1000 + c.lane;
              const last = this.conflictCooldown.get(key) ?? -99;
              if (this.t - last > 2) {
                this.conflictCooldown.set(key, this.t);
                this.conflictEvents++;
                net.pose(lane.id, c.sSelf, pose);
                this.riskField.accumulate(pose[0], pose[1], 1);
              }
            }
          }
        }
      }
    }
  }

  // --------------------------------------------------------------- reporting
  world(): WorldDescriptor {
    const b = this.geo.bounds;
    const markers = [...this.geo.markers];
    for (const h of this.geo.signalHeads) {
      markers.push({
        id: `sig-${h.group}`,
        x: h.x,
        y: h.y,
        z: 0,
        kind: 'signal',
        label: `相位组 ${h.group}`,
        color: 0x94a3b8,
        size: 0.45,
      });
    }
    return {
      scenarioId: 'intersection',
      bounds: b,
      levels: [{ id: 'ground', label: '地面', z: 0 }],
      blocks: this.geo.blocks,
      paths: this.geo.paths,
      markers,
      fields: [
        {
          id: 'delay',
          label: '停车延误累积',
          nx: this.delayField.nx,
          ny: this.delayField.ny,
          cell: FIELD_CELL,
          originX: this.delayField.originX,
          originY: this.delayField.originY,
          z: 0.05,
          unit: 'veh·s/m²',
          vmax: 60,
          palette: 'wait',
        },
        {
          id: 'risk',
          label: '冲突暴露',
          nx: this.riskField.nx,
          ny: this.riskField.ny,
          cell: FIELD_CELL,
          originX: this.riskField.originX,
          originY: this.riskField.originY,
          z: 0.06,
          unit: '次/m²',
          vmax: 4,
          palette: 'risk',
        },
      ],
      agentKinds: [
        { id: KIND_CAR, label: '小汽车', shape: 'car', size: [1.85, 4.6, 1.5], color: 0x60a5fa, capacity: 900 },
        { id: KIND_TRUCK, label: '货车', shape: 'truck', size: [2.5, 11.5, 3.2], color: 0xfbbf24, capacity: 150 },
        { id: KIND_BUS, label: '公交', shape: 'truck', size: [2.55, 12, 3.1], color: 0x34d399, capacity: 100 },
        { id: KIND_PED, label: '行人', shape: 'person', size: [PED_WIDTH, PED_WIDTH, 1.7], color: 0xf472b6, capacity: 600 },
      ],
      notes: [
        '几何为程序化生成的四路交叉口；车道数、流量、转向与行人量可由案例数据给定（见 docs/DATA-INTEGRATION.md）',
        '跟驰 IDM、换道 MOBIL、间隙接受按 HCM 临界间隙，信号配时按 Webster 法',
        ...this.dataNotes,
      ],
    };
  }

  snapshot(): SnapshotData {
    const b = this.builder;
    b.begin();
    const net = this.geo.net;
    const pose: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < this.veh.count; i++) {
      net.pose(this.veh.lane[i], this.veh.s[i], pose);
      const kind =
        this.veh.cls[i] === VehClass.Truck ? KIND_TRUCK : this.veh.cls[i] === VehClass.Bus ? KIND_BUS : KIND_CAR;
      b.add(this.veh.id[i], pose[0], pose[1], 0, pose[2], this.veh.v[i], kind, this.veh.state[i]);
    }
    for (const ped of this.peds) {
      const xw = this.geo.crosswalks[ped.crossing];
      const ux = (xw.bx - xw.ax) / xw.length;
      const uy = (xw.by - xw.ay) / xw.length;
      const s = ped.state === 0 ? (ped.dir === 1 ? -0.8 : xw.length + 0.8) : ped.s;
      const x = xw.ax + ux * s - uy * ped.lateral;
      const y = xw.ay + uy * s + ux * ped.lateral;
      b.add(1_000_000 + ped.id, x, y, 0, Math.atan2(uy * ped.dir, ux * ped.dir), ped.v, KIND_PED, ped.state);
    }
    b.field('delay', this.delayField.snapshot());
    b.field('risk', this.riskField.snapshot());
    for (const [k, v] of Object.entries(this.liveKpis())) b.kpi(k, v);
    return b.end(this.t, this.stepIndex);
  }

  private liveKpis(): Record<string, number> {
    const los = bandOf(this.delay.mean, HCM_LOS_BANDS);
    return {
      t: round(this.t, 1),
      vehicles: this.veh.count,
      peds: this.peds.length,
      delayMean: round(this.delay.mean, 1),
      delayP95: round(this.delayHist.percentile(0.95), 1),
      losIndex: HCM_LOS_BANDS.findIndex((x) => x.label === los.label),
      throughput: round(this.throughput.perHour, 0),
      queueN: round(this.queueNow[0], 1),
      queueE: round(this.queueNow[1], 1),
      queueS: round(this.queueNow[2], 1),
      queueW: round(this.queueNow[3], 1),
      stops: round(this.stopsPerVeh.mean, 2),
      pedDelay: round(this.pedDelay.mean, 1),
      pedThroughput: round(this.pedThroughput.perHour, 0),
      conflicts: this.conflictEvents,
      minTtc: Number.isFinite(this.minTtcSeen) ? round(this.minTtcSeen, 2) : 9.99,
      co2: round(this.co2Total / 1000, 2),
      phase: this.controller.phase + 1,
      cycle: round(this.controller.cycleLength, 0),
      // Vehicles waiting outside the approaches, plus any turned away once a
      // queue hit its cap; zero while the junction keeps up with demand.
      denied: this.deniedEntry + this.entryQueue.reduce((a, arm) => a + arm[0].length + arm[1].length + arm[2].length, 0),
    };
  }

  /** Analytic Webster delay for the critical approach, for cross-checking. */
  private analyticDelay(): number {
    let worst = 0;
    for (let a = 0; a < 4; a++) {
      const lanes = this.geo.approaches[a].length;
      const throughShare = Math.max(0, 1 - this.shares[a].left - this.shares[a].right);
      const flow = ((this.volumes[a] / 3600) * throughShare) / Math.max(1, lanes - 1);
      const phase = this.phases.find((p) => p.groups.includes(VEH_GROUP(a, false)));
      if (!phase) continue;
      const d = websterDelay(this.controller.cycleLength, phase.green, flow, SAT_FLOW_PER_LANE);
      if (Number.isFinite(d)) worst = Math.max(worst, d);
    }
    return worst;
  }

  summary(): Record<string, number> {
    const live = this.liveKpis();
    const collected = Math.max(1e-6, this.t - Math.min(this.t, this.warmup));
    return {
      ...live,
      // Reports use the time average over the measurement window, not the
      // smoothed live rate (see RateMeter).
      throughput: round(this.throughput.average(collected), 0),
      throughputLive: round(this.throughput.perHour, 0),
      pedThroughput: round(this.pedThroughput.average(collected), 0),
      delaySd: round(this.delay.sd, 2),
      delayCi95: round(this.delay.ci95, 2),
      queueP95: round(
        Math.max(...this.queueHist.map((h) => h.percentile(0.95))),
        1,
      ),
      travelTimeMean: round(this.travelTime.mean, 1),
      departed: this.departed,
      meanInSystem: round(this.inSystem.mean, 2),
      delayWebster: round(this.analyticDelay(), 1),
      sampled: this.delay.n,
    };
  }
}

type Movement = 'L' | 'T' | 'R';

const params: ParamDef[] = [
  // 几何
  { key: 'lanes', label: '每进口车道数', group: '几何', type: 'number', min: 1, max: 4, step: 1, unit: '条', supersededBy: 'lanes' },
  { key: 'approachLength', label: '进口道长度', group: '几何', type: 'number', min: 60, max: 300, step: 10, unit: 'm' },
  { key: 'laneWidth', label: '车道宽度', group: '几何', type: 'number', min: 2.8, max: 4, step: 0.1, unit: 'm' },
  { key: 'speedLimit', label: '限速', group: '几何', type: 'number', min: 20, max: 80, step: 5, unit: 'km/h' },
  // 需求
  { key: 'volN', label: '北进口流量', group: '需求', type: 'number', min: 0, max: 2400, step: 50, unit: 'veh/h' },
  { key: 'volE', label: '东进口流量', group: '需求', type: 'number', min: 0, max: 2400, step: 50, unit: 'veh/h' },
  { key: 'volS', label: '南进口流量', group: '需求', type: 'number', min: 0, max: 2400, step: 50, unit: 'veh/h' },
  { key: 'volW', label: '西进口流量', group: '需求', type: 'number', min: 0, max: 2400, step: 50, unit: 'veh/h' },
  { key: 'leftShare', label: '左转比例', group: '需求', type: 'number', min: 0, max: 45, step: 1, unit: '%', supersededBy: 'turns' },
  { key: 'rightShare', label: '右转比例', group: '需求', type: 'number', min: 0, max: 45, step: 1, unit: '%', supersededBy: 'turns' },
  { key: 'truckShare', label: '货车比例', group: '需求', type: 'number', min: 0, max: 30, step: 1, unit: '%' },
  { key: 'busShare', label: '公交比例', group: '需求', type: 'number', min: 0, max: 15, step: 1, unit: '%' },
  { key: 'pedRate', label: '单侧过街行人', group: '需求', type: 'number', min: 0, max: 1500, step: 25, unit: 'ped/h', supersededBy: 'peds' },
  {
    key: 'profile',
    label: '需求时变曲线',
    group: '需求',
    type: 'enum',
    options: PROFILE_OPTIONS,
    sweepable: false,
  },
  // 信号
  {
    key: 'control',
    label: '控制方式',
    group: '信号控制',
    type: 'enum',
    options: [
      { value: 'fixed', label: '定时（Webster 配时）' },
      { value: 'actuated', label: '感应（gap-out/max-out）' },
      { value: 'maxpressure', label: '自适应（Max-Pressure）' },
    ],
    sweepable: false,
  },
  { key: 'protectedLeft', label: '左转保护相位', group: '信号控制', type: 'bool' },
  { key: 'rightTurnOnRed', label: '允许红灯右转', group: '信号控制', type: 'bool' },
  {
    key: 'cycleMode',
    label: '周期来源',
    group: '信号控制',
    type: 'enum',
    options: [
      { value: 'webster', label: 'Webster 最优周期' },
      { value: 'manual', label: '手动指定' },
    ],
    sweepable: false,
  },
  { key: 'cycleLength', label: '周期（手动）', group: '信号控制', type: 'number', min: 40, max: 180, step: 5, unit: 's' },
  { key: 'minGreen', label: '最短绿灯', group: '信号控制', type: 'number', min: 5, max: 30, step: 1, unit: 's' },
  { key: 'yellow', label: '黄灯', group: '信号控制', type: 'number', min: 2, max: 5, step: 0.5, unit: 's' },
  { key: 'allRed', label: '全红清空', group: '信号控制', type: 'number', min: 0, max: 5, step: 0.5, unit: 's' },
  { key: 'gapOut', label: '感应控制放行间隙', group: '信号控制', type: 'number', min: 1.5, max: 6, step: 0.5, unit: 's' },
  // 行为
  { key: 'idmT', label: '期望车头时距 T', group: '驾驶行为', type: 'number', min: 0.6, max: 2.5, step: 0.1, unit: 's' },
  { key: 'idmA', label: '最大加速度 a', group: '驾驶行为', type: 'number', min: 0.6, max: 3, step: 0.1, unit: 'm/s²' },
  { key: 'idmB', label: '舒适减速度 b', group: '驾驶行为', type: 'number', min: 1, max: 4, step: 0.1, unit: 'm/s²' },
  { key: 'idmS0', label: '最小静止间距 s₀', group: '驾驶行为', type: 'number', min: 1, max: 4, step: 0.1, unit: 'm' },
  { key: 'criticalGapLeft', label: '左转临界间隙', group: '驾驶行为', type: 'number', min: 3, max: 8, step: 0.1, unit: 's' },
  { key: 'pedSpeed', label: '行人步速', group: '驾驶行为', type: 'number', min: 0.8, max: 1.8, step: 0.05, unit: 'm/s' },
  // 运行
  { key: 'warmup', label: '预热时间（不计入指标）', group: '运行', type: 'number', min: 0, max: 900, step: 30, unit: 's' },
  { key: 'horizon', label: '仿真时长', group: '运行', type: 'number', min: 600, max: 7200, step: 300, unit: 's', sweepable: false },
  DATA_PARAM,
];

const defaults: ParamValues = {
  data: {},
  lanes: 3,
  approachLength: 140,
  laneWidth: 3.3,
  speedLimit: 50,
  volN: 900,
  volE: 650,
  volS: 900,
  volW: 650,
  leftShare: 18,
  rightShare: 14,
  truckShare: 4,
  busShare: 2,
  pedRate: 300,
  profile: 'flat',
  control: 'fixed',
  protectedLeft: true,
  rightTurnOnRed: true,
  cycleMode: 'webster',
  cycleLength: 90,
  minGreen: 8,
  yellow: 3,
  allRed: 2,
  gapOut: 3,
  idmT: 1.2,
  idmA: 1.4,
  idmB: 2,
  idmS0: 2,
  criticalGapLeft: CRITICAL_GAP.majorLeft,
  pedSpeed: 1.25,
  warmup: 300,
  horizon: 3600,
};

const kpis: KpiDef[] = [
  {
    key: 'delayMean',
    label: '平均控制延误',
    unit: 's/veh',
    better: 'lower',
    decimals: 1,
    headline: true,
    bands: HCM_LOS_BANDS.map((b) => ({ max: b.max, label: `LOS ${b.label}`, color: b.color })),
  },
  { key: 'throughput', label: '通过量', unit: 'veh/h', better: 'higher', decimals: 0, headline: true },
  { key: 'queueP95', label: '95% 排队长度', unit: 'm', better: 'lower', decimals: 0, headline: true },
  { key: 'stops', label: '人均停车次数', unit: '次/veh', better: 'lower', decimals: 2 },
  { key: 'pedDelay', label: '行人平均等待', unit: 's', better: 'lower', decimals: 1, headline: true },
  { key: 'conflicts', label: '冲突事件（PET<1.5s）', unit: '次', better: 'lower', decimals: 0 },
  { key: 'co2', label: 'CO₂ 排放', unit: 'kg', better: 'lower', decimals: 1 },
  { key: 'delayWebster', label: 'Webster 解析延误（校核）', unit: 's/veh', better: 'none', decimals: 1 },
  { key: 'vehicles', label: '在场车辆', unit: 'veh', better: 'none', decimals: 0 },
];

export const intersectionModule: ScenarioModule = {
  id: 'intersection',
  name: '道路交叉口 · 人车通行',
  blurb:
    '四路信号交叉口的人车混行推演：IDM 跟驰 + HCM 间隙接受 + Webster/感应/Max-Pressure 三种控制，输出 HCM 控制延误、排队、冲突与排放。',
  horizon: 3600,
  params,
  defaults,
  kpis,
  validateData: validateIntersectionData,
  describeData: describeIntersectionData,
  presets: [
    { id: 'base', label: '基准：主次干路平峰', values: { ...defaults } },
    {
      id: 'ampeak',
      label: '早高峰：主路拥堵',
      note: '南北向 1500 veh/h，双峰需求曲线',
      values: { ...defaults, volN: 1500, volS: 1450, volE: 700, volW: 680, profile: 'am-peak', control: 'actuated' },
    },
    {
      id: 'oversat',
      label: '过饱和：验证溢出与锁死',
      note: '四向 1600 veh/h，定时控制',
      values: { ...defaults, volN: 1600, volE: 1600, volS: 1600, volW: 1600, cycleMode: 'manual', cycleLength: 120 },
    },
    {
      id: 'pedheavy',
      label: '行人密集：商圈路口',
      note: '每侧 1200 ped/h，允许红灯右转',
      values: { ...defaults, pedRate: 1200, volN: 700, volE: 700, volS: 700, volW: 700, protectedLeft: false },
    },
    {
      id: 'adaptive',
      label: '自适应对照：Max-Pressure',
      values: { ...defaults, control: 'maxpressure', volN: 1300, volS: 1250, volE: 820, volW: 760 },
    },
  ],
  create(values, seed) {
    return new IntersectionScenario({ ...defaults, ...values }, seed);
  },
};
