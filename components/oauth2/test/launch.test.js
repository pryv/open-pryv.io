/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [OLNU] OAuth2: the launch context of an authorization, unit level: the
 * sealed block, the subject binding, the `verifyLaunch` contract, the burn,
 * and the launch handed to the grammar.
 */

import assert from 'node:assert/strict';
import * as extension from '../src/extension.ts';
import * as scopeGrammar from '../src/scopeGrammar.ts';
import * as storage from '../src/storage.ts';
import {
  sealLaunch, openLaunch, launchAad, subjectDigest, subjectBindingMatches, launchIdOf,
  MAX_LAUNCH_CONTEXT_BYTES, MAX_LAUNCH_LIFETIME_SECONDS,
} from '../src/launchState.ts';

const STATE_KEY = 'launch-state-key-0123456789abcdef';
const CLIENT = {
  clientId: 'launch-app',
  kind: 'registry',
  redirectUris: ['https://app.example.com/redirect'],
  scope: ['read/a', 'read/b'],
  grantTypes: ['authorization_code'],
  tokenEndpointAuthMethod: 'none',
  subjectType: 'public',
  updatedAt: 1,
};
const NOW = 1_800_000_000;

/** Run `fn` with console.error muted (contract errors are logged). */
async function quiet (fn) {
  const orig = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = orig;
  }
}

describe('[OLNU] OAuth2: launch context (unit)', () => {
  afterEach(() => {
    extension._resetForTests();
    scopeGrammar._resetForTests();
  });

  it('[OLNU1] a sealed block opens with the same key and authorization only; another one, or a flipped byte, does not', () => {
    const block = { context: { patient: 'p-1' }, burnId: 'b-1', exp: NOW + 60, display: { en: 'Patient P' } };
    const aad = launchAad('launch-app', 'c'.repeat(43));
    const enc = sealLaunch(STATE_KEY, aad, block);
    assert.ok(!enc.includes('p-1') && !Buffer.from(enc, 'base64url').toString('latin1').includes('p-1'), 'sealed, not in clear');
    assert.deepEqual(openLaunch(STATE_KEY, aad, enc), block);
    assert.equal(openLaunch(STATE_KEY, launchAad('launch-app', 'd'.repeat(43)), enc), null);
    assert.equal(openLaunch(STATE_KEY, launchAad('other-app', 'c'.repeat(43)), enc), null);
    assert.equal(openLaunch('another-state-key-0123456789abcdef', aad, enc), null);
    const raw = Buffer.from(enc, 'base64url');
    raw[raw.length - 20] ^= 1;
    assert.equal(openLaunch(STATE_KEY, aad, raw.toString('base64url')), null);
    assert.equal(openLaunch(STATE_KEY, aad, ''), null);
    assert.equal(openLaunch(STATE_KEY, aad, 'AAAA'), null);
    assert.equal(openLaunch(STATE_KEY, aad, undefined), null);
  });

  it('[GCMT2] the tag is the last 16 bytes; a block cut by 4, 8 or 12 bytes (its tag read shifted) does not open', () => {
    const block = { context: { patient: 'p-1' }, burnId: 'b-1', exp: NOW + 60 };
    const aad = launchAad('launch-app', 'c'.repeat(43));
    const raw = Buffer.from(sealLaunch(STATE_KEY, aad, block), 'base64url');
    assert.equal(raw.length, 12 + Buffer.byteLength(JSON.stringify(block)) + 16, 'iv | ciphertext | 16-byte tag');
    for (const cut of [4, 8, 12]) {
      assert.equal(openLaunch(STATE_KEY, aad, raw.subarray(0, raw.length - cut).toString('base64url')), null, cut + ' tag bytes cut');
    }
  });

  it('[OLNU2] the subject binding matches the right account only', async () => {
    const salt = 's'.repeat(16);
    const binding = { salt, digest: subjectDigest(salt, 'user-1') };
    assert.match(binding.digest, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(await subjectBindingMatches(binding, 'user-1'), true);
    assert.equal(await subjectBindingMatches(binding, 'user-2'), false);
    assert.equal(await subjectBindingMatches({ salt, digest: binding.digest.slice(1) }, 'user-1'), false, 'length mismatch');
    assert.equal(await subjectBindingMatches({ salt: 't'.repeat(16), digest: binding.digest }, 'user-1'), false);
    assert.equal(await subjectBindingMatches(undefined, 'anyone'), true, 'no binding: any account');
    assert.match(launchIdOf('b-1'), /^[0-9a-f]{16}$/);
  });

  it('[OLNU7] a binding by account name matches when the resolver answers the signed-in account only', async () => {
    const names = { alice: 'user-1', 'r-abcdefgh': 'user-1', bob: 'user-2' };
    const asked = [];
    const resolver = async (name) => { asked.push(name); return names[name] ?? null; };
    assert.equal(await subjectBindingMatches({ account: 'alice' }, 'user-1', resolver), true);
    assert.equal(await subjectBindingMatches({ account: 'ALICE' }, 'user-1', resolver), true, 'any letter case');
    assert.equal(await subjectBindingMatches({ account: 'r-abcdefgh' }, 'user-1', resolver), true, 'an alias');
    assert.equal(await subjectBindingMatches({ account: 'bob' }, 'user-1', resolver), false, 'another account');
    assert.equal(await subjectBindingMatches({ account: 'nobody' }, 'user-1', resolver), false, 'unknown name');
    assert.ok(asked.every((n) => n === n.toLowerCase()), 'the resolver is asked lowercased names');
    await assert.rejects(subjectBindingMatches({ account: 'alice' }, 'user-1', async () => { throw new Error('index down'); }), /index down/,
      'a resolver that fails is never a pass');
    await assert.rejects(subjectBindingMatches({ account: 'alice' }, 'user-1'), /no account-name resolver/, 'no resolver: fails closed');
    await assert.rejects(subjectBindingMatches({ account: 'alice' }, 'user-1', null), /no account-name resolver/);
  });

  describe('[OLNU3] the verifyLaunch contract', () => {
    let answer;
    beforeEach(() => {
      extension.setExtension({
        apiVersion: 1,
        name: 'toy-launch',
        scopeGrammar: { parse: () => ({ ok: false, description: 'n/a' }), echo: () => [] },
        verifyLaunch: () => answer,
      });
    });
    const run = () => quiet(() => extension.runVerifyLaunch({ launch: 'L', client: CLIENT, issuer: 'https://core.example.com' }, NOW));
    const valid = () => ({ ok: true, context: { a: 1 }, burnId: 'b', exp: NOW + 60 });

    it('a valid answer is kept (members outside the contract dropped) and frozen; a refusal keeps its description', async () => {
      answer = { ...valid(), subjectBinding: { salt: 's'.repeat(16), digest: 'd'.repeat(43) }, reach: { id: 'r_1-x', extra: 1 }, display: { en: 'x' }, other: 1 };
      const r = await run();
      assert.equal(r.ok, true);
      assert.deepEqual(r.launch, {
        context: { a: 1 }, burnId: 'b', exp: NOW + 60, subjectBinding: { salt: 's'.repeat(16), digest: 'd'.repeat(43) }, reach: { id: 'r_1-x' }, display: { en: 'x' },
      });
      assert.ok(Object.isFrozen(r.launch) && Object.isFrozen(r.launch.context));
      answer = { ok: false, description: 'no such launch' };
      assert.deepEqual(await run(), { ok: false, description: 'no such launch' });
    });

    it('every bound is a contract error, never a truncation', async () => {
      const cases = [
        ['not an object', 'nope'],
        ['ok missing', { context: 1, burnId: 'b', exp: NOW + 60 }],
        ['refusal without description', { ok: false }],
        ['no context', { ok: true, burnId: 'b', exp: NOW + 60 }],
        ['context too large', { ...valid(), context: 'x'.repeat(MAX_LAUNCH_CONTEXT_BYTES) }],
        ['context not JSON', { ...valid(), context: { n: 10n } }],
        ['empty burnId', { ...valid(), burnId: '' }],
        ['burnId too long', { ...valid(), burnId: 'b'.repeat(257) }],
        ['exp past', { ...valid(), exp: NOW }],
        ['exp too far', { ...valid(), exp: NOW + MAX_LAUNCH_LIFETIME_SECONDS + 1 }],
        ['exp not an integer', { ...valid(), exp: NOW + 60.5 }],
        ['salt too short', { ...valid(), subjectBinding: { salt: 's'.repeat(15), digest: 'd'.repeat(43) } }],
        ['digest malformed', { ...valid(), subjectBinding: { salt: 's'.repeat(16), digest: 'd'.repeat(42) + '=' } }],
        ['reach shape', { ...valid(), reach: { id: 'a b' } }],
        ['reach too long', { ...valid(), reach: { id: 'r'.repeat(129) } }],
        ['display not an object', { ...valid(), display: ['en'] }],
        ['display too many languages', { ...valid(), display: Object.fromEntries('abcdefghi'.split('').map((l) => [l, 'x'])) }],
        ['display text too long', { ...valid(), display: { en: 'x'.repeat(301) } }],
        ['whole answer too large', { ...valid(), context: 'x'.repeat(2000), burnId: 'b'.repeat(256), display: Object.fromEntries('abcdefgh'.split('').map((l) => [l, 'y'.repeat(300)])) }],
      ];
      for (const [name, a] of cases) {
        answer = a;
        await assert.rejects(run(), /out of contract/, name);
      }
      // At the bounds exactly: accepted.
      answer = { ...valid(), exp: NOW + MAX_LAUNCH_LIFETIME_SECONDS, burnId: 'b'.repeat(256), reach: { id: 'r'.repeat(128) } };
      assert.equal((await run()).ok, true);
    });

    it('[OLNU8] a binding by account name: one form only, its name bounded; kept lowercased', async () => {
      const cases = [
        ['both forms', { ...valid(), subjectBinding: { account: 'alice', salt: 's'.repeat(16), digest: 'd'.repeat(43) } }],
        ['account and salt', { ...valid(), subjectBinding: { account: 'alice', salt: 's'.repeat(16) } }],
        ['empty account', { ...valid(), subjectBinding: { account: '' } }],
        ['account too long', { ...valid(), subjectBinding: { account: 'a'.repeat(101) } }],
        ['account out of set', { ...valid(), subjectBinding: { account: 'alice.example' } }],
        ['account underscore', { ...valid(), subjectBinding: { account: 'al_ice' } }],
        ['account not a string', { ...valid(), subjectBinding: { account: 42 } }],
        ['neither form complete', { ...valid(), subjectBinding: { salt: 's'.repeat(16) } }],
        ['empty binding', { ...valid(), subjectBinding: {} }],
      ];
      for (const [name, a] of cases) {
        answer = a;
        await assert.rejects(run(), /out of contract/, name);
      }
      answer = { ...valid(), subjectBinding: { account: 'Alice-01', extra: 1 } };
      const r = await run();
      assert.equal(r.ok, true);
      assert.deepEqual(r.launch.subjectBinding, { account: 'alice-01' });
      answer = { ...valid(), subjectBinding: { account: 'a'.repeat(100) } };
      assert.equal((await run()).ok, true, 'at the bound exactly');
    });
  });

  it('[OLNU4] a hook that throws or does not settle in time fails closed; without the hook nothing is verified', async () => {
    let hook = () => { throw new Error('boom'); };
    extension.setExtension({
      apiVersion: 1,
      name: 'toy-launch',
      scopeGrammar: { parse: () => ({ ok: false, description: 'n/a' }), echo: () => [] },
      verifyLaunch: (ctx) => hook(ctx),
    }, { hookTimeoutMs: 50 });
    assert.equal(extension.hasVerifyLaunch(), true);
    const run = () => quiet(() => extension.runVerifyLaunch({ launch: 'L', client: CLIENT, issuer: 'https://i' }));
    await assert.rejects(run(), /verifyLaunch failed/);
    hook = () => new Promise(() => {});
    await assert.rejects(run(), /verifyLaunch failed/);
    hook = async (ctx) => ({ ok: true, context: ctx.launch, burnId: 'b', exp: Math.floor(Date.now() / 1000) + 60 });
    assert.equal((await run()).launch.context, 'L');
    // A hook that is not a function is refused at install.
    assert.throws(() => extension.validateExtension({
      apiVersion: 1, name: 'x', scopeGrammar: { parse () {}, echo () {} }, verifyLaunch: 'yes',
    }), /verifyLaunch must be a function/);
    extension._resetForTests();
    assert.equal(extension.hasVerifyLaunch(), false);
  });

  it('[OLNU5] the burn is first writer wins, in its own keyspace, and expires', async () => {
    const state = new Map();
    const platform = {
      async setAccessStateIfAbsent (k, v, exp) {
        const e = state.get(k);
        if (e != null && e.expiresAt > Date.now()) return false;
        state.set(k, { value: v, expiresAt: exp });
        return true;
      },
      async getAccessState (k) {
        const e = state.get(k);
        return e == null || e.expiresAt <= Date.now() ? null : e;
      },
    };
    assert.equal(await storage.isLaunchUsed(platform, 'burn-1'), false);
    const [a, b] = await Promise.all([
      storage.markLaunchUsed(platform, 'burn-1', Date.now() + 60_000),
      storage.markLaunchUsed(platform, 'burn-1', Date.now() + 60_000),
    ]);
    assert.deepEqual([a, b].sort(), [false, true]);
    assert.equal(await storage.isLaunchUsed(platform, 'burn-1'), true);
    const keys = [...state.keys()];
    assert.equal(keys.length, 1);
    assert.match(keys[0], /^oauth-launch-used\/[0-9a-f]{64}$/, 'own keyspace, the id hashed');
    assert.ok(!keys[0].includes('burn-1'));
    // Expired: usable again (the launch itself is refused by its own expiry first).
    await storage.markLaunchUsed(platform, 'burn-2', Date.now() - 1);
    assert.equal(await storage.isLaunchUsed(platform, 'burn-2'), false);
  });

  it('[OLNU6] parse (request only) and echo get the launch, frozen; the echo\'s parse cache tells two launches apart', () => {
    const seen = { parse: [], echo: [] };
    extension.setExtension({
      apiVersion: 1,
      name: 'toy-launch',
      scopeGrammar: {
        parse (scopeString, ctx) {
          seen.parse.push({ purpose: ctx.purpose, launch: ctx.launch, frozen: ctx.launch == null || Object.isFrozen(ctx.launch.context) });
          const tokens = [...new Set(scopeString.split(/\s+/).filter((t) => t !== ''))];
          return { ok: true, tokens, offer: { permissions: tokens.map((t) => ({ streamId: t.slice(5), level: 'read' })) } };
        },
        echo (ctx) {
          seen.echo.push(ctx.launch);
          return ctx.requestedTokens;
        },
      },
    });
    const launchA = { context: { p: 'A' }, reach: { id: 'ra' } };
    const launchB = { context: { p: 'B' } };
    const r = scopeGrammar.resolveRequestedScope(CLIENT, 'read/a', { launch: launchA });
    assert.equal(r.ok, true, r.description);
    const request = seen.parse.find((p) => p.purpose === 'request');
    const max = seen.parse.find((p) => p.purpose === 'max');
    assert.deepEqual(request.launch, launchA);
    assert.equal(request.frozen, true);
    assert.equal(max.launch, undefined, 'the maximum set is parsed without a launch');
    // Without a launch, no `launch` member at all.
    seen.parse.length = 0;
    scopeGrammar.resolveRequestedScope(CLIENT, 'read/b');
    assert.ok(seen.parse.every((p) => p.launch === undefined));

    const permissions = [{ streamId: 'a', level: 'read' }];
    seen.parse.length = 0;
    scopeGrammar.grantedScopeTokens(CLIENT, [], ['read/a'], permissions, { launch: launchA });
    scopeGrammar.grantedScopeTokens(CLIENT, [], ['read/a'], permissions, { launch: launchB });
    scopeGrammar.grantedScopeTokens(CLIENT, [], ['read/a'], permissions, { launch: launchA });
    assert.deepEqual(seen.echo.slice(-3), [launchA, launchB, launchA]);
    assert.deepEqual(seen.parse.map((p) => p.launch), [launchA, launchB], 'one re-parse per launch, the repeat cached');
    scopeGrammar.grantedScopeTokens(CLIENT, [], ['read/a'], permissions);
    assert.equal(seen.echo.at(-1), undefined);
    assert.equal(seen.parse.at(-1).launch, undefined);
  });
});
