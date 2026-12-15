/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Checkpoints of the audit chain (see storages/interfaces/auditStorage/auditChain.ts):
 * the head of a trail signed with an Ed25519 key, so that a chain recomputed
 * by someone without the key no longer matches. The engines store and return
 * positions and never see a key: the key, the decision, the signature and
 * the anchor live here.
 *
 * - The key (`audit.chain.checkpoint.privateKeyFile`, a PEM file) is optional:
 *   without it the chain runs hash-only and no periodic checkpoint is
 *   written (an unsigned one would prove nothing). Its key id is the SHA-256
 *   fingerprint of the public key (`keyId`, when set, is an assertion of it).
 * - The trigger is lazy, at write time, no timer: after a chained write, a
 *   checkpoint is due when `everyRows` records were chained since the last
 *   one, or when a record was chained and `everySeconds` passed since the
 *   last one (or the chain's start). A null in the position reads as 0 (a
 *   head rebuilt after a loss: the first write after it is checkpointed at
 *   once). The checkpoint is written after the record's transaction, never
 *   under the trail's lock; a failure only delays it to a later write.
 * - Each signed checkpoint stored can be anchored: one JSON line appended to
 *   `anchorFile` and/or written to the standard input of `anchorCommand` (an
 *   argument list, no shell). The anchor never blocks or fails a write: it is
 *   queued, one command at a time with a time limit, a full queue drops the
 *   line (counted, logged).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { auditChainKey, auditChainKeyId, signCheckpoint, anchorLineOf, checkpointSignatureValid } from 'storages/interfaces/auditStorage/auditChain.ts';
import type { AuditChainPosition, AuditChainHead, AuditCheckpoint, CheckpointReason } from 'storages/interfaces/auditStorage/auditChain.ts';

type ConfigReader = { get: (key: string) => unknown };
type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string, err?: unknown) => void };
type Problem = { message: string; path: string[] };

/** A trail that can store a checkpoint (the engines' per-user audit database). */
export type CheckpointTrail = { writeCheckpoint?: (cp: AuditCheckpoint) => Promise<{ stored: boolean, existing?: AuditCheckpoint | null }> };

export const CHECKPOINT_EVERY_ROWS_DEFAULT = 1000;
export const CHECKPOINT_EVERY_SECONDS_DEFAULT = 3600;
const EVERY_ROWS_MAX = 100_000_000;
const EVERY_SECONDS_MAX = 366 * 86400;

/** At most this many anchor lines waiting per destination; past it a line is dropped (counted, logged). */
export const ANCHOR_QUEUE_MAX = 1000;
/** An anchor command that has not exited within this time is killed (the line counts as failed). */
export const ANCHOR_COMMAND_TIMEOUT_MS = 10_000;

const KEYS = {
  active: ['audit', 'chain', 'active'],
  everyRows: ['audit', 'chain', 'checkpoint', 'everyRows'],
  everySeconds: ['audit', 'chain', 'checkpoint', 'everySeconds'],
  privateKeyFile: ['audit', 'chain', 'checkpoint', 'privateKeyFile'],
  keyId: ['audit', 'chain', 'checkpoint', 'keyId'],
  anchorFile: ['audit', 'chain', 'checkpoint', 'anchorFile'],
  anchorCommand: ['audit', 'chain', 'checkpoint', 'anchorCommand']
};
const dotted = (p: string[]): string => p.join('.');

function read (config: ConfigReader, p: string[]): unknown {
  try {
    return config.get(p.join(':'));
  } catch {
    return undefined;
  }
}

export type CheckpointSettings = {
  everyRows: number;
  everySeconds: number;
  privateKeyFile: string | null;
  keyId: string | null;
  anchorFile: string | null;
  anchorCommand: string[] | null;
};

/** The settings as configured (null and absent read as the defaults); assumes `describeAuditChainConfig` found no problem. */
export function checkpointSettings (config: ConfigReader): CheckpointSettings {
  const rows = read(config, KEYS.everyRows);
  const seconds = read(config, KEYS.everySeconds);
  const str = (v: unknown): string | null => typeof v === 'string' && v !== '' ? v : null;
  const cmd = read(config, KEYS.anchorCommand);
  return {
    everyRows: Number.isSafeInteger(rows) ? rows as number : CHECKPOINT_EVERY_ROWS_DEFAULT,
    everySeconds: Number.isSafeInteger(seconds) ? seconds as number : CHECKPOINT_EVERY_SECONDS_DEFAULT,
    privateKeyFile: str(read(config, KEYS.privateKeyFile)),
    keyId: str(read(config, KEYS.keyId)),
    anchorFile: str(read(config, KEYS.anchorFile)),
    anchorCommand: Array.isArray(cmd) && cmd.length > 0 ? cmd.map(String) : null
  };
}

/** The checkpoint key of a PEM file; throws a message that never quotes the file's content. */
export function loadCheckpointKey (file: string): KeyObject {
  let pem: Buffer;
  try {
    pem = fs.readFileSync(path.resolve(file));
  } catch (err) {
    throw new Error(`${dotted(KEYS.privateKeyFile)}: ${file} cannot be read (${(err as NodeJS.ErrnoException)?.code ?? 'error'})`);
  }
  try {
    return auditChainKey(pem, 'private');
  } catch (err) {
    throw new Error(`${dotted(KEYS.privateKeyFile)}: ${file} is ${(err as Error).message}`);
  }
}

/**
 * The boot's check of `audit.chain.*` (also run by bin/check-config.js):
 * `problems` refuse the boot, `warnings` are logged. The key file is read
 * (never echoed): it must parse as an Ed25519 private key, and match
 * `keyId` when that is set; the anchor settings need a key file.
 */
export function describeAuditChainConfig (config: ConfigReader): { problems: Problem[]; warnings: string[] } {
  const problems: Problem[] = [];
  const warnings: string[] = [];
  const active = read(config, KEYS.active);
  if (active != null && typeof active !== 'boolean') {
    problems.push({ message: `'audit:chain:active' must be true or false. Got: ${JSON.stringify(active)}.`, path: KEYS.active });
  }
  const integer = (p: string[], min: number, max: number): void => {
    const v = read(config, p);
    if (v == null) return;
    if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) {
      problems.push({ message: `${dotted(p)} must be a whole number from ${min} to ${max}. Got: ${JSON.stringify(v)}.`, path: p });
    }
  };
  integer(KEYS.everyRows, 1, EVERY_ROWS_MAX);
  integer(KEYS.everySeconds, 1, EVERY_SECONDS_MAX);
  const optionalString = (p: string[]): string | null => {
    const v = read(config, p);
    if (v == null) return null;
    if (typeof v !== 'string' || v.trim() === '') {
      problems.push({ message: `${dotted(p)} must be null or a non-empty string.`, path: p });
      return null;
    }
    return v;
  };
  const keyFile = optionalString(KEYS.privateKeyFile);
  const keyId = optionalString(KEYS.keyId);
  const anchorFile = optionalString(KEYS.anchorFile);
  const command = read(config, KEYS.anchorCommand);
  let hasCommand = false;
  if (command != null) {
    if (!Array.isArray(command) || command.length === 0 || command.some((a) => typeof a !== 'string' || a === '')) {
      // The value may hold a credential: never quoted.
      problems.push({ message: `${dotted(KEYS.anchorCommand)} must be null or a list of non-empty strings (the program, then its arguments; no shell).`, path: KEYS.anchorCommand });
    } else {
      hasCommand = true;
    }
  }
  if (keyFile == null) {
    if (keyId != null) problems.push({ message: `${dotted(KEYS.keyId)} is set but ${dotted(KEYS.privateKeyFile)} is not: set both, or neither.`, path: KEYS.keyId });
    if (anchorFile != null || hasCommand) {
      problems.push({
        message: `${dotted(anchorFile != null ? KEYS.anchorFile : KEYS.anchorCommand)} is set but ${dotted(KEYS.privateKeyFile)} is not: only signed checkpoints are anchored.`,
        path: anchorFile != null ? KEYS.anchorFile : KEYS.anchorCommand
      });
    }
    return { problems, warnings };
  }
  let key: KeyObject | null = null;
  try {
    key = loadCheckpointKey(keyFile);
  } catch (err) {
    problems.push({ message: (err as Error).message, path: KEYS.privateKeyFile });
  }
  if (key != null) {
    const fingerprint = auditChainKeyId(key);
    if (keyId != null && keyId !== fingerprint) {
      problems.push({ message: `${dotted(KEYS.keyId)} is ${keyId} but the key of ${dotted(KEYS.privateKeyFile)} is ${fingerprint}: refused (a wrong key file?).`, path: KEYS.keyId });
    }
    try {
      const mode = fs.statSync(path.resolve(keyFile)).mode;
      if ((mode & 0o044) !== 0) warnings.push(`${dotted(KEYS.privateKeyFile)}: ${keyFile} can be read by other users than its owner (mode ${(mode & 0o777).toString(8)}): make it readable by the core's user only (chmod 600).`);
      if ((mode & 0o022) !== 0) warnings.push(`${dotted(KEYS.privateKeyFile)}: ${keyFile} can be written by other users than its owner (mode ${(mode & 0o777).toString(8)}): a replaced key signs with a key no auditor knows (chmod 600; set ${dotted(KEYS.keyId)}).`);
      const dir = path.dirname(path.resolve(keyFile));
      const dirMode = fs.statSync(dir).mode;
      // A directory others may write lets them replace the file (the sticky bit aside).
      if ((dirMode & 0o022) !== 0 && (dirMode & 0o1000) === 0) {
        warnings.push(`${dotted(KEYS.privateKeyFile)}: the directory ${dir} can be written by other users than its owner (mode ${(dirMode & 0o777).toString(8)}): ` +
          `the key file can be replaced; keep it in a directory only the core's user can write, and set ${dotted(KEYS.keyId)}.`);
      }
    } catch { /* read above */ }
  }
  if (anchorFile != null && !fs.existsSync(path.dirname(path.resolve(anchorFile)))) {
    warnings.push(`${dotted(KEYS.anchorFile)}: the directory of ${anchorFile} does not exist: no checkpoint will be anchored there until it does.`);
  }
  return { problems, warnings };
}

// ------------------------------------------------------------------ the anchor

/** Since the process started: anchor lines that failed, by destination, and those dropped by a full queue. */
export const auditAnchorTrouble: { file: number; command: number; dropped: number } = { file: 0, command: 0, dropped: 0 };
const TROUBLE_LOG_EVERY_MS = 60_000;

/** The anchor of signed checkpoints: a file and/or a command, never awaited by a write. */
export class AuditAnchor {
  readonly file: string | null;
  readonly command: string[] | null;
  readonly timeoutMs: number;
  readonly queueMax: number;
  #logger: LoggerLike | null;
  #lastLog: Record<string, number> = {};
  #fileChain: Promise<void> = Promise.resolve();
  #filePending = 0;
  #commandQueue: string[] = [];
  #commandRunning: Promise<void> | null = null;

  constructor (opts: { file?: string | null; command?: string[] | null; logger?: LoggerLike | null; timeoutMs?: number; queueMax?: number }) {
    this.file = opts.file ?? null;
    this.command = opts.command ?? null;
    this.timeoutMs = opts.timeoutMs ?? ANCHOR_COMMAND_TIMEOUT_MS;
    this.queueMax = opts.queueMax ?? ANCHOR_QUEUE_MAX;
    this.#logger = opts.logger ?? null;
  }

  get active (): boolean { return this.file != null || this.command != null; }

  #trouble (kind: 'file' | 'command' | 'dropped', message: string): void {
    auditAnchorTrouble[kind]++;
    const now = Date.now();
    if (now - (this.#lastLog[kind] ?? 0) < TROUBLE_LOG_EVERY_MS) return;
    this.#lastLog[kind] = now;
    this.#logger?.error(`audit chain anchor: ${message} (${auditAnchorTrouble[kind]} since start)`);
  }

  /** Queues one line (a JSON line, newline included). Never throws, never waits. */
  push (line: string): void {
    if (this.file != null) {
      if (this.#filePending >= this.queueMax) {
        this.#trouble('dropped', 'the anchor file queue is full: a checkpoint line was dropped');
      } else {
        this.#filePending++;
        const file = this.file;
        this.#fileChain = this.#fileChain.then(() => appendLine(file, line)).catch((err: NodeJS.ErrnoException) => {
          this.#trouble('file', `a checkpoint could not be appended to ${file} (${err?.code ?? err?.message ?? 'error'})`);
        }).finally(() => { this.#filePending--; });
      }
    }
    if (this.command != null) {
      if (this.#commandQueue.length >= this.queueMax) {
        this.#trouble('dropped', 'the anchor command queue is full: a checkpoint line was dropped');
      } else {
        this.#commandQueue.push(line);
        this.#runCommands();
      }
    }
  }

  #runCommands (): void {
    if (this.#commandRunning != null) return;
    this.#commandRunning = (async () => {
      while (this.#commandQueue.length > 0) {
        const line = this.#commandQueue.shift() as string;
        try {
          await runAnchorCommand(this.command as string[], line, this.timeoutMs);
        } catch (err) {
          // The command's own output is not logged: it may carry what it was given.
          this.#trouble('command', `the anchor command failed: ${(err as Error).message}`);
        }
      }
    })().finally(() => { this.#commandRunning = null; });
  }

  /** Resolves once every queued line was handled (written, or counted as failed). For the command-line tools. */
  async flush (): Promise<void> {
    for (;;) {
      await this.#fileChain;
      if (this.#commandRunning != null) await this.#commandRunning;
      if (this.#filePending === 0 && this.#commandRunning == null && this.#commandQueue.length === 0) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

/** One line appended with O_APPEND, in one write. */
async function appendLine (file: string, line: string): Promise<void> {
  const handle = await fs.promises.open(file, 'a', 0o600);
  try {
    await handle.write(line);
  } finally {
    await handle.close();
  }
}

/** Runs the command once with `line` on its standard input; rejects unless it exits 0 within `timeoutMs`. */
function runAnchorCommand (command: string[], line: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err: Error | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err == null) resolve(); else reject(err);
    };
    const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'ignore', 'ignore'], shell: false });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`no exit within ${timeoutMs} ms (killed)`));
    }, timeoutMs);
    child.on('error', (err: NodeJS.ErrnoException) => finish(new Error(`it could not be started (${err.code ?? err.message})`)));
    child.on('close', (code, signal) => finish(code === 0 ? null : new Error(signal != null ? `ended by ${signal}` : `exit code ${code}`)));
    child.stdin?.on('error', () => { /* the exit code tells */ });
    child.stdin?.end(line);
  });
}

// ------------------------------------------------------------- the checkpoints

/** Since the process started: checkpoints that could not be written (a later write retries). */
export const auditCheckpointTrouble: { failed: number } = { failed: 0 };

export type CheckpointerOptions = {
  everyRows?: number;
  everySeconds?: number;
  privateKey?: KeyObject | null;
  anchor?: AuditAnchor | null;
  logger?: LoggerLike | null;
  /** Milliseconds since the epoch (tests inject a clock). */
  now?: () => number;
};

export class AuditCheckpointer {
  readonly everyRows: number;
  readonly everySeconds: number;
  readonly privateKey: KeyObject | null;
  readonly publicKey: KeyObject | null;
  /** `sha256:<hex>` of the public key, null without a key. */
  readonly keyId: string | null;
  readonly anchor: AuditAnchor | null;
  now: () => number;
  #logger: LoggerLike | null;
  #lastLog = 0;
  #inFlight = new Set<string>();

  constructor (opts: CheckpointerOptions = {}) {
    this.everyRows = opts.everyRows ?? CHECKPOINT_EVERY_ROWS_DEFAULT;
    this.everySeconds = opts.everySeconds ?? CHECKPOINT_EVERY_SECONDS_DEFAULT;
    this.privateKey = opts.privateKey ?? null;
    this.publicKey = this.privateKey != null ? createPublicKey(this.privateKey) : null;
    this.keyId = this.privateKey != null ? auditChainKeyId(this.privateKey) : null;
    this.anchor = opts.anchor != null && opts.anchor.active ? opts.anchor : null;
    this.now = opts.now ?? Date.now;
    this.#logger = opts.logger ?? null;
  }

  /** Whether checkpoints are signed (a key is configured): without one, no periodic checkpoint is written. */
  get signing (): boolean { return this.privateKey != null; }

  /** Whether a chained write that left the trail at `p` calls for a checkpoint now. Nulls read as 0. */
  isDue (p: AuditChainPosition, nowMs: number = this.now()): boolean {
    const last = p.lastCheckpointSeq ?? 0;
    if (p.seq - last >= this.everyRows) return true;
    return p.seq > last && nowMs - Math.max(p.lastCheckpointMs ?? 0, p.startedMs ?? 0) >= this.everySeconds * 1000;
  }

  /** A checkpoint of `userId` at `(seq, rowHash)`, signed when a key is configured. */
  build (userId: string, seq: number, rowHash: string, reason: CheckpointReason, timeMs: number = this.now()): AuditCheckpoint {
    const cp: AuditCheckpoint = { seq, rowHash, timeMs: Math.floor(timeMs), reason, keyId: null, signature: null };
    if (this.privateKey != null) {
      cp.keyId = this.keyId;
      cp.signature = signCheckpoint(userId, cp, this.privateKey);
    }
    return cp;
  }

  /** Whether `cp` carries a signature by this process's own key that verifies (false without a key). */
  verifies (userId: string, cp: AuditCheckpoint): boolean {
    if (this.publicKey == null || cp.signature == null || cp.keyId !== this.keyId) return false;
    try {
      return checkpointSignatureValid(userId, cp, this.publicKey);
    } catch {
      return false;
    }
  }

  /**
   * Stores `cp` in the trail, then anchors it when it is signed and was
   * stored now. Resolves true when stored (an unsigned row at its seq and
   * reason replaced by it, logged), false when an equal one was there (the
   * same row, unsigned for an unsigned one, or signed by this key). Throws
   * when it is not stored, a different row being there (logged as an ERROR).
   */
  async store (trail: CheckpointTrail, userId: string, cp: AuditCheckpoint): Promise<boolean> {
    if (typeof trail.writeCheckpoint !== 'function') throw new Error('the audit storage cannot store checkpoints');
    const { stored, existing } = await trail.writeCheckpoint(cp);
    if (stored) {
      if (existing != null) {
        this.#logger?.warn(`audit chain: an unsigned checkpoint (${cp.reason}) of trail ${JSON.stringify(userId)} at seq ${cp.seq} was replaced by a signed one`);
      }
      if (cp.signature != null && this.anchor != null) this.anchor.push(anchorLineOf(userId, cp));
      return true;
    }
    if (existing == null || this.#sameAs(userId, existing, cp)) return false;
    const what = `audit chain: another checkpoint (${cp.reason}) of trail ${JSON.stringify(userId)} is stored at seq ${cp.seq} ` +
      `(${existing.rowHash !== cp.rowHash ? 'another row hash' : existing.signature == null ? 'unsigned' : 'signed by ' + String(existing.keyId)}): kept, this one not stored`;
    this.#logger?.error(what);
    throw new Error(what);
  }

  /** A stored checkpoint stands for `cp`: the same row, and unsigned for an unsigned one, or signed by this process's key. */
  #sameAs (userId: string, existing: AuditCheckpoint, cp: AuditCheckpoint): boolean {
    if (existing.rowHash !== cp.rowHash) return false;
    if (cp.signature == null) return true;
    return this.verifies(userId, existing);
  }

  /**
   * After a chained write that left the trail at `position` (void: not
   * chained, nothing to do): writes a `periodic` checkpoint when one is due
   * and a key is configured. Never throws: a failure is logged and counted,
   * a later write retries. One checkpoint at a time per trail in this process.
   */
  async afterWrite (trail: CheckpointTrail, userId: string, position: AuditChainPosition | void | null | undefined): Promise<AuditCheckpoint | null> {
    if (this.privateKey == null || position == null || typeof position !== 'object' || typeof position.seq !== 'number') return null;
    const now = this.now();
    if (!this.isDue(position, now) || this.#inFlight.has(userId)) return null;
    this.#inFlight.add(userId);
    try {
      const cp = this.build(userId, position.seq, position.rowHash, 'periodic', now);
      await this.store(trail, userId, cp);
      return cp;
    } catch (err) {
      auditCheckpointTrouble.failed++;
      if (now - this.#lastLog >= TROUBLE_LOG_EVERY_MS) {
        this.#lastLog = now;
        this.#logger?.error(`audit chain: a checkpoint of trail ${JSON.stringify(userId)} at seq ${position.seq} was not written ` +
          `(${auditCheckpointTrouble.failed} since start; a later write retries): ${(err as Error)?.message ?? String(err)}`);
      }
      return null;
    } finally {
      this.#inFlight.delete(userId);
    }
  }

  /**
   * A checkpoint of the trail's head now, with `reason` (a restore's, after
   * its record), through `store` like every other one: signed when a key is
   * configured, else unsigned (hash-only), anchored when signed. Resolves the
   * checkpoint, or null when the trail has no chain head (or its engine
   * cannot tell). Never throws: a failure is logged and counted.
   */
  async checkpointHead (trail: CheckpointTrail & { auditChainHead?: () => Promise<AuditChainHead | null> }, userId: string, reason: CheckpointReason): Promise<AuditCheckpoint | null> {
    try {
      if (typeof trail.auditChainHead !== 'function') return null;
      const head = await trail.auditChainHead();
      if (head == null) return null;
      const cp = this.build(userId, head.seq, head.rowHash, reason);
      await this.store(trail, userId, cp);
      return cp;
    } catch (err) {
      auditCheckpointTrouble.failed++;
      this.#logger?.error(`audit chain: the ${reason} checkpoint of trail ${JSON.stringify(userId)} was not written (${auditCheckpointTrouble.failed} since start): ` +
        ((err as Error)?.message ?? String(err)));
      return null;
    }
  }

  /** The start-log words: hash-only, or signed by which key. */
  describe (): string {
    return this.keyId == null ? 'hash-only (no checkpoint key)' : 'checkpoints signed by ' + this.keyId;
  }
}

/** The checkpointer of this process's configuration (reads the key file; throws as `loadCheckpointKey`). */
export function createAuditCheckpointer (config: ConfigReader, logger: LoggerLike | null = null): AuditCheckpointer {
  const s = checkpointSettings(config);
  const privateKey = s.privateKeyFile != null ? loadCheckpointKey(s.privateKeyFile) : null;
  if (privateKey != null && s.keyId != null && auditChainKeyId(privateKey) !== s.keyId) {
    throw new Error(`${dotted(KEYS.keyId)} does not match the key of ${dotted(KEYS.privateKeyFile)}`);
  }
  return new AuditCheckpointer({
    everyRows: s.everyRows,
    everySeconds: s.everySeconds,
    privateKey,
    anchor: privateKey != null ? new AuditAnchor({ file: s.anchorFile, command: s.anchorCommand, logger }) : null,
    logger
  });
}

let processCheckpointer: AuditCheckpointer | null = null;

/** The checkpointer the audit component started with (null before `Audit.init`). */
export function getAuditCheckpointer (): AuditCheckpointer | null {
  return processCheckpointer;
}

/** Set by `Audit.init`; tests replace it (a key, a clock). Returns the previous one. */
export function setAuditCheckpointer (c: AuditCheckpointer | null): AuditCheckpointer | null {
  const previous = processCheckpointer;
  processCheckpointer = c;
  return previous;
}
