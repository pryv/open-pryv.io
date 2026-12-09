/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import type { BackupReader, UserBackupReader } from './BackupReader.js';
import type { ManagedRetainedRecord } from './BackupWriter.ts';
import type { StoredEvent, StoredStream } from '../_shared/domain.ts';
import type { BackupDecryptor, DecryptorSecrets, DecryptExpectation } from './BackupCipher.js';
import type { Chain, ChainRun, DeletedUser, RunIntegrity } from './chain.ts';

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline, Transform } = require('node:stream');
const { createBackupReader, createUserBackupReader } = require('./BackupReader.ts');
const { createBackupDecryptor } = require('./BackupCipher.ts');
const {
  BackupChainError, damagedRestoreMessage, deletedUserMessage, deletedUsersOf, resolveRuns, runDirectory,
  readRunManifest, readEnvelope, checkRunEnvelope, isRealDirectory, readNoFollow,
  runIntegrityOf, checkRunFiles, checkFileHash, checkFilesUnder, integrityError, legacyRunNotice, legacyAfterVerifiedError,
  requiredFormatOf, INTEGRITY_RELEASE, ed25519Key, verifyManifestSignature, isFilesystemLitter, unlistedFileError,
  claimedSigningKey
} = require('./chain.ts');

// Open for reading without following a symbolic link (where the platform has the flag).
const NO_FOLLOW_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
/** The run's directory of the managed data retained for erased accounts (see FilesystemBackupWriter). */
const MANAGED_RETAINED_DIR = 'managed-retained';
/** A user id names one directory of the backup. */
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_-]{3,64}$/;

type Manifest = { compressed?: boolean; users?: unknown; [k: string]: unknown };

interface ReaderOptions {
  /**
   * Decryptor of the root run (a full backup); built from `secrets` when
   * absent. The incremental runs of a chain are always decrypted with `secrets`.
   */
  decryptor?: BackupDecryptor | null;
  /** The secret of the backup: each run's decryptor is built from its own envelope and this. */
  secrets?: DecryptorSecrets | null;
  /** Apply the chain up to this run (included). */
  throughRun?: string | null;
  /** Restore a directory holding only the delta of an earlier incremental run anyway. */
  allowIncomplete?: boolean;
  /** Called with what the reader ignores (directories the chain does not list). */
  onWarning?: (message: string) => void;
  /**
   * Ed25519 public key (PEM or KeyObject): every applied run must carry a
   * `manifest.sig` of this key over its manifest, checked before the manifest
   * is used. Without it, signatures are not checked.
   */
  signingPubKey?: unknown;
}

/**
 * How the files of one run are read: decrypted when the run is encrypted,
 * each file checked against the identity its header must carry (its path
 * relative to the run directory, the run, the chain).
 */
type RunFiles = {
  /** The run's directory, below the backup's real root. */
  dir: string;
  decryptor: BackupDecryptor | null;
  runId: string;
  chainId: string | null;
  /** The run's file table: each file read is checked against it (null: a run written before file tables). */
  integrity: RunIntegrity | null;
  /** The backup directory, for the messages. */
  backupDir: string;
};

/** One run of the backup as the reader applies it. */
type RunHandle = {
  run: ChainRun;
  /** The run's directory, below the backup's real root. */
  dir: string;
  files: RunFiles;
  manifest: Manifest | null;
  compressed: boolean;
  /** Ids of the users the run lists (its manifest). */
  userIds: Set<string>;
  isRoot: boolean;
};

/** The path of a file relative to its run directory, `/`-separated. */
function runRelativePath (files: RunFiles, filePath: string): string {
  return path.relative(files.dir, filePath).split(path.sep).join('/');
}

function expectationOf (files: RunFiles, filePath: string): DecryptExpectation {
  return { path: runRelativePath(files, filePath), runId: files.runId, chainId: files.chainId, requireVersion: requiredFormatOf(files.integrity) };
}

/** A file of the first cipher format in a run of the current one: refused. */
function formatRefusal (err: unknown, files: RunFiles, filePath: string): unknown {
  if ((err as { code?: unknown } | null)?.code !== 'ERR_BACKUP_OLD_FORMAT') return err;
  return new BackupChainError('integrity', `Run ${files.runId} of the backup at ${files.backupDir}: file ${runRelativePath(files, filePath)} is in the format of a release before ${INTEGRITY_RELEASE}: refused.`);
}

/**
 * Read a file of a run: checked against the run's file table (size and hash
 * of the bytes on disk), then decrypted when the run is encrypted; a symbolic
 * link is refused.
 */
function loadBytes (filePath: string, files: RunFiles): Buffer {
  const raw = readNoFollow(filePath);
  if (files.integrity != null) checkFileHash(raw, runRelativePath(files, filePath), files.integrity, files.runId, files.backupDir);
  if (files.decryptor == null) return raw;
  try {
    return files.decryptor.decryptBuffer(raw, expectationOf(files, filePath));
  } catch (err) {
    throw formatRefusal(err, files, filePath);
  }
}

/** A pass-through that fails at its end when the bytes that went through are not the listed ones. */
function verifyingStream (files: RunFiles, filePath: string): NodeJS.ReadWriteStream {
  const rel = runRelativePath(files, filePath);
  const listed = files.integrity!.files.get(rel);
  const hash = crypto.createHash('sha256');
  let size = 0;
  return new Transform({
    transform (piece: Buffer, _enc: string, cb: (e?: Error | null, data?: Buffer) => void) {
      hash.update(piece);
      size += piece.length;
      cb(null, piece);
    },
    flush (cb: (e?: Error | null) => void) {
      if (listed == null) return cb(unlistedFileError(files.runId, files.backupDir, rel));
      if (size !== listed.size || hash.digest('hex') !== listed.sha256) return cb(integrityError(files.runId, files.backupDir, `file ${rel} differs from the run's manifest (hash)`));
      cb();
    }
  });
}

function userIdsOf (manifest: Manifest | null): Set<string> {
  const ids = new Set<string>();
  if (manifest != null && Array.isArray(manifest.users)) {
    for (const u of manifest.users) if (typeof u?.userId === 'string') ids.add(u.userId);
  }
  return ids;
}

/**
 * Create a FilesystemBackupReader that reads a backup rooted at `inputPath`.
 *
 * The backup is a chain (see `chain.ts`): the full run at the root and the
 * incremental runs listed by `chain.json`, or one run at the root when there
 * is no `chain.json`. The reader presents one merged backup: per collection
 * the items of the newest run first, an id seen in a newer run hiding the
 * older version; whole-collection files (profile, account data, series,
 * external ids, SSO bindings, platform rows, managed retention records) from
 * the newest run that has them. A user a whole-core run newer than their
 * last listing omits was deleted along the chain:
 * `readManifest` lists them under `deletedUsers` instead of `users`, and
 * `openUser` refuses them.
 *
 * For encrypted backups, pass the `secrets`: every run is decrypted with its
 * own `encryption.json`. A root run's `decryptor` alone reads a backup of one
 * run only.
 */
function createFilesystemBackupReader (inputPath: string, options?: ReaderOptions): BackupReader {
  const opts: ReaderOptions = options ?? {};
  // With a public key, every applied run must be signed by it.
  const signingPubKey = opts.signingPubKey != null ? ed25519Key(opts.signingPubKey, 'public') : null;
  // The backup root may itself be a link the operator chose: everything below
  // it is read from its real path, where no further link is followed.
  const realRoot = (): string => fs.realpathSync(inputPath);

  let handles: RunHandle[] | null = null;
  let chain: Chain | null = null;
  // Users deleted along the applied runs (a whole-core run newer than their
  // last listing omits them): left out of the restore, by name.
  let deleted = new Map<string, DeletedUser>();
  // A backup without chain.json whose manifest cannot be read: kept for readManifest.
  let rootManifestError: Error | null = null;

  /** Resolve the runs applied, once: directories, envelopes, decryptors, manifests. */
  function openRuns (): RunHandle[] {
    if (handles != null) return handles;
    const root = realRoot();
    const resolved = resolveRuns(root, { throughRun: opts.throughRun });
    chain = resolved.chain;
    if (resolved.strays.length > 0 && opts.onWarning) {
      opts.onWarning(`Backup ${inputPath}: ignored, not listed by ${chain == null ? 'any chain.json' : 'chain.json'}: ${resolved.strays.join(', ')}`);
    }
    const out: RunHandle[] = [];
    let lastVerifiedRunId: string | null = null;
    resolved.runs.forEach((run: ChainRun, i: number) => {
      const isRoot = run.path === '.';
      const previousRunId = i > 0 ? resolved.runs[i - 1].runId : null;
      const dir = runDirectory(root, run);
      if (dir === '') {
        throw new BackupChainError('incomplete', `Run ${run.runId} of the backup chain at ${inputPath} is missing its directory; later runs assume it: ` +
          (previousRunId != null ? `restore --through-run ${previousRunId} or recover ${run.runId}.` : `recover ${run.runId}.`));
      }
      const envelope = readEnvelope(dir);
      if (chain != null) checkRunEnvelope(inputPath, chain, run, envelope);
      // The identity the files of this run carry: a run written outside any
      // chain (a full backup before chains, bootstrapped into one) names none.
      const identity = { runId: run.runId, chainId: chain != null && run.bootstrapped !== true ? chain.chainId : null };
      let decryptor: BackupDecryptor | null = null;
      if (isRoot && opts.decryptor) decryptor = opts.decryptor;
      else if (envelope != null) decryptor = createBackupDecryptor(envelope, opts.secrets ?? {}, identity);
      const files: RunFiles = { dir, decryptor, ...identity, integrity: null, backupDir: inputPath };

      let manifest: Manifest | null = null;
      if (chain != null) {
        manifest = readRunManifest(root, inputPath, chain, run, previousRunId, decryptor, signingPubKey);
      } else {
        // Signed by the key given, before the manifest is used.
        if (signingPubKey != null) verifyManifestSignature(dir, readNoFollow(path.join(dir, 'manifest.json')), null, run.runId, signingPubKey, inputPath);
        try {
          manifest = JSON.parse(loadBytes(path.join(dir, 'manifest.json'), files).toString('utf8'));
        } catch (err) {
          rootManifestError = err as Error;
        }
        if (manifest?.backupType === 'incremental' && !opts.allowIncomplete) {
          throw new BackupChainError('damaged', damagedRestoreMessage(inputPath));
        }
      }
      if (manifest != null) {
        // The run's file table: nothing added, missing or resized; each file
        // read later is checked against its hash. A run without one was
        // written by an earlier release: accepted before the first run with
        // one, refused after it.
        files.integrity = runIntegrityOf(manifest, run.runId, inputPath);
        // The table's cipher must be the run's key model: `cipher: null` in an
        // encrypted run would lift the format pin, `cipher: 2` in a plaintext
        // run names files that are not there.
        if (files.integrity != null && (files.integrity.cipher != null) !== (decryptor != null)) {
          throw integrityError(run.runId, inputPath, 'its manifest carries a malformed file table (its cipher is not the run\'s key model)');
        }
        if (files.integrity == null) {
          if (lastVerifiedRunId != null) throw legacyAfterVerifiedError(run.runId, lastVerifiedRunId, inputPath);
          opts.onWarning?.(legacyRunNotice(run.runId));
        } else {
          checkRunFiles(dir, isRoot, run.runId, inputPath, files.integrity, opts.onWarning);
          lastVerifiedRunId = run.runId;
        }
      }
      out.push({ run, dir, files, manifest, compressed: manifest?.compressed !== false, userIds: userIdsOf(manifest), isRoot });
    });
    if (out.length > 1) {
      deleted = new Map(deletedUsersOf(resolved.runs).map((d: DeletedUser) => [d.userId, d]));
    }
    // A signed backup read without the public key: said once, it is not verified.
    if (signingPubKey == null && opts.onWarning) {
      const claimed = claimedSigningKey(chain, out.map((h) => h.dir));
      if (claimed != null) opts.onWarning(`This backup is signed (key ${claimed}): signatures are NOT verified; pass --signing-pubkey to verify them`);
    }
    handles = out;
    return handles;
  }

  /** The runs applied; a backup without chain.json whose manifest cannot be read is refused by every read. */
  function openRunsChecked (): RunHandle[] {
    const runs = openRuns();
    if (rootManifestError != null) throw rootManifestError;
    return runs;
  }

  return createBackupReader({
    async readManifest () {
      const runs = openRunsChecked();
      if (runs.length === 1) return runs[0].manifest;
      // Every user of the applied runs, the newest entry of each; the users
      // deleted along the chain apart.
      const users: unknown[] = [];
      const index = new Map<string, number>();
      // Per user, the snapshot of the newest run that holds it: what its data
      // is as of (an account erased after it is not restored unawares).
      const snapshotBeforeByUser: Record<string, number | null> = {};
      for (const h of runs) {
        for (const u of (Array.isArray(h.manifest?.users) ? h.manifest!.users as unknown[] : [])) {
          const id = (u as { userId?: unknown } | null)?.userId;
          if (typeof id === 'string') {
            const snapshot = h.manifest?.snapshotBefore;
            snapshotBeforeByUser[id] = typeof snapshot === 'number' ? snapshot : null;
          }
          if (typeof id === 'string' && index.has(id)) {
            users[index.get(id)!] = u;
          } else {
            if (typeof id === 'string') index.set(id, users.length);
            users.push(u);
          }
        }
      }
      const deletedUsers = [...deleted.values()].map((d) => {
        const lastRun = runs.find((h) => h.run.runId === d.lastRunId);
        const entry = (Array.isArray(lastRun?.manifest?.users) ? lastRun!.manifest!.users as Array<{ userId?: unknown, username?: unknown }> : [])
          .find((u) => u?.userId === d.userId);
        return { userId: d.userId, username: typeof entry?.username === 'string' ? entry.username : null, lastRunId: d.lastRunId, deletedBeforeRunId: d.deletedBeforeRunId };
      });
      return {
        ...runs[0].manifest,
        users: users.filter((u) => !deleted.has((u as { userId?: unknown } | null)?.userId as string)),
        deletedUsers,
        snapshotBeforeByUser,
        runs: runs.map((h) => ({ runId: h.run.runId, backupType: h.run.backupType, snapshotBefore: h.manifest?.snapshotBefore ?? null, users: h.userIds.size }))
      };
    },

    readPlatformData () {
      // Platform rows are a full export on every run: the newest run that has them.
      const runs = openRunsChecked();
      for (let i = runs.length - 1; i >= 0; i--) {
        const h = runs[i];
        const platformDir = path.join(h.dir, 'platform');
        const filePath = path.join(platformDir, jsonlFileName('platform', h.compressed));
        if (isRealDirectory(platformDir) && fs.existsSync(filePath)) return readJsonlFile(filePath, h.compressed, h.files);
      }
      return emptyIterator();
    },

    /**
     * v1 enterprise backups carry a `register/servers.jsonl.gz` produced
     * by `dev-migrate-v1-v2 export-register.js`, one line per user:
     * `{"username": "...", "server": "..."}` (server is a v1 hostname,
     * not a v2 coreId). Present only for enterprise-v1 sources;
     * open-pryv.io v1.9 exports don't have it. Read from the root run.
     *
     * RestoreOrchestrator uses the usernames to write `user-core/*` rows
     * (when the destination has exactly one available core) so the embedded
     * DNS and /reg/:uid/server can find users after the restore.
     */
    readServerMappings () {
      const root = openRunsChecked()[0];
      const registerDir = path.join(root.dir, 'register');
      const filePath = path.join(registerDir, jsonlFileName('servers', root.compressed));
      if (!isRealDirectory(registerDir) || !fs.existsSync(filePath)) return emptyIterator();
      return readJsonlFile(filePath, root.compressed, root.files);
    },

    async openUser (userId: string): Promise<UserBackupReader> {
      const usersDir = path.resolve(inputPath, 'users');
      const userDir = typeof userId === 'string' && userId !== '' ? path.resolve(usersDir, userId) : null;
      if (userDir == null || path.dirname(userDir) !== usersDir) {
        throw new Error('Invalid user id in the backup: ' + JSON.stringify(userId));
      }
      // The runs holding this user, newest first: the root run always (as a
      // full backup), an incremental run when it lists the user. `users/` and
      // the user directory of each must be real directories of the backup: a
      // link there would make every read of this user leave the backup.
      const runs = openRunsChecked();
      const deletedUser = deleted.get(userId);
      if (deletedUser != null) throw new BackupChainError('deleted', deletedUserMessage(deletedUser));
      const userRuns: UserRun[] = [];
      for (let i = runs.length - 1; i >= 0; i--) {
        const h = runs[i];
        if (!h.isRoot && !h.userIds.has(userId)) continue;
        const realUserDir = path.join(h.dir, 'users', userId);
        isRealDirectory(realUserDir);
        // Every file of the account in this run checked against the run's
        // file table before any is used: a changed file refuses the account
        // before the restore writes anything of it.
        if (h.files.integrity != null) checkFilesUnder(h.dir, `users/${userId}/`, h.files.integrity, h.run.runId, inputPath);
        userRuns.push({ userDir: realUserDir, compressed: h.compressed, files: h.files });
      }
      if (userRuns.length === 1) {
        return createFilesystemUserBackupReader(userRuns[0].userDir, runs[0].manifest, userRuns[0].files);
      }
      return createMergedUserBackupReader(userRuns);
    },

    /**
     * The retention records of the newest run that has them (a whole
     * collection); each record's data from the newest run holding it (an
     * incremental run writes the data of the records retained since the
     * previous run only).
     */
    async * readManagedRetained () {
      const runs = openRunsChecked();
      let recordsRun: RunHandle | null = null;
      for (let i = runs.length - 1; i >= 0 && recordsRun == null; i--) {
        const dir = path.join(runs[i].dir, MANAGED_RETAINED_DIR);
        if (isRealDirectory(dir) && fs.existsSync(path.join(dir, jsonlFileName('records', runs[i].compressed)))) recordsRun = runs[i];
      }
      if (recordsRun == null) return;
      const recordsFile = path.join(recordsRun.dir, MANAGED_RETAINED_DIR, jsonlFileName('records', recordsRun.compressed));
      for await (const item of readJsonlFile(recordsFile, recordsRun.compressed, recordsRun.files)) {
        const record = item as ManagedRetainedRecord;
        if (record == null || typeof record.userId !== 'string' || !SAFE_SEGMENT_RE.test(record.userId) || typeof record.deletedAt !== 'number') {
          throw new BackupChainError('integrity', `Backup ${inputPath}: a retention record of the managed data names no valid account id or deletion date: refused`);
        }
        let dataRun: UserRun | null = null;
        for (let i = runs.length - 1; i >= 0 && dataRun == null; i--) {
          const h = runs[i];
          const retainedDir = path.join(h.dir, MANAGED_RETAINED_DIR);
          const usersDir = path.join(retainedDir, 'users');
          const userDir = path.join(usersDir, record.userId);
          if (!isRealDirectory(retainedDir) || !isRealDirectory(usersDir) || !isRealDirectory(userDir)) continue;
          if (h.files.integrity != null) checkFilesUnder(h.dir, `${MANAGED_RETAINED_DIR}/users/${record.userId}/`, h.files.integrity, h.run.runId, inputPath);
          dataRun = { userDir, compressed: h.compressed, files: h.files };
        }
        const source = dataRun;
        yield {
          record,
          hasData: source != null,
          readStreams: (): AsyncIterable<StoredStream> => source == null
            ? emptyIterator() as AsyncIterable<StoredStream>
            : readUserJsonl(source.userDir, 'streams', source.compressed, source.files) as AsyncIterable<StoredStream>,
          readEvents: (): AsyncIterable<StoredEvent> => source == null
            ? emptyIterator() as AsyncIterable<StoredEvent>
            : readChunkedJsonl(path.join(source.userDir, 'events'), 'events', source.compressed, source.files) as AsyncIterable<StoredEvent>
        };
      }
    },

    async close () { /* no-op for filesystem */ }
  });
}

// ---------------------------------------------------------------------------
// FilesystemUserBackupReader: one run
// ---------------------------------------------------------------------------

function createFilesystemUserBackupReader (userDir: string, manifest: Manifest | null, files: RunFiles): UserBackupReader {
  const compressed = manifest?.compressed !== false;

  return createUserBackupReader({
    async readUserManifest () {
      const filePath = path.join(userDir, 'user-manifest.json');
      return JSON.parse(loadBytes(filePath, files).toString('utf8'));
    },

    readStreams () {
      return readUserJsonl(userDir, 'streams', compressed, files);
    },

    readAccesses () {
      return readUserJsonl(userDir, 'accesses', compressed, files);
    },

    readProfile () {
      return readUserJsonl(userDir, 'profile', compressed, files);
    },

    readWebhooks () {
      return readUserJsonl(userDir, 'webhooks', compressed, files);
    },

    readEvents () {
      return readChunkedJsonl(path.join(userDir, 'events'), 'events', compressed, files);
    },

    readAudit () {
      return readChunkedJsonl(path.join(userDir, 'audit'), 'audit', compressed, files);
    },

    readSeries () {
      const seriesDir = path.join(userDir, 'series');
      const filePath = path.join(seriesDir, jsonlFileName('series', compressed));
      if (!isRealDirectory(seriesDir) || !fs.existsSync(filePath)) return emptyIterator();
      return readJsonlFile(filePath, compressed, files);
    },

    readAttachments () {
      return readAttachmentsFromDir(path.join(userDir, 'attachments'), userDir, files);
    },

    async readAccountData () {
      const filePath = path.join(userDir, jsonlFileName('account', compressed));
      if (!fs.existsSync(filePath)) return null;
      // Account data is a single JSON object stored as one JSONL line
      const items: unknown[] = [];
      for await (const item of readJsonlFile(filePath, compressed, files)) {
        items.push(item);
      }
      return items[0] || null;
    },

    readExternalIds () {
      return readUserJsonl(userDir, 'external-ids', compressed, files);
    },

    readSsoBindings () {
      return readUserJsonl(userDir, 'sso-bindings', compressed, files);
    },

    readManagedStreams () {
      return readUserJsonl(userDir, 'managed-streams', compressed, files);
    },

    readManagedEvents () {
      return readChunkedJsonl(path.join(userDir, 'managed-events'), 'managed-events', compressed, files);
    }
  });
}

// ---------------------------------------------------------------------------
// Merged user reader: several runs of a chain, newest first
// ---------------------------------------------------------------------------

type UserRun = { userDir: string, compressed: boolean, files: RunFiles };

/** The id an item is superseded by: `id` (streams, accesses, webhooks, events, managed streams and events). */
function itemId (item: unknown): string | null {
  const id = (item as { id?: unknown } | null)?.id;
  return typeof id === 'string' ? id : null;
}

/** Raw audit rows are keyed by their `eventid` column (both engines). */
function auditRowId (item: unknown): string | null {
  const row = item as { eventid?: unknown, id?: unknown } | null;
  if (typeof row?.eventid === 'string') return row.eventid;
  return itemId(item);
}

/**
 * Yield the items of several sources, newest first, an id already yielded by
 * a newer source hiding the older version. Only the ids of the newer sources
 * are remembered: the oldest (the full run, usually the largest) is streamed
 * and only tested.
 */
async function * newestFirstById (sources: Array<() => AsyncIterable<unknown>>, keyOf: (item: unknown) => string | null): AsyncGenerator<unknown> {
  const seen = new Set<string>();
  for (let i = 0; i < sources.length; i++) {
    const remember = i < sources.length - 1;
    for await (const item of sources[i]()) {
      const key = keyOf(item);
      if (key != null) {
        if (seen.has(key)) continue;
        if (remember) seen.add(key);
      }
      yield item;
    }
  }
}

function createMergedUserBackupReader (runs: UserRun[]): UserBackupReader {
  const userFile = (r: UserRun, baseName: string): string => path.join(r.userDir, jsonlFileName(baseName, r.compressed));

  const mergedEvents = (): AsyncGenerator<unknown> => newestFirstById(
    runs.map((r) => () => readChunkedJsonl(path.join(r.userDir, 'events'), 'events', r.compressed, r.files)), itemId);

  /** A whole-collection file: the newest run that has it. */
  function newestFile (baseName: string): AsyncIterable<unknown> {
    for (const r of runs) {
      const filePath = userFile(r, baseName);
      if (fs.existsSync(filePath)) return readJsonlFile(filePath, r.compressed, r.files);
    }
    return emptyIterator();
  }

  return createUserBackupReader({
    async readUserManifest () {
      for (const r of runs) {
        const filePath = path.join(r.userDir, 'user-manifest.json');
        if (fs.existsSync(filePath)) return JSON.parse(loadBytes(filePath, r.files).toString('utf8'));
      }
      throw new Error('No user manifest in the backup chain for this user');
    },

    readStreams () {
      return newestFirstById(runs.map((r) => () => readUserJsonl(r.userDir, 'streams', r.compressed, r.files)), itemId);
    },

    readAccesses () {
      return newestFirstById(runs.map((r) => () => readUserJsonl(r.userDir, 'accesses', r.compressed, r.files)), itemId);
    },

    readProfile () {
      return newestFile('profile');
    },

    readWebhooks () {
      return newestFirstById(runs.map((r) => () => readUserJsonl(r.userDir, 'webhooks', r.compressed, r.files)), itemId);
    },

    readEvents () {
      return mergedEvents();
    },

    readAudit () {
      return newestFirstById(runs.map((r) => () => readChunkedJsonl(path.join(r.userDir, 'audit'), 'audit', r.compressed, r.files)), auditRowId);
    },

    readSeries () {
      for (const r of runs) {
        const seriesDir = path.join(r.userDir, 'series');
        const filePath = path.join(seriesDir, jsonlFileName('series', r.compressed));
        if (isRealDirectory(seriesDir) && fs.existsSync(filePath)) return readJsonlFile(filePath, r.compressed, r.files);
      }
      return emptyIterator();
    },

    readAttachments () {
      return readMergedAttachments(runs, mergedEvents);
    },

    async readAccountData () {
      // eslint-disable-next-line no-unreachable-loop -- takes the first item; the for-await return closes the iterator
      for await (const item of newestFile('account')) return item || null;
      return null;
    },

    readExternalIds () {
      return newestFile('external-ids');
    },

    readSsoBindings () {
      return newestFile('sso-bindings');
    },

    readManagedStreams () {
      return newestFirstById(runs.map((r) => () => readUserJsonl(r.userDir, 'managed-streams', r.compressed, r.files)), itemId);
    },

    readManagedEvents () {
      return newestFirstById(runs.map((r) => () => readChunkedJsonl(path.join(r.userDir, 'managed-events'), 'managed-events', r.compressed, r.files)), itemId);
    }
  });
}

/**
 * Attachment files by file id, newest run first; each comes with the event
 * that references it in the MERGED events (null when the newest version of
 * no event references it: the caller does not restore it).
 */
async function * readMergedAttachments (runs: UserRun[], mergedEvents: () => AsyncIterable<unknown>): AsyncGenerator<{ eventId: string | null, fileId: string, stream: NodeJS.ReadableStream }> {
  const dirs = runs.map((r) => ({ run: r, attachDir: path.join(r.userDir, 'attachments') }))
    .filter((d) => isRealDirectory(d.attachDir));
  if (dirs.length === 0) return;
  const fileIdToEventId = new Map<string, string>();
  for await (const item of mergedEvents()) addAttachmentRefs(fileIdToEventId, item);
  const yielded = new Set<string>();
  for (const { run, attachDir } of dirs) {
    for (const fileId of listAttachmentFiles(attachDir)) {
      if (yielded.has(fileId)) continue;
      yielded.add(fileId);
      yield { eventId: fileIdToEventId.get(fileId) ?? null, fileId, stream: openAttachment(attachDir, fileId, run.files) };
    }
  }
}

// ---------------------------------------------------------------------------
// JSONL + gzip read helpers
// ---------------------------------------------------------------------------

function jsonlFileName (baseName: string, compressed: boolean): string {
  return compressed ? baseName + '.jsonl.gz' : baseName + '.jsonl';
}

function readUserJsonl (userDir: string, baseName: string, compressed: boolean, files: RunFiles): AsyncIterable<unknown> {
  const filePath = path.join(userDir, jsonlFileName(baseName, compressed));
  if (!fs.existsSync(filePath)) return emptyIterator();
  return readJsonlFile(filePath, compressed, files);
}

/**
 * Read a JSONL file (optionally encrypted, optionally gzip-compressed) and
 * yield parsed objects. Decryption is the outermost layer (applied first).
 */
async function * readJsonlFile (filePath: string, compressed: boolean, files: RunFiles): AsyncGenerator<unknown> {
  let buffer = loadBytes(filePath, files);
  if (compressed) {
    buffer = zlib.gunzipSync(buffer);
  }
  const content = buffer.toString('utf8');
  const lines = content.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    yield JSON.parse(trimmed);
  }
}

/**
 * Read chunked JSONL files from a directory, yielding all items in order.
 * Chunk files are sorted alphabetically (events-0001, events-0002, ...).
 */
async function * readChunkedJsonl (dir: string, baseName: string, compressed: boolean, files: RunFiles): AsyncGenerator<unknown> {
  if (!isRealDirectory(dir)) return;
  const ext = compressed ? '.jsonl.gz' : '.jsonl';
  const names = fs.readdirSync(dir)
    .filter((f: string) => f.startsWith(baseName + '-') && f.endsWith(ext))
    .sort();
  for (const file of names) {
    yield * readJsonlFile(path.join(dir, file), compressed, files);
  }
}

/**
 * The attachment files of a directory. Nothing is followed: a symbolic link
 * or any other non-regular entry is refused, it could make the restore import
 * a file from outside the backup. Filesystem litter (`.DS_Store`, `._*`, ...)
 * is not an attachment: skipped.
 */
function listAttachmentFiles (attachDir: string): string[] {
  return fs.readdirSync(attachDir).filter((f: string) => {
    if (isFilesystemLitter(f, false)) return false;
    const stat = fs.lstatSync(path.join(attachDir, f));
    if (stat.isDirectory()) return false;
    if (!stat.isFile()) {
      throw new Error(`Backup attachment ${path.join(attachDir, f)} is not a regular file (symbolic link or special file): refused`);
    }
    return true;
  });
}

function openAttachment (attachDir: string, fileId: string, files: RunFiles): NodeJS.ReadableStream {
  const filePath = path.join(attachDir, fileId);
  const fileStream = fs.createReadStream(filePath, { flags: NO_FOLLOW_READ_FLAGS });
  // The bytes on disk are checked against the run's file table as they are
  // read: a difference fails the stream at its end (before the decrypting
  // side ends), so the consumer sees it as it sees a decryption failure.
  const stages: NodeJS.ReadWriteStream[] = [];
  if (files.integrity != null) stages.push(verifyingStream(files, filePath));
  // Decrypt the blob on the fly so the consumer receives plaintext bytes.
  if (files.decryptor != null) stages.push(files.decryptor.decryptStream(expectationOf(files, filePath)));
  if (stages.length === 0) return fileStream;
  // pipeline, not pipe: destroying the last side (a consumer that does not
  // read it) also destroys the file stream and closes its descriptor, and a
  // failure of the file stream (its open included) reaches the consumer
  // through the last side instead of being raised with no listener.
  const last = stages[stages.length - 1];
  pipeline(fileStream, ...stages, () => {});
  return last;
}

/**
 * Iterate attachment files from the attachments directory.
 * Maps fileIds back to eventIds using event JSONL data; a file no event of
 * the backup references comes with a null eventId (the caller does not
 * restore it). Nothing is followed: an attachments directory that is a
 * symbolic link, or a symbolic link or any other non-regular entry in it, is
 * refused, it could make the restore import a file from outside the backup.
 */
async function * readAttachmentsFromDir (attachDir: string, userDir: string, files: RunFiles): AsyncGenerator<{ eventId: string | null, fileId: string, stream: NodeJS.ReadableStream }> {
  if (!isRealDirectory(attachDir)) return;
  // Build fileId -> eventId mapping from events data
  const fileIdToEventId = await buildFileIdMapping(userDir, files);

  const fileIds = listAttachmentFiles(attachDir);

  for (const fileId of fileIds) {
    const eventId = fileIdToEventId.get(fileId) ?? null;
    yield { eventId, fileId, stream: openAttachment(attachDir, fileId, files) };
  }
}

function addAttachmentRefs (map: Map<string, string>, item: unknown): void {
  // JSONL boundary: events were serialized by the backup writer.
  const event = item as { id: string; attachments?: Array<{ id?: string }> };
  if (event.attachments && Array.isArray(event.attachments)) {
    for (const att of event.attachments) {
      if (att.id) {
        map.set(att.id, event.id);
      }
    }
  }
}

/**
 * Scan events JSONL to build a fileId -> eventId mapping for attachment restore.
 */
async function buildFileIdMapping (userDir: string, files: RunFiles): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const eventsDir = path.join(userDir, 'events');
  if (!isRealDirectory(eventsDir)) return map;

  // Detect compression from file extensions
  const names: string[] = fs.readdirSync(eventsDir).filter((f: string) => !isFilesystemLitter(f, false));
  const compressed = names.some((f: string) => f.endsWith('.gz'));

  for await (const item of readChunkedJsonl(eventsDir, 'events', compressed, files)) {
    addAttachmentRefs(map, item);
  }
  return map;
}

async function * emptyIterator (): AsyncGenerator<unknown> {
  // yields nothing
}

export { createFilesystemBackupReader };
