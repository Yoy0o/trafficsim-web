import {
  LampState,
  type LampDescriptor,
  type ParamValues,
  type Scenario,
  type SnapshotData,
  type WorldDescriptor,
  bool,
  dataOf,
  num,
  str,
} from '../../core/types';
import { Rng } from '../../core/rng';
import { round } from '../../core/math';
import { Histogram, RateMeter, TimeAverage, Welford, bandOf } from '../../core/metrics';
import { PoissonSource, resolveProfile } from '../../core/demand';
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
} from '../../models/signal';
import {
  PED_GROUP,
  SIGNAL_GROUP_COUNT,
  VEH_GROUP,
  buildIntersection,
  movementsForLane,
  type IntersectionGeometry,
} from './geometry';
import { armRecord, parseTurns, type ArmShares } from './data';
import { designPhases } from './timing';

/** Agent kinds in the snapshot stream. */
const KIND_CAR = 0;
const KIND_TRUCK = 1;
const KIND_BUS = 2;
const KIND_PED = 3;

const SAT_FLOW_PER_LANE = 1800 / 3600; // veh/s, HCM base saturation flow
// The plan itself is timed against the discharge flow the simulated queue
// achieves (timing.ts); this HCM figure is kept for the analytic cross-check,
// and the gap between the two is the point of reporting both.
const FIELD_CELL = 2;
const PED_WIDTH = 0.45;

/** Order of the per-movement entry queues. */
const MOVEMENTS: readonly Movement[] = ['L', 'T', 'R'];
/** Arrivals held outside one entry before further ones are turned away. */
const ENTRY_QUEUE_CAP = 600;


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
  /** Signal heads for the view, and the signal group each one shows. */
  private lamps: LampDescriptor[] = [];
  private lampGroups: number[] = [];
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

    this.buildLamps();

    const b = this.geo.bounds;
    const nx = Math.ceil((b.maxX - b.minX) / FIELD_CELL);
    const ny = Math.ceil((b.maxY - b.minY) / FIELD_CELL);
    this.delayField = new FieldAccumulator(nx, ny, FIELD_CELL, b.minX, b.minY);
    this.riskField = new FieldAccumulator(nx, ny, FIELD_CELL, b.minX, b.minY);
  }

  // ---------------------------------------------------------------- signals
  /** Phase plan from the demand parameters; the rules live in timing.ts. */
  private buildPhases(): Phase[] {
    const minGreen = num(this.values, 'minGreen', 8);
    return designPhases({
      volumes: this.volumes,
      leftShares: this.shares.map((s) => s.left),
      lanes: this.geo.approaches.map((a) => a.length),
      designFactor: this.designFactor,
      protectedLeft: this.protectedLeft,
      yellow: num(this.values, 'yellow', 3),
      allRed: num(this.values, 'allRed', 2),
      minGreen,
      // Minimum pedestrian green: crossing length / walking speed + start-up.
      pedMinGreen: Math.max(
        minGreen,
        this.geo.crosswalks[0].length / Math.max(0.8, num(this.values, 'pedSpeed', 1.25)) + 5,
      ),
      manualCycle:
        str(this.values, 'cycleMode', 'webster') === 'manual' ? num(this.values, 'cycleLength', 90) : undefined,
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
  /**
   * Signal heads as the view draws them: one per vehicle group at its stop
   * line (with the strip of lanes it controls), and one at each end of every
   * crosswalk, facing the people waiting on the far side.
   */
  private buildLamps(): void {
    this.lamps = [];
    this.lampGroups = [];
    const net = this.geo.net;
    for (const head of this.geo.signalHeads) {
      const arm = Math.floor(head.group / 2);
      const left = head.group % 2 === 1;
      const lanes = this.geo.approaches[arm];
      // Lanes this head governs. Without a protected phase the one head covers them all.
      const governed = lanes.filter((_, i) => {
        if (!this.protectedLeft) return true;
        const moves = movementsForLane(i, lanes.length);
        return left ? moves.includes('L') : moves.includes('T') || moves.includes('R');
      });
      const first = net.lanes[governed[0] ?? lanes[0]];
      const n = first.points.length;
      const dx = first.points[n - 2] - first.points[n - 4];
      const dy = first.points[n - 1] - first.points[n - 3];
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      // Stop-line strip: from the outer edge of the first governed lane to that of the last.
      let lo = Infinity;
      let hi = -Infinity;
      for (const id of governed) {
        const pts = net.lanes[id].points;
        const across = pts[pts.length - 2] * -uy + pts[pts.length - 1] * ux;
        lo = Math.min(lo, across - net.lanes[id].width / 2);
        hi = Math.max(hi, across + net.lanes[id].width / 2);
      }
      const ex = first.points[n - 2];
      const ey = first.points[n - 1];
      // Just upstream of the lane end, clear of the crosswalk paint; on a
      // shared lane the left-turn strip sits behind the through one.
      const along = ex * ux + ey * uy - (left ? 1.25 : 0.5);
      this.lamps.push({
        id: `signal-${head.group}`,
        x: head.x,
        y: head.y,
        z: 0,
        heading: Math.atan2(-uy, -ux),
        kind: left ? 'arrow-signal' : 'vehicle-signal',
        span: [along * ux - lo * uy, along * uy + lo * ux, along * ux - hi * uy, along * uy + hi * ux],
      });
      this.lampGroups.push(head.group);
    }
    for (const xw of this.geo.crosswalks) {
      const ux = (xw.bx - xw.ax) / xw.length;
      const uy = (xw.by - xw.ay) / xw.length;
      this.lamps.push(
        { id: `ped-${xw.arm}-a`, x: xw.ax - ux * 0.9, y: xw.ay - uy * 0.9, z: 0, heading: Math.atan2(uy, ux), kind: 'ped-signal' },
        { id: `ped-${xw.arm}-b`, x: xw.bx + ux * 0.9, y: xw.by + uy * 0.9, z: 0, heading: Math.atan2(-uy, -ux), kind: 'ped-signal' },
      );
      this.lampGroups.push(xw.group, xw.group);
    }
  }

  world(): WorldDescriptor {
    const b = this.geo.bounds;
    // Signals are drawn as lamps (with live state), not as static discs.
    const markers = this.geo.markers.filter((m) => m.kind !== 'signal');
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
        { id: KIND_BUS, label: '公交', shape: 'bus', size: [2.55, 12, 3.1], color: 0x34d399, capacity: 100 },
        { id: KIND_PED, label: '行人', shape: 'person', size: [PED_WIDTH, PED_WIDTH, 1.7], color: 0xf472b6, capacity: 600 },
      ],
      lamps: this.lamps,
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
    for (let i = 0; i < this.lampGroups.length; i++) {
      const sig = this.controller.state(this.lampGroups[i]);
      // A pedestrian head has no amber: anything but green means "do not start".
      const amber = this.lamps[i].kind === 'ped-signal' ? LampState.Red : LampState.Amber;
      b.lamp(i, sig === SignalState.Green ? LampState.Green : sig === SignalState.Yellow ? amber : LampState.Red);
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
