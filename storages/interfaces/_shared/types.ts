/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Shared types used across storages/interfaces/.
 *
 * Extracted to deduplicate inline declarations that previously lived
 * in 3+ interface files (Callback in Sessions, PasswordResetRequests,
 * UserStorage; UserOrId in UserStorage).
 */

/** Node-style callback shape used by every legacy interface method that
 *  returns its result via `(err, result)` instead of a Promise. */
export type Callback<T = unknown> = (err: Error | null, result?: T) => void;

/** A user reference accepted by interface methods that key on user identity.
 *  Either the bare user id string, or an object containing it. */
export type UserOrId = string | { id: string };

/** events.get `state` filter: which trashed-ness bucket to return.
 *  Sites that accept unvalidated wire input widen with `| string`/`| null`. */
export type EventsQueryState = 'default' | 'trashed' | 'all';

// ---- Document-store boundary types (shared by the engine bases) ----
// One canonical declaration; previously duplicated in BaseStoragePG.ts and
// BaseStorageSQLite.ts. Engines may narrow promoted-column field types
// locally (e.g. SQLite intersects `headId`/`deleted` with its bind-param
// union); the narrowing intersects with `unknown`, so it stays compatible.

/**
 * An engine-agnostic document. `id`/`deleted`/`headId` map to promoted
 * columns; other fields are genuinely arbitrary per collection (`unknown`).
 */
export type StoredItem = { id?: string, deleted?: unknown, headId?: unknown, [k: string]: unknown };
export type ItemList = Array<StoredItem | null>;

/** Mongo-style query: field → scalar | operator-object | $or. */
export type Query = Record<string, unknown>;

/** Mongo-style update: $set/$unset/$inc/$min/$max + bare fields (treated as $set).
 *  Any other `$` operator is refused. Key grammar (one level,
 *  `<field>.<entry>`): see `./updatePath.ts`. */
export type UpdateData = {
  $set?: Record<string, unknown>;
  $unset?: Record<string, unknown>;
  $inc?: Record<string, unknown>;
  $min?: Record<string, unknown>;
  $max?: Record<string, unknown>;
  [field: string]: unknown;
};

/** Operator-object value of a query field (the `{ $gt: x, $in: [...] }` shape). */
export type QueryOp = {
  $eq?: unknown,
  $ne?: unknown,
  $gt?: unknown,
  $gte?: unknown,
  $lt?: unknown,
  $lte?: unknown,
  $in?: unknown[],
  $type?: string
};

/** find/count options accepted by the engine-base query methods. */
export type FindOptions = {
  sort?: Record<string, number>;
  limit?: number;
  skip?: number;
  projection?: Record<string, number | boolean>;
} | null | undefined;

// ---- Usage of one account ----

/** The figures to read: events counted up to `maxEvents` + 1, the size of attached files. */
export type UsageBounds = { maxEvents?: number; attachmentBytes?: boolean };
export type LocalUsage = { events?: number; attachmentBytes?: number };
/**
 * The live events of one type to count: written by one access (whatever
 * caller id it gave), holding a text value under a top-level content key, on a
 * stream whose id starts with a prefix.
 */
export type EventCountQuery = { type: string; createdBy?: string; content?: { key: string; value: string }; streamPrefix?: string };
/**
 * Accesses that are not the account's to count: those whose `clientData` has
 * the key `clientDataKey`, and the `app` ones the server created under a name
 * prefix (unless their `clientData` has `unlessKey`).
 */
export type HeldExceptions = { clientDataKey: string; serverApps: { createdBy: string; namePrefix: string; unlessKey: string } };
/** How many values are above a size, and the largest one (bytes of the stored form, or a count). */
export type SizeFigure = { over: number; max: number };
/** The size each field of the account's live events is compared with, and the figures. */
export type EventSizeCaps = { content: number; clientData: number; description: number; attachments: number };
export type EventSizes = Record<keyof EventSizeCaps, SizeFigure>;

// ---- Logging ----

/** Structural logger contract for storages/interfaces/** (the contract files
 *  stay boiler-free). Mirror of @pryv/boiler's `Logger`/`LogFn` exports:
 *  engines type-import from boiler directly (type-only, erased at runtime);
 *  keep the two declarations in sync. */
export type LogFn = (...args: unknown[]) => void;
export type Logger = { debug: LogFn; info: LogFn; warn: LogFn; error: LogFn };
