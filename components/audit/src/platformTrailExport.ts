/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { createHash } from 'node:crypto';

/**
 * The export of a core's platform trail (`bin/admin.js audit export`): one
 * JSON Lines file, oldest record first, and its manifest beside it.
 *
 * - A line is one record as the trail's readers return it (`id`, `time`,
 *   `streamIds`, `content`...), top-level keys in a fixed order and nested keys
 *   sorted, so that two exports of the same records are the same bytes, on
 *   either audit engine. Order: `time`, then `id` (records sharing a time).
 * - Range: `fromTime` inclusive, `toTime` exclusive (seconds): consecutive
 *   exports, each starting at the previous one's `toTime`, tile the trail.
 * - Files: mode 0600 (the records name accounts and administrators, and keep
 *   IP addresses of opted-in public calls); the data file is written under a
 *   temporary name and renamed once complete, the manifest last: a manifest
 *   on disk means a complete export. An existing file is never overwritten.
 * - Manifest: format, core, server version, range, count, first and last
 *   record, the SHA-256 of the data file, the ids of the keys that made the
 *   account-name hashes in it; `signature`, `keyId` and `chain` are reserved
 *   (null) for a signed chain of the trail.
 */

export const EXPORT_FORMAT = 'pryv-platform-trail-export/1';
export const MANIFEST_SUFFIX = '.manifest.json';

/** Top-level keys of a line, in this order; any other key follows, sorted. */
const LINE_KEYS = ['id', 'time', 'endTime', 'type', 'streamIds', 'content', 'description', 'clientData', 'attachments',
  'integrity', 'trashed', 'deleted', 'headId', 'created', 'createdBy', 'modified', 'modifiedBy'];

export type TrailRecord = Record<string, unknown> & { id?: string; time?: number };
export type ExportBoundary = { time: number; id: string };
export type ExportManifest = {
  format: string;
  coreId: string;
  serverVersion: string | null;
  createdAt: number;
  fromTime: number | null;
  toTime: number;
  count: number;
  first: ExportBoundary | null;
  last: ExportBoundary | null;
  sha256: string;
  hashKeyIds: string[];
  signature: null;
  keyId: null;
  chain: null;
};

/** A value with the keys of every object sorted (arrays keep their order). */
function sortedKeys (value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value == null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = sortedKeys((value as Record<string, unknown>)[key]);
  return out;
}

/** The line of a record (no line break): its canonical JSON. */
export function exportLine (record: TrailRecord): string {
  const out: Record<string, unknown> = {};
  for (const key of LINE_KEYS) if (record[key] !== undefined) out[key] = sortedKeys(record[key]);
  for (const key of Object.keys(record).filter((k) => !LINE_KEYS.includes(k)).sort()) {
    if (record[key] !== undefined) out[key] = sortedKeys(record[key]);
  }
  return JSON.stringify(out);
}

/** The values of `hashKeyId` fields in a record (the keys of its account-name hashes). */
function collectHashKeyIds (value: unknown, into: Set<string>, depth = 0): void {
  if (value == null || typeof value !== 'object' || depth > 8) return;
  if (Array.isArray(value)) {
    for (const v of value) collectHashKeyIds(v, into, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'hashKeyId' && typeof v === 'string') into.add(v);
    else collectHashKeyIds(v, into, depth + 1);
  }
}

/** Why `out` cannot be written (a message), or null: neither the file nor its manifest may exist. */
export function exportTargetProblem (out: string): string | null {
  for (const p of [out, out + MANIFEST_SUFFIX]) {
    if (nodeFs.existsSync(p)) return `${p} exists: an export never overwrites a file`;
  }
  const dir = nodePath.dirname(nodePath.resolve(out));
  if (!nodeFs.existsSync(dir)) return `the directory ${dir} does not exist`;
  return null;
}

/**
 * Writes the records of `records` (ascending `time`, as a store returns them;
 * records sharing a time are reordered by id here) with `fromTime <= time <
 * toTime` to `out`, then the manifest. Returns the manifest.
 */
export async function writeTrailExport (records: AsyncIterable<TrailRecord>, opts: { out: string; fromTime: number | null; toTime: number; coreId: string; serverVersion: string | null; createdAt: number }): Promise<ExportManifest> {
  const problem = exportTargetProblem(opts.out);
  if (problem != null) throw new Error(problem);
  const out = nodePath.resolve(opts.out);
  const partial = out + '.partial-' + process.pid;
  const fd = nodeFs.openSync(partial, 'wx', 0o600);
  const hash = createHash('sha256');
  const keyIds = new Set<string>();
  let count = 0;
  let first: ExportBoundary | null = null;
  let last: ExportBoundary | null = null;
  let pending: TrailRecord[] = [];
  const flush = (): void => {
    pending.sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    for (const record of pending) {
      const line = exportLine(record) + '\n';
      nodeFs.writeSync(fd, line);
      hash.update(line);
      collectHashKeyIds(record.content, keyIds);
      const at = { time: record.time as number, id: String(record.id) };
      if (first == null) first = at;
      last = at;
      count++;
    }
    pending = [];
  };
  try {
    for await (const record of records) {
      const time = record.time;
      if (typeof time !== 'number') continue;
      if ((opts.fromTime != null && time < opts.fromTime) || time >= opts.toTime) continue;
      if (pending.length > 0 && pending[0].time !== time) flush();
      pending.push(record);
    }
    flush();
    nodeFs.fsyncSync(fd);
  } catch (err) {
    nodeFs.closeSync(fd);
    nodeFs.rmSync(partial, { force: true });
    throw err;
  }
  nodeFs.closeSync(fd);
  if (nodeFs.existsSync(out)) {
    nodeFs.rmSync(partial, { force: true });
    throw new Error(`${out} appeared during the export: not overwritten`);
  }
  nodeFs.renameSync(partial, out);
  const manifest: ExportManifest = {
    format: EXPORT_FORMAT,
    coreId: opts.coreId,
    serverVersion: opts.serverVersion,
    createdAt: opts.createdAt,
    fromTime: opts.fromTime,
    toTime: opts.toTime,
    count,
    first,
    last,
    sha256: hash.digest('hex'),
    hashKeyIds: [...keyIds].sort(),
    signature: null,
    keyId: null,
    chain: null
  };
  const manifestPath = out + MANIFEST_SUFFIX;
  const manifestPartial = manifestPath + '.partial-' + process.pid;
  nodeFs.writeFileSync(manifestPartial, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  nodeFs.renameSync(manifestPartial, manifestPath);
  return manifest;
}
