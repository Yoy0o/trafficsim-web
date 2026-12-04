import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SCENARIOS } from '../src/scenarios';
import { SnapshotBuilder, snapshotTransferables } from '../src/core/snapshot';
import { LampState, POSE_STRIDE, type AgentKindDescriptor, type SnapshotData } from '../src/core/types';
import { agentGeometry } from '../src/viz/agent-models';
import { FieldAccumulator } from '../src/core/field-accumulator';
import { AgentLayers } from '../src/viz/agents';
import { cameraPose, fieldPlane, planRoot, simToScene } from '../src/viz/frame';
import {
  STRIDE,
  TAU,
  advanceGait,
  angleDelta,
  gaitStrength,
  hash01,
  isJump,
  lerpAngle,
  settleHeading,
  vehicleLamps,
} from '../src/viz/motion';

/** One-agent snapshot, enough to drive the display layer. */
function frame(t: number, agents: [id: number, x: number, y: number, heading: number, speed: number, kind: number][]) {
  const b = new SnapshotBuilder(8);
  b.begin();
  for (const [id, x, y, heading, speed, kind] of agents) b.add(id, x, y, 0, heading, speed, kind, 0);
  return b.end(t, Math.round(t * 10));
}

const CAR: AgentKindDescriptor = {
  id: 0,
  label: 'car',
  shape: 'car',
  size: [1.85, 4.6, 1.5],
  color: 0x60a5fa,
  capacity: 8,
};
const PED: AgentKindDescriptor = {
  id: 1,
  label: 'ped',
  shape: 'person',
  size: [0.48, 0.48, 1.7],
  color: 0xf472b6,
  capacity: 8,
};

/** World position and yaw of instance `i` of the first mesh that has instances. */
function instancePose(layers: AgentLayers, kindIndex: number, i = 0): { x: number; z: number; yaw: number } {
  const mesh = layers.group.children[kindIndex] as THREE.InstancedMesh;
  const m = new THREE.Matrix4();
  mesh.getMatrixAt(i, m);
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  m.decompose(pos, quat, new THREE.Vector3());
  // The model's forward axis (+X) in the world, back to a simulation heading.
  const fwd = new THREE.Vector3(1, 0, 0).applyQuaternion(quat);
  return { x: pos.x, z: pos.z, yaw: Math.atan2(fwd.z, fwd.x) };
}

describe('display motion rules', () => {
  it('turns the short way round', () => {
    const deg = Math.PI / 180;
    expect(angleDelta(179 * deg, -179 * deg)).toBeCloseTo(2 * deg, 9);
    expect(angleDelta(-179 * deg, 179 * deg)).toBeCloseTo(-2 * deg, 9);
    expect(lerpAngle(170 * deg, -170 * deg, 0.5)).toBeCloseTo(180 * deg, 9);
    expect(Math.abs(angleDelta(0, Math.PI))).toBeCloseTo(Math.PI, 9);
  });

  it('gives each agent a stable, well-spread random number', () => {
    expect(hash01(42)).toBe(hash01(42));
    expect(hash01(42, 1)).not.toBe(hash01(42, 2));
    let sum = 0;
    for (let id = 0; id < 2000; id++) {
      const v = hash01(id);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      sum += v;
    }
    expect(sum / 2000).toBeGreaterThan(0.45);
    expect(sum / 2000).toBeLessThan(0.55);
  });

  it('drives the legs by distance walked, not by time', () => {
    expect(advanceGait(0, STRIDE)).toBeCloseTo(TAU, 9); // one stride = one full cycle
    expect(advanceGait(1.2, 0)).toBe(1.2); // standing still: legs do not move
    expect(gaitStrength(0)).toBe(0);
    expect(gaitStrength(0.05)).toBe(0);
    expect(gaitStrength(1.3)).toBe(1);
    expect(gaitStrength(0.45)).toBeCloseTo(0.5, 9);
  });

  it('keeps a standing pedestrian facing where they were', () => {
    // A queueing pedestrian's velocity twitches; the figure must not spin with it.
    expect(settleHeading(0.3, 2.9, 0.05)).toBe(0.3);
    const turned = settleHeading(0, 1, 1.3);
    expect(turned).toBeGreaterThan(0.3);
    expect(turned).toBeLessThan(1);
  });

  it('lights brake lamps on deceleration or standstill, indicators while yawing', () => {
    expect(vehicleLamps(12, 12, 0, 0, 0.1)).toEqual({ brake: 0, turn: 0 }); // cruising
    expect(vehicleLamps(12, 11.9, 0, 0, 0.1).brake).toBe(1); // 1 m/s² down
    expect(vehicleLamps(0, 0, 0, 0, 0.1).brake).toBe(1); // queued
    expect(vehicleLamps(6, 6.2, 0, 0, 0.1).brake).toBe(0); // pulling away
    expect(vehicleLamps(6, 6, 0, 0.03, 0.1).turn).toBe(1); // heading increasing = left
    expect(vehicleLamps(6, 6, 0, -0.03, 0.1).turn).toBe(-1);
    expect(vehicleLamps(0.1, 0.1, 0, 0.03, 0.1).turn).toBe(0); // not while stationary
    expect(vehicleLamps(6, 6, 0, 0, 0)).toEqual({ brake: 0, turn: 0 }); // no time step, no rates
  });

  it('tells a teleport from fast travel', () => {
    expect(isJump(1.4, 14, 0.1)).toBe(false);
    expect(isJump(9, 14, 0.66)).toBe(false); // 20x playback: far, but reachable
    expect(isJump(60, 14, 0.1)).toBe(true);
  });
});

describe('agent models', () => {
  it('builds every kind the packs declare to its stated size, facing +X, standing on the ground', () => {
    for (const mod of SCENARIOS) {
      for (const kind of mod.create(mod.defaults, 1).world().agentKinds) {
        const geo = agentGeometry(kind);
        geo.computeBoundingBox();
        const box = geo.boundingBox!;
        const [w, l, h] = kind.size;
        const label = `${mod.id}/${kind.label}`;
        // Length runs along the model's forward axis. Drawn the other way
        // round, vehicles drive sideways — which is what the first version did.
        expect(box.max.x - box.min.x, `${label} length`).toBeGreaterThan(l * 0.5);
        expect(box.max.x - box.min.x, `${label} length`).toBeLessThan(l * 1.15 + 0.1);
        expect(box.max.z - box.min.z, `${label} width`).toBeLessThan(w * 1.15 + 0.12);
        expect(box.max.y, `${label} height`).toBeGreaterThan(h * 0.85);
        expect(box.max.y, `${label} height`).toBeLessThan(h * 1.2 + 0.05);
        expect(box.min.y, `${label} ground contact`).toBeGreaterThan(-0.01);
        expect(box.min.y, `${label} ground contact`).toBeLessThan(0.06);
        for (const name of ['position', 'normal', 'color', 'aFx', 'aLimb']) {
          expect(geo.getAttribute(name), `${label} ${name}`).toBeDefined();
          expect(geo.getAttribute(name).count).toBe(geo.getAttribute('position').count);
        }
        // Cheap enough to instance by the thousand.
        expect(geo.getIndex()!.count / 3, `${label} triangles`).toBeLessThan(700);
      }
    }
  });

  it('tags walking limbs on people only, and lamps on road vehicles only', () => {
    const swings = (kind: AgentKindDescriptor): number => {
      const limb = agentGeometry(kind).getAttribute('aLimb');
      let n = 0;
      for (let i = 0; i < limb.count; i++) if (limb.getX(i) !== 0) n++;
      return n;
    };
    const glowChannels = (kind: AgentKindDescriptor): Set<number> => {
      const fx = agentGeometry(kind).getAttribute('aFx');
      const set = new Set<number>();
      for (let i = 0; i < fx.count; i++) if (fx.getZ(i) > 0) set.add(fx.getY(i));
      return set;
    };
    expect(swings(PED)).toBeGreaterThan(0);
    expect(swings(CAR)).toBe(0);
    expect([...glowChannels(CAR)].sort()).toEqual([0, 1, 2, 3]); // head, brake, left, right
    expect(glowChannels(PED).size).toBe(0);
  });
});

describe('agent display layer', () => {
  it('draws agents between the last two snapshots, matched by id', () => {
    const layers = new AgentLayers();
    layers.build([CAR]);
    layers.push(frame(0, [[7, 0, 0, 0, 10, 0]]), 1000);
    layers.push(frame(1, [[7, 10, 0, 0, 10, 0]]), 1033);
    layers.draw(1033 + 16.5); // half a publishing interval later
    expect(instancePose(layers, 0).x).toBeCloseTo(5, 0);
    layers.draw(1033 + 200);
    expect(instancePose(layers, 0).x).toBeCloseTo(10, 5);
    // Caught up: nothing left to rewrite until the next snapshot.
    expect(layers.draw(1033 + 400)).toBe(false);
  });

  it('points the model along the heading, in the simulation’s x–y plane', () => {
    const layers = new AgentLayers();
    layers.build([CAR]);
    layers.push(frame(0, [[1, 3, 4, Math.PI / 2, 5, 0]]), 0);
    layers.draw(10);
    const pose = instancePose(layers, 0);
    expect(pose.x).toBeCloseTo(3, 5);
    expect(pose.z).toBeCloseTo(4, 5); // plan space: (x, height, y) — frame.ts turns it to face north
    expect(pose.yaw).toBeCloseTo(Math.PI / 2, 5);
  });

  it('does not sweep a re-used id across the scene, or blend across a restart', () => {
    const layers = new AgentLayers();
    layers.build([CAR]);
    layers.push(frame(10, [[7, 0, 0, 0, 10, 0]]), 0);
    layers.push(frame(10.1, [[7, 300, 0, 0, 10, 0]]), 33); // 300 m in 0.1 s
    layers.draw(40);
    expect(instancePose(layers, 0).x).toBeCloseTo(300, 5);
    layers.push(frame(0, [[7, 5, 0, 0, 10, 0]]), 66); // model rebuilt: clock went back
    layers.draw(70);
    expect(instancePose(layers, 0).x).toBeCloseTo(5, 5);
  });

  it('walks pedestrians in step with the ground they cover', () => {
    const layers = new AgentLayers();
    layers.build([CAR, PED]);
    layers.push(frame(0, [[3, 0, 0, 0, 1.3, 1]]), 0);
    layers.push(frame(0.5, [[3, STRIDE / 2, 0, 0, 1.3, 1]]), 33);
    layers.draw(400);
    const mesh = layers.group.children[1] as THREE.InstancedMesh;
    const gait = mesh.geometry.getAttribute('iGait');
    const start = hash01(3, 3) * TAU;
    expect(gait.getX(0)).toBeCloseTo(start + Math.PI, 4); // half a stride = half a cycle
    expect(gait.getY(0)).toBe(1);
    // Same pedestrian, now standing: the cycle stops where it is and is not expressed.
    layers.push(frame(1, [[3, STRIDE / 2, 0, 0, 0, 1]]), 66);
    layers.draw(400);
    expect(gait.getX(0)).toBeCloseTo(start + Math.PI, 4);
    expect(gait.getY(0)).toBe(0);
  });

  it('never draws more instances than a kind declared room for', () => {
    const layers = new AgentLayers();
    layers.build([{ ...CAR, capacity: 2 }]);
    layers.push(
      frame(
        0,
        [0, 1, 2, 3].map((id) => [id, id * 6, 0, 0, 5, 0]),
      ),
      0,
    );
    layers.draw(10);
    expect((layers.group.children[0] as THREE.InstancedMesh).count).toBe(2);
  });
});

describe('simulation plane in the scene', () => {
  const BOUNDS = { minX: -150, minY: -150, maxX: 150, maxY: 150 };

  /** Camera for one of the two stock views, as the renderer sets it up. */
  function viewCamera(view: 'iso' | 'top'): THREE.PerspectiveCamera {
    const pose = cameraPose(BOUNDS, view);
    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.5, 4000);
    camera.position.copy(pose.position);
    camera.lookAt(pose.target);
    camera.updateMatrixWorld(true);
    return camera;
  }

  /** Where a simulation point lands on screen (x right, y up). */
  const onScreen = (camera: THREE.Camera, x: number, y: number): THREE.Vector3 => simToScene(x, y).project(camera);

  it('reads like a map: north up, east to the right', () => {
    for (const view of ['top', 'iso'] as const) {
      const camera = viewCamera(view);
      const centre = onScreen(camera, 0, 0);
      const north = onScreen(camera, 0, 60);
      const east = onScreen(camera, 60, 0);
      expect(north.y - centre.y, `${view}: north`).toBeGreaterThan(0.05);
      expect(east.x - centre.x, `${view}: east`).toBeGreaterThan(0.05);
    }
  });

  it('draws right-hand traffic on the right, and left turns as left turns', () => {
    // A southbound car on the north arm of the stock junction keeps to the west
    // of the centreline — its own right. Drawn without the plan root the whole
    // scene is mirrored and it appears to drive on the left.
    const root = planRoot();
    const layers = new AgentLayers();
    layers.build([CAR]);
    root.add(layers.group);
    root.updateMatrixWorld(true);
    layers.push(frame(0, [[1, -8.3, 60, -Math.PI / 2, 10, 0]]), 0);
    layers.draw(10);
    const mesh = layers.group.children[0] as THREE.InstancedMesh;
    const world = new THREE.Matrix4();
    mesh.getMatrixAt(0, world);
    world.premultiply(mesh.matrixWorld);
    // Model space: +X forward, +Z left (CLAUDE.md).
    const at = new THREE.Vector3(0, 0, 0).applyMatrix4(world);
    const ahead = new THREE.Vector3(1, 0, 0).applyMatrix4(world);
    const toLeft = new THREE.Vector3(0, 0, 1).applyMatrix4(world);
    expect(at.x).toBeCloseTo(simToScene(-8.3, 60).x, 5);
    expect(at.z).toBeCloseTo(simToScene(-8.3, 60).z, 5);

    for (const view of ['top', 'iso'] as const) {
      const camera = viewCamera(view);
      const p = at.clone().project(camera);
      const f = ahead.clone().project(camera).sub(p);
      const l = toLeft.clone().project(camera).sub(p);
      // Screen y is up: the left of a direction of travel is counter-clockwise from it.
      expect(f.x * l.y - f.y * l.x, `${view}: the model's left is on screen left`).toBeGreaterThan(0);
      // Southbound is down the screen, and the car is left of the centreline as we look at it.
      expect(f.y, `${view}: southbound heads down the screen`).toBeLessThan(0);
      expect(p.x - onScreen(camera, 0, 60).x, `${view}: west of the centreline`).toBeLessThan(0);
    }
    // The reflection is a property of the root, which is what makes three.js flip the winding.
    expect(mesh.matrixWorld.determinant()).toBeLessThan(0);
  });

  it('lays every raster cell under the place it was accumulated from', () => {
    // An off-centre, non-square raster: any swap or flip of an axis shows up.
    const field = {
      id: 'f',
      label: 'f',
      nx: 6,
      ny: 4,
      cell: 2,
      originX: 10,
      originY: -30,
      z: 0.05,
      unit: '',
      vmax: 1,
      palette: 'density' as const,
    };
    const acc = new FieldAccumulator(field.nx, field.ny, field.cell, field.originX, field.originY);
    const geo = fieldPlane(field);
    const pos = geo.getAttribute('position');
    const uv = geo.getAttribute('uv');
    expect(pos.count).toBe(4);
    for (let i = 0; i < pos.count; i++) {
      // Plan space is (x, height, y); step half a cell in from each corner.
      const u = uv.getX(i);
      const v = uv.getY(i);
      const x = pos.getX(i) + (u < 0.5 ? 1 : -1) * (field.cell / 2);
      const y = pos.getZ(i) + (v < 0.5 ? 1 : -1) * (field.cell / 2);
      expect(pos.getY(i)).toBeCloseTo(field.z, 6);
      // The texel the corner samples is the cell the accumulator files that spot under.
      const texel =
        Math.min(field.ny - 1, Math.floor(v * field.ny)) * field.nx + Math.min(field.nx - 1, Math.floor(u * field.nx));
      acc.clear();
      acc.accumulate(x, y, 1);
      expect(acc.data.indexOf(1), `corner u=${u} v=${v}`).toBe(texel);
    }
  });
});

describe('signal lamps in the snapshot stream', () => {
  const mod = SCENARIOS.find((m) => m.id === 'intersection')!;

  it('publishes one state per declared lamp, and they transfer with the frame', () => {
    const sim = mod.create(mod.defaults, 4);
    const lamps = sim.world().lamps ?? [];
    expect(lamps.length).toBeGreaterThanOrEqual(8 + 8); // vehicle heads + both ends of four crosswalks
    const snap: SnapshotData = sim.snapshot();
    expect(snap.lamps?.length).toBe(lamps.length);
    expect(snapshotTransferables(snap)).toContain(snap.lamps!.buffer);
    for (const lamp of lamps) {
      if (lamp.kind === 'ped-signal') continue;
      // Every vehicle head lights a stop-line strip of at least one lane's width.
      const [x0, y0, x1, y1] = lamp.span!;
      expect(Math.hypot(x1 - x0, y1 - y0), lamp.id).toBeGreaterThan(2.5);
    }
  });

  it('never shows green to conflicting approaches, and cycles every head through green', () => {
    const sim = mod.create(mod.defaults, 4);
    const lamps = sim.world().lamps ?? [];
    const through = lamps.map((l, i) => (l.kind === 'vehicle-signal' ? i : -1)).filter((i) => i >= 0);
    expect(through.length).toBe(4);
    const seenGreen = new Set<number>();
    const seenAmber = new Set<number>();
    for (let step = 0; step < 4000; step++) {
      sim.step();
      if (step % 5 !== 0) continue;
      const states = sim.snapshot().lamps!;
      for (let i = 0; i < states.length; i++) {
        if (states[i] === LampState.Green) seenGreen.add(i);
        if (states[i] === LampState.Amber) seenAmber.add(i);
        expect([LampState.Red, LampState.Amber, LampState.Green]).toContain(states[i]);
      }
      // Arms 0/2 and 1/3 are the two streets: their through heads are never green together.
      const green = through.filter((i) => states[i] === LampState.Green);
      const streets = new Set(green.map((i) => Math.floor(Number(lamps[i].id.split('-')[1]) / 2) % 2));
      expect(streets.size).toBeLessThanOrEqual(1);
    }
    expect(seenGreen.size).toBe(lamps.length);
    // Pedestrian heads have no amber aspect.
    for (const i of seenAmber) expect(lamps[i].kind).not.toBe('ped-signal');
  });

  it('leaves frames without lamps untouched for packs that declare none', () => {
    for (const id of ['building', 'warehouse']) {
      const other = SCENARIOS.find((m) => m.id === id)!;
      const sim = other.create(other.defaults, 2);
      expect(sim.world().lamps ?? []).toEqual([]);
      const snap = sim.snapshot();
      expect(snap.lamps).toBeUndefined();
      expect(snap.pose.length).toBe(snap.count * POSE_STRIDE);
    }
  });
});
