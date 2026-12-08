/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * PostgreSQL managed store (storage type `managedStorage`): the local store's
 * events and streams code over tables of their own (`managed_streams`,
 * `managed_events`, `managed_event_streams`) plus the retention records
 * (`managed_retained`). The tables are in the engine database, or in another
 * one when `storages.managed.postgresql` is set (own pool). No users-index
 * guard on them: the data of an erased account is kept until purged.
 * Contract: ../../../../interfaces/managedStorage/ManagedStorage.ts.
 */
import ds from '@pryv/datastore';
import type { ManagedStorageOptions, RetentionRecord, RetainedEventsQuery, ManagedCounts } from '../../../../interfaces/managedStorage/ManagedStorage.ts';
import { USER_IDS_PAGE, coreStampMismatch } from '../../../../interfaces/managedStorage/ManagedStorage.ts';
import type { StoredEvent, StoredStream } from '../../../../interfaces/_shared/domain.ts';
import { CONTENT_QUERY_SUPPORT } from '../../../../shared/contentQueryConditions.ts';
import { applyManagedEventRules, applyManagedStreamRules, retainedEventsStoreQuery, parentsFirst, NO_EVENT_FILES } from '../../../../shared/managedStore.ts';
import { _internals } from '../_internals.ts';
import { DatabasePG } from '../DatabasePG.ts';
import { StreamsPG } from '../user/StreamsPG.ts';
import { createUserStreamsPG } from './localUserStreamsPG.ts';
import { createUserEventsPG, rowToEvent } from './localUserEventsPG.ts';
import { LocalTransactionPG } from './LocalTransactionPG.ts';

const TABLES = Object.freeze({
  streams: 'managed_streams',
  events: 'managed_events',
  eventStreams: 'managed_event_streams',
  retained: 'managed_retained',
  meta: 'managed_meta'
});

// Same columns as `streams`, `events` and `event_streams` of the main schema
// (DatabasePG.ts), index names of their own (one namespace per schema).
const MANAGED_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS managed_streams (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT,
  parent_id TEXT,
  path TEXT NOT NULL,
  client_data JSONB,
  single_activity BOOLEAN DEFAULT FALSE,
  trashed BOOLEAN DEFAULT FALSE,
  created DOUBLE PRECISION,
  created_by TEXT,
  modified DOUBLE PRECISION,
  modified_by TEXT,
  deleted DOUBLE PRECISION,
  PRIMARY KEY (user_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mstream_path
  ON managed_streams(user_id, path);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mstream_sibling
  ON managed_streams(user_id, name, parent_id) WHERE deleted IS NULL;
CREATE INDEX IF NOT EXISTS idx_mstream_parent
  ON managed_streams(user_id, parent_id);

CREATE TABLE IF NOT EXISTS managed_events (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  head_id TEXT,
  stream_ids JSONB,
  time DOUBLE PRECISION,
  end_time DOUBLE PRECISION,
  type TEXT,
  tags JSONB,
  content JSONB,
  description TEXT,
  client_data JSONB,
  attachments JSONB,
  integrity TEXT,
  trashed BOOLEAN DEFAULT FALSE,
  created DOUBLE PRECISION,
  created_by TEXT,
  modified DOUBLE PRECISION,
  modified_by TEXT,
  deleted DOUBLE PRECISION,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_mevent_time_id ON managed_events(user_id, time, id);
CREATE INDEX IF NOT EXISTS idx_mevent_type ON managed_events(user_id, type);
CREATE INDEX IF NOT EXISTS idx_mevent_deleted
  ON managed_events(user_id, deleted) WHERE deleted IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mevent_modified ON managed_events(user_id, modified);
CREATE INDEX IF NOT EXISTS idx_mevent_head_id ON managed_events(user_id, head_id);
CREATE INDEX IF NOT EXISTS idx_mevent_endtime ON managed_events(user_id, end_time);

CREATE TABLE IF NOT EXISTS managed_event_streams (
  user_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  stream_path TEXT NOT NULL,
  PRIMARY KEY (user_id, event_id, stream_id)
);
CREATE INDEX IF NOT EXISTS idx_mes_path
  ON managed_event_streams(user_id, stream_path text_pattern_ops);
CREATE INDEX IF NOT EXISTS idx_mes_stream
  ON managed_event_streams(user_id, stream_id, event_id);

CREATE TABLE IF NOT EXISTS managed_retained (
  user_id TEXT PRIMARY KEY,
  deleted_at DOUBLE PRECISION NOT NULL,
  record JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mretained_deleted_at ON managed_retained(deleted_at, user_id);

CREATE TABLE IF NOT EXISTS managed_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** `managed_meta` key of the id of the core the tables belong to. */
const CORE_ID_KEY = 'coreId';

// Restore (`importUserEvents`): event properties and the `managed_events`
// columns they go to. A property of no column is not written (never a column
// name taken from the backup).
const EVENT_COLUMNS: Record<string, string> = {
  headId: 'head_id',
  streamIds: 'stream_ids',
  endTime: 'end_time',
  clientData: 'client_data',
  createdBy: 'created_by',
  modifiedBy: 'modified_by'
};
const EVENT_COLUMN_SET = new Set(['id', 'head_id', 'stream_ids', 'time', 'end_time', 'type', 'tags', 'content', 'description',
  'client_data', 'attachments', 'integrity', 'trashed', 'created', 'created_by', 'modified', 'modified_by', 'deleted']);
const EVENT_JSONB_COLUMNS = new Set(['stream_ids', 'tags', 'content', 'client_data', 'attachments']);
// Restore (`importUserStreams`): the stream properties of a `managed_streams` column (the others are not written).
const STREAM_PROPERTIES = ['id', 'name', 'parentId', 'clientData', 'singleActivity', 'trashed', 'created', 'createdBy', 'modified', 'modifiedBy', 'deleted'];

function streamColumnsOnly (stream: StoredStream): StoredStream {
  const out: Record<string, unknown> = {};
  for (const prop of STREAM_PROPERTIES) {
    if ((stream as Record<string, unknown>)[prop] !== undefined) out[prop] = (stream as Record<string, unknown>)[prop];
  }
  return out as StoredStream;
}

type PgDb = InstanceType<typeof DatabasePG>;
type PgSettings = ConstructorParameters<typeof DatabasePG>[0];
type Row = Record<string, unknown>;
type IntegritySetter = (...args: unknown[]) => unknown;
type DataStoreInitParams = { settings?: Record<string, unknown>, integrity?: { setOnEvent: IntegritySetter } };
type UserStreamsImpl = Record<string, unknown> & {
  init: (storage: unknown) => void;
  get: (userId: string, query: Record<string, unknown>) => Promise<StoredStream[]>;
};
type UserEventsImpl = Record<string, unknown> & {
  init: (db: unknown, files: unknown, settings: unknown, setIntegrity: IntegritySetter, systemStreams: unknown) => void;
  get: (userId: string, query: unknown, options: unknown) => Promise<StoredEvent[]>;
};

/**
 * Stamps the tables with this core's id when they hold none (the first core
 * to mount them wins a concurrent start), and throws when they hold another
 * core's: one managed location per core.
 */
async function checkCoreStamp (db: PgDb, coreId: string): Promise<void> {
  await db.query(`INSERT INTO ${TABLES.meta} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [CORE_ID_KEY, coreId]);
  const res = await db.query(`SELECT value FROM ${TABLES.meta} WHERE key = $1`, [CORE_ID_KEY]);
  const stamped = res.rows[0]?.value as string | undefined;
  if (stamped != null && stamped !== coreId) {
    const where = 'database "' + String((db as unknown as { poolConfig?: { database?: unknown } }).poolConfig?.database ?? '?') + '" (tables managed_*)';
    throw coreStampMismatch(where, stamped, coreId, `delete its stamp (DELETE FROM ${TABLES.meta} WHERE key = '${CORE_ID_KEY}')`);
  }
}

function rowToRecord (row: Row): RetentionRecord {
  return Object.assign({}, row.record as Record<string, unknown>, { userId: row.user_id as string, deletedAt: Number(row.deleted_at) });
}

/**
 * @param options.config `storages.managed` of the configuration
 */
function createManagedDataStore (options: ManagedStorageOptions = { config: {} }) {
  const config = options?.config ?? {};
  const userStreams: UserStreamsImpl = applyManagedStreamRules(createUserStreamsPG({ table: TABLES.streams, cacheStoreId: null }));
  const userEvents: UserEventsImpl = applyManagedEventRules(createUserEventsPG({ events: TABLES.events, eventStreams: TABLES.eventStreams, streams: TABLES.streams }));
  let db: PgDb | null = null;
  let streamsStorage: InstanceType<typeof StreamsPG> | null = null;
  let ownDb = false;
  let ready: Promise<void> | null = null;

  function initEvents (settings: Record<string, unknown>, setOnEvent: IntegritySetter): void {
    userEvents.init(db, NO_EVENT_FILES, settings, setOnEvent, { accountStreamIds: [] });
  }

  async function doInitStorage (): Promise<void> {
    const engineSettings = (_internals.config ?? {}) as PgSettings;
    let current: PgDb;
    if (config.postgresql != null) {
      // Keys not given are taken from the engine connection (host, user, ...).
      current = new DatabasePG(Object.assign({}, engineSettings, config.postgresql), { withoutMainSchema: true });
      ownDb = true;
    } else if (_internals.databasePG != null) {
      current = _internals.databasePG as PgDb;
    } else {
      current = new DatabasePG(engineSettings, { withoutMainSchema: true });
      ownDb = true;
    }
    db = current;
    await current.applySchemaStatements(MANAGED_SCHEMA_SQL);
    if (options?.coreId != null) await checkCoreStamp(current, String(options.coreId));
    streamsStorage = new StreamsPG(current as unknown as ConstructorParameters<typeof StreamsPG>[0], TABLES.streams);
    userStreams.init(streamsStorage);
    // Until the mall's init() hands the versioning settings and the integrity
    // setter: enough for the retention reads, which write nothing.
    initEvents({}, () => {});
  }

  async function initStorage (): Promise<void> {
    ready ??= doInitStorage().catch((err) => { ready = null; throw err; });
    await ready;
  }

  async function countUserData (userId: string): Promise<ManagedCounts> {
    await initStorage();
    const res = await db!.query(
      `SELECT (SELECT COUNT(*)::int FROM ${TABLES.streams} WHERE user_id = $1 AND deleted IS NULL) AS streams, ` +
      `(SELECT COUNT(*)::int FROM ${TABLES.events} WHERE user_id = $1 AND deleted IS NULL AND head_id IS NULL) AS events`,
      [userId]
    );
    return { streams: Number(res.rows[0].streams), events: Number(res.rows[0].events) };
  }

  async function retainUser (userId: string, record: Record<string, unknown> & { deletedAt: number }): Promise<void> {
    await initStorage();
    const { userId: _u, deletedAt, ...rest } = record as Record<string, unknown>;
    if (typeof deletedAt !== 'number') throw new Error('retainUser: deletedAt (seconds) is required');
    await db!.query(
      `INSERT INTO ${TABLES.retained} (user_id, deleted_at, record) VALUES ($1, $2, $3) ` +
      'ON CONFLICT (user_id) DO UPDATE SET deleted_at = EXCLUDED.deleted_at, record = EXCLUDED.record',
      [userId, deletedAt, JSON.stringify(Object.assign(rest, { retainedAt: Date.now() / 1000 }))]
    );
  }

  async function getRetained (userId: string): Promise<RetentionRecord | null> {
    await initStorage();
    const res = await db!.query(`SELECT * FROM ${TABLES.retained} WHERE user_id = $1`, [userId]);
    return res.rows.length > 0 ? rowToRecord(res.rows[0]) : null;
  }

  async function listRetained (opts: { limit?: number | null, skip?: number | null } = {}): Promise<RetentionRecord[]> {
    await initStorage();
    const params: unknown[] = [];
    let sql = `SELECT * FROM ${TABLES.retained} ORDER BY deleted_at ASC, user_id ASC`;
    if (opts.limit != null) { params.push(opts.limit); sql += ` LIMIT $${params.length}`; }
    if (opts.skip != null) { params.push(opts.skip); sql += ` OFFSET $${params.length}`; }
    const res = await db!.query(sql, params);
    return res.rows.map(rowToRecord);
  }

  async function getRetainedStreams (userId: string): Promise<StoredStream[]> {
    await initStorage();
    return await userStreams.get(userId, { includeTrashed: true });
  }

  async function getRetainedEvents (userId: string, query: RetainedEventsQuery = {}): Promise<StoredEvent[]> {
    const tree = await getRetainedStreams(userId);
    const { storeQuery, storeOptions, empty } = retainedEventsStoreQuery(tree, query);
    if (empty) return [];
    return await userEvents.get(userId, storeQuery, storeOptions);
  }

  async function purgeUser (userId: string): Promise<void> {
    await initStorage();
    await db!.withTransaction(async (client: { query: (sql: string, params: unknown[]) => Promise<unknown> }) => {
      // One transaction, the record last. Events before their links, as the
      // account erasure orders them.
      await client.query(`DELETE FROM ${TABLES.events} WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM ${TABLES.eventStreams} WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM ${TABLES.streams} WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM ${TABLES.retained} WHERE user_id = $1`, [userId]);
    });
  }

  async function listUserIdsWithData (opts: { after?: string | null, limit?: number | null } = {}): Promise<string[]> {
    await initStorage();
    const limit = Number.isInteger(opts.limit) && (opts.limit as number) > 0 ? opts.limit as number : USER_IDS_PAGE;
    // Byte order (COLLATE "C"), whatever the database collation: the same
    // order for the sort and the `after` comparison, and the SQLite engine's.
    const res = await db!.query(
      `SELECT user_id FROM (SELECT user_id FROM ${TABLES.streams} UNION SELECT user_id FROM ${TABLES.events}) ids ` +
      'WHERE $1::text IS NULL OR user_id COLLATE "C" > $1::text ORDER BY user_id COLLATE "C" LIMIT $2',
      [opts.after ?? null, limit]
    );
    return res.rows.map((r: Row) => r.user_id as string);
  }

  async function exportUserStreams (userId: string): Promise<StoredStream[]> {
    await initStorage();
    const rows = await new Promise<Array<StoredStream | null>>((resolve, reject) => {
      streamsStorage!.exportAll(userId, (err, items) => err ? reject(err) : resolve(items ?? []));
    });
    return parentsFirst(rows.filter((s): s is StoredStream => s != null));
  }

  async function * exportUserEvents (userId: string): AsyncGenerator<StoredEvent> {
    await initStorage();
    for await (const row of db!.queryIterable(`SELECT * FROM ${TABLES.events} WHERE user_id = $1`, [userId])) {
      const event = rowToEvent(row);
      if (event != null) yield event as unknown as StoredEvent;
    }
  }

  async function importUserStreams (userId: string, streams: StoredStream[]): Promise<void> {
    await initStorage();
    if (streams == null || streams.length === 0) return;
    await new Promise<void>((resolve, reject) => {
      streamsStorage!.importAll(userId, parentsFirst(streams.map(streamColumnsOnly)), (err) => err ? reject(err) : resolve());
    });
  }

  /** A restore targets an empty account: an event id already stored (or
   *  repeated) refuses the whole import, nothing written. */
  async function importUserEvents (userId: string, events: StoredEvent[]): Promise<void> {
    await initStorage();
    if (events == null || events.length === 0) return;
    await db!.withTransaction(async (client: { query: (sql: string, params: unknown[]) => Promise<unknown> }) => {
      const q = (sql: string, params: unknown[]) => client.query(sql, params) as Promise<{ rows: Row[] }>;
      for (const event of events) {
        const cols: string[] = ['user_id'];
        const vals: unknown[] = [userId];
        for (const [prop, val] of Object.entries(event as Record<string, unknown>)) {
          const col = EVENT_COLUMNS[prop] ?? prop;
          if (!EVENT_COLUMN_SET.has(col)) continue;
          cols.push(col);
          vals.push(val === undefined ? null : (EVENT_JSONB_COLUMNS.has(col) && val != null ? JSON.stringify(val) : val));
        }
        const placeholders = cols.map((_c, i) => `$${i + 1}`);
        await q(`INSERT INTO ${TABLES.events} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`, vals);
        // The stream links of the event, with each stream's path (as the events code writes them).
        for (const streamId of (event as { streamIds?: string[] }).streamIds ?? []) {
          const res = await q(`SELECT path FROM ${TABLES.streams} WHERE user_id = $1 AND id = $2`, [userId, streamId]);
          const streamPath = res.rows.length > 0 ? res.rows[0].path : streamId + '/';
          await q(
            `INSERT INTO ${TABLES.eventStreams} (user_id, event_id, stream_id, stream_path) ` +
            'SELECT $1::text, $2::text, $3::text, $4::text ' +
            `WHERE EXISTS (SELECT 1 FROM ${TABLES.events} WHERE user_id = $1::text AND id = $2::text FOR KEY SHARE) ` +
            'ON CONFLICT DO NOTHING',
            [userId, (event as { id: string }).id, streamId, streamPath]
          );
        }
      }
    });
  }

  async function close (): Promise<void> {
    if (ownDb && db != null) await db.close();
    db = null;
    streamsStorage = null;
    ownDb = false;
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

    async newTransaction () {
      await initStorage();
      const transaction = new LocalTransactionPG(db!);
      await transaction.init();
      return transaction;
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
    close
  });
}

export { createManagedDataStore, MANAGED_SCHEMA_SQL, TABLES as MANAGED_TABLES };
