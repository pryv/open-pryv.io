/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * SQLite managed store (storage type `managedStorage`): the local store's
 * events and streams code over a per-user file of its own,
 * `<root>/<userId>/managed-<version>.sqlite` (tables `events` and `streams`),
 * with the retention record beside it (`retained.json`). The root is
 * `storages.managed.sqlite.path` (default `var-pryv/managed-users`), never
 * inside the users directory: an account erasure wipes that directory, the
 * managed data stays until purged.
 * Contract: ../../../../interfaces/managedStorage/ManagedStorage.ts.
 */
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { LRUCache as LRU } from 'lru-cache';
import ds from '@pryv/datastore';
import type { ManagedStorageOptions, RetentionRecord, RetainedEventsQuery, ManagedCounts } from '../../../../interfaces/managedStorage/ManagedStorage.ts';
import { USER_IDS_PAGE, coreStampMismatch } from '../../../../interfaces/managedStorage/ManagedStorage.ts';
import type { StoredEvent, StoredStream } from '../../../../interfaces/_shared/domain.ts';
import type { UserFileDb } from '../user/BaseStorageSQLite.ts';
import { fileIdentity } from '../fileIdentity.ts';
import { closeQuietly } from '../closeQuietly.ts';
import { CONTENT_QUERY_SUPPORT } from '../../../../shared/contentQueryConditions.ts';
import { applyManagedEventRules, applyManagedStreamRules, retainedEventsStoreQuery, parentsFirst, NO_EVENT_FILES } from '../../../../shared/managedStore.ts';
import * as eventsSchema from '../userSQLite/schema/events.ts';
import { _internals } from '../_internals.ts';
import { SqliteStorage } from '../userSQLite/Storage.ts';
import { UserBaseStorageDb } from '../userBaseStorage/UserBaseStorageDb.ts';
import { StreamsSQLite } from '../user/StreamsSQLite.ts';
import { createUserStreamsSQLite } from './localUserStreamsSQLite.ts';
import { createUserEventsSQLite } from './localUserEventsSQLite.ts';

const STORAGE_ID = 'managed';
const RETAINED_FILE = 'retained.json';
const CORE_ID_FILE = '.core-id';
const CACHE_SIZE = 500;
const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../var-pryv/managed-users');

const logger = _internals.lazyLogger('sqlite-managed-storage');

type BaseDb = InstanceType<typeof UserBaseStorageDb>;
type IntegritySetter = (...args: unknown[]) => unknown;
type DataStoreInitParams = { settings?: Record<string, unknown>, integrity?: { setOnEvent: IntegritySetter } };
type UserStreamsImpl = Record<string, unknown> & {
  init: (storage: unknown) => void;
  get: (userId: string, query: Record<string, unknown>) => Promise<StoredStream[]>;
};
type UserEventsImpl = Record<string, unknown> & {
  init: (storage: unknown, files: unknown, settings: unknown, setIntegrity: IntegritySetter, systemStreams: unknown) => void;
  get: (userId: string, query: unknown, options: unknown) => Promise<StoredEvent[]>;
};

/** The account's directory under the root; the id names one directory, never a way out of the root. */
function userDirectory (root: string, userId: string): string {
  if (typeof userId !== 'string' || userId.length < 3 || /[/\\\0]/.test(userId) || userId === '..') {
    throw new Error('Invalid userId for a managed storage path: ' + JSON.stringify(userId));
  }
  return path.join(root, userId);
}

function isInside (parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function exists (target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** The events side: the per-user files of `SqliteStorage`, under the managed root. */
class ManagedEventsStorage extends SqliteStorage {
  root: string;

  constructor (root: string) {
    super(STORAGE_ID, { userEvents: true });
    this.root = root;
  }

  async init (): Promise<this> {
    if (this.initialized) throw new Error('Database already initalized');
    await fs.mkdir(this.root, { recursive: true });
    this.initialized = true;
    return this;
  }

  async dbgetPathForUser (userId: string): Promise<string> {
    const dir = userDirectory(this.root, userId);
    await fs.mkdir(dir, { recursive: true });
    return path.join(dir, this.fileName());
  }

  existingPathForUser (userId: string): string {
    return path.join(userDirectory(this.root, userId), this.fileName());
  }

  fileName (): string {
    return STORAGE_ID + '-' + this.getVersion() + '.sqlite';
  }
}

/**
 * The streams side: the same file opened as a base-storage database (its
 * `streams` table), one cached handle per account, reopened when the file
 * was removed or replaced (as UserBaseStorageDb does for the users' files).
 */
class ManagedStreamsDbs {
  root: string;
  fileName: string;
  cache: { get: (k: string) => BaseDb | undefined, set: (k: string, v: BaseDb) => void, delete: (k: string) => void, clear: () => void };
  pendingOpens: Map<string, Promise<BaseDb>> = new Map();

  constructor (root: string, fileName: string) {
    this.root = root;
    this.fileName = fileName;
    this.cache = new LRU({
      max: CACHE_SIZE,
      dispose (db: BaseDb, key: string) { closeQuietly(() => db.close(), logger, 'managed streams database of ' + key); }
    });
  }

  async forUser (userId: string): Promise<BaseDb> {
    const cached = this.cache.get(userId);
    if (cached != null) {
      const sameFile = cached.fileId != null && await fileIdentity(cached.dbPath) === cached.fileId;
      const stillCached = this.cache.get(userId) === cached;
      if (sameFile && stillCached) return cached;
      if (stillCached) this.cache.delete(userId);
    }
    const current = this.cache.get(userId);
    if (current != null) return current;
    let pending = this.pendingOpens.get(userId);
    if (pending == null) {
      pending = this.open(userId).finally(() => { this.pendingOpens.delete(userId); });
      this.pendingOpens.set(userId, pending);
    }
    return await pending;
  }

  async open (userId: string): Promise<BaseDb> {
    const dbPath = path.join(userDirectory(this.root, userId), this.fileName);
    const inst = new UserBaseStorageDb(dbPath);
    inst.userId = userId;
    await inst.init();
    inst.fileId = await fileIdentity(dbPath);
    this.cache.set(userId, inst);
    return inst;
  }

  evict (userId: string): void {
    this.cache.delete(userId);
  }

  clear (): void {
    this.cache.clear();
  }
}

/** StreamsSQLite over the managed file of each account. */
class ManagedStreamsSQLite extends StreamsSQLite {
  dbs: ManagedStreamsDbs;

  constructor (dbs: ManagedStreamsDbs) {
    super();
    this.dbs = dbs;
  }

  openUserDb (userId: string): Promise<UserFileDb> {
    // UserBaseStorageDb, as the base class opens it (its table name is never null there).
    return this.dbs.forUser(userId) as unknown as Promise<UserFileDb>;
  }
}

/**
 * Stamps the root with this core's id when it holds none (`.core-id`), and
 * throws when it holds another core's: one managed location per core. The
 * stamp is written beside, then linked in place (fails when one exists): a
 * reader never sees it half written, and of processes starting together the
 * first wins. The name is no account id (ids hold no dot), so no account
 * directory takes it.
 */
async function checkCoreStamp (root: string, coreId: string): Promise<void> {
  const file = path.join(root, CORE_ID_FILE);
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  await fs.writeFile(tmp, coreId + '\n', { mode: 0o600 });
  try {
    await fs.link(tmp, file);
    return;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      // A filesystem without hard links: an exclusive create instead.
      try {
        await fs.writeFile(file, coreId + '\n', { flag: 'wx', mode: 0o600 });
        return;
      } catch (err2: unknown) {
        if ((err2 as NodeJS.ErrnoException).code !== 'EEXIST') throw err2;
      }
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
  const stamped = (await fs.readFile(file, 'utf8')).trim();
  if (stamped !== coreId) throw coreStampMismatch(root, stamped, coreId, `delete its stamp (${file})`);
}

/** The configured root: absolute, and never inside the users directory. */
function resolveRoot (configured: string | null | undefined): string {
  const root = path.resolve(configured != null && configured !== '' ? configured : DEFAULT_ROOT);
  let usersBase: string | null = null;
  try {
    const users = _internals.userLocalDirectory as { getBasePath: () => string } | undefined;
    usersBase = users?.getBasePath() ?? null;
  } catch (e) { /* the users directory is not initialised: nothing to compare */ }
  if (usersBase != null) {
    const base = path.resolve(usersBase);
    if (isInside(base, root) || isInside(root, base)) {
      throw new Error(`storages.managed.sqlite.path (${root}) must not be inside the users directory (${base}), nor contain it: ` +
        'an account erasure wipes the users directory, the managed data must outlive it');
    }
  }
  return root;
}

/**
 * @param options.config `storages.managed` of the configuration
 */
function createManagedDataStore (options: ManagedStorageOptions = { config: {} }) {
  const config = options?.config ?? {};
  let root: string | null = null;
  let eventsStorage: ManagedEventsStorage | null = null;
  let streamsDbs: ManagedStreamsDbs | null = null;
  let streamsStorage: ManagedStreamsSQLite | null = null;
  const userStreams: UserStreamsImpl = applyManagedStreamRules(createUserStreamsSQLite({
    cacheStoreId: null,
    openDb: (userId: string) => streamsDbs!.forUser(userId)
  }));
  const userEvents: UserEventsImpl = applyManagedEventRules(createUserEventsSQLite());
  let ready: Promise<void> | null = null;

  function initEvents (settings: Record<string, unknown>, setOnEvent: IntegritySetter): void {
    userEvents.init(eventsStorage, NO_EVENT_FILES, settings, setOnEvent, { accountStreamIds: [] });
  }

  async function doInitStorage (): Promise<void> {
    root = resolveRoot(config.sqlite?.path);
    eventsStorage = new ManagedEventsStorage(root);
    await eventsStorage.init();
    if (options?.coreId != null) await checkCoreStamp(root, String(options.coreId));
    streamsDbs = new ManagedStreamsDbs(root, eventsStorage.fileName());
    streamsStorage = new ManagedStreamsSQLite(streamsDbs);
    userStreams.init(streamsStorage);
    // Until the mall's init() hands the versioning settings and the integrity
    // setter: enough for the retention reads, which write nothing.
    initEvents({}, () => {});
  }

  async function initStorage (): Promise<void> {
    ready ??= doInitStorage().catch((err) => { ready = null; throw err; });
    await ready;
  }

  /** Whether the account's managed file exists (reads never create it). */
  async function hasFile (userId: string): Promise<boolean> {
    await initStorage();
    return await exists(eventsStorage!.existingPathForUser(userId));
  }

  async function countUserData (userId: string): Promise<ManagedCounts> {
    if (!(await hasFile(userId))) return { streams: 0, events: 0 };
    const streamsDb = await streamsDbs!.forUser(userId);
    await streamsDb.ensureTable('streams', { withDeleted: true, withHeadId: false });
    const streams = streamsDb.db.prepare('SELECT COUNT(*) AS n FROM streams WHERE deleted IS NULL').get() as { n: number };
    const eventsDb = await eventsStorage!.forUser(userId) as unknown as { db: { prepare: (sql: string) => { get: () => unknown } } };
    const events = eventsDb.db.prepare('SELECT COUNT(*) AS n FROM events WHERE deleted IS NULL AND headId IS NULL').get() as { n: number };
    return { streams: Number(streams.n), events: Number(events.n) };
  }

  function retainedPath (userId: string): string {
    return path.join(userDirectory(root!, userId), RETAINED_FILE);
  }

  async function retainUser (userId: string, record: Record<string, unknown> & { deletedAt: number }): Promise<void> {
    await initStorage();
    const { userId: _u, ...rest } = record as Record<string, unknown>;
    if (typeof rest.deletedAt !== 'number') throw new Error('retainUser: deletedAt (seconds) is required');
    const file = retainedPath(userId);
    await fs.mkdir(path.dirname(file), { recursive: true });
    // Written beside, then renamed: a reader never sees half a record.
    const tmp = file + '.tmp-' + process.pid;
    await fs.writeFile(tmp, JSON.stringify(Object.assign({ userId }, rest, { retainedAt: Date.now() / 1000 })), { mode: 0o600 });
    await fs.rename(tmp, file);
  }

  /** The record in `file`; null when there is none; throws when it does not read as a record. */
  async function readRecord (file: string): Promise<RetentionRecord | null> {
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err: unknown) {
      throw new Error('unreadable retention record ' + file + ': ' + (err as Error).message);
    }
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed) || typeof (parsed as { deletedAt?: unknown }).deletedAt !== 'number') {
      throw new Error('unreadable retention record ' + file + ': not an object with a numeric deletedAt');
    }
    return parsed as RetentionRecord;
  }

  async function getRetained (userId: string): Promise<RetentionRecord | null> {
    await initStorage();
    return await readRecord(retainedPath(userId));
  }

  async function listRetained (opts: { limit?: number | null, skip?: number | null } = {}): Promise<RetentionRecord[]> {
    await initStorage();
    const records: RetentionRecord[] = [];
    for (const entry of await fs.readdir(root!, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let record: RetentionRecord | null;
      try {
        record = await readRecord(path.join(root!, entry.name, RETAINED_FILE));
      } catch (err: unknown) {
        // One damaged record (a full disk, a hand edit) must not stop the
        // listing, the retention pass nor a backup: left out and reported.
        // `getRetained` of that id still throws (never read as "no record").
        logger.warn('[managed-retained-unreadable] ' + (err as Error).message + ' (left out of the retained listing)');
        continue;
      }
      if (record != null) records.push(record);
    }
    records.sort((a, b) => (a.deletedAt - b.deletedAt) || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
    const skip = opts.skip ?? 0;
    return opts.limit != null ? records.slice(skip, skip + opts.limit) : records.slice(skip);
  }

  async function getRetainedStreams (userId: string): Promise<StoredStream[]> {
    if (!(await hasFile(userId))) return [];
    return await userStreams.get(userId, { includeTrashed: true });
  }

  async function getRetainedEvents (userId: string, query: RetainedEventsQuery = {}): Promise<StoredEvent[]> {
    if (!(await hasFile(userId))) return [];
    const tree = await getRetainedStreams(userId);
    const { storeQuery, storeOptions, empty } = retainedEventsStoreQuery(tree, query);
    if (empty) return [];
    return await userEvents.get(userId, storeQuery, storeOptions);
  }

  async function purgeUser (userId: string): Promise<void> {
    await initStorage();
    const dir = userDirectory(root!, userId);
    // Both handles on the file are closed before it goes (dispose closes them).
    streamsDbs!.evict(userId);
    eventsStorage!.closeUser(userId);
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    // The data first, the record last: an interrupted purge never leaves data
    // without its record.
    for (const name of entries) {
      if (name !== RETAINED_FILE) await fs.rm(path.join(dir, name), { recursive: true, force: true });
    }
    await fs.rm(dir, { recursive: true, force: true });
  }

  /** Directories of the root holding the managed file (current version), ascending. */
  async function listUserIdsWithData (opts: { after?: string | null, limit?: number | null } = {}): Promise<string[]> {
    await initStorage();
    const limit = Number.isInteger(opts.limit) && (opts.limit as number) > 0 ? opts.limit as number : USER_IDS_PAGE;
    const after = opts.after ?? null;
    const fileName = eventsStorage!.fileName();
    const names = (await fs.readdir(root!, { withFileTypes: true }))
      .filter((e) => e.isDirectory() && (after == null || e.name > after))
      .map((e) => e.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const ids: string[] = [];
    for (const name of names) {
      if (ids.length >= limit) break;
      if (await exists(path.join(root!, name, fileName))) ids.push(name);
    }
    return ids;
  }

  async function exportUserStreams (userId: string): Promise<StoredStream[]> {
    if (!(await hasFile(userId))) return [];
    const rows = await new Promise<Array<StoredStream | null>>((resolve, reject) => {
      streamsStorage!.exportAll(userId, (err, items) => err ? reject(err) : resolve((items ?? []) as Array<StoredStream | null>));
    });
    return parentsFirst(rows.filter((s): s is StoredStream => s != null));
  }

  async function * exportUserEvents (userId: string): AsyncGenerator<StoredEvent> {
    if (!(await hasFile(userId))) return;
    const udb = await eventsStorage!.forUser(userId) as unknown as { exportAllEventsStreamed: () => AsyncIterable<Record<string, unknown>> };
    for await (const row of udb.exportAllEventsStreamed()) yield eventsSchema.fromDB(row) as StoredEvent;
  }

  async function importUserStreams (userId: string, streams: StoredStream[]): Promise<void> {
    await initStorage();
    if (streams == null || streams.length === 0) return;
    await new Promise<void>((resolve, reject) => {
      streamsStorage!.importAll(userId, parentsFirst(streams), (err) => err ? reject(err) : resolve());
    });
  }

  async function importUserEvents (userId: string, events: StoredEvent[]): Promise<void> {
    await initStorage();
    if (events == null || events.length === 0) return;
    const udb = await eventsStorage!.forUser(userId) as unknown as { importAllEvents: (rows: unknown[]) => Promise<void> };
    // Rows of a backup, as `exportUserEvents` gives them (the shape `toDB` takes).
    await udb.importAllEvents(events.map((event) => eventsSchema.toDB(event as unknown as Parameters<typeof eventsSchema.toDB>[0])));
  }

  async function close (): Promise<void> {
    if (streamsDbs != null) streamsDbs.clear();
    if (eventsStorage?.initialized) eventsStorage.close();
    streamsDbs = null;
    streamsStorage = null;
    eventsStorage = null;
    ready = null;
  }

  return ds.createDataStore({
    async init (this: { settings?: unknown }, params: DataStoreInitParams) {
      await initStorage();
      this.settings = params.settings;
      initEvents(params.settings ?? {}, params.integrity?.setOnEvent ?? (() => {}));
      return this;
    },

    streams: userStreams,

    events: userEvents,

    supports () { return CONTENT_QUERY_SUPPORT; },

    /** Pass-through, as for the local SQLite store (see localDataStoreSQLite). */
    async newTransaction () {
      return {
        transactionSession: null,
        async init () {},
        async commit () {},
        async rollback () {},
        async exec (callback?: () => Promise<unknown>) { if (typeof callback === 'function') return await callback(); }
      };
    },

    /** Never erased with the account (see ManagedStorage.ts). */
    async deleteUser (): Promise<void> {},

    /** Never counted in the account's storage report. */
    async getUserStorageInfos (): Promise<Record<string, never>> { return {}; },

    initStorage,
    countUserData,
    retainUser,
    getRetained,
    listRetained,
    getRetainedStreams,
    getRetainedEvents,
    purgeUser,
    listUserIdsWithData,
    exportUserStreams,
    exportUserEvents,
    importUserStreams,
    importUserEvents,
    close,

    /** The root directory (resolved at `initStorage`). */
    getRoot (): string | null { return root; }
  });
}

export { createManagedDataStore, DEFAULT_ROOT as MANAGED_DEFAULT_ROOT };
