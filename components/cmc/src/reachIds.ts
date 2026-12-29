/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin, relationship reach: the ids the roster names relationships by.
 *
 * A counterparty is `p` + 26 characters of base32 (lower case) of
 * HMAC-SHA256(key, 'cmc-reach-id-v1\np\n' + lower(username) + '\n' +
 * slugifyHost(host)); a scope is `g` + 26 characters of
 * HMAC-SHA256(key, 'cmc-reach-id-v1\ng\n' + scopeStreamId). 130 bits, letters
 * and digits only (inside the launch context's `reach.id` set). One `p` id per
 * counterparty of the account, the same in every scope: a roster entry is the
 * pair (`id`, `scope`).
 *
 * The key is 32 random bytes, one event of type `cmc-internal/reach-key-cmc`
 * at the fixed id `cmcrk_v1` in the hidden stream `:_cmc:_internal:members`
 * (no client can create that id), made at the first roster or reach call; a
 * create on the taken id fails, so two workers converge on one key. The key
 * never leaves the account (an account backup carries it with the rest of the
 * hidden stream); an account erased and created again gets new ids.
 */

import { createHmac, randomBytes } from 'node:crypto';
import * as C from './constants.ts';
import * as provisioning from './provisioning.ts';
import { ensureLedgerStream } from './memberLedger.ts';
import { slugifyHost } from './slug.ts';
import type { CmcLogger, MallEventsLike, MallStreamsLike } from './_types.ts';

type Identity = { username: string; host: string };
type ReachKeyMall = { events: MallEventsLike; streams?: MallStreamsLike };

// Not a shape events.create accepts from a client (cuid-shaped ids only).
const REACH_KEY_EVENT_ID = C.REACH_KEY_ID_PREFIX + 'v1';
const KEY_BYTES = 32;
const DERIVATION_LABEL = 'cmc-reach-id-v1';
const ID_BODY_LENGTH = 26;
const REACH_ID_RE = /^[pg][a-z2-7]{26}$/;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32, lower case, no padding. */
function base32Lower (buf: Buffer): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function derive (key: Buffer, kind: 'p' | 'g', material: string): string {
  const mac = createHmac('sha256', key).update(DERIVATION_LABEL + '\n' + kind + '\n' + material).digest();
  return kind + base32Lower(mac).slice(0, ID_BODY_LENGTH);
}

/** The roster id of a counterparty (`null` when its host cannot be slugified). */
function counterpartyIdOf (key: Buffer, counterparty: Identity): string | null {
  let hostSlug: string;
  try {
    hostSlug = slugifyHost(counterparty.host);
  } catch (_e) {
    return null;
  }
  return derive(key, 'p', counterparty.username.toLowerCase() + '\n' + hostSlug);
}

/** The roster id of a scope stream. */
function scopeIdOf (key: Buffer, scopeStreamId: string): string {
  return derive(key, 'g', scopeStreamId);
}

function isReachId (v: unknown): v is string {
  return typeof v === 'string' && REACH_ID_RE.test(v);
}

/** The key held by a stored key event, or null when it is not one. */
function keyOfEvent (event: Record<string, unknown> | null | undefined): Buffer | null {
  if (event == null || event.type !== C.ET_REACH_KEY || event.deleted != null) return null;
  if (!Array.isArray(event.streamIds) || !event.streamIds.includes(C.NS_INTERNAL_MEMBERS)) return null;
  const key = (event.content as { key?: unknown } | null | undefined)?.key;
  if (typeof key !== 'string') return null;
  const buf = Buffer.from(key, 'base64url');
  return buf.length === KEY_BYTES ? buf : null;
}

/**
 * The account's reach key, created when absent. Throws when it can be neither
 * read nor created (the caller refuses: no id is ever made without it).
 */
async function reachKeyOf (deps: { mall: ReachKeyMall; logger?: CmcLogger; now?: () => number }, userId: string): Promise<Buffer> {
  const getOne = deps.mall.events.getOne;
  if (getOne == null) throw new Error('cmc/reachIds: the mall view cannot read an event by id');
  const read = async (): Promise<Buffer | null> => keyOfEvent(await getOne.call(deps.mall.events, userId, REACH_KEY_EVENT_ID));
  const existing = await read();
  if (existing != null) return existing;
  await ensureLedgerStream({ mall: deps.mall, logger: deps.logger }, userId);
  const key = randomBytes(KEY_BYTES);
  try {
    await deps.mall.events.create(userId, {
      id: REACH_KEY_EVENT_ID,
      streamIds: [C.NS_INTERNAL_MEMBERS],
      type: C.ET_REACH_KEY,
      time: (deps.now ?? (() => Date.now() / 1000))(),
      content: { key: key.toString('base64url') },
    });
    return key;
  } catch (err: unknown) {
    if (!provisioning.isAlreadyExistsError(err)) throw err;
    // Another worker created it first: its key is the account's.
    const winner = await read();
    if (winner == null) throw new Error('cmc/reachIds: the key id is taken by something that is not a key');
    return winner;
  }
}

export { REACH_KEY_EVENT_ID, REACH_ID_RE, base32Lower, counterpartyIdOf, scopeIdOf, isReachId, reachKeyOf };
export type { ReachKeyMall };
