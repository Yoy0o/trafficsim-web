import * as THREE from 'three';
import { POSE_STRIDE, type AgentKindDescriptor, type SnapshotData } from '../core/types';
import { agentGeometry, agentMaterial, isRoadVehicle, isWalker } from './agent-models';
import { disposeDeep } from './geometry';
import { TAU, advanceGait, gaitStrength, hash01, isJump, lerpAngle, settleHeading, vehicleLamps } from './motion';

/** State -> colour multiplier, shared by all packs (0 = normal). */
const STATE_TINT: Record<number, [number, number, number]> = {
  0: [1, 1, 1],
  1: [0.78, 0.86, 1.0],
  2: [1.0, 0.82, 0.35],
  3: [1.0, 0.45, 0.4],
  4: [0.55, 1.0, 0.75],
  5: [0.7, 0.7, 0.95],
  6: [1.0, 0.75, 0.2],
  7: [0.95, 0.95, 0.4],
  8: [1.0, 0.3, 0.3],
};

/** Height of one storey, m — the same constant the level filter always used. */
const LEVEL_HEIGHT = 6;

interface Layer {
  kind: AgentKindDescriptor;
  mesh: THREE.InstancedMesh;
  colours: THREE.InstancedBufferAttribute;
  /** Per-instance glow per channel: always-on, brake, left, right. */
  signals: THREE.InstancedBufferAttribute;
  /** Per-instance walking cycle: phase, strength. */
  gait: THREE.InstancedBufferAttribute;
  base: THREE.Color;
  walker: boolean;
  vehicle: boolean;
  count: number;
}

/**
 * One snapshot plus what was derived from it and its predecessor: which agent
 * it continues (`from`), the heading to draw, the walking phase, the lamps.
 */
interface Frame {
  snap: SnapshotData;
  index: Map<number, number>;
  from: Int32Array;
  heading: Float32Array;
  phase: Float32Array;
  brake: Uint8Array;
  turn: Int8Array;
  arrivedAt: number;
}

/**
 * Agent drawing: one InstancedMesh per kind, fed from the snapshot stream.
 *
 * Snapshots arrive at the worker's publishing rate (about 30 a second, and at
 * 20× speed each one is most of a simulated second apart). Writing them
 * straight to the screen makes everything move in steps, so the display keeps
 * the last two and draws a pose in between on every animation frame, matching
 * agents by id. The price is one snapshot of latency — invisible, and paid
 * only by the picture, never by the numbers.
 *
 * The same pair of snapshots yields the secondary motion (see motion.ts):
 * distance walked drives the legs, deceleration lights the brake lamps, yaw
 * blinks the indicators. None of it is published by the simulation or fed
 * back into it.
 */
export class AgentLayers {
  readonly group = new THREE.Group();
  private readonly layers = new Map<number, Layer>();
  private readonly dummy = new THREE.Object3D();
  private readonly colour = new THREE.Color();
  private previous: Frame | null = null;
  private current: Frame | null = null;
  /** Smoothed wall-clock gap between snapshots, ms. */
  private interval = 33;
  private settled = false;
  private hiddenLevels: ReadonlySet<number> = new Set();

  build(kinds: readonly AgentKindDescriptor[]): void {
    this.clear();
    for (const kind of kinds) {
      const capacity = Math.max(1, kind.capacity);
      const geometry = agentGeometry(kind);
      const signals = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
      const gait = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 2), 2);
      signals.setUsage(THREE.DynamicDrawUsage);
      gait.setUsage(THREE.DynamicDrawUsage);
      geometry.setAttribute('iSig', signals);
      geometry.setAttribute('iGait', gait);
      const mesh = new THREE.InstancedMesh(geometry, agentMaterial(), capacity);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      const colours = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3).fill(1), 3);
      colours.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = colours;
      mesh.count = 0;
      mesh.frustumCulled = false;
      this.group.add(mesh);
      this.layers.set(kind.id, {
        kind,
        mesh,
        colours,
        signals,
        gait,
        base: new THREE.Color(kind.color),
        walker: isWalker(kind),
        vehicle: isRoadVehicle(kind),
        count: 0,
      });
    }
  }

  clear(): void {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      disposeDeep(child);
    }
    this.layers.clear();
    this.previous = null;
    this.current = null;
    this.settled = false;
  }

  setHiddenLevels(levels: ReadonlySet<number>): void {
    this.hiddenLevels = levels;
    this.settled = false;
  }

  /** Take a new snapshot; the next `draw` starts moving towards it. */
  push(snap: SnapshotData, now: number): void {
    const prev = this.current;
    if (prev) {
      const gap = now - prev.arrivedAt;
      // A long gap is a pause, not a slow publisher: do not stretch the blend over it.
      if (gap > 4 && gap < 250) this.interval += (gap - this.interval) * 0.2;
    }
    const n = snap.count;
    const frame: Frame = {
      snap,
      index: new Map(),
      from: new Int32Array(n),
      heading: new Float32Array(n),
      phase: new Float32Array(n),
      brake: new Uint8Array(n),
      turn: new Int8Array(n),
      arrivedAt: now,
    };
    // A scrub backwards or a restarted model shares no history with what was on screen.
    const continues = prev !== null && snap.t >= prev.snap.t;
    const dt = continues && prev ? snap.t - prev.snap.t : 0;
    for (let i = 0; i < n; i++) {
      const id = snap.ids[i];
      frame.index.set(id, i);
      const p = i * POSE_STRIDE;
      const x = snap.pose[p];
      const y = snap.pose[p + 1];
      const raw = snap.pose[p + 3];
      const speed = snap.pose[p + 4];
      const layer = this.layers.get(snap.attr[i * 2]);
      let j = continues && prev ? (prev.index.get(id) ?? -1) : -1;
      if (j >= 0 && prev) {
        const q = j * POSE_STRIDE;
        const moved = Math.hypot(x - prev.snap.pose[q], y - prev.snap.pose[q + 1]);
        if (isJump(moved, Math.max(speed, prev.snap.pose[q + 4]), dt)) {
          j = -1;
        } else if (layer?.walker) {
          frame.heading[i] = settleHeading(prev.heading[j], raw, speed);
          frame.phase[i] = advanceGait(prev.phase[j], moved);
        } else {
          frame.heading[i] = raw;
          if (layer?.vehicle) {
            const lamps = vehicleLamps(prev.snap.pose[q + 4], speed, prev.snap.pose[q + 3], raw, dt);
            frame.brake[i] = lamps.brake;
            frame.turn[i] = lamps.turn;
          }
        }
      }
      if (j < 0) {
        frame.heading[i] = raw;
        frame.phase[i] = hash01(id, 3) * TAU;
        frame.brake[i] = speed < 0.3 ? 1 : 0;
      }
      frame.from[i] = j;
    }
    this.previous = continues ? prev : null;
    this.current = frame;
    this.settled = false;
  }

  /**
   * Write instance buffers for this animation frame. Returns false when the
   * scene has caught up with the latest snapshot and nothing was rewritten.
   */
  draw(now: number): boolean {
    const cur = this.current;
    if (!cur) return false;
    const prev = this.previous;
    const alpha = prev ? Math.min(1, Math.max(0, (now - cur.arrivedAt) / this.interval)) : 1;
    if (this.settled) return false;
    this.settled = alpha >= 1;

    for (const layer of this.layers.values()) layer.count = 0;
    const blinkOn = now % 760 < 380;
    const snap = cur.snap;
    for (let i = 0; i < snap.count; i++) {
      const layer = this.layers.get(snap.attr[i * 2]);
      if (!layer || layer.count >= layer.mesh.instanceMatrix.count) continue; // unknown kind, or capacity reached
      const p = i * POSE_STRIDE;
      let x = snap.pose[p];
      let y = snap.pose[p + 1];
      let z = snap.pose[p + 2];
      let heading = cur.heading[i];
      let phase = cur.phase[i];
      let speed = snap.pose[p + 4];
      let climbing = false;
      const j = cur.from[i];
      if (prev && j >= 0 && alpha < 1) {
        const q = j * POSE_STRIDE;
        const back = 1 - alpha;
        x -= (x - prev.snap.pose[q]) * back;
        y -= (y - prev.snap.pose[q + 1]) * back;
        const dz = z - prev.snap.pose[q + 2];
        climbing = Math.abs(dz) > 0.01;
        z -= dz * back;
        heading = lerpAngle(prev.heading[j], heading, alpha);
        phase = prev.phase[j] + (phase - prev.phase[j]) * alpha;
        speed -= (speed - prev.snap.pose[q + 4]) * back;
      } else if (prev && j >= 0) {
        climbing = Math.abs(z - prev.snap.pose[j * POSE_STRIDE + 2]) > 0.01;
      }
      if (this.hiddenLevels.size > 0 && this.hiddenLevels.has(Math.round(z / LEVEL_HEIGHT))) continue;

      const id = snap.ids[i];
      const k = layer.count;
      this.dummy.position.set(x, z, y);
      this.dummy.rotation.set(0, -heading, 0);
      // People differ in height; vehicles and robots are built to their declared size.
      this.dummy.scale.setScalar(layer.walker ? 0.92 + hash01(id, 1) * 0.16 : 1);
      this.dummy.updateMatrix();
      layer.mesh.setMatrixAt(k, this.dummy.matrix);

      // Kind colour, a little individual variation, then the state tint.
      const tint = STATE_TINT[snap.attr[i * 2 + 1]] ?? STATE_TINT[0];
      const shade = layer.walker || layer.vehicle ? 0.72 + hash01(id, 2) * 0.5 : 1;
      this.colour.copy(layer.base);
      if (layer.walker || layer.vehicle) this.colour.offsetHSL((hash01(id, 5) - 0.5) * 0.07, 0, 0);
      layer.colours.setXYZ(
        k,
        this.colour.r * shade * tint[0],
        this.colour.g * shade * tint[1],
        this.colour.b * shade * tint[2],
      );

      const turn = cur.turn[i];
      layer.signals.setXYZW(
        k,
        1,
        layer.vehicle ? (cur.brake[i] ? 1 : 0.22) : 0,
        turn > 0 && blinkOn ? 1 : 0,
        turn < 0 && blinkOn ? 1 : 0,
      );
      // Riding an escalator is not walking, whatever the speed along it says.
      layer.gait.setXY(k, phase, layer.walker && !climbing ? gaitStrength(speed) : 0);
      layer.count++;
    }

    for (const layer of this.layers.values()) {
      layer.mesh.count = layer.count;
      layer.mesh.instanceMatrix.needsUpdate = true;
      layer.colours.needsUpdate = true;
      layer.signals.needsUpdate = true;
      layer.gait.needsUpdate = true;
    }
    return true;
  }
}
