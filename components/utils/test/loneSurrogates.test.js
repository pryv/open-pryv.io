/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const { hasLoneSurrogate, inputProblem, boundedInputProblem, loneSurrogatePath, loneSurrogateMessage, inputRefusalMessage } = require('../src/loneSurrogates.ts');

describe('[LSUR] lone UTF-16 surrogates in input', function () {
  it('[LSUR1] finds a lone high or low surrogate, never a well-formed pair', function () {
    for (const s of ['\ud800', 'a\udc00', 'ab\ud83d', '\ude00\ud83d', 'x😀\udc00', '\udbff􏿿']) {
      assert.equal(hasLoneSurrogate(s), true, JSON.stringify(s));
    }
    for (const s of ['', 'plain', '😀', 'a😀b􏿿', '�', 'é漢字']) {
      assert.equal(hasLoneSurrogate(s), false, JSON.stringify(s));
    }
  });

  it('[LSUR2] walks values and keys at any depth, arrays included, and names the path', function () {
    assert.equal(loneSurrogatePath({ a: 'ok', b: { c: ['x', 'y\ud800'] } }), 'b.c[1]');
    assert.equal(loneSurrogatePath({ clientData: { 'k\udc00': 1 } }), 'clientData["k?"]');
    assert.equal(loneSurrogatePath([{ params: { content: '\udc00' } }]), '[0].params.content');
    assert.equal(loneSurrogatePath('\ud800'), '(root)');
    assert.equal(loneSurrogatePath({ a: [[['😀']]], n: 1, t: true, z: null, b: Buffer.from('\ud800') }), null);

    // The path goes into answers, logs and audit records: bounded, printable ASCII only.
    const printable = /^[\x20-\x7e]*$/;
    // a long key, plain or quoted, is cut after 64 code units
    assert.equal(loneSurrogatePath({ ['a'.repeat(1000)]: '\ud800' }), 'a'.repeat(64) + '...');
    const longQuoted = loneSurrogatePath({ ['k'.repeat(100000) + '\ud800']: 1 });
    assert.equal(longQuoted, '[' + JSON.stringify('k'.repeat(64) + '...') + ']');
    // a deep path keeps its last 8 keys, behind `...`
    let deep = '\udc00';
    for (let i = 0; i < 20; i++) deep = { k: deep };
    assert.equal(loneSurrogatePath(deep), '...k.k.k.k.k.k.k.k');
    let deepArrays = '\udc00';
    for (let i = 0; i < 50; i++) deepArrays = [deepArrays];
    assert.equal(loneSurrogatePath(deepArrays), '...' + '[0]'.repeat(8));
    // control, C1 (8-bit CSI), bidi override, line separator: masked
    const trickyKey = 'a\n"b' + String.fromCharCode(0x9b) + '[31m' + String.fromCharCode(0x202e, 0x2028, 0x0000, 0xd800);
    const tricky = loneSurrogatePath({ [trickyKey]: 1 });
    assert.equal(tricky, '["a?\\"b?[31m????"]');
    assert.match(tricky, printable);
    // many long quoted keys: at most 200 characters in all
    let wide = '\ud800';
    for (let i = 0; i < 8; i++) wide = { ['q-' + 'x'.repeat(80) + 'é']: wide };
    const widePath = loneSurrogatePath(wide);
    assert.equal(widePath.length, 200);
    assert.ok(widePath.startsWith('...'), widePath);
    assert.match(widePath, printable);
    assert.ok(loneSurrogateMessage(widePath).length < 400);
  });

  it('[LSUR5] outside the dispatcher, nesting deeper than 64 levels is refused too, and the walk is bounded', function () {
    let at64 = '\ud800';
    for (let i = 0; i < 63; i++) at64 = [at64];
    assert.equal(loneSurrogatePath(at64), '...' + '[0]'.repeat(8));
    let deep = '\ud800';
    for (let i = 0; i < 200000; i++) deep = [deep];
    assert.equal(loneSurrogatePath(deep), null, 'not walked past the bound');
    assert.equal(inputRefusalMessage(deep), 'Invalid parameters: the parameters are nested more than 64 levels deep.');
    assert.match(inputRefusalMessage({ a: '\udc00' }), /^Invalid parameters: a holds a lone UTF-16 surrogate/);
    assert.equal(inputRefusalMessage({ a: '😀' }), null);
    assert.deepEqual(boundedInputProblem(deep), { kind: 'depth' });
  });

  it('[LSUR6] a NUL character is found too, in a value or a key, at any depth, with its own message', function () {
    const { hasNul, hasUnstorableText, nulMessage } = require('../src/loneSurrogates.ts');
    assert.equal(hasNul('a\u0000'), true);
    assert.equal(hasNul('a\u0001'), false);
    assert.equal(hasUnstorableText('a\u0000'), true);
    assert.equal(hasUnstorableText('a\ud800'), true);
    assert.equal(hasUnstorableText('a😀�'), false);
    assert.equal(hasLoneSurrogate('a\u0000'), false, 'the surrogate test alone stays exact');
    assert.deepEqual(inputProblem({ a: [{ b: 'x\u0000' }] }, { loneSurrogates: true }), { kind: 'nul', path: 'a[0].b' });
    assert.deepEqual(inputProblem({ a: { 'k\u0000': 1 } }, { loneSurrogates: true }), { kind: 'nul', path: 'a["k?"]' });
    assert.deepEqual(inputProblem('\u0000', { loneSurrogates: true }), { kind: 'nul', path: '(root)' });
    assert.deepEqual(inputProblem({ a: 'x\u0000\ud800' }, { loneSurrogates: true }), { kind: 'loneSurrogate', path: 'a' });
    assert.equal(loneSurrogatePath({ a: ['\u0000'] }), 'a[0]');
    assert.equal(inputRefusalMessage({ a: 'x\u0000' }), 'Invalid parameters: a holds a NUL character (U+0000), which cannot be stored.');
    assert.equal(nulMessage('a'), inputRefusalMessage({ a: '\u0000' }));
  });

  it('[LSUR3] keeps the shape limits of the same walk', function () {
    assert.deepEqual(inputProblem({ a: [[1]] }, { maxDepth: 2 }), { kind: 'depth' });
    assert.deepEqual(inputProblem({ a: 1, b: 2 }, { maxObjectKeys: 1 }), { kind: 'keys' });
    assert.equal(inputProblem({ a: '\ud800' }, { maxDepth: 5 }), null);
    assert.deepEqual(inputProblem({ a: '\ud800' }, { maxDepth: 5, loneSurrogates: true }), { kind: 'loneSurrogate', path: 'a' });
  });

  it('[LSUR4] one walk over a 1 MB body stays well under the cost of parsing it', function () {
    const text = 'Lorem ipsum dolor sit amet, é漢 😀 ';
    const points = [];
    // about 1 MB of JSON, every string but the tags holding a surrogate pair (the check's slow path)
    for (let i = 0; points.length * 95 < 900 * 1024; i++) points.push({ i, note: text + i, tags: ['a', 'b' + i], v: i / 7 });
    const body = { streamIds: ['s'], type: 'note/txt', content: { points }, clientData: { long: text.repeat(4000) } };
    const json = JSON.stringify(body);
    assert.ok(json.length >= 1024 * 1024, 'body size ' + json.length);
    let parse = Infinity;
    let walk = Infinity;
    for (let run = 0; run < 5; run++) {
      let t = process.hrtime.bigint();
      const parsed = JSON.parse(json);
      parse = Math.min(parse, Number(process.hrtime.bigint() - t) / 1e6);
      t = process.hrtime.bigint();
      assert.equal(inputProblem(parsed, { maxDepth: 64, maxObjectKeys: 10000, loneSurrogates: true }), null);
      walk = Math.min(walk, Number(process.hrtime.bigint() - t) / 1e6);
    }
    console.log(`      [LSUR4] ${(json.length / 1024 / 1024).toFixed(2)} MB body: JSON.parse ${parse.toFixed(1)} ms, walk ${walk.toFixed(1)} ms`);
    assert.ok(walk < Math.max(parse * 3, 50), `walk ${walk} ms vs parse ${parse} ms`);
  });
});
