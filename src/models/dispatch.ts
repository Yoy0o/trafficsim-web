import type { Rng } from '../core/rng';

/**
 * Task generation and dispatch for the warehouse pack.
 *
 * The dispatch rule is the single biggest lever on warehouse throughput — far
 * bigger than robot speed — so it is a first-class, swappable parameter rather
 * than hard-coded logic. Three rules are provided because they bracket what
 * real WMS/WCS products do:
 *
 *   - fifo    : strict order age. Fair, worst travel distance. The baseline a
 *               customer recognises from their current system.
 *   - nearest : greedy shortest-travel assignment. Best raw throughput, starves
 *               far-away picks, and that starvation is visible in the age KPI.
 *   - regret  : auction with regret-based selection — assign the task whose
 *               second-best robot is much worse than its best. A cheap
 *               approximation of the optimal assignment that keeps most of the
 *               travel saving without the starvation.
 *   - deadline: age-weighted cost, i.e. travel minus a slack bonus. What
 *               operations actually wants when waves have cut-off times.
 */

export type DispatchRule = 'fifo' | 'nearest' | 'regret' | 'deadline';

export const TaskState = {
  Pending: 0,
  Assigned: 1,
  AtPick: 2,
  Carrying: 3,
  Done: 4,
} as const;
export type TaskStateValue = (typeof TaskState)[keyof typeof TaskState];

export interface Task {
  id: number;
  /** Grid cell to pick from (the aisle cell facing the rack). */
  pickCell: number;
  /** Grid cell of the destination station. */
  dropCell: number;
  stationIndex: number;
  /** Lines (SKUs) on this task; drives pick service time. */
  lines: number;
  createdT: number;
  assignedT: number;
  pickedT: number;
  doneT: number;
  state: TaskStateValue;
  robot: number;
  /** Soft deadline, s. Exceeded tasks are reported as late. */
  dueT: number;
  priority: number;
}

export class TaskPool {
  private nextId = 1;
  readonly pending: Task[] = [];
  readonly active = new Map<number, Task>();
  completed = 0;
  late = 0;
  /** Sum of completion ages, for mean order cycle time. */
  cycleSum = 0;
  linesDone = 0;

  create(
    pickCell: number,
    dropCell: number,
    stationIndex: number,
    lines: number,
    t: number,
    slack: number,
    priority = 0,
  ): Task {
    const task: Task = {
      id: this.nextId++,
      pickCell,
      dropCell,
      stationIndex,
      lines,
      createdT: t,
      assignedT: -1,
      pickedT: -1,
      doneT: -1,
      state: TaskState.Pending,
      robot: -1,
      dueT: t + slack,
      priority,
    };
    this.pending.push(task);
    return task;
  }

  assign(task: Task, robot: number, t: number): void {
    const i = this.pending.indexOf(task);
    if (i >= 0) this.pending.splice(i, 1);
    task.robot = robot;
    task.assignedT = t;
    task.state = TaskState.Assigned;
    this.active.set(task.id, task);
  }

  finish(task: Task, t: number): void {
    task.doneT = t;
    task.state = TaskState.Done;
    this.active.delete(task.id);
    this.completed++;
    this.linesDone += task.lines;
    this.cycleSum += t - task.createdT;
    if (t > task.dueT) this.late++;
  }

  /** Oldest pending task age, s. The number a shift supervisor watches. */
  oldestAge(t: number): number {
    let age = 0;
    for (const task of this.pending) age = Math.max(age, t - task.createdT);
    return age;
  }

  get meanCycle(): number {
    return this.completed > 0 ? this.cycleSum / this.completed : 0;
  }
}

export interface DispatchCandidate {
  robot: number;
  /** Estimated travel cost, in seconds. */
  cost: number;
}

/**
 * Assign pending tasks to idle robots.
 *
 * @param costFn  travel-time estimate from a robot to a task's pick cell.
 *                Manhattan distance / speed is the right estimate here: the
 *                aisle grid is rectilinear, so it is tight, and calling the
 *                full planner for every (robot, task) pair would dominate the
 *                step budget.
 * @returns the pairs to commit, in commit order.
 */
export function dispatchTasks(
  rule: DispatchRule,
  idleRobots: readonly number[],
  pending: readonly Task[],
  t: number,
  costFn: (robot: number, task: Task) => number,
  rng: Rng,
  maxAssign = 32,
): { robot: number; task: Task }[] {
  const out: { robot: number; task: Task }[] = [];
  if (idleRobots.length === 0 || pending.length === 0) return out;
  const robots = idleRobots.slice();
  const tasks = pending.slice();

  const take = (robot: number, task: Task): void => {
    out.push({ robot, task });
    robots.splice(robots.indexOf(robot), 1);
    tasks.splice(tasks.indexOf(task), 1);
  };

  while (robots.length > 0 && tasks.length > 0 && out.length < maxAssign) {
    if (rule === 'fifo') {
      // Oldest task first, to its cheapest robot.
      let oldest = tasks[0];
      for (const task of tasks) {
        if (task.priority > oldest.priority) oldest = task;
        else if (task.priority === oldest.priority && task.createdT < oldest.createdT) oldest = task;
      }
      let best = robots[0];
      let bestCost = Infinity;
      for (const r of robots) {
        const c = costFn(r, oldest);
        if (c < bestCost) {
          bestCost = c;
          best = r;
        }
      }
      take(best, oldest);
      continue;
    }

    if (rule === 'nearest' || rule === 'deadline') {
      let bestPair: { robot: number; task: Task } | null = null;
      let bestScore = Infinity;
      for (const r of robots) {
        for (const task of tasks) {
          let score = costFn(r, task);
          if (rule === 'deadline') {
            // Slack-weighted: a task about to miss its cut-off gets a discount
            // roughly equal to the travel time an operator would accept.
            const slack = task.dueT - t;
            score -= Math.max(0, 120 - slack) * 0.5 + task.priority * 60;
          }
          if (score < bestScore) {
            bestScore = score;
            bestPair = { robot: r, task };
          }
        }
      }
      if (!bestPair) break;
      take(bestPair.robot, bestPair.task);
      continue;
    }

    // regret: for each task, best and second-best robot; commit the task with
    // the largest gap, because that is the assignment we would most regret
    // getting wrong.
    let bestTask: Task | null = null;
    let bestRobot = -1;
    let bestRegret = -Infinity;
    for (const task of tasks) {
      let b1 = Infinity;
      let b2 = Infinity;
      let who = -1;
      for (const r of robots) {
        const c = costFn(r, task);
        if (c < b1) {
          b2 = b1;
          b1 = c;
          who = r;
        } else if (c < b2) {
          b2 = c;
        }
      }
      if (who < 0) continue;
      const regret = (Number.isFinite(b2) ? b2 - b1 : 0) + task.priority * 30 + (t - task.createdT) * 0.2;
      if (regret > bestRegret) {
        bestRegret = regret;
        bestTask = task;
        bestRobot = who;
      }
    }
    if (!bestTask || bestRobot < 0) break;
    take(bestRobot, bestTask);
  }

  // Tie-break jitter: with identical costs (a fresh, symmetric layout) a
  // deterministic order creates artificial lane preference. Shuffling the
  // commit order keeps the run reproducible but removes the artefact.
  rng.shuffle(out);
  return out;
}

export interface BatteryPolicy {
  /** Usable capacity, in seconds of driving. */
  capacity: number;
  /** Drain per second while driving / while idle. */
  drainDrive: number;
  drainIdle: number;
  /** Charge gained per second on a charger. */
  chargeRate: number;
  /** Go charge below this state of charge (0..1). */
  low: number;
  /** Leave the charger above this state of charge. */
  resume: number;
}

export const DEFAULT_BATTERY: BatteryPolicy = {
  capacity: 4 * 3600,
  drainDrive: 1,
  drainIdle: 0.25,
  chargeRate: 3,
  low: 0.25,
  resume: 0.85,
};

export function shouldCharge(soc: number, policy: BatteryPolicy, charging: boolean): boolean {
  return charging ? soc < policy.resume : soc < policy.low;
}

/**
 * Pick service time: a fixed handling time plus a per-line time, with
 * lognormal-ish variability. Matches how MTM/time-study data for picking is
 * published (a setup element plus a per-unit element).
 */
export function pickServiceTime(lines: number, base: number, perLine: number, rng: Rng): number {
  const nominal = base + lines * perLine;
  return Math.max(1, nominal * rng.normalClamped(1, 0.22, 0.5, 2.2));
}

/**
 * S-shape (traversal) route length for a manual picker, in aisle crossings.
 * Kept here because the roadmap's manual-pick mode needs the classical
 * heuristics (Ratliff & Rosenthal 1983 is optimal for single-block warehouses;
 * S-shape and largest-gap are what operations actually run).
 */
export function sShapeAisleOrder(aislesWithPicks: readonly number[]): number[] {
  return [...aislesWithPicks].sort((a, b) => a - b);
}
