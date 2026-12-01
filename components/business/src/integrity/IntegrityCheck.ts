/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Logger } from '@pryv/boiler';
const require = createRequire(import.meta.url);
const { fromCallback } = require('utils');
const errors = require('errors').factory;

/**
 * Per-user and system-wide integrity verification.
 * Recomputes hashes on events and accesses and compares against stored values.
 */
type StorageLayer = {
  accesses: {
    exportAll: (user: { id: string }, cb: (err: Error | null, items?: AccessLike[]) => void,
      options?: { onUnreadableRow?: (accessId: unknown, reason: string) => void }) => void
  };
  events?: { exportAll: (user: { id: string }, cb: (err: Error | null, items?: EventLike[]) => void) => void };
};
type UsersIndexLike = { getAllByUsername: () => Promise<Record<string, string>> };
type Integrity = {
  events: { isActive: boolean; compute (e: EventLike): { integrity: string } };
  accesses: { isActive: boolean; compute (a: AccessLike): { integrity: string } };
};
type EventLike = { id?: string; _id?: unknown; __v?: unknown; userId?: string; user_id?: string; integrity?: string; headId?: string; [k: string]: unknown };
type AccessLike = { id?: string; _id?: unknown; __v?: unknown; userId?: string; user_id?: string; integrity?: string; [k: string]: unknown };
type StoreCheckStatus = 'checked' | 'inactive' | 'unavailable';
/** Errors of a stored token that does not open, or of a database under another key. */
const UNREADABLE_ERROR_NAMES = new Set(['TokenUnreadableError', 'ForeignTokenKeyError']);
type StoreReport = { status: StoreCheckStatus; checked: number; errors: Array<Record<string, unknown>> };
type Report = {
  userId: string;
  username?: string;
  ok: boolean;          // no integrity errors found — says nothing about coverage
  verified: boolean;    // every store was actually checked (all statuses 'checked')
  events: StoreReport;
  accesses: StoreReport;
  /** The account's events in the managed store; present when this core mounts it. */
  managedEvents?: StoreReport;
};
/** What the managed store gives here (see storages/interfaces/managedStorage). */
type ManagedEventsSource = { exportUserEvents: (userId: string) => AsyncIterable<EventLike> };
type ManagedRetainedSource = ManagedEventsSource & {
  getRetained: (userId: string) => Promise<{ userId: string } | null>;
  listRetained: (options?: { limit?: number | null, skip?: number | null }) => Promise<Array<{ userId: string }>>;
};
/** The report of a retained id: its managed events only (the account is gone). */
type RetainedReport = {
  userId: string;
  retained: true;
  ok: boolean;
  verified: boolean;
  managedEvents: StoreReport;
};
const MANAGED_STORE_ID = '_managed';
const RETAINED_PAGE = 200;

class IntegrityCheck {
  // Set by init() before any check* method runs — the `!` uses rely on it.
  storageLayer: StorageLayer | null;
  integrity: Integrity | null;
  logger: Logger | null;

  constructor () {
    this.storageLayer = null;
    this.integrity = null;
    this.logger = null;
  }

  async init () {
    const { getStorageLayer } = require('storage');
    this.storageLayer = await getStorageLayer();
    this.integrity = require('business/src/integrity/index.ts').default;
    const { getLogger } = require('@pryv/boiler');
    this.logger = getLogger('integrity-check');
    return this;
  }

  /**
   * Run integrity check on a single user.
   */
  async checkUser (userId: string): Promise<Report> {
    const report: Report = {
      userId,
      events: { status: 'inactive', checked: 0, errors: [] },
      accesses: { status: 'inactive', checked: 0, errors: [] },
      ok: true,
      verified: false
    };

    if (this.integrity!.events.isActive) {
      await this._checkUserEvents(userId, report);
    }

    if (this.integrity!.accesses.isActive) {
      await this._checkUserAccesses(userId, report);
    }

    const managed = managedEventsSource();
    if (managed != null) {
      report.managedEvents = { status: 'inactive', checked: 0, errors: [] };
      if (this.integrity!.events.isActive) await this._checkUserManagedEvents(managed, userId, report.managedEvents);
    }

    const stores = [report.events, report.accesses, ...(report.managedEvents != null ? [report.managedEvents] : [])];
    report.ok = stores.every((s) => s.errors.length === 0);
    report.verified = stores.every((s) => s.status === 'checked');
    return report;
  }

  /**
   * Whether `userId` names retained data: not an account of this core, and a
   * retention record of the managed store (when mounted). The choice between
   * `checkUser` and `checkRetained` is made on this, up front.
   */
  async isRetainedId (userId: string): Promise<boolean> {
    const store = managedRetainedSource();
    if (store == null) return false;
    if (await this._isAccountOfThisCore(userId)) return false;
    return (await store.getRetained(userId)) != null;
  }

  /**
   * Integrity of the retained managed data of an erased account (its managed
   * events; the account itself is gone, so is the rest of the check).
   * @throws unknown-resource when the store is not mounted, the id is an
   *   account of this core, or it has no retention record
   */
  async checkRetained (userId: string): Promise<RetainedReport> {
    const store = managedRetainedSource();
    if (store == null) throw errors.unknownResource('retained managed data', userId);
    if (await this._isAccountOfThisCore(userId) || (await store.getRetained(userId)) == null) {
      throw errors.unknownResource('retained managed data', userId);
    }
    const managedEvents: StoreReport = { status: 'inactive', checked: 0, errors: [] };
    if (this.integrity!.events.isActive) await this._checkUserManagedEvents(store, userId, managedEvents);
    return { userId, retained: true, ok: managedEvents.errors.length === 0, verified: managedEvents.status === 'checked', managedEvents };
  }

  /**
   * Every retained id (oldest erasure first, ids of an account of this core
   * left out), checked with `checkRetained`.
   * @param [onComplete] - callback(userId, report) after each id
   */
  async checkAllRetained (onComplete?: (userId: string, report: RetainedReport) => void): Promise<RetainedReport[]> {
    const store = managedRetainedSource();
    if (store == null) throw errors.unknownResource('retained managed data');
    const records: Array<{ userId: string }> = [];
    for (let skip = 0; ; skip += RETAINED_PAGE) {
      const page = await store.listRetained({ limit: RETAINED_PAGE, skip });
      records.push(...page);
      if (page.length < RETAINED_PAGE) break;
    }
    const reports: RetainedReport[] = [];
    for (const { userId } of records) {
      if (await this._isAccountOfThisCore(userId)) continue;
      const report = await this.checkRetained(userId);
      reports.push(report);
      if (onComplete) onComplete(userId, report);
    }
    return reports;
  }

  /** Whether `userId` is in this core's users index (a failed read counts as yes: no retained check then). */
  async _isAccountOfThisCore (userId: string): Promise<boolean> {
    try {
      const { getUsersLocalIndex } = require('storage');
      const usersIndex: { getUsername: (id: string) => Promise<string | null | undefined> } = await getUsersLocalIndex();
      return (await usersIndex.getUsername(userId)) != null;
    } catch {
      return true;
    }
  }

  /**
   * The account's events in the managed store. Their integrity was computed
   * on the event as the API shows it (store id prefixed): each row is
   * converted the same way before it is recomputed. (Works on any id the
   * store holds data for, a retained one included; `checkUser` itself reads
   * the account's own storage first, which an erased account no longer has.)
   */
  async _checkUserManagedEvents (source: ManagedEventsSource, userId: string, report: StoreReport) {
    const { convertEventFromStore } = require('mall/src/helpers/eventsUtils.ts');
    report.status = 'checked';
    for await (const row of source.exportUserEvents(userId)) {
      const stored = Object.assign({}, row);
      let originalId: string | undefined;
      if (stored.headId != null) {
        // History entries: computed with their head's id (as in the local check).
        if (!stored.integrity) continue;
        originalId = stored.id;
        stored.id = stored.headId;
        delete stored.headId;
      }
      const event: EventLike = convertEventFromStore(MANAGED_STORE_ID, stored);
      report.checked++;
      if (event.integrity === undefined) {
        report.errors.push({ eventId: originalId ?? event.id, error: 'missing integrity property' });
        continue;
      }
      const computed = this.integrity!.events.compute(event);
      if (computed.integrity !== event.integrity) {
        report.errors.push({ eventId: originalId ?? event.id, error: 'integrity mismatch', expected: computed.integrity, actual: event.integrity });
      }
    }
  }

  /**
   * Run integrity check on all users.
   * @param [onUserComplete] - callback(userId, report) after each user
   */
  async checkAllUsers (onUserComplete?: (userId: string, report: Report) => void): Promise<Report[]> {
    const { getUsersLocalIndex } = require('storage');
    const usersIndex: UsersIndexLike = await getUsersLocalIndex();
    const allUsers = await usersIndex.getAllByUsername();
    const reports: Report[] = [];

    for (const [username, userId] of Object.entries(allUsers)) {
      this.logger!.info(`Checking integrity for user: ${username} (${userId})`);
      const report = await this.checkUser(userId);
      report.username = username;
      reports.push(report);
      if (onUserComplete) onUserComplete(userId, report);
    }

    return reports;
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  async _checkUserEvents (userId: string, report: Report) {
    // Engine-agnostic: each engine's storageLayer.events store exposes
    // exportAll returning canonical (camelCase) event objects. Querying
    // the engine database directly here used to break on PG (pg's query()
    // resolves to a non-iterable result object, not a row array) and
    // silently skipped events on SQLite (no shared database handle).
    const eventsStore = this.storageLayer?.events;
    if (!eventsStore || typeof eventsStore.exportAll !== 'function') {
      report.events.status = 'unavailable';
      return;
    }

    const events = await fromCallback((cb: (err: Error | null, items?: EventLike[]) => void) =>
      eventsStore.exportAll({ id: userId }, cb)
    ) as EventLike[];

    if (!events) {
      report.events.status = 'unavailable';
      return;
    }

    report.events.status = 'checked';
    for (const event of events) {
      // Normalize _id -> id for MongoDB raw docs
      if (event._id != null && event.id == null) {
        event.id = typeof event._id === 'object' ? String(event._id) : event._id as string;
      }

      // Skip history entries without integrity
      if (event.headId != null) {
        if (!event.integrity) continue;
        // For integrity computation, history uses headId as id
        const originalId = event.id;
        event.id = event.headId;
        delete event.headId;
        report.events.checked++;
        this._verifyEventIntegrity(event, report, originalId);
        continue;
      }

      report.events.checked++;
      this._verifyEventIntegrity(event, report);
    }
  }

  _verifyEventIntegrity (event: EventLike, report: Report, originalId?: string) {
    if (event.integrity === undefined) {
      report.events.errors.push({
        eventId: originalId || event.id,
        error: 'missing integrity property'
      });
      return;
    }

    // Strip internal fields before computing
    const clean = Object.assign({}, event);
    delete clean._id;
    delete clean.__v;
    delete clean.userId;
    delete clean.user_id;

    const computed = this.integrity!.events.compute(clean);
    if (computed.integrity !== event.integrity) {
      report.events.errors.push({
        eventId: originalId || event.id,
        error: 'integrity mismatch',
        expected: computed.integrity,
        actual: event.integrity
      });
    }
  }

  // -------------------------------------------------------------------------
  // Accesses
  // -------------------------------------------------------------------------

  async _checkUserAccesses (userId: string, report: Report) {
    const user = { id: userId };
    // An access whose stored token does not open cannot be verified (its
    // integrity covers the token): it is reported and the others are checked.
    const unreadable: Array<{ accessId: unknown; reason: string }> = [];
    let accesses: AccessLike[];
    try {
      accesses = await fromCallback((cb: (err: Error | null, items?: AccessLike[]) => void) =>
        this.storageLayer!.accesses.exportAll(user, cb, {
          onUnreadableRow: (accessId: unknown, reason: string) => unreadable.push({ accessId, reason })
        })
      ) as AccessLike[];
    } catch (err) {
      // A user database refused as a whole (rows under another key, SQLite):
      // reported for this user, the run goes on with the next one.
      if (!UNREADABLE_ERROR_NAMES.has((err as Error).name)) throw err;
      report.accesses.status = 'checked';
      report.accesses.errors.push({
        accessId: (err as Error & { accessId?: unknown }).accessId ?? null,
        error: 'integrity not verifiable: ' + (err as Error).message
      });
      return;
    }

    if (!accesses) {
      report.accesses.status = 'unavailable';
      return;
    }

    report.accesses.status = 'checked';
    for (const u of unreadable) {
      report.accesses.checked++;
      report.accesses.errors.push({ accessId: u.accessId, error: 'integrity not verifiable: ' + u.reason });
    }
    for (const access of accesses) {
      // Normalize _id -> id for MongoDB raw docs
      if (access._id != null && access.id == null) {
        access.id = typeof access._id === 'object' ? String(access._id) : access._id as string;
      }

      report.accesses.checked++;

      if (access.integrity === undefined) {
        report.accesses.errors.push({
          accessId: access.id,
          error: 'missing integrity property'
        });
        continue;
      }

      const clean = Object.assign({}, access);
      delete clean._id;
      delete clean.__v;
      delete clean.userId;
      delete clean.user_id;

      const computed = this.integrity!.accesses.compute(clean);
      if (computed.integrity !== access.integrity) {
        report.accesses.errors.push({
          accessId: access.id,
          error: 'integrity mismatch',
          expected: computed.integrity,
          actual: access.integrity
        });
      }
    }
  }
}

/** The managed store of this core, when mounted. */
function managedEventsSource (): ManagedEventsSource | null {
  const store = require('storages').managedStore as Partial<ManagedEventsSource> | null | undefined;
  return store != null && typeof store.exportUserEvents === 'function' ? store as ManagedEventsSource : null;
}

/** The managed store of this core with its retention reads, when mounted. */
function managedRetainedSource (): ManagedRetainedSource | null {
  const store = require('storages').managedStore as Partial<ManagedRetainedSource> | null | undefined;
  return store != null && typeof store.exportUserEvents === 'function' && typeof store.getRetained === 'function' &&
    typeof store.listRetained === 'function'
    ? store as ManagedRetainedSource
    : null;
}

export default IntegrityCheck;
export { IntegrityCheck };
/**
 * @typedef {Object} IntegrityReport
 * @property {string} userId
 * @property {string} [username]
 * @property {boolean} ok - no integrity errors were found (says nothing about coverage)
 * @property {boolean} verified - every store was actually checked (both statuses 'checked')
 * @property {{status: string, checked: number, errors: Array}} events
 * @property {{status: string, checked: number, errors: Array}} accesses
 * @property {{status: string, checked: number, errors: Array}} [managedEvents] - when the core mounts the managed store
 */
