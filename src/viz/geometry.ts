import * as THREE from 'three';

/**
 * Small geometry toolkit for the procedural models.
 *
 * Everything the view draws for an agent is built here from boxes, cylinders
 * and extruded profiles, then merged into one BufferGeometry per agent kind so
 * a kind is one instanced draw call. Besides position and normal, each vertex
 * carries the styling the agent shader needs:
 *
 *   color  rgb   base colour of the part
 *   aFx    xyzw  paint   — how far the per-instance colour replaces the base
 *                           (1 = bodywork, 0 = glass, tyres, lamps)
 *                channel — which per-instance glow channel lights this part
 *                emit    — emissive strength when that channel is on
 *                bob     — vertical bounce per walking step, m
 *   aLimb  xy    swing   — signed swing amplitude about the hip/shoulder, rad
 *                pivot   — height of that joint, m
 */
export interface PartStyle {
  color: readonly [number, number, number];
  paint?: number;
  channel?: number;
  emit?: number;
  bob?: number;
  swing?: number;
  pivot?: number;
}

export class ModelBuilder {
  private readonly positions: number[] = [];
  private readonly normals: number[] = [];
  private readonly colors: number[] = [];
  private readonly fx: number[] = [];
  private readonly limb: number[] = [];
  private readonly indices: number[] = [];
  private readonly v = new THREE.Vector3();
  private readonly n = new THREE.Vector3();
  private readonly m = new THREE.Matrix4();
  private readonly nm = new THREE.Matrix3();

  /** Add `geo` (consumed) translated to (x, y, z). */
  add(geo: THREE.BufferGeometry, style: PartStyle, x = 0, y = 0, z = 0): this {
    this.m.makeTranslation(x, y, z);
    return this.addTransformed(geo, style, this.m);
  }

  addTransformed(geo: THREE.BufferGeometry, style: PartStyle, matrix: THREE.Matrix4): this {
    if (!geo.getAttribute('normal')) geo.computeVertexNormals();
    const pos = geo.getAttribute('position');
    const nrm = geo.getAttribute('normal');
    const base = this.positions.length / 3;
    this.nm.getNormalMatrix(matrix);
    for (let i = 0; i < pos.count; i++) {
      this.v.fromBufferAttribute(pos, i).applyMatrix4(matrix);
      this.n.fromBufferAttribute(nrm, i).applyMatrix3(this.nm).normalize();
      this.positions.push(this.v.x, this.v.y, this.v.z);
      this.normals.push(this.n.x, this.n.y, this.n.z);
      this.colors.push(style.color[0], style.color[1], style.color[2]);
      this.fx.push(style.paint ?? 0, style.channel ?? 0, style.emit ?? 0, style.bob ?? 0);
      this.limb.push(style.swing ?? 0, style.pivot ?? 0);
    }
    const index = geo.getIndex();
    if (index) for (let i = 0; i < index.count; i++) this.indices.push(base + index.getX(i));
    else for (let i = 0; i < pos.count; i++) this.indices.push(base + i);
    geo.dispose();
    return this;
  }

  build(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    geo.setAttribute('aFx', new THREE.Float32BufferAttribute(this.fx, 4));
    geo.setAttribute('aLimb', new THREE.Float32BufferAttribute(this.limb, 2));
    geo.setIndex(this.indices);
    return geo;
  }
}

/** Box with its length along X (forward), height along Y, width along Z. */
export function box(length: number, height: number, width: number): THREE.BufferGeometry {
  return new THREE.BoxGeometry(length, height, width);
}

/** Wheel or puck: a cylinder whose axis lies along Z (across the vehicle). */
export function wheel(radius: number, width: number, segments = 12): THREE.BufferGeometry {
  return new THREE.CylinderGeometry(radius, radius, width, segments).rotateX(Math.PI / 2);
}

/**
 * A side profile (x forward, y up) extruded across the vehicle: the way a car
 * body is usually blocked out, and what gives it a recognisable silhouette
 * with a dozen vertices. Faces are flat-shaded.
 */
export function prism(profile: readonly (readonly [number, number])[], width: number): THREE.BufferGeometry {
  const half = width / 2;
  let area = 0;
  for (let i = 0; i < profile.length; i++) {
    const [x0, y0] = profile[i];
    const [x1, y1] = profile[(i + 1) % profile.length];
    area += x0 * y1 - x1 * y0;
  }
  // Counter-clockwise seen from +Z, so edge normals point outwards.
  const ring = area >= 0 ? profile : [...profile].reverse();
  const positions: number[] = [];
  const normals: number[] = [];
  const quad = (
    a: readonly number[],
    b: readonly number[],
    c: readonly number[],
    d: readonly number[],
    n: readonly number[],
  ): void => {
    for (const p of [a, b, c, a, c, d]) {
      positions.push(p[0], p[1], p[2]);
      normals.push(n[0], n[1], n[2]);
    }
  };
  for (let i = 0; i < ring.length; i++) {
    const [x0, y0] = ring[i];
    const [x1, y1] = ring[(i + 1) % ring.length];
    const len = Math.hypot(x1 - x0, y1 - y0) || 1;
    quad([x0, y0, half], [x0, y0, -half], [x1, y1, -half], [x1, y1, half], [(y1 - y0) / len, -(x1 - x0) / len, 0]);
  }
  const contour = ring.map(([x, y]) => new THREE.Vector2(x, y));
  for (const [a, b0, c0] of THREE.ShapeUtils.triangulateShape(contour, [])) {
    // Wind each cap triangle explicitly rather than rely on the triangulator.
    const turn =
      (ring[b0][0] - ring[a][0]) * (ring[c0][1] - ring[a][1]) - (ring[c0][0] - ring[a][0]) * (ring[b0][1] - ring[a][1]);
    const [b, c] = turn >= 0 ? [b0, c0] : [c0, b0];
    for (const k of [a, b, c]) {
      positions.push(ring[k][0], ring[k][1], half);
      normals.push(0, 0, 1);
    }
    for (const k of [a, c, b]) {
      positions.push(ring[k][0], ring[k][1], -half);
      normals.push(0, 0, -1);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return geo;
}

/**
 * Minimal merge of static geometry (position/normal only). Avoids pulling in
 * BufferGeometryUtils, which would drag more of the three examples bundle
 * along than this needs.
 */
export function mergeGeometries(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  const usable = geometries.filter((g) => g.getAttribute('position'));
  if (usable.length === 0) return null;
  let vertexCount = 0;
  let indexCount = 0;
  for (const g of usable) {
    vertexCount += g.getAttribute('position').count;
    indexCount += g.getIndex() ? g.getIndex()!.count : g.getAttribute('position').count;
  }
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const indices = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
  let vOff = 0;
  let iOff = 0;
  for (const g of usable) {
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const pos = g.getAttribute('position');
    const nrm = g.getAttribute('normal');
    positions.set(pos.array as Float32Array, vOff * 3);
    if (nrm) normals.set(nrm.array as Float32Array, vOff * 3);
    const idx = g.getIndex();
    if (idx) {
      for (let i = 0; i < idx.count; i++) indices[iOff + i] = idx.getX(i) + vOff;
      iOff += idx.count;
    } else {
      for (let i = 0; i < pos.count; i++) indices[iOff + i] = i + vOff;
      iOff += pos.count;
    }
    vOff += pos.count;
    g.dispose();
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  return merged;
}

export function disposeDeep(object: THREE.Object3D): void {
  object.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const mat = mesh.material;
    if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
    else if (mat) (mat as THREE.Material).dispose();
  });
}
