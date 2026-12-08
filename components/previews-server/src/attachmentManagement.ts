/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const { getConfigSync } = require('@pryv/boiler');

// Lazy memoized read, not a module-load capture: all three readers
// (ensurePreviewPath, getPreviewPath, removeAllPreviews) are called at
// request/test time, after config init, so `getConfigSync()` is safe.
let _previewsDirPath: string | undefined;
function getPreviewsDirPath (): string {
  if (_previewsDirPath == null) {
    _previewsDirPath = getConfigSync().get('storages:engines:filesystem:previewsDirPath');
  }
  return _previewsDirPath as string;
}

type UserLike = { id: string };

/**
 * Creates the event's previews directory if needed and returns the path of the
 * file for `dimension` (`<dimension>.jpg`). Previews are JPEG only, named by
 * their rendered size (`<width>x<height>`); dimension 0 is the local copy of
 * the source attachment, whatever its format.
 */
async function ensurePreviewPath (user: UserLike, eventId: string, dimension: string | number): Promise<string> {
  const dirPath = getEventPreviewsDir(user, eventId);
  await fsp.mkdir(dirPath, { recursive: true });
  // Marked as just used: the cache clean-up keeps a recently modified empty
  // directory, so it is not removed before this request writes into it. Made
  // again if the clean-up removed it in between. Best-effort otherwise (a
  // directory owned by another user cannot be stamped, and is still usable).
  const now = new Date();
  try {
    await fsp.utimes(dirPath, now, now);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') await fsp.mkdir(dirPath, { recursive: true });
  }
  return path.join(dirPath, getPreviewFileName(dimension));
}

export { ensurePreviewPath };

function getPreviewPath (user: UserLike, eventId: string, dimension: string | number): string {
  return path.join(getEventPreviewsDir(user, eventId), getPreviewFileName(dimension));
}

/**
 * The event's previews directory, refused unless the user id and the event id
 * are each a single path segment (no way to reach a sibling or parent folder).
 */
function getEventPreviewsDir (user: UserLike, eventId: string): string {
  const root = path.resolve(getPreviewsDirPath());
  if (typeof user.id !== 'string' || user.id === '' || typeof eventId !== 'string' || eventId === '') {
    throw new Error('Invalid previews path segment: ' + JSON.stringify({ userId: user.id, eventId }));
  }
  const userDir = path.resolve(root, user.id);
  const eventDir = path.resolve(userDir, eventId);
  if (path.dirname(userDir) !== root || path.dirname(eventDir) !== userDir) {
    throw new Error('Invalid previews path segment: ' + JSON.stringify({ userId: user.id, eventId }));
  }
  return eventDir;
}
export { getPreviewPath };

function getPreviewFileName (dimension: string | number): string {
  return dimension + '.jpg';
}

/**
 * Primarily meant for tests.
 * Synchronous until all related code is async/await.
 */
function removeAllPreviews () {
  fs.rmSync(getPreviewsDirPath(), { recursive: true, force: true });
}
export { removeAllPreviews };
