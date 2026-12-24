/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import fs from 'node:fs';
import path from 'node:path';
/**
 * Cross-process exclusive lock and atomic write for the small JSON files of
 * the CA holder (the join-token store, the node certificate ledger). They are
 * written by the bootstrap CLI and by the API workers, each with a
 * synchronous read-modify-write under `<path>.lock`.
 */

// A synchronous pause while another process holds the lock.
const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));

export interface FileLockOpts {
  /** How long to wait for a lock held by another process before throwing. */
  lockTimeoutMs: number;
  /** Age after which a lock is broken (its holder died mid-write). */
  staleLockMs: number;
  /** Prefix of the error messages (the owner, e.g. `TokenStore`). */
  label: string;
}

/**
 * Runs `work` (synchronous) holding the lock file `<filePath>.lock`.
 * Exclusive create: an entry already at the lock path is another holder's,
 * never written through. Throws when the lock stays held past `lockTimeoutMs`.
 */
export function withFileLock<T> (filePath: string, { lockTimeoutMs, staleLockMs, label }: FileLockOpts, work: () => T): T {
  const lockPath = filePath + '.lock';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const deadline = Date.now() + lockTimeoutMs;
  let fd: number | null = null;
  while (fd == null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let mtimeMs: number | null = null;
      try { mtimeMs = fs.lstatSync(lockPath).mtimeMs; } catch { /* released meanwhile */ }
      if (mtimeMs != null && Date.now() - mtimeMs > staleLockMs) {
        try { fs.unlinkSync(lockPath); } catch { /* broken by another waiter */ }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`${label}: ${lockPath} is held by another process (waited ${lockTimeoutMs} ms)`);
      }
      Atomics.wait(LOCK_WAIT, 0, 0, 20);
    }
  }
  try {
    return work();
  } finally {
    fs.closeSync(fd);
    try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
  }
}

/**
 * Write `content` to `filePath` atomically (temp file + rename), mode 0600
 * (or `mode`). The file is new: its modification time is now. Its content
 * is synced to disk before the rename (a power loss leaves the earlier file
 * or the new one, never an empty one); sync the directory (`fsyncDir`) when
 * the rename itself must survive one.
 * The writer may run as root (e.g. `docker exec` into a container whose
 * server runs as an unprivileged user): the file is then handed to the owner
 * of its directory, so the server can still read and rewrite it.
 */
export function writeFileAtomic (filePath: string, content: string, mode: number = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now();
  // Exclusive create: never write through an entry already at the temp path
  // (a link planted in a directory another user can write to).
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    fs.fchmodSync(fd, mode);
    fs.writeSync(fd, content);
    if (process.getuid?.() === 0) {
      const dirStat = fs.statSync(path.dirname(filePath));
      if (dirStat.uid !== 0) fs.fchownSync(fd, dirStat.uid, dirStat.gid);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

/** Sync a directory's entries to disk (the renames done in it). Best effort: a platform that cannot open a directory skips it. */
export function fsyncDir (dir: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch { /* not supported here */ } finally {
    if (fd != null) fs.closeSync(fd);
  }
}
