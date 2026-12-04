/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { randomUUID } from 'node:crypto';
import cluster from 'node:cluster';
import { RESTART_REQUEST, RESTART_REPLY } from 'business/src/workerRollingRestart.ts';
import type { RunState } from 'business/src/workerRollingRestart.ts';

/**
 * Worker side of `POST /system/admin/core/restart-workers` and of its state
 * (`GET`): asks the master (`RESTART_REQUEST` IPC, the master's side is
 * `restartRequestHandler` in business/src/workerRollingRestart.ts). Answers
 * `no-master` when this process has no master (a single-process server) and
 * `no-answer` when the master did not answer in time (see `askMaster`).
 */

const DEFAULT_TIMEOUT_MS = 3000;

type ProcessLike = {
  send?: (message: unknown, cb?: (err: Error | null) => void) => unknown;
  on: (event: string, fn: (message: unknown) => void) => unknown;
};
export type MasterAnswer = { started: boolean; state: RunState };
type AskOptions = { op: 'start' | 'status'; timeoutMs?: number };

const pendingByHandle = new WeakMap<ProcessLike, Map<string, (answer: MasterAnswer | null) => void>>();

function pendingOf (processHandle: ProcessLike): Map<string, (answer: MasterAnswer | null) => void> {
  let pending = pendingByHandle.get(processHandle);
  if (pending != null) return pending;
  const created = new Map<string, (answer: MasterAnswer | null) => void>();
  pending = created;
  pendingByHandle.set(processHandle, created);
  processHandle.on('message', (message: unknown) => {
    const reply = message as { type?: string; requestId?: string; started?: unknown; state?: RunState } | null;
    if (reply == null || reply.type !== RESTART_REPLY || typeof reply.requestId !== 'string') return;
    const settle = created.get(reply.requestId);
    if (settle != null) settle(reply.state != null ? { started: reply.started === true, state: reply.state } : null);
  });
  return created;
}

type MasterLink = { processHandle: ProcessLike; isWorker: boolean };
let linkForTests: MasterLink | null = null;

/** Tests only: talk to this handle as if it were the master (null: the real one). */
export function setMasterLinkForTests (link: MasterLink | null): void {
  linkForTests = link;
}

function link (): MasterLink {
  return linkForTests ?? { processHandle: process as unknown as ProcessLike, isWorker: cluster.isWorker };
}

/** Whether this process runs under a master that can restart its workers. */
export function hasMaster (): boolean {
  const { processHandle, isWorker } = link();
  return isWorker && typeof processHandle.send === 'function';
}

/**
 * The master's answer; `no-master` when this process has none (a
 * single-process server), `no-answer` when the master did not answer in time
 * (or the message did not reach it, or the reply carried no state): it may
 * still act on it.
 */
export async function askMaster ({ op, timeoutMs = DEFAULT_TIMEOUT_MS }: AskOptions): Promise<MasterAnswer | 'no-master' | 'no-answer'> {
  if (!hasMaster()) return 'no-master';
  const { processHandle } = link();
  const pending = pendingOf(processHandle);
  const requestId = randomUUID();
  const answer = await new Promise<MasterAnswer | null>((resolve) => {
    const settle = (reply: MasterAnswer | null) => {
      if (!pending.has(requestId)) return;
      pending.delete(requestId);
      clearTimeout(timer);
      resolve(reply);
    };
    pending.set(requestId, settle);
    const timer = setTimeout(() => settle(null), timeoutMs);
    try {
      processHandle.send!({ type: RESTART_REQUEST, requestId, op }, (err) => { if (err != null) settle(null); });
    } catch {
      settle(null);
    }
  });
  return answer ?? 'no-answer';
}
