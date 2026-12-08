/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Logger } from '@pryv/boiler';
const require = createRequire(import.meta.url);

const fs = require('fs');
const timestamp = require('unix-timestamp');
const xattr = require('fs-xattr');
const { resolve } = require('path');
const { readdir } = require('fs').promises;

type CacheSettings = {
  maxAge: number;
  rootPath: string;
  logger: Logger;
};

type DirEntLike = { name: string; isDirectory: () => boolean };

// Basic implementation for file cache cleanup, relying on xattr.

class Cache {
  settings: CacheSettings;

  cleanUpInProgress: boolean;
  /** @static
   * @default 'user.pryv.eventModified'
   */
  static EventModifiedXattrKey = 'user.pryv.eventModified';
  /** @static
   * @default 'user.pryv.lastAccessed'
   */
  static LastAccessedXattrKey = 'user.pryv.lastAccessed';
  /** @static
   * Identifies the attachment a cached file was made from.
   * @default 'user.pryv.sourceAttachment'
   */
  static SourceAttachmentXattrKey = 'user.pryv.sourceAttachment';
  /** @static
   * Seconds after which a leftover `.tmp` file is removed.
   * @default 3600
   */
  static StaleTempFileAge = 3600;
  /** @static
   * Seconds during which an empty directory just created or used by a
   * request (see `ensurePreviewPath`) is kept, so a request between its
   * mkdir and its first write does not lose its directory.
   * @default 300
   */
  static RecentDirAge = 300;
  constructor (settings: CacheSettings) {
    this.settings = settings;
    this.cleanUpInProgress = false;
  }

  // Removes the cached files not accessed in the last `maxAge` seconds (per
  // their last-accessed xattr; a file without one is logged and kept), the
  // `.tmp` files left by an interrupted write (once older than
  // `StaleTempFileAge`, whatever `maxAge`), then the empty directories below
  // the root.
  async cleanUp (): Promise<void> {
    if (this.cleanUpInProgress) {
      throw new Error('Clean-up is already in progress.');
    }
    this.cleanUpInProgress = true;
    try {
      const cutoffTime = timestamp.now() - this.settings.maxAge;
      let files: string[];
      try {
        files = await getFiles(this.settings.rootPath);
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        // the root folder is only created with the first preview: nothing to clean
        if (e.code === 'ENOENT' && e.path === this.settings.rootPath) {
          this.settings.logger.debug(`Nothing to clean: "${this.settings.rootPath}" does not exist`);
          return;
        }
        throw err;
      }
      for (const file of files) {
        if (file.endsWith('.tmp')) {
          await this.removeIfStaleTempFile(file);
          continue;
        }
        try {
          const value = await xattr.get(file, Cache.LastAccessedXattrKey);
          if (value != null && +value.toString() < cutoffTime) {
            fs.unlinkSync(file);
          }
        } catch (err) {
          // log and ignore file
          this.settings.logger.warn(`Could not process file "${file}": ${err}`);
        }
      }
      await this.removeEmptyDirs(this.settings.rootPath, true);
    } finally {
      this.cleanUpInProgress = false;
    }
  }

  // A temporary file is written then renamed within one request; one that is
  // still there after `StaleTempFileAge` seconds belongs to a write that died.
  async removeIfStaleTempFile (file: string): Promise<void> {
    try {
      const stats = await fs.promises.stat(file);
      if (stats.mtimeMs / 1000 < timestamp.now() - Cache.StaleTempFileAge) {
        await fs.promises.rm(file, { force: true });
      }
    } catch (err) {
      // renamed or removed meanwhile: nothing to do
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.settings.logger.warn(`Could not process file "${file}": ${err}`);
    }
  }

  // Removes the empty directories below `dir` (and `dir` itself unless it is
  // the root). `rmdir` refuses a directory that is not empty, so one a request
  // has just written into is kept; one modified in the last `RecentDirAge`
  // seconds is kept too (a request may be about to write into it). Its age is
  // read before its children are handled, so removing an empty child here
  // does not make the parent look recent.
  async removeEmptyDirs (dir: string, isRoot: boolean): Promise<void> {
    let dirents: DirEntLike[];
    let recent = false;
    try {
      if (!isRoot) {
        recent = (await fs.promises.stat(dir)).mtimeMs / 1000 > timestamp.now() - Cache.RecentDirAge;
      }
      dirents = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.settings.logger.warn(`Could not process directory "${dir}": ${err}`);
      return;
    }
    let remaining = dirents.length;
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      const child = resolve(dir, dirent.name);
      await this.removeEmptyDirs(child, false);
      if (!fs.existsSync(child)) remaining--;
    }
    if (isRoot || remaining > 0 || recent) return;
    try {
      await fs.promises.rmdir(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST') return;
      this.settings.logger.warn(`Could not remove directory "${dir}": ${err}`);
    }
  }
}
async function getFiles (dir: string): Promise<string[]> {
  const dirents = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all((dirents as DirEntLike[]).map((dirent: DirEntLike) => {
    const res = resolve(dir, dirent.name);
    return dirent.isDirectory() ? getFiles(res) : res;
  }));
  return Array.prototype.concat(...files);
}
export default Cache;
export { Cache };
