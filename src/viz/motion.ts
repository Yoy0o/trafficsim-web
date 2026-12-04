/**
 * Motion derived from the snapshot stream, for display only.
 *
 * The simulation publishes poses; it does not publish (and should not have to
 * know about) leg phases, brake lamps or indicators. Those are read off two
 * consecutive snapshots here. Pure functions, no three.js — the rules can be
 * tested without a GPU, and nothing in this file feeds back into the model.
 */

export const TAU = Math.PI * 2;

/** Shortest signed rotation from `from` to `to`, in (-pi, pi]. */
export function angleDelta(from: number, to: number): number {
  let d = (to - from) % TAU;
  if (d > Math.PI) d -= TAU;
  else if (d <= -Math.PI) d += TAU;
  return d;
}

/** Interpolate headings the short way round (179° to -179° is a 2° turn). */
export function lerpAngle(a: number, b: number, t: number): number {
  return a + angleDelta(a, b) * t;
}

/** Deterministic pseudo-random number in [0, 1) from an agent id. */
export function hash01(id: number, salt = 0): number {
  let h = (id + Math.imul(salt + 1, 0x9e3779b9)) | 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Ground covered by one full walking cycle (two steps), m. */
export const STRIDE = 1.4;

/**
 * Walking-cycle phase after moving `distance` metres. Legs are driven by
 * distance, not by time, so a pedestrian who slows down takes slower steps
 * and one who stops stands still instead of marching on the spot.
 */
export function advanceGait(phase: number, distance: number): number {
  // Deliberately not wrapped: the display blends between two phases, and a
  // wrap between them would run the legs backwards for a frame.
  return phase + (distance / STRIDE) * TAU;
}

/** How fully the walking cycle is expressed at `speed` (0 standing … 1 walking). */
export function gaitStrength(speed: number): number {
  return speed <= 0.08 ? 0 : Math.min(1, speed / 0.9);
}

/**
 * Heading to draw a pedestrian with. A social-force velocity twitches when
 * the pedestrian is nearly stationary (queueing, dwelling); following it
 * literally makes a standing crowd spin. Slow walkers keep facing where they
 * were facing, and moving ones turn towards their velocity without snapping.
 */
export function settleHeading(previous: number, raw: number, speed: number): number {
  if (speed < 0.2) return previous;
  return lerpAngle(previous, raw, speed < 0.6 ? 0.25 : 0.55);
}

export interface VehicleLamps {
  /** 1 when the brake lamps should be lit. */
  brake: number;
  /** +1 turning left (heading increasing), -1 right, 0 straight. */
  turn: number;
}

/**
 * Brake lamps and indicators from two successive samples of a vehicle.
 * Braking is a deceleration above a comfortable lift-off, or standing still;
 * the indicator shows while the vehicle is actually yawing through a turn.
 */
export function vehicleLamps(
  prevSpeed: number,
  speed: number,
  prevHeading: number,
  heading: number,
  dt: number,
): VehicleLamps {
  if (dt <= 0) return { brake: speed < 0.3 ? 1 : 0, turn: 0 };
  const decel = (prevSpeed - speed) / dt;
  const yawRate = angleDelta(prevHeading, heading) / dt;
  return {
    brake: decel > 0.5 || speed < 0.3 ? 1 : 0,
    turn: speed > 0.5 && Math.abs(yawRate) > 0.05 ? Math.sign(yawRate) : 0,
  };
}

/**
 * Whether an agent moved further between two snapshots than it could have
 * travelled — a re-used id or a teleport (escalator hand-over, re-entry).
 * Such a pair is drawn at its new place, not swept across the scene.
 */
export function isJump(distance: number, speed: number, dt: number): boolean {
  return distance > 3 + Math.max(0, speed) * Math.max(0, dt) * 2.5;
}
