import * as THREE from 'three';
import type { Bounds, FieldDescriptor } from '../core/types';

/**
 * Where the simulation's ground plane sits in the scene.
 *
 * The simulation is a map: x east, y north, z up. Everything the display layer
 * builds — static geometry, agents, lamps, heatmaps — is authored in *plan
 * space*, which is the same thing with the vertical axis in the middle:
 * (x, z, y). Plan space is left-handed, three.js is right-handed, so drawing
 * plan space directly shows the world in a mirror: right-hand traffic keeps
 * left, a left turn looks like a right turn, an imported site plan is flipped.
 *
 * `planRoot()` is the one place that converts: it negates the scene's Z, so
 * north is away from a viewer standing south of the site and east is to their
 * right. Nothing below it needs to know. three.js notices the reflection and
 * flips triangle winding itself, so materials stay single-sided.
 */
export function planRoot(): THREE.Group {
  const root = new THREE.Group();
  root.name = 'plan';
  root.scale.set(1, 1, -1);
  return root;
}

/** Scene position of a simulation point (the same mapping `planRoot` applies). */
export function simToScene(x: number, y: number, z = 0, out = new THREE.Vector3()): THREE.Vector3 {
  return out.set(x, z, -y);
}

/**
 * Camera placement for a world. Both views look from the south, so the picture
 * reads like a map: north up, east to the right.
 */
export function cameraPose(bounds: Bounds, view: 'iso' | 'top'): { position: THREE.Vector3; target: THREE.Vector3 } {
  const span = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
  const target = simToScene((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2);
  const position = target.clone();
  // The top view is a hair south of vertical: straight down has no "up".
  if (view === 'top') position.add(new THREE.Vector3(0, span * 1.15, 0.01));
  else position.add(new THREE.Vector3(span * 0.42, span * 0.62, span * 0.78));
  return { position, target };
}

/**
 * Ground quad for a raster field, in plan space, with texture coordinates that
 * follow the raster: u runs with x and v with y, so the texel of cell (i, j)
 * — `data[j * nx + i]`, row 0 on the low-y edge — lands on that cell.
 *
 * A stock PlaneGeometry laid flat has v running the other way; used as it was,
 * every heatmap was drawn upside down in y against the agents that made it.
 */
export function fieldPlane(field: FieldDescriptor): THREE.PlaneGeometry {
  const width = field.nx * field.cell;
  const depth = field.ny * field.cell;
  const geo = new THREE.PlaneGeometry(width, depth);
  geo.rotateX(-Math.PI / 2);
  const uv = geo.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
  geo.translate(field.originX + width / 2, field.z, field.originY + depth / 2);
  return geo;
}
