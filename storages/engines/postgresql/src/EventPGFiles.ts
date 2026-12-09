/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import type { Readable as ReadableT } from 'stream';
import type { Logger } from '@pryv/boiler';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { Readable } = require('stream');
const { createId: cuid } = require('@paralleldrive/cuid2');
const { _internals } = require('./_internals.ts');
const ds = require('@pryv/datastore');
const errors = ds.errors;

interface AttachmentItem {
  id?: string;
  attachmentData: ReadableT;
  [k: string]: unknown;
}

interface EventWithAttachments {
  id?: string;
  attachments?: Array<{ id?: string; [k: string]: unknown }>;
  [k: string]: unknown;
}

interface EventStoreLike {
  getAttachment?: (userId: string, eventId: string, fileId: string) => Promise<ReadableT>;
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

type PgClientLike = { query (sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };
type PgDbLike = PgClientLike & {
  initSchema (): Promise<void>;
  withTransaction<T> (fn: (client: PgClientLike) => Promise<T>): Promise<T>;
};

/** Rows stream in fixed-size chunks so a file never sits whole in memory. */
const CHUNK_SIZE = 1024 * 1024; // 1 MiB

/**
 * Manages event attachment storage as chunked BYTEA rows in PostgreSQL:
 * the zero-extra-service alternative to the s3 engine for the diskless
 * shape. One row per chunk in `attachment_files`, keyed
 * (user_id, event_id, file_id, seq).
 *
 * Intended for deployments where LOW attachment volume is foreseen:
 * attachment bytes inflate the database, its WAL and every backup
 * (pg_dump includes them). For attachment-heavy deployments use the s3
 * engine (`storages.file.engine: s3`) or the filesystem engine.
 */
class EventPGFiles {
  db!: PgDbLike;
  logger!: Logger;

  async init (): Promise<void> {
    this.logger = _internals.getLogger('storage:eventFiles-pg');
    const shared = _internals.databasePG as PgDbLike | undefined;
    if (shared) {
      this.db = shared;
    } else {
      // file engine is postgresql while baseStorage is not: dedicated pool
      const { DatabasePG } = require('./DatabasePG.ts');
      this.db = new DatabasePG(_internals.config);
    }
    // Idempotent (advisory-locked, guarded by _schemaReady): guarantees
    // `attachment_files` exists whatever the boot order.
    await this.db.initSchema();
    this.logger.warn(
      'PostgreSQL file storage is intended for deployments where low ' +
      'attachment volume is foreseen — attachment bytes inflate the ' +
      'database, its WAL and every backup. For attachment-heavy ' +
      'deployments use the s3 engine (storages.file.engine: s3) or the ' +
      'filesystem engine.');
  }

  /**
   * Computes the total storage size of the given user's attached files, in bytes.
   */
  async getFileStorageInfos (userId: string): Promise<number> {
    const res = await this.db.query(
      'SELECT COALESCE(SUM(OCTET_LENGTH(data)), 0) AS total FROM attachment_files WHERE user_id = $1',
      [userId]);
    return Number(res.rows[0].total);
  }

  async saveAttachmentFromStream (readableStream: ReadableT, userId: string, eventId: string, fileId?: string): Promise<string> {
    fileId = fileId || cuid();
    const refuseErasedAccount = (_internals.userLocalDirectory as { refuseErasedAccount: (userId: string) => Promise<void> }).refuseErasedAccount;
    // The erased-account check every file engine runs, before the first byte
    // and again once the file is stored (below).
    await refuseErasedAccount(userId);
    await this.db.withTransaction(async (client) => {
      let seq = 0;
      let pending: Buffer = Buffer.alloc(0);
      const writeChunk = async (data: Buffer) => {
        await client.query(
          'INSERT INTO attachment_files (user_id, event_id, file_id, seq, data) VALUES ($1, $2, $3, $4, $5)',
          [userId, eventId, fileId, seq++, data]);
      };
      for await (const piece of readableStream) {
        pending = pending.length === 0 ? Buffer.from(piece) : Buffer.concat([pending, Buffer.from(piece)]);
        while (pending.length >= CHUNK_SIZE) {
          await writeChunk(pending.subarray(0, CHUNK_SIZE));
          pending = pending.subarray(CHUNK_SIZE);
        }
      }
      // remainder; also writes the empty seq-0 row marking a 0-byte file
      if (pending.length > 0 || seq === 0) await writeChunk(pending);
    });
    // Checked again once the rows are committed: a save that passed the first
    // check while its account was still indexed and commits after the
    // erasure's purge (whose DELETE cannot see uncommitted rows) removes its
    // rows here. A commit seen by a check that still finds the account
    // indexed came before the removal of the index entry, so the purge that
    // follows that removal sees and deletes it.
    try {
      await refuseErasedAccount(userId);
    } catch (err) {
      await this.removeAttachment(userId, eventId, fileId as string);
      throw err;
    }
    return fileId as string;
  }

  /**
   * Stream an attachment chunk by chunk, one statement per chunk. The number
   * of chunks is read first (a file is written in one transaction, so its
   * rows appear together); a chunk missing during the read means the file was
   * removed meanwhile, and the stream fails with an error instead of ending
   * short. One chunk is read ahead at most.
   */
  async getAttachmentStream (userId: string, eventId: string, fileId: string): Promise<ReadableT> {
    const head = await this.db.query(
      'SELECT MAX(seq) AS last FROM attachment_files WHERE user_id = $1 AND event_id = $2 AND file_id = $3',
      [userId, eventId, fileId]);
    if (head.rows[0]?.last == null) {
      throw errors.unknownResource('attachment', JSON.stringify({ userId, eventId, fileId }));
    }
    const last = Number(head.rows[0].last);
    const db = this.db;
    return Readable.from((async function * () {
      for (let seq = 0; seq <= last; seq++) {
        const res = await db.query(
          'SELECT data FROM attachment_files WHERE user_id = $1 AND event_id = $2 AND file_id = $3 AND seq = $4',
          [userId, eventId, fileId, seq]);
        if (res.rows.length === 0) {
          throw errors.unknownResource('attachment', JSON.stringify({ userId, eventId, fileId }),
            new Error(`chunk ${seq} of ${last + 1} gone: the attachment was removed while being read`));
        }
        yield res.rows[0].data as Buffer;
      }
    })(), { highWaterMark: 1 });
  }

  async removeAttachment (userId: string, eventId: string, fileId: string): Promise<void> {
    await this.db.query(
      'DELETE FROM attachment_files WHERE user_id = $1 AND event_id = $2 AND file_id = $3',
      [userId, eventId, fileId]);
  }

  async removeAllForEvent (userId: string, eventId: string): Promise<void> {
    await this.db.query(
      'DELETE FROM attachment_files WHERE user_id = $1 AND event_id = $2',
      [userId, eventId]);
  }

  async removeAllForUser (userId: string): Promise<void> {
    await this.db.query(
      'DELETE FROM attachment_files WHERE user_id = $1',
      [userId]);
  }

  // -------------------- attach to store --------- //

  attachToEventStore (es: EventStoreLike, setIntegrityOnEvent: (event: EventWithAttachments) => void): void {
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
  }
}

export { EventPGFiles };
