import { ATTR_STRIDE, POSE_STRIDE, type SimEvent, type SnapshotData, type SnapshotField } from './types';

/**
 * Builder for the per-frame wire format.
 *
 * Agents are packed into structure-of-arrays buffers that the renderer feeds
 * straight into InstancedMesh attributes, and that postMessage can transfer
 * without a copy. Buffers are reused between frames and grown geometrically,
 * so a steady-state run does zero per-frame allocation in the worker.
 */
export class SnapshotBuilder {
  private pose: Float32Array;
  private attr: Uint8Array;
  private ids: Uint32Array;
  private n = 0;
  private lampStates: Uint8Array | null = null;
  private lampCount = 0;
  private fields: SnapshotField[] = [];
  private events: SimEvent[] = [];
  private kpis: Record<string, number> = {};

  constructor(capacity = 2048) {
    this.pose = new Float32Array(capacity * POSE_STRIDE);
    this.attr = new Uint8Array(capacity * ATTR_STRIDE);
    this.ids = new Uint32Array(capacity);
  }

  begin(): void {
    this.n = 0;
    this.fields = [];
    this.events = [];
    this.kpis = {};
  }

  /** `state` is a small enum the renderer maps to a colour variant. */
  add(
    id: number,
    x: number,
    y: number,
    z: number,
    heading: number,
    speed: number,
    kind: number,
    state: number,
  ): void {
    if (this.n >= this.ids.length) this.grow();
    const p = this.n * POSE_STRIDE;
    this.pose[p] = x;
    this.pose[p + 1] = y;
    this.pose[p + 2] = z;
    this.pose[p + 3] = heading;
    this.pose[p + 4] = speed;
    const a = this.n * ATTR_STRIDE;
    this.attr[a] = kind & 0xff;
    this.attr[a + 1] = state & 0xff;
    this.ids[this.n] = id;
    this.n++;
  }

  /** State of the world's lamp `index` for this frame (see `LampState`). */
  lamp(index: number, state: number): void {
    if (!this.lampStates || index >= this.lampStates.length) {
      const grown = new Uint8Array(Math.max(8, (index + 1) * 2));
      if (this.lampStates) grown.set(this.lampStates);
      this.lampStates = grown;
    }
    this.lampStates[index] = state;
    if (index >= this.lampCount) this.lampCount = index + 1;
  }

  field(id: string, data: Float32Array): void {
    this.fields.push({ id, data });
  }

  kpi(key: string, value: number): void {
    this.kpis[key] = Number.isFinite(value) ? value : 0;
  }

  event(e: SimEvent): void {
    if (this.events.length < 32) this.events.push(e);
  }

  /**
   * Finish a frame. Pose/attr/id views are *copies* sized to the live agent
   * count: the frame crosses a worker boundary, so it must not alias buffers
   * the next step will overwrite.
   */
  end(t: number, step: number): SnapshotData {
    return {
      t,
      step,
      count: this.n,
      pose: this.pose.slice(0, this.n * POSE_STRIDE),
      attr: this.attr.slice(0, this.n * ATTR_STRIDE),
      ids: this.ids.slice(0, this.n),
      lamps: this.lampStates && this.lampCount > 0 ? this.lampStates.slice(0, this.lampCount) : undefined,
      fields: this.fields,
      kpis: this.kpis,
      events: this.events,
    };
  }

  private grow(): void {
    const cap = this.ids.length * 2;
    const pose = new Float32Array(cap * POSE_STRIDE);
    pose.set(this.pose);
    const attr = new Uint8Array(cap * ATTR_STRIDE);
    attr.set(this.attr);
    const ids = new Uint32Array(cap);
    ids.set(this.ids);
    this.pose = pose;
    this.attr = attr;
    this.ids = ids;
  }
}

/** Transferable buffers in a snapshot, for a zero-copy postMessage. */
export function snapshotTransferables(s: SnapshotData): Transferable[] {
  const list: Transferable[] = [
    s.pose.buffer as ArrayBuffer,
    s.attr.buffer as ArrayBuffer,
    s.ids.buffer as ArrayBuffer,
  ];
  if (s.lamps) list.push(s.lamps.buffer as ArrayBuffer);
  for (const f of s.fields) list.push(f.data.buffer as ArrayBuffer);
  return list;
}
