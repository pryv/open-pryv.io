/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const helpers = require('../../../test/helpers');
const { EventPGFiles } = require('../src/EventPGFiles.ts');
const { _internals } = require('../src/_internals.ts');
const conformanceTests = require('storages/interfaces/fileStorage/conformance/EventFiles.test').default;

describe('[PGEF] PostgreSQL EventFiles conformance', function () {
  before(function () {
    if (process.env.STORAGE_ENGINE !== 'postgresql') return this.skip();
  });

  let ef;

  conformanceTests(
    async () => {
      await helpers.dependencies.init();
      if (!_internals.getLogger) {
        _internals.set('getLogger', helpers.getLogger);
      }
      _internals.set('config', helpers.state.config);
      if (_internals.userLocalDirectory == null) _internals.set('userLocalDirectory', require('storage/src/userLocalDirectory.ts'));
      ef = new EventPGFiles();
      await ef.init();
      return ef;
    },
    async (userId) => {
      if (ef) {
        await ef.db.query('DELETE FROM attachment_files WHERE user_id = $1', [userId]);
      }
    }
  );

  describe('chunked storage (PG-specific)', function () {
    const assert = require('node:assert');
    const { createId: cuid } = require('@paralleldrive/cuid2');
    const { Readable } = require('stream');
    const userId = 'pgef-chunk-' + cuid();
    const CHUNK = 1024 * 1024;

    after(async () => {
      if (ef) {
        await ef.db.query('DELETE FROM attachment_files WHERE user_id = $1', [userId]);
      }
    });

    it('[PGEF1] must round-trip a file larger than one chunk, split across rows', async () => {
      const eventId = cuid();
      // 2.5 MiB of non-repeating bytes, streamed in odd-sized pieces so
      // chunk boundaries never align with incoming buffer boundaries
      const content = Buffer.alloc(Math.floor(2.5 * 1024 * 1024));
      for (let i = 0; i < content.length; i += 4) content.writeUInt32LE(i, i);
      const pieces = [];
      for (let off = 0; off < content.length; off += 100_000 + 1) {
        pieces.push(content.subarray(off, off + 100_000 + 1));
      }
      const fileId = await ef.saveAttachmentFromStream(Readable.from(pieces), userId, eventId);

      const rows = await ef.db.query(
        'SELECT seq, OCTET_LENGTH(data) AS len FROM attachment_files WHERE user_id = $1 AND event_id = $2 AND file_id = $3 ORDER BY seq',
        [userId, eventId, fileId]);
      assert.strictEqual(rows.rows.length, 3, 'expected 2 full chunks + remainder');
      assert.strictEqual(Number(rows.rows[0].len), 1024 * 1024);
      assert.strictEqual(Number(rows.rows[1].len), 1024 * 1024);

      const readStream = await ef.getAttachmentStream(userId, eventId, fileId);
      const chunks = [];
      for await (const chunk of readStream) chunks.push(chunk);
      assert.ok(content.equals(Buffer.concat(chunks)), 'read-back must be byte-identical');
      assert.strictEqual(await ef.getFileStorageInfos(userId), content.length);
    });

    it('[PGEF2] must store a zero-byte attachment as an existing, empty file', async () => {
      const eventId = cuid();
      const fileId = await ef.saveAttachmentFromStream(Readable.from([]), userId, eventId);
      const readStream = await ef.getAttachmentStream(userId, eventId, fileId);
      const chunks = [];
      for await (const chunk of readStream) chunks.push(chunk);
      assert.strictEqual(Buffer.concat(chunks).length, 0);
    });

    // The erased-account check every file engine runs, here with a stub.
    it('[PGEF3] must refuse a save for an account the erased-account check refuses, writing no row', async () => {
      const previous = _internals.userLocalDirectory;
      _internals.set('userLocalDirectory', {
        async refuseErasedAccount (id) {
          if (id === userId) throw Object.assign(new Error('user directory erased: ' + id), { name: 'ErasedUserError', code: 'USER_ERASED' });
        }
      });
      try {
        await assert.rejects(ef.saveAttachmentFromStream(Readable.from([Buffer.from('late')]), userId, 'pgef-erased'),
          (err) => err.code === 'USER_ERASED');
      } finally {
        _internals.set('userLocalDirectory', previous);
      }
      const rows = await ef.db.query('SELECT 1 FROM attachment_files WHERE user_id = $1 AND event_id = $2', [userId, 'pgef-erased']);
      assert.strictEqual(rows.rows.length, 0);
    });

    // A save that passed the check while the account was indexed and whose
    // account is erased before it commits: the check runs again once the rows
    // are committed, refuses, and the rows go.
    it('[PGEF4] must remove the rows of a save whose account is erased while it is written, and refuse it', async () => {
      const previous = _internals.userLocalDirectory;
      let calls = 0;
      _internals.set('userLocalDirectory', {
        async refuseErasedAccount (id) {
          calls++;
          if (id === userId && calls > 1) throw Object.assign(new Error('user directory erased: ' + id), { name: 'ErasedUserError', code: 'USER_ERASED' });
        }
      });
      try {
        const content = Buffer.alloc(CHUNK + 10, 7);
        await assert.rejects(ef.saveAttachmentFromStream(Readable.from([content]), userId, 'pgef-erased-late'),
          (err) => err.code === 'USER_ERASED');
      } finally {
        _internals.set('userLocalDirectory', previous);
      }
      assert.strictEqual(calls, 2, 'checked before and after the write');
      const rows = await ef.db.query('SELECT 1 FROM attachment_files WHERE user_id = $1 AND event_id = $2', [userId, 'pgef-erased-late']);
      assert.strictEqual(rows.rows.length, 0);
    });

    // An attachment removed while it is read: the stream fails with the
    // unknown-resource error once the next chunk is missing, never ends short,
    // and reads one chunk ahead at most.
    it('[PGEF5] must fail the read stream of an attachment removed after its first chunk with unknown-resource', async () => {
      const eventId = cuid();
      const content = Buffer.alloc(4 * CHUNK, 3);
      const fileId = await ef.saveAttachmentFromStream(Readable.from([content]), userId, eventId);
      const stream = await ef.getAttachmentStream(userId, eventId, fileId);
      const iterator = stream[Symbol.asyncIterator]();
      const first = await iterator.next();
      assert.strictEqual(first.value.length, CHUNK);
      await ef.removeAttachment(userId, eventId, fileId);
      let received = first.value.length;
      await assert.rejects((async () => {
        for (;;) {
          const { value, done } = await iterator.next();
          if (done) break;
          received += value.length;
        }
      })(), (err) => err.id === 'unknown-resource');
      assert.ok(received <= 2 * CHUNK, 'read ' + received + ' bytes of ' + content.length + ': more than one chunk ahead');
    });
  });
});
