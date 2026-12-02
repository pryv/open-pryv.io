/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account-delegation plugin: the operator passes over the credentials the
 * records keep (see `recordSeal.ts`), run by `bin/access-tokens.js`. One walk
 * over the anchors and mirrors of the given accounts, as stored (not opened),
 * in one of four modes:
 *
 *   seal    the values still in clear (records of an earlier release) sealed
 *   count   the values per stored form (clear, sealed under the configured
 *           key, under other keys), and the records with a history version
 *           holding a clear value
 *   open    rollback aid: the sealed values written back in clear
 *   rekey   the values sealed under a previous key sealed under the
 *           configured one
 *
 * Every write is a merge on the record as stored at write time, without a
 * history version and without touching `modified`. Idempotent. A value that
 * does not open is left as stored and listed (ids and field only).
 *
 * Pure module: the mall and the account ids are given.
 */

import { isSealedValue, SEALED_PREFIX } from 'storages/interfaces/_shared/tokenProtection.ts';
import { readAllStored, convertRecord } from './store.ts';
import type { MallLike, EventLike } from './store.ts';
import { sealedFieldsOf, clearFieldsOf, recordFieldContext, requireRecordSeal } from './recordSeal.ts';

type Listed = Array<{ userId: string; id: string; field: string }>;
type FormCounts = {
  clear: number;
  sealedCurrentKey: number;
  sealedOtherKeys: Record<string, number>;
  historyClear: number;
  failedAccounts: Array<{ userId: string; error: string }>;
};
/** A previous key: recognises its sealed values and opens them. */
type PreviousKey = { ownsSealed: (stored: string) => boolean; openSecret: (context: string, stored: string) => string };
type WalkOptions = { onProgress?: (accountsDone: number) => void };
/** Accounts a pass could not process. */
type FailedAccounts = Array<{ userId: string; error: string }>;

const WRITE_OPTS = { skipVersioning: true };
const PROGRESS_EVERY = 1000;

/**
 * Visit every anchor and mirror of `userIds`, as stored. An account whose
 * records cannot be read or written does not stop the walk: it is listed in
 * the result (user id and error message, never a value) and the walk goes on.
 */
async function eachRecord (mall: MallLike, userIds: string[], visit: (userId: string, event: EventLike) => Promise<void>, opts: WalkOptions = {}): Promise<FailedAccounts> {
  let done = 0;
  const failed: FailedAccounts = [];
  for (const userId of userIds) {
    try {
      const anchors = await readAllStored('anchor', mall, userId);
      const mirrors = await readAllStored('mirror', mall, userId);
      for (const event of [...anchors.events, ...mirrors.events]) {
        if (event?.id != null) await visit(userId, event);
      }
      if (anchors.truncated || mirrors.truncated) failed.push({ userId, error: 'too many delegation records: not all were visited' });
    } catch (err) {
      failed.push({ userId, error: String((err as Error)?.message ?? err) });
    }
    done++;
    if (opts.onProgress != null && done % PROGRESS_EVERY === 0) opts.onProgress(done);
  }
  return failed;
}

/** The key id of a sealed value (`sealed:<kid>.<envelope>`). */
function keyIdOf (stored: string): string {
  const rest = stored.slice(SEALED_PREFIX.length);
  const dot = rest.indexOf('.');
  return dot === -1 ? rest : rest.slice(0, dot);
}

/** Seal the values still in clear; returns the number of records written. */
async function sealRecords (mall: MallLike, userIds: string[], opts?: WalkOptions): Promise<{ records: number; failed: FailedAccounts }> {
  let records = 0;
  const failed = await eachRecord(mall, userIds, async (userId, event) => {
    if (clearFieldsOf(event.content, sealedFieldsOf(event.type)).length === 0) return;
    if (await convertRecord(mall, userId, event.id)) records++;
  }, opts);
  return { records, failed };
}

/** Read-only: the values per stored form; `kid` is the configured key's id. */
async function countRecords (mall: MallLike, userIds: string[], kid: string, opts?: WalkOptions): Promise<FormCounts> {
  const counts: FormCounts = { clear: 0, sealedCurrentKey: 0, sealedOtherKeys: {}, historyClear: 0, failedAccounts: [] };
  counts.failedAccounts = await eachRecord(mall, userIds, async (userId, event) => {
    const fields = sealedFieldsOf(event.type);
    const content = (event.content || {}) as Record<string, unknown>;
    for (const f of fields) {
      const v = content[f];
      if (typeof v !== 'string') continue;
      if (!isSealedValue(v)) { counts.clear++; continue; }
      const k = keyIdOf(v);
      if (k === kid) counts.sealedCurrentKey++;
      else counts.sealedOtherKeys[k] = (counts.sealedOtherKeys[k] ?? 0) + 1;
    }
    if (mall.events.getHistory != null) {
      const versions = await mall.events.getHistory(userId, event.id as string);
      if ((versions || []).some((v) => clearFieldsOf(v?.content, fields).length > 0)) counts.historyClear++;
    }
  }, opts);
  return counts;
}

/**
 * Rollback aid: the sealed values written back in clear. A value that does
 * not open under the configured key is left sealed and listed.
 */
async function openRecords (mall: MallLike, userIds: string[], opts?: WalkOptions): Promise<{ records: number; unreadable: Listed; failed: FailedAccounts }> {
  const seal = requireRecordSeal();
  let records = 0;
  const unreadable: Listed = [];
  const failed = await eachRecord(mall, userIds, async (userId, event) => {
    const eventId = event.id as string;
    let left: Listed = [];
    const written = await mall.events.updateWithMerge(userId, eventId, (stored) => {
      left = [];
      const content: Record<string, unknown> = { ...(stored.content || {}) };
      let changed = false;
      for (const f of sealedFieldsOf(stored.type)) {
        const v = content[f];
        if (!isSealedValue(v)) continue;
        try {
          content[f] = seal.open(recordFieldContext(userId, eventId, f), v);
          changed = true;
        } catch (_e) {
          left.push({ userId, id: eventId, field: f });
        }
      }
      return changed ? { ...stored, content } : null;
    }, undefined, WRITE_OPTS);
    if (written != null) records++;
    unreadable.push(...left);
  }, opts);
  return { records, unreadable, failed };
}

/**
 * Re-seal under the configured key the values sealed under one of
 * `previous`. A value that does not open under its previous key is left and
 * listed; one under a key not given is skipped and counted.
 */
async function rekeyRecords (mall: MallLike, userIds: string[], previous: PreviousKey[], current: { ownsSealed: (stored: string) => boolean }, opts?: WalkOptions): Promise<{ records: number; skipped: number; unreadable: Listed; failed: FailedAccounts }> {
  const seal = requireRecordSeal();
  let records = 0;
  let skipped = 0;
  const unreadable: Listed = [];
  const failed = await eachRecord(mall, userIds, async (userId, event) => {
    const eventId = event.id as string;
    let left: Listed = [];
    let notGiven = 0;
    const written = await mall.events.updateWithMerge(userId, eventId, (stored) => {
      left = [];
      notGiven = 0;
      const content: Record<string, unknown> = { ...(stored.content || {}) };
      let changed = false;
      for (const f of sealedFieldsOf(stored.type)) {
        const v = content[f];
        if (!isSealedValue(v) || current.ownsSealed(v)) continue;
        const from = previous.find((p) => p.ownsSealed(v));
        if (from == null) { notGiven++; continue; }
        const context = recordFieldContext(userId, eventId, f);
        let clear: string;
        try {
          clear = from.openSecret(context, v);
        } catch (_e) {
          left.push({ userId, id: eventId, field: f });
          continue;
        }
        content[f] = seal.seal(context, clear);
        changed = true;
      }
      return changed ? { ...stored, content } : null;
    }, undefined, WRITE_OPTS);
    if (written != null) records++;
    skipped += notGiven;
    unreadable.push(...left);
  }, opts);
  return { records, skipped, unreadable, failed };
}

export type { FormCounts, PreviousKey, FailedAccounts };
export { sealRecords, countRecords, openRecords, rekeyRecords };
