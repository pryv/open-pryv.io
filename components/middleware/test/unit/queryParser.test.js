/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const express = require('express');
const http = require('node:http');
const { default: queryParser, QUERY_PARAMETER_LIMIT, queryErrorOf, refuseInvalidQuery } = require('../../src/queryParser.ts');

describe('[QPRS] query string parser', function () {
  it('[QPR1] keeps the extended bracket syntax and repeated keys', function () {
    assert.deepStrictEqual(queryParser('streams[]=a&streams[]=b&x[y]=1&t=2&t=3'),
      { streams: ['a', 'b'], x: { y: '1' }, t: ['2', '3'] });
  });

  it('[QPR2] drops keys that would shadow Object.prototype properties', function () {
    const q = queryParser('hasOwnProperty=x&toString=y&a[constructor]=z&ok=1');
    assert.deepStrictEqual(Object.keys(q), ['ok']);
    assert.strictEqual(typeof q.hasOwnProperty, 'function');
    assert.strictEqual(typeof q.toString, 'function');
  });

  it('[QPR4] keeps an array of more than 20 values, repeated or bracketed', function () {
    const values = Array.from({ length: 25 }, (_, i) => 's' + i);
    assert.deepStrictEqual(queryParser(values.map((v) => 'streams=' + v).join('&')), { streams: values });
    assert.deepStrictEqual(queryParser(values.map((v) => 'streams[]=' + v).join('&')), { streams: values });
  });

  it('[QPR5] keeps an array of as many values as the parameter limit', function () {
    const values = Array.from({ length: QUERY_PARAMETER_LIMIT }, (_, i) => 's' + i);
    const q = queryParser(values.map((v) => 'streams=' + v).join('&'));
    assert.ok(Array.isArray(q.streams));
    assert.strictEqual(q.streams.length, QUERY_PARAMETER_LIMIT);
  });

  it('[QPR6] refuses a query beyond the parameter limit instead of truncating it', function () {
    const q = queryParser(new Array(QUERY_PARAMETER_LIMIT + 1).fill('streams=a').join('&'));
    assert.deepStrictEqual(Object.keys(q), []);
    const err = queryErrorOf(q);
    assert.strictEqual(err.id, 'invalid-request-structure');
    assert.strictEqual(err.httpStatus, 400);
    assert.ok(err.message.includes('Parameter limit exceeded'), err.message);
    assert.strictEqual(queryErrorOf(queryParser('streams=a')), undefined);
  });

  it('[QPR7] bounds array indexes: below the limit compacted, beyond it refused', function () {
    assert.deepStrictEqual(queryParser('a[' + (QUERY_PARAMETER_LIMIT - 1) + ']=x'), { a: ['x'] });
    for (const index of [QUERY_PARAMETER_LIMIT, 999999999]) {
      const q = queryParser('a[' + index + ']=x');
      assert.deepStrictEqual(Object.keys(q), []);
      const err = queryErrorOf(q);
      assert.strictEqual(err.id, 'invalid-request-structure');
      assert.ok(err.message.includes('Array limit exceeded'), err.message);
    }
  });

  it('[QPR8] on an express app, refuseInvalidQuery answers the refusal through the error middleware', async function () {
    const app = express();
    app.set('query parser', queryParser);
    app.use(refuseInvalidQuery);
    app.get('/', (req, res) => res.json({ count: req.query.s.length }));
    app.use((err, req, res, next) => res.status(err.httpStatus).json({ id: err.id }));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/?`;
    try {
      const many = await fetch(base + new Array(25).fill('s=a').join('&'));
      assert.strictEqual(many.status, 200);
      assert.deepStrictEqual(await many.json(), { count: 25 });
      const tooMany = await fetch(base + new Array(QUERY_PARAMETER_LIMIT + 1).fill('s=a').join('&'));
      assert.strictEqual(tooMany.status, 400);
      assert.deepStrictEqual(await tooMany.json(), { id: 'invalid-request-structure' });
    } finally {
      server.close();
    }
  });

  it('[QPR3] installed on an express app, req.query uses it', async function () {
    const app = express();
    app.set('query parser', queryParser);
    app.get('/', (req, res) => res.json({ keys: Object.keys(req.query) }));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/?hasOwnProperty=1&s[]=a`);
      assert.deepStrictEqual(await res.json(), { keys: ['s'] });
    } finally {
      server.close();
    }
  });
});
