/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/* global assert */

const Result = require('../src/Result.ts').default;
const Transform = require('stream').Transform;
const inherits = require('util').inherits;
const Source = require('./helpers').SourceStream;

describe('[RSLT] Result', function () {
  describe('[RS01] concatStream', function () {
    it('[36RQ] must concatenate multiple streams in a single Array', function (done) {
      const res = new Result();
      const a1 = ['a', 'b', 'c'];
      const a2 = ['d', 'e', 'f'];
      const s1 = new Source(a1);
      const s2 = new Source(a2);

      function expectation (err, content) {
        assert.ok(err == null);
        assert.deepStrictEqual(content, { events: a1.concat(a2) });
        done();
      }
      res.addToConcatArrayStream('events', s1);
      res.addToConcatArrayStream('events', s2);
      res.closeConcatArrayStream('events');
      res.toObject(expectation);
    });
  });

  describe('[RS02] toObject()', function () {
    it('[NKHF] must return the result\'s content when not storing streams', function (done) {
      const res = new Result();
      res.a = 'a';

      function expectation (err, content) {
        assert.ok(err == null);
        assert.strictEqual(content.a, 'a');
        done();
      }

      res.toObject(expectation);
    });

    it('[MHAS] must return the result content when storing streams', function (done) {
      const res = new Result();
      const arrayName1 = 'items';
      const array1 = [{ a: 'a' }, { b: 'b' }, { c: 'c' }];
      const s1 = new Source(array1);
      const arrayName2 = 'items2';
      const array2 = [{ d: 'd' }, { e: 'e' }, { f: 'f' }];
      const s2 = new Source(array2);

      function expectation (err, content) {
        assert.ok(err == null);
        assert.deepStrictEqual(content[arrayName1], array1);
        assert.deepStrictEqual(content[arrayName2], array2);
        done();
      }

      res.addStream(arrayName1, s1);
      res.addStream(arrayName2, s2);
      res.toObject(expectation);
    });

    it('[6P4Z] must return an error object when attempting to serialize streams containing an amount' +
      'of objects exceeding the limit', function (done) {
      const res = new Result({ arrayLimit: 2 });
      const arrayName1 = 'items';
      const array1 = [{ a: 'a' }, { b: 'b' }, { c: 'c' }];
      const s1 = new Source(array1);
      const arrayName2 = 'items2';
      const array2 = [{ d: 'd' }, { e: 'e' }, { f: 'f' }];
      const s2 = new Source(array2);

      function expectation (err, content) {
        assert.ok(err != null);
        assert.ok(content == null);
        done();
      }

      res.addStream(arrayName1, s1);
      res.addStream(arrayName2, s2);
      res.toObject(expectation);
    });

    it('[TTEL] must return an error when storing piped streams', function (done) {
      const res = new Result({ arrayLimit: 2 });
      const arrayName1 = 'items';
      const array1 = [{ a: 'a' }, { b: 'b' }, { c: 'c' }];
      const s1 = new Source(array1);
      const p1 = s1.pipe(new SimpleTransformStream());

      function expectation (err, content) {
        assert.ok(err != null);
        assert.ok(content == null);
        done();
      }

      res.addStream(arrayName1, p1);
      res.toObject(expectation);
    });

    // A drained result answers what the response path answers for the same
    // failure: a statement stopped by the database time limit is a 503, any
    // other storage error an APIError `unexpected-error` keeping its cause.
    it('[RS2T] maps a source failing while drained to an API error', async function () {
      const { Readable } = require('stream');
      const drain = (error) => new Promise((resolve) => {
        const res = new Result();
        res.addStream('events', new Readable({
          objectMode: true,
          read () { this.destroy(error); }
        }));
        res.toObject((err, content) => resolve({ err, content }));
      });
      const cancelled = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      const timedOut = await drain(cancelled);
      assert.strictEqual(timedOut.content, undefined);
      assert.strictEqual(timedOut.err.id, 'api-unavailable');
      assert.strictEqual(timedOut.err.httpStatus, 503);
      assert.strictEqual(timedOut.err.innerError, cancelled);
      const broken = new Error('connection terminated');
      const other = await drain(broken);
      assert.strictEqual(other.err.id, 'unexpected-error');
      assert.strictEqual(other.err.innerError, broken);
    });
  });
});

/**
 * Stream simply forwards what he receives. Used for pipe case.
 */
function SimpleTransformStream () {
  Transform.call(this, { objectMode: true });
}

inherits(SimpleTransformStream, Transform);

SimpleTransformStream.prototype._transform = function (item, encoding, callback) {
  this.push(item);
  callback();
};

SimpleTransformStream.prototype._flush = function (callback) {
  callback();
};
