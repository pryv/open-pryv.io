/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Shared secrets: write guards on the reserved namespace.
 *
 * The items are ordinary events, which means the ordinary events API can reach
 * them. That must not be a way around the lifecycle: rewriting an item's content
 * would let a holder swap the payload or resurrect a spent secret, and deleting
 * one outright would erase the record of a hand-off that did happen.
 *
 * So: no updates at all, and a delete of a pending item is re-read as
 * "discard": the item stays as history with its secret scrubbed, exactly like
 * any other terminal transition. Once terminal, it is immutable (a second
 * delete removes it outright).
 */

import * as C from './constants.ts';
import { applyTransition, isPending } from './item.ts';
import type { ItemContent } from './item.ts';

type ErrorsFactory = {
  forbidden (msg?: string): Error & { data?: Record<string, unknown> };
  invalidOperation (msg?: string, data?: unknown): Error & { data?: Record<string, unknown> };
};
type EventLike = { id?: string; streamIds?: string[]; type?: string; content?: unknown };

function withId (err: Error & { data?: Record<string, unknown> }, id: string) {
  err.data = Object.assign({}, err.data, { id });
  return err;
}

function touchesNamespace (event: EventLike | null | undefined): boolean {
  return (event?.streamIds ?? []).some((id) => C.isSharedSecretStreamId(id));
}

/**
 * Refuse events.update on the namespace (also run by events.deleteAttachment:
 * an item's attachments cannot be removed either).
 *
 * Reads the event the update chain already loaded, so this costs no extra query.
 */
function createEventUpdateGuard (deps: { errors: ErrorsFactory }) {
  return function sharedSecretsUpdateGuard (
    context: { oldEvent?: EventLike; event?: EventLike; newEvent?: EventLike },
    params: unknown,
    result: unknown,
    next: (err?: unknown) => void
  ) {
    const target = context.oldEvent ?? context.event;
    if (touchesNamespace(target)) {
      return next(withId(
        deps.errors.forbidden('A shared secret cannot be modified.'),
        'shared-secret-immutable'));
    }
    // The RESULT of the update matters as much as its subject: moving an
    // ordinary event into the namespace AND stamping it with the reserved type
    // would mint a redeemable secret that never passed creation validation:
    // no TTL ceiling, no size cap, and no returnUrl scheme check, which is the
    // one that hands a javascript: URL to an unauthenticated third party.
    // Either half alone is refused too.
    const after = context.newEvent;
    if (touchesNamespace(after) || after?.type === C.EVENT_TYPE) {
      return next(withId(
        deps.errors.forbidden('An event cannot be turned into a shared secret.'),
        'shared-secret-reserved-type'));
    }
    next();
  };
}

/**
 * Delete of a namespace item:
 *  - pending → discard. Rewrites the in-flight event so the delete chain's own
 *    trashing step persists the discarded, scrubbed content (one write, integrity
 *    and notifications intact). The trashing update is a compare-and-set on
 *    "still untrashed" (see flagAsTrashed), so a delete racing a concurrent
 *    retrieve cannot overwrite a consume with a discard.
 *  - terminal → let the normal delete proceed. A consumed/discarded item is
 *    already trashed and its secret is gone, so the standard second-delete
 *    hard-removes the record: the owner's (or a personal token's) Art.17 purge
 *    path. Permission is enforced upstream (checkEventForDelete runs first), so
 *    a foreign access never reaches here.
 *
 * The status is NEVER rewritten backwards: a terminal item is deleted outright,
 * not turned back into `discarded`.
 */
function createEventDeleteGuard (deps: { errors: ErrorsFactory; now: () => number }) {
  return function sharedSecretsDeleteGuard (
    context: { oldEvent?: EventLike },
    params: unknown,
    result: unknown,
    next: (err?: unknown) => void
  ) {
    const target = context.oldEvent;
    if (!touchesNamespace(target)) return next();

    const content = target!.content as ItemContent;
    if (!isPending(content)) return next(); // terminal → hard delete, no rewrite

    target!.content = applyTransition(content, {
      status: C.STATUS_DISCARDED,
      info: C.INFO_DELETED,
      now: deps.now()
    });
    next();
  };
}

/**
 * Refuse hand-made events in the namespace, and shared-secret items outside it.
 *
 * Both halves matter. Writing INTO the namespace by hand would plant an item the
 * lifecycle guards never sanctioned; writing the item TYPE outside it would
 * plant a look-alike item in an ordinary stream, outside the guards and the
 * `secretSharing` opt-out. (Retrieval also refuses such an event, since it
 * checks the namespace, not the type alone; this guard keeps it from being
 * written at all.) The plugin's own writes go through the mall directly and
 * never reach this chain.
 */
function createEventCreateGuard (deps: { errors: ErrorsFactory }) {
  return function sharedSecretsEventCreateGuard (
    context: unknown,
    params: { streamIds?: unknown; streamId?: unknown; type?: unknown },
    result: unknown,
    next: (err?: unknown) => void
  ) {
    const streamIds: unknown[] = Array.isArray(params?.streamIds)
      ? params.streamIds
      : (params?.streamId != null ? [params.streamId] : []);
    const inNamespace = streamIds.some((id) => C.isSharedSecretStreamId(id));

    if (inNamespace) {
      return next(withId(
        deps.errors.forbidden('Shared secrets can only be created through their own endpoint.'),
        'shared-secret-reserved-stream'));
    }
    if (params?.type === C.EVENT_TYPE) {
      return next(withId(
        deps.errors.forbidden('The shared-secret event type is reserved.'),
        'shared-secret-reserved-type'));
    }
    next();
  };
}

/** Refuse hand-made stream creation anywhere in the namespace. */
function createStreamCreateGuard (deps: { errors: ErrorsFactory }) {
  return function sharedSecretsStreamCreateGuard (
    context: unknown,
    params: { id?: unknown; parentId?: unknown },
    result: unknown,
    next: (err?: unknown) => void
  ) {
    if (C.isSharedSecretStreamId(params?.id) || C.isSharedSecretStreamId(params?.parentId)) {
      return next(withId(
        deps.errors.invalidOperation('The shared-secrets namespace is managed by the server.'),
        'shared-secret-reserved-stream'));
    }
    next();
  };
}

/**
 * Refuse renaming or re-parenting the namespace's streams.
 *
 * Without this, an access holding a broad `manage` grant could move a victim's
 * substream OUT of the namespace, after which none of the namespace rules
 * apply to it any more, and its pending secrets read like ordinary events. The
 * root is protected for the same reason, personal tokens included: reparenting
 * it would expose every access's secrets at once.
 */
function createStreamUpdateGuard (deps: { errors: ErrorsFactory }) {
  return function sharedSecretsStreamUpdateGuard (
    context: unknown,
    params: { id?: unknown; update?: { parentId?: unknown } },
    result: unknown,
    next: (err?: unknown) => void
  ) {
    if (C.isSharedSecretStreamId(params?.id) ||
        C.isSharedSecretStreamId(params?.update?.parentId)) {
      return next(withId(
        deps.errors.invalidOperation('The shared-secrets namespace is managed by the server.'),
        'shared-secret-reserved-stream'));
    }
    next();
  };
}

/** Refuse deletion of the namespace's streams, including by a personal token. */
function createStreamDeleteGuard (deps: { errors: ErrorsFactory }) {
  return function sharedSecretsStreamDeleteGuard (
    context: unknown,
    params: { id?: unknown },
    result: unknown,
    next: (err?: unknown) => void
  ) {
    if (C.isSharedSecretStreamId(params?.id)) {
      return next(withId(
        deps.errors.invalidOperation('The shared-secrets namespace is managed by the server.'),
        'shared-secret-reserved-stream'));
    }
    next();
  };
}

type StreamNode = { id?: string; children?: StreamNode[] };
type AccessLike = { id: string; isPersonal (): boolean };

/**
 * Drop shared-secret substreams the access does not own, at any depth.
 *
 * The streams listing filters by a static excluded-ids list built from stored
 * permissions, which cannot express "your own substream only", so without this
 * an app could enumerate the namespace root and learn which other accesses have
 * secrets outstanding. Personal tokens see everything, as everywhere else.
 * Without a known access (none loaded), no substream is the caller's: they
 * are all dropped.
 */
function filterVisibleStreams<T extends StreamNode> (streams: T[], access: AccessLike | null | undefined): T[] {
  if (access != null && access.isPersonal()) return streams;
  const ownStream = access == null ? null : C.streamIdForAccess(access.id);
  return streams
    .filter((s) => !C.isSharedSecretStreamId(s.id) || s.id === ownStream || s.id === C.NS)
    .map((s) => (Array.isArray(s.children)
      ? Object.assign({}, s, { children: filterVisibleStreams(s.children, access) })
      : s));
}

/**
 * The form of a namespace item an events read returns, to every reader
 * (personal tokens included): without the secret, without the signature value
 * (for a `secret` signature, the passphrase in clear) and without the key hash
 * (it would let a reader test a guess of the key offline). Status, history,
 * title, onConsumed, the signature type, ids and times stay readable. The
 * retrieve call is the only way to the secret. Returns the event unchanged when
 * it is not a namespace item; never mutates its argument (a store row may be
 * cached). The `integrity` is removed as for any event whose structure a read
 * modifies: the stored one covers the withheld fields (a commitment to them)
 * and would not verify against the returned form.
 */
function redactForRead<T extends EventLike> (event: T): T {
  if (event == null || typeof event !== 'object' || !touchesNamespace(event)) return event;
  const { integrity: _integrity, ...rest } = event as T & { integrity?: unknown };
  const content = event.content;
  if (content == null || typeof content !== 'object' || Array.isArray(content)) return rest as T;
  const redacted: Record<string, unknown> = { ...(content as Record<string, unknown>) };
  delete redacted.secret;
  delete redacted.keyHash;
  const signature = redacted.signature as { type?: unknown } | null | undefined;
  if (signature != null && typeof signature === 'object') redacted.signature = { type: signature.type };
  return { ...rest, content: redacted } as T;
}

// The content an events read of an item returns (see redactForRead): the only
// paths a `content` condition may test on a query that can reach items. A
// condition on any other path (the secret, the signature value, the key hash,
// the whole content) would be answered on the stored row: listed or not, one
// guess per call, the value would come out without a retrieval.
const READABLE_CONTENT_ROOTS: ReadonlySet<string> = new Set(['status', 'title', 'statusHistory', 'onConsumed']);

/** Whether a `content` condition path (segments; null for the whole content) tests readable metadata only. */
function isReadableItemPath (path: string[] | null | undefined): boolean {
  if (!Array.isArray(path) || path.length === 0) return false;
  if (READABLE_CONTENT_ROOTS.has(path[0])) return true;
  return path.length === 2 && path[0] === 'signature' && path[1] === 'type';
}

/** Whether an expanded stream query (`any` and the `any` of its `and` clauses) includes a namespace stream. */
function streamQueriesReachNamespace (queries: Array<{ any?: unknown; and?: unknown }> | null | undefined): boolean {
  const includes = (ids: unknown): boolean => Array.isArray(ids) && ids.some((id) => C.isSharedSecretStreamId(id));
  for (const q of queries ?? []) {
    if (includes(q?.any)) return true;
    if (Array.isArray(q?.and) && (q.and as Array<{ any?: unknown }>).some((sub) => includes(sub?.any))) return true;
  }
  return false;
}

/**
 * The refusal of a read whose stream query can reach shared-secret items and
 * whose `content` conditions test anything but readable metadata; null when
 * the read may run. Decided from the query alone (never from stored data), so
 * the refusal itself tells nothing about an item.
 */
function contentQueryRefusal (
  queries: Array<{ any?: unknown; and?: unknown }> | null | undefined,
  contentConditions: Array<{ path?: string[] | null }> | null | undefined,
  errors: ErrorsFactory
): (Error & { data?: Record<string, unknown> }) | null {
  if (!Array.isArray(contentConditions) || contentConditions.length === 0) return null;
  if (!streamQueriesReachNamespace(queries)) return null;
  const withheld = contentConditions.find((c) => !isReadableItemPath(c?.path));
  if (withheld == null) return null;
  return withId(errors.invalidOperation(
    'A content condition on shared-secret items may only test status, title, statusHistory, onConsumed or signature.type.'),
  'shared-secret-content-query');
}

export {
  redactForRead,
  isReadableItemPath,
  streamQueriesReachNamespace,
  contentQueryRefusal,
  filterVisibleStreams,
  createEventCreateGuard,
  createEventUpdateGuard,
  createEventDeleteGuard,
  createStreamCreateGuard,
  createStreamUpdateGuard,
  createStreamDeleteGuard,
  touchesNamespace
};
