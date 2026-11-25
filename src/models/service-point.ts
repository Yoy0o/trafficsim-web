import { Histogram, TimeAverage } from '../core/metrics';

/**
 * A multi-server queue with physical presence.
 *
 * Security checks, escalator landings, mall lifts, pick stations and packing
 * desks are all the same object: c parallel servers, a FIFO line, a service
 * time distribution, and — crucially — a *location*, because the line occupies
 * floor space and interferes with passing flow. Discrete-event queueing models
 * miss that interference; coupling the queue to agents standing in the world
 * is the main reason to run a micro-simulation at all.
 *
 * Entities are referenced by stable id, never by index.
 */
export class ServicePoint {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  /** Direction the queue extends, unit vector. */
  readonly qx: number;
  readonly qy: number;
  readonly spacing: number;
  servers: number;
  /** Ids waiting, front of line first. */
  readonly queue: number[] = [];
  /** Per-server occupant id (-1 = free) and remaining service time. */
  private occupant: Int32Array;
  private remaining: Float32Array;
  readonly waitHist = new Histogram(0, 600, 60);
  readonly queueLength = new TimeAverage();
  served = 0;
  /** Ids that completed service during the last update(). */
  readonly completed: number[] = [];
  private arrivalT = new Map<number, number>();
  /** Set when the queue is at its cap; the scenario can then divert arrivals. */
  readonly capacity: number;
  balked = 0;
  /**
   * How long the head of the line may fail the physical-proximity test before
   * it is admitted anyway, seconds.
   *
   * Without this, a dense crowd jostles its own queue head out of the server's
   * reach and the counter goes idle *while a 100-person line waits* — the
   * throughput collapses to zero and the model reports a checkpoint with 0%
   * utilisation under maximum load. Queue discipline is modelled in the queue;
   * body physics should not be able to veto it.
   */
  headGrace = 3;
  private headId = -1;
  private headSince = 0;

  constructor(
    id: string,
    x: number,
    y: number,
    servers: number,
    opts: { qx?: number; qy?: number; spacing?: number; capacity?: number } = {},
  ) {
    this.id = id;
    this.x = x;
    this.y = y;
    this.servers = Math.max(1, servers);
    this.qx = opts.qx ?? -1;
    this.qy = opts.qy ?? 0;
    this.spacing = opts.spacing ?? 0.55;
    this.capacity = opts.capacity ?? 400;
    this.occupant = new Int32Array(this.servers).fill(-1);
    this.remaining = new Float32Array(this.servers);
  }

  /** Resize the server bank mid-run (operators do exactly this). */
  setServers(n: number): void {
    const next = Math.max(1, Math.floor(n));
    if (next === this.servers) return;
    const occ = new Int32Array(next).fill(-1);
    const rem = new Float32Array(next);
    for (let i = 0; i < Math.min(next, this.servers); i++) {
      occ[i] = this.occupant[i];
      rem[i] = this.remaining[i];
    }
    // Shrinking while busy: push displaced entities back to the head of the
    // line rather than vanishing them.
    for (let i = next; i < this.servers; i++) {
      if (this.occupant[i] >= 0) this.queue.unshift(this.occupant[i]);
    }
    this.occupant = occ;
    this.remaining = rem;
    this.servers = next;
  }

  /** Returns false when the entity balked (queue full). */
  arrive(entityId: number, t: number): boolean {
    if (this.queue.length >= this.capacity) {
      this.balked++;
      return false;
    }
    this.queue.push(entityId);
    this.arrivalT.set(entityId, t);
    return true;
  }

  /** World position an entity should stand at, given its place in line. */
  slotPosition(place: number, out: [number, number]): void {
    const d = (place + 1) * this.spacing;
    // Fold long lines into rows of 6 so they do not snake across the model.
    const row = Math.floor(place / 6);
    const along = ((place % 6) + 1) * this.spacing;
    out[0] = this.x + this.qx * along - this.qy * row * 0.7;
    out[1] = this.y + this.qy * along + this.qx * row * 0.7;
    void d;
  }

  placeOf(entityId: number): number {
    return this.queue.indexOf(entityId);
  }

  inService(entityId: number): boolean {
    for (let i = 0; i < this.servers; i++) if (this.occupant[i] === entityId) return true;
    return false;
  }

  busyServers(): number {
    let n = 0;
    for (let i = 0; i < this.servers; i++) if (this.occupant[i] >= 0) n++;
    return n;
  }

  get utilisation(): number {
    return this.busyServers() / this.servers;
  }

  /**
   * Advance service. `serviceTime()` is called when an entity starts service,
   * and `readyToEnter` gates whether the head of the line has physically
   * reached the server yet — which is what makes a long line slow the server
   * down, the effect spreadsheet models miss.
   */
  update(
    dt: number,
    t: number,
    serviceTime: (entityId: number) => number,
    readyToEnter: (entityId: number) => boolean = () => true,
  ): void {
    this.completed.length = 0;
    for (let i = 0; i < this.servers; i++) {
      if (this.occupant[i] < 0) continue;
      this.remaining[i] -= dt;
      if (this.remaining[i] <= 0) {
        this.completed.push(this.occupant[i]);
        this.occupant[i] = -1;
        this.served++;
      }
    }
    if (this.queue.length > 0 && this.queue[0] !== this.headId) {
      this.headId = this.queue[0];
      this.headSince = t;
    }
    for (let i = 0; i < this.servers; i++) {
      if (this.occupant[i] >= 0) continue;
      if (this.queue.length === 0) break;
      const head = this.queue[0];
      // Head still walking up: the line is blocked, but only until the grace
      // period expires (see `headGrace`).
      if (!readyToEnter(head) && t - this.headSince < this.headGrace) break;
      this.queue.shift();
      this.occupant[i] = head;
      this.remaining[i] = Math.max(0.1, serviceTime(head));
      const arrived = this.arrivalT.get(head);
      if (arrived !== undefined) {
        this.waitHist.push(t - arrived);
        this.arrivalT.delete(head);
      }
    }
    this.queueLength.observe(this.queue.length, dt);
  }

  /** Remove an entity that left the system (gave up, was deleted). */
  drop(entityId: number): void {
    const i = this.queue.indexOf(entityId);
    if (i >= 0) this.queue.splice(i, 1);
    for (let k = 0; k < this.servers; k++) if (this.occupant[k] === entityId) this.occupant[k] = -1;
    this.arrivalT.delete(entityId);
  }

  get meanWait(): number {
    return this.waitHist.mean;
  }

  get p95Wait(): number {
    return this.waitHist.percentile(0.95);
  }
}
