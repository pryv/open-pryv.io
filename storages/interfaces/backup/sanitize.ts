/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Sanitize exported documents by stripping engine-specific internal fields
 * and normalizing identifiers to a canonical engine-agnostic format.
 *
 * The PostgreSQL and SQLite `exportAll()` return items keyed by `id`; raw
 * PostgreSQL audit rows (exported as stored) carry the `user_id` column. The
 * other fields handled here (`_id`, `__v`, `userId`, `streamId` / `profileId`
 * as the id) are the document shape of the former MongoDB engine.
 *
 * Applied by the backup orchestrator to the streams, accesses, profile,
 * webhooks, events, audit rows and managed-store data it writes, so the
 * backup format is engine-agnostic. Each engine's `importAll` is responsible
 * for converting back to its own format.
 */

/**
 * Fields that are engine-internal and must be stripped from backup output.
 * These are storage-layer artifacts, not part of the application model.
 */
const INTERNAL_FIELDS: string[] = [
  '_id', // former MongoDB engine: ObjectId
  '__v', // former MongoDB engine: version key
  'userId', // former MongoDB engine: user scoping field
  'user_id' // user scoping column of the SQL engines (e.g. raw PostgreSQL audit rows)
];

/**
 * Engine-specific identifier fields that must be renamed to the canonical `id`.
 * The former MongoDB engine used `streamId` for streams and `profileId` for
 * profile entries; the engine-agnostic backup format uses `id` for all
 * entity types.
 */
const ID_RENAMES: Record<string, string> = { streamId: 'id', profileId: 'id' };

/**
 * Strip internal fields and normalize identifiers.
 * Returns a new object (the original is not mutated); null / undefined are
 * returned as given.
 *
 * Rules:
 * 1. Engine-specific ID fields (`streamId`, `profileId`) are renamed to `id`.
 * 2. If the document has `_id` but no `id` and no engine-specific ID field,
 *    `_id` is promoted to `id` (events, accesses of the former MongoDB engine).
 * 3. Internal fields (`_id`, `__v`, `userId`, `user_id`) are stripped.
 */
function sanitize (doc: Record<string, unknown> | null | undefined): Record<string, unknown> | null | undefined {
  if (doc == null) return doc;
  const clean: Record<string, unknown> = {};

  // Check if doc has an engine-specific ID field that should become `id`
  const renamedId = Object.keys(ID_RENAMES).find(f => doc[f] != null);

  // Promote _id to id only if no existing id and no engine-specific ID
  if (doc._id != null && doc.id == null && !renamedId) {
    const rawId = doc._id;
    clean.id = typeof rawId === 'object' && rawId.toString
      ? rawId.toString()
      : rawId;
  }

  for (const key of Object.keys(doc)) {
    if (INTERNAL_FIELDS.includes(key)) continue;
    if (ID_RENAMES[key]) {
      clean[ID_RENAMES[key]] = doc[key];
      continue;
    }
    clean[key] = doc[key];
  }
  return clean;
}

export { sanitize, INTERNAL_FIELDS };
