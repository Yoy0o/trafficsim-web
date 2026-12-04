import * as THREE from 'three';
import type { AgentKindDescriptor } from '../core/types';
import { ModelBuilder, box, prism, wheel, type PartStyle } from './geometry';

/**
 * Procedural agent models.
 *
 * One merged, low-poly geometry per agent kind, built from the size the pack
 * declares — so a 12 m bus and a 4.6 m car come out of the same code as
 * different vehicles, and a pack that declares a new size gets a model
 * without shipping an asset. Models are procedural rather than loaded files
 * for three reasons: a kind stays a single instanced draw call at several
 * thousand agents, the bundle carries no binary assets or third-party
 * licences, and the parts can be tagged for the shader (which panel takes the
 * agent's colour, which lamp lights on which signal, which limb swings).
 *
 * Model space: +X forward, +Y up, +Z to the agent's left; origin on the
 * ground under the centre.
 *
 * Glow channels (per-instance intensities, see agents.ts):
 *   0 always on (headlamps, status strips)   1 brake / tail
 *   2 left indicator                          3 right indicator
 */

type RGB = readonly [number, number, number];

const GLASS: PartStyle = { color: [0.05, 0.07, 0.1] };
const TYRE: PartStyle = { color: [0.03, 0.03, 0.035] };
const TRIM: PartStyle = { color: [0.1, 0.11, 0.13] };
const STEEL: PartStyle = { color: [0.5, 0.53, 0.58] };
const HEADLAMP: PartStyle = { color: [1, 0.95, 0.8], channel: 0, emit: 1.4 };
const TAILLAMP: PartStyle = { color: [1, 0.06, 0.04], channel: 1, emit: 2.6 };
const INDICATOR_L: PartStyle = { color: [1, 0.55, 0.05], channel: 2, emit: 3 };
const INDICATOR_R: PartStyle = { color: [1, 0.55, 0.05], channel: 3, emit: 3 };

const paint = (shade = 1, extra: Partial<PartStyle> = {}): PartStyle => ({
  color: [shade, shade, shade],
  paint: 1,
  ...extra,
});

/** Front and rear lamp clusters shared by every road vehicle. */
function roadLamps(b: ModelBuilder, L: number, W: number, y: number, size = 1): void {
  const lampW = 0.36 * size;
  const z = W / 2 - 0.12 - lampW / 2;
  for (const side of [1, -1]) {
    b.add(box(0.06, 0.13 * size, lampW), HEADLAMP, L / 2 - 0.01, y, side * z);
    b.add(box(0.06, 0.13 * size, lampW), TAILLAMP, -L / 2 + 0.01, y + 0.08, side * z);
    const indicator = side === 1 ? INDICATOR_L : INDICATOR_R;
    b.add(box(0.1, 0.1 * size, 0.12), indicator, L / 2 - 0.04, y, side * (W / 2 - 0.05));
    b.add(box(0.1, 0.1 * size, 0.12), indicator, -L / 2 + 0.04, y + 0.08, side * (W / 2 - 0.05));
  }
}

function wheels(b: ModelBuilder, axles: readonly number[], W: number, radius: number, width: number): void {
  for (const x of axles) {
    for (const side of [1, -1]) b.add(wheel(radius, width), TYRE, x, radius, side * (W / 2 - width / 2 + 0.02));
  }
}

function car(W: number, L: number, H: number): THREE.BufferGeometry {
  const b = new ModelBuilder();
  const k = H / 1.5; // heights were drawn for a 1.5 m saloon
  const f = L / 2;
  // Lower body: bumper, bonnet, waistline, boot.
  b.add(
    prism(
      [
        [-f + 0.05, 0.28 * k],
        [f - 0.05, 0.28 * k],
        [f, 0.5 * k],
        [f - 0.12, 0.72 * k],
        [L * 0.17, 0.85 * k],
        [-L * 0.37, 0.89 * k],
        [-f + 0.03, 0.83 * k],
        [-f, 0.5 * k],
      ],
      W,
    ),
    paint(),
  );
  // Greenhouse: raked screen and rear window, in glass.
  b.add(
    prism(
      [
        [L * 0.19, 0.84 * k],
        [L * 0.03, H - 0.05],
        [-L * 0.23, H - 0.05],
        [-L * 0.39, 0.88 * k],
      ],
      W * 0.86,
    ),
    GLASS,
  );
  b.add(box(L * 0.27, 0.05, W * 0.8), paint(0.92), -L * 0.1, H - 0.025, 0);
  // Pillars, so the roof does not float on a glass block.
  for (const side of [1, -1]) {
    b.add(box(0.07, H - 0.9 * k, 0.05), paint(0.85), -L * 0.08, (H + 0.86 * k) / 2 - 0.03, side * W * 0.425);
  }
  wheels(b, [L * 0.31, -L * 0.29], W, 0.33 * k, 0.22);
  roadLamps(b, L, W, 0.62 * k);
  return b.build();
}

function bus(W: number, L: number, H: number): THREE.BufferGeometry {
  const b = new ModelBuilder();
  const f = L / 2;
  b.add(
    prism(
      [
        [-f, 0.38],
        [f - 0.08, 0.38],
        [f, 0.95],
        [f - 0.22, H - 0.1],
        [-f, H - 0.1],
      ],
      W,
    ),
    paint(),
  );
  b.add(box(L - 0.1, 0.1, W - 0.3), paint(0.8), -0.05, H - 0.05, 0); // roof
  b.add(box(L * 0.2, 0.22, W * 0.55), { color: [0.75, 0.77, 0.8] }, -L * 0.18, H + 0.11, 0); // air-conditioning unit
  // Window band and a darker skirt down each side.
  for (const side of [1, -1]) {
    b.add(box(L - 1.5, 1.0, 0.04), GLASS, -0.25, H * 0.63, side * (W / 2 + 0.005));
    b.add(box(L - 0.2, 0.34, 0.04), paint(0.55), -0.05, 0.58, side * (W / 2 + 0.005));
    // Doors: a pair of darker panels on the kerb side only.
    if (side === -1) {
      for (const x of [f - 1.3, -L * 0.08]) b.add(box(1.1, H * 0.62, 0.05), GLASS, x, H * 0.47, side * (W / 2 + 0.012));
    }
  }
  b.add(box(0.06, H * 0.36, W * 0.9), GLASS, f - 0.13, H * 0.6, 0); // windscreen
  b.add(box(0.05, H * 0.26, W * 0.8), GLASS, -f - 0.005, H * 0.66, 0); // rear window
  b.add(box(0.06, 0.26, W * 0.62), { color: [1, 0.62, 0.1], channel: 0, emit: 1.6 }, f - 0.2, H - 0.3, 0); // destination sign
  wheels(b, [f - 2.5, -f + 3.2], W, 0.5, 0.3);
  roadLamps(b, L, W, 0.78, 1.25);
  return b.build();
}

function truck(W: number, L: number, H: number): THREE.BufferGeometry {
  const b = new ModelBuilder();
  const f = L / 2;
  const cab = Math.min(2.4, L * 0.24);
  const cabH = Math.min(H - 0.25, 2.9);
  // Tractor cab.
  b.add(
    prism(
      [
        [f - cab, 0.5],
        [f, 0.5],
        [f, 1.55],
        [f - 0.28, cabH],
        [f - cab, cabH],
      ],
      W * 0.96,
    ),
    paint(),
  );
  b.add(box(0.06, cabH * 0.3, W * 0.84), GLASS, f - 0.2, cabH * 0.72, 0);
  for (const side of [1, -1]) b.add(box(0.9, cabH * 0.26, 0.04), GLASS, f - 0.95, cabH * 0.72, side * W * 0.485);
  b.add(box(cab * 0.7, 0.18, W * 0.8), paint(0.8), f - cab * 0.55, cabH + 0.09, 0); // roof fairing
  // Chassis rails and the load box, which only takes a wash of the fleet colour.
  b.add(box(L - cab + 0.3, 0.28, W * 0.7), TRIM, -cab / 2 + 0.15, 0.72, 0);
  const boxL = L - cab - 0.25;
  b.add(box(boxL, H - 1.0, W), { color: [0.86, 0.87, 0.9], paint: 0.3 }, -f + boxL / 2, (H + 1.0) / 2, 0);
  b.add(box(0.05, H - 1.3, W * 0.94), { color: [0.7, 0.72, 0.76], paint: 0.3 }, -f - 0.005, (H + 1.0) / 2, 0); // rear doors
  wheels(b, [f - 1.25, -f + 1.5, -f + 2.85, -f + boxL * 0.55], W, 0.5, 0.32);
  roadLamps(b, L, W, 0.8, 1.2);
  return b.build();
}

const SKIN: RGB = [0.78, 0.6, 0.48];

function person(W: number, H: number): THREE.BufferGeometry {
  const b = new ModelBuilder();
  const k = H / 1.7;
  const hip = 0.86 * k;
  const shoulder = 1.38 * k;
  const bob = 0.03 * k;
  const reach = Math.min(1, W / 0.48);
  const trousers: RGB = [0.12, 0.14, 0.2];
  // Legs swing about the hip in opposite phase; arms counter-swing.
  for (const side of [1, -1]) {
    b.add(
      box(0.15 * k, hip, 0.15 * k),
      { color: trousers, swing: side * 0.62, pivot: hip, bob },
      0,
      hip / 2,
      side * 0.095 * reach,
    );
    b.add(
      box(0.24 * k, 0.07 * k, 0.13 * k),
      { color: [0.06, 0.06, 0.07], swing: side * 0.62, pivot: hip, bob },
      0.05 * k,
      0.035 * k,
      side * 0.095 * reach,
    );
    b.add(
      box(0.1 * k, 0.56 * k, 0.1 * k),
      { ...paint(0.82), swing: -side * 0.48, pivot: shoulder, bob },
      0,
      shoulder - 0.28 * k,
      side * 0.255 * reach,
    );
    b.add(
      box(0.09 * k, 0.09 * k, 0.09 * k),
      { color: SKIN, swing: -side * 0.48, pivot: shoulder, bob },
      0,
      shoulder - 0.6 * k,
      side * 0.255 * reach,
    );
  }
  // Torso: a tapered eight-sided column, deeper across the shoulders.
  const torso = new THREE.CylinderGeometry(1, 0.84, shoulder + 0.06 * k - hip, 8).scale(
    0.125 * k,
    1,
    0.205 * reach * k,
  );
  b.add(torso, { ...paint(), bob }, 0, (hip + shoulder + 0.06 * k) / 2, 0);
  b.add(new THREE.CylinderGeometry(0.05 * k, 0.055 * k, 0.07 * k, 6), { color: SKIN, bob }, 0, shoulder + 0.09 * k, 0);
  b.add(new THREE.SphereGeometry(0.115 * k, 8, 6), { color: SKIN, bob }, 0.01 * k, shoulder + 0.22 * k, 0);
  // Hair: a cap over the back of the head, so facing reads from above.
  b.add(
    new THREE.SphereGeometry(0.122 * k, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.55),
    { color: [0.1, 0.08, 0.07], bob },
    -0.012 * k,
    shoulder + 0.225 * k,
    0,
  );
  return b.build();
}

/** Drive unit of a goods-to-person robot; `lift` raises the turntable. */
function amrBase(b: ModelBuilder, W: number, L: number, lift: number): void {
  b.add(box(L + 0.04, 0.08, W + 0.04), TRIM, 0, 0.07, 0); // bumper skirt
  b.add(box(L, 0.17, W), paint(0.95), 0, 0.19, 0);
  b.add(box(L * 0.86, 0.03, W * 0.86), TRIM, 0, 0.29, 0);
  b.add(new THREE.CylinderGeometry(0.3, 0.3, 0.04 + lift, 16), STEEL, 0, 0.31 + lift / 2, 0); // turntable
  for (const side of [1, -1]) b.add(wheel(0.1, 0.06), TYRE, 0, 0.1, side * (W / 2 + 0.01));
  b.add(new THREE.CylinderGeometry(0.07, 0.07, 0.06, 10), TRIM, L / 2 - 0.15, 0.33, 0); // lidar
  // Status strips take the robot's state colour and glow.
  b.add(box(0.03, 0.05, W * 0.72), paint(1, { channel: 0, emit: 2.4 }), L / 2 + 0.005, 0.2, 0);
  b.add(box(0.03, 0.05, W * 0.4), paint(1, { channel: 0, emit: 1.2 }), -L / 2 - 0.005, 0.2, 0);
}

function amr(W: number, L: number): THREE.BufferGeometry {
  const b = new ModelBuilder();
  amrBase(b, W, L, 0);
  return b.build();
}

/** The robot carrying a shelf pod: the pod is the kind's declared envelope. */
function amrLoaded(W: number, L: number, H: number): THREE.BufferGeometry {
  const b = new ModelBuilder();
  amrBase(b, Math.min(W, 0.9), Math.min(L, 1.1), 0.06);
  const side = Math.min(W, L) - 0.1;
  const half = side / 2 - 0.03;
  const base = 0.42;
  for (const sx of [1, -1]) {
    for (const sz of [1, -1]) b.add(box(0.05, H - base, 0.05), STEEL, sx * half, (H + base) / 2, sz * half);
  }
  const shelves = 4;
  const gap = (H - base - 0.03) / (shelves - 1);
  const cardboard: RGB = [0.62, 0.47, 0.3];
  for (let s = 0; s < shelves; s++) {
    const y = base + s * gap;
    b.add(box(side, 0.03, side), STEEL, 0, y + 0.015, 0);
    if (s === shelves - 1) continue; // nothing rides on the top panel
    // Totes: the fleet colour marks a carried pod; a few plain cartons break it up.
    const toteH = Math.min(0.3, gap - 0.1);
    for (const sx of [1, -1]) {
      for (const sz of [1, -1]) {
        const plain = (s + (sx + 1) / 2 + (sz + 1)) % 3 === 0;
        const style: PartStyle = plain ? { color: cardboard } : paint(0.85 + 0.15 * ((s + sx + sz + 3) % 2));
        b.add(box(side * 0.42, toteH, side * 0.42), style, sx * side * 0.235, y + 0.03 + toteH / 2, sz * side * 0.235);
      }
    }
  }
  return b.build();
}

function crate(W: number, L: number, H: number): THREE.BufferGeometry {
  return new ModelBuilder().add(box(L, H, W), paint(), 0, H / 2, 0).build();
}

/** Geometry for one agent kind. `size` is [width, length, height] in metres. */
export function agentGeometry(kind: AgentKindDescriptor): THREE.BufferGeometry {
  const [w, l, h] = kind.size;
  switch (kind.shape) {
    case 'person':
      return person(w, h);
    case 'car':
      return car(w, l, h);
    case 'bus':
      return bus(w, l, h);
    case 'truck':
      return truck(w, l, h);
    case 'amr':
      return amr(w, l);
    case 'amr-loaded':
      return amrLoaded(w, l, h);
    default:
      return crate(w, l, h);
  }
}

/** Whether a kind walks (and so needs a gait phase and a settled heading). */
export function isWalker(kind: AgentKindDescriptor): boolean {
  return kind.shape === 'person';
}

/** Whether a kind has brake lamps and indicators. */
export function isRoadVehicle(kind: AgentKindDescriptor): boolean {
  return kind.shape === 'car' || kind.shape === 'bus' || kind.shape === 'truck';
}

/**
 * Standard material plus the three things the models need from the shader:
 * per-part paint (the instance colour only tints tagged vertices), glow
 * channels, and the limb swing. Patched into the stock shader so lighting,
 * fog and tone mapping stay exactly those of every other object in the scene.
 */
export function agentMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.58,
    metalness: 0.12,
    vertexColors: true,
  });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec4 aFx;
        attribute vec2 aLimb;
        attribute vec4 iSig;
        attribute vec2 iGait;
        varying vec3 vEmit;`,
      )
      .replace(
        '#include <color_vertex>',
        `vColor = vec4(1.0);
        vec3 agentTone = color;
        #ifdef USE_INSTANCING_COLOR
          agentTone = mix(color, color * instanceColor.rgb, aFx.x);
        #endif
        vColor.rgb = agentTone;
        vEmit = agentTone * aFx.z * iSig[int(aFx.y + 0.5)];`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        {
          float stepS = sin(iGait.x);
          float swing = aLimb.x * iGait.y * stepS;
          float cs = cos(swing);
          float sn = sin(swing);
          float fromJoint = transformed.y - aLimb.y;
          float sx = transformed.x * cs - fromJoint * sn;
          float sy = transformed.x * sn + fromJoint * cs;
          transformed.x = sx;
          transformed.y = aLimb.y + sy + aFx.w * abs(stepS) * iGait.y;
        }`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vEmit;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vEmit;');
  };
  material.customProgramCacheKey = () => 'agent-fx-1';
  return material;
}
