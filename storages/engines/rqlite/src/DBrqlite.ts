/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import type {
  PlatformEntry,
  AcmeAccount,
  TlsCertificate,
  CoreInfo,
  DnsRecord,
  InvitationTokenInfo,
  PlatformIntegrityReport,
  PlatformReadMode
} from '../../../interfaces/platformStorage/PlatformDB.ts';
import { anyCaseLikePattern, TRIMMED_CHARS } from '../../../interfaces/platformStorage/anyCase.ts';
import { parseUserRowEntry } from '../../../interfaces/platformStorage/userRowKey.ts';
import { keyPrefixUpperBound } from '../../../interfaces/platformStorage/keyPrefix.ts';
import { isConnectionFailure } from '../../../interfaces/platformStorage/noAnswer.ts';
import { authRefusedMessage, basicAuthHeader } from './auth.ts';
import { loneSurrogates } from 'utils';

// Rows of the `keyValue` table (key TEXT, value TEXT); the integrity check
// reads other columns through the same shape.
type Row = Record<string, string>;
// rqlite speaks JSON: cell values are JSON scalars.
type RqliteCell = string | number | boolean | null;
type RqliteResult = { columns?: string[]; values?: RqliteCell[][]; rows_affected?: number; error?: string };
// rqlite read-consistency levels (see rqlite docs). Omitted → `weak`: served
// by the leader (a follower forwards it), which can be stale for a short
// while after a leader change; only `none` reads node-local state. `strong`
// is confirmed through Raft and used for uniqueness-critical reads and claim
// read-backs;
// `linearizable` gives the same up-to-date guarantee without a Raft log entry
// and serves the cached name→core routing read (getUserCore with purpose
// 'routing'). At every level, no answer is an error, never "no row".
// Single-row reads may ask for a node-local answer (`PlatformReadMode`), used
// once the node was seen in sync and while it hears from the leader
// within `localReadFreshnessMs`, see `#readRows`.
type ReadLevel = 'none' | 'weak' | 'linearizable' | 'strong';

/** Pause between two attempts of a read that got no answer. */
const READ_RETRY_MS = 100;
/** Ceiling of `localReadFreshnessMs` (one minute: past it, node-local reads bound nothing useful). */
const MAX_LOCAL_READ_FRESHNESS_MS = 60_000;
/** Pauses between two reads of this node's applied index during a sync check (the last one repeated). */
const SYNC_POLL_MS = [25, 50, 100, 200];
/** Rows per transactional request of `importAll`. */
const IMPORT_BATCH_SIZE = 500;

/**
 * A statement rqlite did not answer: no leader, leader unreachable, HTTP 503,
 * or the local rqlited not reachable (reads). A write was not carried out, or
 * cannot be told about; a read has no result, which is not "no row".
 */
class RqliteNoAnswerError extends Error {
  constructor (message: string) {
    super(message);
    this.name = 'RqliteNoAnswerError';
  }
}

/**
 * rqlite refused the request for its credentials (HTTP 401, from the node
 * itself or forwarded from the leader): a configuration problem of this core
 * or of the platform, never sent again.
 */
class RqliteAuthError extends Error {
  constructor (message: string) {
    super(message);
    this.name = 'RqliteAuthError';
  }
}

/**
 * PlatformDB implementation backed by rqlite (distributed SQLite via Raft),
 * accessed over its HTTP API. The default platform engine and the only one
 * for a multi-core platform; a single-core platform may use the PostgreSQL
 * engine instead (same key namespaces, see `DBpostgresql.ts`).
 */
class DBrqlite {
  url: string;
  closed: boolean;
  /** How long `init` waits for a leader. */
  initWaitMs: number = 15_000;
  /**
   * How long a read that gets no answer is sent again (every 100 ms) before
   * it fails; 0 = one attempt. Covers a leader change.
   */
  readWaitMs: number = 3000;
  /**
   * Bound of a node-local read (`PlatformReadMode`): rqlite answers it only when
   * this node heard from the leader within this time (and, when it is behind
   * the leader's commit index, applied an entry within it); otherwise the read
   * goes to the leader. In normal replication the copy is then at most the
   * replication delay behind; a node catching up after an outage can still be
   * applying older entries, which is why node-local reads also wait until the
   * node was seen in sync (see `syncLocalReads`) since
   * this process last lost contact or went `localSyncIdleMs` without an
   * answered exchange. What remains is an outage this process did not notice,
   * shorter than that. 0 = no node-local reads.
   */
  localReadFreshnessMs: number = 1000;
  /**
   * How long this process may go without an answered platform exchange before
   * the in-sync mark is no longer trusted (an outage it did not see may have
   * happened meanwhile): the next node-local read then checks again.
   */
  localSyncIdleMs: number = 5000;
  /** How long one sync check may take (its read at the leader, then the node catching up). */
  localSyncWaitMs: number = 2000;
  /**
   * Set once this node was seen in sync (`syncLocalReads`: it applied the
   * entry of a read confirmed through Raft); cleared whenever a read or write gets no answer or cannot connect
   * (contact lost), and after `localSyncIdleMs` without an answered exchange.
   * Node-local reads are used only while it is set.
   */
  #localSynced: boolean = false;
  /** Bumped at every clearing: a check started before it cannot set the mark. */
  #syncGeneration: number = 0;
  /** When this process last had an answered exchange with its platform node (ms). */
  #lastAnswerAt: number = 0;
  /** The sync check in progress, if any. */
  #syncCheck: Promise<boolean> | null = null;
  /** Pause of the reads' own checks after one that did not pass. */
  localSyncRetryMs: number = 1000;
  /** The same when the node cannot answer the check at all (credentials refused, no log index). */
  localSyncUnavailableRetryMs: number = 60_000;
  /** Reads start no check before this time (ms). */
  #nextSyncCheckAt: number = 0;
  #syncUnavailableLogged: boolean = false;
  #logger: { warn: (message: string) => void } | null = null;
  /**
   * Set when a read used its whole wait without an answer: later reads make
   * one attempt only, until a read is answered again (a long outage fails fast).
   */
  #readsFailFast: boolean = false;
  /** `Authorization` header sent on every request, null when no credentials are configured. */
  #authHeader: string | null = null;

  /**
   * @param [options.auth] credentials on the HTTP API (`readAuthConfig` of
   *   `storages.engines.rqlite.auth`); null or absent: none sent.
   */
  constructor (url?: string, options?: { readWaitMs?: number, localReadFreshnessMs?: number, auth?: { username: string, password: string } | null, logger?: { warn: (message: string) => void } | null }) {
    this.url = url || 'http://localhost:4001';
    this.closed = false;
    this.#logger = options?.logger ?? null;
    if (options?.auth != null) this.#authHeader = basicAuthHeader(options.auth);
    if (options?.readWaitMs != null) {
      this.readWaitMs = checkMs('readWaitMs', options.readWaitMs);
    }
    if (options?.localReadFreshnessMs != null) {
      const ms = checkMs('localReadFreshnessMs', options.localReadFreshnessMs);
      if (!Number.isInteger(ms) || ms > MAX_LOCAL_READ_FRESHNESS_MS) {
        throw new Error(`storages.engines.rqlite.localReadFreshnessMs must be a whole number of milliseconds, at most ${MAX_LOCAL_READ_FRESHNESS_MS} (got ${JSON.stringify(ms)})`);
      }
      this.localReadFreshnessMs = ms;
    }
  }

  /**
   * Whether this node may answer node-local reads: checks once (concurrent
   * callers share the check) that this node is in sync with the leader, so a
   * node that comes back after an outage replays the missed entries before its
   * copy is read: a `strong` read goes through the leader and the Raft log and
   * answers the index of its own log entry; the node is in sync once its
   * database has applied that entry (`fsm_index` of its `/status`).
   * Not `/readyz?sync`: in rqlite 10 it compares commit indexes only, the
   * node's against the last one it received from the leader, so it passes
   * before the entries are applied, and at once on a node that has not heard
   * of what it missed yet.
   * Not blocking for reads: until it passes, they go to the leader; they start
   * a check again `localSyncRetryMs` after one that did not pass.
   */
  async syncLocalReads (): Promise<boolean> {
    if (this.#isLocalSynced()) return true;
    if (this.#syncCheck == null) {
      const generation = this.#syncGeneration;
      this.#syncCheck = (async () => {
        this.#nextSyncCheckAt = 0;
        try {
          const inSync = await this.#checkSync();
          // Contact lost while the check was answered: it says nothing any more.
          if (inSync && generation === this.#syncGeneration) {
            this.#localSynced = true;
            this.#answered();
          }
        } catch { /* not in sync, or not reachable: checked again later */ }
        if (!this.#localSynced) this.#nextSyncCheckAt ||= Date.now() + this.localSyncRetryMs;
        this.#syncCheck = null;
        return this.#localSynced;
      })();
    }
    return await this.#syncCheck;
  }

  /** One sync check, see `syncLocalReads`; throws or answers false when not shown in sync in time. */
  async #checkSync (): Promise<boolean> {
    const deadline = Date.now() + this.localSyncWaitMs;
    // The answer, or null when there is none to use: the check ends there.
    const fetchJson = async (path: string, body?: string) => {
      const res = await fetch(this.url + path, {
        method: body == null ? 'GET' : 'POST',
        headers: this.#headers(),
        body,
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now()))
      });
      if (res.ok) return await res.json();
      await res.text();
      if (res.status === 401 || res.status === 403) {
        this.#syncUnavailable(`rqlite refused ${path.split('?')[0]} (HTTP ${res.status}): its credentials need the permissions \`query\` and \`status\``);
      }
      return null;
    };
    const read = await fetchJson('/db/query?level=strong&raft_index', '[["SELECT 1"]]');
    if (read == null || read.error != null || read.results?.[0] == null || read.results[0].error != null) return false;
    const target = read.raft_index;
    if (!Number.isSafeInteger(target) || target < 1) {
      this.#syncUnavailable('rqlite gives no log index with a strong read (`raft_index`)');
      return false;
    }
    for (let i = 0; ; i++) {
      const status = await fetchJson('/status?key=store');
      if (status == null) return false;
      const applied = (status.store ?? status).fsm_index;
      if (Number.isSafeInteger(applied) && applied >= target) return true;
      const pause = SYNC_POLL_MS[Math.min(i, SYNC_POLL_MS.length - 1)];
      if (Date.now() + pause >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }

  /** This node cannot answer a sync check: said once, and not tried again for a while. */
  #syncUnavailable (reason: string): void {
    this.#nextSyncCheckAt = Date.now() + this.localSyncUnavailableRetryMs;
    if (this.#syncUnavailableLogged) return;
    this.#syncUnavailableLogged = true;
    this.#logger?.warn(`${reason}: reads that could be answered by this node's own copy go to the leader (storages.engines.rqlite.localReadFreshnessMs)`);
  }

  /** The in-sync mark, dropped when this process went `localSyncIdleMs` without an answered exchange. */
  #isLocalSynced (): boolean {
    if (this.#localSynced && Date.now() - this.#lastAnswerAt > this.localSyncIdleMs) this.#lostContact();
    return this.#localSynced;
  }

  /** Contact with the platform node or its leader is in doubt: node-local reads wait for a new check. */
  #lostContact (): void {
    this.#localSynced = false;
    this.#syncGeneration++;
  }

  #answered (): void {
    this.#lastAnswerAt = Date.now();
  }

  /**
   * Creates the table when absent. A cluster still electing its leader
   * answers no write: waits for it (`initWaitMs`), a process starting
   * meanwhile must not fail at once. Answers true.
   *
   * `opts.mayNotAnswer` (a process starting while the store does not answer,
   * on a platform that already ran, so the table exists): waits `waitMs`
   * (default `initWaitMs`) and answers false instead of throwing when the
   * store gave no answer; a refused or reset connection counts as no answer
   * here and only here (the statement is idempotent). Credentials refused, an
   * SQL error or any other failure still throw.
   */
  async init (opts: { mayNotAnswer?: boolean; waitMs?: number } = {}): Promise<boolean> {
    const deadline = Date.now() + (opts.waitMs ?? this.initWaitMs);
    for (;;) {
      try {
        await this.execute(
          'CREATE TABLE IF NOT EXISTS keyValue (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
        );
        return true;
      } catch (err) {
        const noAnswer = err instanceof RqliteNoAnswerError || (opts.mayNotAnswer === true && isConnectionFailure(err));
        if (!noAnswer) throw err;
        if (Date.now() >= deadline) {
          if (opts.mayNotAnswer === true) return false;
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  // --- Low-level HTTP methods --- //

  #headers (): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.#authHeader != null) headers.Authorization = this.#authHeader;
    return headers;
  }

  /** A 401: rqlite refused this core's credentials (or their absence). */
  #authError (): RqliteAuthError {
    return new RqliteAuthError(authRefusedMessage(this.#authHeader != null));
  }

  /**
   * Execute a write statement (INSERT, UPDATE, DELETE, CREATE).
   * A follower that cannot reach its leader answers 200 with an error and no
   * result: the write is not done (or not known to be), and that is an error
   * here, never a success.
   * @param [params] values bound to the `?` placeholders of `sql`
   */
  async execute (sql: string, params?: unknown[]): Promise<RqliteResult> {
    const body = params ? [[sql, ...params]] : [[sql]];
    return (await this.#postExecute(body, false))[0];
  }

  /**
   * Execute several write statements in one request, as one transaction
   * (`?transaction`: all applied or none). Each statement is `[sql, ...params]`.
   * One Raft commit for the lot instead of one per statement.
   */
  async #executeInTransaction (statements: unknown[][]): Promise<void> {
    if (statements.length === 0) return;
    await this.#postExecute(statements, true);
  }

  async #postExecute (body: unknown[][], transaction: boolean): Promise<RqliteResult[]> {
    let res: Response;
    try {
      res = await fetch(this.url + '/db/execute?timings' + (transaction ? '&transaction' : ''), {
        method: 'POST',
        headers: this.#headers(),
        body: JSON.stringify(body)
      });
    } catch (err) {
      // rqlited not reachable (or the write's fate unknown): rethrown as is.
      this.#lostContact();
      throw err;
    }
    if (!res.ok) {
      if (res.status === 401) throw this.#authError();
      const message = `rqlite execute failed (${res.status}): ${await res.text()}`;
      if (res.status === 503) this.#lostContact();
      throw res.status === 503 ? new RqliteNoAnswerError(message) : new Error(message);
    }
    const data = await res.json();
    const results: RqliteResult[] = Array.isArray(data.results) ? data.results : [];
    const failed = results.find((r) => r?.error);
    if (failed != null) {
      throw new Error(`rqlite SQL error: ${failed.error}`);
    }
    if (data.error != null || results.length !== body.length) {
      this.#lostContact();
      throw new RqliteNoAnswerError(`rqlite execute got no result: ${data.error ?? 'no leader yet?'}`);
    }
    this.#answered();
    return results;
  }

  /**
   * Execute a read query (SELECT).
   * @param [params] values bound to the `?` placeholders of `sql`
   * @param [level] rqlite read-consistency level. Omitted → rqlite's
   *   default (`weak`), served by the leader (a follower forwards it, one
   *   network round trip per query; only `none` reads node-local state).
   *   Uniqueness-critical reads and claim read-backs pass `'strong'` so the
   *   read is confirmed through Raft; the routing read passes `'linearizable'`.
   *
   * At every level, an answer without a result (no leader, leader
   * unreachable: an empty `results`, a top-level `error`, HTTP 503) or no
   * connection to rqlited is `RqliteNoAnswerError`, never "no row": a taken
   * name would read as free, a held certificate as missing. Reads are
   * idempotent, so such a read is sent again every 100 ms for `readWaitMs`
   * (a leader change), then fails. The wait bounds the new attempts, not an
   * attempt in progress: an attempt is not cut short (a large read, such as an
   * export, may take longer than the wait), so the last one can end later.
   * An SQL error or another HTTP failure is not sent again.
   */
  async query (sql: string, params?: unknown[], level?: ReadLevel): Promise<Row[]> {
    const wait = this.#readsFailFast ? 0 : this.readWaitMs;
    const deadline = Date.now() + wait;
    for (;;) {
      try {
        const rows = await this.#queryOnce(sql, params, level);
        // A node-local read (`none`) is answered without a leader: it says
        // nothing about the outage.
        if (level !== 'none') {
          this.#readsFailFast = false;
          this.#answered();
        }
        return rows;
      } catch (err) {
        if (!(err instanceof RqliteNoAnswerError)) throw err;
        this.#lostContact();
        if (Date.now() + READ_RETRY_MS > deadline) {
          if (wait > 0) this.#readsFailFast = true;
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
      }
    }
  }

  /**
   * A single-row read that may be answered by this node (see PlatformReadMode).
   * Only once the node was seen in sync (`syncLocalReads`, started here
   * without waiting for it). The local attempt is made once, never retried:
   * refused as stale, not answered or failed, the default-level read (with its
   * own wait) decides.
   */
  async #readRows (sql: string, params: unknown[], read?: PlatformReadMode): Promise<Row[]> {
    if (read == null || this.localReadFreshnessMs === 0) return await this.query(sql, params);
    if (!this.#isLocalSynced()) {
      if (Date.now() >= this.#nextSyncCheckAt) this.syncLocalReads().catch(() => {});
      return await this.query(sql, params);
    }
    let rows: Row[] | null = null;
    try {
      rows = await this.#queryOnce(sql, params, 'none', this.localReadFreshnessMs);
      // Accepted under `freshness`: the node heard from the leader within it.
      this.#answered();
    } catch (err) {
      if (err instanceof RqliteAuthError) throw err;
      // Refused as stale or not answered: contact with the leader is in doubt.
      if (err instanceof RqliteNoAnswerError) this.#lostContact();
    }
    if (rows != null && (rows.length > 0 || read === 'local')) return rows;
    return await this.query(sql, params);
  }

  /**
   * @param [freshnessMs] with level `none` only: rqlite answers from this
   *   node's copy only when it heard from the leader within this time and,
   *   when behind the leader's commit index, applied an entry within it
   *   (`freshness` + `freshness_strict`). It does not bound how old the
   *   applied entries are while the node catches up (see `#localSynced`).
   */
  async #queryOnce (sql: string, params: unknown[] | undefined, level: ReadLevel | undefined, freshnessMs?: number): Promise<Row[]> {
    const body = params ? [[sql, ...params]] : [[sql]];
    const url = this.url + '/db/query?timings' + (level ? `&level=${level}` : '') +
      (level === 'none' && freshnessMs ? `&freshness=${freshnessMs}ms&freshness_strict` : '');
    const noAnswer = (detail: string) =>
      new RqliteNoAnswerError(`rqlite query got no result at level ${level ?? 'default'}: ${detail}`);
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: this.#headers(),
        body: JSON.stringify(body)
      });
    } catch (err) {
      // rqlited not reachable (refused, reset, not listening yet): nothing was
      // read. Only reads are classed so; a write may have been applied.
      const cause = (err as { cause?: { code?: string } }).cause;
      throw noAnswer(`connection failed (${cause?.code ?? (err as Error).message})`);
    }
    if (!res.ok) {
      // Not a "no answer": a read sent again gets the same refusal.
      if (res.status === 401) throw this.#authError();
      const text = await res.text();
      if (res.status === 503) throw noAnswer(`HTTP 503: ${text}`);
      throw new Error(`rqlite query failed (${res.status}): ${text}`);
    }
    const data = await res.json();
    const result = data?.results?.[0];
    if (result?.error) {
      throw new Error(`rqlite SQL error: ${result.error}`);
    }
    if (data?.error != null || result == null) {
      throw noAnswer(data?.error ?? 'no leader yet?');
    }
    if (!result.columns || !result.values) return [];
    // Convert columnar format to row objects
    return result.values.map((row: RqliteCell[]) => {
      const obj: Row = {};
      for (let i = 0; i < result.columns.length; i++) {
        obj[result.columns[i]] = row[i] as string; // keyValue columns are TEXT
      }
      return obj;
    });
  }

  // --- PlatformDB interface --- //

  async setUserUniqueField (username: string, field: string, value: string) {
    const key = getUserUniqueKey(field, value);
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [key, username]
    );
  }

  async setUserUniqueFieldIfNotExists (username: string, field: string, value: string) {
    const key = getUserUniqueKey(field, value);
    // Atomic: INSERT OR IGNORE, then check (read back at 'strong', like
    // setUserCoreIfNotExists and claimCoreRow).
    await this.execute(
      'INSERT OR IGNORE INTO keyValue (key, value) VALUES (?, ?)',
      [key, username]
    );
    const rows = await this.query(
      'SELECT value FROM keyValue WHERE key = ?',
      [key],
      'strong'
    );
    if (rows.length === 0) return false;
    return rows[0].value === username;
  }

  async deleteUserUniqueField (field: string, value: string) {
    const key = getUserUniqueKey(field, value);
    await this.execute('DELETE FROM keyValue WHERE key = ?', [key]);
  }

  async setUserIndexedField (username: string, field: string, value: string) {
    const key = getUserIndexedKey(username, field);
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [key, value]
    );
  }

  async deleteUserIndexedField (username: string, field: string) {
    const key = getUserIndexedKey(username, field);
    await this.execute('DELETE FROM keyValue WHERE key = ?', [key]);
  }

  async getUserIndexedField (username: string, field: string) {
    const key = getUserIndexedKey(username, field);
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [key], 'strong');
    return rows.length === 0 ? null : rows[0].value;
  }

  async getUsersUniqueField (field: string, value: string) {
    const key = getUserUniqueKey(field, value);
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [key], 'strong');
    return rows.length === 0 ? null : rows[0].value;
  }

  async getUsersUniqueFieldAnyCase (field: string, value: string) {
    const prefix = getUserUniqueKey(field, '');
    // The key range of the field's rows (BINARY order: `0` follows `/`), then
    // SQLite's LIKE, which compares ASCII letters in any case.
    const rows = await this.query(
      "SELECT key, value FROM keyValue WHERE key >= ? AND key < ? AND trim(substr(key, ?), ?) LIKE ? ESCAPE '\\'",
      [prefix, prefix.slice(0, -1) + '0', prefix.length + 1, TRIMMED_CHARS, anyCaseLikePattern(value)],
      'strong'
    );
    return rows.map((row) => ({ value: row.key.slice(prefix.length), username: row.value }));
  }

  async getAllWithPrefix (prefix: string) {
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange(prefix)
    );
    return rows.map(parseEntry);
  }

  async getAllForUser (username: string) {
    // Unique rows hold their owner as value; indexed rows end their key with it.
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE (${KEY_PREFIX_RANGE} AND value = ?) ` +
      `OR (${KEY_PREFIX_RANGE} AND substr(key, -(length(?) + 1)) = '/' || ?)`,
      [...keyPrefixRange('user-unique/'), username, ...keyPrefixRange('user-indexed/'), username, username]
    );
    return rows.map(parseEntry);
  }

  async deleteAll () {
    await this.execute('DELETE FROM keyValue');
  }

  async close () {
    this.closed = true;
  }

  isClosed () {
    return this.closed;
  }

  // --- Migration methods --- //

  async exportAll () {
    // Only the two user-field namespaces: a bare 'user' prefix would also
    // match 'user-core/' rows, which parseEntry misreads (no username) and
    // importAll would then corrupt into bogus 'user-indexed/' keys.
    return [
      ...await this.getAllWithPrefix('user-unique/'),
      ...await this.getAllWithPrefix('user-indexed/')
    ];
  }

  async importAll (data: PlatformEntry[]) {
    // The same rows setUserUniqueField / setUserIndexedField write, sent in
    // transactional batches: one write per row made a large import cost one
    // Raft commit per row.
    const statements = data.map((entry) => entry.isUnique
      ? ['INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)', getUserUniqueKey(entry.field, entry.value), entry.username]
      : ['INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)', getUserIndexedKey(entry.username, entry.field), entry.value]);
    for (let i = 0; i < statements.length; i += IMPORT_BATCH_SIZE) {
      await this.#executeInTransaction(statements.slice(i, i + IMPORT_BATCH_SIZE));
    }
  }

  async clearAll () {
    return await this.deleteAll();
  }

  // --- User-to-core mapping --- //

  async setUserCore (username: string, coreId: string) {
    const key = getUserCoreKey(username);
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [key, coreId]
    );
  }

  async setUserCoreIfNotExists (username: string, coreId: string) {
    const key = getUserCoreKey(username);
    // Atomic claim: INSERT OR IGNORE commits exactly one winner per key
    // (Raft-linearized). Claim-or-confirm read-back at 'strong' (leader-read,
    // never a pre-insert snapshot): unlike a unique field (whose value IS the
    // claimant), a user-core row's value is a coreId, so value equality is the
    // only ownership signal. Return true when the surviving row points at OUR
    // coreId (we won, or an existing self-pointing row already claimed it),
    // false only when it points at a DIFFERENT core.
    await this.execute(
      'INSERT OR IGNORE INTO keyValue (key, value) VALUES (?, ?)',
      [key, coreId]
    );
    const rows = await this.query(
      'SELECT value FROM keyValue WHERE key = ?',
      [key],
      'strong'
    );
    if (rows.length === 0) return false;
    return rows[0].value === coreId;
  }

  async getUserCore (username: string, purpose?: 'routing') {
    const key = getUserCoreKey(username);
    // Routing reads (every `/{username}/*` request, the embedded DNS, both
    // reachable unauthenticated; cached by the caller) use `linearizable`: the
    // leader confirms it still leads with a heartbeat round, so the read sees
    // every committed write without adding an entry to the Raft log. Other
    // callers (uniqueness pre-checks, restore) keep `strong`.
    const level: ReadLevel = purpose === 'routing' ? 'linearizable' : 'strong';
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [key], level);
    return rows.length === 0 ? null : rows[0].value;
  }

  async deleteUserCore (username: string) {
    const key = getUserCoreKey(username);
    await this.execute('DELETE FROM keyValue WHERE key = ?', [key]);
  }

  async getAllUserCores () {
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange('user-core/')
    );
    return rows.map((row: Row) => ({
      username: row.key.slice('user-core/'.length),
      coreId: row.value
    }));
  }

  // --- Rows whose value is a core id --- //

  async claimCoreRow (prefix: string, key: string, coreId: string): Promise<boolean> {
    checkKvPrefix('claimCoreRow', prefix);
    // Same claim-or-confirm as setUserCoreIfNotExists: INSERT OR IGNORE commits
    // one winner per key, the 'strong' read-back says which core it is.
    await this.execute(
      'INSERT OR IGNORE INTO keyValue (key, value) VALUES (?, ?)',
      [prefix + key, coreId]
    );
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [prefix + key], 'strong');
    if (rows.length === 0) return false;
    return rows[0].value === coreId;
  }

  async getCoreRow (prefix: string, key: string): Promise<string | null> {
    checkKvPrefix('getCoreRow', prefix);
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [prefix + key], 'strong');
    return rows.length === 0 ? null : rows[0].value;
  }

  async deleteCoreRowIfValue (prefix: string, key: string, coreId: string): Promise<boolean> {
    checkKvPrefix('deleteCoreRowIfValue', prefix);
    const result = await this.execute(
      'DELETE FROM keyValue WHERE key = ? AND value = ?',
      [prefix + key, coreId]
    );
    return (result?.rows_affected ?? 0) > 0;
  }

  async getAllCoreRows (prefix: string): Promise<Array<{ key: string, coreId: string }>> {
    checkKvPrefix('getAllCoreRows', prefix);
    const rows = await this.query(`SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`, keyPrefixRange(prefix), 'strong');
    return rows.map((row: Row) => ({ key: row.key.slice(prefix.length), coreId: row.value }));
  }

  async moveCoreRows (prefix: string, fromCoreId: string, toCoreId: string): Promise<number> {
    checkKvPrefix('moveCoreRows', prefix);
    const result = await this.execute(
      `UPDATE keyValue SET value = ? WHERE ${KEY_PREFIX_RANGE} AND value = ?`,
      [toCoreId, ...keyPrefixRange(prefix), fromCoreId]
    );
    return result?.rows_affected ?? 0;
  }

  // --- Core registration --- //

  async setCoreInfo (coreId: string, info: CoreInfo) {
    const key = 'core-info/' + coreId;
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [key, JSON.stringify(info)]
    );
  }

  async getCoreInfo (coreId: string) {
    const key = 'core-info/' + coreId;
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [key]);
    return rows.length === 0 ? null : JSON.parse(rows[0].value);
  }

  async getAllCoreInfos () {
    const rows = await this.query(
      `SELECT value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange('core-info/')
    );
    return rows.map((row: Row) => JSON.parse(row.value));
  }

  async deleteCoreInfo (coreId: string) {
    await this.execute('DELETE FROM keyValue WHERE key = ?', ['core-info/' + coreId]);
  }

  // --- Invitation tokens --- //

  async createInvitationToken (token: string, info: InvitationTokenInfo) {
    const key = 'invitation/' + token;
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [key, JSON.stringify(info)]
    );
  }

  async getInvitationToken (token: string) {
    const key = 'invitation/' + token;
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [key]);
    return rows.length === 0 ? null : JSON.parse(rows[0].value);
  }

  async getAllInvitationTokens () {
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange('invitation/')
    );
    return rows.map((row: Row) => ({
      id: row.key.slice('invitation/'.length),
      ...JSON.parse(row.value)
    }));
  }

  async updateInvitationToken (token: string, info: InvitationTokenInfo) {
    await this.createInvitationToken(token, info);
  }

  async deleteInvitationToken (token: string) {
    const key = 'invitation/' + token;
    await this.execute('DELETE FROM keyValue WHERE key = ?', [key]);
  }

  /**
   * Mark the token consumed only if it is not already: one conditional write,
   * linearized by Raft, so of N concurrent claims exactly ONE reports true.
   */
  async claimInvitationToken (token: string, consumedBy: string, consumedAt: number): Promise<boolean> {
    const result = await this.execute(
      `UPDATE keyValue SET value = json_set(value, '$.consumedBy', ?, '$.consumedAt', ?)
       WHERE key = ? AND json_extract(value, '$.consumedBy') IS NULL`,
      [consumedBy, consumedAt, 'invitation/' + token]
    );
    return (result?.rows_affected ?? 0) > 0;
  }

  /** Undo a claim, only while it is still held by `consumedBy`. */
  async releaseInvitationToken (token: string, consumedBy: string): Promise<void> {
    await this.execute(
      `UPDATE keyValue SET value = json_remove(value, '$.consumedBy', '$.consumedAt')
       WHERE key = ? AND json_extract(value, '$.consumedBy') = ?`,
      ['invitation/' + token, consumedBy]
    );
  }

  async reassignInvitationConsumer (from: string, to: string): Promise<void> {
    await this.execute(
      `UPDATE keyValue SET value = json_set(value, '$.consumedBy', ?)
       WHERE ${KEY_PREFIX_RANGE} AND json_extract(value, '$.consumedBy') = ?`,
      [to, ...keyPrefixRange('invitation/'), from]
    );
  }

  // --- Integrity (read-only) --- //

  /**
   * Checks THIS node's SQLite file (`level=none`: a node-local read, so a
   * follower reports its own copy rather than the leader's). Each node holds
   * an independent file, so corruption is per node.
   */
  async checkStoreIntegrity (): Promise<PlatformIntegrityReport> {
    const structural = (await this.query('PRAGMA integrity_check', undefined, 'none'))
      .map((row: Row) => String(row.integrity_check));
    // The PRAGMA always answers at least one row: none means rqlite did not
    // run it (e.g. not ready), which is "not checked", not a corruption.
    if (structural.length === 0) throw new Error('PRAGMA integrity_check returned no row (rqlite not ready?)');
    const duplicateKeys = (await this.query(
      'SELECT key, COUNT(*) AS n FROM keyValue NOT INDEXED GROUP BY key HAVING COUNT(*) > 1',
      undefined, 'none'
    )).map((row: Row) => ({ key: row.key, count: Number(row.n) }));
    const ok = structural.length === 1 && structural[0] === 'ok' && duplicateKeys.length === 0;
    return { ok, structural, duplicateKeys };
  }

  // --- DNS records --- //

  async setDnsRecord (subdomain: string, records: DnsRecord) {
    const key = getDnsRecordKey(subdomain);
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [key, JSON.stringify(records)]
    );
  }

  async getDnsRecord (subdomain: string) {
    const key = getDnsRecordKey(subdomain);
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [key]);
    return rows.length === 0 ? null : JSON.parse(rows[0].value);
  }

  async getAllDnsRecords () {
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange('dns-record/')
    );
    return rows.map((row: Row) => ({
      subdomain: row.key.slice('dns-record/'.length),
      records: JSON.parse(row.value)
    }));
  }

  async deleteDnsRecord (subdomain: string) {
    const key = getDnsRecordKey(subdomain);
    await this.execute('DELETE FROM keyValue WHERE key = ?', [key]);
  }

  // --- ACME account + TLS certs (auto-renewed public certs) --- //

  async setAcmeAccount (account: AcmeAccount) {
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [ACME_ACCOUNT_KEY, JSON.stringify(account)]
    );
  }

  async getAcmeAccount () {
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [ACME_ACCOUNT_KEY]);
    return rows.length === 0 ? null : JSON.parse(rows[0].value);
  }

  async setCertificate (hostname: string, cert: TlsCertificate) {
    const key = getCertificateKey(hostname);
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [key, JSON.stringify(cert)]
    );
  }

  async getCertificate (hostname: string) {
    const key = getCertificateKey(hostname);
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [key]);
    return rows.length === 0 ? null : JSON.parse(rows[0].value);
  }

  async listCertificates () {
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange('tls-cert/')
    );
    return rows.map((row: Row) => {
      const cert = JSON.parse(row.value);
      return {
        hostname: row.key.slice('tls-cert/'.length),
        issuedAt: cert.issuedAt,
        expiresAt: cert.expiresAt
      };
    });
  }

  async deleteCertificate (hostname: string) {
    const key = getCertificateKey(hostname);
    await this.execute('DELETE FROM keyValue WHERE key = ?', [key]);
  }

  // --- Observability config (optional APM) --- //

  async setObservabilityValue (key: string, value: string) {
    const storeKey = getObservabilityKey(key);
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [storeKey, value]
    );
  }

  async getObservabilityValue (key: string) {
    const storeKey = getObservabilityKey(key);
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [storeKey]);
    return rows.length === 0 ? null : rows[0].value;
  }

  async getAllObservabilityValues () {
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange('observability/')
    );
    return rows.map((row: Row) => ({
      key: row.key.slice('observability/'.length),
      value: row.value
    }));
  }

  async deleteObservabilityValue (key: string) {
    const storeKey = getObservabilityKey(key);
    await this.execute('DELETE FROM keyValue WHERE key = ?', [storeKey]);
  }

  // --- Mail templates (in-process mail delivery) --- //

  async setMailTemplate (type: string, lang: string, part: string, pug: string) {
    const storeKey = getMailTemplateKey(type, lang, part);
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [storeKey, pug]
    );
  }

  async getMailTemplate (type: string, lang: string, part: string) {
    const storeKey = getMailTemplateKey(type, lang, part);
    const rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [storeKey]);
    return rows.length === 0 ? null : rows[0].value;
  }

  async getAllMailTemplates () {
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange('mail-template/')
    );
    return rows.map((row: Row) => {
      // key shape: `mail-template/<type>/<lang>/<part>`; no segment contains
      // a '/' (the callers of setMailTemplate validate each one), so the
      // 4-segment split is safe.
      const parts = row.key.split('/');
      return {
        type: parts[1],
        lang: parts[2],
        part: parts[3],
        pug: row.value
      };
    });
  }

  async deleteMailTemplate (type: string, lang: string, part?: string) {
    if (part != null) {
      const storeKey = getMailTemplateKey(type, lang, part);
      await this.execute('DELETE FROM keyValue WHERE key = ?', [storeKey]);
      return;
    }
    // Lang-wide delete (every part of this type and lang); the prefix ends
    // with the lang, so a missing part does not wipe other langs.
    const prefix = 'mail-template/' + type + '/' + lang + '/';
    await this.execute(
      `DELETE FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange(prefix)
    );
  }

  // --- Access-request state --- //

  async setAccessState (key: string, value: unknown, expiresAt: number) {
    const storeKey = getAccessStateKey(key);
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [storeKey, JSON.stringify({ value, expiresAt })]
    );
  }

  /**
   * Atomic set-if-absent. A single upsert whose DO-UPDATE clause only
   * fires on rows already past their expiresAt: the INSERT wins on a
   * missing key, the conditional UPDATE reclaims an expired row, and a
   * live row leaves changes at 0. rqlite linearizes writes through
   * Raft, so of N concurrent callers exactly ONE reports true.
   * A conflicting row whose payload lacks expiresAt is treated as live
   * (the WHERE is NULL); the sweep does not remove it either (it drops
   * expired rows and payloads that are not JSON).
   */
  async setAccessStateIfAbsent (key: string, value: unknown, expiresAt: number): Promise<boolean> {
    const storeKey = getAccessStateKey(key);
    const result = await this.execute(
      `INSERT INTO keyValue (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE CAST(json_extract(keyValue.value, '$.expiresAt') AS INTEGER) < ?`,
      [storeKey, JSON.stringify({ value, expiresAt }), Date.now()]
    );
    return (result?.rows_affected ?? 0) > 0;
  }

  async getAccessState (key: string, read?: PlatformReadMode) {
    const storeKey = getAccessStateKey(key);
    const rows = await this.#readRows('SELECT value FROM keyValue WHERE key = ?', [storeKey], read);
    if (rows.length === 0) return null;
    const parsed = JSON.parse(rows[0].value);
    if (typeof parsed.expiresAt === 'number' && Date.now() > parsed.expiresAt) {
      // Lazy expire: drop the row so the next call doesn't pay this cost. A
      // row that cannot be dropped now stays expired. Dropped only if the
      // leader still holds that value (it may have been written again since,
      // with a later expiry; a row read from this node's copy may be old).
      try {
        await this.execute('DELETE FROM keyValue WHERE key = ? AND value = ?', [storeKey, rows[0].value]);
      } catch (err) {
        if (!(err instanceof RqliteNoAnswerError)) throw err;
      }
      return null;
    }
    return parsed;
  }

  async deleteAccessState (key: string) {
    const storeKey = getAccessStateKey(key);
    await this.execute('DELETE FROM keyValue WHERE key = ?', [storeKey]);
  }

  async deleteAccessStateIfValue (key: string, value: string): Promise<boolean> {
    const result = await this.execute(
      "DELETE FROM keyValue WHERE key = ? AND json_extract(value, '$.value') = ?",
      [getAccessStateKey(key), value]
    );
    return (result?.rows_affected ?? 0) > 0;
  }

  async extendAccessStateIfValue (key: string, value: string, expiresAt: number): Promise<boolean> {
    const result = await this.execute(
      "UPDATE keyValue SET value = ? WHERE key = ? AND json_extract(value, '$.value') = ?",
      [JSON.stringify({ value, expiresAt }), getAccessStateKey(key), value]
    );
    return (result?.rows_affected ?? 0) > 0;
  }

  /**
   * Atomic get-and-delete. `DELETE … RETURNING value` is a single write,
   * and rqlite linearizes writes through Raft, so of N concurrent
   * consumers of the same key exactly ONE gets the row's value and the
   * rest get an empty result: the single-use guarantee. Honours the same
   * lazy-expiry as getAccessState (an expired row consumes to null).
   */
  async consumeAccessState (key: string) {
    const storeKey = getAccessStateKey(key);
    const result = await this.execute(
      'DELETE FROM keyValue WHERE key = ? RETURNING value',
      [storeKey]
    );
    const values = result?.values;
    if (values == null || values.length === 0) return null;
    const parsed = JSON.parse(values[0][0] as string);
    if (typeof parsed.expiresAt === 'number' && Date.now() > parsed.expiresAt) return null;
    return parsed;
  }

  async bumpWindowedCounter (key: string, max: number, windowMs: number, now: number): Promise<number | null> {
    checkKey('bumpWindowedCounter', key);
    const storeKey = 'counter/' + key;
    const fresh = JSON.stringify({ count: 1, windowEndsAt: now + windowMs });
    const result = await this.execute(
      `INSERT INTO keyValue (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = CASE
         WHEN CAST(json_extract(keyValue.value, '$.windowEndsAt') AS INTEGER) <= ? THEN excluded.value
         ELSE json_set(keyValue.value, '$.count', CAST(json_extract(keyValue.value, '$.count') AS INTEGER) + 1) END
       WHERE CAST(json_extract(keyValue.value, '$.windowEndsAt') AS INTEGER) <= ?
          OR CAST(json_extract(keyValue.value, '$.count') AS INTEGER) < ?`,
      [storeKey, fresh, now, now, max]
    );
    if ((result?.rows_affected ?? 0) > 0) return null;
    // The budget was refused by an answered write; only the window end is
    // unknown when the read-back gets no answer.
    let rows: Row[] = [];
    try {
      rows = await this.query('SELECT value FROM keyValue WHERE key = ?', [storeKey]);
    } catch (err) {
      if (!(err instanceof RqliteNoAnswerError)) throw err;
    }
    const windowEndsAt = rows.length > 0 ? Number(JSON.parse(rows[0].value).windowEndsAt) : NaN;
    return Number.isFinite(windowEndsAt) ? windowEndsAt : now + 1000;
  }

  async releaseWindowedCounter (key: string): Promise<void> {
    checkKey('releaseWindowedCounter', key);
    await this.execute(
      `UPDATE keyValue SET value = json_set(value, '$.count', CAST(json_extract(value, '$.count') AS INTEGER) - 1)
       WHERE key = ? AND CAST(json_extract(value, '$.count') AS INTEGER) > 0`,
      ['counter/' + key]
    );
  }

  async sweepExpiredWindowedCounters (now = Date.now()): Promise<{ removed: number }> {
    const result = await this.execute(
      `DELETE FROM keyValue WHERE ${KEY_PREFIX_RANGE} AND CAST(json_extract(value, '$.windowEndsAt') AS INTEGER) <= ?`,
      [...keyPrefixRange('counter/'), now]
    );
    return { removed: result?.rows_affected ?? 0 };
  }

  async sweepExpiredAccessStates (now = Date.now()) {
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange('access-state/')
    );
    let removed = 0;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.value);
        if (typeof parsed.expiresAt === 'number' && now > parsed.expiresAt) {
          // As read: a row written again since is kept.
          if (await this.replacePlatformKvIfValue(row.key, row.value, null)) removed++;
        }
      } catch (_) {
        // malformed payload: dropped, safer than leaving rot.
        await this.execute('DELETE FROM keyValue WHERE key = ?', [row.key]);
        removed++;
      }
    }
    return { removed };
  }

  async listExpiredAccessStates (prefix: string, now = Date.now()) {
    if (typeof prefix !== 'string' || prefix.length === 0) {
      throw new Error('listExpiredAccessStates: prefix must be a non-empty string');
    }
    if (prefix.includes('%') || prefix.includes('_')) {
      throw new Error('listExpiredAccessStates: prefix must not contain SQL LIKE wildcards');
    }
    const storePrefix = getAccessStateKey(prefix);
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange(storePrefix)
    );
    const out: Array<{ key: string; value: unknown }> = [];
    for (const row of rows) {
      let parsed;
      try {
        parsed = JSON.parse(row.value);
      } catch (_) {
        continue; // malformed: the sweep drops it; nothing actionable here.
      }
      if (typeof parsed.expiresAt === 'number' && now > parsed.expiresAt) {
        // Strip the internal 'access-state/' namespace so callers see the same
        // key they wrote (e.g. 'oauth-code/<code>').
        out.push({ key: (row.key as string).slice('access-state/'.length), value: parsed.value });
      }
    }
    return out;
  }

  // --- Generic cluster-wide key-value (indefinite) --- //

  async setPlatformKv (key: string, value: string): Promise<void> {
    checkKey('setPlatformKv', key);
    await this.execute(
      'INSERT OR REPLACE INTO keyValue (key, value) VALUES (?, ?)',
      [key, value]
    );
  }

  // INSERT OR IGNORE is one write, linearized through Raft: of N concurrent
  // callers exactly one changes a row.
  async setPlatformKvIfAbsent (key: string, value: string): Promise<boolean> {
    checkKey('setPlatformKvIfAbsent', key);
    const result = await this.execute(
      'INSERT OR IGNORE INTO keyValue (key, value) VALUES (?, ?)',
      [key, value]
    );
    return (result?.rows_affected ?? 0) > 0;
  }

  // One conditional write, linearized through Raft: of N concurrent callers
  // expecting the same value, exactly one changes the row.
  async replacePlatformKvIfValue (key: string, expected: string, next: string | null): Promise<boolean> {
    checkKey('replacePlatformKvIfValue', key);
    const result = next == null
      ? await this.execute('DELETE FROM keyValue WHERE key = ? AND value = ?', [key, expected])
      : await this.execute('UPDATE keyValue SET value = ? WHERE key = ? AND value = ?', [next, key, expected]);
    return (result?.rows_affected ?? 0) > 0;
  }

  async getPlatformKv (key: string, read?: PlatformReadMode): Promise<string | null> {
    checkKey('getPlatformKv', key);
    const rows = await this.#readRows('SELECT value FROM keyValue WHERE key = ?', [key], read);
    return rows.length === 0 ? null : rows[0].value;
  }

  async deletePlatformKv (key: string): Promise<void> {
    checkKey('deletePlatformKv', key);
    await this.execute('DELETE FROM keyValue WHERE key = ?', [key]);
  }

  async listPlatformKvKeys (prefix: string): Promise<string[]> {
    checkKvPrefix('listPlatformKvKeys', prefix);
    const rows = await this.query(
      `SELECT key FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange(prefix)
    );
    return rows.map((r) => r.key);
  }

  // One read for a whole prefix: on a follower every default-level read is
  // forwarded to the leader, so a per-key loop costs one network round trip
  // per row.
  async listPlatformKvEntries (prefix: string): Promise<Array<{ key: string, value: string }>> {
    checkKvPrefix('listPlatformKvEntries', prefix);
    const rows = await this.query(
      `SELECT key, value FROM keyValue WHERE ${KEY_PREFIX_RANGE}`,
      keyPrefixRange(prefix)
    );
    return rows.map((r) => ({ key: r.key, value: r.value }));
  }

  async listAllPlatformKvEntries (): Promise<Array<{ key: string, value: string }>> {
    const rows = await this.query('SELECT key, value FROM keyValue', undefined, 'strong');
    return rows.map((r) => ({ key: r.key, value: r.value }));
  }
}

// The keys starting with a prefix: a key range in BINARY order (the primary
// key's), bound by `keyPrefixRange`. Not a LIKE: `_` and `%` in the prefix
// would be wildcards, and SQLite's LIKE compares ASCII letters in any case.
const KEY_PREFIX_RANGE = 'key >= ? AND key < ?';

function keyPrefixRange (prefix: string): [string, string] {
  return [prefix, keyPrefixUpperBound(prefix)];
}

// `_` and `%` are SQL LIKE wildcards: rejected in the caller's prefix rather
// than escaped (callers own their namespace convention, e.g. 'oauth-client/';
// the prefix scans no longer use LIKE, the rule stays the methods' contract).
function checkKvPrefix (method: string, prefix: string): void {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new Error(`${method}: prefix must be a non-empty string`);
  }
  if (prefix.includes('%') || prefix.includes('_')) {
    throw new Error(`${method}: prefix must not contain SQL LIKE wildcards`);
  }
  checkKey(method, prefix);
}

// --- Key helpers (same namespaces as the PostgreSQL engine) --- //

function parseEntry (entry: Row): PlatformEntry {
  return parseUserRowEntry({ key: entry.key, value: entry.value });
}

function getUserUniqueKey (field: string, value: string) {
  return 'user-unique/' + field + '/' + value;
}

function getUserIndexedKey (username: string, field: string) {
  return 'user-indexed/' + field + '/' + username;
}

function getUserCoreKey (username: string) {
  return 'user-core/' + username;
}

function getDnsRecordKey (subdomain: string) {
  return 'dns-record/' + subdomain;
}

function getCertificateKey (hostname: string) {
  return 'tls-cert/' + hostname;
}

const ACME_ACCOUNT_KEY = 'tls-acme-account';

function getObservabilityKey (key: string) {
  return 'observability/' + key;
}

function getMailTemplateKey (type: string, lang: string, part: string) {
  return 'mail-template/' + type + '/' + lang + '/' + part;
}

function getAccessStateKey (key: string) {
  checkKey('access state', key);
  return 'access-state/' + key;
}

/**
 * A `keyValue` key must be valid Unicode text. rqlite (its JSON decoding,
 * measured on v10.1.0) keeps a lone UTF-16 surrogate as U+FFFD, so different
 * keys (`a` followed by the escape D800, by DBFF, or by U+FFFD itself) would
 * name one row: a single-use record then refused for another key. Callers
 * build their keys from server values, hashes or input the API already
 * refused such text in; this makes the next one that does not fail closed
 * (an error) instead of writing under an alias. Used by the generic
 * key-value, access-state and counter methods only: the user and core row
 * deletes take keys built from stored values, which a throw would block.
 */
function checkKey (method: string, key: string): void {
  if (typeof key === 'string' && loneSurrogates.hasLoneSurrogate(key)) {
    throw new Error(`${method}: the key holds a lone UTF-16 surrogate, which is not valid Unicode text`);
  }
}

/** A duration option of `storages.engines.rqlite`: a finite number of ms, 0 or more. */
function checkMs (name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`storages.engines.rqlite.${name} must be a number of milliseconds, 0 or more (got ${JSON.stringify(value)})`);
  }
  return value;
}

export { DBrqlite, RqliteNoAnswerError, RqliteAuthError };
