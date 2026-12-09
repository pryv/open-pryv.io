/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * cluster_kv: master-held key/value store with TTL, accessed by
 * workers over the existing cluster IPC channel.
 *
 * Single-core scope. For cross-core state use PlatformDB.
 *
 * Wire protocol:
 *   worker → master : { type: 'kv:get'|'kv:set'|'kv:delete'|'kv:clear',
 *                       requestId, key?, value?, ttlMs?, ifUnderPrefix?, ifEquals? }
 *   master → worker : { type: 'kv:reply', requestId, ok, value?, error? }
 *
 * Values cross the channel as JSON. A TTL that is missing or not positive
 * means the entry never expires.
 *
 * `set` takes an optional `ifUnderPrefix: { prefix, max }`: the write happens
 * only while fewer than `max` live entries exist under `prefix`, and `set`
 * answers whether it wrote. Counting and writing in the one master-side step
 * is what makes a ceiling hold: a count followed by a separate write is a
 * check-then-act that every worker passes at once.
 *
 * `set` also takes `ifEquals: <value>`: the write happens only while the
 * current value equals it (compare-and-set), for read-modify-write updates.
 *
 * Failure semantics: without an IPC channel (single-process tests, CLI tools)
 * `clientFor()` uses a process-local store by default; with
 * `fallback: false`, `get` returns null and `set` / `delete` / `clear` throw.
 * Over IPC, a request with no reply within `timeoutMs` (5 s by default)
 * rejects; the master may still have applied it.
 */

const { randomUUID } = require('node:crypto');

const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const SWEEP_INTERVAL_MS = 60_000;

type StoreEntry = { value: unknown; expiresAt: number | null };
/** Write only while the prefix holds fewer than `max` live entries. */
type PrefixGuard = { prefix: string; max: number };
type SetOpts = { ttlMs?: number; ifUnderPrefix?: PrefixGuard; ifEquals?: unknown };
type KvMessage = {
  type: string;
  requestId?: string;
  key?: string;
  value?: unknown;
  ttlMs?: number;
  ifUnderPrefix?: PrefixGuard;
  ifEquals?: unknown;
  ok?: boolean;
  error?: string;
};
type WorkerLike = { send: (msg: unknown) => void };
type ProcessLike = {
  send?: (msg: unknown) => void;
  on (event: string, listener: (msg: unknown) => void): unknown;
  removeListener (event: string, listener: (msg: unknown) => void): unknown;
};
type ClusterLike = {
  on: (event: string, handler: (worker: WorkerLike, msg: KvMessage) => void) => void;
  removeListener: (event: string, handler: (worker: WorkerLike, msg: KvMessage) => void) => void;
};

/**
 * Whether a guarded write may proceed: fewer than `guard.max` live entries
 * under `guard.prefix`. Shared by the master and the in-process store so the
 * two can never disagree.
 *
 * Cost: the total store size is an upper bound on any prefix count, so a
 * store below the ceiling answers without scanning at all. Above it, the scan
 * stops once `max` live entries of the prefix are seen, but it still walks
 * past entries of other prefixes, so a refused write is O(store size) on the
 * master. Expired entries of the prefix are dropped as they are met: they
 * must not hold a slot, and this also trims what the master's 60 s sweep has
 * not reached yet (the in-process store has no sweep).
 *
 * A key that already exists skips the count. `Map.has` does not test expiry,
 * so an expired entry under that exact key lets one write through uncounted.
 * Keys are random ids or one per account (a user id); either way, replacing
 * an entry never grows the map, which is what the ceiling guards.
 */
function _prefixHasRoom (store: Map<string, StoreEntry>, guard: PrefixGuard | undefined, key: string): boolean {
  if (guard == null || !(guard.max > 0)) return true;
  // Replacing an entry that already exists does not grow the namespace.
  if (store.has(key)) return true;
  if (store.size < guard.max) return true;
  const now = Date.now();
  let count = 0;
  for (const [k, entry] of store) {
    if (!k.startsWith(guard.prefix)) continue;
    if (entry.expiresAt != null && now > entry.expiresAt) {
      store.delete(k);
      continue;
    }
    if (++count >= guard.max) return false;
  }
  return true;
}

/**
 * Compare-and-set guard: whether the live value under `key` equals `expected`
 * (compared as JSON, the form values take across the IPC channel; a missing or
 * expired entry equals only `null`). `undefined` means no guard. Checked and
 * written in the same master-side step, so a read-modify-write that sends back
 * what it read cannot overwrite another worker's write made in between.
 */
function _valueMatches (store: Map<string, StoreEntry>, key: string, expected: unknown): boolean {
  if (expected === undefined) return true;
  const entry = store.get(key);
  const live = (entry == null || (entry.expiresAt != null && Date.now() > entry.expiresAt)) ? null : entry.value;
  return JSON.stringify(live ?? null) === JSON.stringify(expected);
}

let _masterRunning = false;
let _store: Map<string, StoreEntry> | null = null;
let _sweepTimer: NodeJS.Timeout | null = null;
let _ipcHandler: ((worker: WorkerLike, msg: KvMessage) => void) | null = null;
let _log: (msg: string) => void = () => {};

let _cluster: ClusterLike | null = null;

/**
 * Initialise the master-side handler. Call once from `bin/master.js` after
 * `cluster.setupPrimary()`. Idempotent: a second call is a no-op.
 *
 * @param [opts.log] - logger; called with (msg)
 * @param [opts.cluster] - injectable for tests; defaults to `require('node:cluster')`
 */
function masterStart (opts: { log?: (msg: string) => void; cluster?: ClusterLike } = {}) {
  if (_masterRunning) return;
  _masterRunning = true;
  _log = typeof opts.log === 'function' ? opts.log : () => {};
  _store = new Map();

  _cluster = opts.cluster || require('node:cluster');
  _ipcHandler = (worker: WorkerLike, msg: KvMessage) => {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('kv:')) return;
    if (msg.type === 'kv:reply') return; // master never receives replies
    const reply = (body: Partial<KvMessage>) => {
      try { worker.send({ type: 'kv:reply', requestId: msg.requestId, ...body }); } catch (_) {
        // worker died between request + reply; not fatal
      }
    };
    try {
      switch (msg.type) {
        case 'kv:get': {
          // _store set before _ipcHandler is registered in masterStart
          const entry = _store!.get(msg.key!);
          if (!entry) return reply({ ok: true, value: null });
          if (entry.expiresAt != null && Date.now() > entry.expiresAt) {
            _store!.delete(msg.key!);
            return reply({ ok: true, value: null });
          }
          return reply({ ok: true, value: entry.value });
        }
        case 'kv:set': {
          const expiresAt = (typeof msg.ttlMs === 'number' && msg.ttlMs > 0)
            ? Date.now() + msg.ttlMs
            : null;
          if (!_valueMatches(_store!, msg.key!, msg.ifEquals) || !_prefixHasRoom(_store!, msg.ifUnderPrefix, msg.key!)) {
            return reply({ ok: true, value: false });
          }
          _store!.set(msg.key!, { value: msg.value, expiresAt });
          return reply({ ok: true, value: true });
        }
        case 'kv:delete':
          _store!.delete(msg.key!);
          return reply({ ok: true });
        case 'kv:clear':
          _store!.clear();
          return reply({ ok: true });
        default:
          return reply({ ok: false, error: 'cluster_kv: unknown op ' + msg.type });
      }
    } catch (err: unknown) {
      reply({ ok: false, error: 'cluster_kv master error: ' + (err as Error).message });
    }
  };
  _cluster!.on('message', _ipcHandler);

  _sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of _store!) {
      if (entry.expiresAt != null && now > entry.expiresAt) _store!.delete(k);
    }
  }, SWEEP_INTERVAL_MS);
  _sweepTimer!.unref();
  _log('cluster_kv master started');
}

/**
 * Stop the master-side handler + clear the store. Mainly for tests.
 */
function masterStop () {
  if (!_masterRunning) return;
  if (_cluster && _ipcHandler) _cluster.removeListener('message', _ipcHandler);
  _ipcHandler = null;
  _cluster = null;
  if (_sweepTimer) clearInterval(_sweepTimer);
  _sweepTimer = null;
  if (_store) _store.clear();
  _store = null;
  _masterRunning = false;
}

/**
 * Read access to master's store, used by the in-process test path that
 * wants to introspect without going through IPC.
 */
function _masterStoreForTests () {
  return _store;
}

// ---------- Worker-side client ----------

type PendingRequest = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/**
 * One `message` listener per process handle, dispatching replies by
 * requestId. A listener per request would pass Node's default listener cap
 * (and log MaxListenersExceededWarning) as soon as more than ten requests
 * are in flight in one worker. The listener is removed when nothing is pending.
 */
const _dispatchers = new WeakMap<ProcessLike, { pending: Map<string, PendingRequest>; onMsg: (raw: unknown) => void }>();

function _dispatcherFor (processHandle: ProcessLike) {
  let d = _dispatchers.get(processHandle);
  if (d == null) {
    const pending = new Map<string, PendingRequest>();
    const onMsg = (raw: unknown) => {
      const msg = raw as KvMessage | null;
      if (!msg || msg.type !== 'kv:reply' || typeof msg.requestId !== 'string') return;
      const entry = pending.get(msg.requestId);
      if (entry == null) return;
      _settle(processHandle, msg.requestId);
      if (msg.ok) {
        entry.resolve({ value: msg.value });
      } else {
        entry.reject(new Error(msg.error || 'cluster_kv error'));
      }
    };
    d = { pending, onMsg };
    _dispatchers.set(processHandle, d);
  }
  return d;
}

/** Drop a pending request; detach the listener when none is left. */
function _settle (processHandle: ProcessLike, requestId: string) {
  const d = _dispatchers.get(processHandle);
  if (d == null) return;
  const entry = d.pending.get(requestId);
  if (entry != null) clearTimeout(entry.timer);
  d.pending.delete(requestId);
  if (d.pending.size === 0) {
    processHandle.removeListener('message', d.onMsg);
    _dispatchers.delete(processHandle);
  }
}

function _request (payload: Partial<KvMessage>, processHandle: ProcessLike, timeoutMs: number) {
  if (typeof processHandle.send !== 'function') {
    return { _noChannel: true };
  }
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const d = _dispatcherFor(processHandle);
    const timer = setTimeout(() => {
      if (!d.pending.has(requestId)) return;
      _settle(processHandle, requestId);
      reject(new Error(`cluster_kv timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (d.pending.size === 0) processHandle.on('message', d.onMsg);
    d.pending.set(requestId, { resolve, reject, timer });
    try {
      processHandle.send!({ ...payload, requestId });
    } catch (err: unknown) {
      if (!d.pending.has(requestId)) return;
      _settle(processHandle, requestId);
      reject(new Error('cluster_kv send failed: ' + (err as Error).message));
    }
  });
}

/**
 * Detach a value from its caller, the way the IPC channel already does.
 *
 * Across the master channel a value is serialized on the way in and parsed on
 * the way out, so a worker never shares an object with the store. The
 * in-process store holds the caller's own object, so without this a caller that
 * mutates what it stored, or what it read back, silently rewrites stored state
 * (and a second reader sees the change). That made behaviour depend on whether
 * a cluster master happened to be running: a mutation was inert under
 * `cluster.fork()` and destructive single-process.
 *
 * A JSON round-trip, not `structuredClone`, because it reproduces exactly what
 * the IPC channel does to the value (`undefined` dropped, `Date` flattened to a
 * string), so the two paths agree on more than just isolation.
 */
function _isolate (value: unknown): unknown {
  if (value == null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

/**
 * In-process fallback used when `process.send` is unavailable, i.e. the
 * caller isn't running under `cluster.fork()`: single-process api-server
 * tests, a component started on its own (`bin/server`), and CLI tools. (The
 * workers `bin/master.js` forks, even a single one, use the master.) The
 * fallback is a local Map with the same TTL semantics as master, except that
 * nothing sweeps it: an expired entry is dropped only when read or counted.
 */
class _InProcessStore {
  store: Map<string, StoreEntry>;
  constructor () { this.store = new Map(); }
  _get (key: string): unknown {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt != null && Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return _isolate(entry.value);
  }

  async get (key: string): Promise<unknown> { return this._get(key); }
  async set (key: string, value: unknown, { ttlMs, ifUnderPrefix, ifEquals }: SetOpts = {}): Promise<boolean> {
    if (!_valueMatches(this.store, key, ifEquals) || !_prefixHasRoom(this.store, ifUnderPrefix, key)) return false;
    const expiresAt = (typeof ttlMs === 'number' && ttlMs > 0) ? Date.now() + ttlMs : null;
    this.store.set(key, { value: _isolate(value), expiresAt });
    return true;
  }

  async delete (key: string): Promise<void> { this.store.delete(key); }
  async clear (): Promise<void> { this.store.clear(); }
}

const _SHARED_FALLBACK = new _InProcessStore();

/**
 * Build a client handle. The default uses the live `process` IPC channel
 * when one is available, falling back to a per-process in-memory store
 * otherwise (so single-process scenarios still get correct semantics
 * within their one process). Tests inject `processHandle` to drive a
 * specific channel.
 *
 * @param [opts]
 * @param [opts.processHandle=process]
 * @param [opts.timeoutMs=5000]
 * @param [opts.fallback=true] - when false, raise instead of using the in-process store.
 */
function clientFor (opts: { processHandle?: ProcessLike; timeoutMs?: number; fallback?: boolean } = {}) {
  const { processHandle = process as ProcessLike, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, fallback = true } = opts;
  // Mocha-parallel workers have `process.send` wired to the mocha runner,
  // not to a Pryv cluster master. Any IPC the client would send goes
  // unanswered and times out after 5s, surfacing as 500s in tests like
  // [MFAA]. Force the in-process fallback so single-process test scenarios
  // (Pattern C / supertest, which is how mfa.test.js drives the API) get
  // correct semantics. Production deployments never set MOCHA_PARALLEL.
  //
  // Apply ONLY when neither `processHandle` nor `fallback` is given: the
  // server's callers (MFA's `SessionStore` and the other state stores) call
  // `clientFor()` with no args. Callers
  // that pass `processHandle` or `fallback` are explicit-IPC tests
  // (`messages/test/cluster_kv.test.js`) and must get the literal IPC
  // semantics, including the strict "no IPC channel + fallback:false" =
  // hard-fail branch.
  if (process.env.MOCHA_PARALLEL === '1' &&
      opts.processHandle === undefined &&
      opts.fallback === undefined) {
    return _SHARED_FALLBACK;
  }
  // Detect "no IPC channel" up-front so we can pick the fallback once and
  // share it across this client's lifetime (consistent semantics within a
  // single process).
  if (typeof processHandle.send !== 'function') {
    if (!fallback) {
      return {
        async get () { return null; },
        async set () { throw new Error('cluster_kv.set: not running under cluster (no IPC channel)'); },
        async delete () { throw new Error('cluster_kv.delete: not running under cluster (no IPC channel)'); },
        async clear () { throw new Error('cluster_kv.clear: not running under cluster (no IPC channel)'); }
      };
    }
    return _SHARED_FALLBACK;
  }
  return {
    async get (key: string) {
      const reply = await _request({ type: 'kv:get', key }, processHandle, timeoutMs) as { value?: unknown };
      return reply.value ?? null;
    },
    async set (key: string, value: unknown, { ttlMs, ifUnderPrefix, ifEquals }: SetOpts = {}) {
      const reply = await _request({ type: 'kv:set', key, value, ttlMs, ifUnderPrefix, ifEquals }, processHandle, timeoutMs) as { value?: unknown };
      if (ifUnderPrefix == null && ifEquals === undefined) return true;
      // A guarded write that cannot be told apart from an unguarded one would
      // silently disable the ceiling (an older master answers no value), so
      // an unusable reply fails loud instead.
      if (typeof reply.value !== 'boolean') {
        throw new Error('cluster_kv.set: guarded write got no boolean reply (master too old?)');
      }
      return reply.value;
    },
    async delete (key: string) {
      await _request({ type: 'kv:delete', key }, processHandle, timeoutMs);
    },
    async clear () {
      await _request({ type: 'kv:clear' }, processHandle, timeoutMs);
    }
  };
}

/**
 * Reset the shared in-process fallback store, for tests that need a
 * clean slate when running outside cluster.
 */
function _resetInProcessFallbackForTests () {
  _SHARED_FALLBACK.store.clear();
}

export { masterStart, masterStop, clientFor, _masterStoreForTests, _resetInProcessFallbackForTests };
