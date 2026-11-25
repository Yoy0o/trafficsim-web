import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  POSE_STRIDE,
  type AgentKindDescriptor,
  type SnapshotData,
  type WorldDescriptor,
} from '../core/types';
import { rampTexture, type PaletteId } from './palette';

/**
 * Scenario-agnostic renderer.
 *
 * It knows nothing about pedestrians, vehicles or robots — only about the
 * WorldDescriptor (static geometry, once) and the SnapshotData stream (agent
 * poses, raster fields, per-frame). That is what lets three very different
 * simulations share one view, one camera, one overlay system and one legend.
 *
 * Performance notes, in rough order of importance:
 *   - one InstancedMesh per agent kind, sized from the pack's declared capacity
 *   - instance matrices written from the snapshot's typed arrays with no
 *     intermediate objects
 *   - raster fields uploaded as a single-channel DataTexture and coloured in
 *     the shader, so a 100x80 field costs one texture update rather than
 *     thousands of vertices
 *   - static geometry merged per material
 */

const UP = new THREE.Vector3(0, 1, 0);

interface AgentLayer {
  kind: AgentKindDescriptor;
  mesh: THREE.InstancedMesh;
  /** Per-instance colour, so a state change recolours without a new mesh. */
  colours: THREE.InstancedBufferAttribute;
  count: number;
}

interface FieldLayer {
  id: string;
  mesh: THREE.Mesh;
  texture: THREE.DataTexture;
  data: Uint8Array;
  nx: number;
  ny: number;
  vmax: number;
  palette: PaletteId;
  visible: boolean;
}

export interface RendererOptions {
  /** Show agent trails. */
  trails?: boolean;
}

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

export class SceneRenderer {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly controls: OrbitControls;
  private readonly staticGroup = new THREE.Group();
  private readonly agentGroup = new THREE.Group();
  private readonly fieldGroup = new THREE.Group();
  private readonly layers = new Map<number, AgentLayer>();
  private readonly fields = new Map<string, FieldLayer>();
  private readonly dummy = new THREE.Object3D();
  private readonly colour = new THREE.Color();
  private world: WorldDescriptor | null = null;
  private disposed = false;
  private hiddenLevels = new Set<number>();

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.setClearColor(0x0b0f17, 1);
    this.scene.fog = new THREE.Fog(0x0b0f17, 180, 620);
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.5, 2000);
    this.camera.position.set(80, 90, 110);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.scene.add(this.staticGroup, this.agentGroup, this.fieldGroup);

    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x0f172a, 0.85);
    const dir = new THREE.DirectionalLight(0xffffff, 1.1);
    dir.position.set(60, 120, 40);
    this.scene.add(hemi, dir);
  }

  /** Rebuild everything for a new scenario. */
  setWorld(world: WorldDescriptor): void {
    this.world = world;
    this.clearGroup(this.staticGroup);
    this.clearGroup(this.agentGroup);
    this.clearGroup(this.fieldGroup);
    this.layers.clear();
    this.fields.clear();
    this.hiddenLevels.clear();

    this.buildGround(world);
    this.buildBlocks(world);
    this.buildPaths(world);
    this.buildMarkers(world);
    this.buildFields(world);
    this.buildAgentLayers(world);
    this.fitDepthCues(world);
    this.frameCamera(world);
  }

  /**
   * Scale fog and the far plane to the world. The fixed 180–620 m fog was
   * tuned for the ~300 m procedural scenes; an imported junction with 300 m
   * approaches or a large site plan sits beyond it and renders as a black
   * viewport. Small scenes keep the original look.
   */
  private fitDepthCues(world: WorldDescriptor): void {
    const span = Math.max(world.bounds.maxX - world.bounds.minX, world.bounds.maxY - world.bounds.minY);
    const fog = this.scene.fog as THREE.Fog | null;
    if (fog) {
      fog.near = Math.max(180, span * 1.4);
      fog.far = Math.max(620, span * 4.5);
    }
    this.camera.far = Math.max(2000, span * 8);
    this.camera.updateProjectionMatrix();
  }

  private clearGroup(group: THREE.Group): void {
    for (const child of [...group.children]) {
      group.remove(child);
      disposeDeep(child);
    }
  }

  private buildGround(world: WorldDescriptor): void {
    const w = world.bounds.maxX - world.bounds.minX;
    const h = world.bounds.maxY - world.bounds.minY;
    const pad = Math.max(w, h) * 0.6;
    const geo = new THREE.PlaneGeometry(w + pad, h + pad);
    const mat = new THREE.MeshStandardMaterial({ color: 0x0d1220, roughness: 1, metalness: 0 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set((world.bounds.minX + world.bounds.maxX) / 2, -0.12, (world.bounds.minY + world.bounds.maxY) / 2);
    this.staticGroup.add(mesh);

    const grid = new THREE.GridHelper(Math.max(w, h) + pad, Math.round((Math.max(w, h) + pad) / 10), 0x1e293b, 0x151e2e);
    grid.position.set(mesh.position.x, -0.1, mesh.position.z);
    this.staticGroup.add(grid);
  }

  /**
   * Extruded polygons. Rings are triangulated with THREE.Shape, then merged
   * per colour so a 200-rack warehouse is a handful of draw calls.
   */
  private buildBlocks(world: WorldDescriptor): void {
    const byColour = new Map<string, THREE.BufferGeometry[]>();
    for (const block of world.blocks) {
      if (block.ring.length < 6) continue;
      const shape = new THREE.Shape();
      shape.moveTo(block.ring[0], block.ring[1]);
      for (let i = 2; i < block.ring.length; i += 2) shape.lineTo(block.ring[i], block.ring[i + 1]);
      shape.closePath();
      const height = Math.max(0.01, block.height);
      const geo = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false });
      // Shapes are authored in the XY plane; stand them up in XZ.
      geo.rotateX(Math.PI / 2);
      geo.translate(0, block.z + height, 0);
      const key = `${block.color}:${block.opacity ?? 1}`;
      const list = byColour.get(key) ?? [];
      list.push(geo);
      byColour.set(key, list);
    }
    for (const [key, geos] of byColour) {
      const [colorStr, opacityStr] = key.split(':');
      const merged = mergeGeometries(geos);
      if (!merged) continue;
      const opacity = Number(opacityStr);
      const mat = new THREE.MeshStandardMaterial({
        color: Number(colorStr),
        roughness: 0.85,
        metalness: 0.05,
        transparent: opacity < 1,
        opacity,
      });
      this.staticGroup.add(new THREE.Mesh(merged, mat));
    }
  }

  /** Polyline ribbons: lane markings, crosswalks, aisles, escalator runs. */
  private buildPaths(world: WorldDescriptor): void {
    for (const path of world.paths) {
      if (path.points.length < 4) continue;
      const positions: number[] = [];
      const indices: number[] = [];
      const half = path.width / 2;
      const segments: [number, number, number, number][] = [];
      for (let i = 2; i < path.points.length; i += 2) {
        segments.push([path.points[i - 2], path.points[i - 1], path.points[i], path.points[i + 1]]);
      }
      let vertex = 0;
      for (const [x0, y0, x1, y1] of segments) {
        const len = Math.hypot(x1 - x0, y1 - y0);
        if (len < 1e-6) continue;
        const nx = (-(y1 - y0) / len) * half;
        const ny = ((x1 - x0) / len) * half;
        // Dashed paths become a run of quads (crosswalk stripes, lane dashes).
        const dash = path.dash && path.dash > 0 ? path.dash : 0;
        const pieces = dash > 0 ? Math.max(1, Math.floor(len / (dash * 2))) : 1;
        for (let p = 0; p < pieces; p++) {
          const t0 = dash > 0 ? (p * 2 * dash) / len : 0;
          const t1 = dash > 0 ? Math.min(1, (p * 2 * dash + dash) / len) : 1;
          const ax = x0 + (x1 - x0) * t0;
          const ay = y0 + (y1 - y0) * t0;
          const bx = x0 + (x1 - x0) * t1;
          const by = y0 + (y1 - y0) * t1;
          positions.push(ax + nx, path.z, ay + ny, ax - nx, path.z, ay - ny, bx - nx, path.z, by - ny, bx + nx, path.z, by + ny);
          indices.push(vertex, vertex + 1, vertex + 2, vertex, vertex + 2, vertex + 3);
          vertex += 4;
        }
      }
      if (positions.length === 0) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setIndex(indices);
      geo.computeVertexNormals();
      const mat = new THREE.MeshBasicMaterial({ color: path.color, transparent: true, opacity: 0.9 });
      this.staticGroup.add(new THREE.Mesh(geo, mat));
    }
  }

  /** Markers are small emissive discs plus a sprite label. */
  private buildMarkers(world: WorldDescriptor): void {
    for (const marker of world.markers) {
      const geo = new THREE.CircleGeometry(Math.max(0.3, marker.size), 16);
      geo.rotateX(-Math.PI / 2);
      const mat = new THREE.MeshBasicMaterial({ color: marker.color, transparent: true, opacity: 0.75 });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(marker.x, marker.z + 0.04, marker.y);
      mesh.userData.markerId = marker.id;
      this.staticGroup.add(mesh);
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(Math.max(0.3, marker.size) * 1.1, Math.max(0.3, marker.size) * 1.35, 20),
        new THREE.MeshBasicMaterial({ color: marker.color, transparent: true, opacity: 0.5, side: THREE.DoubleSide }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.copy(mesh.position);
      this.staticGroup.add(ring);
    }
  }

  private buildFields(world: WorldDescriptor): void {
    for (const field of world.fields) {
      const data = new Uint8Array(field.nx * field.ny);
      const texture = new THREE.DataTexture(data, field.nx, field.ny, THREE.RedFormat, THREE.UnsignedByteType);
      texture.needsUpdate = true;
      texture.minFilter = THREE.LinearFilter;
      texture.magFilter = THREE.LinearFilter;
      const ramp = new THREE.DataTexture(rampTexture(field.palette), 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
      ramp.needsUpdate = true;
      ramp.minFilter = THREE.LinearFilter;
      ramp.magFilter = THREE.LinearFilter;

      const geo = new THREE.PlaneGeometry(field.nx * field.cell, field.ny * field.cell);
      geo.rotateX(-Math.PI / 2);
      const mat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        uniforms: {
          uField: { value: texture },
          uRamp: { value: ramp },
          uOpacity: { value: 0.72 },
        },
        vertexShader: `
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          precision highp float;
          uniform sampler2D uField;
          uniform sampler2D uRamp;
          uniform float uOpacity;
          varying vec2 vUv;
          void main() {
            float v = texture2D(uField, vUv).r;
            vec4 c = texture2D(uRamp, vec2(v, 0.5));
            gl_FragColor = vec4(c.rgb, c.a * uOpacity);
          }
        `,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(
        field.originX + (field.nx * field.cell) / 2,
        field.z,
        field.originY + (field.ny * field.cell) / 2,
      );
      mesh.visible = false;
      mesh.renderOrder = 2;
      this.fieldGroup.add(mesh);
      this.fields.set(field.id, {
        id: field.id,
        mesh,
        texture,
        data,
        nx: field.nx,
        ny: field.ny,
        vmax: field.vmax,
        palette: field.palette,
        visible: false,
      });
    }
  }

  private buildAgentLayers(world: WorldDescriptor): void {
    for (const kind of world.agentKinds) {
      const geo = agentGeometry(kind);
      const mat = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 0.55,
        metalness: 0.1,
        vertexColors: true,
      });
      const mesh = new THREE.InstancedMesh(geo, mat, Math.max(1, kind.capacity));
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      mesh.frustumCulled = false;
      const colours = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, kind.capacity) * 3), 3);
      colours.setUsage(THREE.DynamicDrawUsage);
      mesh.geometry.setAttribute('color', colours);
      this.agentGroup.add(mesh);
      this.layers.set(kind.id, { kind, mesh, colours, count: 0 });
    }
  }

  /**
   * Write one frame. Hot path: no allocation, one matrix compose per agent.
   */
  update(snapshot: SnapshotData): void {
    if (this.disposed) return;
    for (const layer of this.layers.values()) layer.count = 0;

    for (let i = 0; i < snapshot.count; i++) {
      const kind = snapshot.attr[i * 2];
      const layer = this.layers.get(kind);
      if (!layer) continue;
      if (layer.count >= layer.mesh.instanceMatrix.count) continue; // capacity reached
      const p = i * POSE_STRIDE;
      const x = snapshot.pose[p];
      const y = snapshot.pose[p + 1];
      const z = snapshot.pose[p + 2];
      if (this.hiddenLevels.size > 0 && this.hiddenLevels.has(Math.round(z / 6))) continue;
      const heading = snapshot.pose[p + 3];
      this.dummy.position.set(x, z + layer.kind.size[2] / 2, y);
      this.dummy.quaternion.setFromAxisAngle(UP, -heading);
      this.dummy.updateMatrix();
      layer.mesh.setMatrixAt(layer.count, this.dummy.matrix);

      const state = snapshot.attr[i * 2 + 1];
      const tint = STATE_TINT[state] ?? STATE_TINT[0];
      this.colour.setHex(layer.kind.color);
      layer.colours.setXYZ(
        layer.count,
        this.colour.r * tint[0],
        this.colour.g * tint[1],
        this.colour.b * tint[2],
      );
      layer.count++;
    }

    for (const layer of this.layers.values()) {
      layer.mesh.count = layer.count;
      layer.mesh.instanceMatrix.needsUpdate = true;
      layer.colours.needsUpdate = true;
    }

    for (const field of snapshot.fields) {
      const target = this.fields.get(field.id);
      if (!target || !target.visible) continue;
      const scale = 255 / Math.max(1e-6, target.vmax);
      const n = Math.min(target.data.length, field.data.length);
      for (let i = 0; i < n; i++) {
        const v = field.data[i] * scale;
        target.data[i] = v > 255 ? 255 : v < 0 ? 0 : v;
      }
      target.texture.needsUpdate = true;
    }
  }

  setFieldVisible(id: string, visible: boolean): void {
    const field = this.fields.get(id);
    if (!field) return;
    field.visible = visible;
    field.mesh.visible = visible;
  }

  /** Exclusive overlay selection; '' hides all. */
  showOnlyField(id: string): void {
    for (const key of this.fields.keys()) this.setFieldVisible(key, key === id);
  }

  setLevelVisible(levelIndex: number, visible: boolean): void {
    if (visible) this.hiddenLevels.delete(levelIndex);
    else this.hiddenLevels.add(levelIndex);
    // Static geometry is merged per colour, so levels are filtered by height.
    const z = levelIndex * 6;
    for (const child of this.staticGroup.children) {
      const mesh = child as THREE.Mesh;
      if (!mesh.geometry) continue;
      mesh.geometry.computeBoundingBox();
      const box = mesh.geometry.boundingBox;
      if (!box) continue;
      const mid = (box.min.y + box.max.y) / 2 + mesh.position.y;
      if (Math.abs(mid - z) < 3) mesh.visible = visible;
    }
  }

  resize(width: number, height: number): void {
    this.camera.aspect = Math.max(0.1, width / Math.max(1, height));
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  render(): void {
    if (this.disposed) return;
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  /** Fit the camera to the world, looking down the +Z axis at an angle. */
  frameCamera(world: WorldDescriptor): void {
    const cx = (world.bounds.minX + world.bounds.maxX) / 2;
    const cy = (world.bounds.minY + world.bounds.maxY) / 2;
    const span = Math.max(world.bounds.maxX - world.bounds.minX, world.bounds.maxY - world.bounds.minY);
    this.controls.target.set(cx, 0, cy);
    this.camera.position.set(cx + span * 0.42, span * 0.62, cy + span * 0.78);
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  resetView(): void {
    if (this.world) this.frameCamera(this.world);
  }

  /** Top-down orthographic-ish view, the one planners actually read. */
  topView(): void {
    if (!this.world) return;
    const w = this.world.bounds;
    const cx = (w.minX + w.maxX) / 2;
    const cy = (w.minY + w.maxY) / 2;
    const span = Math.max(w.maxX - w.minX, w.maxY - w.minY);
    this.controls.target.set(cx, 0, cy);
    this.camera.position.set(cx, span * 1.15, cy + 0.01);
    this.controls.update();
  }

  dispose(): void {
    this.disposed = true;
    this.controls.dispose();
    this.clearGroup(this.staticGroup);
    this.clearGroup(this.agentGroup);
    this.clearGroup(this.fieldGroup);
    this.renderer.dispose();
  }
}

/** Simple proxy geometry per agent shape, sized from the pack's declaration. */
function agentGeometry(kind: AgentKindDescriptor): THREE.BufferGeometry {
  const [w, l, h] = kind.size;
  switch (kind.shape) {
    case 'person': {
      const geo = new THREE.CapsuleGeometry(Math.max(0.12, w / 2), Math.max(0.2, h - w), 4, 8);
      return geo;
    }
    case 'bike':
      return new THREE.BoxGeometry(w, h, l);
    case 'amr': {
      const geo = new THREE.BoxGeometry(w, h, l);
      return geo;
    }
    case 'forklift':
      return new THREE.BoxGeometry(w, h, l);
    case 'truck':
    case 'car':
    default: {
      // Body with a slightly narrower cabin reads as a vehicle from above.
      const body = new THREE.BoxGeometry(w, h * 0.62, l);
      body.translate(0, -h * 0.19, 0);
      const cabin = new THREE.BoxGeometry(w * 0.86, h * 0.42, l * 0.5);
      cabin.translate(0, h * 0.3, -l * 0.05);
      const merged = mergeGeometries([body, cabin]);
      return merged ?? body;
    }
  }
}

/**
 * Minimal geometry merge (position/normal/uv only).
 * Avoids pulling in BufferGeometryUtils, which would also drag in more of the
 * three examples bundle than this needs.
 */
function mergeGeometries(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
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

function disposeDeep(object: THREE.Object3D): void {
  object.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const mat = mesh.material;
    if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
    else if (mat) (mat as THREE.Material).dispose();
  });
}
