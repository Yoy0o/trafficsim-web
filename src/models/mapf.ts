import type { Grid } from '../core/grid';
import { MinHeap } from '../core/heap';

/**
 * Multi-agent path finding for the warehouse pack.
 *
 * Modelling decision — robots are *cell-locked*: an AMR occupies exactly one
 * cell, moves cell-to-cell in a fixed traverse time, and pays a fixed turn
 * penalty. Real AMR/ASRS fleets are controlled this way (a traffic manager
 * hands out cell permits), Kiva-style systems literally are, and it makes the
 * reservation logic exact rather than probabilistic. Continuous interpolation
 * happens only at render time.
 *
 * Planner: windowed hierarchical cooperative A* (Silver 2005, "WHCA*") with
 * prioritised planning. Each robot plans in space-time against a reservation
 * table filled by higher-priority robots, over a rolling window; beyond the
 * window only standing reservations (parked robots) are respected. This is the
 * standard engineering choice over optimal CBS: it is O(window) per robot,
 * degrades gracefully under congestion, and admits per-robot priorities, which
 * is what lets an urgent order jump the queue.
 *
 * Deadlock handling: a robot that cannot find a plan waits, raises its priority
 * each failed attempt, and after `panicAfter` attempts is allowed to plan while
 * ignoring lower-priority standing reservations (which forces those robots to
 * move aside on their next replan).
 */

export interface MapfOptions {
  /** Planning window in steps. */
  window: number;
  /** Extra cost (in steps) for a 90-degree turn. */
  turnPenalty: number;
  /** Cap on node expansions per plan — bounds the worst case per step. */
  maxExpand: number;
}

export const DEFAULT_MAPF: MapfOptions = {
  window: 48,
  turnPenalty: 1,
  maxExpand: 12000,
};

/**
 * Space-time reservation table over a rolling window.
 *
 * Vertex reservations stop two robots sharing a cell; edge reservations stop
 * the head-on swap that vertex reservations alone permit. Standing
 * reservations cover robots that are parked (charging, picking) and therefore
 * occupy a cell indefinitely.
 */
export class ReservationTable {
  readonly window: number;
  private readonly cells: number;
  /** key = cell * window + localStep -> agent id */
  private vertex = new Map<number, number>();
  /** key = (from * cells + to) * window + localStep -> agent id */
  private edge = new Map<number, number>();
  /** cell -> agent id, no time bound */
  private standing = new Map<number, number>();
  private base = 0;

  constructor(cellCount: number, window = DEFAULT_MAPF.window) {
    this.cells = cellCount;
    this.window = window;
  }

  /** Slide the window to start at absolute step `step`, dropping stale entries. */
  rebase(step: number): void {
    if (step === this.base) return;
    this.base = step;
    this.vertex.clear();
    this.edge.clear();
  }

  get baseStep(): number {
    return this.base;
  }

  private local(step: number): number {
    return step - this.base;
  }

  reserveVertex(cell: number, step: number, agent: number): void {
    const l = this.local(step);
    if (l < 0 || l >= this.window) return;
    this.vertex.set(cell * this.window + l, agent);
  }

  reserveEdge(from: number, to: number, step: number, agent: number): void {
    const l = this.local(step);
    if (l < 0 || l >= this.window) return;
    this.edge.set((from * this.cells + to) * this.window + l, agent);
  }

  reserveStanding(cell: number, agent: number): void {
    this.standing.set(cell, agent);
  }

  releaseStanding(cell: number): void {
    this.standing.delete(cell);
  }

  /** Standing reservations are rebuilt from scratch each planning tick. */
  clearStanding(): void {
    this.standing.clear();
  }

  standingAgent(cell: number): number {
    const a = this.standing.get(cell);
    return a === undefined ? -1 : a;
  }

  /** True when `agent` may occupy `cell` at `step`. */
  vertexFree(cell: number, step: number, agent: number, ignoreBelow = -1): boolean {
    const held = this.standing.get(cell);
    if (held !== undefined && held !== agent && held > ignoreBelow) return false;
    const l = this.local(step);
    if (l < 0 || l >= this.window) return true;
    const who = this.vertex.get(cell * this.window + l);
    return who === undefined || who === agent;
  }

  /** True when `agent` may traverse from->to at `step` (no head-on swap). */
  edgeFree(from: number, to: number, step: number, agent: number): boolean {
    const l = this.local(step);
    if (l < 0 || l >= this.window) return true;
    const who = this.edge.get((to * this.cells + from) * this.window + l);
    return who === undefined || who === agent;
  }

  /** Commit a planned path so later planners see it. */
  commit(path: MapfPath, agent: number): void {
    for (let i = 0; i < path.cells.length; i++) {
      this.reserveVertex(path.cells[i], path.steps[i], agent);
      if (i > 0) this.reserveEdge(path.cells[i - 1], path.cells[i], path.steps[i], agent);
    }
    // Hold the destination for the rest of the window: a robot that arrives
    // and stops is an obstacle, and pretending otherwise is how simulated
    // fleets produce impossible throughput numbers.
    const lastCell = path.cells[path.cells.length - 1];
    const lastStep = path.steps[path.steps.length - 1];
    for (let s = lastStep; s < this.base + this.window; s++) {
      this.reserveVertex(lastCell, s, agent);
    }
  }
}

export interface MapfPath {
  /** Cell indices, starting at the robot's current cell. */
  cells: number[];
  /** Absolute step index at which the robot *arrives* at each cell. */
  steps: number[];
}

/** 4-neighbourhood: AMRs on a rectilinear aisle grid do not cut corners. */
const DIRS: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/**
 * True-distance heuristic: steps from every cell to `goal` over the static
 * grid, ignoring other robots (Dijkstra on the 4-neighbourhood, one step per
 * move plus any extra cell cost).
 *
 * This is the "hierarchical" half of HCA*. With a Manhattan heuristic the
 * space-time search walks into rack dead-ends and, whenever the goal lies
 * beyond the planning window, explores the entire window before giving up —
 * measured at ~3 ms per robot per tick, which is most of a fleet's budget. A
 * pre-computed true distance makes the same search expand roughly the path
 * length. Admissible with turn penalties, since it ignores them.
 */
export function stepDistanceField(grid: Grid, goal: number): Float32Array {
  const dist = new Float32Array(grid.length).fill(Infinity);
  if (goal < 0 || goal >= grid.length || grid.blocked[goal]) return dist;

  // Uniform step costs (the normal case for an aisle grid) make this a plain
  // BFS, which is several times cheaper than running it through a heap — and
  // this runs once per distinct goal, every planning tick.
  let uniform = true;
  for (let i = 0; i < grid.cost.length; i++) {
    if (grid.cost[i] !== 1) {
      uniform = false;
      break;
    }
  }
  if (uniform) {
    const queue = new Int32Array(grid.length);
    let head = 0;
    let tail = 0;
    dist[goal] = 0;
    queue[tail++] = goal;
    while (head < tail) {
      const cur = queue[head++];
      const cx = grid.cellX(cur);
      const cy = grid.cellY(cur);
      const nd = dist[cur] + 1;
      for (const [dx, dy] of DIRS) {
        const nxx = cx + dx;
        const nyy = cy + dy;
        if (!grid.inside(nxx, nyy)) continue;
        const ni = grid.idx(nxx, nyy);
        if (grid.blocked[ni] || Number.isFinite(dist[ni])) continue;
        dist[ni] = nd;
        queue[tail++] = ni;
      }
    }
    return dist;
  }

  const heap = new MinHeap(256);
  dist[goal] = 0;
  heap.push(0, goal);
  while (heap.size > 0) {
    const key = heap.peekKey();
    const cur = heap.pop();
    if (cur < 0) break;
    // Float32 storage, double keys: judge staleness relatively (see Grid).
    if (key > dist[cur] * (1 + 1e-6) + 1e-6) continue;
    const cx = grid.cellX(cur);
    const cy = grid.cellY(cur);
    for (const [dx, dy] of DIRS) {
      const nxx = cx + dx;
      const nyy = cy + dy;
      if (!grid.inside(nxx, nyy)) continue;
      const ni = grid.idx(nxx, nyy);
      if (grid.blocked[ni]) continue;
      const nd = dist[cur] + 1 + (grid.cost[ni] - 1);
      if (nd < dist[ni] - 1e-9) {
        dist[ni] = nd;
        heap.push(nd, ni);
      }
    }
  }
  return dist;
}

/**
 * Space-time A* with wait actions.
 *
 * @param startStep  absolute step at which the robot is at `start`
 * @param heading    current facing as a DIRS index, or -1 if unknown (no turn cost)
 */
export function spaceTimeAStar(
  grid: Grid,
  start: number,
  goal: number,
  startStep: number,
  table: ReservationTable,
  agent: number,
  heading: number,
  opts: MapfOptions = DEFAULT_MAPF,
  ignoreBelow = -1,
  /** True-distance field from `stepDistanceField(grid, goal)`; cached by caller. */
  trueDistance?: Float32Array,
): MapfPath | null {
  if (grid.blocked[goal]) return null;
  if (trueDistance && !Number.isFinite(trueDistance[start])) return null; // statically unreachable
  const window = opts.window;
  const nCells = grid.length;
  // Node identity is (cell, localStep, heading); heading is folded in so the
  // turn penalty does not make the search inconsistent.
  const headings = 5; // 4 directions + unknown
  const stateOf = (cell: number, local: number, head: number): number =>
    (cell * window + local) * headings + (head < 0 ? 4 : head);

  const gScore = new Map<number, number>();
  const parent = new Map<number, number>();
  const heap = new MinHeap(2048);
  const gx = grid.cellX(goal);
  const gy = grid.cellY(goal);
  const h = trueDistance
    ? (cell: number): number => {
        const d = trueDistance[cell];
        return Number.isFinite(d) ? d : 1e6;
      }
    : (cell: number): number =>
        Math.abs(grid.cellX(cell) - gx) + Math.abs(grid.cellY(cell) - gy);

  const startState = stateOf(start, 0, heading);
  gScore.set(startState, 0);
  heap.push(h(start), startState);
  let expanded = 0;
  let goalState = -1;

  while (heap.size > 0 && expanded < opts.maxExpand) {
    const cur = heap.pop();
    if (cur < 0) break;
    expanded++;
    const curHead = (cur % headings) === 4 ? -1 : cur % headings;
    const packed = Math.floor(cur / headings);
    const local = packed % window;
    const cell = Math.floor(packed / window);
    const g = gScore.get(cur) ?? Infinity;

    if (cell === goal) {
      goalState = cur;
      break;
    }
    if (local + 1 >= window) {
      // Reached the planning horizon. A* pops in f order, so this is the most
      // promising state at the edge of the window: commit to it and replan on
      // the next tick. This is what keeps the search bounded when the goal is
      // further away than the window — the normal case in a big hall.
      goalState = cur;
      break;
    }

    const step = startStep + local + 1;
    const cx = grid.cellX(cell);
    const cy = grid.cellY(cell);

    // Wait in place.
    if (table.vertexFree(cell, step, agent, ignoreBelow)) {
      const ns = stateOf(cell, local + 1, curHead);
      const ng = g + 1;
      if (ng < (gScore.get(ns) ?? Infinity)) {
        gScore.set(ns, ng);
        parent.set(ns, cur);
        heap.push(ng + h(cell), ns);
      }
    }

    for (let d = 0; d < DIRS.length; d++) {
      const nxx = cx + DIRS[d][0];
      const nyy = cy + DIRS[d][1];
      if (!grid.inside(nxx, nyy)) continue;
      const ni = grid.idx(nxx, nyy);
      if (grid.blocked[ni]) continue;
      if (!table.vertexFree(ni, step, agent, ignoreBelow)) continue;
      if (!table.edgeFree(cell, ni, step, agent)) continue;
      const turn = curHead >= 0 && curHead !== d ? opts.turnPenalty : 0;
      const ng = g + 1 + turn + (grid.cost[ni] - 1);
      const ns = stateOf(ni, local + 1, d);
      if (ng < (gScore.get(ns) ?? Infinity)) {
        gScore.set(ns, ng);
        parent.set(ns, cur);
        // Tie-break towards the goal. On a grid f = g + h is near-constant
        // along every optimal path, so without a tie-breaker the search
        // spreads across thousands of equal-cost states instead of driving at
        // the goal. The 0.1% weight makes it epsilon-suboptimal, which costs
        // nothing here: the plan is re-derived every window anyway.
        heap.push(ng + h(ni) * 1.001, ns);
      }
    }
  }

  if (goalState < 0) {
    // No complete plan inside the window: take the best partial progress we
    // found, which is what keeps a congested fleet moving instead of frozen.
    let best = -1;
    let bestScore = Infinity;
    for (const [state, g] of gScore) {
      const packed = Math.floor(state / headings);
      const cell = Math.floor(packed / window);
      const score = h(cell) * 2 + g * 0.1;
      if (score < bestScore) {
        bestScore = score;
        best = state;
      }
    }
    if (best < 0 || best === startState) return null;
    goalState = best;
  }

  const cells: number[] = [];
  const steps: number[] = [];
  let node = goalState;
  while (node !== undefined) {
    const packed = Math.floor(node / headings);
    const local = packed % window;
    cells.push(Math.floor(packed / window));
    steps.push(startStep + local);
    const p = parent.get(node);
    if (p === undefined) break;
    node = p;
  }
  cells.reverse();
  steps.reverse();
  if (cells.length < 2) return null;
  void nCells;
  return { cells, steps };
}

/** Direction index from cell a to adjacent cell b, or -1. */
export function dirBetween(grid: Grid, a: number, b: number): number {
  const dx = grid.cellX(b) - grid.cellX(a);
  const dy = grid.cellY(b) - grid.cellY(a);
  for (let d = 0; d < DIRS.length; d++) {
    if (DIRS[d][0] === dx && DIRS[d][1] === dy) return d;
  }
  return -1;
}

export const MAPF_DIRS = DIRS;
