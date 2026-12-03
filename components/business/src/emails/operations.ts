/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Multiple emails, account-method operations.
 *
 * These orchestrate the container events and the shared `email` PlatformDB
 * uniqueness rows for the `account.update` `emails` operations object and for
 * the legacy `account.update {email}` compatibility sync. The primary email
 * stays governed by the legacy singular field: setPrimary and the legacy sync
 * reuse the exact same platform + repository swap the legacy path performs, so
 * uniqueness handling for the singular field stays byte-identical.
 */

import * as C from './constants.ts';
import * as container from './container.ts';
import * as storages from 'storages';

import { getPlatform } from 'platform';
import { getLogger } from '@pryv/boiler';
import { factory as errorsFactory } from 'errors';
import timestamp from 'unix-timestamp';
import { mintToken, hashToken, hashEquals } from './tokens.ts';
import { storeKeyHash } from '../auth/storeKeyHash.ts';
import { mintCodeForMail, tryCode, discardCode, discardCodeQuietly, probeNothing, normalizeVerifyCode } from './verificationCode.ts';

/**
 * Re-reserve a platform row released by the legacy swap, warning if it fails.
 * The swap releases the old primary's row before we re-reserve it; if another
 * account claims that address in the window, the re-reserve fails and the
 * container event now references an address this account no longer owns. That
 * is a rare race; log it so it is diagnosable (the platform-integrity email
 * cross-check also flags the resulting container-without-row state).
 */
async function reReserveOrWarn (username: string, value: string, site: string): Promise<void> {
  const ok = await container.reserveRow(username, value);
  if (!ok) {
    getLogger('business:emails:operations').warn(
      `failed to re-reserve email "${value}" for ${username} during ${site}: the address was taken by another account`);
  }
}

/** The raw cluster-wide PlatformDB (TTL access-state store), read at call time
 *  via the barrel's live-bound export so it reflects the initialized singleton. */
type ThrottleStore = {
  setAccessStateIfAbsent (key: string, value: unknown, expiresAt: number): Promise<boolean>;
  deleteAccessState (key: string): Promise<void>;
};
function getPlatformDB (): ThrottleStore | null {
  const db = storages.platformDB as ThrottleStore | undefined;
  return (db != null && typeof db.setAccessStateIfAbsent === 'function') ? db : null;
}
/** Per-(account, address) send-throttle key. Keyed hash (see storeKeyHash),
 *  so no address can be read back from a cluster-wide key. */
function sendSlotKey (userId: string, email: string): string {
  return 'email-verify-sent/' + userId + '/' + storeKeyHash(email.toLowerCase());
}

/**
 * Reserve the right to send a verification mail to `email` for `userId`, atomic
 * first-writer-wins with a cooldown TTL. Returns true when THIS call reserved
 * the slot (send allowed), false when a live slot already exists (a mail went
 * out to this address within the cooldown — skip the send). The marker lives in
 * PlatformDB, NOT on the container event, so it survives remove/re-add and caps
 * the add/remove/re-add mail-bombing loop. Fails OPEN (returns true) when the
 * cooldown is disabled or no platform store is available.
 */
async function reserveSendSlot (userId: string, email: string): Promise<boolean> {
  const cooldownMs = await container.getResendCooldownMs();
  if (cooldownMs <= 0) return true;
  const db = getPlatformDB();
  if (db == null) return true;
  return await db.setAccessStateIfAbsent(sendSlotKey(userId, email), 1, Date.now() + cooldownMs);
}

/** Release a reserved send slot — called when the send actually FAILED, so a
 *  real delivery failure does not burn the cooldown (no mail went out). */
async function releaseSendSlot (userId: string, email: string): Promise<void> {
  const db = getPlatformDB();
  if (db == null) return;
  await db.deleteAccessState(sendSlotKey(userId, email));
}

/** A lock not given back (a process that ended) is free again after this. */
const PRIMARY_LOCK_TTL_MS = 30_000;
/** How long a change waits for the one in progress before it is refused. */
const PRIMARY_LOCK_WAIT_MS = 10_000;
const PRIMARY_LOCK_RETRY_MS = 50;

/**
 * Run `work` while no other change of which address is primary is in progress
 * on the account (platform-store lock, across the workers): the promotion of a
 * proved address, `setPrimary`, `account.update { email }`, the seeding of the
 * container, and `remove` (which refuses the primary). Each reads the state it
 * decides on inside `work`. Not reentrant. A change that waited too long is
 * refused (429). Without a platform store it runs unlocked (as the send
 * throttle fails open).
 */
async function withPrimaryLock<T> (userId: string, work: () => Promise<T>): Promise<T> {
  const db = getPlatformDB();
  if (db == null) return await work();
  const lockKey = 'email-promote/' + userId;
  const giveUpAt = Date.now() + PRIMARY_LOCK_WAIT_MS;
  let heldUntil = Date.now() + PRIMARY_LOCK_TTL_MS;
  while (!(await db.setAccessStateIfAbsent(lockKey, 1, heldUntil))) {
    if (Date.now() >= giveUpAt) {
      throw errorsFactory.tooManyRequests('Another change of the emails of this account is in progress, please try again.', 5);
    }
    await new Promise((resolve) => setTimeout(resolve, PRIMARY_LOCK_RETRY_MS));
    heldUntil = Date.now() + PRIMARY_LOCK_TTL_MS;
  }
  try {
    return await work();
  } finally {
    // Past its end the lock may be another change's. A failed release must
    // not hide what the work did: the lock ends by itself.
    if (Date.now() < heldUntil) {
      try {
        await db.deleteAccessState(lockKey);
      } catch (err) {
        getLogger('business:emails:operations').warn(
          'failed to release the email lock of account ' + userId, err instanceof Error ? err.message : String(err));
      }
    }
  }
}

type ErrorsFactory = {
  invalidOperation (msg?: string, data?: unknown): Error;
  itemAlreadyExists (resource: string, data?: unknown): Error;
};
type UsersRepositoryLike = {
  updateOne (user: unknown, update: Record<string, unknown>, accessId: string): Promise<unknown>;
};
type Deps = { errors: ErrorsFactory; usersRepository: UsersRepositoryLike };
type UserContext = { userId: string; username: string; user: unknown; accessId: string; legacyEmail: string | null };

/** A newly minted verification token paired with the address it verifies, and
 *  the short code of the same mail (null when none was minted: the verification
 *  mail is off, no platform store, or the address's daily code budget is
 *  spent). The plaintext token and code live only in memory long enough for
 *  the caller to email them; only hashes are ever persisted. A caller that does
 *  not send the mail discards the code ({@link discardCode}). */
type MintedVerification = { value: string; token: string; code: string | null };

/** The code of a verification mail, valid as long as its link; a failure to mint one leaves the link alone. */
async function mintCodeOrNone (userId: string, value: string, maxAgeMs: number): Promise<string | null> {
  return await mintCodeForMail(userId, value, Date.now() + maxAgeMs);
}

/** Seed the container from the legacy primary on first use (existing users). */
async function ensureSeeded (userId: string, legacyEmail: string | null): Promise<void> {
  await container.ensureContainerStream(userId);
  if (legacyEmail == null || (await container.getRawEvents(userId)).length > 0) return;
  await withPrimaryLock(userId, async () => await seedIfEmpty(userId, legacyEmail));
}

/** {@link ensureSeeded}, under the primary lock. */
async function seedIfEmpty (userId: string, legacyEmail: string | null): Promise<void> {
  await container.ensureContainerStream(userId);
  const events = await container.getRawEvents(userId);
  if (events.length === 0 && legacyEmail != null) {
    await container.createEmailEvent(userId, {
      value: legacyEmail,
      primary: true,
      status: C.STATUS_VERIFIED,
      verifiedAt: null,
      verificationMethod: C.METHOD_REGISTRATION
    });
  }
}

/**
 * The legacy email swap: exactly what `account.update {email}` performs, so the
 * singular field's PlatformDB row handling is identical whether the change
 * comes from the legacy field or from setPrimary.
 */
async function legacyEmailSwap (deps: Deps, ctx: UserContext, oldValue: string | null, newValue: string): Promise<void> {
  const platform = await getPlatform();
  await platform.updateUser(ctx.username, [{
    action: 'update',
    key: 'email',
    value: newValue,
    previousValue: oldValue,
    isUnique: true,
    isActive: true
  }]);
  await deps.usersRepository.updateOne(ctx.user, { email: newValue }, ctx.accessId);
}

/**
 * add: create a pending, non-primary event per value, and stamp a fresh
 * verification token on each. Returns the minted `{ value, token }` pairs so
 * the caller can email them; the plaintext token is never persisted, only its
 * hash. Mailing is the caller's job (the mail transport lives in the api-server
 * layer); a mail failure must NOT roll the add back (resend recovers).
 *
 * A pending address holds NO platform uniqueness row: an unproved claim must
 * not lock the address away from its real owner (registration, the
 * registration challenge, another account's add). The row is claimed when the
 * address is proved ({@link verifyToken}); here we only refuse an address that
 * another account already holds.
 */
async function addEmails (deps: Deps, ctx: UserContext, values: string[]): Promise<MintedVerification[]> {
  const errors = deps.errors;
  await ensureSeeded(ctx.userId, ctx.legacyEmail);
  const max = await container.getMaxEmails();
  let count = (await container.getRawEvents(ctx.userId)).length;

  const createdThisCall: string[] = [];
  const minted: MintedVerification[] = [];
  try {
    const maxAgeMs = await container.getVerificationTokenMaxAgeMs();
    for (const value of values) {
      const present = await container.findRawByValue(ctx.userId, value);
      if (present != null || createdThisCall.includes(value)) {
        throw errors.invalidOperation('This email is already registered on the account.', { email: value });
      }
      if (count >= max) {
        throw errors.invalidOperation(`Maximum number of emails (${max}) reached.`, { maxEmails: max });
      }
      if (!(await container.isRowFreeFor(ctx.username, value))) {
        throw errors.itemAlreadyExists('email', { email: value });
      }
      const event = await container.createEmailEvent(ctx.userId, {
        value,
        primary: false,
        status: C.STATUS_PENDING,
        verifiedAt: null,
        verificationMethod: null
      }, ctx.accessId);
      createdThisCall.push(value);
      const token = mintToken();
      await container.stampVerification(
        ctx.userId, event, hashToken(token),
        timestamp.now(maxAgeMs / 1000), timestamp.now());
      minted.push({ value, token, code: await mintCodeOrNone(ctx.userId, value, maxAgeMs) });
      count++;
    }
  } catch (err) {
    // Roll back only what this call created.
    for (const value of createdThisCall) {
      const ev = await container.findRawByValue(ctx.userId, value);
      if (ev != null) await container.deleteEmailEvent(ctx.userId, ev);
    }
    throw err;
  }
  return minted;
}

/** remove: refuse the primary; release the row + delete the event per value. */
async function removeEmails (deps: Deps, ctx: UserContext, values: string[]): Promise<void> {
  await withPrimaryLock(ctx.userId, async () => await removeUnderLock(deps, ctx, values));
}

async function removeUnderLock (deps: Deps, ctx: UserContext, values: string[]): Promise<void> {
  const errors = deps.errors;
  await seedIfEmpty(ctx.userId, ctx.legacyEmail);
  for (const value of values) {
    const ev = await container.findRawByValue(ctx.userId, value);
    if (ev == null) {
      throw errors.invalidOperation('This email is not registered on the account.', { email: value });
    }
    if (ev.content.primary === true) {
      throw errors.invalidOperation('The primary email cannot be removed.', { email: value });
    }
    await container.releaseRow(ctx.username, value);
    await container.deleteEmailEvent(ctx.userId, ev);
    await discardCodeQuietly(ctx.userId, value);
  }
}

/**
 * setPrimary: the target must exist and be verified. Swaps the legacy singular
 * field (byte-identical to the legacy path), keeps the old primary as a
 * verified non-primary, and re-reserves the old primary's row (the legacy swap
 * released it). Returns true when the legacy email actually changed.
 */
async function setPrimary (deps: Deps, ctx: UserContext, value: string): Promise<boolean> {
  return await withPrimaryLock(ctx.userId, async () => await setPrimaryUnderLock(deps, ctx, value));
}

async function setPrimaryUnderLock (deps: Deps, ctx: UserContext, value: string): Promise<boolean> {
  const errors = deps.errors;
  await seedIfEmpty(ctx.userId, ctx.legacyEmail);
  const events = await container.getRawEvents(ctx.userId);
  const target = events.find((e) => e.content.value === value);
  if (target == null) {
    throw errors.invalidOperation('This email is not registered on the account.', { email: value });
  }
  if (target.content.status !== C.STATUS_VERIFIED) {
    throw errors.invalidOperation('Only a verified email can be set as primary.', { email: value });
  }
  if (target.content.primary === true) return false; // already primary

  const current = events.find((e) => e.content.primary === true) ?? null;
  const oldValue = current != null ? current.content.value : ctx.legacyEmail;

  await legacyEmailSwap(deps, ctx, oldValue, value);
  if (oldValue != null && oldValue !== value) {
    await reReserveOrWarn(ctx.username, oldValue, 'setPrimary'); // stays in container
  }
  if (current != null) await container.setContent(ctx.userId, current, { primary: false });
  await container.setContent(ctx.userId, target, { primary: true });
  return true;
}

/**
 * Verify an email from its mailed token. Scoped to THIS user's own container
 * events (username came from the request path), so a token minted for another
 * account can never match here. Compares the sha256 of the presented token,
 * constant-time, against each candidate event's stored hash; on a live
 * (non-expired) match stamps it `email-link` proved and clears the token fields.
 *
 * Candidate entries are any that are NOT already proved (pending OR an asserted
 * `verified` entry — registration/legacy/null). A pending entry flips to
 * verified; an asserted-verified entry keeps `status:'verified'` and gains
 * `verifiedAt` + `verificationMethod:'email-link'` (a pure provenance upgrade,
 * so an existing account can prove its founding address). Already-proved
 * entries are skipped (their token was cleared at proof time anyway).
 *
 * The proof is where the address's platform uniqueness row is claimed
 * (atomically; a pending address holds none, see {@link addEmails}). When
 * another account claimed the address first, the entry stays pending and the
 * call fails like any other.
 *
 * Returns the verified address, or null for every failure mode (unknown token,
 * expired, no candidate, address taken) so the caller can answer with ONE
 * uniform error.
 */
async function verifyToken (userId: string, token: string, username: string): Promise<string | null> {
  if (typeof token !== 'string' || token.length === 0) return null;
  const presented = hashToken(token);
  const now = timestamp.now();
  const events = await container.getRawEvents(userId);
  for (const ev of events) {
    if (C.isProvedOwnership(ev.content)) continue;
    const hash = ev.content.verificationTokenHash;
    if (hash == null) continue;
    if (!hashEquals(hash, presented)) continue;
    const expires = ev.content.verificationTokenExpires;
    if (expires != null && now >= expires) return null; // matched but expired
    if (!(await container.reserveRow(username, ev.content.value))) return null; // held by another account
    await container.markVerified(userId, ev.content.value, C.METHOD_EMAIL_LINK);
    // The code of the same mail dies with the link; the address is proved
    // whatever this answers.
    await discardCodeQuietly(userId, ev.content.value);
    return ev.content.value;
  }
  return null;
}

/**
 * Verify an email from the short code of its mail (see verificationCode.ts),
 * on THIS user's own not-yet-proved entries (username from the request path).
 * With `email`, only that address is tried; without it, every address of the
 * account awaiting proof, a wrong value costing one attempt on each that has
 * a live code. On a match the address's platform row is claimed and the entry
 * stamped `email-code` proved (which clears the link token: the link dies
 * too). Returns the verified address, or null for every failure (malformed,
 * wrong, expired, spent, address taken), so the caller answers ONE error.
 */
async function verifyCode (userId: string, rawCode: string, username: string, email?: string): Promise<string | null> {
  const code = normalizeVerifyCode(rawCode);
  const wanted = typeof email === 'string' ? email.trim().toLowerCase() : null;
  const events = await container.getRawEvents(userId);
  let tried = false;
  if (code != null) {
    for (const ev of events) {
      if (C.isProvedOwnership(ev.content)) continue;
      const value = ev.content.value;
      if (wanted != null && value.toLowerCase() !== wanted) continue;
      tried = true;
      if (!(await tryCode(userId, value, code))) continue;
      if (!(await container.reserveRow(username, value))) return null; // held by another account; the code is spent
      await container.markVerified(userId, value, C.METHOD_EMAIL_CODE);
      await discardCodeQuietly(userId, value);
      return value;
    }
  }
  // Nothing tried (malformed value, no such address awaiting proof): the
  // same store round trips, so the answer time does not tell which.
  if (!tried) await probeNothing(userId);
  return null;
}

type PromoteDeps = Deps & {
  usersRepository: UsersRepositoryLike & { getOnePropertyValue (userId: string, key: string): Promise<unknown> };
};

/**
 * Make a proved address the account's primary when the account has none (no
 * legacy primary, no primary entry). Returns true when it promoted. The
 * address's platform row is already held by the account (claimed when it was
 * proved), so only the legacy field and the entry change.
 *
 * One change of the primary at a time per account ({@link withPrimaryLock},
 * with the state read under it): of two addresses proved at once, one becomes
 * primary, the other stays verified; an address set as primary at the same
 * moment is kept.
 */
async function promoteToPrimaryIfNone (deps: PromoteDeps, ctx: UserContext, value: string): Promise<boolean> {
  return await withPrimaryLock(ctx.userId, async () => {
    const legacy = await deps.usersRepository.getOnePropertyValue(ctx.userId, 'email');
    if (typeof legacy === 'string' && legacy.trim() !== '') return false;
    const events = await container.getRawEvents(ctx.userId);
    if (events.some((e) => e.content.primary === true)) return false;
    const target = events.find((e) => e.content.value === value);
    if (target == null || !C.isProvedOwnership(target.content)) return false;
    await legacyEmailSwap(deps, { ...ctx, legacyEmail: null }, null, value);
    await container.setContent(ctx.userId, target, { primary: true }, ctx.accessId);
    return true;
  });
}

/**
 * Resend the verification mail for a not-yet-proved email, enforcing the resend
 * cooldown and ROTATING the token (the old link dies). Returns the new
 * `{ value, token }` for the caller to mail. Targets any NOT-proved entry
 * (pending OR an asserted `verified` one — registration/legacy/null), so an
 * existing account can request a link to prove its founding address and upgrade
 * its provenance. Throws invalidOperation when the email is unknown, already
 * PROVED (see PROVED_METHODS), or still within the cooldown window (with
 * `retryAfterSeconds`); itemAlreadyExists when another account holds the
 * address (it proved it since it was added here).
 */
async function resendVerification (deps: Deps, ctx: UserContext, value: string): Promise<MintedVerification> {
  const errors = deps.errors;
  await ensureSeeded(ctx.userId, ctx.legacyEmail);
  const ev = await container.findRawByValue(ctx.userId, value);
  if (ev == null) {
    throw errors.invalidOperation('This email is not registered on the account.', { email: value });
  }
  if (C.isProvedOwnership(ev.content)) {
    throw errors.invalidOperation('This email is already verified.', { email: value });
  }
  // Another account proved the address since it was added here: a link would
  // fail at verification anyway, so no mail goes to that address's owner.
  if (!(await container.isRowFreeFor(ctx.username, value))) {
    throw errors.itemAlreadyExists('email', { email: value });
  }
  const cooldownMs = await container.getResendCooldownMs();
  const sentAt = ev.content.verificationSentAt;
  const now = timestamp.now();
  if (sentAt != null && cooldownMs > 0) {
    const readyAt = sentAt + cooldownMs / 1000;
    if (now < readyAt) {
      throw errors.invalidOperation('Please wait before requesting another verification email.', {
        email: value, retryAfterSeconds: Math.ceil(readyAt - now)
      });
    }
  }
  const maxAgeMs = await container.getVerificationTokenMaxAgeMs();
  const token = mintToken();
  await container.stampVerification(
    ctx.userId, ev, hashToken(token), timestamp.now(maxAgeMs / 1000), now);
  // A new code replaces the earlier one (attempts back to 0), as the token rotates.
  return { value, token, code: await mintCodeOrNone(ctx.userId, value, maxAgeMs) };
}

/**
 * Legacy `account.update {email}` container sync. The legacy path already
 * swapped the singular field and its row; here we mirror the change into the
 * container: promote or create the new value as primary+verified, keep the old
 * primary as a verified non-primary (re-reserving its row), and drop the oldest
 * non-primary if that would exceed the cap. Called under the primary lock,
 * together with the swap it mirrors ({@link withPrimaryLock}).
 */
async function reconcileLegacyPrimaryChange (deps: Deps, ctx: UserContext, oldValue: string | null, newValue: string): Promise<void> {
  if (newValue == null || newValue === oldValue) return;
  await container.ensureContainerStream(ctx.userId);

  let events = await container.getRawEvents(ctx.userId);
  if (events.length === 0 && oldValue != null) {
    // Reconstruct the prior primary so the record is not silently lost. Its
    // row was released by the legacy swap, so re-reserve it. This is the
    // standing founding email — asserted at registration trust, not proved.
    await reReserveOrWarn(ctx.username, oldValue, 'reconcileLegacyPrimaryChange');
    await container.createEmailEvent(ctx.userId, {
      value: oldValue,
      primary: true,
      status: C.STATUS_VERIFIED,
      verifiedAt: null,
      verificationMethod: C.METHOD_REGISTRATION
    }, ctx.accessId);
    events = await container.getRawEvents(ctx.userId);
  }

  const existingNew = events.find((e) => e.content.value === newValue) ?? null;
  if (existingNew != null) {
    const wasVerified = existingNew.content.status === C.STATUS_VERIFIED;
    // A legacy swap does not prove ownership. If the value was already
    // (link/operator/registration) verified, keep its provenance + timestamp;
    // otherwise it is a legacy assertion — verified with no proof, so
    // verifiedAt stays null (only a real verification stamps a time).
    await container.setContent(ctx.userId, existingNew, {
      primary: true,
      status: C.STATUS_VERIFIED,
      verifiedAt: wasVerified ? existingNew.content.verifiedAt : null,
      verificationMethod: wasVerified ? existingNew.content.verificationMethod : C.METHOD_LEGACY,
      // Promoting a pending email to verified retires any live token.
      verificationTokenHash: null,
      verificationTokenExpires: null,
      verificationSentAt: null
    }, ctx.accessId);
  } else {
    // The new value's row is already owned (reserved by the legacy swap). Set
    // by the legacy path with no proof of ownership → asserted, not proved.
    await container.createEmailEvent(ctx.userId, {
      value: newValue,
      primary: true,
      status: C.STATUS_VERIFIED,
      verifiedAt: null,
      verificationMethod: C.METHOD_LEGACY
    }, ctx.accessId);
  }

  // Demote every other primary; keep them verified. Re-reserve the old
  // primary's row since it stays in the container.
  events = await container.getRawEvents(ctx.userId);
  for (const e of events) {
    if (e.content.value === newValue) continue;
    if (e.content.primary === true) {
      // A demoted primary is verified and holds no live token — clear any
      // token fields unconditionally so "verified ⇒ no live token" always holds.
      await container.setContent(ctx.userId, e, {
        primary: false,
        status: C.STATUS_VERIFIED,
        verificationTokenHash: null,
        verificationTokenExpires: null,
        verificationSentAt: null
      }, ctx.accessId);
    }
    if (e.content.value === oldValue) {
      await reReserveOrWarn(ctx.username, oldValue, 'reconcileLegacyPrimaryChange');
    }
  }

  // Enforce the cap: drop the oldest non-primary rather than fail.
  const max = await container.getMaxEmails();
  let all = await container.getRawEvents(ctx.userId);
  while (all.length > max) {
    const nonPrimary = all
      .filter((e) => e.content.primary !== true)
      .sort((a, b) => ((a.time as number) ?? 0) - ((b.time as number) ?? 0));
    if (nonPrimary.length === 0) break;
    const oldest = nonPrimary[0];
    await container.releaseRow(ctx.username, oldest.content.value);
    await container.deleteEmailEvent(ctx.userId, oldest);
    all = await container.getRawEvents(ctx.userId);
  }
}

export {
  addEmails,
  removeEmails,
  setPrimary,
  verifyToken,
  verifyCode,
  discardCode,
  discardCodeQuietly,
  promoteToPrimaryIfNone,
  resendVerification,
  reserveSendSlot,
  releaseSendSlot,
  reconcileLegacyPrimaryChange,
  withPrimaryLock,
  ensureSeeded
};
export type { Deps, UserContext, MintedVerification };
