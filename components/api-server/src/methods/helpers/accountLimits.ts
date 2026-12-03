/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Size limits of stored fields (`limits.fields`, `limits.accesses`,
 * `limits.events`): `clientData`, `description` and `content` in bytes, the
 * permission entries of an access, the files attached to an event.
 *
 * Checked in the API method chains, on the value as the call sends it (before
 * any server stamp, encryption or integrity hash), so every transport (HTTP,
 * batch, socket.io, in-process calls) and every store meets the same limits.
 * Records the platform writes itself go to the storage directly and never pass
 * here.
 *
 * New writes only. An item larger than a limit stays readable and can be
 * updated as long as the update does not make the field larger (see
 * `capRefusal`). Two updates of one item running at once can each pass the
 * check and together pass a limit.
 */

import { factory as errors } from 'errors';
import type { AccountLimits } from 'business/src/limits/accountLimits.ts';
import { ACCOUNT_LIMIT_KEYS, readAccountLimits } from 'business/src/limits/accountLimits.ts';

type Refusal = ReturnType<typeof errors.invalidParametersFormat>;
type SizedField = 'content' | 'clientData' | 'description';

const FIELD_LIMIT: Readonly<Record<SizedField, 'maxContentBytes' | 'maxClientDataBytes' | 'maxDescriptionBytes'>> = Object.freeze({
  content: 'maxContentBytes',
  clientData: 'maxClientDataBytes',
  description: 'maxDescriptionBytes'
});

// --- measuring -------------------------------------------------------------- //

type Frame = { node: unknown[] | Record<string, unknown>; keys: string[] | null; next: number; written: number };

/** Whether `JSON.stringify` leaves the value out of an object (and writes `null` for it in an array). */
function isOmitted (value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/**
 * UTF-8 bytes of `JSON.stringify(value)`, walked without recursion and stopped
 * as soon as the running total passes `stopAfter` (the result is then some
 * number above `stopAfter`). A string longer than what is left is not
 * serialized: its UTF-8 form has at least one byte per UTF-16 unit.
 */
function measureJson (value: unknown, stopAfter: number): number {
  if (isOmitted(value)) return 0;
  let total = 0;
  const stack: Frame[] = [];
  const add = (v: unknown): void => {
    if (v !== null && typeof v === 'object' && typeof (v as { toJSON?: unknown }).toJSON !== 'function') {
      if (Array.isArray(v)) {
        total += 2 + Math.max(0, v.length - 1);
        stack.push({ node: v, keys: null, next: 0, written: 0 });
      } else {
        total += 2;
        stack.push({ node: v as Record<string, unknown>, keys: Object.keys(v), next: 0, written: 0 });
      }
    } else if (typeof v === 'string' && v.length > stopAfter - total) {
      total = stopAfter + 1;
    } else {
      total += Buffer.byteLength(JSON.stringify(v) ?? 'null');
    }
  };
  add(value);
  while (stack.length > 0 && total <= stopAfter) {
    const frame = stack[stack.length - 1];
    if (frame.keys == null) {
      const items = frame.node as unknown[];
      if (frame.next >= items.length) { stack.pop(); continue; }
      add(items[frame.next++]);
    } else {
      if (frame.next >= frame.keys.length) { stack.pop(); continue; }
      const key = frame.keys[frame.next++];
      const member = (frame.node as Record<string, unknown>)[key];
      if (isOmitted(member)) continue;
      // the quoted key, its colon, and the comma before it
      total += Buffer.byteLength(JSON.stringify(key)) + 1 + (frame.written++ > 0 ? 1 : 0);
      add(member);
    }
  }
  return total;
}

/** UTF-8 bytes of the JSON form of `value`. */
function jsonBytes (value: unknown): number {
  return measureJson(value, Infinity);
}

/** Whether the JSON form of `value` is larger than `cap` bytes; costs at most about `cap`. */
function jsonBytesOver (value: unknown, cap: number): boolean {
  return measureJson(value, cap) > cap;
}

/** `description` is measured as text, the other fields as JSON. */
function fieldBytes (field: SizedField, value: unknown): number {
  if (value == null) return 0;
  return (field === 'description' && typeof value === 'string') ? Buffer.byteLength(value) : jsonBytes(value);
}

function fieldOver (field: SizedField, value: unknown, cap: number): boolean {
  if (field === 'description' && typeof value === 'string') return value.length > cap || Buffer.byteLength(value) > cap;
  return jsonBytesOver(value, cap);
}

// --- the rules -------------------------------------------------------------- //

/**
 * Whether a write is refused: the result is over the cap (0 = no cap) and
 * larger than what is stored (0 on a creation). An item stored over the cap
 * can be kept as it is or made smaller, never larger.
 */
function capRefusal (cap: number, stored: number, result: number): boolean {
  return cap > 0 && result > cap && result > stored;
}

/**
 * The error for a field value `result` about to be stored in place of
 * `stored` (undefined on a creation); null when it is accepted. `name`: the
 * parameter it is sent in, when it is not the field itself.
 */
function fieldRefusal (limits: AccountLimits, field: SizedField, result: unknown, stored?: unknown, name: string = field): Refusal | null {
  const limit = FIELD_LIMIT[field];
  const cap = limits[limit];
  if (cap <= 0 || result == null || !fieldOver(field, result, cap)) return null;
  // over the cap: larger than what is stored? (measured no further than that)
  if (stored != null && !fieldOver(field, result, Math.max(cap, fieldBytes(field, stored)))) return null;
  return errors.invalidParametersFormat(
    `Invalid parameters: "${name}" is larger than the ${cap} bytes allowed (${ACCOUNT_LIMIT_KEYS[limit]}).`,
    { field: name, maxBytes: cap });
}

/** The error for the permission entries an access is about to hold; `stored`: how many it holds. */
function permissionsRefusal (limits: AccountLimits, sent: unknown, stored: unknown = null): Refusal | null {
  if (!Array.isArray(sent)) return null;
  const cap = limits.maxPermissions;
  if (!capRefusal(cap, Array.isArray(stored) ? stored.length : 0, sent.length)) return null;
  return errors.invalidParametersFormat(
    `Invalid parameters: an access may have at most ${cap} permissions (${ACCOUNT_LIMIT_KEYS.maxPermissions}).`,
    { field: 'permissions', maxItems: cap });
}

/** The error for adding `added` files to an event holding `stored` of them. */
function attachmentsRefusal (limits: AccountLimits, stored: number, added: number): Refusal | null {
  const cap = limits.maxAttachments;
  if (cap <= 0 || added <= 0 || stored + added <= cap) return null;
  return errors.invalidOperation(
    `An event may have at most ${cap} attachments (${ACCOUNT_LIMIT_KEYS.maxAttachments}).`,
    { maxAttachments: cap });
}

function isMap (value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * What a one-level merge of `update` into `stored` gives (the storage's update
 * of a JSON map): a null entry removes the key, a null update clears the map.
 */
function mergedMap (stored: unknown, update: unknown): unknown {
  if (!isMap(update)) return update;
  const merged: Record<string, unknown> = Object.assign(Object.create(null), isMap(stored) ? stored : null);
  for (const [key, value] of Object.entries(update)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

export { readAccountLimits, jsonBytes, jsonBytesOver, capRefusal, fieldRefusal, permissionsRefusal, attachmentsRefusal, mergedMap };
export type { AccountLimits };
