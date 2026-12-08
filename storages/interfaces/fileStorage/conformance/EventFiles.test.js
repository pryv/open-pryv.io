/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * EventFiles conformance test suite.
 * @param {Function} getEventFiles - async function returning an initialized EventFiles instance
 * @param {Function} cleanupFn - async function for cleanup (receives userId)
 */
export default function conformanceTests (getEventFiles, cleanupFn) {
  const assert = require('node:assert');
  const cuid = require('cuid');
  const { Readable } = require('stream');

  describe('EventFiles conformance', () => {
    let ef;
    const userId = cuid();
    const eventId = cuid();

    before(async () => {
      ef = await getEventFiles();
    });

    after(async () => {
      if (cleanupFn) await cleanupFn(userId);
    });

    describe('saveAttachmentFromStream() / getAttachmentStream()', () => {
      it('must save and retrieve an attachment', async () => {
        const content = 'hello-attachment-' + cuid();
        const stream = Readable.from([Buffer.from(content)]);
        const fileId = await ef.saveAttachmentFromStream(stream, userId, eventId);
        assert.ok(fileId != null);

        const readStream = await ef.getAttachmentStream(userId, eventId, fileId);
        const chunks = [];
        for await (const chunk of readStream) {
          chunks.push(chunk);
        }
        const result = Buffer.concat(chunks).toString();
        assert.strictEqual(result, content);
      });

      // A file removed while a reader streams it: the reader gets the whole
      // file (the engine still holds it, e.g. an open file descriptor) or an
      // error, never a stream that ends early as if the file were complete.
      it('[EFRD1] a file removed mid-read must give the whole content or an error, never a short stream', async () => {
        const content = require('node:crypto').randomBytes(6 * 1024 * 1024 + 1234);
        const fileId = await ef.saveAttachmentFromStream(Readable.from([content]), userId, eventId);
        const readStream = await ef.getAttachmentStream(userId, eventId, fileId);
        const iterator = readStream[Symbol.asyncIterator]();
        const first = await iterator.next();
        assert.ok(!first.done, 'a first chunk is read');
        const chunks = [first.value];
        await ef.removeAttachment(userId, eventId, fileId);
        let failed = null;
        try {
          for (;;) {
            const { value, done } = await iterator.next();
            if (done) break;
            chunks.push(value);
          }
        } catch (err) {
          failed = err;
        }
        const read = Buffer.concat(chunks);
        if (failed == null) {
          assert.strictEqual(read.length, content.length, 'the stream ended without error after ' + read.length + ' of ' + content.length + ' bytes');
          assert.ok(read.equals(content), 'the content read is the content saved');
        }
      });
    });

    describe('removeAttachment()', () => {
      it('must remove a single attachment', async () => {
        const stream = Readable.from([Buffer.from('to-remove')]);
        const fileId = await ef.saveAttachmentFromStream(stream, userId, eventId);
        await ef.removeAttachment(userId, eventId, fileId);

        try {
          await ef.getAttachmentStream(userId, eventId, fileId);
          assert.fail('should throw for removed attachment');
        } catch (e) {
          assert.ok(e);
        }
      });

      // The event can list an attachment whose file is gone (lost, partly
      // restored, an earlier delete interrupted): deleting it must still work.
      it('[EFRM1] must resolve for an attachment that is already gone, the others kept', async () => {
        const evId = cuid();
        const keptId = await ef.saveAttachmentFromStream(Readable.from([Buffer.from('kept')]), userId, evId);
        const goneId = await ef.saveAttachmentFromStream(Readable.from([Buffer.from('gone')]), userId, evId);
        await ef.removeAttachment(userId, evId, goneId);
        await ef.removeAttachment(userId, evId, goneId);
        await ef.removeAttachment(userId, evId, cuid());
        await ef.removeAttachment(userId, cuid(), cuid());
        const chunks = [];
        for await (const chunk of await ef.getAttachmentStream(userId, evId, keptId)) chunks.push(chunk);
        assert.strictEqual(Buffer.concat(chunks).toString(), 'kept');
      });
    });

    describe('removeAllForEvent()', () => {
      it('must remove all attachments for an event', async () => {
        const evId = cuid();
        const stream1 = Readable.from([Buffer.from('file1')]);
        const stream2 = Readable.from([Buffer.from('file2')]);
        const fId1 = await ef.saveAttachmentFromStream(stream1, userId, evId);
        await ef.saveAttachmentFromStream(stream2, userId, evId);

        await ef.removeAllForEvent(userId, evId);

        try {
          await ef.getAttachmentStream(userId, evId, fId1);
          assert.fail('should throw after removeAllForEvent');
        } catch (e) {
          assert.ok(e);
        }
      });
    });

    describe('getFileStorageInfos()', () => {
      it('must return a number', async () => {
        const size = await ef.getFileStorageInfos(userId);
        assert.strictEqual(typeof size, 'number');
      });
    });

    describe('removeAllForUser()', () => {
      it('must remove all files for a user', async () => {
        const uId = cuid();
        const evId = cuid();
        const stream = Readable.from([Buffer.from('user-file')]);
        await ef.saveAttachmentFromStream(stream, uId, evId);
        await ef.removeAllForUser(uId);

        const size = await ef.getFileStorageInfos(uId);
        assert.strictEqual(size, 0);
      });
    });
  });
}
