/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for TokenStore.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const TokenStore = require('../../src/bootstrap/TokenStore.ts').default;

describe('[TOKENSTORE] TokenStore', () => {
  let tmpDir;
  let storePath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-tokenstore-'));
    storePath = path.join(tmpDir, 'tokens.json');
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('[TKLK] cross-process lock', () => {
    it('[TKLK1] a write waits for the lock another process holds, and throws past lockTimeoutMs', () => {
      const s = new TokenStore({ path: storePath, lockTimeoutMs: 200 });
      const { token } = s.mint({ coreId: 'core-b' });
      // another process holds the lock (a fresh lock file)
      fs.writeFileSync(storePath + '.lock', '');
      const t0 = Date.now();
      assert.throws(() => s.consume(token), /held by another process/);
      assert.ok(Date.now() - t0 >= 150, 'it waited for the lock');
      assert.equal(s.verify(token).ok, true, 'not consumed');
      fs.unlinkSync(storePath + '.lock');
      assert.equal(s.consume(token).ok, true);
      assert.equal(fs.existsSync(storePath + '.lock'), false, 'the lock is released');
    });

    it('[TKLK2] a lock left by a holder that died is broken after staleLockMs', () => {
      const s = new TokenStore({ path: storePath, lockTimeoutMs: 200, staleLockMs: 1000 });
      const { token } = s.mint({ coreId: 'core-b' });
      fs.writeFileSync(storePath + '.lock', '');
      const past = (Date.now() - 5000) / 1000;
      fs.utimesSync(storePath + '.lock', past, past);
      assert.equal(s.consume(token).ok, true);
    });

    it('[TKLK3] one token acked by several processes at once is consumed once', async () => {
      const { spawn } = require('node:child_process');
      const s = new TokenStore({ path: storePath });
      const { token } = s.mint({ coreId: 'core-b' });
      const modulePath = require.resolve('../../src/bootstrap/TokenStore.ts');
      const startAt = Date.now() + 700;
      const script = `const TokenStore = require(${JSON.stringify(modulePath)}).default;
const s = new TokenStore({ path: ${JSON.stringify(storePath)} });
while (Date.now() < ${startAt}) {}
process.stdout.write(JSON.stringify(s.consume(${JSON.stringify(token)})));`;
      const results = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('error', reject);
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
      })));
      assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    }).timeout(20000);

    // Mutations caught: consume without the lock, or its read outside the lock
    // (the child answers before the release, on the store it read before the
    // holder's write). [TKLK3] passes on both.
    it('[TKLK4] a consume in another process waits for the holder of the lock and reads what it wrote', async () => {
      const { spawn } = require('node:child_process');
      const s = new TokenStore({ path: storePath });
      const { token } = s.mint({ coreId: 'core-b' });
      const modulePath = require.resolve('../../src/bootstrap/TokenStore.ts');
      const script = `const TokenStore = require(${JSON.stringify(modulePath)}).default;
const s = new TokenStore({ path: ${JSON.stringify(storePath)} });
process.stdout.write('ready\\n');
const result = s.consume(${JSON.stringify(token)});
process.stdout.write(JSON.stringify({ result, at: Date.now() }) + '\\n');`;
      // this process holds the lock, by hand
      fs.writeFileSync(storePath + '.lock', '');
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      const ready = new Promise((resolve) => child.stdout.on('data', (d) => { out += d; if (out.includes('ready\n')) resolve(); }));
      child.stderr.on('data', (d) => { err += d; });
      const closed = new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => code === 0 ? resolve() : reject(new Error(err)));
      });
      await ready;
      await new Promise((resolve) => setTimeout(resolve, 300));
      // the holder consumes the token, then releases the lock
      const stored = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      for (const entry of Object.values(stored.tokens)) entry.consumedAt = Date.now();
      fs.writeFileSync(storePath, JSON.stringify(stored));
      const releasedAt = Date.now();
      fs.unlinkSync(storePath + '.lock');
      await closed;
      const answer = JSON.parse(out.split('\n')[1]);
      assert.ok(answer.at >= releasedAt, 'answered after the release');
      assert.deepEqual(answer.result, { ok: false, reason: 'already-consumed' });
    }).timeout(20000);
  });

  describe('mint()', () => {
    it('returns a token and persists hashed entry', () => {
      const s = new TokenStore({ path: storePath });
      const { token, coreId, issuedAt, expiresAt } = s.mint({ coreId: 'core-b' });
      assert(token.length >= 32, 'token should be non-trivial');
      assert.equal(coreId, 'core-b');
      assert(expiresAt > issuedAt);
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      assert.equal(raw.version, 1);
      // File should NOT contain the raw token string
      const fileStr = JSON.stringify(raw);
      assert(!fileStr.includes(token), 'raw token must not be persisted');
      // File should contain exactly one entry for core-b
      const entries = Object.values(raw.tokens);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].coreId, 'core-b');
    });

    it('uses a 24h TTL by default', () => {
      const s = new TokenStore({ path: storePath });
      const now = 1_700_000_000_000;
      const { expiresAt } = s.mint({ coreId: 'c', now });
      assert.equal(expiresAt - now, 24 * 60 * 60 * 1000);
    });

    it('respects a custom ttlMs', () => {
      const s = new TokenStore({ path: storePath });
      const now = 1_700_000_000_000;
      const { expiresAt } = s.mint({ coreId: 'c', ttlMs: 5000, now });
      assert.equal(expiresAt - now, 5000);
    });

    it('rejects missing coreId', () => {
      const s = new TokenStore({ path: storePath });
      assert.throws(() => s.mint({}), /coreId/);
    });

    it('rejects non-positive ttlMs', () => {
      const s = new TokenStore({ path: storePath });
      assert.throws(() => s.mint({ coreId: 'c', ttlMs: 0 }), /ttlMs/);
      assert.throws(() => s.mint({ coreId: 'c', ttlMs: -1 }), /ttlMs/);
    });

    it('writes with 0600 permissions', () => {
      const s = new TokenStore({ path: storePath });
      s.mint({ coreId: 'c' });
      const mode = fs.statSync(storePath).mode & 0o777;
      assert.equal(mode, 0o600);
    });
  });

  describe('verify()', () => {
    it('returns ok:true for a fresh token', () => {
      const s = new TokenStore({ path: storePath });
      const { token } = s.mint({ coreId: 'core-b' });
      assert.deepEqual(s.verify(token), { ok: true, coreId: 'core-b' });
    });

    it('rejects unknown token', () => {
      const s = new TokenStore({ path: storePath });
      s.mint({ coreId: 'core-b' });
      const res = s.verify('totally-not-a-real-token');
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'unknown');
    });

    it('rejects empty or non-string', () => {
      const s = new TokenStore({ path: storePath });
      assert.equal(s.verify('').ok, false);
      assert.equal(s.verify(null).ok, false);
      assert.equal(s.verify(42).ok, false);
    });

    it('rejects expired token', () => {
      const s = new TokenStore({ path: storePath });
      const now = 1_000;
      const { token } = s.mint({ coreId: 'c', ttlMs: 100, now });
      const res = s.verify(token, { now: now + 101 });
      assert.deepEqual(res, { ok: false, reason: 'expired' });
    });

    it('does not consume the token (repeat verify stays ok)', () => {
      const s = new TokenStore({ path: storePath });
      const { token } = s.mint({ coreId: 'c' });
      assert.equal(s.verify(token).ok, true);
      assert.equal(s.verify(token).ok, true);
    });
  });

  describe('consume()', () => {
    it('returns ok:true on first use', () => {
      const s = new TokenStore({ path: storePath });
      const { token } = s.mint({ coreId: 'core-b' });
      assert.deepEqual(s.consume(token, { consumerIp: '1.2.3.4' }), { ok: true, coreId: 'core-b' });
    });

    it('rejects second use of the same token', () => {
      const s = new TokenStore({ path: storePath });
      const { token } = s.mint({ coreId: 'core-b' });
      s.consume(token);
      const res = s.consume(token);
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'already-consumed');
    });

    it('verify() also rejects after consume()', () => {
      const s = new TokenStore({ path: storePath });
      const { token } = s.mint({ coreId: 'c' });
      s.consume(token);
      assert.equal(s.verify(token).ok, false);
    });

    it('persists consumedAt and consumerIp', () => {
      const s = new TokenStore({ path: storePath });
      const { token } = s.mint({ coreId: 'c' });
      const now = 123456;
      s.consume(token, { consumerIp: '9.9.9.9', now });
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      const entry = Object.values(raw.tokens)[0];
      assert.equal(entry.consumedAt, now);
      assert.equal(entry.consumerIp, '9.9.9.9');
    });

    it('rejects expired token even on first consume', () => {
      const s = new TokenStore({ path: storePath });
      const now = 1000;
      const { token } = s.mint({ coreId: 'c', ttlMs: 100, now });
      const res = s.consume(token, { now: now + 200 });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'expired');
    });
  });

  describe('listActive() and revokeByCoreId()', () => {
    it('listActive excludes consumed and expired tokens', () => {
      const s = new TokenStore({ path: storePath });
      const now = 1000;
      const { token: activeTok } = s.mint({ coreId: 'a', ttlMs: 10_000, now });
      const { token: expiredTok } = s.mint({ coreId: 'b', ttlMs: 100, now });
      const { token: consumedTok } = s.mint({ coreId: 'c', ttlMs: 10_000, now });
      s.consume(consumedTok, { now });
      const active = s.listActive({ now: now + 500 });
      assert.equal(active.length, 1);
      assert.equal(active[0].coreId, 'a');
      // Spot-check that raw tokens are never returned
      const activeSerialized = JSON.stringify(active);
      assert(!activeSerialized.includes(activeTok));
      assert(!activeSerialized.includes(expiredTok));
      assert(!activeSerialized.includes(consumedTok));
    });

    it('revokeByCoreId removes all active tokens for a coreId', () => {
      const s = new TokenStore({ path: storePath });
      s.mint({ coreId: 'a' });
      s.mint({ coreId: 'a' });
      s.mint({ coreId: 'b' });
      const count = s.revokeByCoreId('a');
      assert.equal(count, 2);
      const remaining = s.listActive();
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].coreId, 'b');
    });

    it('revokeByCoreId does not remove already-consumed entries', () => {
      const s = new TokenStore({ path: storePath });
      const { token } = s.mint({ coreId: 'a' });
      s.consume(token);
      const count = s.revokeByCoreId('a');
      assert.equal(count, 0);
      // Consumed entry still present in the file (for audit)
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      assert.equal(Object.keys(raw.tokens).length, 1);
    });

    it('revokeByCoreId throws when coreId missing', () => {
      const s = new TokenStore({ path: storePath });
      assert.throws(() => s.revokeByCoreId(), /coreId/);
    });
  });

  describe('purge()', () => {
    it('drops entries older than retainMs past their expiry / consumption', () => {
      const s = new TokenStore({ path: storePath });
      const now = 10_000;
      s.mint({ coreId: 'a', ttlMs: 100, now });
      const { token: oldConsumed } = s.mint({ coreId: 'b', ttlMs: 10_000, now });
      s.consume(oldConsumed, { now });
      s.mint({ coreId: 'c', ttlMs: 1_000_000, now });
      const retainMs = 500;
      const removed = s.purge({ retainMs, now: now + 10_000 });
      assert.equal(removed, 2);
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      const entries = Object.values(raw.tokens);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].coreId, 'c');
    });

    it('returns 0 when nothing to remove', () => {
      const s = new TokenStore({ path: storePath });
      s.mint({ coreId: 'a' });
      assert.equal(s.purge(), 0);
    });
  });

  describe('persistence across instances', () => {
    it('two TokenStore instances see the same minted token', () => {
      const s1 = new TokenStore({ path: storePath });
      const { token } = s1.mint({ coreId: 'core-b' });
      const s2 = new TokenStore({ path: storePath });
      assert.equal(s2.verify(token).ok, true);
    });

    it('handles an empty / non-existent storage file', () => {
      const s = new TokenStore({ path: storePath });
      assert.equal(s.verify('anything').ok, false);
      assert.deepEqual(s.listActive(), []);
      assert.equal(s.purge(), 0);
    });

    it('rejects a malformed JSON file', () => {
      fs.writeFileSync(storePath, 'not json');
      const s = new TokenStore({ path: storePath });
      assert.throws(() => s.listActive(), /cannot parse/);
    });

    it('rejects an unsupported version', () => {
      fs.writeFileSync(storePath, JSON.stringify({ version: 99, tokens: {} }));
      const s = new TokenStore({ path: storePath });
      assert.throws(() => s.listActive(), /unsupported version 99/);
    });

    it('[TKSL1] refuses to write through an entry already at its temp path', () => {
      const target = path.join(tmpDir, 'target.key');
      fs.writeFileSync(target, 'precious');
      const now = 1700000000000;
      const realNow = Date.now;
      Date.now = () => now;
      try {
        fs.symlinkSync(target, storePath + '.tmp-' + process.pid + '-' + now);
        const s = new TokenStore({ path: storePath });
        assert.throws(() => s.mint({ coreId: 'core-b', now }), { code: 'EEXIST' });
      } finally {
        Date.now = realNow;
      }
      assert.equal(fs.readFileSync(target, 'utf8'), 'precious');
      assert.equal(fs.existsSync(storePath), false);
    });
  });

  describe('[TKJN] join entries (join by certificate request)', () => {
    const JoinGrant = require('../../src/bootstrap/JoinGrant.ts');
    const HASH_A = 'a'.repeat(64);
    const HASH_B = 'b'.repeat(64);
    const NOW = 1_800_000_000_000;

    it('[TKJN1] mintJoin stores the derived keys and the names under id:<tokenId>, never the token nor its secret; 0600', () => {
      const s = new TokenStore({ path: storePath });
      const minted = s.mintJoin({ coreId: 'core-b', san: { ip: '10.0.0.7', hostname: 'core-b.ex.com' }, now: NOW });
      const { tokenId, secret } = JoinGrant.parseJoinToken(minted.token);
      assert.equal(minted.tokenId, tokenId);
      assert.equal(minted.expiresAt - NOW, 24 * 60 * 60 * 1000);
      const raw = fs.readFileSync(storePath, 'utf8');
      assert.ok(!raw.includes(secret) && !raw.includes(minted.token), 'no secret on disk');
      assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);
      const entry = JSON.parse(raw).tokens['id:' + tokenId];
      const keys = JoinGrant.deriveTokenKeys(tokenId, secret);
      assert.equal(entry.macKey, keys.macKey.toString('base64'));
      assert.equal(entry.sealKey, keys.sealKey.toString('base64'));
      assert.deepEqual(entry.san, { ip: '10.0.0.7', hostname: 'core-b.ex.com' });
      assert.deepEqual(s.getJoin(tokenId), entry);
      assert.equal(s.getJoin('x'), null);
      assert.equal(s.getJoin(JoinGrant.newJoinToken().tokenId), null);
      // The hash path (ack) never matches a join token.
      assert.deepEqual(s.verify(minted.token), { ok: false, reason: 'unknown' });
    });

    it('[TKJN2] consumeJoin: once per token; the same request again within 10 minutes, 4 answers at most; another request refused; expired refused', () => {
      const s = new TokenStore({ path: storePath });
      const { tokenId } = s.mintJoin({ coreId: 'core-b', now: NOW });
      assert.deepEqual(s.consumeJoin(tokenId, { requestHash: HASH_A, consumerIp: '1.2.3.4', now: NOW + 1 }), { ok: true, replay: false });
      const entry = s.getJoin(tokenId);
      assert.equal(entry.consumedAt, NOW + 1);
      assert.equal(entry.consumerIp, '1.2.3.4');
      assert.equal(entry.requestHash, HASH_A);
      assert.deepEqual(s.consumeJoin(tokenId, { requestHash: HASH_B, now: NOW + 2 }), { ok: false, reason: 'already-consumed' });
      for (let i = 2; i <= 4; i++) assert.deepEqual(s.consumeJoin(tokenId, { requestHash: HASH_A, now: NOW + i }), { ok: true, replay: true });
      assert.deepEqual(s.consumeJoin(tokenId, { requestHash: HASH_A, now: NOW + 5 }), { ok: false, reason: 'answer-limit' });

      const late = s.mintJoin({ coreId: 'core-b', now: NOW });
      s.consumeJoin(late.tokenId, { requestHash: HASH_A, now: NOW });
      assert.deepEqual(s.consumeJoin(late.tokenId, { requestHash: HASH_A, now: NOW + 10 * 60 * 1000 + 1 }), { ok: false, reason: 'already-consumed' });

      const expired = s.mintJoin({ coreId: 'core-b', ttlMs: 10, now: NOW });
      assert.deepEqual(s.consumeJoin(expired.tokenId, { requestHash: HASH_A, now: NOW + 10 }), { ok: false, reason: 'expired' });
      assert.deepEqual(s.consumeJoin(JoinGrant.newJoinToken().tokenId, { requestHash: HASH_A }), { ok: false, reason: 'unknown' });
    });

    it('[TKJN3] releaseJoin gives a use back for the same request only', () => {
      const s = new TokenStore({ path: storePath });
      const { tokenId } = s.mintJoin({ coreId: 'core-b', now: NOW });
      s.consumeJoin(tokenId, { requestHash: HASH_A, consumerIp: '1.2.3.4', now: NOW });
      assert.equal(s.releaseJoin(tokenId, { requestHash: HASH_B, replay: false }), false);
      s.consumeJoin(tokenId, { requestHash: HASH_A, now: NOW });
      assert.equal(s.releaseJoin(tokenId, { requestHash: HASH_A, replay: true }), true);
      assert.equal(s.getJoin(tokenId).answers, 1);
      assert.equal(s.releaseJoin(tokenId, { requestHash: HASH_A, replay: false }), true);
      const entry = s.getJoin(tokenId);
      assert.deepEqual([entry.consumedAt, entry.consumerIp, entry.requestHash, entry.answers], [null, null, null, 0]);
      assert.deepEqual(s.consumeJoin(tokenId, { requestHash: HASH_B, now: NOW }), { ok: true, replay: false }, 'usable by any request again');

      // A first use, then a replay of it counted by another worker (maybe answered), then the first use given back: the token stays used.
      const raced = s.mintJoin({ coreId: 'core-b', now: NOW });
      assert.deepEqual(s.consumeJoin(raced.tokenId, { requestHash: HASH_A, consumerIp: '1.2.3.4', now: NOW }), { ok: true, replay: false });
      assert.deepEqual(s.consumeJoin(raced.tokenId, { requestHash: HASH_A, now: NOW + 1 }), { ok: true, replay: true });
      assert.equal(s.releaseJoin(raced.tokenId, { requestHash: HASH_A, replay: false }), true);
      const kept = s.getJoin(raced.tokenId);
      assert.deepEqual([kept.consumedAt, kept.requestHash, kept.answers], [NOW, HASH_A, 1], 'still used by that request');
      assert.deepEqual(s.consumeJoin(raced.tokenId, { requestHash: HASH_B, now: NOW + 2 }), { ok: false, reason: 'already-consumed' });
    });

    it('[TKJN4] revoke-token removes an unused join entry; listActive and purge see join entries', () => {
      const s = new TokenStore({ path: storePath });
      const used = s.mintJoin({ coreId: 'core-b', now: NOW });
      s.mintJoin({ coreId: 'core-b', now: NOW });
      s.consumeJoin(used.tokenId, { requestHash: HASH_A, now: NOW });
      assert.equal(s.listActive({ now: NOW }).length, 1);
      assert.equal(s.revokeByCoreId('core-b'), 1);
      assert.equal(s.listActive({ now: NOW }).length, 0);
      assert.ok(s.getJoin(used.tokenId) != null, 'a used entry stays (its record)');
      assert.equal(s.purge({ now: NOW + 8 * 24 * 60 * 60 * 1000 }), 1);
    });

    it('[TKJN7] revokeByCoreIdWithUsage reports what it found and revokes in one step', () => {
      const s = new TokenStore({ path: storePath });
      const used = s.mintJoin({ coreId: 'core-b', now: NOW });
      s.mintJoin({ coreId: 'core-b', now: NOW });
      s.mint({ coreId: 'core-b', now: NOW });
      s.mintJoin({ coreId: 'core-c', now: NOW });
      s.consumeJoin(used.tokenId, { requestHash: HASH_A, now: NOW });
      const out = s.revokeByCoreIdWithUsage('core-b', { now: NOW });
      assert.deepEqual(out, { count: 2, usage: { join: { unused: 1, expired: 0, used: 1 }, ack: { unused: 1, expired: 0, used: 0 } } });
      assert.deepEqual(s.usageByCoreId('core-b', { now: NOW }), { join: { unused: 0, expired: 0, used: 1 }, ack: { unused: 0, expired: 0, used: 0 } });
      assert.equal(s.usageByCoreId('core-c', { now: NOW }).join.unused, 1, 'another core untouched');
    });

    it('[TKJN5] one join token used by several processes at once, each for its own request: one wins', async () => {
      const { spawn } = require('node:child_process');
      const s = new TokenStore({ path: storePath });
      const { tokenId } = s.mintJoin({ coreId: 'core-b' });
      const modulePath = require.resolve('../../src/bootstrap/TokenStore.ts');
      const startAt = Date.now() + 700;
      const results = await Promise.all(Array.from({ length: 5 }, (_, i) => new Promise((resolve, reject) => {
        const script = `const TokenStore = require(${JSON.stringify(modulePath)}).default;
const s = new TokenStore({ path: ${JSON.stringify(storePath)} });
while (Date.now() < ${startAt}) {}
process.stdout.write(JSON.stringify(s.consumeJoin(${JSON.stringify(tokenId)}, { requestHash: '${String(i).repeat(64)}' })));`;
        const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('error', reject);
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
      })));
      assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
      assert.equal(results.filter((r) => r.reason === 'already-consumed').length, 4);
    }).timeout(20000);

    it('[TKJN6] the same join request in several processes at once: one first use, the others replays, each counted once', async () => {
      const { spawn } = require('node:child_process');
      const s = new TokenStore({ path: storePath });
      const { tokenId } = s.mintJoin({ coreId: 'core-b' });
      const modulePath = require.resolve('../../src/bootstrap/TokenStore.ts');
      const startAt = Date.now() + 700;
      const results = await Promise.all(Array.from({ length: 5 }, () => new Promise((resolve, reject) => {
        const script = `const TokenStore = require(${JSON.stringify(modulePath)}).default;
const s = new TokenStore({ path: ${JSON.stringify(storePath)} });
while (Date.now() < ${startAt}) {}
process.stdout.write(JSON.stringify(s.consumeJoin(${JSON.stringify(tokenId)}, { requestHash: '${HASH_A}' })));`;
        const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('error', reject);
        child.on('close', (code) => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
      })));
      assert.equal(results.filter((r) => r.ok && r.replay === false).length, 1, JSON.stringify(results));
      assert.equal(results.filter((r) => r.ok && r.replay === true).length, 3);
      assert.equal(results.filter((r) => r.reason === 'answer-limit').length, 1);
      assert.equal(s.getJoin(tokenId).answers, 4);
    }).timeout(20000);
  });
});
