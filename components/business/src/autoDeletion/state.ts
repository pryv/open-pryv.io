/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Per-user state of account auto-deletion, kept apart by how it changes:
 *  - the holder's **setting**: an account field, written only when the holder
 *    changes it. Account fields keep every version, so its history is the
 *    record of the holder's choices; clearing writes `null`, it erases nothing.
 *  - the sweep's **bookkeeping**: one key-value row per account, replaced in
 *    place, and written only on a material change (see `isMaterialChange`):
 *    accounts with no policy are never written, idle passes write nothing.
 *  - a transfer beneficiary's **identity** (name, date of birth): an account
 *    field holding an encrypted envelope, erased with every version.
 *  - the **transfer record**: a second key-value row, the life of one transfer
 *    (beneficiary told, claim window, claim), apart from the schedule so a
 *    change of schedule never loses it. Kept once closed, as the record.
 */

import { deriveKey, encryptJson, decryptJson, KEY_BYTES } from '../acme/AtRestEncryption.ts';

export const SETTING_FIELD = 'autoDeletion';
export const IDENTITY_FIELD = 'autoDeletionTransferIdentity';
/** `:_` prefixed: never the id of a configured data store. */
export const BOOKKEEPING_STORE_ID = ':_autoDeletion';
const BOOKKEEPING_KEY = 'state';
const TRANSFER_KEY = 'transfer';
const FAILED_CLAIMS_KEY = 'transferFailedClaims';
export const IDENTITY_KEY_PURPOSE = 'account-auto-deletion-identity-v1';
export const LINK_KEY_PURPOSE = 'account-transfer-link-v1';
/** The setting of the identity key in effect, and of the former key during a re-key (`bin/keys.js rekey-envelopes`). */
export const IDENTITY_KEY_SETTING = 'account.autoDeletion.transfer.identitySecretsKey';
export const IDENTITY_KEY_PREVIOUS_SETTING = 'account.autoDeletion.transfer.identitySecretsKeyPrevious';
const DAY_SECONDS = 24 * 60 * 60;

export type Mode = 'never' | 'date' | 'inactivity';
export type Action = 'delete' | 'transfer';

/** What the holder chose for a transfer (name and date of birth are kept apart, encrypted). */
export type TransferSetting = {
  email: string;
  notifyBeneficiary: 'atSetup' | 'atTrigger';
  fallback: 'delete' | 'keep';
  /** A name or a date of birth was given (they are in the identity field). */
  identityGiven?: boolean;
};

/**
 * The life of one transfer. Links (decline, claim) are derived from a salt and
 * the core's key, never stored: re-sent links are the same, and a database dump
 * holds none.
 *  - `named`: the beneficiary was told at setup (or is to be: `namedAt` unset);
 *  - `open`: the claim window is open;
 *  - `claimed`: bound to the first account that claimed it, the delegation
 *    invite is out;
 *  - closed: `completed` (the claimant controls the account), `declined`,
 *    `cancelled` (owner change, or account use before a claim), `lapsed`
 *    (window ended, `keep`), `fallback-delete` (window ended, account erased).
 */
export type TransferStatus = 'named' | 'open' | 'claimed' | 'completed' | 'declined' | 'cancelled' | 'lapsed' | 'fallback-delete';

export type TransferRecord = {
  email: string;
  status: TransferStatus;
  createdAt: number;
  declineSalt?: string;
  namedAt?: number;
  openedAt?: number;
  /** End of the claim window. */
  endsAt?: number;
  claimSalt?: string;
  /** Send times of the claim mail (the first, then the re-sends). */
  claimMailsSent?: number[];
  /**
   * Id of the link key the last claim mail was made with (`linkKeyId`, never
   * the key); absent on records written before it was kept.
   */
  claimMailKeyId?: string;
  /** Id of the link key the notice at setup was made with (`linkKeyId`). */
  namedKeyId?: string;
  /**
   * The beneficiary's mail sent once more after a change of the key root
   * (`linkRenewalDue`): to the link key `keyId`, marked at `at` before the
   * send, `doneAt` once sent (or the mail is switched off). Not a claim
   * mail: the re-sends of day 30 and 60 and the window are not moved.
   */
  linkRenewal?: { keyId: string; at: number; doneAt?: number };
  /** The owner was told the window opened. */
  ownerToldAt?: number;
  claimedBy?: { username: string; hostSlug?: string; relId?: string; at: number };
  closedAt?: number;
  /** Why it closed, when not obvious from the status (e.g. `owner-activity`). */
  closedReason?: string;
};

/**
 * Claims with a wrong link, for the owner's view and the logs, in their own
 * row (an anonymous caller's write must never touch the transfer record). They
 * refuse nothing: a valid link always proceeds. Counted for the claim link of
 * `claimSalt` (a new transfer starts at zero).
 */
export type FailedClaims = { claimSalt: string; count: number; lastAt: number };

export const OPEN_TRANSFER: readonly TransferStatus[] = Object.freeze(['named', 'open', 'claimed']);
export const isOpenTransfer = (r: TransferRecord | null | undefined): r is TransferRecord => r != null && OPEN_TRANSFER.includes(r.status);

export type Setting = {
  mode: Mode;
  /** Pryv seconds, when mode is date. */
  date?: number;
  inactivityDays?: number;
  action: Action;
  transfer?: TransferSetting;
  acknowledgedNoReminders?: boolean;
  updatedAt: number;
};

export type Bookkeeping = {
  appliedPolicy: { source: 'user' | 'operator'; mode: Mode; inactivityDays?: number; date?: number };
  policyAppliedAt: number;
  lastActivity: { personal: number | null; app: number | null; delegate: number | null; max: number | null; by: 'owner' | 'delegate' | null };
  /** What the policy says (reminders count down to it). */
  deadline: number | null;
  /** When the account is actually due: the deadline, or later for the minimum notice. */
  deleteAt?: number | null;
  deadlineReason?: 'date' | 'inactivity' | 'minimum-notice';
  /** First notice sent under the current policy (confirmation or reminder). */
  firstNoticeAt?: number;
  /**
   * `skipped`: not sent (due together with a more imminent lead, after
   * downtime, or once the account was due). `refused`: the reminders of this
   * deadline were refused for good (the address rejected, or held by another
   * account) `count` times in a row, the last at `at`; the next attempt waits
   * until `retryAt`, unless the account changed (`key`: of its address and
   * setting; or its use since `at`). It goes with the deadline (see `evaluate`).
   */
  reminders: {
    deadlineDay: number | null;
    sent: Array<{ leadDays: number; at: number; skipped?: boolean }>;
    refused?: { count: number; at: number; retryAt: number; key: string };
  };
  /** `notifiedAt`: the holder was mailed about this block (once); `guard`: the deletion guard that refused. */
  blocked?: { reason: string; at: number; notifiedAt?: number; guard?: string };
  /**
   * The account is suspended (locked) since `at`, erased at `eraseAt` (fixed
   * at the suspension: a later change of the grace never moves it) unless
   * reactivated. `notifiedAt`: the suspension mail went out; `finalNoticeAt`:
   * the notice of the day before the erasure went out.
   */
  suspended?: Suspension;
};

export type Suspension = { at: number; eraseAt: number; notifiedAt?: number; finalNoticeAt?: number };

export type Identity = { name?: string; dateOfBirth?: string };

type KeyValue = {
  get (userId: string, key: string): Promise<unknown>;
  set (userId: string, key: string, value: unknown): Promise<void>;
  /** Optional: every key of the store for each account at once (an account without any left out). */
  getAllForUsers? (userIds: string[]): Promise<Map<string, Record<string, unknown>>>;
};

/** What the sweep reads of many accounts at once to decide which to look at (`loadHints`). */
export type AccountHint = { setting: Setting | null; bookkeeping: Bookkeeping | null; hasTransfer: boolean };

export type AccountStorage = {
  getAccountField (userId: string, field: string): Promise<unknown>;
  /** Optional: the latest value of a field for each account at once (none or cleared: left out). */
  getAccountFieldForUsers? (userIds: string[], field: string): Promise<Map<string, unknown>>;
  setAccountField (userId: string, field: string, value: unknown, createdBy: string, time?: number): Promise<unknown>;
  deleteAccountField (userId: string, field: string): Promise<void>;
  getKeyValueDataForStore (storeId: string): KeyValue;
};

/**
 * The identity envelope of `fromUserId` re-bound to `toUserId`, for a
 * restore under another user id: the envelope is bound to its account id.
 * Throws when it does not decrypt under `fromUserId`. The restore no longer
 * calls it (it also moves an identity from the previous key, with a round
 * trip check, see `RestoreOrchestrator`); kept for tests of the binding.
 */
export function rebindIdentityEnvelope (envelope: string, key: Buffer, fromUserId: string, toUserId: string): string {
  return encryptJson(decryptJson(envelope, key, identityContext(fromUserId)), key, identityContext(toUserId));
}

/**
 * Key of the identity envelopes: `account.autoDeletion.transfer.identitySecretsKey`
 * when set (base64, 32 bytes; throws when it decodes to another length), else
 * derived from the platform key root (`rootIkm`: `auth.keyRoot`, else
 * `auth.adminAccessKey`, see `../keys/keyRoot.ts`). Null when neither is
 * available: transfers with an identity are then refused.
 */
export function resolveIdentityKey (secretsKey: string | null | undefined, rootIkm: unknown): Buffer | null {
  if (typeof secretsKey === 'string' && secretsKey.length > 0) {
    const buf = Buffer.from(secretsKey, 'base64');
    if (buf.length !== KEY_BYTES) {
      throw new Error(`account.autoDeletion.transfer.identitySecretsKey must decode to ${KEY_BYTES} bytes (base64), got ${buf.length}`);
    }
    return buf;
  }
  if (typeof rootIkm === 'string' && rootIkm.length > 0) {
    return deriveKey(rootIkm, IDENTITY_KEY_PURPOSE);
  }
  return null;
}

/**
 * `account.autoDeletion.transfer.identitySecretsKeyPrevious` (base64, 32
 * bytes), the key the identities were sealed under before the key in effect,
 * read while a re-key moves them (`bin/keys.js rekey-envelopes`); null when
 * not set. Throws when it decodes to another length. Never used for a write.
 */
export function resolveIdentityKeyPrevious (previous: string | null | undefined): Buffer | null {
  if (typeof previous !== 'string' || previous.length === 0) return null;
  const buf = Buffer.from(previous, 'base64');
  if (buf.length !== KEY_BYTES) {
    throw new Error(`${IDENTITY_KEY_PREVIOUS_SETTING} must decode to ${KEY_BYTES} bytes (base64), got ${buf.length}`);
  }
  return buf;
}

/** The context an identity envelope of `userId` is sealed with (its account id, authenticated). */
export function identityContext (userId: string): string {
  return 'transfer-identity:' + userId;
}

/**
 * Key the transfer links are derived from: from the same source as the
 * identity key, for another purpose. Null when no source is available.
 */
export function resolveLinkKey (secretsKey: string | null | undefined, rootIkm: unknown): Buffer | null {
  if (typeof secretsKey === 'string' && secretsKey.length > 0) {
    return deriveKey(Buffer.from(secretsKey, 'base64'), LINK_KEY_PURPOSE);
  }
  if (typeof rootIkm === 'string' && rootIkm.length > 0) {
    return deriveKey(rootIkm, LINK_KEY_PURPOSE);
  }
  return null;
}

/**
 * Whether going from `prev` to `next` is worth a write. The activity times
 * and the exact deadlines move with every use of the account; they are only
 * worth writing with something else, or when a deadline moves to another
 * day. The stored activity is a floor (it survives the deletion of an
 * access), so a stale value is safe.
 */
export function isMaterialChange (prev: Bookkeeping | null, next: Bookkeeping | null): boolean {
  if (prev == null || next == null) return prev !== next;
  return materialKey(prev) !== materialKey(next);
}

/** Whether two stored values (settings, transfer records) are the same, key order aside: a database may reorder the keys. */
export function sameState (a: Setting | TransferRecord | null, b: Setting | TransferRecord | null): boolean {
  return stableJson(a) === stableJson(b);
}

function materialKey (b: Bookkeeping): string {
  const { lastActivity, deadline, deleteAt, ...rest } = b;
  const day = (t: number | null | undefined) => t == null ? null : Math.floor(t / DAY_SECONDS);
  return stableJson({ ...rest, deadlineDay: day(deadline), deleteAtDay: day(deleteAt) });
}

function stableJson (value: unknown): string {
  return JSON.stringify(value, (key, v) => (v != null && typeof v === 'object' && !Array.isArray(v))
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
    : v);
}

/**
 * A store key-value of a restored account, with a suspension before erasure
 * dropped from its schedule row: a restored account is not locked by the
 * state it had when it was saved; the sweep judges its schedule again (and
 * suspends it again, with a fresh grace, when it is due).
 */
export function withoutSuspension<T extends { storeId?: unknown; store_id?: unknown; key?: unknown; value?: unknown }> (entry: T): T {
  const storeId = entry.storeId ?? entry.store_id;
  const value = entry.value as Bookkeeping | null | undefined;
  if (storeId !== BOOKKEEPING_STORE_ID || entry.key !== BOOKKEEPING_KEY || value?.suspended == null) return entry;
  const { suspended: _suspended, ...rest } = value;
  return { ...entry, value: rest };
}

export function createAutoDeletionState (storage: AccountStorage) {
  const kv = storage.getKeyValueDataForStore(BOOKKEEPING_STORE_ID);
  return {
    async getSetting (userId: string): Promise<Setting | null> {
      return (await storage.getAccountField(userId, SETTING_FIELD) as Setting | null | undefined) ?? null;
    },

    /** `null` clears the setting (the operator's policy applies again). */
    async setSetting (userId: string, setting: Setting | null, createdBy: string): Promise<void> {
      await storage.setAccountField(userId, SETTING_FIELD, setting, createdBy);
    },

    async getBookkeeping (userId: string): Promise<Bookkeeping | null> {
      return (await kv.get(userId, BOOKKEEPING_KEY) as Bookkeeping | null | undefined) ?? null;
    },

    /**
     * The setting, the schedule row and whether a transfer record exists, of
     * each of `userIds`, in a few reads over all of them (an account with none
     * of the three is left out). Null when the storage cannot read them so
     * (each account is then read on its own, as before). A snapshot: what acts
     * on an account reads it again.
     */
    async loadHints (userIds: string[]): Promise<Map<string, AccountHint> | null> {
      if (typeof storage.getAccountFieldForUsers !== 'function' || typeof kv.getAllForUsers !== 'function') return null;
      const settings = await storage.getAccountFieldForUsers(userIds, SETTING_FIELD);
      const rows = await kv.getAllForUsers(userIds);
      const out = new Map<string, AccountHint>();
      for (const userId of new Set([...settings.keys(), ...rows.keys()])) {
        const row = rows.get(userId);
        out.set(userId, {
          setting: (settings.get(userId) as Setting | null | undefined) ?? null,
          bookkeeping: (row?.[BOOKKEEPING_KEY] as Bookkeeping | null | undefined) ?? null,
          hasTransfer: row?.[TRANSFER_KEY] != null
        });
      }
      return out;
    },

    /** Writes `next` (null removes the row) only on a material change; true when written. */
    async saveBookkeeping (userId: string, prev: Bookkeeping | null, next: Bookkeeping | null): Promise<boolean> {
      if (!isMaterialChange(prev, next)) return false;
      await kv.set(userId, BOOKKEEPING_KEY, next);
      return true;
    },

    /**
     * The identity, opened with the first of `keys` that opens it (the key in
     * effect, then the previous one while a re-key moves them); throws the
     * error of the last key when none opens it.
     */
    async getIdentity (userId: string, keys: Buffer | ReadonlyArray<Buffer | null | undefined>): Promise<Identity | null> {
      const envelope = await storage.getAccountField(userId, IDENTITY_FIELD);
      if (typeof envelope !== 'string' || envelope.length === 0) return null;
      const list = Buffer.isBuffer(keys) ? [keys] : keys;
      let last: unknown = null;
      for (const key of list) {
        if (key == null) continue;
        try {
          return decryptJson(envelope, key, identityContext(userId)) as Identity;
        } catch (err) {
          last = err;
        }
      }
      throw last ?? new Error('AtRestEncryption.decrypt: no key to open the identity with');
    },

    /** Replaces the identity; the previous one is erased, not kept as a version. */
    async setIdentity (userId: string, identity: Identity, key: Buffer, createdBy: string): Promise<void> {
      await storage.deleteAccountField(userId, IDENTITY_FIELD);
      await storage.setAccountField(userId, IDENTITY_FIELD, encryptJson(identity, key, identityContext(userId)), createdBy);
    },

    /** Removes the identity and every earlier version of it. */
    async eraseIdentity (userId: string): Promise<void> {
      await storage.deleteAccountField(userId, IDENTITY_FIELD);
    },

    async getTransfer (userId: string): Promise<TransferRecord | null> {
      return (await kv.get(userId, TRANSFER_KEY) as TransferRecord | null | undefined) ?? null;
    },

    /** null removes the record. */
    async saveTransfer (userId: string, record: TransferRecord | null): Promise<void> {
      await kv.set(userId, TRANSFER_KEY, record);
    },

    /** The wrong-link count of the transfer whose claim link has `claimSalt`, or null. */
    async getFailedClaims (userId: string, claimSalt: string | undefined): Promise<FailedClaims | null> {
      const v = await kv.get(userId, FAILED_CLAIMS_KEY) as FailedClaims | null | undefined;
      return v != null && claimSalt != null && v.claimSalt === claimSalt ? v : null;
    },

    async countFailedClaim (userId: string, claimSalt: string, at: number): Promise<FailedClaims> {
      const prev = await this.getFailedClaims(userId, claimSalt);
      const next: FailedClaims = { claimSalt, count: (prev?.count ?? 0) + 1, lastAt: at };
      await kv.set(userId, FAILED_CLAIMS_KEY, next);
      return next;
    }
  };
}
