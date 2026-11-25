import type { ParamValues, SnapshotData, WorldDescriptor } from '../core/types';

/**
 * Worker protocol.
 *
 * The simulation never runs on the main thread: a long step must not be able
 * to drop a frame or block input. Everything crosses this boundary as plain
 * data, and snapshot buffers are transferred rather than copied.
 *
 * The same worker serves two modes:
 *   - interactive : advance in wall-clock time, publish frames
 *   - batch       : run a list of (params, seed) cases to a horizon as fast as
 *                   possible and return only the summaries (the sweep runner
 *                   spawns one worker per core)
 */

export interface InitMessage {
  type: 'init';
  scenario: string;
  values: ParamValues;
  seed: number;
  /** Simulated seconds to stop at; 0 = open-ended. */
  horizon: number;
  frameIntervalMs: number;
}

export interface ControlMessage {
  type: 'control';
  playing?: boolean;
  /** Simulated seconds per wall second. */
  speed?: number;
  /** Advance exactly one native step and publish a frame. */
  stepOnce?: boolean;
}

export interface ParamsMessage {
  type: 'params';
  /** Rebuilds the scenario; interactive runs restart from t=0. */
  values: ParamValues;
  seed: number;
}

export interface BatchCase {
  id: string;
  label: string;
  values: ParamValues;
  seed: number;
}

export interface BatchMessage {
  type: 'batch';
  scenario: string;
  horizon: number;
  cases: BatchCase[];
}

export type ToWorker = InitMessage | ControlMessage | ParamsMessage | BatchMessage;

export interface ReadyMessage {
  type: 'ready';
  world: WorldDescriptor;
  dt: number;
}

export interface FrameMessage {
  type: 'frame';
  snapshot: SnapshotData;
  /** Achieved simulated seconds per wall second. */
  rtf: number;
  throttled: boolean;
  finished: boolean;
}

export interface BatchProgressMessage {
  type: 'batch-progress';
  caseId: string;
  /** 0..1 within the current case. */
  fraction: number;
  done: number;
  total: number;
}

export interface BatchResultMessage {
  type: 'batch-result';
  caseId: string;
  label: string;
  values: ParamValues;
  seed: number;
  summary: Record<string, number>;
  wallMs: number;
}

export interface BatchDoneMessage {
  type: 'batch-done';
}

export interface ErrorMessage {
  type: 'error';
  message: string;
  stack?: string;
}

export type FromWorker =
  | ReadyMessage
  | FrameMessage
  | BatchProgressMessage
  | BatchResultMessage
  | BatchDoneMessage
  | ErrorMessage;
