/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The audit chain (scheme `chain_v1`): each stored audit record of a trail
 * (an account's, or the platform trail) is linked to the record before it by
 * a SHA-256 hash over every stored field. The helpers here are the only
 * definition of the bytes that are hashed: both audit engines, the audit
 * component and the offline verifier use them.
 *
 * Bytes, in short:
 * - `N(e)`: the JSON array of the 17 stored fields of the record, in the
 *   order of {@link CHAIN_FIELDS}. Absent, undefined and null are `null`;
 *   `trashed` is `trashed === true`; `streamIds` keeps its order, and an
 *   empty list or `['']` is `null` (nothing else is filtered); `content`,
 *   `clientData` and `attachments` are taken after a JSON round trip.
 * - The canonical bytes of `N(e)`: RFC 8785 (JCS), UTF-8, with one
 *   extension: a lone surrogate code unit, in a value or a property name, is
 *   emitted as U+FFFD (property names are sorted on their original code
 *   units first). A string is never refused.
 * - Row hash: SHA-256 of `"pryv-audit-chain-v1" 0x00 seq 0x00 origin 0x00
 *   prev_hash 0x00 canonical_bytes`, `seq` in decimal, `prev_hash` as its 64
 *   lowercase hex characters. Every hash is lowercase hex.
 * - Genesis `prev_hash` of a trail's first chained record (seq 1):
 *   SHA-256 of `"pryv-audit-chain-v1:genesis" 0x00 userId 0x00 preChainCount
 *   0x00 startedMs` (the records the trail held before, and the wall clock of
 *   the first chained write, in milliseconds).
 * - Restart `prev_hash` (the chain could not continue, see the engines):
 *   SHA-256 of `"pryv-audit-chain-v1:restart" 0x00 userId 0x00 seq`, with the
 *   restart record's own seq.
 * - Checkpoint message (signed with Ed25519): `"pryv-audit-checkpoint-v1"
 *   0x00 userId 0x00 seq 0x00 row_hash 0x00 time_ms 0x00 reason`.
 *
 * Each engine hashes the record as it reads it back (its own `fromDB` of its
 * own `toDB`), so the hash stored at write equals the hash the verifier
 * recomputes from the stored row.
 */

import crypto from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { ed25519Key, signingKeyFingerprint } from '../backup/chain.ts';

/** Version of the scheme, stored on each chain row. */
const CHAIN_VERSION = 1;
const CHAIN_TAG = 'pryv-audit-chain-v1';
const GENESIS_TAG = 'pryv-audit-chain-v1:genesis';
const RESTART_TAG = 'pryv-audit-chain-v1:restart';
const CHECKPOINT_TAG = 'pryv-audit-checkpoint-v1';

/** `live`: written by the server; `restore`: imported (history not witnessed); `restart`: the chain could not continue. */
type ChainOrigin = 'live' | 'restore' | 'restart';
type CheckpointReason = 'periodic' | 'restore' | 'prune' | 'manual';
const ORIGINS: readonly ChainOrigin[] = Object.freeze(['live', 'restore', 'restart']);
const REASONS: readonly CheckpointReason[] = Object.freeze(['periodic', 'restore', 'prune', 'manual']);

/** The stored fields of an audit record, in the order they are hashed. */
const CHAIN_FIELDS: readonly string[] = Object.freeze(['id', 'headId', 'streamIds', 'time', 'endTime', 'deleted', 'type', 'content',
  'description', 'clientData', 'integrity', 'attachments', 'trashed', 'created', 'createdBy', 'modified', 'modifiedBy']);
const JSON_ROUND_TRIPPED = new Set(['content', 'clientData', 'attachments']);

/** Where a chained write left its trail; `createEvent` resolves with it when the chain is on. */
interface AuditChainPosition {
  seq: number;
  rowHash: string;
  lastCheckpointSeq: number | null;
  lastCheckpointMs: number | null;
  startedMs: number | null;
}

/** The head row of a trail. `preChainCount` / `startedMs` are null after a restart repaired a lost head. */
interface AuditChainHead {
  seq: number;
  rowHash: string;
  preChainCount: number | null;
  startedMs: number | null;
  lastCheckpointSeq: number | null;
  lastCheckpointMs: number | null;
  updatedMs: number;
}

/** One chain row, with the audit record it covers (null when that record is gone). */
interface AuditChainRow {
  seq: number;
  eventId: string;
  origin: ChainOrigin;
  prevHash: string;
  rowHash: string;
  chainVersion: number;
  event: Record<string, unknown> | null;
}

/** One stored checkpoint of a trail. */
interface AuditCheckpoint {
  seq: number;
  rowHash: string;
  timeMs: number;
  reason: CheckpointReason;
  keyId: string | null;
  signature: string | null;
}

/** Shared by a storage and its per-user databases: whether records are chained. */
type AuditChainSwitch = { on: boolean };

/** Thrown for a value that is not plain JSON (never out of an engine's read-back). */
class AuditChainCanonicalError extends Error {
  constructor (message: string) {
    super(message);
    this.name = 'AuditChainCanonicalError';
  }
}

// ---- RFC 8785 (JCS), with lone surrogates emitted as U+FFFD ----

function hex4 (n: number): string { return n.toString(16).padStart(4, '0'); }

function jcsString (s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : -1;
      if (d >= 0xdc00 && d <= 0xdfff) { out += s[i] + s[i + 1]; i++; continue; }
      out += '�';
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) { out += '�'; continue; }
    switch (c) {
      case 0x08: out += '\\b'; break;
      case 0x09: out += '\\t'; break;
      case 0x0a: out += '\\n'; break;
      case 0x0c: out += '\\f'; break;
      case 0x0d: out += '\\r'; break;
      case 0x22: out += '\\"'; break;
      case 0x5c: out += '\\\\'; break;
      default:
        out += c < 0x20 ? '\\u' + hex4(c) : s[i];
    }
  }
  return out + '"';
}

function jcsNumber (n: number): string {
  if (!Number.isFinite(n)) throw new AuditChainCanonicalError('non-finite number');
  if (Object.is(n, -0)) return '0';
  return String(n);
}

/** Order of RFC 8785: by UTF-16 code units, of the names as they are (before any replacement). */
function utf16Compare (a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const d = a.charCodeAt(i) - b.charCodeAt(i);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** RFC 8785 text of a plain JSON value (null, booleans, finite numbers, strings, arrays, plain objects). */
function canonicalJson (v: unknown): string {
  if (v === null) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (typeof v === 'number') return jcsNumber(v);
  if (typeof v === 'string') return jcsString(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).sort(utf16Compare);
    return '{' + keys.map((k) => {
      if (o[k] === undefined) throw new AuditChainCanonicalError('undefined member');
      return jcsString(k) + ':' + canonicalJson(o[k]);
    }).join(',') + '}';
  }
  throw new AuditChainCanonicalError('unsupported value type ' + typeof v);
}

// ---- N(e) ----

function jsonRoundTrip (v: unknown): unknown {
  const text = JSON.stringify(v);
  return text === undefined ? null : JSON.parse(text);
}

/** `N(e)`: the 17 stored fields of a record, normalised, in hashing order. */
function normaliseAuditRecord (e: Record<string, unknown>): unknown[] {
  return CHAIN_FIELDS.map((f) => {
    const v = e[f];
    if (f === 'trashed') return v === true;
    if (v === undefined || v === null) return null;
    if (f === 'streamIds') {
      if (!Array.isArray(v)) throw new AuditChainCanonicalError('streamIds must be an array');
      if (v.length === 0 || (v.length === 1 && v[0] === '')) return null;
      for (const s of v) if (typeof s !== 'string') throw new AuditChainCanonicalError('stream id not a string');
      return v;
    }
    if (JSON_ROUND_TRIPPED.has(f)) return jsonRoundTrip(v);
    return v;
  });
}

/** The canonical bytes of a record (as read back from its engine). */
function canonicalAuditRecord (e: Record<string, unknown>): Buffer {
  return Buffer.from(canonicalJson(normaliseAuditRecord(e)), 'utf8');
}

// ---- Hashes ----

const NUL = Buffer.from([0]);
const HEX64 = /^[0-9a-f]{64}$/;

function text (s: string | number): Buffer { return Buffer.from(String(s), 'utf8'); }
function sha256hex (buf: Buffer): string { return crypto.createHash('sha256').update(buf).digest('hex'); }

function decimal (n: number, what: string): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(what + ' must be a non-negative safe integer');
  return String(n);
}

function hashText (h: string, what: string): Buffer {
  if (typeof h !== 'string' || !HEX64.test(h)) throw new Error(what + ' must be 64 lowercase hex characters');
  return text(h);
}

function checkOrigin (origin: string): void {
  if (!ORIGINS.includes(origin as ChainOrigin)) throw new Error('unknown audit chain origin: ' + origin);
}

/** The bytes hashed for a chain row. */
function rowPreimage (seq: number, origin: ChainOrigin, prevHash: string, canonical: Buffer): Buffer {
  checkOrigin(origin);
  return Buffer.concat([text(CHAIN_TAG), NUL, text(decimal(seq, 'seq')), NUL, text(origin), NUL, hashText(prevHash, 'prev_hash'), NUL, canonical]);
}

/** `row_hash` of a chain row, from the canonical bytes of its record. */
function rowHash (seq: number, origin: ChainOrigin, prevHash: string, canonical: Buffer): string {
  return sha256hex(rowPreimage(seq, origin, prevHash, canonical));
}

/** `prev_hash` of the first chained record (seq 1) of a trail. */
function genesisHash (userId: string, preChainCount: number, startedMs: number): string {
  return sha256hex(Buffer.concat([text(GENESIS_TAG), NUL, text(userId), NUL, text(decimal(preChainCount, 'preChainCount')), NUL,
    text(decimal(startedMs, 'startedMs'))]));
}

/** `prev_hash` of a restart record, bound to its own seq. */
function restartHash (userId: string, seq: number): string {
  return sha256hex(Buffer.concat([text(RESTART_TAG), NUL, text(userId), NUL, text(decimal(seq, 'seq'))]));
}

/** The bytes a checkpoint signature covers. */
function checkpointMessage (userId: string, seq: number, rowHashHex: string, timeMs: number, reason: CheckpointReason): Buffer {
  if (!REASONS.includes(reason)) throw new Error('unknown audit checkpoint reason: ' + reason);
  return Buffer.concat([text(CHECKPOINT_TAG), NUL, text(userId), NUL, text(decimal(seq, 'seq')), NUL, hashText(rowHashHex, 'row_hash'), NUL,
    text(decimal(timeMs, 'time_ms')), NUL, text(reason)]);
}

// ---- Checkpoint signatures (Ed25519) and anchor lines ----

/** A key that is not an Ed25519 key of the kind asked: the message never quotes the key. */
class AuditChainKeyError extends Error {
  constructor (message: string) {
    super(message);
    this.name = 'AuditChainKeyError';
  }
}

/** An Ed25519 key (private or public) from PEM bytes or a KeyObject. */
function auditChainKey (key: string | Buffer | KeyObject, kind: 'private' | 'public'): KeyObject {
  let obj: KeyObject;
  try {
    obj = key instanceof crypto.KeyObject ? key : kind === 'private' ? crypto.createPrivateKey(key) : crypto.createPublicKey(key);
  } catch {
    throw new AuditChainKeyError(`not an Ed25519 ${kind} key (it cannot be read as a ${kind} key)`);
  }
  if (obj.asymmetricKeyType !== 'ed25519') throw new AuditChainKeyError(`not an Ed25519 ${kind} key (${String(obj.asymmetricKeyType ?? obj.type)})`);
  try {
    return ed25519Key(obj, kind);
  } catch {
    throw new AuditChainKeyError(`not an Ed25519 ${kind} key (a ${kind} key is required)`);
  }
}

/** The key id of a checkpoint: `sha256:<hex>` of the SPKI DER of the public key (as the backup run signatures). */
function auditChainKeyId (key: KeyObject): string {
  return signingKeyFingerprint(key);
}

/** The signature of a checkpoint: Ed25519 over {@link checkpointMessage}, standard padded base64. */
function signCheckpoint (userId: string, cp: Pick<AuditCheckpoint, 'seq' | 'rowHash' | 'timeMs' | 'reason'>, privateKey: KeyObject): string {
  return crypto.sign(null, checkpointMessage(userId, cp.seq, cp.rowHash, cp.timeMs, cp.reason), privateKey).toString('base64');
}

/** Whether `cp.signature` is the signature of `cp` by `publicKey` (false for anything malformed, never a throw). */
function checkpointSignatureValid (userId: string, cp: Pick<AuditCheckpoint, 'seq' | 'rowHash' | 'timeMs' | 'reason' | 'signature'>, publicKey: KeyObject): boolean {
  try {
    if (typeof cp.signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(cp.signature)) return false;
    return crypto.verify(null, checkpointMessage(userId, cp.seq, cp.rowHash, cp.timeMs, cp.reason), publicKey, Buffer.from(cp.signature, 'base64'));
  } catch {
    return false;
  }
}

/** One line of an anchor file: a signed checkpoint of a trail, kept outside the store. */
interface AuditAnchorLine {
  v: 1;
  userId: string;
  seq: number;
  rowHash: string;
  timeMs: number;
  reason: CheckpointReason;
  keyId: string;
  signature: string;
}

/** The anchor line of a signed checkpoint (keys in this order; a reader parses JSON and never depends on it), newline included. */
function anchorLineOf (userId: string, cp: AuditCheckpoint): string {
  if (cp.keyId == null || cp.signature == null) throw new Error('only a signed checkpoint is anchored');
  const line: AuditAnchorLine = { v: 1, userId, seq: cp.seq, rowHash: cp.rowHash, timeMs: cp.timeMs, reason: cp.reason, keyId: cp.keyId, signature: cp.signature };
  return JSON.stringify(line) + '\n';
}

/** An anchor line read back; throws on anything that is not one. */
function parseAnchorLine (text: string): AuditAnchorLine {
  const v = JSON.parse(text) as Record<string, unknown>;
  const ok = v != null && typeof v === 'object' && v.v === 1 && typeof v.userId === 'string' && v.userId !== '' &&
    Number.isSafeInteger(v.seq) && (v.seq as number) >= 1 && typeof v.rowHash === 'string' && HEX64.test(v.rowHash) &&
    Number.isSafeInteger(v.timeMs) && (v.timeMs as number) >= 0 && REASONS.includes(v.reason as CheckpointReason) &&
    typeof v.keyId === 'string' && typeof v.signature === 'string';
  if (!ok) throw new Error('not an audit chain anchor line');
  return v as unknown as AuditAnchorLine;
}

// ---- Trouble at write time: counted, logged at most once a minute per kind ----

type TroubleKind = 'restart' | 'unchained';
/**
 * Why a record was written outside the chain: the chain step failed
 * (`chain-error`: a chain table damaged or missing, the write lock not
 * obtained on SQLite), the trail's lock was not obtained within the record's
 * budget (`lock-timeout`), the budget was spent in the trail's queue
 * (`queue-wait`), the trail's queue was full (`queue-full`).
 */
type UnchainedReason = 'chain-error' | 'lock-timeout' | 'queue-wait' | 'queue-full';
/** Since the process started: chains restarted, and records written outside the chain. */
const auditChainTrouble: Record<TroubleKind, number> = { restart: 0, unchained: 0 };
/** Since the process started: the records written outside the chain, by reason. */
const auditChainUnchainedBy: Record<UnchainedReason, number> = { 'chain-error': 0, 'lock-timeout': 0, 'queue-wait': 0, 'queue-full': 0 };
const lastTroubleLog: Record<TroubleKind, number> = { restart: 0, unchained: 0 };
/**
 * Chained writes of this process waiting or running in the per-trail queues
 * of an engine that queues them (PostgreSQL): now, and the most seen since
 * start. The engine bounds each trail's queue (a record's wait budget, a
 * depth cap); past a bound the record is written outside the chain, never
 * dropped.
 */
const auditChainQueue: { depth: number, maxDepth: number } = { depth: 0, maxDepth: 0 };
/**
 * Since the process started: the prunes of the platform trail refused
 * because the chain below the cut, or the record of the previous anchor,
 * fails its check (nothing removed, nothing signed), in all and by the class
 * of the first failure (`row-mismatch`, `link-broken`, ..., or
 * `chain-unreadable` when the storage cannot read the chain). A refused prune
 * repeats at each sweep until the finding is dealt with.
 */
const auditChainPruneRefused: { total: number, byReason: Record<string, number> } = { total: 0, byReason: {} };

/** Count one refused prune of `reason`; returns the count since start. */
function countAuditChainPruneRefused (reason: string): number {
  auditChainPruneRefused.total++;
  auditChainPruneRefused.byReason[reason] = (auditChainPruneRefused.byReason[reason] ?? 0) + 1;
  return auditChainPruneRefused.total;
}
const TROUBLE_LOG_EVERY_MS = 60_000;

type ErrorLogger = { error: (msg: string) => void };

/**
 * Count one chain trouble of `kind` and log it as an error, at most once a
 * minute per kind (with the count since the last line). The record itself is
 * never lost: the caller writes it (restart marker, or outside the chain).
 */
function reportAuditChainTrouble (logger: ErrorLogger | null | undefined, kind: TroubleKind, userId: string, detail: string, reason: UnchainedReason = 'chain-error'): void {
  auditChainTrouble[kind]++;
  if (kind === 'unchained') auditChainUnchainedBy[reason]++;
  const now = Date.now();
  if (now - lastTroubleLog[kind] < TROUBLE_LOG_EVERY_MS) return;
  lastTroubleLog[kind] = now;
  const what = kind === 'restart'
    ? 'the audit chain of a trail could not continue and was restarted (a restart marker was written)'
    : 'an audit record was written outside the audit chain (' + reason + ')';
  logger?.error(`${what}: trail ${JSON.stringify(userId)}: ${detail} (${auditChainTrouble[kind]} since start; ` +
    `chained writes queued: ${auditChainQueue.depth}, at most ${auditChainQueue.maxDepth})`);
}

// ---- Import (a restore) and the summary of a backup run ----

/**
 * What `importAllEvents` did: the rows inserted (a row whose id is already
 * there is skipped), how many of them it linked (the others are outside the
 * chain: a batch whose chain step failed, or a row whose id already had a
 * chain row), whether the chain was on, and the first and last seq it linked
 * (null when it linked none). Rows are linked with origin `restore`, in the
 * order given, one transaction per batch under the trail's lock; the seqs
 * between the first and the last may also hold records written live between
 * two batches. An import that throws carries what it did before the failure
 * as the error's `importResult`.
 */
interface AuditImportResult {
  imported: number;
  linked: number;
  chained: boolean;
  firstSeq: number | null;
  lastSeq: number | null;
}

/**
 * Rows an import links per transaction, holding the trail's lock (a live
 * record of that trail waits about this long for it), and the time after
 * which a batch stops early (a slow database, large records). Measured on a
 * laptop, records of about 300 bytes: 500 rows commit in about 0.08 s on
 * PostgreSQL and 0.03 s on SQLite (the throughput is the same from 250 to
 * 2000 rows a batch), far under the 5 s a record may wait for the chain.
 * Tests change them.
 */
const auditChainImport: { batchSize: number, maxMs: number } = { batchSize: 500, maxMs: 250 };

/** `err` with `result` (a copy) attached as `importResult`, when it is an object. */
function withImportResult (err: unknown, result: AuditImportResult): unknown {
  if (err != null && typeof err === 'object' && !('importResult' in err)) (err as { importResult?: AuditImportResult }).importResult = { ...result };
  return err;
}

/**
 * The audit chain of an account as a backup run found it, kept in the run's
 * manifest (each account's entry): the head right after the account's audit
 * export (every chained record the run exported has a seq at or below it;
 * records newer than the run's snapshot may be chained below it too), and the
 * stored checkpoint of the highest seq (a signed one before an unsigned one
 * at the same seq), or null.
 */
interface AuditChainSummary {
  headSeq: number;
  headHash: string;
  lastCheckpoint: AuditCheckpoint | null;
}

const KEY_ID_RE = /^sha256:[0-9a-f]{64}$/;
const SIGNATURE_RE = /^[A-Za-z0-9+/]{1,256}={0,2}$/;

/** A checkpoint read from input (a backup manifest), or null when it is not a well-formed one. */
function checkpointOf (v: unknown): AuditCheckpoint | null {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return null;
  const c = v as Record<string, unknown>;
  const signed = c.keyId != null || c.signature != null;
  const ok = Number.isSafeInteger(c.seq) && (c.seq as number) >= 1 && typeof c.rowHash === 'string' && HEX64.test(c.rowHash) &&
    Number.isSafeInteger(c.timeMs) && (c.timeMs as number) >= 0 && REASONS.includes(c.reason as CheckpointReason) &&
    (!signed || (typeof c.keyId === 'string' && KEY_ID_RE.test(c.keyId) && typeof c.signature === 'string' && SIGNATURE_RE.test(c.signature)));
  if (!ok) return null;
  return { seq: c.seq as number, rowHash: c.rowHash as string, timeMs: c.timeMs as number, reason: c.reason as CheckpointReason, keyId: signed ? c.keyId as string : null, signature: signed ? c.signature as string : null };
}

/**
 * The summary of a backup manifest's entry, checked (a manifest is input,
 * and the summary is copied into an audit record): only its known fields,
 * each well-formed, else null. A malformed `lastCheckpoint` alone is dropped.
 */
function auditChainSummaryOf (value: unknown): AuditChainSummary | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
  const s = value as Record<string, unknown>;
  if (!Number.isSafeInteger(s.headSeq) || (s.headSeq as number) < 1 || typeof s.headHash !== 'string' || !HEX64.test(s.headHash)) return null;
  return { headSeq: s.headSeq as number, headHash: s.headHash as string, lastCheckpoint: checkpointOf(s.lastCheckpoint) };
}

type SummaryTrail = { auditChainHead?: () => Promise<AuditChainHead | null>, auditCheckpoints?: () => Promise<AuditCheckpoint[]> };

/** The summary of a trail now (see `AuditChainSummary`), null when it has no chain or its engine cannot tell. */
async function readAuditChainSummary (trail: SummaryTrail): Promise<AuditChainSummary | null> {
  if (typeof trail.auditChainHead !== 'function') return null;
  const head = await trail.auditChainHead();
  if (head == null) return null;
  let last: AuditCheckpoint | null = null;
  if (typeof trail.auditCheckpoints === 'function') {
    for (const cp of await trail.auditCheckpoints()) {
      if (last == null || cp.seq > last.seq || (cp.seq === last.seq && last.signature == null && cp.signature != null)) last = cp;
    }
  }
  return { headSeq: head.seq, headHash: head.rowHash, lastCheckpoint: last };
}

type ClaimedHeadState = 'found' | 'differs' | 'unknown';
type ClaimTrail = { auditChainHead?: () => Promise<AuditChainHead | null>, auditChainRows?: (afterSeq: number | null, limit: number) => Promise<AuditChainRow[]> };

/**
 * Whether a trail holds the head a backup claims for it (a pure read):
 * `found` when its chain row at `headSeq` has `headHash`; `differs` when that
 * row has another hash, or when `headSeq` is above the trail's head (a kept
 * chain's seqs never go down); `unknown` when there is no row at that seq
 * below the head (cut by the retention, or missing: `verify` reports a hole),
 * when the trail has no chain, or when its engine cannot tell.
 */
async function claimedHeadState (trail: ClaimTrail, claim: Pick<AuditChainSummary, 'headSeq' | 'headHash'>): Promise<ClaimedHeadState> {
  if (typeof trail.auditChainHead !== 'function' || typeof trail.auditChainRows !== 'function') return 'unknown';
  const head = await trail.auditChainHead();
  if (head == null) return 'unknown';
  if (claim.headSeq > head.seq) return 'differs';
  const [row] = await trail.auditChainRows(claim.headSeq - 1, 1);
  if (row == null || row.seq !== claim.headSeq) return 'unknown';
  return row.rowHash === claim.headHash ? 'found' : 'differs';
}

/** Tests only: forget the rate limit of the trouble log. */
function resetAuditChainTroubleLogTestOnly (): void {
  lastTroubleLog.restart = 0;
  lastTroubleLog.unchained = 0;
}

export {
  CHAIN_VERSION,
  CHAIN_TAG,
  GENESIS_TAG,
  RESTART_TAG,
  CHECKPOINT_TAG,
  CHAIN_FIELDS,
  ORIGINS,
  REASONS,
  AuditChainCanonicalError,
  canonicalJson,
  normaliseAuditRecord,
  canonicalAuditRecord,
  rowPreimage,
  rowHash,
  genesisHash,
  restartHash,
  checkpointMessage,
  AuditChainKeyError,
  auditChainKey,
  auditChainKeyId,
  signCheckpoint,
  checkpointSignatureValid,
  anchorLineOf,
  parseAnchorLine,
  auditChainTrouble,
  auditChainPruneRefused,
  countAuditChainPruneRefused,
  auditChainUnchainedBy,
  auditChainQueue,
  reportAuditChainTrouble,
  resetAuditChainTroubleLogTestOnly,
  auditChainImport,
  withImportResult,
  auditChainSummaryOf,
  readAuditChainSummary,
  claimedHeadState
};
export type { ChainOrigin, CheckpointReason, UnchainedReason, AuditChainPosition, AuditChainHead, AuditChainRow, AuditCheckpoint, AuditChainSwitch, AuditAnchorLine, AuditImportResult, AuditChainSummary, ClaimedHeadState };
