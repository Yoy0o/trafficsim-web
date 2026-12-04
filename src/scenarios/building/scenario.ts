import {
  type ParamValues,
  type Scenario,
  type SnapshotData,
  type WorldDescriptor,
  bool,
  dataOf,
  num,
  str,
} from '../../core/types';
import { Rng, logitChoice } from '../../core/rng';
import { clamp, round } from '../../core/math';
import { Histogram, TimeAverage, Welford, bandOf, littlesLawError, mmcWait } from '../../core/metrics';
import { PoissonSource, resolveProfile } from '../../core/demand';
import { FieldAccumulator } from '../../core/field-accumulator';
import { SnapshotBuilder } from '../../core/snapshot';
import { RateMeter } from '../../core/metrics';
import {
  DEFAULT_PED_PARAMS,
  FRUIN_LOS_BANDS,
  PedState,
  PedStore,
  PedestrianEngine,
  doorCapacity,
  sampleFreeSpeed,
} from '../../models/pedestrian';
import { ServicePoint } from '../../models/service-point';
import { LEVEL_HEIGHT, buildBuilding, buildFieldTable, type BuildingLayout, type FieldTable } from './layout';
import { buildFromPlan, parseFloorPlan } from './plan';
import { parseShares } from './data';

/** Radius around a unit's doorway that is kept for walking, m. */
const DOOR_APRON = 3.5;

/** Whether a point lies within `radius` of any of the unit's doorways. */
function inDoorApron(zone: { doors?: [number, number][] }, x: number, y: number, radius: number): boolean {
  return (zone.doors ?? []).some(([dx, dy]) => Math.hypot(x - dx, y - dy) <= radius);
}

const KIND_VISITOR = 0;
const KIND_STAFF = 1;
const FIELD_CELL = 1.5;

/** Goal kinds held in `PedStore.tag`. */
const Goal = {
  Zone: 0,
  Portal: 1,
  Exit: 2,
  Security: 3,
} as const;

interface Plan {
  /** Remaining zone ids to visit. */
  zones: number[];
  /** Sink zone visited last (the visitor leaves the model there), or -1. */
  sink: number;
  /** Pre-movement delay once the alarm sounds, s. */
  evacDelay: number;
  /** True once the agent has been retargeted to an exit by the alarm. */
  evacuating: boolean;
  /** Set when the first destination is reached, for the walk-time KPI. */
  reachedFirst: boolean;
  /** Dwell anchor inside the current zone. */
  dx: number;
  dy: number;
}

export class BuildingScenario implements Scenario {
  readonly dt = 0.1;
  private t = 0;
  private stepIndex = 0;
  private readonly rng: Rng;
  private readonly layout: BuildingLayout;
  private readonly fields: FieldTable;
  private readonly store = new PedStore(6144);
  /** One engine per floor plate: each integrates against its own grid. */
  private readonly engines: PedestrianEngine[] = [];
  /** Floor field index for walking up to each entrance's screening bank. */
  private readonly securityField: number[] = [];
  private readonly builder = new SnapshotBuilder(6144);
  private readonly densityFields: FieldAccumulator[] = [];
  private readonly plans = new Map<number, Plan>();

  private readonly security: ServicePoint[] = [];
  private readonly portalQueues: ServicePoint[] = [];
  private readonly exitDoors: ServicePoint[] = [];
  private readonly sources: PoissonSource[] = [];

  private readonly dwellMean: number;
  private readonly visitsMean: number;
  private readonly upShare: number;
  private readonly securityEnabled: boolean;
  private readonly securityTime: number;
  private readonly warmup: number;
  private readonly horizon: number;
  private readonly arrivalRate: number;
  private readonly evacAt: number;
  private readonly preMovementMean: number;
  private readonly exitTheta: number;

  // Metrics.
  private readonly walkTime = new Welford();
  private readonly timeInSystem = new Welford();
  private readonly densityExperienced = new Histogram(0, 6, 60);
  private readonly occupancy = new TimeAverage();
  private readonly exitFlow = new RateMeter(120);
  private readonly entryFlow = new RateMeter(120);
  private enteredCollected = 0;
  private alarm = false;
  private occupantsAtAlarm = 0;
  private evacuated = 0;
  private rset95 = 0;
  private rset99 = 0;
  private peakDensity = 0;
  private exited = 0;
  private balked = 0;
  private readonly dataNotes: string[] = [];
  /** Arrival share of the busiest entrance, for the analytic M/M/c check. */
  private readonly maxEntranceShare: number;

  constructor(values: ParamValues, seed: number) {
    this.rng = new Rng(seed);
    const cell = 0.5;
    const data = dataOf(values);
    const plan = data.plan !== undefined ? parseFloorPlan(data.plan) : null;
    if (plan) {
      this.layout = buildFromPlan(plan, {
        travel: num(values, 'escalatorTravel', 22),
        rate: num(values, 'escalatorRate', 1.1),
      });
      this.dataNotes.push(
        `布局来自案例数据的楼层平面（${plan.width}×${plan.height} m，${plan.levels.length} 层，栅格 ${plan.cell} m），已通过连通性检查`,
      );
    } else {
      this.layout = buildBuilding({
        width: num(values, 'width', 120),
        height: num(values, 'height', 80),
        cell,
        corridorWidth: num(values, 'corridorWidth', 14),
        shopsPerBand: Math.round(num(values, 'shopsPerBand', 6)),
        exitWidth: num(values, 'exitWidth', 6),
        escalators: Math.round(num(values, 'escalators', 2)),
        escalatorTravel: num(values, 'escalatorTravel', 22),
        escalatorRate: num(values, 'escalatorRate', 1.1),
      });
    }
    this.fields = buildFieldTable(this.layout);
    const pedParams = {
      ...DEFAULT_PED_PARAMS,
      socialA: num(values, 'socialA', DEFAULT_PED_PARAMS.socialA),
      fdWeight: num(values, 'fdWeight', 85) / 100,
    };
    for (let level = 0; level < this.layout.grids.length; level++) {
      this.engines.push(new PedestrianEngine(pedParams, this.layout.bounds, 6144));
    }

    this.dwellMean = num(values, 'dwellMean', 420);
    this.visitsMean = num(values, 'visitsMean', 2.2);
    this.upShare = num(values, 'upShare', 45) / 100;
    this.securityEnabled = bool(values, 'securityEnabled', true);
    this.securityTime = num(values, 'securityTime', 6);
    this.warmup = num(values, 'warmup', 300);
    this.horizon = num(values, 'horizon', 3600);
    this.arrivalRate = num(values, 'arrivalRate', 4800);
    this.evacAt = num(values, 'evacAt', 0);
    this.preMovementMean = num(values, 'preMovement', 60);
    this.exitTheta = num(values, 'exitTheta', 20);

    const profile = resolveProfile(str(values, 'profile', 'am-peak'), data);
    if (profile.id === 'custom') this.dataNotes.push('客流时变曲线为案例数据中的实测曲线（时间均值归一为 1）');
    const mains = this.layout.entrances;
    // Arrival split: explicit shares from the case, else what the layout says.
    const override = parseShares(data.entranceShares);
    const weights = mains.map((e, i) => (override ? (override[i] ?? 0) : e.share));
    const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
    if (override) this.dataNotes.push('各入口客流分担比例来自案例数据');
    this.maxEntranceShare = Math.max(...weights.map((w) => w / weightSum), 1 / Math.max(1, mains.length));
    for (let i = 0; i < mains.length; i++) {
      this.sources.push(
        new PoissonSource((this.arrivalRate * weights[i]) / weightSum, this.rng.fork(300 + i), profile, this.horizon),
      );
    }
    // Security screening just inside each main entrance.
    const lanes = Math.round(num(values, 'securityLanes', 4));
    for (let i = 0; i < mains.length; i++) {
      const [ix, iy] = mains[i].inward;
      // People coming in keep to one half of the doorway and people going out
      // take the other, as at any staffed entrance. With both on the centre
      // line, the screening queue (which stands still) sat exactly where the
      // exit stream needed to pass, and at ~3800 P/h the doorway locked solid.
      const width = this.layout.exits[mains[i].exitId].width;
      const e = {
        x: mains[i].x + iy * (width / 4),
        y: mains[i].y - ix * (width / 4),
      };
      this.entryPoints.push({
        x: e.x,
        y: e.y,
        spread: Math.max(0.4, Math.min(2.5, width / 4 - 0.3)),
      });
      const sx = e.x + ix * 3.5;
      const sy = e.y + iy * 3.5;
      this.security.push(
        new ServicePoint(`sec-${i}`, sx, sy, lanes, {
          qx: -ix,
          qy: -iy,
          spacing: 0.6,
          // A physical waiting area, not an unbounded buffer: past this the
          // scenario reports balking instead of pretending people queue.
          capacity: 180,
        }),
      );
      // Screening needs its own floor field: arrivals walk to the bank, not to
      // whichever goal happened to be at field index 0.
      const grid = this.layout.grids[0];
      this.securityField.push(this.fields.add(`s${i}`, grid.potential([grid.at(sx, sy)])));
    }
    for (const portal of this.layout.portals) {
      const servers = Math.max(1, Math.ceil(portal.rate * portal.travel));
      this.portalQueues.push(
        new ServicePoint(`portal-${portal.id}`, portal.bx, portal.by, servers, {
          // The line forms behind the boarding point, away from the run.
          qx: (portal.bx - portal.ax) / Math.max(1e-6, Math.hypot(portal.bx - portal.ax, portal.by - portal.ay)),
          qy: (portal.by - portal.ay) / Math.max(1e-6, Math.hypot(portal.bx - portal.ax, portal.by - portal.ay)),
          spacing: 0.5,
          capacity: 400,
        }),
      );
    }
    for (const door of this.layout.exits) {
      // One door = one server whose service time is the reciprocal of the
      // specific-flow capacity; that reproduces the measured door throughput
      // (~1.2 P/m/s) instead of letting an unlimited number of people merge.
      const rate = doorCapacity(door.width);
      this.exitDoors.push(
        new ServicePoint(`exit-${door.id}`, door.x, door.y, 1, {
          qx: door.x < 1 ? 1 : door.x > this.layout.width - 1 ? -1 : 0,
          qy: door.y < 1 ? 1 : door.y > this.layout.height - 1 ? -1 : 0,
          spacing: 0.45,
          capacity: 2000,
        }),
      );
      this.exitServiceTime.push(1 / Math.max(0.2, rate));
    }

    for (let level = 0; level < this.layout.grids.length; level++) {
      const nx = Math.ceil(this.layout.width / FIELD_CELL);
      const ny = Math.ceil(this.layout.height / FIELD_CELL);
      this.densityFields.push(new FieldAccumulator(nx, ny, FIELD_CELL, 0, 0));
    }
  }

  private readonly exitServiceTime: number[] = [];
  /** Where arrivals appear at each main entrance: the inbound half of the door. */
  private readonly entryPoints: { x: number; y: number; spread: number }[] = [];

  /**
   * Distance from a point to a door, treating the door as what it is — an
   * opening as wide as its clear width — rather than a point at its centre.
   * Someone leaving has reached the door wherever along it they arrive.
   */
  private doorDistance(door: { x: number; y: number; width: number }, x: number, y: number): number {
    const half = door.width / 2;
    const onSideWall = door.x < 1 || door.x > this.layout.width - 1;
    const dx = onSideWall ? x - door.x : Math.max(0, Math.abs(x - door.x) - half);
    const dy = onSideWall ? Math.max(0, Math.abs(y - door.y) - half) : y - door.y;
    return Math.hypot(dx, dy);
  }

  // ----------------------------------------------------------------- spawning
  private spawn(): void {
    for (let i = 0; i < this.sources.length; i++) {
      if (this.alarm) break; // doors are used for egress only once the alarm sounds
      const n = this.sources[i].sample(this.t, this.dt);
      for (let k = 0; k < n; k++) {
        const e = this.layout.entrances[i];
        // Jitter, but never into the door reveal or the wall band: an agent
        // that starts inside geometry has no floor-field gradient to follow.
        // Spread along the door line, shallow along the walking direction.
        const across = e.inward[0] !== 0;
        const entry = this.entryPoints[i];
        const spot = this.walkableNear(entry.x, entry.y, across ? 1.2 : entry.spread, across ? entry.spread : 1.2);
        const idx = this.store.spawn(
          spot[0],
          spot[1],
          this.rng.normalClamped(0.24, 0.02, 0.19, 0.3),
          sampleFreeSpeed(this.rng),
          0,
          this.t,
        );
        this.store.kind[idx] = this.rng.bool(0.06) ? KIND_STAFF : KIND_VISITOR;
        const itinerary = this.buildItinerary();
        const plan: Plan = {
          zones: itinerary.zones,
          sink: itinerary.sink,
          evacDelay: 0,
          evacuating: false,
          reachedFirst: false,
          dx: 0,
          dy: 0,
        };
        this.plans.set(this.store.id[idx], plan);
        if (this.securityEnabled) {
          this.setGoal(idx, Goal.Security, i);
        } else {
          this.nextGoal(idx);
        }
        if (this.collecting()) {
          this.entryFlow.mark();
          this.enteredCollected++;
        }
      }
    }
  }

  /** A jittered position near (x, y) that is on walkable floor. */
  private walkableNear(x: number, y: number, jx: number, jy: number): [number, number] {
    const grid = this.layout.grids[0];
    for (let attempt = 0; attempt < 8; attempt++) {
      const px = x + this.rng.range(-jx, jx);
      const py = y + this.rng.range(-jy, jy);
      if (!grid.isBlockedAt(px, py)) return [px, py];
    }
    const free = grid.nearestFreeCell(x, y);
    return free >= 0 ? [grid.centreX(free), grid.centreY(free)] : [x, y];
  }

  /**
   * Zone visit list: weighted by attractiveness. The generated mall biases the
   * choice by floor (`upShare`); an imported plan states attractiveness per
   * zone directly, so its weights are used as given. At most one sink zone is
   * kept, and it is always visited last — the visitor does not come back.
   */
  private buildItinerary(): { zones: number[]; sink: number } {
    const count = clamp(Math.round(this.rng.normalClamped(this.visitsMean, 0.9, 1, 6)), 1, 6);
    const zones: number[] = [];
    let sink = -1;
    const weights = this.layout.zones.map((z) =>
      this.layout.planned ? z.weight : z.weight * (z.level === 1 ? this.upShare : 1 - this.upShare),
    );
    for (let i = 0; i < count; i++) {
      const pick = this.rng.weighted(weights);
      if (this.layout.zones[pick].sink) {
        if (sink < 0) sink = pick;
      } else if (!zones.includes(pick)) zones.push(pick);
    }
    return { zones, sink };
  }

  // -------------------------------------------------------------------- goals
  private setGoal(i: number, goal: number, id: number): void {
    this.store.tag[i] = goal;
    this.store.dest[i] = id;
    this.store.state[i] = PedState.Walking;
    if (goal === Goal.Zone) {
      // Callers route to the zone's floor first (see nextGoal / headForLevel),
      // so by the time a zone becomes the goal the agent is standing on it.
      this.store.field[i] = this.fields.get(`z${id}`);
    } else if (goal === Goal.Portal) {
      this.store.field[i] = this.fields.get(`p${id}`);
    } else if (goal === Goal.Exit) {
      this.store.field[i] = this.fields.get(`e${id}`);
    } else {
      this.store.field[i] = this.securityField[id] ?? 0;
    }
  }

  /** Send an agent to an exit, going down a floor first when necessary. */
  private routeToExit(i: number): void {
    const level = this.store.level[i];
    const hasExit = this.layout.exits.some((e) => e.level === level);
    if (!hasExit) {
      const portal = this.choosePortal(i, level, 0);
      if (portal >= 0) {
        this.store.tag[i] = Goal.Portal;
        this.store.dest[i] = portal;
        this.store.field[i] = this.fields.get(`p${portal}`);
        this.store.state[i] = PedState.Walking;
        return;
      }
    }
    this.setGoal(i, Goal.Exit, this.chooseExit(i));
  }

  /** Advance the itinerary: next zone, else leave the building. */
  private nextGoal(i: number): void {
    const plan = this.plans.get(this.store.id[i]);
    if (!plan || plan.evacuating) {
      this.routeToExit(i);
      return;
    }
    // Zones on the agent's current level first — real visitors cluster their
    // trips by floor rather than riding the escalator repeatedly.
    const level = this.store.level[i];
    let pickIdx = plan.zones.findIndex((z) => this.layout.zones[z].level === level);
    if (pickIdx < 0) pickIdx = 0;
    if (plan.zones.length === 0) {
      if (plan.sink >= 0) {
        // A sink on another floor stays pending until the ride is over.
        if (this.headForLevel(i, this.layout.zones[plan.sink].level)) return;
        const sink = plan.sink;
        plan.sink = -1;
        this.setGoal(i, Goal.Zone, sink);
        return;
      }
      this.routeToExit(i);
      return;
    }
    const zone = plan.zones[pickIdx];
    // The destination is only consumed once the agent is on its floor. Taking
    // it off the list before the ride (as this used to) made every visitor
    // with a single upstairs destination ride up and come straight back down.
    if (this.headForLevel(i, this.layout.zones[zone].level)) return;
    plan.zones.splice(pickIdx, 1);
    this.setGoal(i, Goal.Zone, zone);
  }

  /**
   * If `target` is another floor, send the agent to a portal towards it and
   * return true; the caller keeps its destination pending.
   */
  private headForLevel(i: number, target: number): boolean {
    const level = this.store.level[i];
    if (target === level) return false;
    const portal = this.choosePortal(i, level, target);
    if (portal < 0) return false;
    this.store.tag[i] = Goal.Portal;
    this.store.dest[i] = portal;
    this.store.field[i] = this.fields.get(`p${portal}`);
    this.store.state[i] = PedState.Walking;
    return true;
  }

  /**
   * Portal choice: ride time plus queue penalty, as a logit. Any portal that
   * ends closer to the target floor is a candidate, so plans with more than
   * two levels route through the intermediate ones.
   */
  private choosePortal(i: number, from: number, to: number): number {
    const candidates = this.layout.portals.filter((p) => p.from === from && Math.abs(p.to - to) < Math.abs(from - to));
    if (candidates.length === 0) return -1;
    const utilities = candidates.map((p) => {
      const grid = this.layout.grids[from];
      const d = this.fields.distance(grid, this.fields.get(`p${p.id}`), this.store.x[i], this.store.y[i]);
      const q = this.portalQueues[p.id].queue.length / Math.max(1, p.rate);
      return -(Number.isFinite(d) ? d / Math.max(0.6, this.store.vFree[i]) : 400) - q;
    });
    return candidates[logitChoice(utilities, 8, this.rng)].id;
  }

  /**
   * Exit choice: walking time plus queue penalty, as a logit with scale
   * `exitTheta`. A low theta means everyone picks the "best" exit, which is the
   * classic evacuation failure mode (familiar main entrance overloads while
   * emergency doors sit idle); a high theta spreads the load. Exposing it is
   * the point — it is the single most consequential behavioural assumption in
   * any egress study.
   */
  private chooseExit(i: number): number {
    const level = this.store.level[i];
    const candidates = this.layout.exits.filter((e) => e.level === level);
    if (candidates.length === 0) return 0;
    const grid = this.layout.grids[level];
    const utilities = candidates.map((e) => {
      const d = this.fields.distance(grid, this.fields.get(`e${e.id}`), this.store.x[i], this.store.y[i]);
      const walk = Number.isFinite(d) ? d / Math.max(0.6, this.store.vFree[i]) : 600;
      const queue = this.exitDoors[e.id].queue.length * this.exitServiceTime[e.id];
      const familiarity = e.main ? 0 : this.alarm ? 8 : 60; // non-alarm: people use the way they came in
      return -(walk + queue + familiarity);
    });
    return candidates[logitChoice(utilities, this.exitTheta, this.rng)].id;
  }

  // ----------------------------------------------------------------- stepping
  step(): void {
    this.spawn();
    this.checkAlarm();
    this.updateGoals();
    this.stepFloors();
    this.updateServices();
    this.updateQueueMotion();
    this.sampleMetrics();
    this.t += this.dt;
    this.stepIndex++;
  }

  private collecting(): boolean {
    return this.t >= this.warmup;
  }

  /**
   * One engine pass per floor plate. Agents are stored together but each pass
   * owns only the agents on its level, so nobody is pushed around by the walls
   * or the crowd of a floor they are not standing on.
   */
  private stepFloors(): void {
    for (let level = 0; level < this.engines.length; level++) {
      this.engines[level].step(
        this.store,
        this.layout.grids[level],
        this.fields.fields,
        this.dt,
        (i) => this.store.state[i] !== PedState.Walking,
        (i) => this.store.level[i] === level && this.store.state[i] !== PedState.Riding,
      );
    }
  }

  private checkAlarm(): void {
    if (this.alarm || this.evacAt <= 0 || this.t < this.evacAt) return;
    this.alarm = true;
    this.occupantsAtAlarm = this.store.count;
    for (let i = 0; i < this.store.count; i++) {
      const plan = this.plans.get(this.store.id[i]);
      if (!plan) continue;
      // Pre-movement time (recognition + response), lognormal-ish. This
      // dominates total evacuation time in real buildings far more than
      // walking speed does.
      plan.evacDelay = Math.max(
        2,
        this.rng.normalClamped(this.preMovementMean, this.preMovementMean * 0.5, 2, this.preMovementMean * 3),
      );
    }
  }

  private updateGoals(): void {
    for (let i = this.store.count - 1; i >= 0; i--) {
      const id = this.store.id[i];
      const plan = this.plans.get(id);
      const state = this.store.state[i];

      // Alarm retargeting once the pre-movement delay has elapsed.
      if (this.alarm && plan && !plan.evacuating && this.t >= this.evacAt + plan.evacDelay) {
        plan.evacuating = true;
        plan.zones.length = 0;
        if (state === PedState.Queueing) this.leaveQueues(i);
        if (state !== PedState.Riding) this.routeToExit(i);
        continue;
      }

      if (state === PedState.Dwelling) {
        this.store.timer[i] -= this.dt;
        if (plan && (plan.dx !== 0 || plan.dy !== 0)) {
          const dx = plan.dx - this.store.x[i];
          const dy = plan.dy - this.store.y[i];
          const d = Math.hypot(dx, dy);
          if (d > 0.3) {
            const grid = this.layout.grids[this.store.level[i]];
            const v = Math.min(0.6, d / this.dt);
            const nx = this.store.x[i] + (dx / d) * v * this.dt;
            const ny = this.store.y[i] + (dy / d) * v * this.dt;
            if (!grid.isBlockedAt(nx, ny)) {
              this.store.x[i] = nx;
              this.store.y[i] = ny;
            }
          }
        }
        if (this.store.timer[i] <= 0) {
          const here = this.store.tag[i] === Goal.Zone ? this.layout.zones[this.store.dest[i]] : undefined;
          if (here?.sink && !(plan && plan.evacuating)) {
            // Boarded / admitted: the visitor leaves the model from this zone.
            if (this.collecting()) {
              this.timeInSystem.push(this.t - this.store.enterT[i]);
              this.exitFlow.mark();
            }
            this.exited++;
            this.plans.delete(id);
            this.store.remove(i);
            continue;
          }
          this.nextGoal(i);
        }
        continue;
      }
      if (state === PedState.Riding) {
        this.store.timer[i] = Math.max(0, this.store.timer[i] - this.dt);
        continue;
      }
      if (state !== PedState.Walking) continue;

      const goal = this.store.tag[i];
      if (goal === Goal.Security) {
        const sp = this.security[this.store.dest[i]];
        const d = Math.hypot(this.store.x[i] - sp.x, this.store.y[i] - sp.y);
        if (d < 14 && !sp.inService(id) && sp.placeOf(id) < 0) {
          if (sp.arrive(id, this.t)) this.store.state[i] = PedState.Queueing;
          else {
            this.balked++;
            this.nextGoal(i);
          }
        }
        continue;
      }
      if (goal === Goal.Zone) {
        const zone = this.layout.zones[this.store.dest[i]];
        if (
          this.store.level[i] === zone.level &&
          this.store.x[i] >= zone.rect[0] &&
          this.store.x[i] <= zone.rect[0] + zone.rect[2] &&
          this.store.y[i] >= zone.rect[1] &&
          this.store.y[i] <= zone.rect[1] + zone.rect[3] &&
          // Clear of the doorway first. A visitor who "arrives" on the
          // threshold turns into a slow-drifting obstacle in the one place
          // everybody else has to pass; enough of them and the door clots,
          // then the corridor outside it (seen 2.5 h into a rising afternoon).
          !inDoorApron(zone, this.store.x[i], this.store.y[i], DOOR_APRON)
        ) {
          this.store.state[i] = PedState.Dwelling;
          this.store.timer[i] = Math.max(
            10,
            this.rng.normalClamped(this.dwellMean * zone.dwellScale, this.dwellMean * 0.45, 15, this.dwellMean * 4),
          );
          // Pick a spot inside the unit and drift to it, so dwellers spread
          // through the shop rather than piling up in its doorway (which would
          // throttle everyone behind them).
          if (plan) {
            // ...and somewhere that is not the door apron either.
            for (let attempt = 0; attempt < 6; attempt++) {
              plan.dx = zone.rect[0] + this.rng.range(1, Math.max(1.2, zone.rect[2] - 1));
              plan.dy = zone.rect[1] + this.rng.range(1, Math.max(1.2, zone.rect[3] - 1));
              if (!inDoorApron(zone, plan.dx, plan.dy, DOOR_APRON + 1.5)) break;
            }
          }
          if (plan && !plan.reachedFirst) {
            plan.reachedFirst = true;
            if (this.collecting()) this.walkTime.push(this.t - this.store.enterT[i]);
          }
        }
        continue;
      }
      if (goal === Goal.Portal) {
        const portal = this.layout.portals[this.store.dest[i]];
        const sp = this.portalQueues[portal.id];
        if (Math.hypot(this.store.x[i] - portal.bx, this.store.y[i] - portal.by) < 2.2) {
          if (sp.arrive(id, this.t)) this.store.state[i] = PedState.Queueing;
        }
        continue;
      }
      if (goal === Goal.Exit) {
        const door = this.layout.exits[this.store.dest[i]];
        if (door.level !== this.store.level[i]) continue;
        const sp = this.exitDoors[door.id];
        if (this.doorDistance(door, this.store.x[i], this.store.y[i]) < 2.5) {
          if (sp.arrive(id, this.t)) this.store.state[i] = PedState.Queueing;
        }
      }
    }
  }

  private leaveQueues(i: number): void {
    const id = this.store.id[i];
    for (const sp of this.security) sp.drop(id);
    for (const sp of this.portalQueues) sp.drop(id);
    for (const sp of this.exitDoors) sp.drop(id);
  }

  private updateServices(): void {
    // Security screening.
    for (const sp of this.security) {
      sp.update(
        this.dt,
        this.t,
        () => Math.max(1, this.rng.normalClamped(this.securityTime, this.securityTime * 0.3, 1, this.securityTime * 3)),
        (id) => {
          const i = this.store.indexOf(id);
          if (i < 0) return true;
          return Math.hypot(this.store.x[i] - sp.x, this.store.y[i] - sp.y) < 3.2;
        },
      );
      for (const id of sp.completed) {
        const i = this.store.indexOf(id);
        if (i < 0) continue;
        this.nextGoal(i);
      }
    }
    // Escalators: service time is the ride time, so the bank of "servers" is
    // the number of people the run holds at once.
    for (const portal of this.layout.portals) {
      const sp = this.portalQueues[portal.id];
      const before = new Set(sp.queue);
      sp.update(
        this.dt,
        this.t,
        () => portal.travel,
        (id) => {
          const i = this.store.indexOf(id);
          if (i < 0) return true;
          return Math.hypot(this.store.x[i] - portal.bx, this.store.y[i] - portal.by) < 2.6;
        },
      );
      // Anyone who left the queue into service is now riding.
      for (const id of before) {
        if (!sp.inService(id)) continue;
        const i = this.store.indexOf(id);
        if (i < 0 || this.store.state[i] === PedState.Riding) continue;
        this.store.state[i] = PedState.Riding;
        this.store.timer[i] = portal.travel;
      }
      for (const id of sp.completed) {
        const i = this.store.indexOf(id);
        if (i < 0) continue;
        this.store.level[i] = portal.to;
        this.store.x[i] = portal.ax + this.rng.range(-0.6, 0.6);
        this.store.y[i] = portal.ay + this.rng.range(-0.6, 0.6);
        this.store.vx[i] = 0;
        this.store.vy[i] = 0;
        this.store.state[i] = PedState.Walking;
        const plan = this.plans.get(id);
        if (plan && plan.evacuating) this.routeToExit(i);
        else this.nextGoal(i);
      }
    }
    // Exit doors.
    for (const door of this.layout.exits) {
      const sp = this.exitDoors[door.id];
      sp.update(
        this.dt,
        this.t,
        () => this.exitServiceTime[door.id],
        (id) => {
          const i = this.store.indexOf(id);
          if (i < 0) return true;
          return this.doorDistance(door, this.store.x[i], this.store.y[i]) < 2.8;
        },
      );
      for (const id of sp.completed) {
        const i = this.store.indexOf(id);
        if (i < 0) continue;
        if (this.collecting()) {
          this.timeInSystem.push(this.t - this.store.enterT[i]);
          this.exitFlow.mark();
        }
        this.exited++;
        if (this.alarm) this.evacuated++;
        this.plans.delete(id);
        this.store.remove(i);
      }
    }
  }

  /** Queued agents walk up to their slot; the engine resolves overlaps. */
  private updateQueueMotion(): void {
    const slot: [number, number] = [0, 0];
    const walk = (sp: ServicePoint): void => {
      // Only steer the front of the queue into slots. Trying to lay out a
      // 600-person line fills the hall with a lattice of bodies that shoves
      // its own head away from the server, and the checkpoint then starves —
      // an artefact, not crowd behaviour. Beyond the visible line people
      // simply wait where they stand.
      const steer = Math.min(sp.queue.length, 30);
      for (let place = 0; place < steer; place++) {
        const i = this.store.indexOf(sp.queue[place]);
        if (i < 0) continue;
        sp.slotPosition(place, slot);
        const dx = slot[0] - this.store.x[i];
        const dy = slot[1] - this.store.y[i];
        const d = Math.hypot(dx, dy);
        if (d < 0.12) {
          this.store.vx[i] = 0;
          this.store.vy[i] = 0;
          continue;
        }
        const v = Math.min(0.9, d / this.dt);
        this.store.vx[i] = (dx / d) * v;
        this.store.vy[i] = (dy / d) * v;
        const nx = this.store.x[i] + this.store.vx[i] * this.dt;
        const ny = this.store.y[i] + this.store.vy[i] * this.dt;
        const grid = this.layout.grids[this.store.level[i]];
        if (!grid.isBlockedAt(nx, ny)) {
          this.store.x[i] = nx;
          this.store.y[i] = ny;
        }
      }
    };
    for (const sp of this.security) walk(sp);
    for (const sp of this.portalQueues) walk(sp);
    for (const sp of this.exitDoors) walk(sp);
  }

  private sampleMetrics(): void {
    this.exitFlow.update(this.dt);
    this.entryFlow.update(this.dt);
    this.occupancy.observe(this.store.count, this.dt);

    if (this.stepIndex % 5 === 0) {
      for (const f of this.densityFields) f.beginInstant();
      for (let i = 0; i < this.store.count; i++) {
        const level = this.store.level[i];
        if (this.store.state[i] === PedState.Riding) continue;
        this.densityFields[level]?.deposit(this.store.x[i], this.store.y[i], 1);
        if (this.collecting() && this.store.state[i] !== PedState.Dwelling) {
          const d = this.engines[level]?.density[i] ?? 0;
          this.densityExperienced.push(d);
          if (d > this.peakDensity) this.peakDensity = d;
        }
      }
      for (const f of this.densityFields) f.commitInstant(this.dt * 5, 4, true);
    }

    if (this.alarm && this.occupantsAtAlarm > 0) {
      const frac = this.evacuated / this.occupantsAtAlarm;
      if (this.rset95 === 0 && frac >= 0.95) this.rset95 = this.t - this.evacAt;
      if (this.rset99 === 0 && frac >= 0.99) this.rset99 = this.t - this.evacAt;
    }
  }

  // ---------------------------------------------------------------- reporting
  world(): WorldDescriptor {
    const markers = [...this.layout.markers];
    for (const sp of this.security) {
      markers.push({
        id: sp.id,
        x: sp.x,
        y: sp.y,
        z: 0,
        kind: 'station',
        label: '安检',
        color: 0xfbbf24,
        size: 1.2,
      });
    }
    return {
      scenarioId: 'building',
      bounds: this.layout.bounds,
      levels: this.layout.levelLabels.map((label, level) => ({
        id: `L${level + 1}`,
        label,
        z: level * LEVEL_HEIGHT,
      })),
      blocks: this.layout.blocks,
      paths: this.layout.paths,
      markers,
      fields: this.densityFields.map((f, level) => ({
        id: `density-L${level}`,
        label: `${this.layout.levelLabels[level] ?? `第 ${level + 1} 层`}人群密度`,
        nx: f.nx,
        ny: f.ny,
        cell: FIELD_CELL,
        originX: f.originX,
        originY: f.originY,
        z: level * LEVEL_HEIGHT + 0.08,
        unit: 'P/m²',
        vmax: 2.5,
        palette: 'density',
      })),
      agentKinds: [
        {
          id: KIND_VISITOR,
          label: '顾客',
          shape: 'person',
          size: [0.48, 0.48, 1.7],
          color: 0x7dd3fc,
          capacity: 4000,
        },
        {
          id: KIND_STAFF,
          label: '员工',
          shape: 'person',
          size: [0.48, 0.48, 1.75],
          color: 0xfcd34d,
          capacity: 400,
        },
      ],
      notes: [
        '布局默认参数化生成；楼层平面、客流曲线与入口分担可由案例数据给定（见 docs/DATA-INTEGRATION.md）',
        ...this.dataNotes,
        '微观为社会力模型，宏观速度-密度由 Weidmann 基本图锚定，服务水平按 Fruin 分级',
        '门口通行能力按 1.22 P/(m·s) 比流量设定，可与 SFPE/建筑设计规范核对',
      ],
    };
  }

  snapshot(): SnapshotData {
    const b = this.builder;
    b.begin();
    for (let i = 0; i < this.store.count; i++) {
      let z = this.store.level[i] * LEVEL_HEIGHT;
      let x = this.store.x[i];
      let y = this.store.y[i];
      if (this.store.state[i] === PedState.Riding) {
        const portal = this.layout.portals[this.store.dest[i]];
        if (portal) {
          const p = 1 - this.store.timer[i] / Math.max(0.1, portal.travel);
          // Two people boarding on the same step share a progress value, so
          // offset them across the run width (an escalator step holds two).
          const lane = (this.store.id[i] % 2 === 0 ? 0.3 : -0.3) * (portal.ax === portal.bx ? 1 : 0);
          x = portal.bx + (portal.ax - portal.bx) * p + lane;
          y = portal.by + (portal.ay - portal.by) * p + (lane === 0 ? (this.store.id[i] % 2 === 0 ? 0.3 : -0.3) : 0);
          z = portal.from * LEVEL_HEIGHT + (portal.to - portal.from) * LEVEL_HEIGHT * p;
        }
      }
      b.add(
        this.store.id[i],
        x,
        y,
        z,
        Math.atan2(this.store.vy[i], this.store.vx[i]),
        this.store.speed(i),
        this.store.kind[i],
        this.store.state[i],
      );
    }
    for (let level = 0; level < this.densityFields.length; level++) {
      b.field(`density-L${level}`, this.densityFields[level].snapshot());
    }
    for (const [k, v] of Object.entries(this.liveKpis())) b.kpi(k, v);
    return b.end(this.t, this.stepIndex);
  }

  private liveKpis(): Record<string, number> {
    const secWait = this.security.reduce((a, s) => a + s.meanWait, 0) / Math.max(1, this.security.length);
    const secUtil = this.security.reduce((a, s) => a + s.utilisation, 0) / Math.max(1, this.security.length);
    const secQueue = this.security.reduce((a, s) => a + s.queue.length, 0);
    const escWait = this.portalQueues.reduce((a, s) => a + s.meanWait, 0) / Math.max(1, this.portalQueues.length);
    const escQueue = this.portalQueues.reduce((a, s) => a + s.queue.length, 0);
    const d95 = this.densityExperienced.percentile(0.95);
    const los = bandOf(d95, FRUIN_LOS_BANDS);
    return {
      t: round(this.t, 1),
      occupancy: this.store.count,
      density95: round(d95, 2),
      densityPeak: round(this.peakDensity, 2),
      losIndex: FRUIN_LOS_BANDS.findIndex((x) => x.label === los.label),
      secWait: round(secWait, 1),
      secQueue,
      secUtil: round(secUtil * 100, 1),
      escWait: round(escWait, 1),
      escQueue,
      walkTime: round(this.walkTime.mean, 1),
      exitFlow: round(this.exitFlow.perHour, 0),
      entryFlow: round(this.entryFlow.perHour, 0),
      exited: this.exited,
      evacPct: this.occupantsAtAlarm > 0 ? round((this.evacuated / this.occupantsAtAlarm) * 100, 1) : 0,
      rset95: round(this.rset95, 0),
      rset99: round(this.rset99, 0),
      alarm: this.alarm ? 1 : 0,
    };
  }

  summary(): Record<string, number> {
    const live = this.liveKpis();
    // Analytic cross-checks: M/M/c for the screening bank, Little's law for
    // the whole building. Both are reported, not hidden, so a reviewer can see
    // whether the micro-simulation is behaving.
    const lanes = this.security[0]?.servers ?? 1;
    const bankRate = (this.arrivalRate * this.maxEntranceShare) / 3600;
    const mmc = mmcWait(bankRate, 1 / Math.max(0.5, this.securityTime), lanes);
    const collected = Math.max(1e-6, this.t - Math.min(this.t, this.warmup));
    return {
      ...live,
      exitFlow: round(this.exitFlow.average(collected), 0),
      entryFlow: round(this.entryFlow.average(collected), 0),
      secWaitMmc: Number.isFinite(mmc) ? round(mmc, 1) : 9999,
      secWaitP95: round(
        this.security.reduce((a, s) => Math.max(a, s.p95Wait), 0),
        1,
      ),
      meanOccupancy: round(this.occupancy.mean, 1),
      peakOccupancy: round(this.occupancy.peak, 0),
      timeInSystem: round(this.timeInSystem.mean, 1),
      // Only meaningful in steady state: after an evacuation alarm there are
      // no arrivals, so the residual is not a model check any more.
      littleError:
        this.alarm || this.entryFlow.perHour < 1
          ? 0
          : round(littlesLawError(this.occupancy.mean, this.entryFlow.perHour, this.timeInSystem.mean), 3),
      rescued: this.engines.reduce((a, e) => a + e.rescues, 0),
      balked: this.balked,
      sampled: this.timeInSystem.n,
    };
  }
}
