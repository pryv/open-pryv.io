/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { Transform } from 'node:stream';
import type { CanReadEventAccess } from 'business/src/accesses/canReadEvent.ts';
const require = createRequire(import.meta.url);
const { canReadEvent } = require('business/src/accesses/canReadEvent.ts');
const { isComputableEventId, canLearnDeletionAtComputableId } = require('business/src/accesses/computableEventIds.ts');

/**
 * Keeps the event deletion records the access can read: the ones whose kept
 * `streamIds` the access could read as a live event (one stream readable, none
 * withheld from it by a `none` / `create-only` grant, forced streams honoured).
 * A record without streams (every deletion mode but keep-everything) is dropped,
 * unless `keepRecordsWithoutStreams` is set (an access reading the whole store,
 * which gets those records in the other modes too); one at an id a caller can
 * compute (business/src/accesses/computableEventIds.ts) only when
 * `keepComputableIdsWithoutStreams` is set too (the personal access), or when
 * the access reads where the plugin keeps the events at such ids
 * (`canLearnDeletionAtComputableId`).
 */
class ReadableDeletionsStream extends Transform {
  access: CanReadEventAccess;
  keepRecordsWithoutStreams: boolean;
  keepComputableIdsWithoutStreams: boolean;

  constructor (access: CanReadEventAccess, options: { keepRecordsWithoutStreams?: boolean; keepComputableIdsWithoutStreams?: boolean } = {}) {
    super({ objectMode: true });
    this.access = access;
    this.keepRecordsWithoutStreams = options.keepRecordsWithoutStreams === true;
    this.keepComputableIdsWithoutStreams = options.keepComputableIdsWithoutStreams === true;
  }

  _transform (event: { id?: string; streamIds?: string[] }, encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.isReadable(event).then((readable) => {
      if (readable) this.push(event);
      callback();
    }, callback);
  }

  async isReadable (event: { id?: string; streamIds?: string[] }): Promise<boolean> {
    if (!Array.isArray(event.streamIds) || event.streamIds.length === 0) {
      if (!this.keepRecordsWithoutStreams) return false;
      if (this.keepComputableIdsWithoutStreams || !isComputableEventId(event.id)) return true;
      return await canLearnDeletionAtComputableId(this.access, event.id);
    }
    return await canReadEvent(this.access, event);
  }
}

export default ReadableDeletionsStream;
export { ReadableDeletionsStream };
