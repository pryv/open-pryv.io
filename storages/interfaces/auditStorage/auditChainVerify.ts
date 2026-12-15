/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Offline verification of the audit chain (see `auditChain.ts`), on a store
 * opened READ-ONLY: an audit engine that supports it exports
 * `openAuditReadOnly(options)`, which opens nothing but its audit records
 * (no schema creation, no migration, no scrub) and hands out one trail at a
 * time, each read in a single snapshot. What an auditor verifies is evidence:
 * the verifier never changes it.
 *
 * Per trail, the chain is walked in seq order from the lowest seq it holds
 * (expected: 1): every seq that is not the next one is a failure, every row
 * hash is recomputed from the record as stored, every link checked against
 * the row before it (or the genesis, or the restart hash of its own seq), the
 * head against the last row; then the records outside the chain are listed,
 * and every record of the trail must have been met by one of the two reads.
 * The walk follows `seq` only: record times are not in seq order (a record
 * written outside the chain, or by another process, may carry an earlier
 * time), so no check of time along the chain is made.
 *
 * What this proves without signed checkpoints: that no change was made that
 * did not also rewrite everything after it (an edit, a deletion, an insert or
 * a reorder through the records alone). No secret enters a hash: whoever can
 * write the store can recompute the chain, cut its tail and move the head
 * back, or drop the chain's tables.
 *
 * Signed checkpoints (when the store has them) close part of that gap: each
 * stored checkpoint must name a chain row as it is (`checkpoint-mismatch`
 * otherwise: the chain was rewritten after it was signed), and its signature
 * is checked against the public keys given (`--pubkey`, matched by key id).
 * Anchor lines (`--anchors`, copies kept outside the store) must each match
 * the chain and a stored checkpoint: they find a rewrite that also removed
 * the checkpoints, and a cut tail. A checkpoint below what is kept of a
 * trail cannot be checked and is counted only.
 *
 * A trail's oldest records may be removed by a retention (the platform
 * trail's, the accounts' trails'), each prune leaving an anchor (a
 * checkpoint, reason `prune`) at its cut, a seq ceiling below which no
 * chained record is kept: the chain is walked from the latest one (with keys
 * given, the latest they signed); a chain row left at or below it is the rest
 * of an interrupted removal (its own hash checked, one `below-cut` WARN). The
 * record of that prune (`admin.platformTrail.pruned` on the platform trail,
 * `account.auditPruned` on an account's, never the other) must say the chain
 * was whole below it (from genesis, or from an anchor that said so in turn):
 * a cut made with no anchor stays a `seq-gap` for good; with keys given,
 * every earlier anchor that record lists as `unverified` (not signed by the
 * key of the process that pruned) must be a stored `prune` checkpoint signed
 * by a key given, else `seq-gap` too. The same walk, over a range, is what
 * the server runs before it signs a cut (`verifyChainRange`). With
 * `noAccountCuts` (a platform that keeps the accounts' trails), a prune
 * anchor stored on an account's trail is a failure (`unexpected-cut`) and
 * that trail is walked from seq 1.
 *
 * Classes of findings:
 * - FAIL: `row-mismatch`, `row-missing`, `link-broken`, `seq-gap`,
 *   `genesis-mismatch`, `genesis-unverifiable`, `head-mismatch`, `restart`,
 *   `unchained-row`, `checkpoint-mismatch`, `checkpoint-bad-signature`,
 *   `anchor-mismatch`, `unexpected-cut` (with `noAccountCuts` only);
 * - WARN: `no-chain` (a trail without a head row nor a chain row: never
 *   called verified), `row-hidden`, `unsigned-cut` (a prune anchor written
 *   without a key), `unsigned-checkpoint`, `unknown-key` (signed by a key not
 *   given), `below-cut` (chain rows left at or below the start anchor), with
 *   public keys given: `no-checkpoint` (none signed by them)
 *   and `tail-unsigned` (the records after the last one they signed);
 *   `anchored-trail-absent` (anchors of a trail the store no longer holds,
 *   on the report, not on a trail);
 * - ERROR: `store-unreadable` (the trail could not be read).
 *
 * Output is bounded: id lists are capped (`ID_LIST_MAX`, `idsTruncated`,
 * counts exact), findings of one class in one trail too (`FINDINGS_PER_CLASS_MAX`,
 * then one finding carrying `suppressed`).
 *
 * Information beside the findings, per trail: the records before the chain
 * (counted), the chained `restore` rows (imported history, not witnessed:
 * their count and `restoreRanges`, the runs of their seqs with the records at
 * both ends, capped at RESTORE_RANGES_MAX).
 */

import type { KeyObject } from 'node:crypto';
import type { AuditChainHead, AuditChainRow, AuditCheckpoint, AuditAnchorLine } from './auditChain.ts';
import { CHAIN_VERSION, ORIGINS, canonicalAuditRecord, rowHash, genesisHash, restartHash, checkpointSignatureValid } from './auditChain.ts';
import { isPlatformTrail } from './AuditStorage.ts';

/** Whether the store of a trail has the chain's tables. */
type SidecarTables = 'present' | 'absent';

/** A record as an engine reads it back (the stored fields, absent when null). */
type AuditRecordLike = Record<string, unknown>;

/** Counts of a trail's records, all of them (hidden rows included). */
type TrailRowStats = { count: number, minTime: number | null, maxTime: number | null };

/**
 * One trail of a store opened read-only, inside one read snapshot.
 * `sidecarTables` tells whether the chain table (`audit_chain`) exists; when
 * it does not, `chainRows` gives nothing and `unchainedRows` every record.
 * `head` gives the head row whenever its own table exists. `chainRows` with
 * `afterSeq` null reads from the lowest seq the table holds, whatever it is.
 */
interface AuditTrailReader {
  sidecarTables: SidecarTables;
  head (): Promise<AuditChainHead | null>;
  chainRows (afterSeq: number | null, limit: number): Promise<AuditChainRow[]>;
  unchainedRows (afterId: string | null, limit: number): Promise<AuditRecordLike[]>;
  rowStats (): Promise<TrailRowStats>;
  /** The stored checkpoints of the trail, in seq order (none when absent, or when their table is). */
  checkpoints? (): Promise<AuditCheckpoint[]>;
}

/** An audit store opened read-only (see the engines' `openAuditReadOnly`). */
interface AuditReadOnlyStore {
  readonly engine: string;
  /** The trails of the store, read from the store itself (the platform trail included), sorted. */
  trails (): Promise<string[]>;
  /** Run `fn` on one trail, in one read snapshot; throws `AuditStoreUnreadableError` when it cannot be opened read-only. */
  readTrail<T> (userId: string, fn: (reader: AuditTrailReader) => Promise<T>): Promise<T>;
  close (): Promise<void>;
}

/** A trail, or the store, that cannot be opened read-only. Never answered by a writing open. */
class AuditStoreUnreadableError extends Error {
  code = 'AUDIT_STORE_UNREADABLE';
  remedy: string | null;
  constructor (message: string, remedy: string | null = null) {
    super(message);
    this.name = 'AuditStoreUnreadableError';
    this.remedy = remedy;
  }
}

type FindingLevel = 'FAIL' | 'WARN' | 'ERROR';
type FindingClass = 'row-mismatch' | 'row-missing' | 'link-broken' | 'seq-gap' | 'genesis-mismatch' | 'genesis-unverifiable' | 'head-mismatch' |
  'restart' | 'unchained-row' | 'checkpoint-mismatch' | 'checkpoint-bad-signature' | 'anchor-mismatch' | 'unexpected-cut' |
  'no-chain' | 'row-hidden' | 'unsigned-cut' | 'unsigned-checkpoint' | 'unknown-key' | 'no-checkpoint' | 'tail-unsigned' | 'below-cut' | 'store-unreadable';

/**
 * Why records outside the chain are failures; `not-reached`: records of the
 * trail met by neither the walk of the chain nor the list of records outside
 * it (or met twice), counted only.
 */
type UnchainedWhy = 'after-chain-start' | 'more-than-counted-before-chain' | 'chain-start-unknown' | 'after-chain-since' | 'not-reached';

interface AuditChainFinding {
  level: FindingLevel;
  class: FindingClass;
  message: string;
  /** Position in the chain, when the finding has one. */
  seq?: number;
  eventId?: string;
  /** `seq-gap`: how many seqs are missing from `seq` on. `unchained-row`, `no-chain`: how many records. */
  count?: number;
  /** `unchained-row`: the ids of the records (all of them, or the first `ID_LIST_MAX` with `idsTruncated`). */
  ids?: string[];
  /** Findings of this class in this trail beyond `FINDINGS_PER_CLASS_MAX`, not listed one by one (this finding stands for them). */
  suppressed?: number;
  idsTruncated?: boolean;
  why?: UnchainedWhy;
  /** Record times (seconds), first and last of the records concerned. */
  firstTime?: number | null;
  lastTime?: number | null;
  /** `no-chain`: whether the chain's tables are absent, or present and empty. */
  sidecarTables?: 'absent' | 'empty';
  /** A hint for the reader, not a verification. */
  hint?: string;
  /** `store-unreadable`: what to do. */
  remedy?: string;
}

type TrailStatus = 'pass' | 'fail' | 'not-chained' | 'unreadable';

/** A run of consecutive chained `restore` rows: its seqs, its size, the records at its two ends (time in seconds). */
interface RestoreRange {
  fromSeq: number;
  toSeq: number;
  count: number;
  first: { id: string, time: number | null };
  last: { id: string, time: number | null };
}

interface AuditTrailReport {
  userId: string;
  status: TrailStatus;
  /** Whether the trail is chained (its tables present with a head or a chain row). */
  chained: boolean;
  rows: number;
  firstTime: number | null;
  lastTime: number | null;
  chainRows: number;
  headSeq: number | null;
  /** The chain's start values, from the head; `known: false` when they are lost (a head rebuilt after it was lost, or no head). */
  chainStart: { known: boolean, preChainCount: number | null, startedMs: number | null } | null;
  /** Records outside the chain written before it (counted, not protected); `unknown` when the chain's start is. */
  rowsBeforeChain: number | 'unknown' | null;
  /** Chained records whose origin is `restore` (imported: history not witnessed). */
  restoreRows: number;
  /**
   * Where the `restore` rows are: the runs of consecutive seqs whose origin is
   * `restore`, in seq order (a `restart` row, a live row or a missing seq ends
   * a run), with the records at both ends (the read API shows neither seq nor
   * origin). At most RESTORE_RANGES_MAX, then `restoreRangesTruncated`;
   * `restoreRows` stays exact. Information only: no verdict depends on it.
   */
  restoreRanges: RestoreRange[];
  restoreRangesTruncated: boolean;
  /** The stored checkpoints: how many, how many with a signature checked by a given key, how many below what is kept (not checkable). */
  checkpoints: { stored: number, signatureVerified: number, belowCut: number };
  /** The anchor lines of this trail: how many were checked, how many are below what is kept (not checkable). */
  anchors: { checked: number, belowCut: number };
  /** The prune anchor the trail's chain is verified from (null: from genesis). */
  walkFrom: { from: 'prune-anchor', seq: number } | null;
  /** Chain rows left at or below that anchor's seq (the rest of an interrupted removal, WARN `below-cut`), checked against their own hash only. */
  straddlers: number;
  findings: AuditChainFinding[];
}

interface AuditChainVerifyReport {
  reportVersion: 1;
  /** The store was opened read-only: nothing was created or changed. */
  readOnly: true;
  engine: string;
  verifiedAt: string;
  /** `--chain-since`: from when every process chained (ISO time), or null. */
  chainSince: string | null;
  /**
   * `fail`: a failure was found; `incomplete`: none found, but a trail could
   * not be read; `nothing-verified`: no trail is chained (an empty store, or
   * trails without the chain only); `pass`: at least one chained trail was
   * verified and none failed.
   */
  result: 'pass' | 'fail' | 'incomplete' | 'nothing-verified';
  summary: AuditChainVerifySummary;
  trails: AuditTrailReport[];
  /** Key ids of the public keys given (`--pubkey`). */
  publicKeys: string[];
  /**
   * WARN `anchored-trail-absent`: trails of the anchor lines that the store
   * does not hold (an erased account, to be matched with the erasure ledger).
   */
  anchoredTrailsAbsent: Array<{ userId: string, anchoredCheckpoints: number, lastSeq: number }>;
  /**
   * The trails verified from a prune anchor (`walkFrom`): how many, how many
   * from an anchor signed by a key given (`--pubkey`: the walk starts only
   * from such an anchor), how many from an anchor unsigned or signed by a key
   * not given (no key given).
   */
  cutTrails: { count: number, signedByKeyGiven: number, unsignedOrUnknownKey: number };
}

/** Counts of trails, then of findings (exact, suppressed findings included). */
interface AuditChainVerifySummary {
  trails: number;
  chained: number;
  /** Chained trails verified without a failure, and with one. */
  passed: number;
  failed: number;
  /** Trails without the chain, and those of them that failed (records after `--chain-since`). */
  notChained: number;
  notChainedFailed: number;
  unreadable: number;
  failFindings: number;
  warnFindings: number;
}

type VerifyOptions = {
  /** Milliseconds since the epoch: every record outside the chain with a later time is a failure. */
  chainSinceMs?: number | null;
  /** Rows read per statement. */
  pageSize?: number;
  /** The public keys checkpoint signatures are checked against, by key id. */
  publicKeys?: Map<string, KeyObject> | null;
  /** `verifyAuditTrail`: the anchor lines of this trail. */
  anchors?: AuditAnchorLine[] | null;
  /**
   * A platform whose policy is to keep the accounts' trails: a prune anchor
   * stored on an account's trail is a failure (`unexpected-cut`), and that
   * trail is walked from seq 1. The platform trail is not concerned.
   */
  noAccountCuts?: boolean;
};

/** `verifyAuditStore`: the options of every trail, and the anchor lines of all of them (a list, or already grouped by trail). */
type StoreVerifyOptions = Omit<VerifyOptions, 'anchors'> & { userIds?: string[] | null, anchors?: AuditAnchorLine[] | Map<string, AuditAnchorLine[]> | null };

const PAGE_SIZE = 1000;
/** At most this many ids in one finding (its count stays exact). */
const ID_LIST_MAX = 1000;
/** At most this many findings of one class in one trail; the rest is one finding carrying `suppressed`. */
const FINDINGS_PER_CLASS_MAX = 1000;
/** At most this many ranges of `restore` rows in one trail's report. */
const RESTORE_RANGES_MAX = 1000;

function msOf (time: unknown): number | null {
  return typeof time === 'number' && Number.isFinite(time) ? Math.round(time * 1000) : null;
}

function isoOf (time: number | null | undefined): string {
  return time == null ? '(no time)' : new Date(time * 1000).toISOString();
}

/** Records outside the chain, gathered for one finding: the first ids, the exact count, the first and last time. */
class RecordSet {
  ids: string[] = [];
  count = 0;
  firstTime: number | null = null;
  lastTime: number | null = null;
  add (e: AuditRecordLike): void {
    this.count++;
    if (this.ids.length < ID_LIST_MAX) this.ids.push(String(e.id));
    const t = typeof e.time === 'number' ? e.time : null;
    if (t != null) {
      if (this.firstTime == null || t < this.firstTime) this.firstTime = t;
      if (this.lastTime == null || t > this.lastTime) this.lastTime = t;
    }
  }
}

/** The findings of one trail, at most `FINDINGS_PER_CLASS_MAX` listed per class. */
class TrailFindings {
  list: AuditChainFinding[] = [];
  perClass = new Map<FindingClass, number>();
  over = new Map<FindingClass, { level: FindingLevel, n: number }>();
  push (f: AuditChainFinding): void {
    const n = (this.perClass.get(f.class) ?? 0) + 1;
    this.perClass.set(f.class, n);
    if (n <= FINDINGS_PER_CLASS_MAX) { this.list.push(f); return; }
    const o = this.over.get(f.class) ?? { level: f.level, n: 0 };
    o.n++;
    this.over.set(f.class, o);
  }

  failed (): boolean {
    return this.list.some((f) => f.level === 'FAIL') || [...this.over.values()].some((o) => o.level === 'FAIL');
  }

  done (): AuditChainFinding[] {
    for (const [cls, o] of this.over) this.list.push({ level: o.level, class: cls, suppressed: o.n, message: `... and ${o.n} more of this class` });
    return this.list;
  }
}

function unchainedFinding (set: RecordSet, why: UnchainedWhy, message: string, hint?: string): AuditChainFinding {
  const f: AuditChainFinding = { level: 'FAIL', class: 'unchained-row', why, count: set.count, ids: set.ids, firstTime: set.firstTime, lastTime: set.lastTime, message };
  if (set.ids.length < set.count) f.idsTruncated = true;
  if (hint != null) f.hint = hint;
  return f;
}

/** A record outside the chain is later than `--chain-since`, or has no time (it cannot be shown to predate it). */
function afterChainSince (ms: number | null, chainSinceMs: number | null): boolean {
  return chainSinceMs != null && (ms == null || ms > chainSinceMs);
}

const PRUNE_HINT = 'a retention prune removes the oldest records of a trail: without a prune anchor this cannot be told from a deletion';
/**
 * The method id of the record of a prune, which holds the prune anchor in
 * `content.record.result.anchor`: one per kind of trail, never the other's.
 */
const PLATFORM_TRAIL_PRUNED_ACTION = 'admin.platformTrail.pruned';
const ACCOUNT_TRAIL_PRUNED_ACTION = 'account.auditPruned';
const prunedActionOf = (userId: string): string => isPlatformTrail(userId) ? PLATFORM_TRAIL_PRUNED_ACTION : ACCOUNT_TRAIL_PRUNED_ACTION;

type ChainProblem = { class: FindingClass, message: string };
/** The start values of a chain (the head's), for the genesis link of seq 1. */
type GenesisValues = { preChainCount: number, startedMs: number };

/**
 * The check of one chain row on its own: a known version and origin, its
 * record present, its hash recomputed from the record as stored. Null when
 * it holds. `usable`: the record can be read further (version known, present).
 */
function chainRowProblem (row: AuditChainRow): (ChainProblem & { usable: boolean }) | null {
  if (row.chainVersion !== CHAIN_VERSION || !ORIGINS.includes(row.origin)) {
    return { class: 'row-mismatch', usable: false, message: `seq ${row.seq}: unknown chain version ${row.chainVersion} or origin ${JSON.stringify(row.origin)}` };
  }
  if (row.event == null) return { class: 'row-missing', usable: false, message: `seq ${row.seq}: the record ${row.eventId} is gone` };
  let recomputed: string | null = null;
  let why = 'the record differs from what was chained';
  try {
    recomputed = rowHash(row.seq, row.origin, row.prevHash, canonicalAuditRecord(row.event));
  } catch (err) {
    why = 'the record or the chain row cannot be hashed: ' + ((err as Error)?.message ?? String(err));
  }
  if (recomputed !== row.rowHash) return { class: 'row-mismatch', usable: true, message: `seq ${row.seq}: ${why} (record ${row.eventId})` };
  return null;
}

/**
 * The check of one chain row's link: a restart row to the restart hash of its
 * own seq, seq 1 to the genesis of the trail (`'genesis-unknown'` when its
 * start values are), any other row to `prev`'s hash (unchecked without it).
 */
function chainLinkProblem (userId: string, row: AuditChainRow, prev: { seq: number, rowHash: string } | null, genesis: GenesisValues | null): ChainProblem | 'genesis-unknown' | null {
  if (row.origin === 'restart') {
    return row.prevHash !== restartHash(userId, row.seq)
      ? { class: 'link-broken', message: `seq ${row.seq}: the restart marker's link is not the restart hash of its seq` }
      : null;
  }
  if (row.seq === 1) {
    if (genesis == null) return 'genesis-unknown';
    return row.prevHash !== genesisHash(userId, genesis.preChainCount, genesis.startedMs)
      ? { class: 'genesis-mismatch', message: 'seq 1: the link is not the genesis of this trail (its id, the rows before the chain and the start time)' }
      : null;
  }
  if (prev != null && row.prevHash !== prev.rowHash) return { class: 'link-broken', message: `seq ${row.seq}: the link is not the hash of seq ${prev.seq}` };
  return null;
}

/** What `verifyChainRange` found over (afterSeq, upTo]. */
interface ChainRangeCheck {
  /** Failures other than missing seqs, in the order met (at most `FINDINGS_PER_CLASS_MAX` listed, `failureCount` exact). */
  failures: Array<ChainProblem & { seq: number }>;
  failureCount: number;
  /** Seqs of the range with no chain row. */
  missing: number;
  /** The first of them (null: none). */
  firstMissing: number | null;
  /** Restart rows met (each a break of the chain: nothing vouches across it). */
  restarts: number;
  /** Seq 1 is in the range and the trail's start values are unknown. */
  genesisUnverifiable: boolean;
  /** The rows met, in seq order, when `keepRows` was asked. */
  rows: AuditChainRow[];
}

/**
 * The verifier's walk over a range of a trail's chain, (afterSeq, upTo]:
 * every row's own hash, every link (from `afterHash` at `afterSeq`, or from
 * the genesis when `afterSeq` is 0), every stored checkpoint of the range
 * against the row it names. Used by the server before it signs a prune
 * anchor over that range. Reads through `readRows` (the engine's
 * `auditChainRows`), page by page.
 */
async function verifyChainRange (readRows: (afterSeq: number, limit: number) => Promise<AuditChainRow[]>, userId: string, options: {
  afterSeq: number,
  afterHash: string | null,
  genesis: GenesisValues | null,
  upTo: number,
  checkpoints?: AuditCheckpoint[],
  pageSize?: number,
  keepRows?: boolean
}): Promise<ChainRangeCheck> {
  const pageSize = options.pageSize ?? PAGE_SIZE;
  const { afterSeq, upTo } = options;
  const out: ChainRangeCheck = { failures: [], failureCount: 0, missing: 0, firstMissing: null, restarts: 0, genesisUnverifiable: false, rows: [] };
  const fail = (seq: number, p: ChainProblem): void => {
    out.failureCount++;
    if (out.failures.length < FINDINGS_PER_CLASS_MAX) out.failures.push({ seq, ...p });
  };
  const inRange = (options.checkpoints ?? []).filter((c) => c.seq > afterSeq && c.seq <= upTo);
  const wanted = new Set(inRange.map((c) => c.seq));
  const hashAt = new Map<number, string>();
  let prev: { seq: number, rowHash: string } | null = afterSeq > 0 && options.afterHash != null ? { seq: afterSeq, rowHash: options.afterHash } : null;
  let lastSeq = afterSeq;
  let expected = afterSeq + 1;
  let cursor = afterSeq;
  let done = upTo <= afterSeq;
  while (!done) {
    const page = await readRows(cursor, pageSize);
    for (const row of page) {
      const seq = row.seq;
      if (Number.isSafeInteger(seq) && seq > upTo) { done = true; break; }
      if (!Number.isSafeInteger(seq) || seq <= lastSeq) {
        fail(Number.isFinite(seq) ? seq : lastSeq, { class: 'link-broken', message: `seq ${String(seq)} repeated or out of order (record ${row.eventId})` });
        continue;
      }
      let linkCheckable = true;
      if (seq > expected) {
        out.missing += seq - expected;
        out.firstMissing ??= expected;
        linkCheckable = false;
      }
      const own = chainRowProblem(row);
      if (own != null) fail(seq, own);
      if (row.origin === 'restart') out.restarts++;
      if (linkCheckable || row.origin === 'restart') {
        // Without `afterHash`, the first row's link is taken as given (no `prev`).
        const link = chainLinkProblem(userId, row, prev, options.genesis);
        if (link === 'genesis-unknown') out.genesisUnverifiable = true;
        else if (link != null) fail(seq, link);
      }
      if (wanted.has(seq)) hashAt.set(seq, row.rowHash);
      if (options.keepRows === true) out.rows.push(row);
      prev = row;
      lastSeq = seq;
      expected = seq + 1;
    }
    if (done || page.length < pageSize) break;
    const last = page[page.length - 1].seq;
    if (!Number.isFinite(last) || !(last > cursor)) break;
    cursor = last;
  }
  if (expected <= upTo) {
    out.missing += upTo - expected + 1;
    out.firstMissing ??= expected;
  }
  for (const cp of inRange) {
    const h = hashAt.get(cp.seq);
    if (h == null) fail(cp.seq, { class: 'checkpoint-mismatch', message: `checkpoint (${cp.reason}) at seq ${cp.seq}: the chain has no row there` });
    else if (h !== cp.rowHash) fail(cp.seq, { class: 'checkpoint-mismatch', message: `checkpoint (${cp.reason}) at seq ${cp.seq}: the chain's row differs from the one checkpointed` });
  }
  return out;
}

/**
 * Whether the `anchor` of a prune record holds the stored checkpoint `cp`:
 * it carries it in full (`seq`, `rowHash`, `timeMs`, `keyId`, `signature`).
 * A record planted before a pass can guess the seq and row hash of the next
 * cut, never the signature of the process that cuts: any copy of the true
 * record comes after it in the chain. For an unsigned anchor nothing more can
 * be asked (hash-only).
 */
function anchorHolds (anchor: unknown, cp: AuditCheckpoint): boolean {
  if (anchor == null || typeof anchor !== 'object') return false;
  const a = anchor as Partial<AuditCheckpoint>;
  return a.seq === cp.seq && a.rowHash === cp.rowHash && a.timeMs === cp.timeMs && (a.keyId ?? null) === (cp.keyId ?? null) &&
    (a.signature ?? null) === (cp.signature ?? null);
}

/** An entry of `anchor.unverified` in the record of a prune: an earlier prune anchor the process that pruned could not verify with its own key. */
type UnverifiedAnchor = { seq: number, keyId: string | null };

/** The `unverified` list of a record's anchor: a well-formed list, or null when malformed. Absent reads as empty. */
function unverifiedOf (anchor: { unverified?: unknown } | null | undefined): UnverifiedAnchor[] | null {
  const list = anchor?.unverified;
  if (list == null) return [];
  if (!Array.isArray(list)) return null;
  const out: UnverifiedAnchor[] = [];
  for (const e of list) {
    if (e == null || typeof e !== 'object' || !Number.isSafeInteger((e as UnverifiedAnchor).seq)) return null;
    const keyId = (e as UnverifiedAnchor).keyId;
    if (keyId != null && typeof keyId !== 'string') return null;
    out.push({ seq: (e as UnverifiedAnchor).seq, keyId: keyId ?? null });
  }
  return out;
}

/** Verify one trail; reads it through `reader` (one snapshot), changes nothing. */
async function verifyAuditTrail (reader: AuditTrailReader, userId: string, options: VerifyOptions = {}): Promise<AuditTrailReport> {
  const pageSize = options.pageSize ?? PAGE_SIZE;
  const chainSinceMs = options.chainSinceMs ?? null;
  const stats = await reader.rowStats();
  const report: AuditTrailReport = {
    userId,
    status: 'pass',
    chained: false,
    rows: stats.count,
    firstTime: stats.minTime,
    lastTime: stats.maxTime,
    chainRows: 0,
    headSeq: null,
    chainStart: null,
    rowsBeforeChain: null,
    restoreRows: 0,
    restoreRanges: [],
    restoreRangesTruncated: false,
    checkpoints: { stored: 0, signatureVerified: 0, belowCut: 0 },
    anchors: { checked: 0, belowCut: 0 },
    walkFrom: null,
    straddlers: 0,
    findings: []
  };
  const F = new TrailFindings();
  const publicKeys = options.publicKeys ?? null;
  const anchors = options.anchors ?? [];

  // A head row is evidence of a chain, whether the chain table is there or not.
  const head = await reader.head();
  const firstPage = reader.sidecarTables === 'present' ? await reader.chainRows(null, pageSize) : [];
  const checkpoints = reader.checkpoints != null ? await reader.checkpoints() : [];
  report.checkpoints.stored = checkpoints.length;

  // ---- A trail without the chain (no head row, no chain row): one WARN, never "verified" ----
  if (head == null && firstPage.length === 0) {
    // Checkpoints or anchors of a trail that has no chain: it had one.
    if (checkpoints.length > 0) {
      F.push({ level: 'FAIL', class: 'checkpoint-mismatch', count: checkpoints.length, message: `${checkpoints.length} checkpoints stored, but the trail has no chain row nor head` });
    }
    if (anchors.length > 0) {
      report.anchors.checked = anchors.length;
      F.push({ level: 'FAIL', class: 'anchor-mismatch', count: anchors.length, message: `${anchors.length} checkpoints of this trail are anchored, but the trail has no chain row nor head` });
    }
    const sidecarTables = reader.sidecarTables === 'absent' ? 'absent' : 'empty';
    F.push({
      level: 'WARN',
      class: 'no-chain',
      sidecarTables,
      count: stats.count,
      firstTime: stats.minTime,
      lastTime: stats.maxTime,
      message: `NOT CHAINED: ${stats.count} rows, none protected (the audit chain's tables are ${sidecarTables}` +
        (stats.count > 0 ? `; rows from ${isoOf(stats.minTime)} to ${isoOf(stats.maxTime)})` : ')')
    });
    if (chainSinceMs != null) {
      const late = new RecordSet();
      await eachUnchained(reader, pageSize, (e) => { if (afterChainSince(msOf(e.time), chainSinceMs)) late.add(e); });
      if (late.count > 0) {
        F.push(unchainedFinding(late, 'after-chain-since', `${late.count} rows outside the chain written after the chain-since time ` +
          `${new Date(chainSinceMs).toISOString()}, or without a time (first ${isoOf(late.firstTime)}, last ${isoOf(late.lastTime)})`));
      }
    }
    report.status = F.failed() ? 'fail' : 'not-chained';
    report.findings = F.done();
    return report;
  }

  // ---- The chain ----
  report.chained = true;
  report.headSeq = head?.seq ?? null;
  const known = head != null && head.preChainCount != null && head.startedMs != null;
  report.chainStart = { known, preChainCount: known ? head!.preChainCount : null, startedMs: known ? head!.startedMs : null };
  if (head == null) {
    F.push({ level: 'FAIL', class: 'head-mismatch', message: 'the head row of this trail is missing while chain rows exist' });
  }

  // A trail's oldest records may be removed by a retention: its chain is
  // verified from the latest prune anchor (with keys given, the latest one
  // signed by them), not from genesis. A chain row left at or below that cut
  // is the rest of an interrupted removal (a prune keeps no chained record
  // below its cut): its own hash is checked, no link. With `noAccountCuts`,
  // an account's trail is walked from seq 1 and any prune anchor it holds
  // is a failure.
  const keyMode = publicKeys != null && publicKeys.size > 0;
  let start: AuditCheckpoint | null = null;
  let skipped: AuditCheckpoint | null = null; // the latest prune anchor no key given signed (with keys only)
  const prunes = checkpoints.filter((cp) => cp.reason === 'prune');
  if (options.noAccountCuts === true && !isPlatformTrail(userId)) {
    if (prunes.length > 0) {
      const latest = prunes.reduce((a, c) => c.seq > a.seq ? c : a);
      F.push({
        level: 'FAIL',
        class: 'unexpected-cut',
        seq: latest.seq,
        count: prunes.length,
        message: `${prunes.length} prune anchor(s) stored on this account's trail (the latest at seq ${latest.seq}): its oldest records were cut, ` +
          'and --no-account-cuts refuses any cut of an account\'s trail (verified from seq 1)'
      });
    }
  } else {
    for (const cp of prunes) {
      const key = cp.keyId != null ? publicKeys?.get(cp.keyId) : undefined;
      if (keyMode && (key == null || !checkpointSignatureValid(userId, cp, key))) {
        if (skipped == null || cp.seq > skipped.seq) skipped = cp;
        continue;
      }
      if (start == null || cp.seq > start.seq) start = cp;
    }
  }
  if (skipped != null && start != null && skipped.seq <= start.seq) skipped = null;
  // S1: why a walk with keys may start lower than the latest prune anchor.
  const skippedHint = skipped == null
    ? null
    : `a prune anchor at seq ${skipped.seq} is not signed by a key given (${skipped.keyId ?? 'no signature'}): give every public key the core signed with`;
  const gapHint = (): string => skippedHint ?? PRUNE_HINT;
  const prunedAction = prunedActionOf(userId);
  if (start != null) report.walkFrom = { from: 'prune-anchor', seq: start.seq };
  let vouched: string | null = null; // what the record holding the start's anchor says it vouches for
  let vouchedUnverified: UnverifiedAnchor[] | null = []; // the earlier anchors that record lists as unverified (null: malformed)
  let lastBelow: number | null = null;

  // The row hashes the checkpoints and anchors name, kept as the walk meets them.
  const wanted = new Set<number>([...checkpoints.map((c) => c.seq), ...anchors.map((a) => a.seq)]);
  const hashAt = new Map<number, string>();
  let expected = start != null ? start.seq + 1 : 1;
  // The last row taken in the chain's order (from a prune anchor: the anchored row, gone).
  let prev: AuditChainRow | null = start != null
    ? { seq: start.seq, eventId: '', origin: 'live', prevHash: '', rowHash: start.rowHash, chainVersion: CHAIN_VERSION, event: null }
    : null;
  let met = 0; // records met by the walk
  let genesisUnverifiable = false;
  let minChainedTime: number | null = null;
  // The run of `restore` rows the next one may extend (null once a run could not be kept).
  let restoreRun: RestoreRange | null = null;
  let page = firstPage;
  let lastRead: number | null = null;
  while (page.length > 0) {
    for (const row of page) {
      report.chainRows++;
      if (row.event != null) met++;
      const seq = row.seq;
      // At or below a prune anchor: a record kept under the cut, its own hash checked (the anchored row too, if not removed yet).
      if (start != null && Number.isSafeInteger(seq) && seq >= 1 && seq <= start.seq && (lastBelow == null || seq > lastBelow)) {
        lastBelow = seq;
        report.straddlers++;
        checkRow(row);
        if (seq === start.seq && row.rowHash !== start.rowHash) {
          F.push({ level: 'FAIL', class: 'checkpoint-mismatch', seq, message: `seq ${seq}: the chain's row differs from the prune anchor at that seq` });
        }
        if (wanted.has(seq)) hashAt.set(seq, row.rowHash);
        continue;
      }
      // Below 1, not an integer, or not above the row before it: never taken in the chain.
      if (!Number.isSafeInteger(seq) || seq < 1 || (prev != null && seq <= prev.seq)) {
        F.push({
          level: 'FAIL',
          class: 'link-broken',
          ...(Number.isFinite(seq) ? { seq } : {}),
          eventId: row.eventId,
          message: `seq ${String(seq)} repeated or out of order (record ${row.eventId})`
        });
        continue;
      }
      let linkCheckable = true;
      if (seq > expected) {
        F.push({
          level: 'FAIL',
          class: 'seq-gap',
          seq: expected,
          count: seq - expected,
          message: `seq ${expected}${seq - expected > 1 ? ' to ' + (seq - 1) : ''} missing from the chain`,
          ...(gapHint() != null ? { hint: gapHint() } : {})
        });
        linkCheckable = false; // the row before this one is not there
      }
      checkRow(row);
      if (linkCheckable || row.origin === 'restart') checkLink(row);
      if (wanted.has(seq)) hashAt.set(seq, row.rowHash);
      prev = row;
      expected = seq + 1;
    }
    const last: number = page[page.length - 1].seq;
    // A short page is the last one; a cursor that does not move ends the walk (the records not reached are counted below).
    if (page.length < pageSize || !Number.isFinite(last) || (lastRead != null && !(last > lastRead))) break;
    lastRead = last;
    page = await reader.chainRows(last, pageSize);
  }

  function noteRestoreRow (row: AuditChainRow, e: AuditRecordLike): void {
    const at = { id: row.eventId, time: typeof e.time === 'number' ? e.time : null };
    if (restoreRun != null && row.seq === restoreRun.toSeq + 1) {
      restoreRun.toSeq = row.seq;
      restoreRun.count++;
      restoreRun.last = at;
      return;
    }
    if (report.restoreRanges.length >= RESTORE_RANGES_MAX) {
      report.restoreRangesTruncated = true;
      restoreRun = null;
      return;
    }
    restoreRun = { fromSeq: row.seq, toSeq: row.seq, count: 1, first: at, last: at };
    report.restoreRanges.push(restoreRun);
  }

  function checkLink (row: AuditChainRow): void {
    const genesis = known ? { preChainCount: head!.preChainCount as number, startedMs: head!.startedMs as number } : null;
    const p = chainLinkProblem(userId, row, prev, genesis);
    if (p === 'genesis-unknown') { genesisUnverifiable = true; return; }
    if (p != null) F.push({ level: 'FAIL', class: p.class, seq: row.seq, eventId: row.eventId, message: p.message });
  }

  function checkRow (row: AuditChainRow): void {
    if (row.origin === 'restart') {
      F.push({
        level: 'FAIL',
        class: 'restart',
        seq: row.seq,
        eventId: row.eventId,
        message: known
          ? `restart at seq ${row.seq}: the chain could not continue and was restarted`
          : `restart at seq ${row.seq}: the head of this trail was lost and rebuilt`
      });
    }
    const own = chainRowProblem(row);
    if (own != null) F.push({ level: 'FAIL', class: own.class, seq: row.seq, eventId: row.eventId, message: own.message });
    if (own != null && !own.usable) return;
    const e = row.event as AuditRecordLike;
    if (e.deleted != null || e.headId != null || e.trashed === true) {
      F.push({
        level: 'WARN',
        class: 'row-hidden',
        seq: row.seq,
        eventId: row.eventId,
        message: `seq ${row.seq}: the record ${row.eventId} carries ${['deleted', 'headId', 'trashed'].filter((k) => k === 'trashed' ? e.trashed === true : e[k] != null).join(', ')}: hidden from reads`
      });
    }
    if (row.origin === 'restore') {
      report.restoreRows++;
      noteRestoreRow(row, e);
    }
    if (typeof e.time === 'number' && (minChainedTime == null || e.time < minChainedTime)) minChainedTime = e.time;
    // The record of the prune whose anchor the walk starts from: what it vouches for below the cut.
    if (start != null && vouched == null && row.seq > start.seq) {
      const content = e.content as { action?: unknown, record?: { result?: { anchor?: { seq?: unknown, rowHash?: unknown, from?: unknown, unverified?: unknown } } } } | undefined;
      const a = content?.action === prunedAction ? content.record?.result?.anchor : undefined;
      if (a != null && anchorHolds(a, start)) {
        vouched = typeof a.from === 'string' ? a.from : 'unknown';
        vouchedUnverified = unverifiedOf(a);
      }
    }
  }

  if (start != null && report.straddlers > 0) {
    F.push({
      level: 'WARN',
      class: 'below-cut',
      seq: start.seq,
      count: report.straddlers,
      message: `${report.straddlers} chain rows left at or below the prune anchor at seq ${start.seq}: the rest of an interrupted removal, checked against their own hash only`
    });
  }

  if (start != null) {
    if (vouched == null) {
      F.push({
        level: 'FAIL',
        class: 'seq-gap',
        seq: 1,
        message: `the walk starts at the prune anchor at seq ${start.seq}, but the record of that prune is not in the chain: nothing vouches for the records removed`,
        hint: gapHint()
      });
    } else if (vouchedUnverified == null) {
      F.push({
        level: 'FAIL',
        class: 'seq-gap',
        seq: 1,
        message: `the record of the prune at seq ${start.seq} lists its unverified prune anchors in a form that cannot be read: nothing vouches for the records removed`
      });
    } else if (vouched !== 'genesis' && vouched !== 'prune-anchor') {
      F.push({
        level: 'FAIL',
        class: 'seq-gap',
        seq: 1,
        message: 'chained records were removed before the first prune anchor of this trail without a prune anchor of their own ' +
          '(by hand, or by a build that predates prune anchors; no release does this): nothing vouches for them, ' +
          `whatever anchors came after (the prune anchor at seq ${start.seq} says ${JSON.stringify(vouched)})`,
        hint: 'a permanent finding of this trail: the operator explains it once, as a restart'
      });
    }
    // The earlier prune anchors the pruning process could not verify with its own key: each must be signed by a key given.
    const storedPrunes = new Map<number, AuditCheckpoint>(checkpoints.filter((c) => c.reason === 'prune').map((c) => [c.seq, c]));
    for (const u of vouchedUnverified ?? []) {
      const cp = storedPrunes.get(u.seq);
      if (keyMode) {
        const key = cp?.keyId != null ? publicKeys?.get(cp.keyId) : undefined;
        if (cp == null || key == null || !checkpointSignatureValid(userId, cp, key)) {
          F.push({
            level: 'FAIL',
            class: 'seq-gap',
            seq: u.seq,
            message: `the prune anchor at seq ${start.seq} rests on the prune anchor at seq ${u.seq} (${u.keyId ?? 'unsigned'}), which no key given vouches for` +
              (cp == null ? ' (it is not stored)' : ''),
            hint: 'a permanent finding of this trail unless the public key that signed it is given: the operator explains it once, as a restart'
          });
        }
      } else if (cp == null) {
        F.push({
          level: 'WARN',
          class: 'unsigned-cut',
          seq: u.seq,
          message: `the prune anchor at seq ${start.seq} rests on the prune anchor at seq ${u.seq} (${u.keyId ?? 'unsigned'}), not stored and not checked: give the public keys (--pubkey)`
        });
      }
    }
  }

  if (genesisUnverifiable) {
    F.push({
      level: 'FAIL',
      class: 'genesis-unverifiable',
      seq: 1,
      message: 'genesis-unverifiable: the chain\'s start values (rows before the chain, start time) were lost with the head'
    });
  }
  if (head != null) {
    if (prev == null) {
      F.push({
        level: 'FAIL',
        class: 'head-mismatch',
        seq: head.seq,
        message: `the head names seq ${head.seq} but the trail has no chain row` + (reader.sidecarTables === 'absent' ? ' (the chain table is absent)' : '')
      });
    } else if (head.seq !== prev.seq || head.rowHash !== prev.rowHash) {
      F.push({
        level: 'FAIL',
        class: 'head-mismatch',
        seq: head.seq,
        message: `the head names seq ${head.seq}${head.seq === prev.seq ? ' with another hash' : ''}, the last chain row is seq ${prev.seq}`
      });
    }
  }

  // ---- The checkpoints: each names a chain row as it is, and is signed by a given key ----
  const notChecked = new Map<string, number>(); // signed by a key not given: key id -> count
  let signedUpTo = 0; // the highest seq signed by a given key, with its row as signed
  for (const cp of checkpoints) {
    const what = `checkpoint (${cp.reason}) at seq ${cp.seq}`;
    const h = hashAt.get(cp.seq) ?? (start != null && cp.seq === start.seq ? start.rowHash : undefined);
    const rowOk = h === cp.rowHash;
    if (h == null && start != null && cp.seq < start.seq) {
      report.checkpoints.belowCut++; // its row was removed by a prune: its signature only is checked
    } else if (h == null) {
      F.push({ level: 'FAIL', class: 'checkpoint-mismatch', seq: cp.seq, message: `${what}: the chain has no row there (a cut tail, or a chain rebuilt with fewer records)` });
    } else if (!rowOk) {
      F.push({ level: 'FAIL', class: 'checkpoint-mismatch', seq: cp.seq, message: `${what}: the chain's row differs from the one checkpointed (the chain was rewritten after it)` });
    }
    if (cp.signature == null) {
      F.push(cp.reason === 'prune'
        ? { level: 'WARN', class: 'unsigned-cut', seq: cp.seq, message: `${what}: written without a key (hash-only): it does not vouch for the cut against someone who can write the store` }
        : { level: 'WARN', class: 'unsigned-checkpoint', seq: cp.seq, message: `${what}: not signed: it proves nothing against someone who can write the store` });
      continue;
    }
    const key = cp.keyId != null ? publicKeys?.get(cp.keyId) : undefined;
    if (cp.keyId == null) {
      F.push({ level: 'FAIL', class: 'checkpoint-bad-signature', seq: cp.seq, message: `${what}: a signature without a key id` });
    } else if (key == null) {
      notChecked.set(cp.keyId, (notChecked.get(cp.keyId) ?? 0) + 1);
    } else if (!checkpointSignatureValid(userId, cp, key)) {
      F.push({ level: 'FAIL', class: 'checkpoint-bad-signature', seq: cp.seq, message: `${what}: the signature does not verify with the key ${cp.keyId}` });
    } else {
      report.checkpoints.signatureVerified++;
      if (rowOk && cp.seq > signedUpTo) signedUpTo = cp.seq;
    }
  }
  if (notChecked.size > 0) {
    const n = [...notChecked.values()].reduce((a, b) => a + b, 0);
    F.push({
      level: 'WARN',
      class: 'unknown-key',
      count: n,
      message: `${n} signed checkpoints not checked: ${keyMode ? 'signed by a key not given' : 'no public key given (--pubkey)'} (${[...notChecked.keys()].join(', ')})`
    });
  }
  const lastSeq = prev?.seq ?? head?.seq ?? 0;
  if (keyMode) {
    if (signedUpTo === 0) {
      F.push({ level: 'WARN', class: 'no-checkpoint', message: 'no checkpoint of this trail is signed by a key given: a chain recomputed by someone who can write the store would pass' });
    } else if (lastSeq > signedUpTo) {
      F.push({ level: 'WARN', class: 'tail-unsigned', seq: signedUpTo + 1, count: lastSeq - signedUpTo, message: `${lastSeq - signedUpTo} chained records after the last signed checkpoint (seq ${signedUpTo}): not signed yet` });
    }
  }

  // ---- The anchor lines (copies kept outside the store): each matches the chain and a stored checkpoint ----
  const storedBySeqReason = new Map<string, AuditCheckpoint>(checkpoints.map((c) => [c.seq + ' ' + c.reason, c]));
  for (const a of anchors) {
    const problems: string[] = [];
    const h = hashAt.get(a.seq) ?? (start != null && a.seq === start.seq ? start.rowHash : undefined);
    if (h == null && start != null && a.seq < start.seq) report.anchors.belowCut++; // its row was removed by a prune
    else report.anchors.checked++;
    if (h == null && !(start != null && a.seq < start.seq)) problems.push('the chain has no row there');
    else if (h != null && h !== a.rowHash) problems.push('the chain\'s row differs from the one anchored');
    const stored = storedBySeqReason.get(a.seq + ' ' + a.reason);
    if (stored == null) problems.push('the checkpoint is not stored in the trail');
    else if (stored.rowHash !== a.rowHash || stored.timeMs !== a.timeMs || stored.keyId !== a.keyId || stored.signature !== a.signature) problems.push('the stored checkpoint differs');
    const key = publicKeys?.get(a.keyId);
    if (key != null && !checkpointSignatureValid(userId, a, key)) problems.push(`its signature does not verify with the key ${a.keyId}`);
    if (problems.length > 0) {
      F.push({ level: 'FAIL', class: 'anchor-mismatch', seq: a.seq, message: `anchored checkpoint (${a.reason}) at seq ${a.seq}: ${problems.join('; ')}` });
    }
  }

  // ---- The records outside the chain ----
  const afterStart = new RecordSet();
  const unknownStart = new RecordSet();
  const afterSince = new RecordSet();
  const before = new RecordSet();
  let outside = 0;
  let olderThanChain = 0;
  await eachUnchained(reader, pageSize, (e) => {
    outside++;
    const ms = msOf(e.time);
    if (!known) {
      unknownStart.add(e);
      if (minChainedTime != null && typeof e.time === 'number' && e.time < minChainedTime) olderThanChain++;
    } else if (ms != null && ms > (head!.startedMs as number)) {
      afterStart.add(e);
    } else {
      before.add(e);
      if (afterChainSince(ms, chainSinceMs)) afterSince.add(e);
    }
  });
  if (known) {
    report.rowsBeforeChain = before.count;
    if (afterStart.count > 0) {
      F.push(unchainedFinding(afterStart, 'after-chain-start', `${afterStart.count} rows outside the chain written after the chain's start ` +
        `(first ${isoOf(afterStart.firstTime)}, last ${isoOf(afterStart.lastTime)})`));
    }
    const counted = head!.preChainCount as number;
    if (before.count > counted) {
      F.push(unchainedFinding(before, 'more-than-counted-before-chain', `${before.count} rows outside the chain at or before its start, ` +
        `but its genesis counted ${counted}: ${before.count - counted} more; the ids listed are the candidates, which of them are extra cannot be told`));
    }
    if (afterSince.count > 0) {
      F.push(unchainedFinding(afterSince, 'after-chain-since', `${afterSince.count} rows outside the chain written after the chain-since time ` +
        `${new Date(chainSinceMs as number).toISOString()}, or without a time (first ${isoOf(afterSince.firstTime)}, last ${isoOf(afterSince.lastTime)})`));
    }
  } else {
    report.rowsBeforeChain = 'unknown';
    if (unknownStart.count > 0) {
      F.push(unchainedFinding(unknownStart, 'chain-start-unknown', `${unknownStart.count} rows outside the chain, none can be shown to ` +
        `predate it (first ${isoOf(unknownStart.firstTime)}, last ${isoOf(unknownStart.lastTime)})`,
      `${olderThanChain} of them are older than the oldest chained row`));
    }
  }

  // ---- Every record accounted for: met by the walk or listed outside the chain, once ----
  const accounted = met + outside;
  if (accounted !== stats.count) {
    const diff = stats.count - accounted;
    F.push({
      level: 'FAIL',
      class: 'unchained-row',
      why: 'not-reached',
      count: Math.abs(diff),
      message: `${stats.count} records in the trail, ${met} met in the chain and ${outside} outside it: ` +
        (diff > 0 ? `${diff} reached by neither` : `${-diff} met more than once`)
    });
  }

  report.status = F.failed() ? 'fail' : 'pass';
  report.findings = F.done();
  return report;
}

async function eachUnchained (reader: AuditTrailReader, pageSize: number, fn: (e: AuditRecordLike) => void): Promise<void> {
  let afterId: string | null = null;
  for (;;) {
    const page = await reader.unchainedRows(afterId, pageSize);
    for (const e of page) fn(e);
    if (page.length < pageSize) return;
    const next = String(page[page.length - 1].id);
    if (afterId != null && !(next > afterId)) return; // a cursor that does not move: counted by the accounting check
    afterId = next;
  }
}

function unreadableTrail (userId: string, message: string, remedy: string | null): AuditTrailReport {
  return {
    userId,
    status: 'unreadable',
    chained: false,
    rows: 0,
    firstTime: null,
    lastTime: null,
    chainRows: 0,
    headSeq: null,
    chainStart: null,
    rowsBeforeChain: null,
    restoreRows: 0,
    restoreRanges: [],
    restoreRangesTruncated: false,
    checkpoints: { stored: 0, signatureVerified: 0, belowCut: 0 },
    anchors: { checked: 0, belowCut: 0 },
    walkFrom: null,
    straddlers: 0,
    findings: [{ level: 'ERROR', class: 'store-unreadable', message, ...(remedy != null ? { remedy } : {}) }]
  };
}

/**
 * Verify the trails of a store opened read-only (all of them, or `userIds`).
 * A trail that cannot be opened or read is reported `store-unreadable`, the
 * others are still verified.
 */
async function verifyAuditStore (store: AuditReadOnlyStore, options: StoreVerifyOptions = {}): Promise<AuditChainVerifyReport> {
  const storeTrails = options.userIds == null ? await store.trails() : null;
  const userIds = [...new Set(options.userIds ?? storeTrails as string[])];
  let anchorsOf = new Map<string, AuditAnchorLine[]>();
  if (options.anchors instanceof Map) {
    anchorsOf = options.anchors;
  } else {
    for (const a of options.anchors ?? []) {
      const list = anchorsOf.get(a.userId) ?? [];
      list.push(a);
      anchorsOf.set(a.userId, list);
    }
  }
  const trails: AuditTrailReport[] = [];
  for (const userId of userIds) {
    const trailOptions: VerifyOptions = { ...options, anchors: anchorsOf.get(userId) ?? [] };
    try {
      trails.push(await store.readTrail(userId, (reader) => verifyAuditTrail(reader, userId, trailOptions)));
    } catch (err) {
      if (err instanceof AuditStoreUnreadableError) {
        trails.push(unreadableTrail(userId, err.message, err.remedy));
      } else {
        trails.push(unreadableTrail(userId, 'the trail could not be read to its end: ' + ((err as Error)?.message ?? String(err)), null));
      }
    }
  }
  // Anchors of trails the store does not hold (only when all its trails are verified).
  const anchoredTrailsAbsent: AuditChainVerifyReport['anchoredTrailsAbsent'] = [];
  if (storeTrails != null) {
    const held = new Set(storeTrails);
    for (const [userId, list] of anchorsOf) {
      if (!held.has(userId)) anchoredTrailsAbsent.push({ userId, anchoredCheckpoints: list.length, lastSeq: list.reduce((m, a) => a.seq > m ? a.seq : m, 0) });
    }
    anchoredTrailsAbsent.sort((a, b) => a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0);
  }
  const count = (level: FindingLevel): number => trails.reduce((n, t) => n + t.findings.filter((f) => f.level === level).reduce((m, f) => m + (f.suppressed ?? 1), 0), 0) +
    (level === 'WARN' ? anchoredTrailsAbsent.length : 0);
  const summary: AuditChainVerifySummary = {
    trails: trails.length,
    chained: trails.filter((t) => t.chained).length,
    passed: trails.filter((t) => t.chained && t.status === 'pass').length,
    failed: trails.filter((t) => t.chained && t.status === 'fail').length,
    notChained: trails.filter((t) => !t.chained && t.status !== 'unreadable').length,
    notChainedFailed: trails.filter((t) => !t.chained && t.status === 'fail').length,
    unreadable: trails.filter((t) => t.status === 'unreadable').length,
    failFindings: count('FAIL'),
    warnFindings: count('WARN')
  };
  // A walk with keys starts only from a prune anchor a key given signed; without keys, from any.
  const cut = trails.filter((t) => t.walkFrom != null).length;
  const keyMode = options.publicKeys != null && options.publicKeys.size > 0;
  const cutTrails = { count: cut, signedByKeyGiven: keyMode ? cut : 0, unsignedOrUnknownKey: keyMode ? 0 : cut };
  let result: AuditChainVerifyReport['result'] = 'pass';
  if (summary.failed + summary.notChainedFailed > 0) result = 'fail';
  else if (summary.unreadable > 0) result = 'incomplete';
  else if (summary.passed === 0) result = 'nothing-verified';
  return {
    reportVersion: 1,
    readOnly: true,
    engine: store.engine,
    verifiedAt: new Date().toISOString(),
    chainSince: options.chainSinceMs != null ? new Date(options.chainSinceMs).toISOString() : null,
    result,
    summary,
    trails,
    publicKeys: [...(options.publicKeys?.keys() ?? [])],
    anchoredTrailsAbsent,
    cutTrails
  };
}

/** Exit code of `verify`: 1 when a failure was found, else 2 when a trail could not be read, else 0 (`nothing-verified` included). */
function verifyExitCode (report: AuditChainVerifyReport): 0 | 1 | 2 {
  if (report.result === 'fail') return 1;
  if (report.result === 'incomplete') return 2;
  return 0;
}

const TEXT_IDS_MAX = 20;

/** The report as text, for a human reader. */
function formatAuditChainReport (report: AuditChainVerifyReport): string {
  const lines: string[] = [];
  lines.push('audit chain verify: store opened read-only: nothing created or changed');
  lines.push(`engine: ${report.engine}; verified at ${report.verifiedAt}` + (report.chainSince != null ? `; chain since ${report.chainSince}` : ''));
  for (const t of report.trails) {
    lines.push('');
    if (t.status === 'unreadable') {
      lines.push(`trail ${t.userId}: COULD NOT BE READ`);
    } else if (!t.chained) {
      lines.push(`trail ${t.userId}: ${t.status === 'fail' ? 'FAIL, ' : ''}NOT CHAINED: ${t.rows} rows, none protected`);
    } else {
      const before = t.rowsBeforeChain === 'unknown' ? 'unknown' : String(t.rowsBeforeChain ?? 0);
      lines.push(`trail ${t.userId}: ${t.status === 'pass' ? 'PASS' : 'FAIL'} (${t.rows} rows: ${t.chainRows} in the chain, head at seq ${t.headSeq ?? '(missing)'})`);
      lines.push(`  INFO rows before the chain: ${before}; restored rows: ${t.restoreRows}`);
      if (t.restoreRows > 0) {
        const k = t.restoreRanges.length;
        const listed = t.restoreRanges.slice(0, TEXT_IDS_MAX).map((r) => r.fromSeq === r.toSeq ? String(r.fromSeq) : `${r.fromSeq}-${r.toSeq}`);
        lines.push(`  INFO restore rows: ${t.restoreRows} in ${k}${t.restoreRangesTruncated ? ' or more' : ''} range(s) (seqs ${listed.join(', ')}` +
          (k > TEXT_IDS_MAX || t.restoreRangesTruncated ? ', ...; --json lists them with their first and last records' : '') + ')');
      }
      if (t.walkFrom != null) {
        lines.push(`  INFO verified from the prune anchor at seq ${t.walkFrom.seq} (the records before it were removed by the retention)`);
      }
      if (t.checkpoints.stored > 0 || t.anchors.checked > 0 || t.anchors.belowCut > 0) {
        lines.push(`  INFO checkpoints: ${t.checkpoints.stored} stored, ${t.checkpoints.signatureVerified} with a signature verified` +
          (t.checkpoints.belowCut > 0 ? `, ${t.checkpoints.belowCut} below what is kept (not checked)` : '') +
          `; anchor lines: ${t.anchors.checked} checked` + (t.anchors.belowCut > 0 ? `, ${t.anchors.belowCut} below what is kept (not checked)` : ''));
      }
    }
    for (const f of t.findings) {
      if (f.class === 'no-chain') continue; // said on the trail's line
      if (f.suppressed != null) {
        lines.push(`  ${f.level} ${f.class}: ${f.message}`);
        continue;
      }
      const where = f.seq != null && f.class !== 'genesis-unverifiable' && f.class !== 'restart' ? ` at seq ${f.seq}` : '';
      if (f.class === 'unchained-row') {
        lines.push(`  ${f.level} unchained-row x ${f.count}: ${f.message}`);
        const ids = f.ids ?? [];
        if (ids.length > 0) {
          const more = (f.count ?? 0) - Math.min(ids.length, TEXT_IDS_MAX);
          const listed = Math.min(ids.length, ID_LIST_MAX);
          lines.push(`    ids: ${ids.slice(0, TEXT_IDS_MAX).join(', ')}${more > 0 ? `, ... (${more} more; --json lists ${listed} in all)` : ''}`);
        }
        if (f.hint != null) lines.push(`    hint (not a verification): ${f.hint}`);
        continue;
      }
      lines.push(`  ${f.level} ${f.class === 'genesis-unverifiable' || f.class === 'restart' ? '' : f.class + where + ': '}${f.message}`);
      if (f.hint != null) lines.push(`    hint (not a verification): ${f.hint}`);
      if (f.remedy != null) lines.push(`    remedy: ${f.remedy}`);
    }
  }
  for (const a of report.anchoredTrailsAbsent) {
    lines.push('');
    lines.push(`WARN anchored-trail-absent: trail ${a.userId} is not in the store, but ${a.anchoredCheckpoints} checkpoints of it are anchored ` +
      `(the last at seq ${a.lastSeq}): an erased account? match it with the erasure ledger`);
  }
  const s = report.summary;
  lines.push('');
  if (report.publicKeys.length > 0) lines.push(`checkpoint keys given: ${report.publicKeys.join(', ')}`);
  lines.push(`summary: ${s.trails} trails: ${s.chained} chained (${s.passed} passed, ${s.failed} failed), ${s.notChained} NOT chained` +
    (s.notChainedFailed > 0 ? ` (${s.notChainedFailed} failed under --chain-since)` : '') +
    (s.unreadable > 0 ? `, ${s.unreadable} could not be read` : '') + `; findings: ${s.failFindings} FAIL, ${s.warnFindings} WARN`);
  const c = report.cutTrails;
  if (c != null && c.count > 0) {
    lines.push(`trails verified from a prune anchor: ${c.count} (signed by a key given: ${c.signedByKeyGiven}, unsigned or unknown key: ${c.unsignedOrUnknownKey})`);
  }
  const resultText: Record<AuditChainVerifyReport['result'], string> = {
    pass: 'PASS' + (s.notChained > 0 ? ` (${s.notChained} trail${s.notChained > 1 ? 's' : ''} not chained, not verified)` : ''),
    fail: 'FAIL',
    incomplete: 'INCOMPLETE (a trail could not be read)',
    'nothing-verified': 'NOTHING VERIFIED (no trail is chained)'
  };
  lines.push(`result: ${resultText[report.result]}`);
  return lines.join('\n') + '\n';
}

export { verifyAuditTrail, verifyAuditStore, verifyChainRange, chainRowProblem, unverifiedOf, anchorHolds, verifyExitCode, formatAuditChainReport, AuditStoreUnreadableError, PAGE_SIZE as AUDIT_CHAIN_VERIFY_PAGE_SIZE, ID_LIST_MAX, FINDINGS_PER_CLASS_MAX, RESTORE_RANGES_MAX };
export type { AuditTrailReader, AuditReadOnlyStore, AuditChainFinding, AuditTrailReport, AuditChainVerifyReport, AuditChainVerifySummary, TrailRowStats, SidecarTables, AuditRecordLike, VerifyOptions, StoreVerifyOptions, ChainRangeCheck, UnverifiedAnchor, GenesisValues, RestoreRange };
