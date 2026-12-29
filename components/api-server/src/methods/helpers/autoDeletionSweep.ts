/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger } from '@pryv/boiler';
import type { ConfigLike } from '@pryv/boiler';
import { createId as cuid } from '@paralleldrive/cuid2';
import timestamp from 'unix-timestamp';
import { getStorageLayer } from 'storage';
import * as storages from 'storages';
import { getUsersRepository } from 'business/src/users/index.ts';
import { runDeletionGuards } from 'business/src/auth/deletionTeardown.ts';
import { getErasuresLocal } from 'business/src/auth/erasures.ts';
import { getActivity } from 'business/src/accesses/accountActivity.ts';
import type { ActivityAccessesRepo } from 'business/src/accesses/accountActivity.ts';
import { createAutoDeletionSweep, LOCK_SETTLE_SECONDS } from 'business/src/autoDeletion/sweep.ts';
import { pollSeconds as platformConfigPollSeconds } from 'business/src/platformConfig/index.ts';
import type { SweepDeps, AutoDeletionSweep, Notice, SweepAccount, ErasureRecord, LiftNotice, SuspensionRecord, ReminderOutcome } from 'business/src/autoDeletion/sweep.ts';
import { DAY_SECONDS } from 'business/src/autoDeletion/deadline.ts';
import cache from 'cache';
import { getState, loadAccountFacts, confirmationSubstitutions, sendAutoDeletionMail, sendReminderCopies, sendTransferMail, transferVars, formatInstant } from './autoDeletion.ts';
import { getTransferDelegation } from './transferDelegation.ts';
import type { AccountFacts } from './autoDeletion.ts';
import { autoDeletionConfig, availableActions, availableTriggers, transferLinkKeyId, transferLinksOutliveRoot } from './autoDeletionPolicy.ts';
import { describeMailCapability } from 'business/src/emails/mailCapability.ts';
import { createHash } from 'node:crypto';
import { transferLinksRenewal, writeTransferLinksRow, releaseTransferLinksRow } from 'business/src/keys/keyRootGuard.ts';
import type { KeyRootKv } from 'business/src/keys/keyRootGuard.ts';
import { Deletion } from 'business/src/auth/deletion.ts';
import { erasureRecordWait } from 'business/src/auth/accountAudit.ts';
import { getPlatform } from 'platform';
import type { EmailRowsIndex } from 'business/src/emails/heldAddress.ts';
import { defaultIsLoopWorker } from 'cmc/src/bootRetryLoop.ts';
import { erasureLedgerConfig } from 'business/src/erasureLedger/config.ts';
import { purgeExpiredErasureRecords, ledgerKey, readErasureRecord } from 'business/src/erasureLedger/index.ts';
import { scrubExpiredSharedSecrets } from './sharedSecretsExpiry.ts';
import { managedRetentionConfig, purgeExpiredRetained, adoptOrphans } from 'business/src/managedStorage/retention.ts';
import type { ManagedOrphanStore, OrphanPassState, LedgerFacts } from 'business/src/managedStorage/retention.ts';
import { managedStoreMounted } from './managedStorageAccounts.ts';
import { managedStorage, isLiveAccount, isUserIdForm } from './managedStorageRetained.ts';
import { recordAdminAct } from './adminAudit.ts';
import type { AdminAuditContext } from './adminAudit.ts';
import { prunePlatformTrailPass } from './platformTrailPrune.ts';
import { pruneAccountTrailsPass } from './accountTrailsPrune.ts';
import { purgeEventDeletionRecordsPass } from './eventDeletionsPurge.ts';

/**
 * The auto-deletion sweep of this core, wired to storage, mail, the deletion
 * guards and the erasure `auth.delete` runs. It runs in the API worker the
 * master designates for the core's background loops (the full stack is
 * there: mall, audit, series), after a boot delay, then every
 * `account.autoDeletion.sweepIntervalMs`.
 */

const FIRST_PASS_DELAY_MS = 10 * 60 * 1000;
export const ERASURE_AUDIT_ACTION = 'account.autoDeletion.erase';
export const SUSPEND_AUDIT_ACTION = 'account.autoDeletion.suspend';
export const REACTIVATE_BY_POLICY_AUDIT_ACTION = 'account.autoDeletion.reactivateByPolicy';

/** The API worker that runs this core's background loops (the CMC loop's). */
export function isDesignatedLoopWorker (env: Record<string, string | undefined> = process.env): boolean {
  return defaultIsLoopWorker(env) as boolean;
}

function reminderSubstitutions (config: ConfigLike, user: SweepAccount, notice: Notice, lang: string, transfer: Record<string, string>): Record<string, string> {
  const schedule = { policy: notice.policy, evaluation: { bookkeeping: notice.bookkeeping, reminder: notice.leadDays ?? null, due: false } };
  return {
    ...confirmationSubstitutions(config, user, schedule, lang, notice.now),
    POLICY_OPERATOR: notice.policy.source === 'operator' ? 'true' : '',
    // The account is suspended (a blocked mail: it stays locked meanwhile).
    SUSPENDED: notice.bookkeeping.suspended != null ? 'true' : '',
    ...blockedSubstitutions(notice.bookkeeping.blocked),
    ...transfer
  };
}

/**
 * A reminder or blocked mail: a transfer's beneficiary and fallback read first
 * (the name is decrypted). A reminder is also copied to the account's other
 * proved addresses (a transfer's beneficiary excepted), only when the
 * primary's went out: a reminder retried after a failed send is not copied
 * twice (one repeated after a crash or a concurrent change is, primary
 * included).
 */
async function sendScheduleMail (config: ConfigLike, kind: 'reminder' | 'blocked', account: SweepAccount, facts: AccountFacts, notice: Notice): Promise<ReminderOutcome> {
  const transfer = await transferVars(config, account, notice.policy.action === 'transfer' ? notice.setting ?? null : null);
  const substitutionsFor = (lang: string) => reminderSubstitutions(config, account, notice, lang, transfer);
  let permanent = false;
  const outcome = await sendAutoDeletionMail(config, kind, account, facts, substitutionsFor, undefined, (refusal) => { permanent = refusal === 'permanent'; });
  if (kind === 'reminder' && outcome === 'sent') {
    const beneficiary = notice.policy.action === 'transfer' ? notice.setting?.transfer?.email : null;
    await sendReminderCopies(config, account, facts, substitutionsFor, [beneficiary]);
  }
  // A reminder refused for good backs off (see the sweep); a blocked mail is sent once anyway.
  return kind === 'reminder' && outcome === 'rejected' && permanent ? 'refused' : outcome;
}

/**
 * The suspension mail (or the final notice the day before the erasure), copied
 * to the account's other proved addresses once the primary's went out: the
 * reminder's variables with the erasure date (`ERASE_DATE`, `DAYS_LEFT` to it),
 * `GRACE_DAYS`, `FINAL_NOTICE`.
 */
async function sendSuspendedMail (config: ConfigLike, account: SweepAccount, facts: AccountFacts, notice: Notice) {
  const s = notice.bookkeeping.suspended;
  if (s == null) throw new Error('a suspension mail for an account that is not suspended');
  const substitutionsFor = (lang: string) => ({
    ...reminderSubstitutions(config, account, notice, lang, {}),
    SUSPENSION: 'true',
    ERASE_DATE: formatInstant(s.eraseAt, lang),
    DAYS_LEFT: String(Math.max(0, Math.ceil((s.eraseAt - notice.now) / DAY_SECONDS))),
    GRACE_DAYS: String(Math.round((s.eraseAt - s.at) / DAY_SECONDS)),
    FINAL_NOTICE: notice.final === true ? 'true' : ''
  });
  const outcome = await sendAutoDeletionMail(config, 'suspended', account, facts, substitutionsFor);
  if (outcome === 'sent') await sendReminderCopies(config, account, facts, substitutionsFor, [], 'suspended');
  return outcome;
}

/** The confirmation of a suspension lifted by a change of policy (`REACTIVATED`). */
async function sendReactivatedMail (config: ConfigLike, account: SweepAccount, facts: AccountFacts, notice: LiftNotice) {
  const schedule = { policy: notice.policy, evaluation: { bookkeeping: notice.bookkeeping, reminder: null, due: false } };
  const transfer = await transferVars(config, account, notice.policy?.action === 'transfer' ? notice.setting : null);
  return await sendAutoDeletionMail(config, 'scheduled', account, facts, (lang) => ({
    ...confirmationSubstitutions(config, account, schedule, lang, notice.now),
    ...transfer,
    BY_OPERATOR: '',
    OPERATOR_REASON: '',
    REACTIVATED: 'true',
    DATE_CLEARED: notice.dateCleared === true ? 'true' : ''
  }));
}

/**
 * Row of a suspension (`account.autoDeletion.suspend`), or of its lift by a
 * change of policy (`account.autoDeletion.reactivateByPolicy`), in the
 * account's own trail (the account still exists). Never an address.
 */
async function auditSuspension (config: ConfigLike, account: SweepAccount, act: 'suspend' | 'reactivateByPolicy', record: SuspensionRecord): Promise<void> {
  if (config.get('audit:active') !== true) return;
  const action = act === 'suspend' ? SUSPEND_AUDIT_ACTION : REACTIVATE_BY_POLICY_AUDIT_ACTION;
  const auditSingleton = (await import('audit')).default;
  const C = auditSingleton.CONSTANTS;
  const now = timestamp.now();
  await auditSingleton.eventForUser(account.id, {
    id: cuid(),
    createdBy: 'system',
    modifiedBy: 'system',
    streamIds: [C.ACTION_STREAM_ID_PREFIX + action],
    time: now,
    endTime: now,
    created: now,
    modified: now,
    trashed: false,
    type: 'audit-log/account-auto-deletion',
    content: { action, source: { name: 'system' }, record }
  }, action);
}

/**
 * Why a deletion is on hold (the blocked mail): `BLOCKED_REASON` and one flag
 * per known case; the template falls back to a neutral text for the others.
 */
function blockedSubstitutions (blocked: Notice['bookkeeping']['blocked']): Record<string, string> {
  const reason = blocked?.reason ?? '';
  return {
    BLOCKED_REASON: reason,
    BLOCKED_DELEGATION: reason === 'deletion-guard' && blocked?.guard === 'delegation' ? 'true' : '',
    BLOCKED_SELF_DELETION: reason === 'self-deletion-disabled' ? 'true' : ''
  };
}

/**
 * Audit row of an erasure in the account's own trail, written before the
 * erasure starts. Only where the trail outlives the account
 * (`audit.onUserDelete: keep`); otherwise it would go with the account and
 * the WARN log lines are the record. Without the username: the record
 * outlives the account (the log lines name it, for the operator). The
 * storage is waited for at most `erasureRecordWait.ms`: past it the record
 * counts as lost and the erasure starts all the same.
 */
async function auditErasure (config: ConfigLike, account: SweepAccount, record: ErasureRecord): Promise<void> {
  if (config.get('audit:active') !== true || config.get('audit:onUserDelete') !== 'keep') return;
  const { username: _username, ...kept } = record;
  const auditSingleton = (await import('audit')).default;
  const C = auditSingleton.CONSTANTS;
  const now = timestamp.now();
  await auditSingleton.eventForUser(account.id, {
    id: cuid(),
    createdBy: 'system',
    modifiedBy: 'system',
    streamIds: [C.ACTION_STREAM_ID_PREFIX + ERASURE_AUDIT_ACTION],
    time: now,
    endTime: now,
    created: now,
    modified: now,
    trashed: false,
    type: 'audit-log/account-auto-deletion',
    content: { action: ERASURE_AUDIT_ACTION, source: { name: 'system' }, record: kept }
  }, ERASURE_AUDIT_ACTION, 'event', erasureRecordWait.ms);
}

const UNDECIDED_KEYS = new Set(['unavailable', 'uncheckedRelationships', 'guard']);
/**
 * An objection that only says its guard could not decide or failed
 * (`guard-unavailable`); one that also names what it objects to (with some
 * relationships unchecked) is a `deletion-guard` objection.
 */
function undecidedOnly (objection: { data?: Record<string, unknown> }): boolean {
  const data = objection.data;
  return data?.unavailable === true && Object.keys(data).every((k) => UNDECIDED_KEYS.has(k));
}

/**
 * The sweep's `loadFacts`, with the email rows read at most once per pass
 * (`beginPass` starts a pass): in cleartext mode the held-address check of
 * each account then looks the address up in those rows instead of scanning
 * the platform's email rows once per account. In hashed mode no rows are read
 * (each account's check stays one exact read). The rows are read when the
 * first account needs them; a failed read fails the accounts of the pass that
 * need them, as a failed lookup did.
 */
export function createPassFactsLoader (config: ConfigLike, now: () => number): { beginPass: () => void, loadFacts: (account: SweepAccount) => Promise<AccountFacts> } {
  let emailRows: Promise<EmailRowsIndex | null> | null = null;
  const passEmailRows = (): Promise<EmailRowsIndex | null> => {
    emailRows ??= getPlatform().then((platform) => platform.getUniqueValueIndex('email'));
    return emailRows;
  };
  return {
    beginPass: () => { emailRows = null; },
    loadFacts: (account) => loadAccountFacts(config, account, now(), passEmailRows)
  };
}

/**
 * What the sweep's `evaluationFingerprint` digests: the auto-deletion settings
 * in effect (from the files or the platform store) but the pass interval and
 * cap, whether mail can be sent, and the triggers and actions the holders may
 * use (account use recorded, self-deletion allowed). A change of any of them
 * makes the next pass a full one. A digest: the settings hold key material.
 */
export function evaluationFingerprint (config: ConfigLike): string {
  const { sweepIntervalMs: _interval, maxDeletionsPerPass: _cap, ...settings } = autoDeletionConfig(config);
  const inputs = { settings, mailOk: describeMailCapability(config).ok, triggers: availableTriggers(config), actions: availableActions(config) };
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}

/** The sweep with its real dependencies; tests replace some (clock, mailer, list of accounts). */
export async function createAccountAutoDeletionSweep (config: ConfigLike, overrides: Partial<SweepDeps<AccountFacts>> = {}): Promise<AutoDeletionSweep> {
  const logger = getLogger('account-auto-deletion');
  const storageLayer = await getStorageLayer();
  const state = await getState();
  const deletion = new Deletion(null, storageLayer, config);
  // Activity is read against the sweep's clock: a use time past it is not use.
  const now = overrides.now ?? (() => timestamp.now());
  const passFacts = createPassFactsLoader(config, now);
  return createAutoDeletionSweep<AccountFacts>({
    getConfig: () => autoDeletionConfig(config),
    listAccounts: async () => await (await getUsersRepository()).getAllUsersIdAndName() as SweepAccount[],
    // A few reads over all the accounts instead of two per account: those with nothing to look at are left out.
    loadHints: (userIds) => state.loadHints(userIds),
    evaluationFingerprint: () => evaluationFingerprint(config),
    listPendingErasures: async () => await (await getErasuresLocal()).listAll(),
    state,
    loadFacts: passFacts.loadFacts,
    beginPass: passFacts.beginPass,
    readActivity: (account) => getActivity(storageLayer.accesses as unknown as ActivityAccessesRepo, account, now(), { countApps: autoDeletionConfig(config).inactivity.countAppUse }),
    sendReminder: (account, facts, notice) => sendScheduleMail(config, 'reminder', account, facts, notice),
    sendBlocked: async (account, facts, notice) => {
      const outcome = await sendScheduleMail(config, 'blocked', account, facts, notice);
      return outcome === 'refused' ? 'rejected' : outcome;
    },
    sendTransferMail: (account, facts, notice) => sendTransferMail(config, account, facts, notice),
    delegationOf: async (account, claimedBy) => {
      const delegation = getTransferDelegation();
      if (delegation == null) return 'none';
      const rel = await delegation.stateOf(account, claimedBy.username);
      return rel.status === 'active' ? 'active' : rel.status === 'invite' ? 'invite' : 'none';
    },
    withdrawInvite: async (account, claimedBy) => {
      await getTransferDelegation()?.withdraw(account, claimedBy.username);
    },
    checkErasable: async (account) => {
      // The checks auth.delete runs before erasing. An inaccessible user
      // directory is the operator's to fix: it throws (logged, retried).
      const context = { user: { id: account.id, username: account.username } };
      await new Promise<void>((resolve, reject) => {
        deletion.validateUserFilepaths(context, {}, {}, (err?: unknown) => (err != null ? reject(err) : resolve()));
      });
      // Fail closed and strict: a guard that fails or cannot decide (another
      // core does not answer) holds the erasure, asked again next pass.
      const objections = await runDeletionGuards(account, logger, { failClosed: true, strict: true });
      if (objections.length === 0) return null;
      const message = objections.map((o) => o.message).join('; ');
      const objected = objections.filter((o) => !undecidedOnly(o));
      const first = objected[0] ?? objections[0];
      const guard = typeof first.data?.guard === 'string' ? first.data.guard : undefined;
      return { reason: objected.length > 0 ? 'deletion-guard' : 'guard-unavailable', message, guard };
    },
    erase: (account, { trigger, resume, confirm }) => deletion.eraseAccount(account, resume === true ? { teardown: true, resumeOnly: true } : { teardown: true, trigger, confirm }),
    recordErasure: (account, record) => auditErasure(config, account, record),
    sendSuspended: (account, facts, notice) => sendSuspendedMail(config, account, facts, notice),
    sendReactivated: (account, facts, notice) => sendReactivatedMail(config, account, facts, notice),
    // Every process drops what it cached of the account, the lock included.
    onSuspensionChange: (account) => { cache.unsetUserData(account.id); },
    // A use this soon after a suspension may predate the lock in some process.
    lockSettleSeconds: () => Math.max(LOCK_SETTLE_SECONDS, platformConfigPollSeconds(config)),
    recordSuspension: (account, act, record) => auditSuspension(config, account, act, record),
    linkKeyId: () => transferLinkKeyId(config),
    // After a change of the key root or during a re-key of the identities: the platform row and this configuration
    // say whether links are to be mailed again here. Once that is over (auth.keyRootPrevious or
    // account.autoDeletion.transfer.identitySecretsKeyPrevious removed), this core's row says so (`released`), with
    // what its last count still found waiting.
    linkRenewal: async () => {
      const kv = storages.platformDB as unknown as KeyRootKv | null | undefined;
      if (kv == null) return null;
      const { renewal, changedAt } = await transferLinksRenewal(kv, config);
      if (renewal === 'released' || renewal === 'ended') {
        const released = await releaseTransferLinksRow(kv, String(config.get('core:id') ?? 'single'), Math.round(now() * 1000), changedAt ?? 0,
          { onlyAfterReport: renewal === 'ended' });
        if (released != null && ((released.left ?? 0) > 0 || (released.unprocessed ?? 0) > 0)) {
          const removed = renewal === 'released'
            ? 'the former key (auth.keyRootPrevious or account.autoDeletion.transfer.identitySecretsKeyPrevious) was removed'
            : 'account.autoDeletion.transfer.identitySecretsKeyPrevious was removed (or a change of the key root aborted)';
          (overrides.logger ?? logger).warn(`key root: ${removed} while ${released.left ?? 0} account transfer(s) still waited ` +
            `for their links mailed again (and ${released.unprocessed ?? 0} account(s) were not processed in the last pass): ` +
            'they are not mailed again now, and a link made under the removed key no longer verifies (after an aborted change ' +
            'of the key root, one made under the root in effect still does).');
        }
      }
      if (renewal !== 'renew') return null;
      return { renews: transferLinksOutliveRoot(config) };
    },
    reportLinkRenewal: async (report) => {
      const kv = storages.platformDB as unknown as KeyRootKv | null | undefined;
      if (kv == null) return;
      await writeTransferLinksRow(kv, String(config.get('core:id') ?? 'single'), { ...report, at: Math.round(report.at * 1000) });
    },
    now,
    logger,
    ...overrides
  });
}

/**
 * Remove the erasure-ledger records older than
 * `accountErasure.ledger.retentionDays` (0 keeps them). Run after each sweep
 * pass, on every core: the deletes are idempotent. Returns how many went.
 */
export async function purgeErasureLedger (config: ConfigLike, now: number = Date.now()): Promise<number> {
  const ledger = erasureLedgerConfig(config);
  if (ledger.retentionDays === 0) return 0;
  const removed = await purgeExpiredErasureRecords(await getPlatform(), ledger.retentionDays, now);
  if (removed > 0) getLogger('account-auto-deletion').info(`erasure ledger: ${removed} record(s) older than ${ledger.retentionDays} days removed`);
  return removed;
}

export const RETENTION_EXPIRED_ACT = 'admin.managedStorage.retentionExpired';
const NO_TRACING = Object.freeze({ startSpan () {}, finishSpan () {}, logForSpan () {} });

/**
 * Purge the retained managed data (data of erased accounts) older than
 * `managedStorage.retentionDays` (null: kept until purged through the
 * /system route), on this core, when it mounts the managed store. A record
 * whose id is a live account of this core is skipped (logged). Each purge is
 * recorded in the platform trail (`admin.managedStorage.retentionExpired`,
 * subject `system`, the account by id). Run after each sweep pass, whatever
 * the auto-deletion setting. Returns how many accounts' data went.
 */
export async function purgeExpiredManagedData (config: ConfigLike, now: number = timestamp.now()): Promise<number> {
  const { retentionDays } = managedRetentionConfig(config);
  if (retentionDays == null || !managedStoreMounted()) return 0;
  const logger = getLogger('managed-storage');
  const { purged, skippedLive } = await purgeExpiredRetained(managedStorage(), {
    retentionDays,
    now,
    isLive: isLiveAccount,
    onPurged: async (p) => {
      const context: AdminAuditContext & Record<string, unknown> = {
        methodId: RETENTION_EXPIRED_ACT,
        access: { id: 'system' },
        auditIntegrityPayload: { subject: { via: 'system' } },
        source: { name: 'system' },
        tracing: NO_TRACING
      };
      // Never throws (a record not written is logged): the pass goes on.
      await recordAdminAct(context, RETENTION_EXPIRED_ACT, { target: { userId: p.userId }, result: { deletedAt: p.deletedAt, streams: p.streams, events: p.events } });
    }
  });
  if (skippedLive.length > 0) {
    logger.warn(`managed storage retention: ${skippedLive.length} retention record(s) older than ${retentionDays} days left alone: their id is a live account of this core (${skippedLive.join(', ')})`);
  }
  if (purged.length > 0) logger.info(`managed storage retention: the retained data of ${purged.length} erased account(s) older than ${retentionDays} days purged`);
  return purged.length;
}

export const ORPHAN_ADOPTED_ACT = 'admin.managedStorage.orphanAdopted';

/** This process's orphan candidates, from one pass to the next. */
const orphanPassState: OrphanPassState = { candidates: new Set() };

/**
 * What the erasure ledger says of `userId`: its erasure's start (seconds, as
 * the erasure step dates a retention record), the keyed hash of its username
 * and the core. Null when there is no ledger key, no record, or a record
 * marked restored (that erasure was withdrawn). A failed read throws.
 */
async function ledgerFactsOf (config: ConfigLike, userId: string): Promise<LedgerFacts | null> {
  let key: ReturnType<typeof ledgerKey>;
  try {
    key = ledgerKey(config);
  } catch {
    return null;
  }
  const row = await readErasureRecord(await getPlatform(), key, userId);
  if (row == null || row.restoredAt != null) return null;
  const startedAt = typeof row.startedAt === 'number' ? row.startedAt : row.deletedAt;
  return { deletedAt: startedAt / 1000, usernameHash: row.usernameHash, usernameHashKeyId: row.keyId, coreId: row.coreId ?? null };
}

/**
 * Adopt the orphan managed data of this core (rows of an id that is neither a
 * live account, nor retained, nor under an erasure in progress) into
 * retention, on its second sighting by this process (see `adoptOrphans`).
 * Never purges data for looking orphaned (an id without live rows is only
 * cleaned of its deletion records). Each adoption is recorded in the platform
 * trail (`admin.managedStorage.orphanAdopted`, subject `system`, the account
 * by id). Run after each sweep pass, before the retention pass, whenever the
 * store is mounted. Returns the pass's result (null: store not mounted).
 */
export async function adoptOrphanManagedData (config: ConfigLike, options: { now?: number, state?: OrphanPassState } = {}): Promise<Awaited<ReturnType<typeof adoptOrphans>> | null> {
  if (!managedStoreMounted()) return null;
  const logger = getLogger('managed-storage');
  let coreId: string | null = null;
  try {
    coreId = (await getPlatform()).coreId ?? null;
  } catch {
    coreId = null;
  }
  const erasures = await getErasuresLocal();
  const store: ManagedOrphanStore = managedStorage();
  const result = await adoptOrphans(store, {
    state: options.state ?? orphanPassState,
    listLiveIds: async () => (await (await getUsersRepository()).getAllUsersIdAndName()).map((u: { id: string }) => u.id),
    isLive: isLiveAccount,
    erasureInProgress: async (userId) => (await erasures.get(userId)) != null,
    ledgerFacts: (userId) => ledgerFactsOf(config, userId),
    isIdForm: isUserIdForm,
    coreId,
    now: options.now ?? timestamp.now(),
    onAdopted: async (a) => {
      const context: AdminAuditContext & Record<string, unknown> = {
        methodId: ORPHAN_ADOPTED_ACT,
        access: { id: 'system' },
        auditIntegrityPayload: { subject: { via: 'system' } },
        source: { name: 'system' },
        tracing: NO_TRACING
      };
      // Never throws (a record not written is logged): the pass goes on.
      await recordAdminAct(context, ORPHAN_ADOPTED_ACT, { target: { userId: a.userId }, result: { streams: a.streams, events: a.events, deletedAtSource: a.deletedAtSource } });
    }
  });
  if (result.adopted.length > 0) {
    logger.warn(`managed storage: the managed data of ${result.adopted.length} id(s) with no account, retention record nor erasure in progress on this core ` +
      `adopted into retention (${result.adopted.map((a) => a.userId).join(', ')}): listed, read and purged through the retained-data routes`);
  }
  if (result.cleaned.length > 0) logger.info(`managed storage: deletion records of ${result.cleaned.length} id(s) with no live managed data removed`);
  if (result.unchecked.length > 0) logger.warn(`managed storage: ${result.unchecked.length} id(s) with managed data not checked for adoption (a read failed), asked again next pass`);
  return result;
}

/**
 * Start the sweep: first pass after a boot delay, then one pass every
 * `sweepIntervalMs` after the previous one ended (passes never overlap).
 * With the feature off (`account.autoDeletion.enabled: false`) a pass only
 * completes the account erasures left unfinished (by `auth.delete` too).
 * Each pass is followed by the erasure ledger retention, the adoption of
 * orphan managed data, the retention of the managed data of erased accounts,
 * the retention of this core's platform trail, that of the accounts' audit
 * trails, the scrub of expired shared secrets and the retention of the event
 * deletion records (all run whatever the feature setting).
 */
export async function startAccountAutoDeletionSweep (config: ConfigLike, options: { firstPassDelayMs?: number } = {}): Promise<{ stop: () => void; sweep: AutoDeletionSweep }> {
  const logger = getLogger('account-auto-deletion');
  const adConfig = autoDeletionConfig(config);
  if (!adConfig.enabled) {
    logger.info('account auto-deletion is off (account.autoDeletion.enabled: false): the sweep only completes unfinished account erasures');
  }
  const sweep = await createAccountAutoDeletionSweep(config);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      // a background pass is not a request: no request time limit
      storages.runMaintenance(() => sweep.runPass())
        .catch((err: unknown) => logger.error('account auto-deletion sweep failed: ' + (err instanceof Error ? err.message : String(err))))
        .then(() => purgeErasureLedger(config))
        .catch((err: unknown) => logger.error('erasure ledger retention pass failed: ' + (err instanceof Error ? err.message : String(err))))
        // Managed data of no account, retention record nor erasure: adopted into retention.
        .then(() => storages.runMaintenance(() => adoptOrphanManagedData(config)))
        .catch((err: unknown) => logger.error('managed storage orphan pass failed: ' + (err instanceof Error ? err.message : String(err))))
        // Retained managed data past managedStorage.retentionDays.
        .then(() => storages.runMaintenance(() => purgeExpiredManagedData(config)))
        .catch((err: unknown) => logger.error('managed storage retention pass failed: ' + (err instanceof Error ? err.message : String(err))))
        // This core's platform trail past audit.platformTrail.retentionDays (once a day).
        .then(() => storages.runMaintenance(() => prunePlatformTrailPass(config)))
        .catch((err: unknown) => logger.error('platform trail retention pass failed: ' + (err instanceof Error ? err.message : String(err))))
        // The accounts' audit trails past audit.accountTrails.retentionDays (once a day, within a budget).
        .then(() => storages.runMaintenance(() => pruneAccountTrailsPass(config)))
        .catch((err: unknown) => logger.error('account trails retention pass failed: ' + (err instanceof Error ? err.message : String(err))))
        // Expired shared secrets nobody retrieved: their payload is dropped.
        .then(() => storages.runMaintenance(() => scrubExpiredSharedSecrets()))
        .catch((err: unknown) => logger.error('expired shared secrets pass failed: ' + (err instanceof Error ? err.message : String(err))))
        // Event deletion records past versioning.deletionRecords.retentionDays (once a day).
        .then(() => storages.runMaintenance(() => purgeEventDeletionRecordsPass(config)))
        .catch((err: unknown) => logger.error('event deletion records retention pass failed: ' + (err instanceof Error ? err.message : String(err))))
        .finally(() => schedule(adConfig.sweepIntervalMs));
    }, delayMs);
    timer.unref();
  };
  schedule(options.firstPassDelayMs ?? FIRST_PASS_DELAY_MS);
  if (adConfig.enabled) logger.info(`account auto-deletion sweep started: every ${adConfig.sweepIntervalMs} ms${adConfig.dryRun ? ', dry run (nothing is sent, erased or written)' : ''}`);
  return {
    sweep,
    stop: () => {
      stopped = true;
      if (timer != null) clearTimeout(timer);
    }
  };
}
