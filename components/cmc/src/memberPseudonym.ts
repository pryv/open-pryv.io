/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin, group accounts: what a member's chat reply discloses to the
 * counterparty (`sentBy`), and the member pseudonym.
 *
 * A group account chooses, in its account setting `cmcGroup.memberAttribution`
 * (read through the host's `memberAttributionOf`), what the patient's copy of
 * a member's reply carries:
 *   - `member` (default): the member's account, `{ username, host }`;
 *   - `pseudonym`: `{ pseudonym }`, a stable id of the member within the group;
 *   - `none`: nothing.
 * The group's own copy always keeps the member's account, with `disclosure`
 * recording the mode the message was written under; delivery follows that
 * record, never the live setting, so a later change of mode is not retroactive.
 *
 * The pseudonym is `mp_` + the first 16 bytes (base64url) of
 * HMAC-SHA256(groupKey, 'cmc-member-pseudonym-v1\n' + lower(username) + '\n' + slugifyHost(host)).
 * The group key is 32 random bytes, created at the group's first pseudonymous
 * reply and kept as one event of type `cmc-internal/pseudonym-key-cmc` in the
 * hidden stream `:_cmc:_internal:members`, at a fixed id no client can create
 * (events.create accepts cuid-shaped ids only). A create on a taken id fails,
 * so two workers racing converge on one key (the loser reads the winner's).
 * The same member gets the same pseudonym across memberships and patients of
 * one group; pseudonyms of two groups are unrelated (two keys).
 */

import { createHmac, randomBytes } from 'node:crypto';
import * as C from './constants.ts';
import * as provisioning from './provisioning.ts';
import { ensureLedgerStream } from './memberLedger.ts';
import { slugifyHost } from './slug.ts';
import type { CmcLogger, MallEventsLike, MallStreamsLike } from './_types.ts';

type MemberAttribution = 'member' | 'pseudonym' | 'none';
type Identity = { username: string; host: string };
type PseudonymMall = { events: MallEventsLike; streams?: MallStreamsLike };

const MEMBER_ATTRIBUTIONS: readonly MemberAttribution[] = Object.freeze(['member', 'pseudonym', 'none']);
const DEFAULT_MEMBER_ATTRIBUTION: MemberAttribution = 'member';
// What the group's copy records for a mode that is not `member`.
const DISCLOSURE_PSEUDONYM = 'pseudonym';
const DISCLOSURE_NONE = 'none';

// Not a shape events.create accepts from a client (cuid-shaped ids only).
const PSEUDONYM_KEY_EVENT_ID = C.PSEUDONYM_KEY_ID_PREFIX + 'v1';
const ET_PSEUDONYM_KEY = 'cmc-internal/pseudonym-key-cmc';
const KEY_BYTES = 32;
const PSEUDONYM_PREFIX = 'mp_';
const PSEUDONYM_RE = /^mp_[A-Za-z0-9_-]{22}$/;
const DERIVATION_LABEL = 'cmc-member-pseudonym-v1';

/**
 * A stored or configured value read as a mode: absent (`undefined`, `null`) is
 * the default; a value present but not one of the modes (written by a later
 * release, corrupted) reads as `none`, the least disclosing (fails closed).
 */
function memberAttributionOfValue (value: unknown): MemberAttribution {
  if (value == null) return DEFAULT_MEMBER_ATTRIBUTION;
  return typeof value === 'string' && (MEMBER_ATTRIBUTIONS as readonly string[]).includes(value)
    ? value as MemberAttribution
    : 'none';
}

function isPseudonym (v: unknown): v is string {
  return typeof v === 'string' && PSEUDONYM_RE.test(v);
}

/** The pseudonym of `member` under the group key `key`. */
function pseudonymOf (key: Buffer, member: Identity): string {
  const mac = createHmac('sha256', key)
    .update(DERIVATION_LABEL + '\n' + member.username.toLowerCase() + '\n' + slugifyHost(member.host))
    .digest();
  return PSEUDONYM_PREFIX + mac.subarray(0, 16).toString('base64url');
}

/** The key held by a stored key event, or null when it is not one. */
function keyOfEvent (event: Record<string, unknown> | null | undefined): Buffer | null {
  if (event == null || event.type !== ET_PSEUDONYM_KEY || event.deleted != null) return null;
  if (!Array.isArray(event.streamIds) || !event.streamIds.includes(C.NS_INTERNAL_MEMBERS)) return null;
  const key = (event.content as { key?: unknown } | null | undefined)?.key;
  if (typeof key !== 'string') return null;
  const buf = Buffer.from(key, 'base64url');
  return buf.length === KEY_BYTES ? buf : null;
}

/**
 * The group's pseudonym key, created when absent. Throws when it can be
 * neither read nor created (the caller refuses the write: it never falls back
 * to disclosing more).
 */
async function groupKeyOf (deps: { mall: PseudonymMall; logger?: CmcLogger; now?: () => number }, userId: string): Promise<Buffer> {
  const getOne = deps.mall.events.getOne;
  if (getOne == null) throw new Error('cmc/memberPseudonym: the mall view cannot read an event by id');
  const read = async (): Promise<Buffer | null> => keyOfEvent(await getOne.call(deps.mall.events, userId, PSEUDONYM_KEY_EVENT_ID));
  const existing = await read();
  if (existing != null) return existing;
  await ensureLedgerStream({ mall: deps.mall, logger: deps.logger }, userId);
  const key = randomBytes(KEY_BYTES);
  try {
    await deps.mall.events.create(userId, {
      id: PSEUDONYM_KEY_EVENT_ID,
      streamIds: [C.NS_INTERNAL_MEMBERS],
      type: ET_PSEUDONYM_KEY,
      time: (deps.now ?? (() => Date.now() / 1000))(),
      content: { key: key.toString('base64url') },
    });
    return key;
  } catch (err: unknown) {
    if (!provisioning.isAlreadyExistsError(err)) throw err;
    // Another worker created it first: its key is the group's.
    const winner = await read();
    if (winner == null) throw new Error('cmc/memberPseudonym: the key id is taken by something that is not a key');
    return winner;
  }
}

/**
 * The `sentBy` of the group's copy of a member's reply, for the mode in force:
 * the member's account, plus `disclosure` (and `pseudonym`) in the two other
 * modes.
 */
async function stampedSentBy (deps: { mall?: PseudonymMall; logger?: CmcLogger; now?: () => number }, userId: string | undefined, member: Identity, mode: MemberAttribution): Promise<Record<string, string>> {
  const identity = { username: member.username, host: member.host };
  if (mode === 'none') return { ...identity, disclosure: DISCLOSURE_NONE };
  if (mode !== 'pseudonym') return identity;
  if (deps.mall == null || typeof userId !== 'string') throw new Error('cmc/memberPseudonym: no mall or account to read the group key from');
  const key = await groupKeyOf({ mall: deps.mall, logger: deps.logger, now: deps.now }, userId);
  return { ...identity, disclosure: DISCLOSURE_PSEUDONYM, pseudonym: pseudonymOf(key, member) };
}

export {
  MEMBER_ATTRIBUTIONS,
  DEFAULT_MEMBER_ATTRIBUTION,
  DISCLOSURE_PSEUDONYM,
  DISCLOSURE_NONE,
  PSEUDONYM_KEY_EVENT_ID,
  ET_PSEUDONYM_KEY,
  PSEUDONYM_RE,
  memberAttributionOfValue,
  isPseudonym,
  pseudonymOf,
  groupKeyOf,
  stampedSentBy,
};
export type { MemberAttribution, PseudonymMall };
