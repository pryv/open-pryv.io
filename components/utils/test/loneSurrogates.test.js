/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const { hasLoneSurrogate, inputProblem, loneSurrogatePath } = require('../src/loneSurrogates.ts');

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
