/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account-delegation plugin: the credentials its records keep, sealed at
 * rest.
 *
 * Two record kinds hold a credential in their content: the anchor its
 * `notifyApiEndpoint` (a token on the delegate's account, for the teardown
 * notice), the mirror its `controlApiEndpoint` (a token on the controlled
 * account, which mints delegate tokens) and, during the invite, its
 * `capabilityUrl` (the invite capability). Each is stored as one sealed
 * string (`sealed:<kid>.<envelope>`), bound to the account, the record and the
 * field: a value copied to another record, field or account does not open.
 * The store seals at its write points and opens at its read points
 * (`store.ts`); every other module of the plugin sees clear values.
 *
 * The seal is the core's token protection (`sealSecret` / `openSecret`), set
 * once per process by the host (`configureRecordSeal`). Without it a write
 * carrying one of these fields throws and writes nothing, and a sealed value
 * reads absent.
 */

import { getLogger } from '@pryv/boiler';
import { isSealedValue } from 'storages/interfaces/_shared/tokenProtection.ts';
import * as C from './constants.ts';

/** Seals and opens one string under a context; `open` throws when it does not open. */
type RecordSeal = {
  seal: (context: string, value: string) => string;
  open: (context: string, stored: string) => string;
};

/** The credential fields of each record kind, by event type. */
const ANCHOR_SEALED_FIELDS: readonly string[] = Object.freeze(['notifyApiEndpoint']);
const MIRROR_SEALED_FIELDS: readonly string[] = Object.freeze(['controlApiEndpoint', 'capabilityUrl']);

let recordSeal: RecordSeal | null = null;

/** Set by the host once, at start (the core's token protection); `null` unsets it. */
function configureRecordSeal (seal: RecordSeal | null): void {
  recordSeal = seal;
}

/** The configured seal; throws when none is (the operator passes). */
function requireRecordSeal (): RecordSeal {
  if (recordSeal == null) throw new Error('delegation: no record seal is configured');
  return recordSeal;
}

function requireNonEmpty (value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('delegation record seal: the ' + what + ' is required');
  }
  return value;
}

/** The envelope context of a field: bound to the account, the record and the field. */
function recordFieldContext (userId: string, eventId: string, field: string): string {
  return 'delegation-record:' + requireNonEmpty(userId, 'user id') + ':' + requireNonEmpty(eventId, 'event id') + ':' +
    requireNonEmpty(field, 'field');
}

/** The credential fields of a record of `type` (none for any other type). */
function sealedFieldsOf (type: unknown): readonly string[] {
  if (type === C.ET_ANCHOR) return ANCHOR_SEALED_FIELDS;
  if (type === C.ET_MIRROR) return MIRROR_SEALED_FIELDS;
  return [];
}

/** The fields of `fields` that `content` holds as a clear string (a record of an earlier release). */
function clearFieldsOf (content: unknown, fields: readonly string[]): string[] {
  if (content == null || typeof content !== 'object') return [];
  const c = content as Record<string, unknown>;
  return fields.filter((f) => typeof c[f] === 'string' && !isSealedValue(c[f]));
}

/**
 * Stored `content` (a record as read at write time) with every field of
 * `fields` held as a clear string sealed; `undefined` / `null` and values
 * already sealed are left. What a caller hands in goes through
 * `sealedIncoming` instead. Throws, before
 * anything is written, when a field must be sealed and no seal is configured.
 * Never mutates `content`; returns it as is when nothing changes.
 */
function sealedContent<T extends object> (userId: string, eventId: string | undefined, content: T, fields: readonly string[]): T {
  const clear = clearFieldsOf(content, fields);
  if (clear.length === 0) return content;
  const s = recordSeal;
  if (s == null) throw new Error('delegation: no record seal is configured, the record is not written');
  const id = requireNonEmpty(eventId, 'event id');
  const out: Record<string, unknown> = Object.assign({}, content as Record<string, unknown>);
  for (const f of clear) out[f] = s.seal(recordFieldContext(userId, id, f), out[f] as string);
  return out as T;
}

/**
 * `content` handed in by a caller (a record created, a patch), with every
 * string of `fields` sealed, a `sealed:`-looking one included: such a value
 * comes from a peer or a client, never from storage, and is kept as the
 * string given (it reads back as that string). `undefined` / `null` are left.
 * Throws, before anything is written, when there is a field to seal and no
 * seal is configured. Never mutates `content`.
 */
function sealedIncoming<T extends object> (userId: string, eventId: string | undefined, content: T, fields: readonly string[]): T {
  if (content == null || typeof content !== 'object') return content;
  const c = content as Record<string, unknown>;
  const toSeal = fields.filter((f) => typeof c[f] === 'string');
  if (toSeal.length === 0) return content;
  const s = recordSeal;
  if (s == null) throw new Error('delegation: no record seal is configured, the record is not written');
  const id = requireNonEmpty(eventId, 'event id');
  const out: Record<string, unknown> = Object.assign({}, c);
  for (const f of toSeal) out[f] = s.seal(recordFieldContext(userId, id, f), c[f] as string);
  return out as T;
}

/** Records whose unreadable field was logged by this process (once each, bounded). */
const unreadableLogged = new Set<string>();
function logUnreadableOnce (userId: string, eventId: string, field: string, reason: string): void {
  const key = JSON.stringify([userId, eventId, field]);
  if (unreadableLogged.has(key)) return;
  if (unreadableLogged.size >= 10000) unreadableLogged.clear();
  unreadableLogged.add(key);
  try {
    getLogger('delegation:record-seal').error('delegation record ' + JSON.stringify(eventId) + ' of user ' +
      JSON.stringify(userId) + ': its ' + field + ' is unreadable, returned without it (' + reason + ')');
  } catch (_e) { /* logger not initialised (unit context) */ }
}

/**
 * `content` with its sealed fields opened. A clear string (a record of an
 * earlier release) is returned as it is and named in `clear`; a sealed value
 * that does not open (tampered, copied, under another key, no seal
 * configured) is left out, logged once per record and field (ids only).
 * Never throws for a value.
 */
function openedContent<T extends object> (userId: string, eventId: string | undefined, content: T, fields: readonly string[]): { content: T; clear: string[] } {
  if (content == null || typeof content !== 'object') return { content, clear: [] };
  const c = content as Record<string, unknown>;
  const clear = clearFieldsOf(content, fields);
  const sealed = fields.filter((f) => isSealedValue(c[f]));
  if (sealed.length === 0) return { content, clear };
  const out: Record<string, unknown> = Object.assign({}, c);
  for (const f of sealed) {
    try {
      if (recordSeal == null) throw new Error('no record seal is configured');
      out[f] = recordSeal.open(recordFieldContext(userId, requireNonEmpty(eventId, 'event id'), f), c[f] as string);
    } catch (err) {
      delete out[f];
      logUnreadableOnce(userId, String(eventId), f, (err as Error).message);
    }
  }
  return { content: out as T, clear };
}

export type { RecordSeal };
export {
  ANCHOR_SEALED_FIELDS,
  MIRROR_SEALED_FIELDS,
  configureRecordSeal,
  requireRecordSeal,
  recordFieldContext,
  sealedFieldsOf,
  clearFieldsOf,
  sealedContent,
  sealedIncoming,
  openedContent,
};
