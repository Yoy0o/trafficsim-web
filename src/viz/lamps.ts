import * as THREE from 'three';
import { LampState, type LampDescriptor } from '../core/types';
import { disposeDeep, mergeGeometries } from './geometry';

/** Lens colours, lit; an unlit lens is the same hue at a fraction of it. */
const LENS: Record<number, number> = {
  [LampState.Red]: 0xff2a1f,
  [LampState.Amber]: 0xffb21a,
  [LampState.Green]: 0x1fe06a,
};
const DIM = 0.1;

interface Lens {
  lamp: number;
  shows: number;
  instance: number;
}

interface Strip {
  lamp: number;
  material: THREE.MeshBasicMaterial;
}

/**
 * Signal heads and other stateful lights.
 *
 * A head is a post, a housing and one lens per aspect; the lens whose aspect
 * matches the lamp's current state is drawn lit. Lenses are a single
 * instanced mesh recoloured per snapshot, posts and housings one merged mesh.
 *
 * Heads are drawn larger than life (a real 300 mm lens is a pixel from the
 * usual camera height), and a lamp may also light a strip on the ground — the
 * stop line it controls — which is what makes the phase readable from above.
 */
export class LampLayer {
  readonly group = new THREE.Group();
  private lenses: Lens[] = [];
  private strips: Strip[] = [];
  private lensMesh: THREE.InstancedMesh | null = null;
  private readonly colour = new THREE.Color();
  private last: Uint8Array | null = null;

  build(lamps: readonly LampDescriptor[]): void {
    this.clear();
    if (lamps.length === 0) return;
    const hardware: THREE.BufferGeometry[] = [];
    const matrices: THREE.Matrix4[] = [];
    const place = new THREE.Object3D();

    lamps.forEach((lamp, index) => {
      const ped = lamp.kind === 'ped-signal';
      const beacon = lamp.kind === 'beacon';
      const aspects = beacon
        ? [LampState.Green]
        : ped
          ? [LampState.Red, LampState.Green]
          : [LampState.Red, LampState.Amber, LampState.Green];
      const radius = ped ? 0.2 : 0.3;
      const pitch = radius * 2.25;
      const top = ped ? 3.0 : 5.6;
      const face = lamp.kind === 'arrow-signal' ? 0.24 : 0.3; // housing depth

      const post = new THREE.CylinderGeometry(0.07, 0.09, top, 8);
      post.translate(lamp.x, lamp.z + top / 2, lamp.y);
      hardware.push(post);

      const housingH = aspects.length * pitch + 0.16;
      place.position.set(lamp.x, lamp.z + top - housingH / 2 + 0.1, lamp.y);
      place.rotation.set(0, -lamp.heading, 0);
      place.updateMatrix();
      const housing = new THREE.BoxGeometry(face, housingH, radius * 2 + 0.2);
      housing.translate(face / 2 + 0.04, 0, 0);
      housing.applyMatrix4(place.matrix);
      hardware.push(housing);

      aspects.forEach((shows, row) => {
        const local = new THREE.Object3D();
        local.position.set(face + 0.06, housingH / 2 - 0.08 - pitch * (row + 0.5), 0);
        local.scale.setScalar(radius);
        local.updateMatrix();
        matrices.push(new THREE.Matrix4().multiplyMatrices(place.matrix, local.matrix));
        this.lenses.push({ lamp: index, shows, instance: matrices.length - 1 });
      });

      if (lamp.span) {
        const [x0, y0, x1, y1] = lamp.span;
        const length = Math.hypot(x1 - x0, y1 - y0);
        const strip = new THREE.PlaneGeometry(length, 0.55);
        strip.rotateX(-Math.PI / 2);
        const material = new THREE.MeshBasicMaterial({ color: 0x222222, toneMapped: false });
        const mesh = new THREE.Mesh(strip, material);
        mesh.position.set((x0 + x1) / 2, lamp.z + 0.05, (y0 + y1) / 2);
        mesh.rotation.y = -Math.atan2(y1 - y0, x1 - x0);
        this.group.add(mesh);
        this.strips.push({ lamp: index, material });
      }
    });

    const merged = mergeGeometries(hardware);
    if (merged) {
      this.group.add(
        new THREE.Mesh(merged, new THREE.MeshStandardMaterial({ color: 0x1b222d, roughness: 0.7, metalness: 0.3 })),
      );
    }
    // Lenses are spheres rather than discs: readable from the side and from above.
    const lensMesh = new THREE.InstancedMesh(
      new THREE.SphereGeometry(1, 12, 8),
      new THREE.MeshBasicMaterial({ toneMapped: false }),
      matrices.length,
    );
    matrices.forEach((m, i) => lensMesh.setMatrixAt(i, m));
    lensMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(matrices.length * 3), 3);
    lensMesh.frustumCulled = false;
    this.lensMesh = lensMesh;
    this.group.add(lensMesh);
    this.update(new Uint8Array(lamps.length));
  }

  clear(): void {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      disposeDeep(child);
    }
    this.lenses = [];
    this.strips = [];
    this.lensMesh = null;
    this.last = null;
  }

  /** Apply one snapshot's lamp states. */
  update(states: Uint8Array): void {
    if (!this.lensMesh) return;
    if (this.last && this.last.length === states.length && this.last.every((v, i) => v === states[i])) return;
    this.last = states.slice();
    for (const lens of this.lenses) {
      const lit = states[lens.lamp] === lens.shows;
      this.colour.setHex(LENS[lens.shows]).multiplyScalar(lit ? 1.25 : DIM);
      this.lensMesh.setColorAt(lens.instance, this.colour);
    }
    if (this.lensMesh.instanceColor) this.lensMesh.instanceColor.needsUpdate = true;
    for (const strip of this.strips) {
      const hex = LENS[states[strip.lamp]];
      if (hex === undefined) strip.material.color.setHex(0x222222);
      else strip.material.color.setHex(hex);
    }
  }
}
