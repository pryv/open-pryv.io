/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';

// Mall handle: pure pass-through to dispatch/retryScheduler (untyped
// requires); never inspected here.
import type { CmcLogger, MallLike, VerifyCounterparty } from './_types.ts';
import type { MemberSweep } from './memberSweep.ts';
import type { ConfirmGrant } from './counterpartyIdentity.ts';
import type { PeerHostPolicy } from 'business/src/outbound/peerAllowList.ts';
import type { DeletionOutbox } from './retryQueue.ts';
import * as C from './constants.ts';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: retry-loop bootstrap helper.
 *
 * Wires `RetryScheduler` onto the api-server worker, gated on:
 *   1. config `cmc.retryLoop.enabled` (true in the default config);
 *   2. config `cmc.retryLoop.startScheduler` not false (false: records are
 *      queued, the loop runs elsewhere);
 *   3. the designated loop worker (defaultIsLoopWorker): only ONE worker
 *      runs the loop so the same retry is not dispatched from N workers in
 *      parallel.
 *
 * The host supplies a `userIdsProvider` callback that yields the userIds to
 * scan each tick (the api-server passes the accounts not being erased). If
 * absent, the loop is not started even when enabled.
 *
 * Returns the `RetryScheduler` instance (null when any gate above is not
 * met) so the host and tests can introspect it and stop it (`stopAll`).
 */

const { RetryScheduler } = require('./retryScheduler.ts');
const { dispatch } = require('./dispatch.ts');
const retryQueue: typeof import('./retryQueue.ts') = require('./retryQueue.ts');
type Identity = { username?: string; host?: string; apiEndpoint?: string; [k: string]: unknown };
type BootDeps = {
  config: { get: (key: string) => unknown };
  mall: MallLike;
  selfIdentityFor: (userId: string) => Identity;
  // The counterparty identity check, forwarded to the dispatch: a retried
  // accept, incoming accept or back-channel is verified like a live one.
  verifyCounterparty?: VerifyCounterparty;
  // The requester-side grant check, forwarded the same way.
  confirmGrant?: ConfirmGrant;
  // Which platforms this one exchanges with, forwarded the same way.
  peerPolicy: PeerHostPolicy;
  // A member's stated account id is judged with it (handleAccept).
  memberAccountOf?: (username: string) => Promise<{ userId: string } | { onOtherCore: true } | null>;
  fetch: (url: string, init?: Record<string, unknown>) => Promise<Response>;
  logger?: CmcLogger;
  userIdsProvider?: () => Promise<string[]> | string[];
  // Optional: a cluster worker id check. Defaults to checking the
  // node:cluster module if available.
  isLoopWorker?: () => boolean;
  // Resolves when the loop may start (see `predecessorGone`); `cancelled`
  // turns true at `stopAll`. Null: at once.
  startAfter?: ((cancelled: () => boolean) => Promise<void>) | null;
  // Account delegation, forwarded to the dispatch (see handleAccept.ts): a
  // retried accept given through a delegation must still find its lineage
  // and its relationship.
  lineageOf?: (access: unknown) => { kind?: unknown; relId?: unknown; delegate?: unknown; viaAccessId?: unknown } | null;
  relationshipExists?: (userId: string, relId: string) => Promise<boolean> | boolean;
  // Verified email, forwarded the same way: a retried accept that has no
  // grant yet is checked like a live one.
  primaryEmailProved?: (userId: string) => Promise<boolean> | boolean;
  // Group accounts (memberSweep.ts): forwarded to the dispatch (a retried
  // revoke sweeps), and its periodic ledger pass runs on its own scheduler
  // beside the retry loop (`cmc:memberAccess:sweepIntervalMs`), once at boot
  // then on the interval, on the same designated worker.
  memberSweep?: MemberSweep;
  // The core's outbox of revoke notices from deleted accounts (host-resolved,
  // storage-agnostic here): drained by a pass of its own on the same worker,
  // at the retry-loop interval, once at boot (a row queued before a restart
  // goes out as soon as it is due).
  deletionOutbox?: () => Promise<DeletionOutbox>;
  // The single-use link claim, forwarded to the dispatch: a retried incoming
  // accept takes it like a delivered one (handleIncomingAccept).
  claimAccept?: (userId: string, capabilityId: string, accepter: string) => Promise<boolean>;
  // Forwarded to the dispatch: the events a re-dispatch writes (status
  // stamps, the inbox copy of a resumed accept) notify the account's
  // listeners like a live dispatch's.
  notifyEventChanged?: (userId: string, event: { id?: string }) => void;
};

/**
 * Which process runs the loop. The master names it (`PRYV_CMC_LOOP_WORKER`
 * `'1'` on the API worker it designates, `'0'` on the others; the
 * replacement of a dead designated worker gets `'1'`, like the webhooks
 * service), so a worker crash never stops the loop for good. Without the
 * variable (an older master, a test harness): cluster worker id 1, or a
 * standalone process.
 */
function defaultIsLoopWorker (env: Record<string, string | undefined> = process.env): boolean {
  const named = env.PRYV_CMC_LOOP_WORKER;
  if (named === '1') return true;
  if (named === '0') return false;
  try {
    const cluster = require('node:cluster');
    // Worker mode → only worker id 1 runs the loop.
    if (cluster.isWorker) {
      return cluster.worker?.id === 1;
    }
    // Standalone / primary process: always run.
    return true;
  } catch (_e) {
    return true;
  }
}

/** The old worker is ended at most 15 s after its replacement listens, which takes at most 120 s (business/src/workerRollingRestart.ts). */
const PREDECESSOR_MAX_WAIT_MS = 180_000;
const PREDECESSOR_POLL_MS = 500;

/** Whether this pid is a running process of ours (EPERM: the pid went to another user's process). */
function isRunning (pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The wait of a replacement forked by a rolling restart: the master names the
 * pid of the worker it replaces in `PRYV_CMC_LOOP_AFTER_PID` when it hands the
 * loop over. The loop does not claim a record before it sends it, so the two
 * must not run together: the replacement starts its loop once the old worker
 * ended. Null without the variable (first fork, replacement of a crashed one).
 * A process still there after `maxWaitMs` does not stop the loop for good.
 */
function predecessorGone (
  env: Record<string, string | undefined> = process.env,
  opts: { isRunning?: (pid: number) => boolean; pollMs?: number; maxWaitMs?: number; logger?: CmcLogger } = {}
): ((cancelled: () => boolean) => Promise<void>) | null {
  const pid = Number(env.PRYV_CMC_LOOP_AFTER_PID);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  const alive = opts.isRunning ?? isRunning;
  const pollMs = opts.pollMs ?? PREDECESSOR_POLL_MS;
  const maxWaitMs = opts.maxWaitMs ?? PREDECESSOR_MAX_WAIT_MS;
  return async (cancelled) => {
    const until = Date.now() + maxWaitMs;
    while (alive(pid) && !cancelled()) {
      if (Date.now() >= until) {
        opts.logger?.warn?.('cmc/bootRetryLoop: the replaced worker is still there, the loop starts anyway', { pid, maxWaitMs });
        return;
      }
      await new Promise<void>((resolve) => { setTimeout(resolve, pollMs).unref(); });
    }
  };
}

/**
 * Start the retry-loop scheduler if config allows it + we're the
 * designated worker, with the member ledger pass and the deletion outbox
 * pass when their deps are given. Returns the scheduler instance or null.
 *
 * The caller is responsible for `await scheduler.stopAll()` on shutdown
 * if it wants a graceful drain (it stops the three schedulers; `stop()`
 * alone stops only the retry loop).
 */
function startRetryLoopIfEnabled (deps: BootDeps): unknown {
  const enabled = deps.config.get('cmc:retryLoop:enabled');
  if (enabled !== true) {
    // Worth the operator's eye: a consent revoke that could not reach its
    // counterparty is not retried, a member offboarding that left residuals
    // on a patient core is not re-swept, memberships that expired or vanished
    // are not swept (their children expire on their own, within maxTtl).
    deps.logger?.warn?.('cmc/bootRetryLoop: cmc.retryLoop.enabled is false: undeliverable revoke notices are not retried (the notices of a deleted account included), residual member accesses are not re-swept, expired memberships are not swept');
    return null;
  }
  if (deps.userIdsProvider == null) {
    deps.logger?.warn?.('cmc/bootRetryLoop: enabled but no userIdsProvider supplied — loop not started');
    return null;
  }
  // Queueing on, scheduler off: the in-process test core (its suites drive
  // the loop by hand) and an operator who runs the loop elsewhere.
  if (deps.config.get('cmc:retryLoop:startScheduler') === false) {
    deps.logger?.info?.('cmc/bootRetryLoop: cmc.retryLoop.startScheduler is false: records are queued, the loop is not started here');
    return null;
  }
  const isLoopWorker = (deps.isLoopWorker ?? defaultIsLoopWorker)();
  if (!isLoopWorker) {
    deps.logger?.debug?.('cmc/bootRetryLoop: not the designated worker — skipping');
    return null;
  }

  const intervalMs = deps.config.get('cmc:retryLoop:intervalMs') || 60_000;
  const perUserLimit = deps.config.get('cmc:retryLoop:perUserLimit') || 100;
  // Each pass backs off from the accounts it found idle: a pass that saw no
  // pending retry record (the retry loop) or no live or residual ledger
  // record (the ledger pass) marks the account idle for IDLE_RECHECK_MS and
  // skips it until then. Every account has the hidden streams, so presence
  // tells nothing; idleness does. A record queued meanwhile waits at most
  // that long, plus one interval, for its first loop attempt (inside its
  // stale threshold: 2 h for a trigger record, 30 h for a delivery).
  const retryIdle = idleBackoff(deps.userIdsProvider);
  const ledgerIdle = idleBackoff(deps.userIdsProvider);

  const retryDeps = {
    mall: deps.mall,
    dispatch,
    dispatchDeps: {
      mall: deps.mall,
      fetch: deps.fetch,
      logger: deps.logger,
      selfIdentityFor: deps.selfIdentityFor,
      verifyCounterparty: deps.verifyCounterparty,
      confirmGrant: deps.confirmGrant,
      peerPolicy: deps.peerPolicy,
      memberAccountOf: deps.memberAccountOf,
      lineageOf: deps.lineageOf,
      relationshipExists: deps.relationshipExists,
      primaryEmailProved: deps.primaryEmailProved,
      memberSweep: deps.memberSweep,
      claimAccept: deps.claimAccept,
      notifyEventChanged: deps.notifyEventChanged,
      // The retry loop OWNS the retry lifecycle: processRetryEvent
      // reschedules (or retires) the very event it is re-dispatching. The
      // dispatch it calls must therefore NOT also auto-enqueue a fresh retry
      // on failure: that would leave a still-failing item both rescheduled
      // AND re-queued as a duplicate, and each duplicate spawns its own, so
      // one stuck delivery fans the retries stream out geometrically.
      enqueueRetries: false,
    },
    logger: deps.logger,
  };

  const scheduler = new RetryScheduler({
    retryDeps,
    userIdsProvider: retryIdle.provider,
    perUserLimit,
    logger: deps.logger,
    runRetryLoop: async (params: { userId: string; deps: unknown; limit?: number }) => {
      const summary = await retryQueue.runRetryLoop(params as Parameters<typeof retryQueue.runRetryLoop>[0]);
      retryIdle.note(params.userId, summary.pendingTotal === 0);
      return summary;
    },
  });
  const starts: Array<() => void> = [() => {
    scheduler.start(intervalMs);
    deps.logger?.info?.('cmc/bootRetryLoop: started', { intervalMs, perUserLimit });
  }];

  // The member ledger pass: expired memberships swept, settled records
  // pruned. Its own scheduler (its own interval), eager first run.
  if (deps.memberSweep != null) {
    const sweep = deps.memberSweep;
    const sweepIntervalMs = (deps.config.get('cmc:memberAccess:sweepIntervalMs') as number) || C.MEMBER_ACCESS_CONFIG_DEFAULTS.sweepIntervalMs;
    const ledgerScheduler = new RetryScheduler({
      retryDeps,
      userIdsProvider: ledgerIdle.provider,
      logger: deps.logger,
      runRetryLoop: async ({ userId }: { userId: string }) => {
        const r = await sweep.runLedgerPass(userId);
        ledgerIdle.note(userId, r.records === 0);
        return { processed: r.swept + r.expired + r.residuals + r.pruned, succeeded: r.swept + r.residuals, rescheduled: 0, failedPermanent: 0, skipped: 0, pendingTotal: r.records };
      },
    });
    starts.push(() => {
      ledgerScheduler.start(sweepIntervalMs);
      ledgerScheduler.tick().catch((err: unknown) => {
        deps.logger?.warn?.('cmc/bootRetryLoop: the first member ledger pass failed', { error: String((err as Error)?.message || err) });
      });
      deps.logger?.info?.('cmc/bootRetryLoop: member ledger pass started', { sweepIntervalMs });
    });
    (scheduler as { ledgerScheduler?: unknown }).ledgerScheduler = ledgerScheduler;
  }
  // The deletion outbox pass: not per user (the accounts are gone), so its
  // scheduler visits one sentinel id and the pass reads the outbox itself.
  if (deps.deletionOutbox != null) {
    const getOutbox = deps.deletionOutbox;
    const outboxScheduler = new RetryScheduler({
      retryDeps,
      userIdsProvider: () => ['deletion-outbox'],
      logger: deps.logger,
      runRetryLoop: async () => {
        const r = await retryQueue.runDeletionOutboxPass({ outbox: await getOutbox(), deps: retryDeps, limit: perUserLimit as number });
        return { processed: r.processed, succeeded: r.succeeded + r.settled, rescheduled: r.rescheduled, failedPermanent: r.failedPermanent, skipped: 0, pendingTotal: r.pendingTotal };
      },
    });
    starts.push(() => {
      outboxScheduler.start(intervalMs);
      outboxScheduler.tick().catch((err: unknown) => {
        deps.logger?.warn?.('cmc/bootRetryLoop: the first deletion outbox pass failed', { error: String((err as Error)?.message || err) });
      });
      deps.logger?.info?.('cmc/bootRetryLoop: deletion outbox pass started', { intervalMs });
    });
    (scheduler as { outboxScheduler?: unknown }).outboxScheduler = outboxScheduler;
  }
  let stopped = false;
  const startAll = () => {
    if (stopped) return;
    for (const start of starts) start();
  };
  const startAfter = deps.startAfter !== undefined ? deps.startAfter : predecessorGone(process.env, { logger: deps.logger });
  if (startAfter == null) {
    startAll();
  } else {
    deps.logger?.info?.('cmc/bootRetryLoop: waits for the worker it replaces to end');
    startAfter(() => stopped).then(startAll).catch((err: unknown) => {
      deps.logger?.warn?.('cmc/bootRetryLoop: not started', { error: String((err as Error)?.message || err) });
    });
  }
  // One handle to stop them all at shutdown (the in-flight tick is awaited).
  (scheduler as { stopAll?: () => Promise<void> }).stopAll = async () => {
    stopped = true;
    await scheduler.stop();
    const others = scheduler as { ledgerScheduler?: { stop: () => Promise<void> }; outboxScheduler?: { stop: () => Promise<void> } };
    if (others.ledgerScheduler != null) await others.ledgerScheduler.stop();
    if (others.outboxScheduler != null) await others.outboxScheduler.stop();
  };
  return scheduler;
}

const IDLE_RECHECK_MS = 10 * 60 * 1000;

/**
 * An idle back-off over a user list: `provider()` leaves out the accounts
 * noted idle less than IDLE_RECHECK_MS ago; `note(userId, idle)` is called
 * by the pass with what it found (an active account is visited again on the
 * next tick). Accounts gone from the list leave the map once it holds more
 * than twice the list (plus 100).
 */
function idleBackoff (provider: () => Promise<string[]> | string[], now: () => number = Date.now): { provider: () => Promise<string[]>; note: (userId: string, idle: boolean) => void } {
  const idleSince = new Map<string, number>();
  return {
    provider: async () => {
      const ids = await Promise.resolve(provider());
      const t = now();
      const out = ids.filter((userId) => {
        const since = idleSince.get(userId);
        return since == null || t - since >= IDLE_RECHECK_MS;
      });
      if (idleSince.size > ids.length * 2 + 100) {
        const keep = new Set(ids);
        for (const k of idleSince.keys()) if (!keep.has(k)) idleSince.delete(k);
      }
      return out;
    },
    note: (userId, idle) => {
      if (idle) idleSince.set(userId, now());
      else idleSince.delete(userId);
    },
  };
}

export {
  startRetryLoopIfEnabled,
  defaultIsLoopWorker,
  predecessorGone,
  idleBackoff,
  IDLE_RECHECK_MS,
};
