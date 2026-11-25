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
  isPlainObject,
  num,
  str,
} from '../../core/types';
import { Rng } from '../../core/rng';
import { clamp, round } from '../../core/math';
import { Histogram, RateMeter, TimeAverage, Welford, littlesLawError, mmcWait } from '../../core/metrics';
import { PROFILE_OPTIONS, PoissonSource, resolveProfile, validateProfileData } from '../../core/demand';
import { FieldAccumulator } from '../../core/field-accumulator';
import { SnapshotBuilder } from '../../core/snapshot';
import {
  DEFAULT_BATTERY,
  TaskPool,
  dispatchTasks,
  pickServiceTime,
  shouldCharge,
  type DispatchRule,
  type Task,
} from '../../models/dispatch';
import {
  DEFAULT_MAPF,
  ReservationTable,
  MAPF_DIRS,
  dirBetween,
  spaceTimeAStar,
  stepDistanceField,
  type MapfOptions,
} from '../../models/mapf';
import { ServicePoint } from '../../models/service-point';
import { applyAbcStorage, applyPickCurve, buildWarehouse, parsePickCurve, type WarehouseLayout } from './layout';
import { buildWarehouseFromMap, parseGridMap, validateGridMap } from './map-layout';

/**
 * Case data accepted by this pack (all entries optional):
 *
 *   map       { cell?, rows: string[] }
 *             Explicit grid map (Moving AI / MAPF alphabet plus S, C, P role
 *             letters). Replaces the rack-block generator and its parameters.
 *   pickCurve [{ share, picks }]
 *             Measured SKU popularity: the top `share` of SKUs account for
 *             `picks` of all picks. Replaces the single-point abcSkew.
 *   profile   [{t, f}]  measured order-arrival curve, used when profile = custom.
 */
function validateWarehouseData(data: ParamData): DataIssue[] {
  const issues: DataIssue[] = [];
  const known = new Set(['map', 'pickCurve', 'profile']);
  for (const key of Object.keys(data)) {
    if (!known.has(key)) issues.push({ level: 'warn', path: `data.${key}`, message: '仓储场景不识别该数据项，已忽略' });
  }
  if (data.map !== undefined) validateGridMap(data.map, issues);
  if (data.pickCurve !== undefined && !parsePickCurve(data.pickCurve)) {
    issues.push({
      level: 'error',
      path: 'data.pickCurve',
      message: '应为 [{share, picks}] 数组：share、picks 均在 (0,1]，按 share 递增且 picks 不减',
    });
  }
  validateProfileData(data, issues);
  return issues;
}

function describeWarehouseData(data: ParamData): string[] {
  const out: string[] = [];
  const map = parseGridMap(data.map);
  if (map) out.push(`栅格地图 ${map.rows[0].length}×${map.rows.length}（取代货架区块生成器）`);
  const curve = parsePickCurve(data.pickCurve);
  if (curve) out.push(`SKU 热度曲线（${curve.length} 个分位点，取代 ABC 集中度）`);
  if (Array.isArray(data.profile)) out.push(`实测订单曲线（${data.profile.length} 个采样点）`);
  if (isPlainObject(data.map) && !map) out.push('栅格地图（格式有误，未生效）');
  return out;
}

const KIND_AMR = 0;
const KIND_AMR_LOADED = 1;
const FIELD_CELL = 2;

/** Robot states; also the renderer's colour variant. */
const RState = {
  Idle: 0,
  ToPick: 1,
  Lifting: 2,
  ToStation: 3,
  AtStation: 4,
  Returning: 5,
  ToCharger: 6,
  Charging: 7,
  Blocked: 8,
} as const;
type RStateValue = (typeof RState)[keyof typeof RState];

interface Robot {
  id: number;
  cell: number;
  prevCell: number;
  /** 0..1 interpolation between prevCell and cell, for rendering only. */
  progress: number;
  heading: number;
  state: RStateValue;
  timer: number;
  task: Task | null;
  soc: number;
  /** Planning priority; rises when a robot keeps failing to find a path. */
  priority: number;
  blockedTicks: number;
  parkCell: number;
  chargerCell: number;
  distance: number;
  movingTime: number;
  blockedTime: number;
  idleTime: number;
  chargingTime: number;
  /** Set while rotating in place for one planning tick. */
  rotating: boolean;
  /** Committed cell path (index 0 = current cell) and cursor into it. */
  path: number[] | null;
  pathIndex: number;
  /** Goal the cached path was planned for. */
  plannedGoal: number;
  /** Planning ticks since the path was computed. */
  planAge: number;
  /** Goal cell this robot is queued for while it stands and waits; -1 otherwise. */
  waitingFor: number;
  /**
   * Consecutive planning ticks without changing cell while wanting to. Unlike
   * `blockedTicks` this is not reset by turning on the spot — a robot that
   * alternates "blocked" and "rotate" is every bit as stuck.
   */
  stillTicks: number;
}

/**
 * Ticks without progress after which a robot is treated as a fixture by
 * everyone else's planner. One or two is ordinary give-way; a robot held
 * longer than that is not about to move, and planning through its cell
 * "because it will be free in two steps" is how stand-offs become permanent.
 */
const STUCK_TICKS = 3;
/** Robots admitted per charger at once: the one charging plus one waiting. */
const CHARGER_QUEUE = 2;

export class WarehouseScenario implements Scenario {
  readonly dt = 0.2;
  private t = 0;
  private stepIndex = 0;
  private readonly rng: Rng;
  private readonly layout: WarehouseLayout;
  private readonly robots: Robot[] = [];
  private readonly tasks = new TaskPool();
  private readonly stations: ServicePoint[] = [];
  private readonly table: ReservationTable;
  private readonly mapf: MapfOptions;
  private readonly builder = new SnapshotBuilder(512);
  private readonly congestion: FieldAccumulator;
  private readonly traffic: FieldAccumulator;
  private readonly orders: PoissonSource;
  /** Pick-location weights, precomputed: resampled for every order. */
  private readonly pickWeights: number[];
  /**
   * True-distance heuristic per goal cell, cached. Goals repeat heavily
   * (stations, chargers, park slots, hot pick faces), so a bounded cache turns
   * the per-tick planning cost into a lookup.
   */
  private readonly heuristics = new Map<number, Float32Array>();

  /** Simulation steps per planning tick (= one cell traverse). */
  private readonly moveSteps: number;
  private subStep = 0;
  private macroStep = 0;
  private readonly macroDt: number;

  private readonly dispatchRule: DispatchRule;
  private readonly liftTime: number;
  private readonly pickBase: number;
  private readonly pickPerLine: number;
  private readonly linesPerOrder: number;
  private readonly dueSlack: number;
  /** Robots that may be committed to one station at a time (its buffer). */
  private readonly stationBuffer: number;
  private readonly batteryOn: boolean;
  private readonly battery = { ...DEFAULT_BATTERY };
  private readonly warmup: number;
  private readonly horizon: number;
  private readonly orderRate: number;

  // Metrics.
  private readonly cycleHist = new Histogram(0, 1800, 60);
  private readonly taskRate = new RateMeter(300);
  private readonly lineRate = new RateMeter(300);
  private readonly queueLen = new TimeAverage();
  private readonly backlog = new TimeAverage();
  private readonly travelPerTask = new Welford();
  private readonly waitPerMove = new Welford();
  /** Destination cell -> a robot heading there; rebuilt every planning tick. */
  private readonly wanted = new Map<number, number>();
  private readonly wantedTwice = new Set<number>();
  private linesCollected = 0;
  private replanFailures = 0;
  private deadlockBreaks = 0;
  private readonly dataNotes: string[] = [];

  constructor(values: ParamValues, seed: number) {
    this.rng = new Rng(seed);
    const robots = Math.round(num(values, 'robots', 24));
    const data = dataOf(values);
    const map = parseGridMap(data.map);
    if (map) {
      this.layout = buildWarehouseFromMap(map, robots);
      this.dataNotes.push(
        `布局来自案例数据的栅格地图（${map.rows[0].length}×${map.rows.length} 格，单元 ${map.cell ?? 1} m）`,
      );
      if (this.layout.stationCells.length === 0 || this.layout.pickPoints.length === 0) {
        throw new Error('栅格地图中没有可达的工位或拣选面：请检查 S 与货架单元是否连通');
      }
      if (this.layout.parkCells.length < robots) {
        throw new Error(
          `栅格地图的空地只够停放 ${this.layout.parkCells.length} 台机器人，当前机队为 ${robots} 台`,
        );
      }
    } else {
      this.layout = buildWarehouse({
        rackBlocks: Math.round(num(values, 'rackBlocks', 8)),
        blockLength: Math.round(num(values, 'blockLength', 28)),
        aisleWidth: Math.round(num(values, 'aisleWidth', 2)),
        crossAisleEvery: Math.round(num(values, 'crossAisleEvery', 10)),
        stations: Math.round(num(values, 'stations', 4)),
        chargers: Math.round(num(values, 'chargers', 4)),
        abcSkew: num(values, 'abcSkew', 60) / 100,
        robots,
      });
    }
    // Slotting: a measured popularity curve wins over the single-point skew;
    // a map without one still honours the abcSkew slider.
    const pickCurve = parsePickCurve(data.pickCurve);
    if (pickCurve) {
      applyPickCurve(this.layout.pickPoints, pickCurve);
      this.dataNotes.push('货位热度按案例数据的 SKU 热度曲线分配（最畅销 SKU 放最近货位）');
    } else if (map) {
      applyAbcStorage(this.layout.pickPoints, num(values, 'abcSkew', 60) / 100);
    }
    const speed = num(values, 'robotSpeed', 1.2);
    this.macroDt = this.layout.cellSize / Math.max(0.2, speed);
    this.moveSteps = Math.max(1, Math.round(this.macroDt / this.dt));
    this.mapf = {
      ...DEFAULT_MAPF,
      window: Math.round(num(values, 'planWindow', 48)),
      turnPenalty: bool(values, 'turnCost', true) ? 1 : 0,
    };
    this.table = new ReservationTable(this.layout.grid.length, this.mapf.window);

    this.dispatchRule = str(values, 'dispatchRule', 'regret') as DispatchRule;
    this.liftTime = num(values, 'liftTime', 4);
    this.pickBase = num(values, 'pickBase', 8);
    this.pickPerLine = num(values, 'pickPerLine', 4);
    this.linesPerOrder = num(values, 'linesPerOrder', 2.4);
    this.dueSlack = num(values, 'dueSlack', 600);
    this.stationBuffer = Math.max(1, Math.round(num(values, 'stationBuffer', 6)));
    this.batteryOn = bool(values, 'battery', true);
    this.battery.low = num(values, 'batteryLow', 25) / 100;
    this.battery.resume = num(values, 'batteryResume', 85) / 100;
    this.warmup = num(values, 'warmup', 300);
    this.horizon = num(values, 'horizon', 3600);
    this.orderRate = num(values, 'orderRate', 900);
    const profile = resolveProfile(str(values, 'profile', 'flat'), data);
    if (profile.id === 'custom') this.dataNotes.push('订单时变曲线为案例数据中的实测曲线（时间均值归一为 1）');
    this.orders = new PoissonSource(this.orderRate, this.rng.fork(11), profile, this.horizon);

    for (let s = 0; s < this.layout.stationCells.length; s++) {
      const cell = this.layout.stationCells[s];
      this.stations.push(
        new ServicePoint(`st-${s}`, this.layout.grid.centreX(cell), this.layout.grid.centreY(cell), 1, {
          spacing: 1,
          capacity: 200,
        }),
      );
    }

    for (let i = 0; i < robots; i++) {
      const park = this.layout.parkCells[i % Math.max(1, this.layout.parkCells.length)];
      this.robots.push({
        id: i + 1,
        cell: park,
        prevCell: park,
        progress: 1,
        heading: 0,
        state: RState.Idle,
        timer: 0,
        task: null,
        soc: this.rng.range(0.6, 1),
        priority: 0,
        blockedTicks: 0,
        parkCell: park,
        chargerCell: this.layout.chargerCells[i % Math.max(1, this.layout.chargerCells.length)],
        distance: 0,
        movingTime: 0,
        blockedTime: 0,
        idleTime: 0,
        chargingTime: 0,
        rotating: false,
        path: null,
        pathIndex: 0,
        plannedGoal: -1,
        planAge: 0,
        waitingFor: -1,
        stillTicks: 0,
      });
    }

    this.pickWeights = this.layout.pickPoints.map((p) => p.weight);

    const nx = Math.ceil(this.layout.width / FIELD_CELL);
    const ny = Math.ceil(this.layout.height / FIELD_CELL);
    this.congestion = new FieldAccumulator(nx, ny, FIELD_CELL, 0, 0);
    this.traffic = new FieldAccumulator(nx, ny, FIELD_CELL, 0, 0);
  }

  private collecting(): boolean {
    return this.t >= this.warmup;
  }

  // ------------------------------------------------------------------- orders
  private generateOrders(): void {
    const n = this.orders.sample(this.t, this.dt);
    for (let k = 0; k < n; k++) {
      const pick = this.layout.pickPoints[this.rng.weighted(this.pickWeights)];
      if (!pick) continue;
      const station = this.rng.int(this.layout.stationCells.length);
      const lines = Math.max(1, Math.round(this.rng.normalClamped(this.linesPerOrder, 1.2, 1, 12)));
      this.tasks.create(
        pick.cell,
        this.layout.stationCells[station],
        station,
        lines,
        this.t,
        this.dueSlack,
        this.rng.bool(0.08) ? 1 : 0,
      );
    }
  }

  /**
   * Travel-time estimate for dispatch: Manhattan distance over the aisle grid
   * divided by speed. Tight on a rectilinear layout, and cheap enough to
   * evaluate every (robot, task) pair — calling the real planner here would
   * blow the step budget for no decision-quality gain.
   */
  private travelEstimate(robot: number, task: Task): number {
    const r = this.robots[robot];
    const g = this.layout.grid;
    const d1 =
      Math.abs(g.cellX(r.cell) - g.cellX(task.pickCell)) +
      Math.abs(g.cellY(r.cell) - g.cellY(task.pickCell));
    const d2 =
      Math.abs(g.cellX(task.pickCell) - g.cellX(task.dropCell)) +
      Math.abs(g.cellY(task.pickCell) - g.cellY(task.dropCell));
    const queue = this.stations[task.stationIndex]?.queue.length ?? 0;
    return (d1 + d2) * this.macroDt + queue * (this.pickBase + task.lines * this.pickPerLine) * 0.35;
  }

  /** Robots heading for, waiting at, or using a charger. */
  private chargerLoad(cell: number): number {
    let n = 0;
    for (const r of this.robots) {
      if (r.chargerCell === cell && (r.state === RState.ToCharger || r.state === RState.Charging)) n++;
    }
    return n;
  }

  /**
   * Send a low robot to its charger only if there is room for it there (one
   * charging, one waiting). The rest stay parked until a slot opens — a dozen
   * robots milling around two chargers is how a short charger bank turns into
   * a blocked north aisle.
   */
  private tryCharge(r: Robot): boolean {
    if (this.chargerLoad(r.chargerCell) >= CHARGER_QUEUE) return false;
    r.state = RState.ToCharger;
    return true;
  }

  private dispatch(): void {
    const idle: number[] = [];
    for (let i = 0; i < this.robots.length; i++) {
      const r = this.robots[i];
      if (r.state === RState.Idle && r.task === null) {
        if (this.batteryOn && shouldCharge(r.soc, this.battery, false)) {
          // Also catches robots that ran low while idle, which previously sat
          // out the rest of the run: dispatch skipped them and nothing else
          // ever sent them to charge.
          this.tryCharge(r);
          continue;
        }
        idle.push(i);
      }
    }
    if (idle.length === 0 || this.tasks.pending.length === 0) return;

    // Work-in-progress cap per station. A station has a finite buffer; robots
    // sent beyond it do not get served sooner, they just pile up around the
    // station until the one inside cannot get out.
    const inbound = new Array<number>(this.stations.length).fill(0);
    for (const r of this.robots) {
      if (r.task && r.state !== RState.Returning) inbound[r.task.stationIndex]++;
    }
    const open = this.tasks.pending.filter((task) => inbound[task.stationIndex] < this.stationBuffer);
    if (open.length === 0) return;

    const pairs = dispatchTasks(
      this.dispatchRule,
      idle,
      open,
      this.t,
      (robot, task) => this.travelEstimate(robot, task),
      this.rng,
      idle.length,
    );
    for (const { robot, task } of pairs) {
      if (inbound[task.stationIndex] >= this.stationBuffer) continue;
      inbound[task.stationIndex]++;
      const r = this.robots[robot];
      this.tasks.assign(task, r.id, this.t);
      r.task = task;
      r.state = RState.ToPick;
      r.distance = 0;
    }
  }

  // ------------------------------------------------------------------ driving
  private goalOf(r: Robot): number {
    switch (r.state) {
      case RState.ToPick:
        return r.task ? r.task.pickCell : r.parkCell;
      case RState.ToStation:
        return r.task ? r.task.dropCell : r.parkCell;
      case RState.Returning:
        return r.task ? r.task.pickCell : r.parkCell;
      case RState.ToCharger:
        return r.chargerCell;
      default:
        return r.parkCell;
    }
  }

  private heuristicFor(goal: number): Float32Array {
    let h = this.heuristics.get(goal);
    if (!h) {
      if (this.heuristics.size > 600) this.heuristics.clear();
      h = stepDistanceField(this.layout.grid, goal);
      this.heuristics.set(goal, h);
    }
    return h;
  }

  /**
   * Where to aim when `goal` is held: the goal itself if it is free, otherwise
   * a place to queue for it.
   *
   * Planning straight at an occupied cell is pathological: the goal can never
   * be entered, so the space-time search expands the whole window before it
   * gives up (measured at ~3 ms per robot per tick, which dominated the step).
   * Aiming one cell short instead both bounds the search and produces the
   * behaviour we actually want — robots queue up behind a busy station or a
   * rack face that someone else is already serving.
   *
   * The queue must never close around the goal. If waiting robots take every
   * neighbouring cell, the robot standing on the goal cannot leave when its
   * service ends, nobody else can enter, and the fleet stops for good — which
   * is what a two-station site with six robots did within twenty minutes. So
   * queued robots may hold all but one of the goal's neighbours; later
   * arrivals wait a cell further out. `keepsSlot` lets a robot that already
   * holds an adjacent slot keep it without counting against itself.
   */
  private freeGoalNear(goal: number, agent: number, keepsSlot: boolean, here: number): number {
    const held = this.table.standingAgent(goal);
    if (held < 0 || held === agent) return goal;
    const grid = this.layout.grid;

    const gx = grid.cellX(goal);
    const gy = grid.cellY(goal);
    const adjacent = new Set<number>();
    for (const [dx, dy] of MAPF_DIRS) {
      const ix = gx + dx;
      const iy = gy + dy;
      if (!grid.inside(ix, iy)) continue;
      const k = grid.idx(ix, iy);
      if (!grid.blocked[k]) adjacent.add(k);
    }
    let queuedAdjacent = 0;
    for (const other of this.robots) {
      if (other.id !== agent && other.waitingFor === goal && adjacent.has(other.cell)) queuedAdjacent++;
    }
    const adjacentOpen = queuedAdjacent < adjacent.size - 1;

    const seen = new Set<number>([goal]);
    let frontier = [goal];
    for (let ring = 0; ring < 12; ring++) {
      const next: number[] = [];
      for (const cell of frontier) {
        const cx = grid.cellX(cell);
        const cy = grid.cellY(cell);
        for (const [dx, dy] of MAPF_DIRS) {
          const ix = cx + dx;
          const iy = cy + dy;
          if (!grid.inside(ix, iy)) continue;
          const k = grid.idx(ix, iy);
          if (seen.has(k) || grid.blocked[k]) continue;
          seen.add(k);
          next.push(k);
          const owner = this.table.standingAgent(k);
          if (owner >= 0 && owner !== agent) continue;
          if (ring === 0 && !adjacentOpen && !(keepsSlot && k === here)) continue;
          // Never queue on a cell some other robot is trying to reach.
          if (this.wantedByOther(k, agent)) continue;
          return k;
        }
      }
      if (next.length === 0) break;
      frontier = next;
    }
    // Nowhere to queue within reach: stay put rather than plan at a held cell.
    return here;
  }

  /** True when `cell` is the current destination of a robot other than `agent`. */
  private wantedByOther(cell: number, agent: number): boolean {
    const who = this.wanted.get(cell);
    return who !== undefined && (who !== agent || this.wantedTwice.has(cell));
  }

  private isParked(r: Robot): boolean {
    return (
      r.state === RState.Lifting ||
      r.state === RState.AtStation ||
      r.state === RState.Charging ||
      (r.state === RState.Idle && r.cell === r.parkCell)
    );
  }

  /**
   * One planning tick.
   *
   * Proper WHCA*: a robot plans once and then *follows* its plan for up to half
   * a window, re-committing its remaining path to the reservation table each
   * tick so others still route around it. It replans early when its goal
   * changes, its plan runs out, or it gets physically blocked.
   *
   * Replanning every robot every tick (the obvious implementation) measured
   * ~4 ms per robot per tick in steady state — about 10x the cost of this, and
   * it dominated the whole simulation. Plans are re-derived often enough that
   * the fleet still reacts to churn within a second of simulated time.
   */
  private planningTick(): void {
    const grid = this.layout.grid;
    this.table.rebase(this.macroStep);
    this.table.clearStanding();
    // Where everyone is trying to get to this tick. A queued robot must not
    // camp on another robot's destination: two robots each waiting on the
    // cell the other one needs is a deadlock no planner can untie.
    this.wanted.clear();
    this.wantedTwice.clear();
    for (const r of this.robots) {
      if (this.isParked(r)) continue;
      const g = this.goalOf(r);
      if (g === r.cell) continue;
      if (this.wanted.has(g)) this.wantedTwice.add(g);
      else this.wanted.set(g, r.id);
    }
    for (const r of this.robots) {
      // Fixtures for this tick: robots at work, robots queued for a cell, and
      // robots that have been physically held for several ticks. Each of them
      // still plans for itself; the reservation only tells the others to
      // route around instead of through. A queued robot standing on someone
      // else's destination is the exception — it gives the slot up (its own
      // queue search below will no longer offer it this cell).
      const queued = r.waitingFor >= 0 && !this.wantedByOther(r.cell, r.id);
      if (this.isParked(r) || queued || r.stillTicks >= STUCK_TICKS) {
        this.table.reserveStanding(r.cell, r.id);
      }
    }

    // Physical occupancy for this tick, rebuilt from the authoritative cells.
    // This is the final safety net: whatever the planner decides (including the
    // deadlock escalation, which deliberately ignores standing reservations) a
    // robot may never enter a cell another robot is standing in.
    const occupiedBy = new Map<number, number>();
    for (const r of this.robots) occupiedBy.set(r.cell, r.id);

    // Deterministic order: higher priority first, then by id.
    const order = this.robots
      .map((r, i) => i)
      .sort((a, b) => {
        const ra = this.robots[a];
        const rb = this.robots[b];
        if (rb.priority !== ra.priority) return rb.priority - ra.priority;
        return ra.id - rb.id;
      });

    for (const idx of order) {
      const r = this.robots[idx];
      r.rotating = false;
      const queuedFor = r.waitingFor;
      r.waitingFor = -1;
      if (this.isParked(r)) {
        r.stillTicks = 0;
        continue;
      }
      // Counted up front; the one branch that actually moves the robot clears it.
      r.stillTicks++;

      const trueGoal = this.goalOf(r);
      if (r.cell === trueGoal) {
        this.arrive(r);
        this.table.reserveStanding(r.cell, r.id);
        r.path = null;
        continue;
      }

      // Arrival is judged against the real goal; only the *planning* target is
      // relaxed when that cell is physically held by someone else.
      const goal = this.freeGoalNear(trueGoal, r.id, queuedFor === trueGoal, r.cell);
      if (goal === r.cell) {
        // Already waiting as close as the traffic allows: hold the slot, and
        // let planners later in this tick see it as taken.
        r.waitingFor = trueGoal;
        this.table.reserveStanding(r.cell, r.id);
        this.table.reserveVertex(r.cell, this.macroStep + 1, r.id);
        if (this.collecting()) {
          this.congestion.accumulate(grid.centreX(r.cell), grid.centreY(r.cell), this.macroDt);
        }
        continue;
      }

      const planValid =
        r.path !== null &&
        r.plannedGoal === goal &&
        r.pathIndex + 1 < r.path.length &&
        r.path[r.pathIndex] === r.cell &&
        r.planAge < Math.max(2, Math.floor(this.mapf.window / 2));

      if (planValid && r.path) {
        // Re-commit the remaining path so later planners route around it.
        for (let k = r.pathIndex; k < r.path.length; k++) {
          this.table.reserveVertex(r.path[k], this.macroStep + (k - r.pathIndex), r.id);
          if (k > r.pathIndex) {
            this.table.reserveEdge(r.path[k - 1], r.path[k], this.macroStep + (k - r.pathIndex), r.id);
          }
        }
      } else {
        // Escalation: a robot stuck for several ticks may plan through
        // lower-priority parked robots. The execution guard below still
        // forbids actually entering an occupied cell.
        const ignoreBelow = r.blockedTicks > 6 ? r.id - 1 : -1;
        if (r.blockedTicks > 6) this.deadlockBreaks++;
        const plan = spaceTimeAStar(
          grid,
          r.cell,
          goal,
          this.macroStep,
          this.table,
          r.id,
          r.heading,
          this.mapf,
          ignoreBelow,
          this.heuristicFor(goal),
        );
        if (!plan || plan.cells.length < 2) {
          r.path = null;
          r.blockedTicks++;
          r.priority = Math.min(50, r.priority + 1);
          this.replanFailures++;
          this.table.reserveVertex(r.cell, this.macroStep + 1, r.id);
          if (this.collecting()) {
            this.congestion.accumulate(grid.centreX(r.cell), grid.centreY(r.cell), this.macroDt);
          }
          r.blockedTime += this.macroDt;
          continue;
        }
        this.table.commit(plan, r.id);
        r.path = plan.cells;
        r.pathIndex = 0;
        r.plannedGoal = goal;
        r.planAge = 0;
      }

      const path = r.path;
      if (!path || r.pathIndex + 1 >= path.length) continue;
      const next = path[r.pathIndex + 1];
      if (next === r.cell) {
        // A planned wait: the plan advances, the robot does not. This used to
        // fall through to the move below, which booked a metre of travel and
        // — worse — made a robot that could only ever plan "wait here" look
        // like it was making progress, so nothing ever routed around it.
        r.pathIndex++;
        r.planAge++;
        this.table.reserveVertex(r.cell, this.macroStep + 1, r.id);
        continue;
      }
      const dir = dirBetween(grid, r.cell, next);
      if (dir >= 0 && r.heading !== dir && this.mapf.turnPenalty > 0) {
        // Rotate in place for this tick.
        r.heading = dir;
        r.rotating = true;
        r.blockedTicks = 0;
        r.priority = Math.max(0, r.priority - 1);
        r.planAge++;
        this.table.reserveVertex(r.cell, this.macroStep + 1, r.id);
        continue;
      }

      const holder = occupiedBy.get(next);
      if (holder !== undefined && holder !== r.id) {
        // Target cell is physically taken; hold position and replan next tick.
        r.blockedTicks++;
        r.priority = Math.min(50, r.priority + 1);
        r.blockedTime += this.macroDt;
        r.planAge = this.mapf.window; // force a fresh plan
        this.table.reserveVertex(r.cell, this.macroStep + 1, r.id);
        if (this.collecting()) {
          this.congestion.accumulate(grid.centreX(r.cell), grid.centreY(r.cell), this.macroDt);
        }
        continue;
      }

      const waitedTicks = r.blockedTicks;
      occupiedBy.delete(r.cell);
      occupiedBy.set(next, r.id);
      r.prevCell = r.cell;
      r.cell = next;
      r.stillTicks = 0;
      r.pathIndex++;
      r.planAge++;
      r.progress = 0;
      if (dir >= 0) r.heading = dir;
      r.blockedTicks = 0;
      r.priority = Math.max(0, r.priority - 1);
      r.distance += this.layout.cellSize;
      r.movingTime += this.macroDt;
      if (this.collecting()) {
        this.traffic.accumulate(grid.centreX(next), grid.centreY(next), 1);
        this.waitPerMove.push(waitedTicks);
      }
      if (r.cell === trueGoal) this.arrive(r);
    }
  }

  /** State transition on reaching the current goal. */
  private arrive(r: Robot): void {
    switch (r.state) {
      case RState.ToPick: {
        r.path = null;
        r.state = RState.Lifting;
        r.timer = this.liftTime;
        if (r.task) r.task.pickedT = this.t;
        break;
      }
      case RState.ToStation: {
        this.stations[r.task ? r.task.stationIndex : 0]?.arrive(r.id, this.t);
        r.state = RState.AtStation;
        break;
      }
      case RState.Returning: {
        r.state = RState.Idle;
        r.task = null;
        if (this.batteryOn && shouldCharge(r.soc, this.battery, false)) this.tryCharge(r);
        break;
      }
      case RState.ToCharger: {
        r.state = RState.Charging;
        break;
      }
      default:
        break;
    }
  }

  // ----------------------------------------------------------------- services
  private updateServices(): void {
    for (const r of this.robots) {
      if (r.state === RState.Lifting) {
        r.timer -= this.dt;
        if (r.timer <= 0) r.state = RState.ToStation;
      } else if (r.state === RState.Charging) {
        r.soc = clamp(r.soc + (this.battery.chargeRate * this.dt) / this.battery.capacity, 0, 1);
        r.chargingTime += this.dt;
        if (!shouldCharge(r.soc, this.battery, true)) r.state = RState.Idle;
      } else if (r.state === RState.Idle) {
        r.idleTime += this.dt;
      }
      if (this.batteryOn) {
        const drain =
          r.state === RState.Charging
            ? 0
            : r.state === RState.Idle
              ? this.battery.drainIdle
              : this.battery.drainDrive;
        r.soc = clamp(r.soc - (drain * this.dt) / this.battery.capacity, 0, 1);
      }
    }

    for (let s = 0; s < this.stations.length; s++) {
      const sp = this.stations[s];
      sp.update(
        this.dt,
        this.t,
        (robotId) => {
          const r = this.robots.find((x) => x.id === robotId);
          const lines = r?.task?.lines ?? 1;
          return pickServiceTime(lines, this.pickBase, this.pickPerLine, this.rng);
        },
        () => true,
      );
      for (const robotId of sp.completed) {
        const r = this.robots.find((x) => x.id === robotId);
        if (!r) continue;
        if (r.task) {
          this.tasks.finish(r.task, this.t);
          if (this.collecting()) {
            this.cycleHist.push(this.t - r.task.createdT);
            this.taskRate.mark();
            this.lineRate.mark(r.task.lines);
            this.linesCollected += r.task.lines;
            this.travelPerTask.push(r.distance);
          }
        }
        r.state = RState.Returning;
      }
    }
  }

  // ----------------------------------------------------------------- stepping
  step(): void {
    this.generateOrders();
    this.dispatch();
    this.subStep++;
    if (this.subStep >= this.moveSteps) {
      this.subStep = 0;
      this.macroStep++;
      this.planningTick();
    }
    const frac = this.moveSteps > 0 ? this.dt / this.macroDt : 1;
    for (const r of this.robots) {
      if (r.progress < 1) r.progress = Math.min(1, r.progress + frac);
    }
    this.updateServices();
    this.sampleMetrics();
    this.t += this.dt;
    this.stepIndex++;
  }

  private sampleMetrics(): void {
    this.taskRate.update(this.dt);
    this.lineRate.update(this.dt);
    let q = 0;
    for (const sp of this.stations) q += sp.queue.length;
    this.queueLen.observe(q, this.dt);
    this.backlog.observe(this.tasks.pending.length, this.dt);
  }

  // ---------------------------------------------------------------- reporting
  world(): WorldDescriptor {
    return {
      scenarioId: 'warehouse',
      bounds: this.layout.bounds,
      levels: [{ id: 'floor', label: '库区地面', z: 0 }],
      blocks: this.layout.blocks,
      paths: this.layout.paths,
      markers: this.layout.markers,
      fields: [
        {
          id: 'congestion',
          label: '拥堵等待累积',
          nx: this.congestion.nx,
          ny: this.congestion.ny,
          cell: FIELD_CELL,
          originX: 0,
          originY: 0,
          z: 0.04,
          unit: 's/m²',
          vmax: 40,
          palette: 'wait',
        },
        {
          id: 'traffic',
          label: '通行频次',
          nx: this.traffic.nx,
          ny: this.traffic.ny,
          cell: FIELD_CELL,
          originX: 0,
          originY: 0,
          z: 0.03,
          unit: '次/m²',
          vmax: 160,
          palette: 'speed',
        },
      ],
      agentKinds: [
        { id: KIND_AMR, label: 'AMR（空载）', shape: 'amr', size: [0.9, 1.1, 0.35], color: 0x94a3b8, capacity: 300 },
        { id: KIND_AMR_LOADED, label: 'AMR（载货架）', shape: 'amr', size: [1.1, 1.3, 1.9], color: 0x38bdf8, capacity: 300 },
      ],
      notes: [
        '机器人按栅格许可移动（cell-locked），路径规划为带时空预约表的窗口化协同 A*（WHCA*）',
        `单格通行时间 ${this.macroDt.toFixed(2)} s，规划节拍 = ${this.moveSteps} 个仿真步`,
        '布局、订单曲线与 SKU 热度可由案例数据给定（见 docs/DATA-INTEGRATION.md）',
        ...this.dataNotes,
      ],
    };
  }

  snapshot(): SnapshotData {
    const b = this.builder;
    b.begin();
    const g = this.layout.grid;
    for (const r of this.robots) {
      const p = clamp(r.progress, 0, 1);
      const x = g.centreX(r.prevCell) + (g.centreX(r.cell) - g.centreX(r.prevCell)) * p;
      const y = g.centreY(r.prevCell) + (g.centreY(r.cell) - g.centreY(r.prevCell)) * p;
      const loaded = r.state === RState.ToStation || r.state === RState.AtStation;
      b.add(
        r.id,
        x,
        y,
        0,
        r.heading === 0 ? 0 : r.heading === 1 ? Math.PI : r.heading === 2 ? Math.PI / 2 : -Math.PI / 2,
        r.progress < 1 ? this.layout.cellSize / this.macroDt : 0,
        loaded ? KIND_AMR_LOADED : KIND_AMR,
        r.state,
      );
    }
    b.field('congestion', this.congestion.snapshot());
    b.field('traffic', this.traffic.snapshot());
    for (const [k, v] of Object.entries(this.liveKpis())) b.kpi(k, v);
    return b.end(this.t, this.stepIndex);
  }

  private liveKpis(): Record<string, number> {
    let working = 0;
    let blocked = 0;
    let charging = 0;
    let socSum = 0;
    for (const r of this.robots) {
      if (r.state === RState.Charging || r.state === RState.ToCharger) charging++;
      else if (r.task !== null) working++;
      if (r.blockedTicks > 0) blocked++;
      socSum += r.soc;
    }
    const n = Math.max(1, this.robots.length);
    const stationUtil =
      this.stations.reduce((a, s) => a + s.utilisation, 0) / Math.max(1, this.stations.length);
    return {
      t: round(this.t, 1),
      throughput: round(this.taskRate.perHour, 0),
      linesPerHour: round(this.lineRate.perHour, 0),
      cycleMean: round(this.tasks.meanCycle, 1),
      cycleP95: round(this.cycleHist.percentile(0.95), 1),
      backlog: this.tasks.pending.length,
      oldestAge: round(this.tasks.oldestAge(this.t), 0),
      robotUtil: round((working / n) * 100, 1),
      blockedShare: round((blocked / n) * 100, 1),
      chargingShare: round((charging / n) * 100, 1),
      stationUtil: round(stationUtil * 100, 1),
      stationQueue: this.stations.reduce((a, s) => a + s.queue.length, 0),
      soc: round((socSum / n) * 100, 1),
      completed: this.tasks.completed,
      latePct: this.tasks.completed > 0 ? round((this.tasks.late / this.tasks.completed) * 100, 1) : 0,
    };
  }

  summary(): Record<string, number> {
    const live = this.liveKpis();
    // Analytic companions: the station bank as M/M/c, and Little's law over the
    // order backlog. If the simulated station wait and the Erlang-C wait
    // disagree wildly, the fleet — not the station — is the constraint.
    const lambda = this.orderRate / 3600 / Math.max(1, this.stations.length);
    const mu = 1 / Math.max(1, this.pickBase + this.linesPerOrder * this.pickPerLine);
    const mmc = mmcWait(lambda, mu, 1);
    const elapsed = Math.max(1e-6, this.t - Math.min(this.t, this.warmup));
    const fleetSeconds = elapsed * Math.max(1, this.robots.length);
    void this.linesCollected;
    const movingTotal = this.robots.reduce((a, r) => a + r.movingTime, 0);
    const blockedTotal = this.robots.reduce((a, r) => a + r.blockedTime, 0);
    return {
      ...live,
      // Time averages for reporting; the live EMA stays on the chart.
      throughput: round(this.taskRate.average(elapsed), 0),
      linesPerHour: round(this.lineRate.average(elapsed), 0),
      throughputLive: round(this.taskRate.perHour, 0),
      movingShare: round((movingTotal / fleetSeconds) * 100, 1),
      blockedTimeShare: round((blockedTotal / fleetSeconds) * 100, 1),
      waitTicksPerMove: round(this.waitPerMove.mean, 3),
      travelPerTask: round(this.travelPerTask.mean, 1),
      meanBacklog: round(this.backlog.mean, 2),
      peakBacklog: round(this.backlog.peak, 0),
      meanStationQueue: round(this.queueLen.mean, 2),
      stationWaitMmc: Number.isFinite(mmc) ? round(mmc, 1) : 9999,
      littleError: round(
        littlesLawError(this.backlog.mean + this.tasks.active.size, this.taskRate.perHour, this.tasks.meanCycle),
        3,
      ),
      replanFailures: this.replanFailures,
      deadlockBreaks: this.deadlockBreaks,
      macroDt: round(this.macroDt, 2),
      sampled: this.tasks.completed,
    };
  }
}

const params: ParamDef[] = [
  { key: 'rackBlocks', label: '货架区块数', group: '仓库布局', type: 'number', min: 3, max: 16, step: 1, unit: '组', supersededBy: 'map' },
  { key: 'blockLength', label: '区块长度', group: '仓库布局', type: 'number', min: 10, max: 60, step: 2, unit: 'm', supersededBy: 'map' },
  { key: 'aisleWidth', label: '拣选巷道宽度', group: '仓库布局', type: 'number', min: 1, max: 4, step: 1, unit: 'm', supersededBy: 'map' },
  { key: 'crossAisleEvery', label: '横向通道间距', group: '仓库布局', type: 'number', min: 0, max: 30, step: 2, unit: 'm', supersededBy: 'map' },
  { key: 'stations', label: '拣选工位数', group: '仓库布局', type: 'number', min: 1, max: 10, step: 1, unit: '个', supersededBy: 'map' },
  { key: 'chargers', label: '充电位数', group: '仓库布局', type: 'number', min: 1, max: 12, step: 1, unit: '个', supersededBy: 'map' },
  { key: 'abcSkew', label: 'ABC 热区集中度', group: '仓库布局', type: 'number', min: 20, max: 90, step: 5, unit: '%', supersededBy: 'pickCurve' },

  { key: 'robots', label: 'AMR 数量', group: '设备', type: 'number', min: 2, max: 120, step: 1, unit: '台' },
  { key: 'robotSpeed', label: 'AMR 行驶速度', group: '设备', type: 'number', min: 0.4, max: 2.5, step: 0.1, unit: 'm/s' },
  {
    key: 'turnCost',
    label: '转向占用一个规划节拍',
    group: '设备',
    type: 'bool',
    help: '机器人原地转 90 度时停一个节拍（约等于一次单格通行时间）',
  },
  { key: 'liftTime', label: '顶升/取货时间', group: '设备', type: 'number', min: 1, max: 20, step: 0.5, unit: 's' },
  { key: 'battery', label: '启用电量与充电', group: '设备', type: 'bool' },
  { key: 'batteryLow', label: '低电阈值', group: '设备', type: 'number', min: 5, max: 50, step: 5, unit: '%' },
  { key: 'batteryResume', label: '离桩阈值', group: '设备', type: 'number', min: 50, max: 100, step: 5, unit: '%' },

  { key: 'orderRate', label: '订单到达率', group: '订单', type: 'number', min: 60, max: 3000, step: 20, unit: '单/h' },
  { key: 'linesPerOrder', label: '单均行数', group: '订单', type: 'number', min: 1, max: 8, step: 0.1, unit: '行' },
  { key: 'pickBase', label: '工位固定作业时间', group: '订单', type: 'number', min: 2, max: 30, step: 1, unit: 's' },
  { key: 'pickPerLine', label: '每行作业时间', group: '订单', type: 'number', min: 1, max: 20, step: 0.5, unit: 's' },
  { key: 'dueSlack', label: '订单时限', group: '订单', type: 'number', min: 120, max: 3600, step: 60, unit: 's' },
  {
    key: 'profile',
    label: '订单时变曲线',
    group: '订单',
    type: 'enum',
    options: PROFILE_OPTIONS,
    sweepable: false,
  },

  {
    key: 'dispatchRule',
    label: '任务分配规则',
    group: '调度',
    type: 'enum',
    options: [
      { value: 'fifo', label: 'FIFO（按订单先后）' },
      { value: 'nearest', label: '最近优先（吞吐最大）' },
      { value: 'regret', label: '后悔值拍卖（均衡）' },
      { value: 'deadline', label: '时限加权（保交付）' },
    ],
    sweepable: false,
  },
  { key: 'planWindow', label: '路径规划窗口', group: '调度', type: 'number', min: 16, max: 96, step: 8, unit: '步' },
  {
    key: 'stationBuffer',
    label: '单工位在途上限',
    group: '调度',
    type: 'number',
    min: 2,
    max: 12,
    step: 1,
    unit: '台',
    help: '同时派往一个工位的机器人上限（含正在作业的一台），相当于工位前的缓冲位数；超出的订单留在待分配池',
  },

  { key: 'warmup', label: '预热时间（不计入指标）', group: '运行', type: 'number', min: 0, max: 1200, step: 60, unit: 's' },
  { key: 'horizon', label: '仿真时长', group: '运行', type: 'number', min: 600, max: 14400, step: 300, unit: 's', sweepable: false },
  DATA_PARAM,
];

const defaults: ParamValues = {
  data: {},
  rackBlocks: 8,
  blockLength: 28,
  aisleWidth: 2,
  crossAisleEvery: 10,
  stations: 4,
  chargers: 4,
  abcSkew: 60,
  robots: 24,
  robotSpeed: 1.2,
  turnCost: true,
  liftTime: 4,
  battery: true,
  batteryLow: 25,
  batteryResume: 85,
  orderRate: 900,
  linesPerOrder: 2.4,
  pickBase: 8,
  pickPerLine: 4,
  dueSlack: 600,
  profile: 'flat',
  dispatchRule: 'regret',
  planWindow: 48,
  stationBuffer: 6,
  warmup: 300,
  horizon: 3600,
};

const kpis: KpiDef[] = [
  { key: 'linesPerHour', label: '拣选行吞吐', unit: '行/h', better: 'higher', decimals: 0, headline: true },
  { key: 'throughput', label: '订单吞吐', unit: '单/h', better: 'higher', decimals: 0, headline: true },
  { key: 'cycleP95', label: '95% 订单周转', unit: 's', better: 'lower', decimals: 0, headline: true },
  { key: 'robotUtil', label: 'AMR 有效利用率', unit: '%', better: 'higher', decimals: 1, headline: true },
  { key: 'blockedShare', label: '受阻机器人占比', unit: '%', better: 'lower', decimals: 1 },
  { key: 'stationUtil', label: '工位利用率', unit: '%', better: 'higher', decimals: 1 },
  { key: 'backlog', label: '待分配订单', unit: '单', better: 'lower', decimals: 0 },
  { key: 'latePct', label: '超期订单占比', unit: '%', better: 'lower', decimals: 1 },
  { key: 'chargingShare', label: '充电中占比', unit: '%', better: 'lower', decimals: 1 },
  { key: 'stationWaitMmc', label: 'M/M/1 解析等待（校核）', unit: 's', better: 'none', decimals: 1 },
];

export const warehouseModule: ScenarioModule = {
  id: 'warehouse',
  name: '仓储设施 · 设备运行',
  blurb:
    'AMR 货到人仓库推演：窗口化协同 A*（WHCA*）多机器人路径规划 + 四种任务分配规则 + 电量调度，输出吞吐、周转、利用率与拥堵热力。',
  horizon: 3600,
  params,
  defaults,
  kpis,
  validateData: validateWarehouseData,
  describeData: describeWarehouseData,
  presets: [
    { id: 'base', label: '基准：24 台 AMR', values: { ...defaults } },
    {
      id: 'scale',
      label: '扩机队：48 台（看边际收益）',
      note: '机器人翻倍，观察吞吐是否同比提升',
      values: { ...defaults, robots: 48, orderRate: 1800 },
    },
    {
      id: 'congested',
      label: '窄巷道拥堵',
      note: '单宽巷道 + 无横通道',
      values: { ...defaults, aisleWidth: 1, crossAisleEvery: 0, robots: 36, orderRate: 1200 },
    },
    {
      id: 'wave',
      label: '波次峰值',
      note: '脉冲订单，检验工位与机队弹性',
      values: { ...defaults, orderRate: 1500, profile: 'surge', stations: 3 },
    },
    {
      id: 'slotting',
      label: '慢位存储对照',
      note: 'ABC 集中度降到 25%，量化货位优化价值',
      values: { ...defaults, abcSkew: 25, orderRate: 1200 },
    },
  ],
  create(values, seed) {
    return new WarehouseScenario({ ...defaults, ...values }, seed);
  },
};
