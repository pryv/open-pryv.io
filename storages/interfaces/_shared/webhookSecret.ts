/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The signing secret of a webhook at rest: sealed with the access-token
 * protection (`sealSecret`, bound to the user). The item above the engine
 * carries the clear secret (the service signs with it; create and rotation
 * return it once). A stored value that does not open reads as `secret: null`
 * with the webhook `inactive` and `secretUnreadable: true`: the webhook refuses
 * every call while the marker is set, so nothing goes out unsigned even after
 * an API reactivation. Neither the state nor the marker is written: once the
 * secret is rotated (or the key restored) the webhook reads active again.
 */

/** Drop the read-time marker from an item about to be stored. */
import type { TokenProtection } from './tokenProtection.ts';
import { isSealedValue } from './tokenProtection.ts';

export function withoutReadMarker<T extends object> (item: T): T {
  if (item == null || !Object.prototype.hasOwnProperty.call(item, 'secretUnreadable')) return item;
  const out = Object.assign({}, item) as Record<string, unknown>;
  delete out.secretUnreadable;
  return out as T;
}

/** The sealing context of a webhook secret. */
export function webhookSecretContext (userId: string): string {
  return 'webhook-secret:' + userId;
}

/** The stored form of a written secret: every string is sealed (a value from above is never a stored form). */
export function sealWebhookSecret (tp: TokenProtection, userId: string, secret: unknown): unknown {
  if (typeof secret !== 'string') return secret;
  return tp.sealSecret(webhookSecretContext(userId), secret);
}

/** Webhooks whose unreadable secret was logged by this process (once each, bounded). */
const unreadableLogged = new Set<string>();

/**
 * The item of a stored webhook with its secret opened: a clear one (not
 * converted yet) as stored; a sealed one that does not open gives
 * `secret: null`, `state: 'inactive'` and one error line (ids only).
 */
export function withOpenedWebhookSecret<T extends { id?: unknown; secret?: unknown; state?: unknown }> (
  tp: TokenProtection, userId: unknown, item: T, logger: { error: (msg: string) => void }
): T {
  if (item == null || !isSealedValue(item.secret)) return item;
  const out = Object.assign({}, item);
  try {
    if (typeof userId !== 'string') throw new Error('the row has no user id');
    out.secret = tp.openSecret(webhookSecretContext(userId), item.secret as string);
  } catch (err) {
    out.secret = null;
    out.state = 'inactive';
    // What keeps it from calling unsigned, whatever its state becomes (never stored).
    (out as Record<string, unknown>).secretUnreadable = true;
    const key = JSON.stringify([userId, item.id]);
    if (!unreadableLogged.has(key)) {
      if (unreadableLogged.size >= 10000) unreadableLogged.clear();
      unreadableLogged.add(key);
      logger.error('webhook ' + JSON.stringify(item.id) + ' of user ' + JSON.stringify(userId) +
        ': stored signing secret unreadable, the webhook reads inactive until its secret is rotated (' + (err as Error).message + ')');
    }
  }
  return out;
}

/** A query cannot test a sealed secret. */
export function refuseWebhookSecretCondition (query: Record<string, unknown> | null | undefined): void {
  if (query == null) return;
  const clauses = [query, ...(Array.isArray(query.$or) ? query.$or as Array<Record<string, unknown>> : [])];
  for (const c of clauses) {
    if (c != null && Object.prototype.hasOwnProperty.call(c, 'secret')) {
      throw new TypeError('webhooks: the signing secret is stored sealed, a query cannot test it');
    }
  }
}
