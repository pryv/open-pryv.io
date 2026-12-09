/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import type { Readable } from 'stream';
import type { BackupWriter, UserBackupWriter, BackupWriteManifestParams } from './BackupWriter.js';
import type { BackupEncryptor } from './BackupCipher.js';
import type { Chain, ChainRun } from './chain.ts';

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { createBackupWriter, createUserBackupWriter } = require('./BackupWriter.ts');
const { STANDALONE_DECRYPT_SCRIPT, buildRestoreReadme, RESTORE_README_NAME, DECRYPT_SCRIPT_NAME } = require('./restoreReadme.ts');
const {
  INCREMENTALS_DIR_NAME, FULL_RUN_ID, RUN_ID_RE, MANIFEST_FILE_NAME, INTEGRITY_VERSION, SIGNATURE_FILE_NAME, BackupChainError,
  readChain, writeChainAtomic, withChainLock, chainEncryptionOf, ed25519Key, signingKeyFingerprint, signManifest, checkSigningKey,
  isLitterPath, listRunFiles
} = require('./chain.ts');
const { FORMAT_VERSION } = require('./BackupCipher.ts');

const DEFAULT_MAX_CHUNK_SIZE = 50 * 1024 * 1024; // 50 MB of raw (pre-gzip) bytes per chunk
/** The run's directory of the managed data retained for erased accounts. */
const MANAGED_RETAINED_DIR = 'managed-retained';
/** A user id names one directory of the backup. */
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_-]{3,64}$/;

/**
 * `dir/name` when `name` is one entry of `dir` (the reader's rule for a user
 * directory); throws otherwise (`..`, `a/../..`, an empty name, ...).
 */
function entryOf (dir: string, name: string, what: string): string {
  const parent = path.resolve(dir);
  const resolved = typeof name === 'string' && name !== '' ? path.resolve(parent, name) : null;
  if (resolved == null || path.dirname(resolved) !== parent) {
    throw new Error('Backup writer: invalid ' + what + ' (not one path segment): ' + JSON.stringify(name));
  }
  return path.join(dir, name);
}

/**
 * The run of a backup chain this writer writes. The full run writes at the
 * root and creates `chain.json`; an incremental run writes only under
 * `incrementals/<runId>/` and appends itself to the chain. Without a run, the
 * writer writes a full backup at the root and no `chain.json`.
 */
interface WriterRun {
  runId: string;
  /** `.` for the full run, `incrementals/<runId>` for an incremental run. */
  path: string;
  parentRunId: string | null;
  chainId: string;
  /** The chain an incremental run is appended to (default: the directory's `chain.json`). */
  baseChain?: Chain | null;
}

interface WriterOptions {
  /**
   * Target chunk size in RAW (pre-gzip) bytes. gzip shrinks compressible data
   * well below this and, worst case, expands incompressible data by only
   * ~0.03% plus a small header, so this approximately bounds the on-disk file
   * size too. Only affects chunked collections (events, audit, managed events).
   */
  maxChunkSize?: number;
  /** gzip JSONL/CSV files */
  compress?: boolean;
  /**
   * When set, the content of every data file (manifests and attachments
   * included) is encrypted (outermost layer, after gzip) so plaintext never
   * touches the destination disk. Filenames are unchanged; the cleartext
   * `encryption.json` envelope in the run's directory flags the run as
   * encrypted for restore (written with `RESTORE-README.md` and
   * `decrypt-backup.mjs`, cleartext too, as is `manifest.sig`).
   */
  encryptor?: BackupEncryptor | null;
  /** The chain run written (see WriterRun). */
  run?: WriterRun | null;
  /**
   * Ed25519 private key (PEM, `{ key, passphrase }` or KeyObject): the run's
   * manifest is signed (`manifest.sig`); a full run pins the chain to the
   * key. A chain pinned to a key needs that key; an unsigned chain takes none.
   */
  signingKey?: unknown;
}

interface ResolvedWriterOptions {
  maxChunkSize: number;
  compress: boolean;
  /** Bound to the run written (every file header names it). */
  encryptor: BackupEncryptor | null;
  /** The directory of the run written: file paths are named relative to it. */
  runDir: string;
  /** Every file the run wrote (path relative to the run): size and sha256 of the bytes on disk. */
  fileTable: Map<string, { size: number, sha256: string }>;
}

// A backup holds full account data: what it creates is for its owner only.
// The modes given at creation do not apply to a file that already exists,
// hence the chmod after each write.
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

function makePrivateDir (dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE });
}

function writePrivateFile (filePath: string, data: Buffer | string): void {
  fs.writeFileSync(filePath, data, { mode: PRIVATE_FILE_MODE });
  fs.chmodSync(filePath, PRIVATE_FILE_MODE);
}

/** The path of a file relative to its run directory, `/`-separated. */
function runRelativePath (runDir: string, filePath: string): string {
  return path.relative(runDir, filePath).split(path.sep).join('/');
}

/**
 * The path of a file the run is about to write, relative to the run: a name
 * the restore skips as filesystem litter is refused (the two sets stay apart).
 */
function runFilePath (opts: ResolvedWriterOptions, filePath: string): string {
  const rel = runRelativePath(opts.runDir, filePath);
  if (isLitterPath(rel)) throw new Error(`Backup writer: ${rel} has a name the restore ignores as filesystem litter: refused`);
  return rel;
}

/** Write a file of the run and list it in the run's file table (size and hash of the bytes written). */
function writeRunFile (filePath: string, data: Buffer | string, opts: ResolvedWriterOptions): void {
  runFilePath(opts, filePath);
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  writePrivateFile(filePath, bytes);
  opts.fileTable.set(runRelativePath(opts.runDir, filePath), { size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
}

/**
 * Write a buffer to disk, encrypting it first when an encryptor is configured.
 * Every buffered data file goes through here (attachments stream through the
 * encryptor in `writeAttachment`), so only ciphertext is flushed.
 */
function persist (filePath: string, buffer: Buffer, opts: ResolvedWriterOptions): Buffer {
  const rel = runFilePath(opts, filePath);
  const bytes = opts.encryptor ? opts.encryptor.encryptBuffer(buffer, rel) : buffer;
  writeRunFile(filePath, bytes, opts);
  return bytes;
}

/** A pass-through that measures and hashes what flows through it (the bytes written to disk). */
function measuringStream (onEnd: (size: number, sha256: string) => void): NodeJS.ReadWriteStream {
  const hash = crypto.createHash('sha256');
  let size = 0;
  return new Transform({
    transform (piece: Buffer, _enc: string, cb: (e?: Error | null, data?: Buffer) => void) {
      hash.update(piece);
      size += piece.length;
      cb(null, piece);
    },
    flush (cb: (e?: Error | null) => void) {
      onEnd(size, hash.digest('hex'));
      cb();
    }
  });
}

/**
 * Create a FilesystemBackupWriter rooted at `outputPath`.
 */
function createFilesystemBackupWriter (outputPath: string, options?: WriterOptions): BackupWriter {
  const opts: ResolvedWriterOptions = Object.assign(
    { maxChunkSize: DEFAULT_MAX_CHUNK_SIZE, compress: true, encryptor: null, runDir: outputPath },
    options,
    { fileTable: new Map() }
  );
  const run: WriterRun | null = options?.run ?? null;
  // Every file header names this run: an encryptor bound to another run is refused here.
  if (opts.encryptor != null) {
    opts.encryptor = opts.encryptor.forRun(run != null ? { runId: run.runId, chainId: run.chainId } : { runId: FULL_RUN_ID, chainId: null });
  }
  const isIncrementalRun = run != null && run.path !== '.';
  let baseChain: Chain | null = null;
  if (run != null) {
    if (isIncrementalRun) {
      if (typeof run.runId !== 'string' || !RUN_ID_RE.test(run.runId) || run.runId === FULL_RUN_ID || run.path !== INCREMENTALS_DIR_NAME + '/' + run.runId) {
        throw new Error('Backup writer: invalid incremental run ' + JSON.stringify({ runId: run.runId, path: run.path }));
      }
      baseChain = run.baseChain ?? readChain(outputPath);
      if (baseChain == null) throw new Error(`Backup writer: no chain to append run ${run.runId} to at ${outputPath}`);
      const last = baseChain.runs[baseChain.runs.length - 1];
      if (baseChain.chainId !== run.chainId || last.runId !== run.parentRunId) {
        throw new Error(`Backup writer: run ${run.runId} does not follow the last run of the chain at ${outputPath}`);
      }
      // The run encrypts like the chain, or not at all (checked before anything is written).
      const own = chainEncryptionOf(opts.encryptor);
      const chainEnc = baseChain.encryption;
      const sameModel = own == null || chainEnc == null
        ? own == null && chainEnc == null
        : own.mode === chainEnc.mode && (own.mode !== 'hybrid' || (chainEnc.mode === 'hybrid' && own.recipientKeyFingerprint === chainEnc.recipientKeyFingerprint));
      if (!sameModel) {
        throw new Error(`Backup writer: the key model of run ${run.runId} differs from the chain's at ${outputPath}`);
      }
    } else if (run.runId !== FULL_RUN_ID || run.path !== '.') {
      throw new Error('Backup writer: invalid full run ' + JSON.stringify({ runId: run.runId, path: run.path }));
    }
  }
  // The signing key: a chain pinned to one is continued with it only (checked before anything is written).
  const signingKey = options?.signingKey != null ? ed25519Key(options.signingKey, 'private') : null;
  const signingFingerprint = signingKey != null ? signingKeyFingerprint(signingKey) : null;
  if (baseChain != null) checkSigningKey(outputPath, baseChain, signingFingerprint);

  // A run at the root starts in a directory holding nothing of a run: files
  // left there (an interrupted full backup, anything else) would sit next to
  // this run's without being listed, and every restore would refuse it.
  if (!isIncrementalRun && fs.existsSync(outputPath)) {
    const present = [...listRunFiles(outputPath, true, run?.runId ?? FULL_RUN_ID, outputPath).keys()];
    if (present.length > 0) {
      throw new BackupChainError('exists', `The output directory ${outputPath} holds files of something else than this run (an interrupted backup?): ` +
        `${present.slice(0, 5).join(', ')}${present.length > 5 ? ', ...' : ''}: use an empty directory or remove them (nothing written).`);
    }
  }

  // An existing output directory keeps its mode (the operator chose it); the
  // directories created below it are private.
  makePrivateDir(outputPath);

  // Every file of this run goes under `runDir`: the root for the full run, a
  // new directory of its own for an incremental run (created here, so no
  // file of an earlier run is ever opened for writing).
  let runDir = outputPath;
  if (isIncrementalRun) {
    const incDir = path.join(outputPath, INCREMENTALS_DIR_NAME);
    let incStat = null;
    try { incStat = fs.lstatSync(incDir); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    if (incStat == null) makePrivateDir(incDir);
    else if (!incStat.isDirectory()) throw new Error(`Backup writer: ${incDir} is not a directory (symbolic link or special file): refused`);
    runDir = path.join(incDir, run!.runId);
    fs.mkdirSync(runDir, { mode: PRIVATE_DIR_MODE }); // fails when it exists
  }
  opts.runDir = runDir;

  // Write the cleartext crypto envelope so restore can discover key model +
  // wrapped data key. It carries crypto headers only, never user data.
  // Ship self-recovery artifacts next to it so the backup can be decrypted by
  // the key holder even on a machine without Pryv.io installed. Every run
  // carries its own copies, in its own directory: the root copies of a full
  // backup written by an earlier version may not know incremental runs, and
  // no run rewrites a file of an earlier one.
  if (opts.encryptor) {
    writeRunFile(
      path.join(runDir, 'encryption.json'),
      JSON.stringify(opts.encryptor.envelope, null, 2),
      opts
    );
    writeRunFile(path.join(runDir, DECRYPT_SCRIPT_NAME), STANDALONE_DECRYPT_SCRIPT, opts);
    writeRunFile(path.join(runDir, RESTORE_README_NAME),
      buildRestoreReadme(opts.encryptor.envelope, isIncrementalRun ? { runId: run!.runId } : {}), opts);
  }

  return createBackupWriter({
    async openUser (userId: string, username: string): Promise<UserBackupWriter> {
      const userDir = entryOf(path.join(runDir, 'users'), userId, 'user id');
      makePrivateDir(userDir);
      return createFilesystemUserBackupWriter(userDir, userId, username, opts);
    },

    async writePlatformData (data: AsyncIterable<unknown> | unknown[]) {
      const platformDir = path.join(runDir, 'platform');
      makePrivateDir(platformDir);
      const filePath = path.join(platformDir, jsonlFileName('platform', opts.compress));
      await writeJsonlFile(filePath, data, opts.compress, opts);
    },

    // `managed-retained/users/<userId>/`: `streams` and chunked `events/`.
    async writeManagedRetainedData (userId: string, streams: AsyncIterable<unknown> | unknown[], events: AsyncIterable<unknown> | unknown[]) {
      if (!SAFE_SEGMENT_RE.test(userId)) throw new Error('Backup writer: invalid user id for retained managed data: ' + JSON.stringify(userId));
      const userDir = path.join(runDir, MANAGED_RETAINED_DIR, 'users', userId);
      makePrivateDir(userDir);
      const streamCount = await writeJsonlFile(path.join(userDir, jsonlFileName('streams', opts.compress)), streams, opts.compress, opts);
      const eventsDir = path.join(userDir, 'events');
      makePrivateDir(eventsDir);
      const result = await writeChunkedJsonlFiles(eventsDir, 'events', events, opts);
      return { streams: streamCount, events: result.totalCount };
    },

    // `managed-retained/records`: every retention record of the core.
    async writeManagedRetainedRecords (records: AsyncIterable<unknown> | unknown[]) {
      const dir = path.join(runDir, MANAGED_RETAINED_DIR);
      makePrivateDir(dir);
      await writeJsonlFile(path.join(dir, jsonlFileName('records', opts.compress)), records, opts.compress, opts);
    },

    async writeManifest (params: BackupWriteManifestParams) {
      // Every file of the run directory must be one this run wrote: a file
      // dropped there meanwhile would make the run one no restore accepts.
      const written = opts.fileTable;
      const foreign = [...listRunFiles(runDir, !isIncrementalRun, run?.runId ?? FULL_RUN_ID, outputPath, { listed: written }).keys()]
        .filter((rel) => !written.has(rel));
      if (foreign.length > 0) {
        throw new BackupChainError('exists', `Backup writer: ${foreign.slice(0, 5).join(', ')}${foreign.length > 5 ? ', ...' : ''} in ${runDir} ` +
          'was not written by this run: refused, no manifest written. Move it out of the backup directory (it holds the backup only) and run the backup again ' +
          '(into a new directory, or after removing the files of this run).');
      }
      const manifest: Record<string, unknown> = {
        formatVersion: 1,
        coreVersion: params.coreVersion,
        config: params.config,
        backupType: run != null ? (isIncrementalRun ? 'incremental' : 'full') : params.backupType,
        backupTimestamp: params.backupTimestamp,
        snapshotBefore: params.snapshotBefore || null,
        users: params.userManifests,
        compressed: opts.compress
      };
      if (params.scope != null) manifest.scope = params.scope;
      if (run != null) {
        manifest.chainId = run.chainId;
        manifest.runId = run.runId;
        manifest.parentRunId = run.parentRunId;
      }
      // Every other file of the run, with the size and hash of its bytes on
      // disk. In an encrypted run the manifest is itself encrypted and bound
      // to this run: the table is authenticated with it.
      manifest.integrity = {
        version: INTEGRITY_VERSION,
        cipher: opts.encryptor ? FORMAT_VERSION : null,
        files: [...opts.fileTable.entries()]
          .filter(([p]) => p !== MANIFEST_FILE_NAME)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([p, e]) => ({ path: p, size: e.size, sha256: e.sha256 }))
      };
      const filePath = path.join(runDir, MANIFEST_FILE_NAME);
      const manifestBytes = persist(filePath, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), opts);
      // The signature of the manifest as written (cleartext, next to it):
      // the run's authenticity for whoever holds the public key.
      if (signingKey != null) {
        const signature = signManifest(manifestBytes, run?.chainId ?? null, run?.runId ?? FULL_RUN_ID, signingKey);
        writePrivateFile(path.join(runDir, SIGNATURE_FILE_NAME), JSON.stringify(signature, null, 2));
      }
      if (run == null) return;
      const signing = signingFingerprint != null ? { alg: 'ed25519' as const, keyFingerprint: signingFingerprint } : null;

      // The run joins the chain only once its manifest is written.
      const entry: ChainRun = {
        runId: run.runId,
        path: run.path,
        backupType: isIncrementalRun ? 'incremental' : 'full',
        parentRunId: run.parentRunId,
        snapshotBefore: params.snapshotBefore ?? null,
        backupTimestamp: params.backupTimestamp,
        coreVersion: params.coreVersion,
        users: params.userManifests.map((u) => u.userId)
      };
      if (params.scope != null) entry.scope = params.scope;
      // Re-read, check and write chain.json holding the chain lock: two runs
      // finishing together cannot both append to the chain they read.
      withChainLock(outputPath, run.runId, run.path, () => {
        const concurrent = (): Error => new BackupChainError('concurrent', `Backup writer: another run joined the backup chain at ${outputPath} (or its chain.json changed) while this one was written: ` +
          `refused; run ${run.runId} is left as a stray ${run.path}/ that restore ignores. Run the backup again.`);
        const current = readChain(outputPath);
        let chain: Chain;
        if (isIncrementalRun) {
          // Another run into this directory (an overlapping schedule) may have
          // joined the chain since this one was planned: appending to the chain
          // read then would drop that run's entry.
          const unchanged = current == null
            ? baseChain!.runs.length === 1 && baseChain!.runs[0].bootstrapped === true
            : current.chainId === run.chainId && current.runs[current.runs.length - 1].runId === run.parentRunId;
          if (!unchanged) throw concurrent();
          const base = current ?? baseChain!;
          checkSigningKey(outputPath, base, signingFingerprint);
          chain = { ...base, runs: [...base.runs, entry] };
        } else {
          // Two full runs into one empty directory: the second finds the first's chain.
          if (current != null) throw concurrent();
          chain = { formatVersion: 1, chainId: run.chainId, encryption: chainEncryptionOf(opts.encryptor), ...(signing != null ? { signing } : {}), runs: [entry] };
        }
        writeChainAtomic(outputPath, chain);
      });
    },

    async close () { /* no-op for filesystem */ }
  });
}

// ---------------------------------------------------------------------------
// FilesystemUserBackupWriter
// ---------------------------------------------------------------------------

interface UserStats {
  streams: number;
  accesses: number;
  profile: number;
  webhooks: number;
  events: number;
  audit: number;
  series: number;
  attachments: number;
  externalIds: number;
  ssoBindings: number;
  /** Set only for an account whose managed data is written. */
  managedStreams?: number;
  managedEvents?: number;
}

function createFilesystemUserBackupWriter (userDir: string, userId: string, username: string, opts: ResolvedWriterOptions): UserBackupWriter {
  const stats: UserStats = { streams: 0, accesses: 0, profile: 0, webhooks: 0, events: 0, audit: 0, series: 0, attachments: 0, externalIds: 0, ssoBindings: 0 };
  const chunks: Record<string, string[]> = {};

  return createUserBackupWriter({
    async writeStreams (items: AsyncIterable<unknown> | unknown[]) {
      const filePath = path.join(userDir, jsonlFileName('streams', opts.compress));
      stats.streams = await writeJsonlFile(filePath, items, opts.compress, opts);
    },

    async writeAccesses (items: AsyncIterable<unknown> | unknown[]) {
      const filePath = path.join(userDir, jsonlFileName('accesses', opts.compress));
      stats.accesses = await writeJsonlFile(filePath, items, opts.compress, opts);
    },

    async writeProfile (items: AsyncIterable<unknown> | unknown[]) {
      const filePath = path.join(userDir, jsonlFileName('profile', opts.compress));
      stats.profile = await writeJsonlFile(filePath, items, opts.compress, opts);
    },

    async writeWebhooks (items: AsyncIterable<unknown> | unknown[]) {
      const filePath = path.join(userDir, jsonlFileName('webhooks', opts.compress));
      stats.webhooks = await writeJsonlFile(filePath, items, opts.compress, opts);
    },

    async writeEvents (items: AsyncIterable<unknown> | unknown[]) {
      const eventsDir = path.join(userDir, 'events');
      makePrivateDir(eventsDir);
      const result = await writeChunkedJsonlFiles(eventsDir, 'events', items, opts);
      stats.events = result.totalCount;
      chunks.events = result.chunkFiles;
    },

    async writeAudit (items: AsyncIterable<unknown> | unknown[]) {
      const auditDir = path.join(userDir, 'audit');
      makePrivateDir(auditDir);
      const result = await writeChunkedJsonlFiles(auditDir, 'audit', items, opts);
      stats.audit = result.totalCount;
      chunks.audit = result.chunkFiles;
    },

    async writeSeries (items: AsyncIterable<unknown> | unknown[]) {
      const seriesDir = path.join(userDir, 'series');
      makePrivateDir(seriesDir);
      const filePath = path.join(seriesDir, jsonlFileName('series', opts.compress));
      stats.series = await writeJsonlFile(filePath, items, opts.compress, opts);
    },

    async writeAttachment (eventId: string, fileId: string, readStream: Readable) {
      const attachDir = path.join(userDir, 'attachments');
      const filePath = entryOf(attachDir, fileId, 'attachment file id');
      const rel = runFilePath(opts, filePath);
      makePrivateDir(attachDir);
      const writeStream = fs.createWriteStream(filePath, { mode: PRIVATE_FILE_MODE });
      // Insert the streaming cipher between read and write so the raw blob is
      // never written in the clear (attachments already stream; the transform
      // keeps memory bounded).
      // The measuring stream sits last, so the file table holds the bytes on disk.
      let measured: { size: number, sha256: string } | null = null;
      const measure = measuringStream((size, sha256) => { measured = { size, sha256 }; });
      if (opts.encryptor) {
        await pipeline(readStream, opts.encryptor.encryptStream(rel), measure, writeStream);
      } else {
        await pipeline(readStream, measure, writeStream);
      }
      fs.chmodSync(filePath, PRIVATE_FILE_MODE);
      if (measured == null) throw new Error(`Backup writer: attachment ${rel} was not measured`);
      opts.fileTable.set(rel, measured);
      stats.attachments++;
    },

    async writeAccountData (data: unknown) {
      const filePath = path.join(userDir, jsonlFileName('account', opts.compress));
      // Account data is a single object, not a collection: write as one JSON line
      await writeJsonlFile(filePath, [data], opts.compress, opts);
    },

    async writeExternalIds (items: AsyncIterable<unknown> | unknown[]) {
      const filePath = path.join(userDir, jsonlFileName('external-ids', opts.compress));
      stats.externalIds = await writeJsonlFile(filePath, items, opts.compress, opts);
    },

    async writeSsoBindings (items: AsyncIterable<unknown> | unknown[]) {
      const filePath = path.join(userDir, jsonlFileName('sso-bindings', opts.compress));
      stats.ssoBindings = await writeJsonlFile(filePath, items, opts.compress, opts);
    },

    async writeManagedStreams (items: AsyncIterable<unknown> | unknown[]) {
      const filePath = path.join(userDir, jsonlFileName('managed-streams', opts.compress));
      stats.managedStreams = await writeJsonlFile(filePath, items, opts.compress, opts);
    },

    async writeManagedEvents (items: AsyncIterable<unknown> | unknown[]) {
      const eventsDir = path.join(userDir, 'managed-events');
      makePrivateDir(eventsDir);
      const result = await writeChunkedJsonlFiles(eventsDir, 'managed-events', items, opts);
      stats.managedEvents = result.totalCount;
      chunks.managedEvents = result.chunkFiles;
    },

    async close () {
      const userManifest = {
        userId,
        username,
        backupTimestamp: Date.now(),
        stats,
        chunks
      };
      const filePath = path.join(userDir, 'user-manifest.json');
      persist(filePath, Buffer.from(JSON.stringify(userManifest, null, 2), 'utf8'), opts);
      return userManifest;
    }
  });
}

// ---------------------------------------------------------------------------
// JSONL + gzip helpers
// ---------------------------------------------------------------------------

function jsonlFileName (baseName: string, compress: boolean): string {
  return compress ? baseName + '.jsonl.gz' : baseName + '.jsonl';
}

/**
 * Write items to a single JSONL file (optionally gzip-compressed).
 * Returns the count of items written.
 */
async function writeJsonlFile (filePath: string, items: AsyncIterable<unknown> | unknown[], compress: boolean, opts: ResolvedWriterOptions): Promise<number> {
  let count = 0;
  const lines: string[] = [];
  for await (const item of items) {
    lines.push(JSON.stringify(item));
    count++;
  }
  const content = lines.join('\n') + (lines.length > 0 ? '\n' : '');
  const buffer = Buffer.from(content, 'utf8');

  persist(filePath, compress ? zlib.gzipSync(buffer) : buffer, opts);
  return count;
}

/**
 * Write items to chunked JSONL files, targeting maxChunkSize of RAW (pre-gzip)
 * bytes per chunk. Each chunk is compressed exactly once, at flush time, so the
 * total gzip work is O(total bytes) regardless of how compressible the data is.
 * gzip output approximately bounds the on-disk file to the target (worst-case
 * expansion on incompressible data is ~0.03% plus a small header); highly
 * compressible data simply yields smaller, more numerous files. The last
 * (partial) chunk may fall short of the target: this is a soft limit, sized by
 * raw bytes. No chunk file is written for an empty collection.
 */
async function writeChunkedJsonlFiles (dir: string, baseName: string, items: AsyncIterable<unknown> | unknown[], opts: ResolvedWriterOptions): Promise<{ totalCount: number, chunkFiles: string[] }> {
  let chunkIndex = 1;
  let currentLines: string[] = [];
  let totalCount = 0;
  const chunkFiles: string[] = [];

  function flushChunk () {
    if (currentLines.length === 0) return;
    const chunkName = `${baseName}-${String(chunkIndex).padStart(4, '0')}`;
    const fileName = jsonlFileName(chunkName, opts.compress);
    const filePath = path.join(dir, fileName);
    const content = currentLines.join('\n') + '\n';
    const raw = Buffer.from(content, 'utf8');
    const output = opts.compress ? zlib.gzipSync(raw) : raw;
    persist(filePath, output, opts);
    chunkFiles.push(fileName);
    chunkIndex++;
    currentLines = [];
  }

  // Size chunks by RAW bytes and compress once per chunk in flushChunk(). This
  // works identically whether or not compression is on: gzip keeps the file at
  // or (worst case, on incompressible data) marginally above the raw cap, well
  // within the soft-limit tolerance. The
  // earlier design probed gzip(whole buffer) on every item once rawSize passed
  // the target; for highly compressible data the probe stayed under the cap, so
  // the flush never fired and the growing buffer was re-gzipped on every item:
  // O(n^2) synchronous compression that never completed (issue #121).
  let rawSize = 0;

  for await (const item of items) {
    const line = JSON.stringify(item);
    currentLines.push(line);
    rawSize += Buffer.byteLength(line, 'utf8') + 1;
    totalCount++;

    if (rawSize >= opts.maxChunkSize) {
      flushChunk();
      rawSize = 0;
    }
  }

  flushChunk();
  return { totalCount, chunkFiles };
}

export { createFilesystemBackupWriter };
