/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The auto-deletion sweep: one pass over the accounts of this core, applying
 * the schedule engine (`deadline.ts`). Storage, mail, the deletion guards and
 * the erasure come in as dependencies, so the pass runs with a fake clock and
 * a fake mailer in tests.
 *
 * A pass first completes the account erasures left unfinished on this core
 * (whatever started them: this sweep or `auth.delete`), from the core's record
 * of erasures in progress; this runs even with the feature off. Then the
 * settings and schedule rows of the accounts are read in batches
 * (`loadHints`): an account with nothing set is not read on its own, and,
 * outside a full pass, neither is one whose schedule row has nothing due
 * before its first reminder or its deadline (`earliestActionAt`). The first
 * pass of a process is a full one, and so is a pass after a change of what
 * the schedules are judged on (`evaluationFingerprint`). Each pass logs a
 * start line and an end line (its duration and counts). Then, per account
 * looked at:
 *  - nothing applies (no setting, no preset, no bookkeeping): skipped, nothing
 *    read beyond the setting and the bookkeeping, nothing written;
 *  - a reminder is due: the bookkeeping is saved first, then the mail is sent,
 *    then the notice is recorded. A crash between the send and the record
 *    sends that reminder again; none is ever skipped. A recipient the mail
 *    server refuses is logged once per account and lead; a transport failure
 *    stops the mail of the rest of the pass (one summary line), the reminders
 *    stay due for the next one; a mail the core has no template for is not
 *    sent nor recorded, the rest of the pass's mail goes on;
 *  - the account is due: its activity is read again (a sign-in since the
 *    evaluation wins), the deletion guards are asked (a refusal is recorded as
 *    `blocked`, mailed to the holder once, and asked again on every later
 *    pass, silently), the setting and the schedule row are read again, and a
 *    last time once the erasure is recorded as in progress (a change made
 *    meanwhile, by the holder or an administrator, leaves the account to the
 *    next pass), then the account is erased between two WARN log lines.
 *
 * The pass never writes its schedule row over one changed since it read it,
 * and reads the setting, the row and the transfer record again before every
 * act it cannot undo (an erasure, a claim window opening, its end, its
 * cancellation): a change made meanwhile stops the account's pass there.
 * The erasure keeps its own record: one that fails half-way is completed by a
 * later pass.
 *
 * A `transfer` policy runs the same schedule and reminders; when it is due the
 * sweep opens the claim window instead of erasing (`transfer.claimWindowDays`):
 * the beneficiary gets the claim link (sent again 30 and 60 days later), the
 * owner is told. While the window is open, a pass completes the transfer once
 * the claimant controls the account, cancels it when the account was used
 * before a claim (inactivity schedules; the clock restarts), treats an invite
 * gone before its accept as a decline, and at the window end applies the owner's fallback:
 * `keep` lapses the transfer (the account stays), `delete` erases the account
 * as a direct deletion would (guards, self-deletion, the cap).
 *
 * After a change of the key root (`linkRenewal`: declared, or finished while
 * the former root still verifies links), the beneficiary's mail whose links
 * were made under another link key than the one in effect (the claim mail of
 * an open or claimed transfer, the notice at setup of a named one) is sent
 * once more, so that no link depends on the former root. Each pass reports
 * the transfers still waiting for it (`reportLinkRenewal`).
 *
 * With a grace (`suspension.graceDays` above 0), a due `delete` schedule is
 * suspended instead of erased (the same checks first: activity, guards, the
 * last look): the account is locked, its holder mailed, and it is erased
 * `graceDays` later unless its holder reactivates it. While suspended, use of
 * the account is not looked at; a pass sends the suspension mail until it went
 * out and one final notice the day before the erasure (graces of 2 days and
 * more), lifts the suspension when the policy that set it changed or went (an
 * operator's act: the schedule restarts, the holder is mailed), and erases the
 * account once the grace is over, through the same guarded erasure. Transfers
 * are never suspended.
 *
 * A pass still running when the next one is asked for makes that one a no-op.
 * `maxDeletionsPerPass` caps the erasures a pass starts (0: no cap), and with
 * the same number the suspensions it starts; the rest wait for the next pass.
 * `dryRun` logs what would be sent, suspended and erased, sends, suspends,
 * erases and writes nothing (a written bookkeeping would start the clocks the
 * real sweep reads later).
 */

import { createHash } from 'node:crypto';
import type { AutoDeletionConfig } from './config.ts';
import type { Setting, Bookkeeping, TransferRecord, Suspension, AccountHint } from './state.ts';
import { isMaterialChange, sameState } from './state.ts';
import { suspensionStep, suspend, finalNoticeDue } from './suspension.ts';
import type { AccountActivity } from '../accesses/accountActivity.ts';
import { effectivePolicy, evaluate, withNotice, earliestActionAt, ENGINE_BLOCKS, DAY_SECONDS } from './deadline.ts';
import type { Policy, Evaluation } from './deadline.ts';
import { STALE_ERASURE_MS } from '../auth/erasures.ts';
import { newSalt, claimMailDue, windowEnded, linkRenewalDue, linkRenewalWaiting, liveLinkMail } from './transfer.ts';
import { completeTransfer, lapseTransfer, cancelTransfer, finishTransfer } from './transferFlow.ts';
import type { TransferFlowState, TransferNotice, TransferFlowDeps } from './transferFlow.ts';

export type SweepAccount = { id: string; username: string };

/** What the sweep needs to know about an account (callers may pass more). */
export type SweepFacts = {
  activity: AccountActivity;
  /** The account has an email address and the core can send mail. */
  notifiable: boolean;
  /** An operator preset covers this account. */
  presetApplies: boolean;
  /** Account use is recorded; false suspends inactivity schedules (default true). */
  inactivityMeasurable?: boolean;
  /** The holder may delete the account themselves; false holds their own deletion schedules (default true). */
  selfDeletionAllowed?: boolean;
  /** The address the reminders go to (a change of it ends the back-off of a refused reminder). */
  email?: string | null;
};

export type Notice = {
  policy: Policy;
  bookkeeping: Bookkeeping;
  /** The reminder's lead in days (reminders only). */
  leadDays?: number;
  now: number;
  /** The holder's setting (a transfer's beneficiary and fallback). */
  setting?: Setting | null;
  /** A suspension mail: the notice of the day before the erasure. */
  final?: boolean;
};

/** The schedule after a suspension was lifted by a change of policy (none: no schedule left). */
export type LiftNotice = { policy: Policy | null; bookkeeping: Bookkeeping | null; now: number; setting: Setting | null; dateCleared?: boolean };

/** A schedule row of a suspended account. */
export type SuspendedRow = Bookkeeping & { suspended: Suspension };

/** What the record of a suspension, or of its lift by a change of policy, holds. */
export type SuspensionRecord = {
  username: string;
  userId: string;
  trigger: 'date' | 'inactivity';
  source: 'user' | 'operator';
  deadline: number | null;
  deleteAt: number | null;
  suspendedAt: number;
  eraseAt: number;
  /** A lift: why (`policy` changed, or `use` of the account since its suspension). */
  reason?: 'policy' | 'use';
  /** A lift: the policy in effect after it (none: `never`). */
  policyNow?: { source: string; mode: string };
  /** A lift by use: the holder's past date was removed. */
  dateCleared?: boolean;
};

/**
 * `off`: this mail is switched off by the operator (not a failure).
 * `rejected`: the mail server refused this recipient (this account only).
 * `no-template`: the core has no template for this mail (that mail only, the
 * rest of the pass's mail goes on); not sent, so never recorded as a notice.
 * `failed`: the mail could not be handed over (the transport is down).
 */
export type SendOutcome = 'sent' | 'off' | 'rejected' | 'no-template' | 'failed';

/**
 * A reminder's outcome: `refused` is a `rejected` that holds for good (the
 * mail server rejected the address, or another account holds it), not a
 * temporary deferral. The next attempts back off (see `REFUSAL_BACKOFF_MAX_SECONDS`).
 */
export type ReminderOutcome = SendOutcome | 'refused';

/** The longest wait between two attempts of a reminder refused for good. */
export const REFUSAL_BACKOFF_MAX_SECONDS = 7 * DAY_SECONDS;

/** `guard`: the deletion guard that objected, when one did. */
export type Objection = { reason: string; message: string; guard?: string };

export type Trigger = 'date' | 'inactivity' | 'transfer-fallback';

/** The account a transfer was claimed for. */
export type ClaimedBy = NonNullable<TransferRecord['claimedBy']>;

/** An erasure left unfinished, from the core's record of erasures in progress. */
export type PendingErasure = {
  userId: string;
  username: string;
  trigger: string | null;
  /** Epoch ms of its last progress. */
  updatedAt: number;
};

export type ErasureRecord = {
  username: string;
  userId: string;
  trigger: Trigger;
  source: 'user' | 'operator';
  deadline: number | null;
  deleteAt: number | null;
  /** Send times of the notices (the confirmation, when it was the first, the reminders, the suspension mails). */
  notices: number[];
  /** When the account was suspended before its erasure (null: erased at its deadline). */
  suspendedAt: number | null;
};

/**
 * What a pass reports while links are to be mailed again (`linkRenewal`):
 * the transfers still waiting for their mail at its end, those mailed by this
 * pass, and whether this core can mail them (`renews`; false: `waiting`
 * counts every transfer holding a live link, all made under the key root).
 * `off`: the feature is off (no transfer runs). `dryRun`: nothing was mailed,
 * the transfers were counted. `unprocessed`: accounts this pass did not get
 * through (an error, or a change meanwhile), so their transfers are not
 * counted. `mailOff`: transfers waiting because their mail kind is switched
 * off.
 */
export type LinkRenewalReport = {
  waiting: number;
  renewed: number;
  renews: boolean;
  off?: boolean;
  dryRun?: boolean;
  unprocessed?: number;
  mailOff?: number;
  at: number;
};

/** The three levels the sweep writes to (a narrower view than the boiler Logger, so a test can pass a capture). */
type LoggerLike = {
  info: (msg: string, ctx?: Record<string, unknown>) => void;
  warn: (msg: string, ctx?: Record<string, unknown>) => void;
  error: (msg: string, ctx?: Record<string, unknown>) => void;
};

export type SweepState = TransferFlowState;

export type SweepDeps<F extends SweepFacts = SweepFacts> = {
  /** Read at every pass: a config change applies from the next one. */
  getConfig: () => AutoDeletionConfig;
  listAccounts: () => Promise<SweepAccount[]>;
  /**
   * The setting, the schedule row and whether a transfer record exists, of
   * many accounts at once (an account left out has none of the three); null,
   * a throw, or no such dependency: each account is looked at on its own. A
   * snapshot used only to leave accounts out of the pass: an account looked
   * at is read again.
   */
  loadHints?: (userIds: string[]) => Promise<Map<string, AccountHint> | null>;
  /** How many accounts `loadHints` reads at once (default `HINTS_PER_READ`; tests set a small one). */
  hintsPerRead?: number;
  /**
   * A digest of what the schedule engine's results depend on besides each
   * account's own state (the auto-deletion settings but the pass interval and
   * cap, whether mail can be sent, whether use is recorded, whether the holder
   * may delete the account). A pass is a full one (every account with a
   * schedule row looked at) when it differs from the last full pass that ended
   * without a failure in this process, and the first pass of the process is.
   * Without it, or when it throws, every pass is a full one.
   */
  evaluationFingerprint?: () => string;
  /** The erasures in progress on this core. */
  listPendingErasures: () => Promise<PendingErasure[]>;
  state: SweepState;
  loadFacts: (account: SweepAccount) => Promise<F>;
  /** Called at the start of each pass (a `loadFacts` that reads once per pass starts again). */
  beginPass?: () => void;
  /** Activity only, read again right before an erasure. */
  readActivity: (account: SweepAccount) => Promise<AccountActivity>;
  sendReminder: (account: SweepAccount, facts: F, notice: Notice) => Promise<ReminderOutcome>;
  sendBlocked: (account: SweepAccount, facts: F, notice: Notice) => Promise<SendOutcome>;
  /** The transfer mails, to the owner or the beneficiary. */
  sendTransferMail: (account: SweepAccount, facts: F, notice: TransferNotice) => Promise<SendOutcome>;
  /** The delegation of the account to the claimant: `active` completes the transfer. Throws when it cannot be read. */
  delegationOf: (account: SweepAccount, claimedBy: ClaimedBy) => Promise<'active' | 'invite' | 'none'>;
  /** Withdraws the claimant's pending invite (window ended). Best effort. */
  withdrawInvite: (account: SweepAccount, claimedBy: ClaimedBy) => Promise<void>;
  /** The deletion guards' objection, or null. Throws when the erasure cannot be attempted (an operator problem). */
  checkErasable: (account: SweepAccount) => Promise<Objection | null>;
  /**
   * Erases the account, or completes its unfinished erasure. With `resume`,
   * only completes one: false when the account has no record of an
   * unfinished erasure to take over any more (nothing erased). Any other
   * result (`undefined` included) counts as completed. A new erasure calls
   * `confirm` once it is recorded as in progress and before its first step:
   * false withdraws it (nothing erased, result false).
   */
  erase: (account: SweepAccount, options: { trigger?: Trigger; resume?: boolean; confirm?: () => Promise<boolean> }) => Promise<boolean | void>;
  /** Durable record of the erasure (an audit row that outlives the account), written before it starts. */
  recordErasure?: (account: SweepAccount, record: ErasureRecord) => Promise<void>;
  /** The suspension mail (`notice.final`: the notice of the day before the erasure). */
  sendSuspended: (account: SweepAccount, facts: F, notice: Notice) => Promise<SendOutcome>;
  /** The confirmation of a suspension lifted by a change of policy. */
  sendReactivated: (account: SweepAccount, facts: F, notice: LiftNotice) => Promise<SendOutcome>;
  /** The account was suspended or reactivated: what caches its state is told (the lock is read from it). */
  onSuspensionChange: (account: SweepAccount) => void | Promise<void>;
  /**
   * How long, in seconds, the lock may take to reach every process once an
   * account is suspended (default `LOCK_SETTLE_SECONDS`): a use within it does
   * not lift the suspension.
   */
  lockSettleSeconds?: () => number;
  /** Record of a suspension, or of its lift by a change of policy, in the account's own trail. Never throws. */
  recordSuspension?: (account: SweepAccount, act: 'suspend' | 'reactivateByPolicy', record: SuspensionRecord) => Promise<void>;
  /**
   * Id of the link key the beneficiary's mails are made with (`linkKeyId`),
   * null: none. Recorded with each claim mail and notice at setup.
   */
  linkKeyId?: () => string | null;
  /**
   * Read at the start of each pass: null when no link is to be mailed again;
   * else a change of the key root asks for it, and `renews` says whether this
   * core can (false: its link key comes from the key root itself, the links
   * it would mail would not outlive the former root either).
   */
  linkRenewal?: () => Promise<{ renews: boolean } | null>;
  /** The pass's `LinkRenewalReport` (only while `linkRenewal` asks for it, a dry run included). Throws are logged. */
  reportLinkRenewal?: (report: LinkRenewalReport) => Promise<void>;
  /** Pryv seconds. */
  now: () => number;
  logger: LoggerLike;
};

export type PassResult = {
  /** A pass was already running: this one did nothing. */
  skipped: boolean;
  dryRun: boolean;
  /** Accounts a policy or a bookkeeping row applies to. */
  accounts: number;
  reminders: number;
  /** Reminders refused for their recipient. */
  reminderFailures: number;
  /** Reminders refused for good earlier, not tried again this pass (their back-off runs). */
  remindersHeldBack: number;
  remindersOff: number;
  /** Mails not attempted this pass after a transport failure (that one included). */
  mailHeld: number;
  /** Mails not sent because the core has no template for them. */
  mailNoTemplate: number;
  erased: number;
  /** Unfinished erasures completed. */
  completed: number;
  blocked: number;
  /** Due accounts left for the next pass by `maxDeletionsPerPass`. */
  deferred: number;
  /** Accounts whose pass threw (logged), and erasures that failed. */
  failed: number;
  wouldRemind: number;
  wouldErase: number;
  /** Claim windows opened, transfers completed, lapsed (`keep`) and cancelled by account use. */
  transfersOpened: number;
  transfersCompleted: number;
  transfersLapsed: number;
  transfersCancelled: number;
  wouldOpen: number;
  /** Accounts suspended before their erasure, and suspensions lifted by a change of policy. */
  suspended: number;
  reactivated: number;
  wouldSuspend: number;
  /** After a change of the key root: beneficiary mails sent once more, and transfers still waiting for theirs. */
  linksRenewed: number;
  linksWaiting: number;
  /** Of those waiting: their mail kind is switched off. */
  linksMailOff: number;
  /** Accounts this pass did not get through (an error, or a change meanwhile). */
  unprocessed: number;
};

/**
 * The longest the suspension lock takes to reach every process, in seconds:
 * a live socket's re-validation (`oauth.clientRevokeCheckSeconds`, at most
 * 300) and a lost cache bust (`caching.accessMaxAgeSeconds`, at most 300).
 * A grace raised through the platform store reaches the workers within
 * `platform.configPollSeconds` (up to 3600): the core takes the larger of the
 * two (`lockSettleSeconds`).
 */
export const LOCK_SETTLE_SECONDS = 300;

/** An erasure record untouched for this long is no longer running: it is completed. */
export { STALE_ERASURE_MS };

function emptyResult (dryRun: boolean, skipped = false): PassResult {
  return {
    skipped,
    dryRun,
    accounts: 0,
    reminders: 0,
    reminderFailures: 0,
    remindersHeldBack: 0,
    remindersOff: 0,
    mailHeld: 0,
    mailNoTemplate: 0,
    erased: 0,
    completed: 0,
    blocked: 0,
    deferred: 0,
    failed: 0,
    wouldRemind: 0,
    wouldErase: 0,
    transfersOpened: 0,
    transfersCompleted: 0,
    transfersLapsed: 0,
    transfersCancelled: 0,
    wouldOpen: 0,
    suspended: 0,
    reactivated: 0,
    wouldSuspend: 0,
    linksRenewed: 0,
    linksWaiting: 0,
    linksMailOff: 0,
    unprocessed: 0
  };
}

/** The message of `err`, or of the error an API error wraps (its own says only "Unexpected error"). */
function errorText (err: unknown): string {
  const inner = (err as { innerError?: unknown } | null)?.innerError;
  const e = inner instanceof Error ? inner : err;
  return e instanceof Error ? e.message : String(e);
}

function withoutBlocked (b: Bookkeeping): Bookkeeping {
  const { blocked: _blocked, ...rest } = b;
  return rest as Bookkeeping;
}

const isGuardBlock = (blocked: Bookkeeping['blocked'] | undefined): boolean => blocked != null && !ENGINE_BLOCKS.includes(blocked.reason);

/** Accounts whose hints are read at once (`loadHints`), then looked at before the next read. */
const HINTS_PER_READ = 1000;
/** The hint of an account `loadHints` left out: no setting, no schedule row, no transfer record. */
const NO_HINT: AccountHint = Object.freeze({ setting: null, bookkeeping: null, hasTransfer: false }) as AccountHint;

/**
 * What a refusal of the reminders was made against: the address and the
 * setting (a short digest, never the address). Salted with the account's id,
 * so two accounts holding one address get different keys.
 */
function refusalKey (userId: string, facts: SweepFacts, setting: Setting | null): string {
  return createHash('sha256').update(JSON.stringify([userId, facts.email ?? null, setting?.updatedAt ?? null])).digest('hex').slice(0, 16);
}

/**
 * The refusal recorded on `b` still holds and its wait is not over: the
 * account's address and setting are those it was refused for, and the account
 * was not used since.
 */
function heldBack (b: Bookkeeping, userId: string, facts: SweepFacts, setting: Setting | null, now: number): boolean {
  const mark = b.reminders.refused;
  if (mark == null || mark.key !== refusalKey(userId, facts, setting)) return false;
  if (facts.activity.at != null && facts.activity.at > mark.at) return false;
  return now < mark.retryAt;
}

/**
 * `b` with one more refusal for good: the wait before the next attempt
 * doubles at each one in a row (two pass intervals, then four, ...), up to
 * `REFUSAL_BACKOFF_MAX_SECONDS`; a refusal after a change of the account
 * starts the count again.
 */
function withRefusal (b: Bookkeeping, userId: string, facts: SweepFacts, setting: Setting | null, now: number, config: AutoDeletionConfig): Bookkeeping {
  const prev = b.reminders.refused;
  const key = refusalKey(userId, facts, setting);
  const holds = prev != null && prev.key === key && !(facts.activity.at != null && facts.activity.at > prev.at);
  const count = (holds ? prev.count : 0) + 1;
  const wait = Math.min(2 ** count * (config.sweepIntervalMs / 1000), REFUSAL_BACKOFF_MAX_SECONDS);
  return { ...b, reminders: { ...b.reminders, refused: { count, at: now, retryAt: now + wait, key } } };
}

function withoutRefusal (b: Bookkeeping): Bookkeeping {
  if (b.reminders.refused == null) return b;
  const { refused: _refused, ...reminders } = b.reminders;
  return { ...b, reminders };
}

/** No policy applies (no setting and no preset, or the holder's `never`). */
function nothingSet (setting: Setting | null, config: AutoDeletionConfig): boolean {
  return setting == null ? config.inactivity.defaultDays == null : setting.mode === 'never';
}

/**
 * The holder's setting, the schedule row or the transfer record changed
 * while the pass was checking the account (the holder changed their setting,
 * an administrator reset the schedule, a beneficiary claimed): the account's
 * pass stops there, the next pass judges it on what is there then.
 */
class ChangedMeanwhile extends Error {
  /** What was not done, for the log line. */
  readonly act: string;
  constructor (act: string) {
    super('changed while being checked');
    this.act = act;
  }
}

export function createAutoDeletionSweep<F extends SweepFacts> (deps: SweepDeps<F>) {
  const { state, logger } = deps;
  let running = false;
  // Log-once memory, per process: a recipient refused at every pass is
  // reported once, not at every pass.
  const refusedReminders = new Set<string>();
  const refusedNamed = new Set<string>();
  const refusedTransferMails = new Set<string>();
  const refusedSuspensionMails = new Set<string>();

  type PassContext = {
    config: AutoDeletionConfig;
    result: PassResult;
    erasuresStarted: number;
    /** Suspensions started by this pass (capped by `maxDeletionsPerPass` too). */
    suspensionsStarted: number;
    /** A send failed at the transport: no more mail this pass. */
    mailDown: boolean;
    /** Accounts with an erasure in progress: not scheduled again. */
    erasing: Set<string>;
    /** Id of the link key in effect (recorded with the beneficiary's mails), null: none. */
    linkKeyId: string | null;
    /** Links to mail again after a change of the key root (see `linkRenewal`), null: none this pass. */
    renewal: { keyId: string; renews: boolean } | null;
    /** Every account with a schedule row is looked at (see `evaluationFingerprint`). */
    full: boolean;
  };

  // The evaluation fingerprint of the last full pass that ended without a
  // failure and with every account processed, in this process: null until one
  // did, so the first pass of a process (a start, an upgrade) is a full one.
  let fullPassFingerprint: string | null = null;

  /** The fingerprint of this pass's evaluation inputs; null (a full pass) when there is none or it cannot be computed. */
  function readFingerprint (): string | null {
    try {
      return deps.evaluationFingerprint?.() ?? null;
    } catch (err) {
      logger.warn(`auto-deletion sweep: the evaluation settings could not be read, this pass looks at every account with a schedule: ${errorText(err)}`);
      return null;
    }
  }

  async function runPass (): Promise<PassResult> {
    if (running) {
      logger.warn('auto-deletion sweep: the previous pass is still running, this one is skipped');
      return emptyResult(false, true);
    }
    running = true;
    try {
      return await pass();
    } finally {
      running = false;
    }
  }

  async function pass (): Promise<PassResult> {
    const startedMs = Date.now();
    deps.beginPass?.();
    const config = deps.getConfig();
    const ctx: PassContext = {
      config,
      result: emptyResult(config.dryRun),
      erasuresStarted: 0,
      suspensionsStarted: 0,
      mailDown: false,
      erasing: new Set(),
      linkKeyId: readLinkKeyId(),
      renewal: null,
      full: true
    };
    const fingerprint = readFingerprint();
    ctx.full = fingerprint == null || fingerprint !== fullPassFingerprint;
    await completeErasures(ctx);
    // Read in a dry run too: nothing is mailed, the transfers waiting are counted and reported.
    ctx.renewal = await readLinkRenewal(ctx.linkKeyId);
    if (!config.enabled) {
      // No transfer runs: none waits for its links (a claim is refused while the feature is off).
      if (ctx.renewal != null) await reportRenewal(ctx, true);
      logger.info(`auto-deletion sweep: pass ended in ${Date.now() - startedMs} ms, account.autoDeletion.enabled is false: ` +
        `only unfinished erasures were looked at, ${ctx.result.completed} completed, ${ctx.result.failed} failure(s)`);
      return ctx.result;
    }
    const accounts = await deps.listAccounts();
    logger.info(`auto-deletion sweep: pass started, ${accounts.length} account(s) listed, ` +
      (ctx.full ? 'full pass (every account with a schedule is looked at)' : 'accounts with nothing due before their next reminder or deadline are skipped'));
    let visited = 0;
    const perRead = deps.hintsPerRead != null && deps.hintsPerRead > 0 ? deps.hintsPerRead : HINTS_PER_READ;
    const underErasure = accounts.filter((a) => ctx.erasing.has(a.id)).length;
    for (let i = 0; i < accounts.length; i += perRead) {
      const chunk = accounts.slice(i, i + perRead).filter((a) => !ctx.erasing.has(a.id));
      const hints = await readHints(chunk);
      for (const account of chunk) {
        if (hints != null && canSkip(hints.get(account.id) ?? NO_HINT, ctx)) continue;
        visited++;
        try {
          await processAccount(account, ctx);
        } catch (err) {
          // Its transfer, if any, is neither mailed again nor counted: reported as such.
          ctx.result.unprocessed++;
          if (err instanceof ChangedMeanwhile) {
            logger.info(`auto-deletion sweep: the schedule of account "${account.username}" (${account.id}) changed while being checked: ${err.act} left to the next pass`);
            continue;
          }
          ctx.result.failed++;
          logger.error(`auto-deletion sweep: account "${account.username}" (${account.id}) not processed, retried on the next pass: ${errorText(err)}`);
        }
      }
    }
    const r = ctx.result;
    // Later passes skip what this one proved idle, until the evaluation inputs
    // change. An account left to the next pass (a failure, or a change while it
    // was checked) proves nothing: the next pass is a full one again.
    if (ctx.full && r.failed === 0 && r.unprocessed === 0 && fingerprint != null) fullPassFingerprint = fingerprint;
    if (r.dryRun && (r.wouldRemind > 0 || r.wouldErase > 0 || r.wouldOpen > 0)) {
      logger.info(`auto-deletion sweep (dry run): ${r.wouldRemind} reminder(s), ${r.wouldErase} erasure(s) and ${r.wouldOpen} transfer(s) would have been done; nothing was sent, erased or written`);
    }
    if (r.dryRun && r.wouldSuspend > 0) {
      logger.info(`auto-deletion sweep (dry run): ${r.wouldSuspend} account(s) would have been suspended; nothing was locked`);
    }
    if (r.suspended > 0 || r.reactivated > 0) {
      logger.info(`auto-deletion sweep: ${r.suspended} account(s) suspended before their erasure, ${r.reactivated} suspension(s) lifted by a change of policy`);
    }
    if (r.transfersOpened > 0 || r.transfersCompleted > 0 || r.transfersLapsed > 0 || r.transfersCancelled > 0) {
      logger.info(`auto-deletion sweep: transfers: ${r.transfersOpened} claim window(s) opened, ${r.transfersCompleted} completed, ${r.transfersLapsed} lapsed, ${r.transfersCancelled} cancelled by account use`);
    }
    if (ctx.mailDown) {
      logger.warn(`auto-deletion sweep: the mail transport failed; ${r.mailHeld} mail(s) of this pass not sent, sent at the next pass (the deletions they announce wait for them)`);
    }
    if (r.mailNoTemplate > 0) {
      logger.warn(`auto-deletion sweep: ${r.mailNoTemplate} mail(s) of this pass not sent, this core has no template for them (named above); ` +
        'retried at every pass, the deletions they announce wait for them: add the templates with bin/mail.js templates set');
    }
    // Every pass ends with this line, an idle one too: its duration is the measure of the pass.
    logger.info(`auto-deletion sweep: pass ended in ${Date.now() - startedMs} ms, ${accounts.length} account(s) listed, ${visited} looked at, ${accounts.length - visited - underErasure} skipped, ${underErasure} under erasure; ` +
      `${r.accounts} account(s) with a schedule, ${r.reminders} reminder(s) sent, ${r.reminderFailures} refused, ${r.remindersHeldBack} held back after a refusal, ${r.erased} account(s) erased, ${r.completed} unfinished erasure(s) completed, ${r.blocked} newly blocked, ${r.deferred} left for the next pass (maxDeletionsPerPass), ${r.failed} failure(s)`);
    if (r.remindersOff > 0) {
      logger.info(`auto-deletion sweep: ${r.remindersOff} reminder(s) due but services.email.sendAccountDeletionReminder is false: without a first notice, those accounts are not deleted`);
    }
    if (ctx.renewal != null) await reportRenewal(ctx, false);
    return r;
  }

  /**
   * The hints of `chunk` (see `SweepDeps.loadHints`); null when there is no
   * such read or it failed (logged): each account of the chunk is then looked
   * at, as before, never skipped on a guess.
   */
  async function readHints (chunk: SweepAccount[]): Promise<Map<string, AccountHint> | null> {
    if (deps.loadHints == null || chunk.length === 0) return null;
    try {
      return await deps.loadHints(chunk.map((a) => a.id));
    } catch (err) {
      logger.warn(`auto-deletion sweep: the schedules of ${chunk.length} account(s) could not be read at once, each is read on its own in this pass: ${errorText(err)}`);
      return null;
    }
  }

  /**
   * Whether the account needs no look this pass, from its hint:
   *  - nothing applies to it and nothing is left to clean up (the test
   *    `processAccount` starts with, here without its two reads);
   *  - outside a full pass, its schedule row has nothing due before
   *    `earliestActionAt` (its first reminder, else its deadline) and that
   *    instant is still to come. The policy the row was written under must be
   *    the one its setting and the configuration give now; a transfer (a
   *    setting or a record) is always looked at, and so is a row that proves
   *    nothing (see `earliestActionAt`). It still counts in `accounts`.
   */
  function canSkip (hint: AccountHint, ctx: PassContext): boolean {
    const row = hint.bookkeeping;
    if (row == null) return nothingSet(hint.setting, ctx.config);
    if (ctx.full || hint.hasTransfer || hint.setting?.action === 'transfer' || hint.setting?.transfer != null) return false;
    // Without a setting, the preset (the accounts it does not cover any more keep their row until it is judged).
    const policy = effectivePolicy(hint.setting, ctx.config, true);
    const now = deps.now();
    const at = earliestActionAt(row, policy, ctx.config, now);
    if (at == null || !(now < at)) return false;
    ctx.result.accounts++;
    return true;
  }

  function readLinkKeyId (): string | null {
    try {
      return deps.linkKeyId?.() ?? null;
    } catch (err) {
      logger.warn(`auto-deletion sweep: the id of the transfer link key could not be computed, not recorded with this pass's mails: ${errorText(err)}`);
      return null;
    }
  }

  /** Whether links are to be mailed again this pass; a failed read is logged and leaves it to the next pass. */
  async function readLinkRenewal (keyId: string | null): Promise<PassContext['renewal']> {
    if (deps.linkRenewal == null || keyId == null) return null;
    try {
      const asked = await deps.linkRenewal();
      return asked == null ? null : { keyId, renews: asked.renews };
    } catch (err) {
      logger.warn(`auto-deletion sweep: whether transfer links are to be mailed again after a change of the key root could not be read, asked again next pass: ${errorText(err)}`);
      return null;
    }
  }

  /** The pass's report of the links mailed again (`off`: the feature is off, no transfer runs). */
  async function reportRenewal (ctx: PassContext, off: boolean): Promise<void> {
    const r = ctx.result;
    const renews = ctx.renewal?.renews === true;
    const dry = ctx.config.dryRun ? ' (dry run: nothing mailed)' : '';
    if (r.linksRenewed > 0 || r.linksWaiting > 0) {
      logger.info(`auto-deletion sweep${dry}: after the change of the key root or of the transfer identity key, ${r.linksRenewed} transfer beneficiary mail(s) sent once more with links under the link key in effect, ${r.linksWaiting} transfer(s) still waiting for theirs`);
    }
    if (!renews && r.linksWaiting > 0) {
      logger.warn(`auto-deletion sweep: ${r.linksWaiting} open transfer(s) hold links made under the key root, and this core's transfer link key comes from the key root itself ` +
        '(account.autoDeletion.transfer.identitySecretsKey is not set): pin it (node bin/keys.js pin) so that their mails can be sent again here');
    }
    if (r.linksMailOff > 0) {
      logger.warn(`auto-deletion sweep: ${r.linksMailOff} transfer(s) cannot get their links mailed again, their mail kind is switched off ` +
        '(services.email.sendAccountTransferClaim, services.email.sendAccountTransferNamed)');
    }
    if (r.unprocessed > 0) {
      logger.warn(`auto-deletion sweep: ${r.unprocessed} account(s) not processed in this pass (named above): their transfers are not counted in the links waiting`);
    }
    try {
      await deps.reportLinkRenewal?.({
        waiting: r.linksWaiting,
        renewed: r.linksRenewed,
        renews,
        ...(off ? { off: true } : {}),
        ...(ctx.config.dryRun ? { dryRun: true } : {}),
        ...(r.unprocessed > 0 ? { unprocessed: r.unprocessed } : {}),
        ...(r.linksMailOff > 0 ? { mailOff: r.linksMailOff } : {}),
        at: deps.now()
      });
    } catch (err) {
      logger.warn(`auto-deletion sweep: the count of transfers waiting for their links could not be recorded (bin/keys.js change-root status shows the last one): ${errorText(err)}`);
    }
  }

  /** Completes the erasures left unfinished (a failed step, a crash); not counted in the cap. */
  async function completeErasures (ctx: PassContext): Promise<void> {
    let pending: PendingErasure[];
    try {
      pending = await deps.listPendingErasures();
    } catch (err) {
      ctx.result.failed++;
      logger.error(`auto-deletion sweep: the erasures in progress could not be read: ${errorText(err)}`);
      return;
    }
    const nowMs = deps.now() * 1000;
    for (const p of pending) {
      ctx.erasing.add(p.userId);
      // A fresh record is an erasure running right now, elsewhere.
      if (nowMs - p.updatedAt < STALE_ERASURE_MS) continue;
      const account = { id: p.userId, username: p.username };
      if (ctx.config.dryRun) {
        logger.info(`auto-deletion sweep (dry run): would complete the unfinished erasure of account "${p.username}" (${p.userId})`);
        continue;
      }
      const record = { username: p.username, userId: p.userId, trigger: p.trigger };
      logger.warn(`auto-deletion: completing the unfinished erasure of account "${p.username}" (${p.userId}), trigger ${p.trigger ?? 'unknown'}`, record);
      try {
        // Never a new erasure: the record may have gone since it was listed
        // (the account restored from a backup).
        if (await deps.erase(account, { resume: true }) === false) {
          logger.warn(`auto-deletion: nothing erased for account "${p.username}" (${p.userId}), the completion announced above did not run: ` +
            'its unfinished erasure was withdrawn or taken over since it was listed (the account restored from a backup, or the erasure resumed elsewhere)', record);
          continue;
        }
      } catch (err) {
        ctx.result.failed++;
        logger.error(`auto-deletion: the erasure of account "${p.username}" (${p.userId}) failed again, completed on a later pass: ${errorText(err)}`);
        continue;
      }
      ctx.result.completed++;
      logger.warn(`auto-deletion: account "${p.username}" (${p.userId}) erased, trigger ${p.trigger ?? 'unknown'}`, record);
    }
  }

  /** Sends one mail unless the transport already failed this pass. */
  async function send<O extends ReminderOutcome> (ctx: PassContext, mail: () => Promise<O>): Promise<O | 'held'> {
    if (ctx.mailDown) {
      ctx.result.mailHeld++;
      return 'held';
    }
    const outcome = await mail();
    if (outcome === 'failed') {
      ctx.mailDown = true;
      ctx.result.mailHeld++;
    } else if (outcome === 'no-template') {
      // A gap in the template set, not an outage: the other mails go on.
      ctx.result.mailNoTemplate++;
    }
    return outcome;
  }

  async function processAccount (account: SweepAccount, ctx: PassContext): Promise<void> {
    const { config, result } = ctx;
    const setting = await state.getSetting(account.id);
    const prev = await state.getBookkeeping(account.id);
    // Nothing applies and nothing to clean up: the common case, never written.
    if (prev == null && nothingSet(setting, config)) return;

    const facts = await deps.loadFacts(account);
    const policy = effectivePolicy(setting, config, facts.presetApplies);
    if (policy != null && policy.mode !== 'never') result.accounts++;
    let stored = prev;
    const save = async (next: Bookkeeping | null): Promise<void> => {
      if (config.dryRun) return;
      // This pass's row written over one changed since it was read (an
      // administrator's reset during a reminder send) would undo that change.
      if (isMaterialChange(stored, next) && isMaterialChange(stored, await state.getBookkeeping(account.id))) {
        throw new ChangedMeanwhile('its schedule update');
      }
      await state.saveBookkeeping(account.id, stored, next);
      stored = next;
    };
    const current = (): Bookkeeping | null => stored;

    // Suspended: only its reactivation, or a change of the policy that
    // suspended it, gets it out; its use is not looked at any more.
    if (prev?.suspended != null) {
      await runSuspended({ account, ctx, facts, setting, policy, prev: prev as SuspendedRow, save, current });
      return;
    }
    const transfer = policy?.action === 'transfer' ? await state.getTransfer(account.id) : null;

    // A guard refusal holds the engine's `due`: judge the schedule without it,
    // then ask the guards again.
    const guardBlock = isGuardBlock(prev?.blocked) ? prev!.blocked! : null;
    const judge = (activity: AccountActivity): Evaluation => evaluate({
      policy,
      activity,
      prev: guardBlock != null ? withoutBlocked(prev!) : prev,
      now: deps.now(),
      config,
      notifiable: facts.notifiable,
      acknowledgedNoReminders: setting?.acknowledgedNoReminders === true,
      inactivityMeasurable: facts.inactivityMeasurable
    });
    let evaluation = judge(facts.activity);
    let b = evaluation.bookkeeping;
    if (b?.blocked?.reason === 'inactivity-unavailable' && prev?.blocked?.reason !== 'inactivity-unavailable') {
      logger.warn(`auto-deletion sweep: the inactivity schedule of account "${account.username}" (${account.id}) is suspended: account use is not recorded (accessTracking.isActive is false)`);
    }
    // The transfer record as this pass last left it (compared before acting).
    let seenTransfer = transfer;

    // A transfer that ended while the setting that armed it is still there (the
    // process stopped between the two writes): its end is finished, no new
    // window is opened.
    if (policy != null && setting != null && transfer != null && (transfer.status === 'completed' || transfer.status === 'lapsed') &&
        transfer.closedAt != null && setting.updatedAt < transfer.closedAt) {
      if (!config.dryRun) {
        await finishTransfer(flowDeps(ctx), account, transfer);
        logger.warn(`auto-deletion sweep: the ${transfer.status} transfer of account "${account.username}" (${account.id}) was left half-done; finished`);
      }
      return;
    }
    const transferRead = (): TransferRecord | null => seenTransfer;
    if (policy != null && setting != null && transfer != null && (transfer.status === 'open' || transfer.status === 'claimed')) {
      await runWindow({ account, ctx, facts, setting, policy, prev, guardBlock, evaluation, save, current, transferRead }, transfer);
      return;
    }
    if (policy != null && setting?.transfer != null && transfer?.status === 'named' && transfer.namedAt == null &&
        transfer.email === setting.transfer.email && !config.dryRun) {
      // The beneficiary's notice at setup did not go out: tried again.
      const now = deps.now();
      const outcome = await send(ctx, () => deps.sendTransferMail(account, facts, { kind: 'named', to: 'beneficiary', record: transfer, setting, now }));
      if (outcome === 'sent') {
        refusedNamed.delete(account.id);
        seenTransfer = { ...transfer, namedAt: now, ...keyIdOf(ctx, 'namedKeyId') };
        await state.saveTransfer(account.id, seenTransfer);
      } else if (outcome === 'rejected' && !refusedNamed.has(account.id)) {
        refusedNamed.add(account.id);
        logger.warn(`auto-deletion sweep: the mail server refuses the transfer beneficiary of account "${account.username}" (${account.id}); retried at every pass, not logged again`);
      }
    }
    // A notice at setup made under a former link key: its decline link, once more (a dry run counts it).
    if (policy != null && setting?.transfer != null && seenTransfer?.status === 'named' && seenTransfer.namedAt != null &&
        seenTransfer.email === setting.transfer.email) {
      if (config.dryRun) countWaiting(ctx, seenTransfer);
      else seenTransfer = await renewLinks({ account, ctx, facts, setting }, seenTransfer);
    }

    if (evaluation.reminder != null && b != null && policy != null) {
      const leadDays = evaluation.reminder;
      if (config.dryRun) {
        result.wouldRemind++;
        logger.info(`auto-deletion sweep (dry run): would send the ${leadDays}-day reminder to account "${account.username}" (${account.id})`);
      } else if (ctx.mailDown) {
        result.mailHeld++;
      } else if (heldBack(b, account.id, facts, setting, deps.now())) {
        // Refused for good before, the account unchanged since: tried again once its back-off is over.
        result.remindersHeldBack++;
      } else {
        await save(b); // intent first: a crash after the send repeats it, never skips it
        const now = deps.now();
        const notice = { policy, bookkeeping: b, leadDays, now, setting };
        const outcome = await send(ctx, () => deps.sendReminder(account, facts, notice));
        const key = `${account.id}:${b.reminders.deadlineDay}:${leadDays}`;
        if (outcome === 'sent') {
          refusedReminders.delete(key);
          b = withNotice(withoutRefusal(b), now, leadDays);
          await save(b);
          result.reminders++;
        } else if (outcome === 'off') {
          result.remindersOff++;
        } else if (outcome === 'refused') {
          result.reminderFailures++;
          b = withRefusal(b, account.id, facts, setting, now, config);
          if (!refusedReminders.has(key)) {
            refusedReminders.add(key);
            logger.warn(`auto-deletion sweep: the ${leadDays}-day reminder to account "${account.username}" (${account.id}) was refused for good (the address is rejected, or another account holds it); ` +
              `tried again after a wait that doubles at each refusal up to ${REFUSAL_BACKOFF_MAX_SECONDS / DAY_SECONDS} days, at once after a change of the address, of the setting or a use of the account; not logged again`);
          }
        } else if (outcome === 'rejected') {
          result.reminderFailures++;
          if (!refusedReminders.has(key)) {
            refusedReminders.add(key);
            logger.warn(`auto-deletion sweep: the ${leadDays}-day reminder to account "${account.username}" (${account.id}) was refused by the mail server; retried at every pass, not logged again`);
          }
        }
      }
    }

    if (!evaluation.due || b == null || policy == null) {
      await save(b);
      return;
    }

    // Due. A transfer opens its claim window instead (not an erasure: no cap).
    // With a grace the account is suspended instead (capped on its own count).
    const isTransfer = policy.action === 'transfer';
    const suspends = !isTransfer && config.suspension.graceDays > 0;
    const started = suspends ? ctx.suspensionsStarted : ctx.erasuresStarted;
    if (!isTransfer && config.maxDeletionsPerPass > 0 && started >= config.maxDeletionsPerPass) {
      result.deferred++;
      if (guardBlock != null) b = { ...b, blocked: guardBlock };
      await save(b);
      return;
    }
    // A sign-in since the evaluation moves the deadline: judge again.
    const fresh = await deps.readActivity(account);
    if (fresh.at !== facts.activity.at) {
      evaluation = judge(fresh);
      b = evaluation.bookkeeping;
      if (!evaluation.due || b == null) {
        logger.info(`auto-deletion sweep: account "${account.username}" (${account.id}) was used while being checked: not ${isTransfer ? 'transferred' : 'erased'}`);
        await save(b);
        return;
      }
    }
    const p: AccountPass = { account, ctx, facts, setting, policy, prev, guardBlock, evaluation, save, current, transferRead };
    if (isTransfer) {
      await openWindow(p, b, seenTransfer);
      return;
    }

    // A deletion the holder chose needs self-deletion still allowed (the
    // operator may have withdrawn it since); the operator's preset does not.
    // An account a guard protects is held, not suspended (suspending the
    // controller of a delegated account is what the guard prevents).
    const objection = await erasureObjection(p);
    if (objection != null) {
      await hold(p, b, objection);
      return;
    }
    if (suspends) {
      await suspendAccount(p, b);
      return;
    }

    if (config.dryRun) {
      result.wouldErase++;
      logger.info(`auto-deletion sweep (dry run): would erase account "${account.username}" (${account.id}), trigger ${policy.mode}`);
      return;
    }
    await checkUnchanged(p, 'its erasure');
    b = withoutBlocked(b);
    await save(b);
    await erase(p, b);
  }

  /** What one account's pass holds, for the steps below. */
  type AccountPass = {
    account: SweepAccount;
    ctx: PassContext;
    facts: F;
    setting: Setting | null;
    policy: Policy;
    prev: Bookkeeping | null;
    guardBlock: Bookkeeping['blocked'] | null;
    evaluation: Evaluation;
    save: (next: Bookkeeping | null) => Promise<void>;
    /** The schedule row as this pass last left it. */
    current: () => Bookkeeping | null;
    /** The transfer record as this pass last left it (read for a transfer policy only). */
    transferRead: () => TransferRecord | null;
  };

  /**
   * Whether the holder's setting, the schedule row and (for a transfer) the
   * transfer record are still what this pass holds. Read again right before
   * an act that cannot be undone: an erasure (again once its record is open,
   * see `erase`), a claim window opening, a window's end or its cancellation.
   */
  async function isUnchanged (p: AccountPass): Promise<boolean> {
    if (!sameState(await state.getSetting(p.account.id), p.setting)) return false;
    if (isMaterialChange(p.current(), await state.getBookkeeping(p.account.id))) return false;
    if (p.policy.action === 'transfer' && !sameState(await state.getTransfer(p.account.id), p.transferRead())) return false;
    return true;
  }

  /** A change made meanwhile (the holder, an administrator, a claim) stops the account's pass: the next one judges it. */
  async function checkUnchanged (p: AccountPass, act: string): Promise<void> {
    if (!(await isUnchanged(p))) throw new ChangedMeanwhile(act);
  }

  async function erasureObjection (p: AccountPass): Promise<Objection | null> {
    if (p.policy.source === 'user' && p.facts.selfDeletionAllowed === false) {
      return { reason: 'self-deletion-disabled', message: 'user-account.delete no longer lets the holder delete the account' };
    }
    return await deps.checkErasable(p.account);
  }

  /** The erasure is refused: recorded as `blocked`, mailed once, asked again at every pass. */
  async function hold (p: AccountPass, b: Bookkeeping, objection: Objection): Promise<void> {
    const { account, ctx, facts, policy, guardBlock } = p;
    if (ctx.config.dryRun) {
      logger.info(`auto-deletion sweep (dry run): account "${account.username}" (${account.id}) is due, its deletion would be refused: ${objection.message}`);
      return;
    }
    let blocked = guardBlock != null && guardBlock.reason === objection.reason && guardBlock.guard === objection.guard ? guardBlock : null;
    if (blocked == null) {
      blocked = { reason: objection.reason, at: deps.now() };
      if (objection.guard != null) blocked.guard = objection.guard;
      ctx.result.blocked++;
      logger.warn(`auto-deletion sweep: account "${account.username}" (${account.id}) is due but its deletion is refused (${objection.message}); asked again at every pass`);
    }
    let next: Bookkeeping = { ...b, blocked };
    if (blocked.notifiedAt == null && facts.notifiable) {
      const now = deps.now();
      const notice = { policy, bookkeeping: next, now, setting: p.setting };
      if (await send(ctx, () => deps.sendBlocked(account, facts, notice)) === 'sent') {
        next = { ...next, blocked: { ...blocked, notifiedAt: now } };
      }
    }
    await p.save(next);
  }

  type SuspendedPass = {
    account: SweepAccount;
    ctx: PassContext;
    facts: F;
    setting: Setting | null;
    policy: Policy | null;
    prev: SuspendedRow;
    save: (next: Bookkeeping | null) => Promise<void>;
    current: () => Bookkeeping | null;
  };

  function suspensionRecord (account: SweepAccount, row: SuspendedRow): SuspensionRecord {
    return {
      username: account.username,
      userId: account.id,
      trigger: row.appliedPolicy.mode === 'date' ? 'date' : 'inactivity',
      source: row.appliedPolicy.source,
      deadline: row.deadline,
      deleteAt: row.deleteAt ?? row.deadline,
      suspendedAt: row.suspended.at,
      eraseAt: row.suspended.eraseAt
    };
  }

  /** The account's own trail and the cached state: best effort, a failure is logged. */
  async function afterSuspensionChange (account: SweepAccount, act: 'suspend' | 'reactivateByPolicy', record: SuspensionRecord): Promise<void> {
    try {
      await deps.onSuspensionChange(account);
    } catch (err) {
      logger.error(`auto-deletion sweep: the cached state of account "${account.username}" (${account.id}) was not refreshed (it expires by itself): ${errorText(err)}`);
    }
    if (deps.recordSuspension == null) return;
    try {
      const { username: _username, ...kept } = record;
      await deps.recordSuspension(account, act, kept as SuspensionRecord);
    } catch (err) {
      logger.error(`auto-deletion sweep: the ${act} record of account "${account.username}" (${account.id}) was not written: ${errorText(err)}`);
    }
  }

  /** A due `delete` schedule with a grace: the account is locked, its holder mailed. */
  async function suspendAccount (p: AccountPass, b: Bookkeeping): Promise<void> {
    const { account, ctx } = p;
    if (ctx.config.dryRun) {
      ctx.result.wouldSuspend++;
      logger.info(`auto-deletion sweep (dry run): would suspend account "${account.username}" (${account.id}) for ${ctx.config.suspension.graceDays} day(s) before its erasure, trigger ${p.policy.mode}`);
      return;
    }
    await checkUnchanged(p, 'its suspension');
    const row: SuspendedRow = { ...withoutBlocked(b), suspended: suspend(deps.now(), ctx.config.suspension.graceDays) };
    await p.save(row);
    ctx.suspensionsStarted++;
    ctx.result.suspended++;
    const record = suspensionRecord(account, row);
    logger.warn(`auto-deletion: account "${account.username}" (${account.id}) suspended, erased on ${new Date(row.suspended.eraseAt * 1000).toISOString()} unless reactivated, trigger ${record.trigger}`, record);
    await afterSuspensionChange(account, 'suspend', record);
    await sendSuspensionMail(p, row, false);
  }

  /** A pass over a suspended account (see `suspensionStep`). */
  async function runSuspended (s: SuspendedPass): Promise<void> {
    const { account, ctx, facts, setting, policy, prev } = s;
    const { config, result } = ctx;
    // Used since its suspension: the lock was not in force meanwhile (the
    // feature off, the grace set to 0) and its holder is active. A call the
    // lock lets through (sign-in, the schedule, a peer's notice) is not use.
    if (usedSince(facts.activity, prev)) {
      await liftSuspension(s, 'use');
      return;
    }
    const step = suspensionStep({ prev, policy, now: deps.now() });
    if (step === 'wait') return;
    if (step === 'lift') {
      await liftSuspension(s, 'policy');
      return;
    }
    // Any other step: the policy is the one that suspended the account.
    const guardBlock = isGuardBlock(prev.blocked) ? prev.blocked! : null;
    const p: AccountPass = {
      account,
      ctx,
      facts,
      setting,
      policy: policy!,
      prev,
      guardBlock,
      evaluation: { bookkeeping: prev, reminder: null, due: true },
      save: s.save,
      current: s.current,
      transferRead: () => null
    };
    if (step !== 'erase') {
      await sendSuspensionMail(p, prev, step === 'final-notice');
      return;
    }
    // The grace is over: erased as a due account is (cap, guards, last look).
    // A guard's objection holds it, still suspended.
    if (config.maxDeletionsPerPass > 0 && ctx.erasuresStarted >= config.maxDeletionsPerPass) {
      result.deferred++;
      return;
    }
    // A use since the pass read the facts wins, as before any erasure.
    if (usedSince(await deps.readActivity(account), prev)) {
      await liftSuspension(s, 'use');
      return;
    }
    const objection = await erasureObjection(p);
    if (objection != null) {
      await hold(p, prev, objection);
      return;
    }
    if (config.dryRun) {
      result.wouldErase++;
      logger.info(`auto-deletion sweep (dry run): would erase the suspended account "${account.username}" (${account.id}), trigger ${prev.appliedPolicy.mode}`);
      return;
    }
    await checkUnchanged(p, 'its erasure');
    const b = withoutBlocked(prev);
    await s.save(b);
    await erase(p, b);
  }

  /**
   * The suspension goes and the schedule restarts from now, as a new one; the
   * holder is told. `policy`: the policy that suspended the account changed or
   * went (an operator's act: the holder cannot change their setting while
   * suspended). `use`: the account was used since its suspension (the lock was
   * not in force meanwhile); a date the holder chose has passed and is removed,
   * as a reactivation removes it.
   */
  async function liftSuspension (s: SuspendedPass, reason: 'policy' | 'use'): Promise<void> {
    const { account, ctx, facts, prev } = s;
    const why = reason === 'use' ? 'the account was used since its suspension' : 'the policy that set it changed';
    if (ctx.config.dryRun) {
      logger.info(`auto-deletion sweep (dry run): would lift the suspension of account "${account.username}" (${account.id}): ${why}`);
      return;
    }
    let { setting, policy } = s;
    const dateCleared = reason === 'use' && setting?.mode === 'date';
    if (dateCleared) {
      // The row first (the lock goes with it), then the setting: a stop in
      // between leaves the past date, which gets a new minimum notice before
      // any new suspension.
      setting = null;
      policy = effectivePolicy(null, ctx.config, facts.presetApplies);
    }
    const now = deps.now();
    const next = evaluate({
      policy,
      activity: facts.activity,
      prev: null,
      now,
      config: ctx.config,
      notifiable: facts.notifiable,
      acknowledgedNoReminders: setting?.acknowledgedNoReminders === true,
      inactivityMeasurable: facts.inactivityMeasurable
    }).bookkeeping;
    await s.save(next);
    if (dateCleared) await state.setSetting(account.id, null, 'system');
    ctx.result.reactivated++;
    const effective = policy == null || policy.mode === 'never' ? { source: policy?.source ?? 'none', mode: 'never' } : { source: policy.source, mode: policy.mode };
    const record: SuspensionRecord = { ...suspensionRecord(account, prev), reason, policyNow: effective, ...(dateCleared ? { dateCleared } : {}) };
    logger.warn(`auto-deletion: the suspension of account "${account.username}" (${account.id}) lifted: ${why} (now ${effective.source} ${effective.mode}); its schedule restarts`, record);
    await afterSuspensionChange(account, 'reactivateByPolicy', record);
    const outcome = await send(ctx, () => deps.sendReactivated(account, facts, { policy, bookkeeping: next, now, setting, dateCleared }));
    if (outcome === 'sent' && next != null) await s.save(withNotice(next, now));
  }

  /**
   * The account was used after its suspension, past the time the lock takes
   * to reach every process (`lockSettleSeconds`): the lock was not in force
   * meanwhile. A use inside that window (a live socket before its
   * re-validation, a worker the bust has not reached yet, a call
   * authenticated just before the row was written) proves nothing.
   */
  function usedSince (activity: AccountActivity, row: SuspendedRow): boolean {
    const settle = deps.lockSettleSeconds?.() ?? LOCK_SETTLE_SECONDS;
    return activity.at != null && activity.at > row.suspended.at + settle;
  }

  /**
   * The suspension mail, or the final notice: best effort, never moves the
   * erasure. Recorded once sent; one the mail server refuses is retried at
   * every pass, logged once. Sent within the last day, the first mail counts
   * as the final notice too.
   */
  async function sendSuspensionMail (p: AccountPass, row: SuspendedRow, final: boolean): Promise<void> {
    const { account, ctx, facts, policy, setting } = p;
    const kind = final ? 'final notice' : 'suspension mail';
    if (ctx.config.dryRun) {
      logger.info(`auto-deletion sweep (dry run): would send the ${kind} to account "${account.username}" (${account.id})`);
      return;
    }
    const now = deps.now();
    const outcome = await send(ctx, () => deps.sendSuspended(account, facts, { policy, bookkeeping: row, now, setting, final }));
    const key = account.id + ':' + kind;
    if (outcome === 'rejected') {
      if (!refusedSuspensionMails.has(key)) {
        refusedSuspensionMails.add(key);
        logger.warn(`auto-deletion sweep: the ${kind} to account "${account.username}" (${account.id}) was refused by the mail server; retried at every pass, not logged again`);
      }
      return;
    }
    if (outcome !== 'sent') return;
    refusedSuspensionMails.delete(key);
    const suspended = { ...row.suspended };
    if (!final) suspended.notifiedAt = now;
    if (final || finalNoticeDue(row.suspended, now)) suspended.finalNoticeAt = now;
    await p.save({ ...row, suspended });
  }

  function flowDeps (ctx: PassContext): TransferFlowDeps<F> {
    return {
      state,
      config: ctx.config,
      now: deps.now,
      // The flow's mails respect the pass's transport state like the others.
      sendTransferMail: async (account, facts, notice) => {
        const outcome = await send(ctx, () => deps.sendTransferMail(account, facts, notice));
        return outcome === 'held' ? 'failed' : outcome;
      }
    };
  }

  /** The schedule of a transfer is due: open the claim window and tell both. */
  async function openWindow (p: AccountPass, b: Bookkeeping, previous: TransferRecord | null): Promise<void> {
    const { account, ctx, setting } = p;
    const transferSetting = setting?.transfer;
    if (transferSetting == null) throw new Error('a transfer policy without its transfer setting');
    if (ctx.config.dryRun) {
      ctx.result.wouldOpen++;
      logger.info(`auto-deletion sweep (dry run): would open the transfer claim window of account "${account.username}" (${account.id})`);
      return;
    }
    await checkUnchanged(p, 'its claim window');
    const now = deps.now();
    const named = previous?.status === 'named' && previous.email === transferSetting.email ? previous : null;
    let record: TransferRecord = {
      email: transferSetting.email,
      status: 'open',
      createdAt: named?.createdAt ?? now,
      declineSalt: named?.declineSalt ?? newSalt(),
      openedAt: now,
      endsAt: now + ctx.config.transfer.claimWindowDays * DAY_SECONDS,
      claimSalt: newSalt(),
      claimMailsSent: []
    };
    if (named?.namedAt != null) record.namedAt = named.namedAt;
    if (named?.namedKeyId != null) record.namedKeyId = named.namedKeyId;
    await p.save(withoutBlocked(b));
    await state.saveTransfer(account.id, record);
    ctx.result.transfersOpened++;
    logger.warn(`auto-deletion: transfer of account "${account.username}" (${account.id}) started, claim window until ${new Date(record.endsAt! * 1000).toISOString()}`);
    record = await sendClaimMail(p, record);
    await tellOwnerStarted(p, record);
  }

  /** The owner's "started" mail, recorded once sent (retried by later passes). */
  async function tellOwnerStarted (p: AccountPass, record: TransferRecord): Promise<TransferRecord> {
    const now = deps.now();
    const outcome = await send(p.ctx, () => deps.sendTransferMail(p.account, p.facts, { kind: 'started', to: 'owner', record, setting: p.setting, now }));
    logRefused(p.account, 'started', outcome);
    if (outcome !== 'sent' && outcome !== 'off') return record;
    const next = { ...record, ownerToldAt: now };
    await state.saveTransfer(p.account.id, next);
    return next;
  }

  /** A transfer mail the mail server refuses is retried at every pass, logged once. */
  function logRefused (account: SweepAccount, kind: string, outcome: SendOutcome | 'held'): void {
    const key = account.id + ':' + kind;
    if (outcome !== 'rejected') {
      if (outcome === 'sent') refusedTransferMails.delete(key);
      return;
    }
    if (refusedTransferMails.has(key)) return;
    refusedTransferMails.add(key);
    logger.warn(`auto-deletion sweep: the mail server refuses the transfer ${kind} mail of account "${account.username}" (${account.id}); retried at every pass, not logged again`);
  }

  async function sendClaimMail (p: AccountPass, record: TransferRecord): Promise<TransferRecord> {
    const now = deps.now();
    const outcome = await send(p.ctx, () => deps.sendTransferMail(p.account, p.facts, { kind: 'claim', to: 'beneficiary', record, setting: p.setting, now }));
    logRefused(p.account, 'claim', outcome);
    if (outcome !== 'sent') return record;
    const next = { ...record, claimMailsSent: [...(record.claimMailsSent ?? []), now], ...keyIdOf(p.ctx, 'claimMailKeyId') };
    await state.saveTransfer(p.account.id, next);
    return next;
  }

  /** The id of the link key in effect, as the field of the mail just sent (nothing when unknown). */
  function keyIdOf (ctx: PassContext, field: 'claimMailKeyId' | 'namedKeyId'): Partial<TransferRecord> {
    if (ctx.linkKeyId == null) return {};
    return field === 'claimMailKeyId' ? { claimMailKeyId: ctx.linkKeyId } : { namedKeyId: ctx.linkKeyId };
  }

  type RenewPass = { account: SweepAccount; ctx: PassContext; facts: F; setting: Setting | null };

  /**
   * Counts the transfer as waiting for its mail when it still does (see
   * `linkRenewalWaiting`). On a core that cannot mail links again (`renews`
   * false: its link key comes from the key root), every live link is made
   * under that root: each transfer holding one waits.
   */
  function countWaiting (ctx: PassContext, record: TransferRecord): void {
    const renewal = ctx.renewal;
    if (renewal == null) return;
    const now = deps.now();
    const waits = renewal.renews ? linkRenewalWaiting(record, renewal.keyId, now) : liveLinkMail(record, now) != null;
    if (waits) ctx.result.linksWaiting++;
  }

  /**
   * Writes the outcome of a renewal onto the record as it is now: over the
   * marked one when it did not change during the send, else onto the fresh one
   * when it is still the same transfer (same salts), the account's pass then
   * stopping there (`ChangedMeanwhile`, the next pass judges it).
   */
  async function settleRenewal (account: SweepAccount, marked: TransferRecord, apply: (r: TransferRecord) => TransferRecord): Promise<TransferRecord> {
    const fresh = await state.getTransfer(account.id);
    if (sameState(fresh, marked)) {
      const next = apply(marked);
      await state.saveTransfer(account.id, next);
      return next;
    }
    if (fresh != null && fresh.claimSalt === marked.claimSalt && fresh.declineSalt === marked.declineSalt) {
      await state.saveTransfer(account.id, apply(fresh));
    }
    throw new ChangedMeanwhile('the rest of its pass, after the links mailed again to its transfer beneficiary');
  }

  /**
   * Sends once more the beneficiary's mail whose links were made under another
   * link key than the one in effect (`linkRenewalDue`), while a change of the
   * key root, or a re-key of the transfer identities (the link key is derived
   * from the identity key), asks for it. The record is read again first (changed meanwhile:
   * left to the next pass, as every act of the pass) and marked before the
   * send, so that no later pass mails it again. A mail refused for its
   * recipient stays marked and is tried again `LINK_RENEWAL_RETRY_SECONDS`
   * later (so is a mark left by a crash between the send and its record: one
   * more mail then, the price of never skipping it); a mail that certainly did
   * not go out (the transport down, no template, its kind switched off) is
   * unmarked and tried again at the next pass. Not a claim mail: the re-sends
   * of day 30 and 60 and the window are left as they were.
   */
  async function renewLinks (p: RenewPass, record: TransferRecord): Promise<TransferRecord> {
    const { ctx, account } = p;
    const renewal = ctx.renewal;
    if (renewal == null) return record;
    const now = deps.now();
    const kind = linkRenewalDue(record, renewal.keyId, now);
    if (kind == null || !renewal.renews) {
      countWaiting(ctx, record);
      return record;
    }
    if (ctx.mailDown) {
      ctx.result.mailHeld++;
      ctx.result.linksWaiting++;
      return record;
    }
    if (!sameState(await state.getTransfer(account.id), record)) throw new ChangedMeanwhile('the links mailed again to its transfer beneficiary');
    const marked: TransferRecord = { ...record, linkRenewal: { keyId: renewal.keyId, at: now } };
    await state.saveTransfer(account.id, marked);
    const outcome = await send(ctx, () => deps.sendTransferMail(account, p.facts, { kind, to: 'beneficiary', record: marked, setting: p.setting, now }));
    logRefused(account, kind, outcome);
    if (outcome === 'sent') {
      ctx.result.linksRenewed++;
      return await settleRenewal(account, marked, (r) => ({
        ...r,
        linkRenewal: { keyId: renewal.keyId, at: now, doneAt: now },
        ...(kind === 'claim' ? { claimMailKeyId: renewal.keyId } : { namedKeyId: renewal.keyId })
      }));
    }
    ctx.result.linksWaiting++;
    if (outcome === 'rejected') return marked;
    if (outcome === 'off') ctx.result.linksMailOff++;
    // Nothing went out: the mark is taken back, the next pass tries again.
    return await settleRenewal(account, marked, (r) => {
      const { linkRenewal: _mark, ...rest } = r;
      return record.linkRenewal != null ? { ...rest, linkRenewal: record.linkRenewal } : rest;
    });
  }

  /** A claim window is open (or claimed, invite out). */
  async function runWindow (p: AccountPass, record: TransferRecord): Promise<void> {
    const { account, ctx } = p;
    if (ctx.config.dryRun) {
      logger.info(`auto-deletion sweep (dry run): account "${account.username}" (${account.id}) has a transfer claim window open; left as it is`);
      countWaiting(ctx, record);
      return;
    }
    const now = deps.now();
    if (record.status === 'claimed' && record.claimedBy != null) {
      const rel = await deps.delegationOf(account, record.claimedBy);
      if (rel === 'active') {
        await complete(p, record);
        return;
      }
      // The invite that went out is gone (refused by the claimant, or
      // withdrawn): as a decline, the owner's fallback applies now.
      if (rel === 'none' && record.claimedBy.relId != null) {
        logger.info(`auto-deletion sweep: the transfer invite of account "${account.username}" (${account.id}) to "${record.claimedBy.username}" is gone: treated as declined`);
        await endWindow(p, { ...record, endsAt: now, closedReason: 'declined' });
        return;
      }
    }
    // Used before anyone claimed it (inactivity): the transfer is moot, the
    // clock restarts. Judged before the window end: a use in the last interval
    // still wins over the fallback.
    if (await cancelledByUse(p, record, p.facts.activity)) return;
    if (windowEnded(record, now)) {
      await endWindow(p, record);
      return;
    }
    let current = record;
    if (current.ownerToldAt == null) current = await tellOwnerStarted(p, current);
    if (claimMailDue(current, now) != null) {
      // A claim mail due anyway is made under the link key in effect: it renews the links itself.
      countWaiting(ctx, await sendClaimMail(p, current));
      return;
    }
    await renewLinks(p, current);
  }

  async function complete (p: AccountPass, record: TransferRecord): Promise<void> {
    await completeTransfer(flowDeps(p.ctx), p.account, p.facts, record);
    p.ctx.result.transfersCompleted++;
    logger.warn(`auto-deletion: transfer of account "${p.account.username}" (${p.account.id}) completed: "${record.claimedBy?.username}" controls it`);
  }

  /** In inactivity mode, a use of the account after the window opened and before a claim cancels the transfer. */
  async function cancelledByUse (p: AccountPass, record: TransferRecord, activity: AccountActivity): Promise<boolean> {
    if ((record.status !== 'open' && record.status !== 'claimed') || p.policy.mode !== 'inactivity') return false;
    if (activity.at == null || record.openedAt == null || activity.at <= record.openedAt) return false;
    // The writes below are built from this pass's view of the setting.
    await checkUnchanged(p, 'the cancellation of its transfer');
    // A claim not accepted yet has transferred nothing: the owner's use still wins.
    if (record.status === 'claimed' && record.claimedBy != null) {
      if (await deps.delegationOf(p.account, record.claimedBy) !== 'invite') return false;
      try {
        await deps.withdrawInvite(p.account, record.claimedBy);
      } catch (err) {
        logger.warn(`auto-deletion sweep: the pending invite of account "${p.account.username}" (${p.account.id}) to "${record.claimedBy.username}" was not withdrawn: ${errorText(err)}`);
      }
    }
    const reason = activity.by === 'delegate' ? 'delegate-activity' : 'owner-activity';
    const declined = record.closedReason === 'declined';
    await cancelTransfer(flowDeps(p.ctx), p.account, p.facts, record, { reason, mailOwner: true, keepIdentity: !declined });
    // The beneficiary had declined: the schedule goes on as the owner's
    // fallback, never as a transfer to them again.
    if (declined && p.setting != null) {
      const { transfer: _t, ...rest } = p.setting;
      await state.setSetting(p.account.id, { ...rest, action: 'delete', updatedAt: deps.now() }, 'system');
    }
    const evaluation = activity === p.facts.activity
      ? p.evaluation
      : evaluate({
        policy: p.policy,
        activity,
        prev: p.prev,
        now: deps.now(),
        config: p.ctx.config,
        notifiable: p.facts.notifiable,
        acknowledgedNoReminders: p.setting?.acknowledgedNoReminders === true,
        inactivityMeasurable: p.facts.inactivityMeasurable
      });
    await p.save(evaluation.bookkeeping);
    p.ctx.result.transfersCancelled++;
    logger.info(`auto-deletion sweep: transfer of account "${p.account.username}" (${p.account.id}) cancelled: the account was used (${reason})`);
    return true;
  }

  /** The claim window is over (or the beneficiary declined): the owner's fallback. */
  async function endWindow (p: AccountPass, record: TransferRecord): Promise<void> {
    const { account, ctx, facts, setting } = p;
    const flow = flowDeps(ctx);
    // The fallback (`keep` rewrites the setting) follows this pass's view of it.
    await checkUnchanged(p, 'the end of its claim window');
    if (record.status === 'claimed' && record.claimedBy != null) {
      try {
        await deps.withdrawInvite(account, record.claimedBy);
      } catch (err) {
        logger.warn(`auto-deletion sweep: the pending invite of account "${account.username}" (${account.id}) to "${record.claimedBy.username}" was not withdrawn: ${errorText(err)}`);
      }
    }
    if (setting?.transfer?.fallback !== 'delete') {
      await lapseTransfer(flow, account, facts, record, record.closedReason);
      ctx.result.transfersLapsed++;
      logger.warn(`auto-deletion: transfer of account "${account.username}" (${account.id}) lapsed without a claim: the account is kept`);
      return;
    }
    // Fallback `delete`: as a direct deletion (cap, self-deletion, guards).
    if (ctx.config.maxDeletionsPerPass > 0 && ctx.erasuresStarted >= ctx.config.maxDeletionsPerPass) {
      ctx.result.deferred++;
      return;
    }
    const b = p.evaluation.bookkeeping ?? p.prev;
    if (b == null) throw new Error('a transfer window without a schedule');
    // Right before erasing: a use since the pass began wins, and so does an
    // accept already completed. The invite was withdrawn above; if that
    // failed, an accept landing between the read below and the
    // `fallback-delete` mark still passes (milliseconds, the erasure wins),
    // and once the record reads `fallback-delete` a late accept is refused.
    if (await cancelledByUse(p, record, await deps.readActivity(account))) return;
    if (record.claimedBy != null && await deps.delegationOf(account, record.claimedBy) === 'active') {
      await complete(p, record);
      return;
    }
    const objection = await erasureObjection(p);
    if (objection != null) {
      await hold(p, b, objection);
      return;
    }
    await checkUnchanged(p, 'its erasure');
    const cleared = withoutBlocked(b);
    await p.save(cleared);
    await erase(p, cleared, 'transfer-fallback', async () => {
      await state.saveTransfer(account.id, { ...record, status: 'fallback-delete', closedAt: deps.now() });
    });
  }

  /**
   * Erases the account. Once its erasure is recorded as in progress (from
   * then on an administrator's reset sees it and answers so), the setting and
   * the schedule are read a last time before the first step: a change made
   * before that point wins, the record is withdrawn and nothing is erased.
   * `beforeStart` runs after that check (what records the start).
   */
  async function erase (p: AccountPass, b: Bookkeeping, triggerOverride?: Trigger, beforeStart?: () => Promise<void>): Promise<void> {
    const { account, ctx } = p;
    const trigger: Trigger = triggerOverride ?? (b.appliedPolicy.mode === 'date' ? 'date' : 'inactivity');
    const sent = b.reminders.sent.filter((s) => s.skipped !== true).map((s) => s.at);
    const reminders = b.firstNoticeAt != null && !sent.includes(b.firstNoticeAt) ? [b.firstNoticeAt, ...sent] : sent;
    const suspensionMails = [b.suspended?.notifiedAt, b.suspended?.finalNoticeAt].filter((t): t is number => t != null);
    const notices = [...reminders, ...suspensionMails.filter((t, i) => suspensionMails.indexOf(t) === i)];
    const record: ErasureRecord = {
      username: account.username,
      userId: account.id,
      trigger,
      source: b.appliedPolicy.source,
      deadline: b.deadline,
      deleteAt: b.deleteAt ?? b.deadline,
      notices,
      suspendedAt: b.suspended?.at ?? null
    };
    // What records the start: once the last look said go, or after the
    // erasure when `deps.erase` did not ask (an unfinished erasure of the
    // account taken over instead, which completes whatever happened since).
    // `beforeStart` runs only before an erasure: after one, the account and
    // what it would mark are gone, and nothing is written for it.
    let started = false;
    const announce = async (): Promise<void> => {
      started = true;
      ctx.erasuresStarted++;
      logger.warn(`auto-deletion: erasing account "${account.username}" (${account.id}), trigger ${trigger}`, record);
      if (deps.recordErasure != null) {
        try {
          await deps.recordErasure(account, record);
        } catch (err) {
          logger.error(`auto-deletion: the erasure record of account "${account.username}" (${account.id}) was not written: ${errorText(err)}`);
        }
      }
    };
    let lookFailed: unknown = null;
    const confirm = async (): Promise<boolean> => {
      try {
        if (!(await isUnchanged(p))) return false;
        await beforeStart?.();
      } catch (err) {
        // The erasure is withdrawn (not started, no slot taken): judged again next pass.
        lookFailed = err;
        return false;
      }
      await announce();
      return true;
    };
    let done: boolean | void;
    try {
      done = await deps.erase(account, { trigger, confirm });
    } catch (err) {
      ctx.result.failed++;
      logger.error(`auto-deletion: the erasure of account "${account.username}" (${account.id}) failed, completed on a later pass: ${errorText(err)}`);
      return;
    }
    if (done === false) {
      if (lookFailed != null) {
        ctx.result.failed++;
        logger.warn(`auto-deletion sweep: the last check before the erasure of account "${account.username}" (${account.id}) failed (its schedule could not be read again, or its start not recorded): erasure withdrawn, judged again by the next pass: ${errorText(lookFailed)}`);
      } else {
        logger.info(`auto-deletion sweep: the schedule of account "${account.username}" (${account.id}) changed while being checked: its erasure left to the next pass`);
      }
      return;
    }
    if (!started) await announce();
    ctx.result.erased++;
    logger.warn(`auto-deletion: account "${account.username}" (${account.id}) erased, trigger ${trigger}`, record);
  }

  return { runPass, isRunning: () => running };
}

export type AutoDeletionSweep = ReturnType<typeof createAutoDeletionSweep>;
