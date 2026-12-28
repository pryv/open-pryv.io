/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Event ids a caller can compute. Most event ids are random, so answering a
 * read or a write by id with `forbidden` (403) for an event the caller cannot
 * read tells nothing. Some ids are derived by a plugin from known inputs (the
 * CMC relationship record: the scope stream, the counterparty's user name and
 * host): there a 403 would tell that the event exists, for instance that the
 * account has a relationship with a given person. A by-id path (events.getOne,
 * events.update, events.delete, the attachment reads and deletes, previews,
 * series) answers such an id, when the caller cannot read the stored event,
 * exactly as it answers an id that holds nothing: `unknown-resource` (404).
 *
 * One table, built at load time from the prefixes the plugins export (a
 * static import, like the hidden regions): every process that judges a read
 * holds the same list.
 */
import {
  DERIVED_EVENT_ID_PREFIXES as CMC_DERIVED_EVENT_ID_PREFIXES,
  isCmcStreamId,
  isAppNestedPluginStream as isCmcChannelStreamId,
  canonicalLocalStreamId,
} from 'cmc/src/constants.ts';

const COMPUTABLE_EVENT_ID_PREFIXES: readonly string[] = Object.freeze([
  ...CMC_DERIVED_EVENT_ID_PREFIXES,
]);

/** Whether an event id is one a caller can compute (not drawn at random). */
function isComputableEventId (id: unknown): boolean {
  if (typeof id !== 'string') return false;
  return COMPUTABLE_EVENT_ID_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/**
 * Stream ids a caller can compute, for the same reason: the CMC channels of a
 * relationship, `<scope>:chats:<counterparty-slug>` and
 * `<scope>:collectors:<counterparty-slug>`, and their parents `<scope>:chats`
 * and `<scope>:collectors` (local store, any spelling). A call naming such a
 * stream by an access that cannot read it answers exactly as for an absent
 * stream. The plugin creates each of them under the stream its id names as
 * parent and no one may move it, so its place in the tree is known from the
 * id alone (`computableStreamParentId`): a permission is judged the same on
 * such a stream whether it exists or not.
 */
function isComputableStreamId (id: unknown): boolean {
  if (typeof id !== 'string') return false;
  return isCmcStreamId(id) && isCmcChannelStreamId(id);
}

/** The parent of a computable stream (canonical local id), from the id alone; null for any other id. */
function computableStreamParentId (id: unknown): string | null {
  if (!isComputableStreamId(id)) return null;
  const canonical = canonicalLocalStreamId(id) as string;
  const cut = canonical.lastIndexOf(':');
  return cut > 0 ? canonical.slice(0, cut) : null;
}

export { isComputableEventId, COMPUTABLE_EVENT_ID_PREFIXES, isComputableStreamId, computableStreamParentId };
