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
 * Per trail, the chain is walked in seq order from seq 1: every row hash is
 * recomputed from the record as stored, every link checked against the row
 * before it (or the genesis, or the restart hash of its own seq), the head
 * against the last row; then the records outside the chain are listed. The
 * walk follows `seq` only: record times are not in seq order (a record
 * written outside the chain, or by another process, may carry an earlier
 * time), so no check of time along the chain is made.
 *
 * Classes of findings:
 * - FAIL: `row-mismatch`, `row-missing`, `link-broken`, `seq-gap`,
 *   `genesis-mismatch`, `genesis-unverifiable`, `head-mismatch`, `restart`,
 *   `unchained-row`;
 * - WARN: `no-chain` (a trail without the chain's tables, or with them
 *   empty: never called verified), `row-hidden`;
 * - ERROR: `store-unreadable` (the trail could not be opened read-only).
 */

import type { AuditChainHead, AuditChainRow } from './auditChain.ts';
import { CHAIN_VERSION, ORIGINS, canonicalAuditRecord, rowHash, genesisHash, restartHash } from './auditChain.ts';

/** Whether the store of a trail has the chain's tables. */
type SidecarTables = 'present' | 'absent';

/** A record as an engine reads it back (the stored fields, absent when null). */
type AuditRecordLike = Record<string, unknown>;

/** Counts of a trail's records, all of them (hidden rows included). */
type TrailRowStats = { count: number, minTime: number | null, maxTime: number | null };

/**
 * One trail of a store opened read-only, inside one read snapshot. When the
 * chain's tables are absent, `head` gives null, `chainRows` nothing, and
 * `unchainedRows` every record.
 */
interface AuditTrailReader {
  sidecarTables: SidecarTables;
  head (): Promise<AuditChainHead | null>;
  chainRows (afterSeq: number, limit: number): Promise<AuditChainRow[]>;
  unchainedRows (afterId: string | null, limit: number): Promise<AuditRecordLike[]>;
  rowStats (): Promise<TrailRowStats>;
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
  'restart' | 'unchained-row' | 'no-chain' | 'row-hidden' | 'store-unreadable';

/** Why records outside the chain are failures. */
type UnchainedWhy = 'after-chain-start' | 'more-than-counted-before-chain' | 'chain-start-unknown' | 'after-chain-since';

interface AuditChainFinding {
  level: FindingLevel;
  class: FindingClass;
  message: string;
  /** Position in the chain, when the finding has one. */
  seq?: number;
  eventId?: string;
  /** `seq-gap`: how many seqs are missing from `seq` on. `unchained-row`, `no-chain`: how many records. */
  count?: number;
  /** `unchained-row`: the ids of the records (all of them, or the first `UNCHAINED_IDS_MAX` with `idsTruncated`). */
  ids?: string[];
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
  result: 'pass' | 'fail' | 'incomplete';
  summary: { trails: number, chained: number, notChained: number, passed: number, failed: number, unreadable: number, fail: number, warn: number };
  trails: AuditTrailReport[];
}

type VerifyOptions = {
  /** Milliseconds since the epoch: every record outside the chain with a later time is a failure. */
  chainSinceMs?: number | null;
  /** Rows read per statement. */
  pageSize?: number;
};

const PAGE_SIZE = 1000;
/** At most this many ids listed for the records counted before the chain when they are more than its genesis counted. */
const UNCHAINED_IDS_MAX = 1000;

function msOf (time: unknown): number | null {
  return typeof time === 'number' && Number.isFinite(time) ? Math.round(time * 1000) : null;
}

function isoOf (time: number | null | undefined): string {
  return time == null ? '(no time)' : new Date(time * 1000).toISOString();
}

/** Records outside the chain, gathered for one finding. */
class RecordSet {
  ids: string[] = [];
  count = 0;
  firstTime: number | null = null;
  lastTime: number | null = null;
  cap: number;
  constructor (cap: number = Infinity) { this.cap = cap; }
  add (e: AuditRecordLike): void {
    this.count++;
    if (this.ids.length < this.cap) this.ids.push(String(e.id));
    const t = typeof e.time === 'number' ? e.time : null;
    if (t != null) {
      if (this.firstTime == null || t < this.firstTime) this.firstTime = t;
      if (this.lastTime == null || t > this.lastTime) this.lastTime = t;
    }
  }
}

function unchainedFinding (set: RecordSet, why: UnchainedWhy, message: string, hint?: string): AuditChainFinding {
  const f: AuditChainFinding = { level: 'FAIL', class: 'unchained-row', why, count: set.count, ids: set.ids, firstTime: set.firstTime, lastTime: set.lastTime, message };
  if (set.ids.length < set.count) f.idsTruncated = true;
  if (hint != null) f.hint = hint;
  return f;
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
    findings: []
  };
  const findings = report.findings;

  const head = reader.sidecarTables === 'present' ? await reader.head() : null;
  const firstPage = reader.sidecarTables === 'present' ? await reader.chainRows(0, pageSize) : [];

  // ---- A trail without the chain: one WARN, never "verified" ----
  if (head == null && firstPage.length === 0) {
    const sidecarTables = reader.sidecarTables === 'absent' ? 'absent' : 'empty';
    findings.push({
      level: 'WARN',
      class: 'no-chain',
      sidecarTables,
      count: stats.count,
      firstTime: stats.minTime,
      lastTime: stats.maxTime,
      message: `NOT CHAINED: ${stats.count} rows, none protected (the audit chain's tables are ${sidecarTables === 'absent' ? 'absent' : 'empty'}` +
        (stats.count > 0 ? `; rows from ${isoOf(stats.minTime)} to ${isoOf(stats.maxTime)})` : ')')
    });
    if (chainSinceMs != null) {
      const late = new RecordSet();
      await eachUnchained(reader, pageSize, (e) => {
        const ms = msOf(e.time);
        if (ms != null && ms > chainSinceMs) late.add(e);
      });
      if (late.count > 0) {
        findings.push(unchainedFinding(late, 'after-chain-since', `${late.count} rows outside the chain written after the chain-since time ` +
          `${new Date(chainSinceMs).toISOString()} (first ${isoOf(late.firstTime)}, last ${isoOf(late.lastTime)})`));
      }
    }
    report.status = findings.some((f) => f.level === 'FAIL') ? 'fail' : 'not-chained';
    return report;
  }

  // ---- The chain ----
  report.chained = true;
  report.headSeq = head?.seq ?? null;
  const known = head != null && head.preChainCount != null && head.startedMs != null;
  report.chainStart = { known, preChainCount: known ? head!.preChainCount : null, startedMs: known ? head!.startedMs : null };
  if (head == null) {
    findings.push({ level: 'FAIL', class: 'head-mismatch', message: 'the head row of this trail is missing while chain rows exist' });
  }

  let expected = 1;
  let prev: AuditChainRow | null = null;
  let genesisUnverifiable = false;
  let minChainedTime: number | null = null;
  let page = firstPage;
  while (page.length > 0) {
    for (const row of page) {
      report.chainRows++;
      let linkCheckable = true;
      if (row.seq !== expected) {
        if (row.seq > expected) {
          findings.push({
            level: 'FAIL',
            class: 'seq-gap',
            seq: expected,
            count: row.seq - expected,
            message: `seq ${expected}${row.seq - expected > 1 ? ' to ' + (row.seq - 1) : ''} missing from the chain`
          });
        }
        linkCheckable = false; // the row before this one is not there
      }
      checkRow(row);
      if (linkCheckable || row.origin === 'restart') checkLink(row);
      prev = row;
      expected = row.seq + 1;
    }
    page = page.length < pageSize ? [] : await reader.chainRows(prev!.seq, pageSize);
  }

  function checkLink (row: AuditChainRow): void {
    if (row.origin === 'restart') {
      if (row.prevHash !== restartHash(userId, row.seq)) {
        findings.push({ level: 'FAIL', class: 'link-broken', seq: row.seq, eventId: row.eventId, message: `seq ${row.seq}: the restart marker's link is not the restart hash of its seq` });
      }
      return;
    }
    if (row.seq === 1) {
      if (!known) { genesisUnverifiable = true; return; }
      if (row.prevHash !== genesisHash(userId, head!.preChainCount as number, head!.startedMs as number)) {
        findings.push({
          level: 'FAIL',
          class: 'genesis-mismatch',
          seq: 1,
          eventId: row.eventId,
          message: 'seq 1: the link is not the genesis of this trail (its id, the rows before the chain and the start time)'
        });
      }
      return;
    }
    if (prev != null && row.prevHash !== prev.rowHash) {
      findings.push({ level: 'FAIL', class: 'link-broken', seq: row.seq, eventId: row.eventId, message: `seq ${row.seq}: the link is not the hash of seq ${prev.seq}` });
    }
  }

  function checkRow (row: AuditChainRow): void {
    if (row.origin === 'restart') {
      findings.push({
        level: 'FAIL',
        class: 'restart',
        seq: row.seq,
        eventId: row.eventId,
        message: known
          ? `restart at seq ${row.seq}: the chain could not continue and was restarted`
          : `restart at seq ${row.seq}: the head of this trail was lost and rebuilt`
      });
    }
    if (row.chainVersion !== CHAIN_VERSION || !ORIGINS.includes(row.origin)) {
      findings.push({
        level: 'FAIL',
        class: 'row-mismatch',
        seq: row.seq,
        eventId: row.eventId,
        message: `seq ${row.seq}: unknown chain version ${row.chainVersion} or origin ${JSON.stringify(row.origin)}`
      });
      return;
    }
    if (row.event == null) {
      findings.push({ level: 'FAIL', class: 'row-missing', seq: row.seq, eventId: row.eventId, message: `seq ${row.seq}: the record ${row.eventId} is gone` });
      return;
    }
    const e = row.event;
    let recomputed: string | null = null;
    let why = 'the record differs from what was chained';
    try {
      recomputed = rowHash(row.seq, row.origin, row.prevHash, canonicalAuditRecord(e));
    } catch (err) {
      why = 'the record or the chain row cannot be hashed: ' + ((err as Error)?.message ?? String(err));
    }
    if (recomputed !== row.rowHash) {
      findings.push({ level: 'FAIL', class: 'row-mismatch', seq: row.seq, eventId: row.eventId, message: `seq ${row.seq}: ${why} (record ${row.eventId})` });
    }
    if (e.deleted != null || e.headId != null || e.trashed === true) {
      findings.push({
        level: 'WARN',
        class: 'row-hidden',
        seq: row.seq,
        eventId: row.eventId,
        message: `seq ${row.seq}: the record ${row.eventId} carries ${['deleted', 'headId', 'trashed'].filter((k) => k === 'trashed' ? e.trashed === true : e[k] != null).join(', ')}: hidden from reads`
      });
    }
    if (row.origin === 'restore') report.restoreRows++;
    if (typeof e.time === 'number' && (minChainedTime == null || e.time < minChainedTime)) minChainedTime = e.time;
  }

  if (genesisUnverifiable) {
    findings.push({
      level: 'FAIL',
      class: 'genesis-unverifiable',
      seq: 1,
      message: 'genesis-unverifiable: the chain\'s start values (rows before the chain, start time) were lost with the head'
    });
  }
  if (head != null) {
    if (prev == null) {
      findings.push({ level: 'FAIL', class: 'head-mismatch', seq: head.seq, message: `the head names seq ${head.seq} but the trail has no chain row` });
    } else if (head.seq !== prev.seq || head.rowHash !== prev.rowHash) {
      findings.push({
        level: 'FAIL',
        class: 'head-mismatch',
        seq: head.seq,
        message: `the head names seq ${head.seq}${head.seq === prev.seq ? ' with another hash' : ''}, the last chain row is seq ${prev.seq}`
      });
    }
  }

  // ---- The records outside the chain ----
  const afterStart = new RecordSet();
  const unknownStart = new RecordSet();
  const afterSince = new RecordSet();
  const before = new RecordSet(UNCHAINED_IDS_MAX);
  let olderThanChain = 0;
  await eachUnchained(reader, pageSize, (e) => {
    const ms = msOf(e.time);
    if (!known) {
      unknownStart.add(e);
      if (minChainedTime != null && typeof e.time === 'number' && e.time < minChainedTime) olderThanChain++;
    } else if (ms != null && ms > (head!.startedMs as number)) {
      afterStart.add(e);
    } else {
      before.add(e);
      if (chainSinceMs != null && ms != null && ms > chainSinceMs) afterSince.add(e);
    }
  });
  if (known) {
    report.rowsBeforeChain = before.count;
    if (afterStart.count > 0) {
      findings.push(unchainedFinding(afterStart, 'after-chain-start', `${afterStart.count} rows outside the chain written after the chain's start ` +
        `(first ${isoOf(afterStart.firstTime)}, last ${isoOf(afterStart.lastTime)})`));
    }
    const counted = head!.preChainCount as number;
    if (before.count > counted) {
      findings.push(unchainedFinding(before, 'more-than-counted-before-chain', `${before.count} rows outside the chain at or before its start, ` +
        `but its genesis counted ${counted}: ${before.count - counted} more`));
    }
    if (afterSince.count > 0) {
      findings.push(unchainedFinding(afterSince, 'after-chain-since', `${afterSince.count} rows outside the chain written after the chain-since time ` +
        `${new Date(chainSinceMs as number).toISOString()} (first ${isoOf(afterSince.firstTime)}, last ${isoOf(afterSince.lastTime)})`));
    }
  } else {
    report.rowsBeforeChain = 'unknown';
    if (unknownStart.count > 0) {
      findings.push(unchainedFinding(unknownStart, 'chain-start-unknown', `${unknownStart.count} rows outside the chain, none can be shown to ` +
        `predate it (first ${isoOf(unknownStart.firstTime)}, last ${isoOf(unknownStart.lastTime)})`,
      `${olderThanChain} of them are older than the oldest chained row`));
    }
  }

  report.status = findings.some((f) => f.level === 'FAIL') ? 'fail' : 'pass';
  return report;
}

async function eachUnchained (reader: AuditTrailReader, pageSize: number, fn: (e: AuditRecordLike) => void): Promise<void> {
  let afterId: string | null = null;
  for (;;) {
    const page = await reader.unchainedRows(afterId, pageSize);
    for (const e of page) fn(e);
    if (page.length < pageSize) return;
    afterId = String(page[page.length - 1].id);
  }
}

/**
 * Verify the trails of a store opened read-only (all of them, or `userIds`).
 * A trail that cannot be opened is reported `store-unreadable`, the others
 * are still verified.
 */
async function verifyAuditStore (store: AuditReadOnlyStore, options: VerifyOptions & { userIds?: string[] | null } = {}): Promise<AuditChainVerifyReport> {
  const userIds = options.userIds ?? await store.trails();
  const trails: AuditTrailReport[] = [];
  for (const userId of userIds) {
    try {
      trails.push(await store.readTrail(userId, (reader) => verifyAuditTrail(reader, userId, options)));
    } catch (err) {
      if (!(err instanceof AuditStoreUnreadableError)) throw err;
      trails.push({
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
        findings: [{ level: 'ERROR', class: 'store-unreadable', message: err.message, ...(err.remedy != null ? { remedy: err.remedy } : {}) }]
      });
    }
  }
  const count = (level: FindingLevel): number => trails.reduce((n, t) => n + t.findings.filter((f) => f.level === level).length, 0);
  const summary = {
    trails: trails.length,
    chained: trails.filter((t) => t.chained).length,
    notChained: trails.filter((t) => !t.chained && t.status !== 'unreadable').length,
    passed: trails.filter((t) => t.status === 'pass').length,
    failed: trails.filter((t) => t.status === 'fail').length,
    unreadable: trails.filter((t) => t.status === 'unreadable').length,
    fail: count('FAIL'),
    warn: count('WARN')
  };
  return {
    reportVersion: 1,
    readOnly: true,
    engine: store.engine,
    verifiedAt: new Date().toISOString(),
    chainSince: options.chainSinceMs != null ? new Date(options.chainSinceMs).toISOString() : null,
    result: summary.failed > 0 ? 'fail' : summary.unreadable > 0 ? 'incomplete' : 'pass',
    summary,
    trails
  };
}

/** Exit code of `verify`: 1 when a failure was found, else 2 when a trail could not be read, else 0. */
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
    }
    for (const f of t.findings) {
      if (f.class === 'no-chain') continue; // said on the trail's line
      const where = f.seq != null && f.class !== 'genesis-unverifiable' && f.class !== 'restart' ? ` at seq ${f.seq}` : '';
      if (f.class === 'unchained-row') {
        lines.push(`  ${f.level} unchained-row x ${f.count}: ${f.message}`);
        const ids = f.ids ?? [];
        const more = (f.count ?? 0) - Math.min(ids.length, TEXT_IDS_MAX);
        lines.push(`    ids: ${ids.slice(0, TEXT_IDS_MAX).join(', ')}${more > 0 ? `, ... (${more} more, listed with --json)` : ''}`);
        if (f.hint != null) lines.push(`    hint (not a verification): ${f.hint}`);
        continue;
      }
      lines.push(`  ${f.level} ${f.class === 'genesis-unverifiable' || f.class === 'restart' ? '' : f.class + where + ': '}${f.message}`);
      if (f.remedy != null) lines.push(`    remedy: ${f.remedy}`);
    }
  }
  const s = report.summary;
  lines.push('');
  lines.push(`summary: ${s.trails} trails: ${s.chained} chained (${s.passed} passed, ${s.failed} failed), ${s.notChained} NOT chained` +
    (s.unreadable > 0 ? `, ${s.unreadable} could not be read` : '') + `; findings: ${s.fail} FAIL, ${s.warn} WARN`);
  lines.push(`result: ${report.result.toUpperCase()}`);
  return lines.join('\n') + '\n';
}

export { verifyAuditTrail, verifyAuditStore, verifyExitCode, formatAuditChainReport, AuditStoreUnreadableError, PAGE_SIZE as AUDIT_CHAIN_VERIFY_PAGE_SIZE };
export type { AuditTrailReader, AuditReadOnlyStore, AuditChainFinding, AuditTrailReport, AuditChainVerifyReport, TrailRowStats, SidecarTables, AuditRecordLike, VerifyOptions };
