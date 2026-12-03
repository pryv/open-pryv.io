/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('chai').assert;

const {
  needsSeal, sealStrings, openStrings, hasClearCredential, hasSealedString, hasUrlUserinfo, withoutUrlUserinfo, takeUrlUserinfo, MAX_DEPTH
} = require('storages/interfaces/_shared/credentialStrings.ts');
const credentialUrls = require('../../src/accesses/credentialUrls.ts');
const { createTokenProtection } = require('../../src/accesses/tokenProtection.ts');

/**
 * [PCST] credential strings: one definition of a credential (a URL user part)
 * and the walks that seal and open them in a stored value.
 */
describe('[PCST] storages/_shared/credentialStrings', () => {
  const tp = createTokenProtection('some admin key');
  const other = createTokenProtection('another admin key');
  const ctx = 'test-context:u1';
  const seal = (s) => tp.sealSecret(ctx, s);
  const open = (s) => tp.openSecret(ctx, s);

  it('[PCST1] one definition: credentialUrls re-exports the same user part test', () => {
    assert.strictEqual(credentialUrls.withoutUrlUserinfo, withoutUrlUserinfo);
    assert.strictEqual(credentialUrls.hasUrlUserinfo, hasUrlUserinfo);
    assert.isTrue(hasUrlUserinfo('https://tok@peer.example.com/u/'));
    assert.isTrue(hasUrlUserinfo('see https://tok@peer.example.com/ there'));
    assert.isTrue(hasUrlUserinfo('https://x.example/?next=https%3A%2F%2Ftok%40peer.example'));
    assert.isFalse(hasUrlUserinfo('https://peer.example.com/u/'));
    assert.isFalse(hasUrlUserinfo('someone@example.com'));
    assert.isFalse(hasUrlUserinfo('plain-token'));
  });

  it('[PCST2] needsSeal: a credential, or a text that looks like a stored form; nothing else', () => {
    assert.isTrue(needsSeal('https://tok@peer.example.com/'));
    assert.isTrue(needsSeal('sealed:00000000.x'));
    assert.isTrue(needsSeal('sealed:hello'));
    assert.isFalse(needsSeal('https://peer.example.com/'));
    assert.isFalse(needsSeal('someone@example.com'));
  });

  it('[PCST3] sealStrings seals every credential string at any depth (objects, arrays), leaves the rest, never mutates', () => {
    const value = {
      delivery: { apiEndpoint: 'https://tok@peer.example.com/', path: 'events', body: { content: { apiEndpoint: 'https://own@me.example.com/' } } },
      list: ['https://a@b.example/', 'plain', 3, null, true],
      mail: 'someone@example.com',
      n: 4
    };
    const before = JSON.stringify(value);
    const stored = sealStrings(value, seal);
    assert.equal(JSON.stringify(value), before, 'input untouched');
    const raw = JSON.stringify(stored);
    for (const t of ['tok@', 'own@', 'a@b']) assert.notInclude(raw, t);
    assert.match(stored.delivery.apiEndpoint, new RegExp('^sealed:' + tp.kid + '\\.'));
    assert.match(stored.list[0], /^sealed:/);
    assert.deepEqual(stored.list.slice(1), ['plain', 3, null, true]);
    assert.equal(stored.delivery.path, 'events');
    assert.equal(stored.mail, 'someone@example.com');
    assert.equal(stored.n, 4);
    assert.isTrue(hasSealedString(stored));
    assert.isFalse(hasClearCredential(stored));
    assert.isTrue(hasClearCredential(value));
    assert.isFalse(hasSealedString(value));
    const { value: back, unreadable } = openStrings(stored, open);
    assert.deepEqual(back, value);
    assert.deepEqual(unreadable, []);
  });

  it('[PCST4] a value from above is never a stored form: a `sealed:` text is sealed and reads back as itself; one stored as is (not of the envelope shape) is returned as stored', () => {
    const stored = sealStrings({ a: 'sealed:00000000.x', b: 'sealed:hello' }, seal);
    assert.notEqual(stored.a, 'sealed:00000000.x');
    assert.deepEqual(openStrings(stored, open).value, { a: 'sealed:00000000.x', b: 'sealed:hello' });
    // A legacy text never sealed: not of the envelope shape, left as it is.
    const legacy = openStrings({ b: 'sealed:hello' }, () => { throw new Error('never called'); });
    assert.deepEqual(legacy, { value: { b: 'sealed:hello' }, unreadable: [] });
  });

  it('[PCST5] an envelope that does not open (tampered, another context, another key) reads null and lists its path, never its value; nothing throws', () => {
    const stored = sealStrings({ d: { e: 'https://tok@peer.example.com/' }, l: ['https://x@y.example/'] }, seal);
    const tampered = { ...stored, d: { e: stored.d.e.slice(0, -4) + 'AAAA' } };
    let r = openStrings(tampered, open);
    assert.equal(r.value.d.e, null);
    assert.equal(r.value.l[0], 'https://x@y.example/');
    assert.deepEqual(r.unreadable, ['d.e']);
    r = openStrings(stored, (s) => tp.openSecret('test-context:u2', s));
    assert.deepEqual(r.unreadable, ['d.e', 'l[0]']);
    r = openStrings(stored, (s) => other.openSecret(ctx, s));
    assert.deepEqual(r.value, { d: { e: null }, l: [null] });
    assert.notInclude(JSON.stringify(r.unreadable), 'tok');
  });

  it('[PCST6] deeper than MAX_DEPTH a value is left as it is; a `__proto__` key stays data', () => {
    let deep = 'https://tok@peer.example.com/';
    for (let i = 0; i < MAX_DEPTH + 2; i++) deep = { x: deep };
    const stored = sealStrings(deep, seal);
    assert.include(JSON.stringify(stored), 'tok@', 'left as given past the limit');
    const proto = JSON.parse('{"__proto__": {"u": "https://tok@peer.example.com/"}}');
    const sealedProto = sealStrings(proto, seal);
    assert.isTrue(Object.prototype.hasOwnProperty.call(sealedProto, '__proto__'));
    assert.match(Object.getOwnPropertyDescriptor(sealedProto, '__proto__').value.u, /^sealed:/);
    assert.equal({}.u, undefined, 'no prototype pollution');
  });

  it('[CRST] takeUrlUserinfo removes exactly what withoutUrlUserinfo removes, and lists it', function () {
    for (const [text, users] of [
      ['plain', []], ['bob@example.com', []], ['https://h.example/', []],
      ['https://t1@h.example/x', ['t1']], ['https://u:p@h.example/', ['u:p']], ['https:\\\\t1@h.example', ['t1']],
      ['a https://t1@h/ b https://t2@k/', ['t1', 't2']],
      ['https://t1@h.example/?n=https%3A%2F%2Ft2%40k.example%2F', ['t1', 't2']],
      ['100% https%3a%2f%2ft1%40h.example%2f', ['t1']], ['https://t%201@h.example/', ['t 1']]
    ]) {
      const { value, taken } = takeUrlUserinfo(text);
      assert.strictEqual(value, withoutUrlUserinfo(text), text);
      assert.deepStrictEqual(taken.map((t) => t.userinfo), users, text);
      assert.strictEqual(value !== text, users.length > 0, text);
    }
    assert.deepStrictEqual(takeUrlUserinfo('see https://t1@h.example/x y').taken, [{ userinfo: 't1', url: 'https://h.example/x', whole: false }]);
    assert.deepStrictEqual(takeUrlUserinfo('https://t1@h.example/x').taken, [{ userinfo: 't1', url: 'https://h.example/x', whole: true }]);
    // Long hostile text: both stay linear.
    const long = 'a://b@'.repeat(50000);
    const started = Date.now();
    assert.strictEqual(takeUrlUserinfo(long).value, withoutUrlUserinfo(long));
    assert.ok(Date.now() - started < 5000);
  });
});
