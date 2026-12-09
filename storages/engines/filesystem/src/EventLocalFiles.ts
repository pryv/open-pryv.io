/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import type { Readable } from 'stream';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { createId: cuid } = require('@paralleldrive/cuid2');
const fs = require('fs');
const path = require('path');

const { pipeline } = require('stream/promises');
const { _internals } = require('./_internals.ts');
const ds = require('@pryv/datastore');
const errors = ds.errors;

const ATTACHMENT_DIRNAME = 'attachments';

interface EventFilesInstance {
  settings: unknown;
  logger: { debug: (msg: string) => void };
  init: () => Promise<void>;
  getFileStorageInfos: (userId: string) => Promise<number>;
  saveAttachmentFromStream: (s: Readable, userId: string, eventId: string, fileId?: string) => Promise<string>;
  getAttachmentStream: (userId: string, eventId: string, fileId: string) => Promise<Readable>;
  removeAttachment: (userId: string, eventId: string, fileId: string) => Promise<void>;
  removeAllForEvent: (userId: string, eventId: string) => Promise<void>;
  removeAllForUser: (userId: string) => Promise<void>;
  attachToEventStore: (es: EventStoreLike, setIntegrityOnEvent: (event: EventWithAttachments) => void) => void;
}

interface AttachmentItem {
  id?: string;
  attachmentData: Readable;
  [k: string]: unknown;
}

interface EventWithAttachments {
  id?: string;
  attachments?: Array<{ id?: string; [k: string]: unknown }>;
  [k: string]: unknown;
}

interface EventStoreLike {
  getAttachment?: (userId: string, eventId: string, fileId: string) => Promise<Readable>;
  addAttachment?: (userId: string, eventId: string, item: AttachmentItem, transaction: unknown) => Promise<EventWithAttachments>;
  deleteAttachment?: (userId: string, eventId: string, fileId: string, transaction: unknown) => Promise<EventWithAttachments>;
  getOne: (userId: string, eventId: string) => Promise<EventWithAttachments>;
  update: (userId: string, event: EventWithAttachments, transaction: unknown) => Promise<unknown>;
  // Read-merge-write of one event (the local stores): the written event, null when `merge` returned null, false when it does not exist.
  updateWithMerge: (userId: string, eventId: string, merge: (stored: EventWithAttachments) => EventWithAttachments | null, transaction: unknown) => Promise<EventWithAttachments | null | false>;
  [k: string]: unknown;
}

/** Apply `merge` to the event as stored at write time, through the store's own `updateWithMerge`. */
async function updateStoredEvent (es: EventStoreLike, userId: string, eventId: string, merge: (stored: EventWithAttachments) => EventWithAttachments, transaction: unknown): Promise<EventWithAttachments> {
  const written = await es.updateWithMerge(userId, eventId, merge, transaction);
  if (written === false || written == null) throw new Error('Could not update event with id ' + eventId);
  return written;
}

/**
 * Manages event attachment storage on the local filesystem, under each user's
 * local directory: `attachments/<eventId>/<fileId>`. Previews are not stored
 * here (the previews server writes them under `previewsDirPath`).
 */
function EventFiles (this: EventFilesInstance): void { }

EventFiles.prototype.init = async function (): Promise<void> {
  this.settings = _internals.config;
  this.logger = _internals.getLogger('storage:eventFiles');
  await _internals.userLocalDirectory.init();
};

/**
 * Computes the total storage size of the given user's attached files, in bytes.
 */
EventFiles.prototype.getFileStorageInfos = async function (userId: string): Promise<number> {
  const userPath = getUserPath(userId);
  try {
    await fs.promises.access(userPath);
  } catch (err) {
    this.logger.debug('No attachments dir for user ' + userId);
    return 0;
  }
  return getDirectorySize(userPath);
};

EventFiles.prototype.saveAttachmentFromStream = async function (readableStream: Readable, userId: string, eventId: string, fileId?: string): Promise<string> {
  fileId = fileId || cuid();
  const filePath = getAttachmentPath(userId, eventId, fileId as string);
  const dirPath = path.dirname(filePath);
  // The erased-account check every file engine runs, then the user directory
  // helper: no attachments directory is created in an erased account's kept
  // directory, nor the directory itself again.
  await _internals.userLocalDirectory.refuseErasedAccount(userId);
  await _internals.userLocalDirectory.ensureUserFile(userId, ATTACHMENT_DIRNAME);
  await fs.promises.mkdir(dirPath, { recursive: true });
  const writeStream = fs.createWriteStream(filePath);
  await pipeline(readableStream, writeStream);
  // Checked again once the file is written, as the other file engines do: a
  // save that passed the first check while its account was still indexed and
  // ends after the erasure's purge removes its file here.
  try {
    await _internals.userLocalDirectory.refuseErasedAccount(userId);
  } catch (err) {
    await this.removeAttachment(userId, eventId, fileId as string);
    throw err;
  }
  return fileId as string;
};

EventFiles.prototype.getAttachmentStream = async function (userId: string, eventId: string, fileId: string): Promise<Readable> {
  const filePath = getAttachmentPath(userId, eventId, fileId);
  if (!fs.existsSync(filePath)) {
    throw errors.unknownResource('attachment', JSON.stringify({ userId, eventId, fileId }));
  }
  return fs.createReadStream(filePath);
};

EventFiles.prototype.removeAttachment = async function (userId: string, eventId: string, fileId: string): Promise<void> {
  const filePath = getAttachmentPath(userId, eventId, fileId);
  try {
    await fs.promises.unlink(filePath);
  } catch (err) {
    // Already gone (lost, partly restored, an earlier delete interrupted):
    // the attachment can still be removed from its event, as on the other
    // file engines.
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
  }
  await cleanupIfEmpty(path.dirname(filePath));
};

EventFiles.prototype.removeAllForEvent = async function (userId: string, eventId: string): Promise<void> {
  const dirPath = getEventPath(userId, eventId);
  await fs.promises.rm(dirPath, { recursive: true, force: true });
};

EventFiles.prototype.removeAllForUser = async function (userId: string): Promise<void> {
  fs.rmSync(getUserPath(userId), { recursive: true, force: true });
};

// -------------------- attach to store --------- //

EventFiles.prototype.attachToEventStore = function (es: EventStoreLike, setIntegrityOnEvent: (event: EventWithAttachments) => void): void {
  const eventFiles = this;
  es.getAttachment = async function getAttachment (userId: string, eventId: string, fileId: string) {
    return await eventFiles.getAttachmentStream(userId, eventId, fileId);
  };

  es.addAttachment = async function addAttachment (userId: string, eventId: string, attachmentItem: AttachmentItem, transaction: unknown) {
    delete attachmentItem.id;
    const fileId = await eventFiles.saveAttachmentFromStream(attachmentItem.attachmentData, userId, eventId);
    const attachment = Object.assign({ id: fileId }, attachmentItem);
    delete (attachment as { attachmentData?: unknown }).attachmentData;
    // Added to the event as stored at write time, so an update landed since
    // the file was saved is kept.
    return await updateStoredEvent(es, userId, eventId, (event) => {
      event.attachments = [...(event.attachments ?? []), attachment];
      setIntegrityOnEvent(event);
      return event;
    }, transaction);
  };

  es.deleteAttachment = async function deleteAttachment (userId: string, eventId: string, fileId: string, transaction: unknown) {
    await eventFiles.removeAttachment(userId, eventId, fileId);
    return await updateStoredEvent(es, userId, eventId, (event) => {
      event.attachments = event.attachments?.filter((attachment) => {
        return attachment.id !== fileId;
      });
      setIntegrityOnEvent(event);
      return event;
    }, transaction);
  };
};

// -------------------- internals --------------- //

async function getDirectorySize (dirPath: string): Promise<number> {
  const files = await fs.promises.readdir(dirPath, { withFileTypes: true });

  const paths = files.map(async (file: { name: string; isDirectory: () => boolean; isFile: () => boolean }) => {
    const filePath = path.join(dirPath, file.name);
    if (file.isDirectory()) {
      return await getDirectorySize(filePath);
    }
    if (file.isFile()) {
      const { size } = await fs.promises.stat(filePath);
      return size;
    }
    return 0;
  });

  return (await Promise.all(paths)).flat(Infinity).reduce((i: number, size: number) => i + size, 0);
}

/**
 * Attempts to remove the given directory (if empty)
 */
async function cleanupIfEmpty (dirPath: string): Promise<void> {
  try {
    await fs.promises.rmdir(dirPath);
  } catch (err) {
    // assume dir is not empty
  }
}

function getAttachmentPath (userId: string, eventId: string, fileId: string): string {
  return contained(getEventPath(userId, eventId), fileId);
}

function getEventPath (userId: string, eventId: string): string {
  return contained(getUserPath(userId), eventId);
}

/**
 * `base/segment`, refused unless it resolves strictly inside `base`: an id is
 * a single path segment, never a way to reach a sibling or parent directory.
 */
function contained (base: string, segment: string): string {
  const resolvedBase = path.resolve(base);
  const target = typeof segment === 'string' && segment !== '' ? path.resolve(resolvedBase, segment) : null;
  if (target == null || path.dirname(target) !== resolvedBase) {
    throw new Error('Invalid attachment path segment: ' + JSON.stringify(segment));
  }
  return target;
}

function getUserPath (userId: string): string {
  return _internals.userLocalDirectory.getPathForUser(userId, ATTACHMENT_DIRNAME);
}

export { EventFiles };
