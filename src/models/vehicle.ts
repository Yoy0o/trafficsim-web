import { clamp } from '../core/math';
import type { Rng } from '../core/rng';

/**
 * Vehicle longitudinal / lateral models.
 *
 * Car-following: IDM (Treiber, Hennecke & Helbing 2000). Chosen over Gipps or
 * Krauss because it is collision-free by construction for reasonable
 * parameters, has an analytic equilibrium gap (so steady-state capacity can be
 * computed and compared against the simulation), and its parameters are
 * physically interpretable, which matters when an operator asks "what did you
 * assume about driver aggressiveness".
 *
 * Lane changing: MOBIL (Kesting, Treiber & Helbing 2007) — the same
 * acceleration function drives the decision, so there is one behavioural model
 * to calibrate rather than two.
 *
 * Unsignalised / permissive movements: HCM-style critical-gap acceptance, since
 * that is the form published data takes (critical gap t_c, follow-up time t_f).
 */

export interface IdmParams {
  /** Desired speed, m/s (per-vehicle, sampled). */
  v0: number;
  /** Desired time headway, s. */
  T: number;
  /** Minimum jam spacing, m. */
  s0: number;
  /** Maximum acceleration, m/s^2. */
  a: number;
  /** Comfortable deceleration, m/s^2. */
  b: number;
  /** Acceleration exponent. */
  delta: number;
}

export const DEFAULT_IDM: IdmParams = {
  v0: 13.9, // 50 km/h
  T: 1.2,
  s0: 2.0,
  a: 1.4,
  b: 2.0,
  delta: 4,
};

/** Hard braking limit used for emergencies and for the MOBIL safety test. */
export const MAX_BRAKE = 7.0;

/**
 * IDM acceleration.
 * @param gap  bumper-to-bumper distance to the leader, m (Infinity if free)
 * @param dv   own speed minus leader speed, m/s
 */
export function idmAccel(v: number, gap: number, dv: number, p: IdmParams): number {
  const free = 1 - Math.pow(Math.max(0, v) / Math.max(0.1, p.v0), p.delta);
  if (!Number.isFinite(gap)) return p.a * free;
  const sStar = p.s0 + Math.max(0, v * p.T + (v * dv) / (2 * Math.sqrt(p.a * p.b)));
  const interaction = (sStar / Math.max(0.1, gap)) ** 2;
  const acc = p.a * (free - interaction);
  return clamp(acc, -MAX_BRAKE, p.a);
}

/**
 * Equilibrium gap of the IDM at speed v, i.e. the gap at which a vehicle
 * following a leader at the same speed has zero acceleration:
 *
 *   s_e(v) = (s0 + v*T) / sqrt(1 - (v/v0)^delta)
 *
 * The familiar `s0 + v*T` is only the congested limit (v << v0); using it as
 * the equilibrium would understate spacing — and therefore overstate capacity —
 * exactly in the free-flow range. Steady-state lane capacity is then
 * v / (s_e + L), the analytic companion to the simulated throughput.
 */
export function idmEquilibriumGap(v: number, p: IdmParams): number {
  const free = 1 - Math.pow(Math.max(0, v) / Math.max(0.1, p.v0), p.delta);
  if (free <= 1e-6) return Infinity; // at free speed there is no finite gap
  return (p.s0 + v * p.T) / Math.sqrt(free);
}

/** Steady-state flow at a given speed, veh/h per lane. */
export function laneFlowAtSpeed(v: number, p: IdmParams, vehicleLength: number): number {
  const spacing = idmEquilibriumGap(v, p) + vehicleLength;
  return Number.isFinite(spacing) && spacing > 0 ? (v / spacing) * 3600 : 0;
}

/**
 * Lane capacity = max over speed of the steady-state flow, veh/h.
 *
 * Capacity is *not* the flow at the desired speed: equilibrium spacing diverges
 * as v approaches v0, so flow there tends to zero. The maximum sits well below
 * free speed, which is exactly why observed saturation flow (~1800 veh/h/lane)
 * occurs at roughly 30-40 km/h. Returned together with the speed at which it
 * occurs, so a run's throughput can be compared against the right reference.
 */
export function laneCapacityPerHour(
  p: IdmParams,
  vehicleLength: number,
): { capacity: number; atSpeed: number } {
  let best = 0;
  let atSpeed = 0;
  const steps = 200;
  for (let i = 1; i < steps; i++) {
    const v = (p.v0 * i) / steps;
    const q = laneFlowAtSpeed(v, p, vehicleLength);
    if (q > best) {
      best = q;
      atSpeed = v;
    }
  }
  return { capacity: best, atSpeed };
}

/**
 * MOBIL lane-change decision.
 * Returns true when changing is both safe and attractive.
 *
 * @param accOwnStay   own IDM acceleration if it stays
 * @param accOwnGo     own IDM acceleration in the target lane
 * @param accNewStay   new follower's acceleration without the change
 * @param accNewGo     new follower's acceleration after the change
 * @param accOldStay   old follower's acceleration without the change
 * @param accOldGo     old follower's acceleration after the change
 * @param politeness   p in MOBIL; 0 = selfish, 1 = fully altruistic
 * @param threshold    minimum net gain, m/s^2
 * @param bSafe        maximum deceleration imposed on the new follower
 * @param bias         asymmetric term, m/s^2 (keep-right rules, mandatory moves)
 */
export function mobilChange(
  accOwnStay: number,
  accOwnGo: number,
  accNewStay: number,
  accNewGo: number,
  accOldStay: number,
  accOldGo: number,
  politeness: number,
  threshold: number,
  bSafe: number,
  bias = 0,
): boolean {
  if (accNewGo < -bSafe) return false; // safety criterion
  const gain =
    accOwnGo - accOwnStay + politeness * (accNewGo - accNewStay + (accOldGo - accOldStay));
  return gain + bias > threshold;
}

/**
 * Critical-gap acceptance (HCM 6th ed. form).
 * The accepted gap shrinks with waiting time: impatience is what keeps a
 * permissive left turn from deadlocking under heavy opposing flow, and it is
 * observed behaviour, not a modelling hack.
 *
 * @param gap      available time gap, s
 * @param tc       critical gap, s (HCM: 4.1 s major-street left, 6.2-7.1 s minor through)
 * @param waited   how long this vehicle has been waiting, s
 */
export function gapAccepted(gap: number, tc: number, waited: number, rng: Rng): boolean {
  const impatience = clamp(waited / 30, 0, 0.45);
  const effective = tc * (1 - impatience) * rng.normalClamped(1, 0.12, 0.7, 1.4);
  return gap >= effective;
}

/** HCM default critical gaps (s) by movement, two-lane major street. */
export const CRITICAL_GAP = {
  majorLeft: 4.1,
  minorRight: 6.2,
  minorThrough: 6.5,
  minorLeft: 7.1,
  followUp: 3.3,
} as const;

/**
 * Webster's average delay per vehicle at a signalised approach (s/veh).
 * Term 1 is uniform delay, term 2 the random/overflow component, term 3 the
 * empirical correction. Used as the analytic reference for the simulated
 * control delay.
 *
 * @param cycle  cycle length, s
 * @param green  effective green for this movement, s
 * @param flow   arrival flow, veh/s
 * @param sat    saturation flow, veh/s
 */
export function websterDelay(cycle: number, green: number, flow: number, sat: number): number {
  const lambda = clamp(green / Math.max(1e-6, cycle), 1e-6, 1);
  const capacity = sat * lambda;
  const x = flow / Math.max(1e-9, capacity); // degree of saturation
  if (x >= 1) return Infinity;
  const d1 = (cycle * (1 - lambda) ** 2) / (2 * (1 - lambda * x));
  const d2 = x ** 2 / (2 * Math.max(1e-9, flow) * (1 - x));
  const d3 = 0.65 * (cycle / Math.max(1e-9, flow ** 2)) ** (1 / 3) * x ** (2 + 5 * lambda);
  return Math.max(0, d1 + d2 - d3);
}

/**
 * HCM control-delay level of service for signalised intersections (s/veh).
 */
export const HCM_LOS_BANDS = [
  { max: 10, label: 'A', color: 0x22c55e },
  { max: 20, label: 'B', color: 0x84cc16 },
  { max: 35, label: 'C', color: 0xeab308 },
  { max: 55, label: 'D', color: 0xf97316 },
  { max: 80, label: 'E', color: 0xef4444 },
  { max: Infinity, label: 'F', color: 0x991b1b },
] as const;

/** Vehicle classes; indexes into the renderer's agent-kind table. */
export const VehClass = {
  Car: 0,
  Truck: 1,
  Bus: 2,
  Bike: 3,
} as const;
export type VehClassValue = (typeof VehClass)[keyof typeof VehClass];

export interface VehicleClassSpec {
  cls: VehClassValue;
  length: number;
  width: number;
  /** Multiplier applied to the sampled desired speed. */
  speedFactor: number;
  accelFactor: number;
  /** Passenger-car equivalent, for HCM-style volume conversion. */
  pce: number;
}

export const VEHICLE_CLASSES: Record<VehClassValue, VehicleClassSpec> = {
  [VehClass.Car]: { cls: VehClass.Car, length: 4.6, width: 1.85, speedFactor: 1, accelFactor: 1, pce: 1 },
  [VehClass.Truck]: { cls: VehClass.Truck, length: 11.5, width: 2.5, speedFactor: 0.85, accelFactor: 0.55, pce: 2.5 },
  [VehClass.Bus]: { cls: VehClass.Bus, length: 12, width: 2.55, speedFactor: 0.88, accelFactor: 0.6, pce: 2 },
  [VehClass.Bike]: { cls: VehClass.Bike, length: 1.8, width: 0.7, speedFactor: 0.42, accelFactor: 0.8, pce: 0.2 },
};

/**
 * Surrogate safety measures, computed on the fly between conflicting vehicles.
 * TTC and PET are the two measures traffic engineers actually accept as proxies
 * for crash risk in a simulation study (no simulator produces real crashes).
 */
export function timeToCollision(gap: number, dv: number): number {
  if (dv <= 1e-3) return Infinity;
  return Math.max(0, gap) / dv;
}

/** Deceleration rate to avoid the crash, m/s^2. */
export function drac(gap: number, dv: number): number {
  if (dv <= 1e-3 || gap <= 1e-3) return 0;
  return (dv * dv) / (2 * gap);
}

/** Vehicle state flags, mapped to renderer colour variants. */
export const VehState = {
  Cruise: 0,
  Follow: 1,
  Queued: 2,
  Yielding: 3,
  Clearing: 4,
} as const;
export type VehStateValue = (typeof VehState)[keyof typeof VehState];

/**
 * Structure-of-arrays vehicle store. Vehicles are 1-D on a lane (`lane`, `s`)
 * and only become 2-D when drawn; this is the standard mesoscopic-to-micro
 * compromise and it removes an entire class of geometric bugs at junctions.
 */
export class VehicleStore {
  lane: Int32Array;
  s: Float32Array;
  v: Float32Array;
  acc: Float32Array;
  /** Index into the route table. */
  routeStep: Int32Array;
  cls: Uint8Array;
  state: Uint8Array;
  length: Float32Array;
  width: Float32Array;
  v0: Float32Array;
  accelScale: Float32Array;
  enterT: Float32Array;
  stoppedTime: Float32Array;
  stops: Int32Array;
  /** Distance travelled, m — for emission and speed profiles. */
  odometer: Float32Array;
  arm: Int32Array;
  id: Uint32Array;
  routes: number[][] = [];
  count = 0;
  private capacity: number;
  private nextId = 1;
  private index = new Map<number, number>();

  constructor(capacity = 2048) {
    this.capacity = capacity;
    this.lane = new Int32Array(capacity);
    this.s = new Float32Array(capacity);
    this.v = new Float32Array(capacity);
    this.acc = new Float32Array(capacity);
    this.routeStep = new Int32Array(capacity);
    this.cls = new Uint8Array(capacity);
    this.state = new Uint8Array(capacity);
    this.length = new Float32Array(capacity);
    this.width = new Float32Array(capacity);
    this.v0 = new Float32Array(capacity);
    this.accelScale = new Float32Array(capacity);
    this.enterT = new Float32Array(capacity);
    this.stoppedTime = new Float32Array(capacity);
    this.stops = new Int32Array(capacity);
    this.odometer = new Float32Array(capacity);
    this.arm = new Int32Array(capacity);
    this.id = new Uint32Array(capacity);
  }

  indexOf(id: number): number {
    const i = this.index.get(id);
    return i === undefined ? -1 : i;
  }

  spawn(route: number[], spec: VehicleClassSpec, v0: number, v: number, t: number, arm: number): number {
    if (this.count >= this.capacity) this.grow();
    const i = this.count++;
    const id = this.nextId++;
    this.lane[i] = route[0];
    this.s[i] = 0;
    this.v[i] = v;
    this.acc[i] = 0;
    this.routeStep[i] = 0;
    this.routes[i] = route;
    this.cls[i] = spec.cls;
    this.state[i] = VehState.Cruise;
    this.length[i] = spec.length;
    this.width[i] = spec.width;
    this.v0[i] = v0;
    this.accelScale[i] = spec.accelFactor;
    this.enterT[i] = t;
    this.stoppedTime[i] = 0;
    this.stops[i] = 0;
    this.odometer[i] = 0;
    this.arm[i] = arm;
    this.id[i] = id;
    this.index.set(id, i);
    return i;
  }

  remove(i: number): void {
    const last = this.count - 1;
    this.index.delete(this.id[i]);
    if (i !== last) {
      this.copy(last, i);
      this.index.set(this.id[i], i);
    }
    this.routes[last] = [];
    this.count--;
  }

  private copy(from: number, to: number): void {
    this.lane[to] = this.lane[from];
    this.s[to] = this.s[from];
    this.v[to] = this.v[from];
    this.acc[to] = this.acc[from];
    this.routeStep[to] = this.routeStep[from];
    this.routes[to] = this.routes[from];
    this.cls[to] = this.cls[from];
    this.state[to] = this.state[from];
    this.length[to] = this.length[from];
    this.width[to] = this.width[from];
    this.v0[to] = this.v0[from];
    this.accelScale[to] = this.accelScale[from];
    this.enterT[to] = this.enterT[from];
    this.stoppedTime[to] = this.stoppedTime[from];
    this.stops[to] = this.stops[from];
    this.odometer[to] = this.odometer[from];
    this.arm[to] = this.arm[from];
    this.id[to] = this.id[from];
  }

  private grow(): void {
    const cap = this.capacity * 2;
    const f = (a: Float32Array): Float32Array => {
      const n = new Float32Array(cap);
      n.set(a);
      return n;
    };
    const i32 = (a: Int32Array): Int32Array => {
      const n = new Int32Array(cap);
      n.set(a);
      return n;
    };
    this.lane = i32(this.lane);
    this.routeStep = i32(this.routeStep);
    this.stops = i32(this.stops);
    this.arm = i32(this.arm);
    this.s = f(this.s);
    this.v = f(this.v);
    this.acc = f(this.acc);
    this.length = f(this.length);
    this.width = f(this.width);
    this.v0 = f(this.v0);
    this.accelScale = f(this.accelScale);
    this.enterT = f(this.enterT);
    this.stoppedTime = f(this.stoppedTime);
    this.odometer = f(this.odometer);
    const cls = new Uint8Array(cap);
    cls.set(this.cls);
    this.cls = cls;
    const st = new Uint8Array(cap);
    st.set(this.state);
    this.state = st;
    const id = new Uint32Array(cap);
    id.set(this.id);
    this.id = id;
    this.capacity = cap;
  }
}

/**
 * Simplified instantaneous emission / fuel model (VT-micro style polynomial in
 * speed and acceleration, coefficients collapsed to a smooth surrogate).
 * Returned in grams per second of CO2-equivalent for a passenger car; scaled by
 * class. Enough to rank signal plans by environmental cost, which is the
 * question operators actually ask — not to certify an emission inventory.
 */
export function co2RatePerSecond(v: number, a: number, pce = 1): number {
  const idle = 0.6;
  const roll = 0.08 * v;
  const accel = a > 0 ? 0.42 * a * Math.max(1, v) : 0;
  return (idle + roll + accel) * pce;
}
