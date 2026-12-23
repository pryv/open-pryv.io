/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * The stored TOTP secrets moved to a new key without loss: the settings, the
 * dual read, the start rule of the per-core row `key-root/envelopes/<core>`,
 * and the walk that seals the secrets again (`bin/keys.js rekey-envelopes`).
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  envelopeKeyCheck, openWithKeys, envelopeKeysOf, envelopeKeyProblems, envelopeStartRule, envelopesAtBoot, envelopesBeforeTool,
  envelopesRowKey, parseEnvelopesRow, openRekeyOf, ENVELOPES_ROW_PREFIX, rekeyRunEntry, forgetFromOf, forgetEntry
} = require('../../src/keys/envelopeKeys.ts');
const { classifyEnvelope, resealEnvelope, walkTotpSecrets, walkTransferIdentities, TOTP_SECRET_PATH } = require('../../src/keys/envelopeRekey.ts');
const { keyRootAtBoot, KEY_ROOT_MISMATCH_ERROR_NAME } = require('../../src/keys/keyRootGuard.ts');
const { encrypt, decrypt, deriveKey, encryptJson, decryptJson } = require('../../src/acme/AtRestEncryption.ts');
const {
  IDENTITY_KEY_PURPOSE, IDENTITY_FIELD, identityContext, resolveIdentityKeyPrevious, createAutoDeletionState
} = require('../../src/autoDeletion/state.ts');
const { describeAutoDeletionConfig, normalizeAutoDeletionConfig } = require('../../src/autoDeletion/config.ts');
const { TOTP_KEY_PURPOSE, resolveTotpKeys } = require('../../src/mfa/totpKeys.ts');
const { findRule } = require('../../src/effectiveConfig/classification.ts');
const TotpService = require('../../src/mfa/TotpService.ts').default;
const Profile = require('../../src/mfa/Profile.ts').default;
const { base32Decode, totpCode } = require('../../src/mfa/totp.ts');

const configOf = (values) => ({ get: (key) => values[key] });
const ROOT = 'the-key-root-of-this-platform-0123456789ab';
const K_OLD = crypto.randomBytes(32);
const K_NEW = crypto.randomBytes(32);
const K_OTHER = crypto.randomBytes(32);
const b64 = (k) => k.toString('base64');
const TOTP = 'services:mfa:methods:totp:secretsKey';
const TOTP_PREV = 'services:mfa:methods:totp:secretsKeyPrevious';
const IDENTITY = 'account:autoDeletion:transfer:identitySecretsKey';
const IDENTITY_PREV = 'account:autoDeletion:transfer:identitySecretsKeyPrevious';

/** The platform store rows, in memory, with the compare-and-set the row needs. */
function memoryKv (rows = new Map(), opts = {}) {
  return {
    rows,
    async getPlatformKv (key) { if (opts.failRead) throw new Error('store down'); return rows.has(key) ? rows.get(key) : null; },
    async getCoreRow (prefix, key) { return rows.get(prefix + key) ?? null; },
    async setPlatformKvIfAbsent (key, value) { if (opts.failWrite) throw new Error('store read-only'); if (rows.has(key)) return false; rows.set(key, value); return true; },
    async setPlatformKv (key, value) { rows.set(key, value); },
    async replacePlatformKvIfValue (key, expected, next) {
      if (opts.failWrite) throw new Error('store read-only');
      if (rows.get(key) !== expected) return false;
      if (next == null) rows.delete(key); else rows.set(key, next);
      return true;
    },
    async listPlatformKvEntries (prefix) { return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  };
}

/** A profile storage in memory with the conditional write of both engines (string guard on one path). */
function memoryProfiles () {
  const items = new Map();
  const at = (obj, path) => path.reduce((o, p) => (o == null ? undefined : o[p]), obj);
  return {
    items,
    findOne (user, query, options, cb) { cb(null, items.has(user.id) ? structuredClone(items.get(user.id)) : null); },
    compareAndSetJson (user, query, guards, sets, cb) {
      const item = items.get(user.id);
      if (item == null) return cb(null, false);
      for (const g of guards) if (at(item, g.path) !== g.eq) return cb(null, false);
      for (const s of sets) {
        let node = item;
        for (const p of s.path.slice(0, -1)) node = node[p];
        node[s.path[s.path.length - 1]] = s.value;
      }
      cb(null, true);
    }
  };
}

function totpItem (secretB32, key, extra = {}) {
  return {
    id: 'private',
    data: {
      mfa: { method: 'totp', content: {}, recoveryCodes: ['digest-1', 'digest-2'], totp: { secret: encrypt(secretB32, key), algorithm: 'sha1', digits: 6, periodSeconds: 30, confirmedAt: 1, lastUsedStep: 42, ...extra } },
      mfaThrottle: { count: 1 }
    }
  };
}

describe('[KRE] stored TOTP secrets moved to a new key', () => {
  it('[KRE1] the previous-key setting: refused without a key of its own, equal to it, or not 32 bytes; secret, platform-wide', () => {
    assert.deepEqual(envelopeKeyProblems(configOf({})), []);
    assert.deepEqual(envelopeKeyProblems(configOf({ [TOTP]: b64(K_NEW), [TOTP_PREV]: b64(K_OLD) })), []);
    const noSibling = envelopeKeyProblems(configOf({ [TOTP_PREV]: b64(K_OLD), 'auth:keyRoot': ROOT }));
    assert.equal(noSibling.length, 1);
    assert.equal(noSibling[0].setting, 'services.mfa.methods.totp.secretsKeyPrevious');
    assert.match(noSibling[0].message, /is set while services\.mfa\.methods\.totp\.secretsKey is not/);
    assert.match(envelopeKeyProblems(configOf({ [TOTP]: b64(K_OLD), [TOTP_PREV]: b64(K_OLD) }))[0].message, /must differ from/);
    assert.match(envelopeKeyProblems(configOf({ [TOTP]: b64(K_NEW), [TOTP_PREV]: crypto.randomBytes(16).toString('base64') }))[0].message, /32 bytes \(got 16 bytes\)/);
    assert.match(envelopeKeyProblems(configOf({ [TOTP]: b64(K_NEW), [TOTP_PREV]: 42 }))[0].message, /base64 of 32 bytes/);
    for (const p of [...noSibling, ...envelopeKeyProblems(configOf({ [TOTP]: b64(K_OLD), [TOTP_PREV]: b64(K_OLD) }))]) {
      assert.ok(!p.message.includes(b64(K_OLD)), 'no value in a message');
    }
    const rule = findRule(['services', 'mfa', 'methods', 'totp', 'secretsKeyPrevious']);
    assert.equal(rule.class, 'secret');
    assert.equal(rule.scope, 'platform');
    // the keys of a configuration: dedicated, derived from the root, previous
    assert.deepEqual(envelopeKeysOf(configOf({ [TOTP]: b64(K_NEW), [TOTP_PREV]: b64(K_OLD) }), 'totp'), { current: K_NEW, source: 'dedicated', previous: K_OLD });
    const derived = envelopeKeysOf(configOf({ 'auth:keyRoot': ROOT }), 'totp');
    assert.deepEqual(derived.current, deriveKey(ROOT, TOTP_KEY_PURPOSE));
    assert.equal(derived.source, 'keyRoot');
    assert.equal(derived.previous, null);
    assert.deepEqual(envelopeKeysOf(configOf({}), 'totp'), { current: null, source: null, previous: null });
    assert.throws(() => envelopeKeysOf(configOf({ [TOTP]: b64(K_NEW), [TOTP_PREV]: 'c2hvcnQ=' }), 'totp'), /secretsKeyPrevious must decode to 32 bytes/);
  });

  it('[KRE2] openWithKeys and the check value of a key; TOTP codes verify under the previous key while it is set, enrolments go under the key in effect', async () => {
    const v2 = encrypt('clear', K_OLD);
    const v1 = encrypt('clear', K_OLD, '', 1);
    for (const env of [v2, v1]) {
      assert.deepEqual(openWithKeys(env, [K_NEW, K_OLD]), { clear: Buffer.from('clear'), index: 1 });
      assert.equal(openWithKeys(env, [K_OLD, K_NEW]).index, 0);
      assert.equal(openWithKeys(env, [null, K_OLD]).index, 1);
      assert.throws(() => openWithKeys(env, [K_NEW, K_OTHER]), /authentication failed/);
    }
    assert.throws(() => openWithKeys(v2, []), /no key/);
    assert.equal(openWithKeys(encrypt('x', K_NEW, 'ctx'), [K_OLD, K_NEW], 'ctx').index, 1);
    const c = envelopeKeyCheck(K_OLD);
    assert.match(c, /^[0-9a-f]{16}$/);
    assert.equal(envelopeKeyCheck(K_OLD), c, 'stable');
    assert.notEqual(envelopeKeyCheck(K_NEW), c, 'differs per key');
    assert.ok(!K_OLD.toString('hex').includes(c), 'not the key');

    // A secret enrolled under the former key, verified once the new key is in effect.
    const old = new TotpService({ secretsKey: b64(K_OLD) });
    const profile = new Profile();
    const extra = await old.enroll('erin', profile, {});
    const dual = new TotpService({ secretsKey: b64(K_NEW), secretsKeyPrevious: b64(K_OLD) });
    const code = totpCode(base32Decode(extra.secret), { digits: 6, periodSeconds: 30 });
    const stored = profile.totp.secret;
    await dual.verify('erin', profile, { headers: {}, body: { code } });
    assert.equal(profile.totp.secret, stored, 'no re-seal at use');
    // without the previous key: the secret does not open
    profile.totp.lastUsedStep = -1;
    await assert.rejects(new TotpService({ secretsKey: b64(K_NEW) }).verify('erin', profile, { headers: {}, body: { code } }), /authentication failed/);
    // an enrolment goes under the key in effect only
    const fresh = new Profile();
    await dual.enroll('finn', fresh, {});
    assert.equal(classifyEnvelope(fresh.totp.secret, { current: K_NEW, previous: K_OLD }), 'current');
    assert.deepEqual(await resolveTotpKeys({ secretsKey: b64(K_NEW), secretsKeyPrevious: b64(K_OLD) }), { current: K_NEW, previous: K_OLD });
  });

  describe('[KRE3] the start rule', () => {
    const OLD = envelopeKeyCheck(K_OLD);
    const NEW = envelopeKeyCheck(K_NEW);
    const OTHER = envelopeKeyCheck(K_OTHER);
    const rule = (entry, cur, prev) => envelopeStartRule('totp', entry, cur, prev, 1000);

    it('[KRE3a] every line of the table', () => {
      // no entry: recorded; with a previous key, a re-key opened from it
      assert.deepEqual(rule(null, NEW, null), { entry: { key: NEW }, changed: true });
      assert.deepEqual(rule(null, NEW, OLD), { entry: { key: NEW, rekey: { from: OLD, to: NEW, startedAt: 1000 } }, changed: true, opened: true });
      assert.deepEqual(rule(null, null, null), { entry: null, changed: false }, 'no key: nothing recorded');
      // the key recorded, nothing open
      assert.deepEqual(rule({ key: NEW }, NEW, null), { entry: { key: NEW }, changed: false });
      const stray = rule({ key: NEW }, NEW, OLD);
      assert.equal(stray.refuse, undefined);
      assert.match(stray.warn, /secretsKeyPrevious is set and no re-key of the TOTP secrets is recorded under it/);
      // the key changed: with the former key in previous, a re-key opens; else refused
      assert.deepEqual(rule({ key: OLD }, NEW, OLD), { entry: { key: NEW, rekey: { from: OLD, to: NEW, startedAt: 1000 } }, changed: true, opened: true });
      for (const prev of [null, OTHER]) {
        const r = rule({ key: OLD }, NEW, prev);
        assert.match(r.refuse, /the key of the TOTP secrets changed and its former value is not in services\.mfa\.methods\.totp\.secretsKeyPrevious/);
        assert.match(r.refuse, /rekey-envelopes forget --purpose totp --yes/);
        assert.equal(r.changed, false);
      }
      // a re-key open: dual read with the former key, refused without it or with another
      const open = { key: NEW, rekey: { from: OLD, to: NEW, startedAt: 1, left: 3 } };
      assert.deepEqual(rule(open, NEW, OLD), { entry: open, changed: false });
      const removed = rule(open, NEW, null);
      assert.match(removed.refuse, /not recorded done, and services\.mfa\.methods\.totp\.secretsKeyPrevious is not set/);
      assert.match(removed.refuse, /\(3 after the last run/);
      assert.match(rule(open, NEW, OTHER).refuse, /is not the key it started from/);
      // done: passes without the previous key; with it, a warning to remove it
      const done = { key: NEW, rekey: { from: OLD, to: NEW, startedAt: 1, doneAt: 2 } };
      assert.deepEqual(rule(done, NEW, null), { entry: done, changed: false });
      assert.match(rule(done, NEW, OLD).warn, /recorded done: remove services\.mfa\.methods\.totp\.secretsKeyPrevious/);
      // the way back: the former key in effect again, the new one as previous
      assert.deepEqual(rule(open, OLD, NEW), { entry: { key: OLD, rekey: { from: NEW, to: OLD, startedAt: 1000 } }, changed: true, opened: true });
      // a third key while a re-key is open, the key it moves to as previous: refused (the rows under OLD would not open)
      const chained = rule(open, OTHER, NEW);
      assert.match(chained.refuse, /not recorded done, and the key in effect is neither the key it moves to nor the one it started from/);
      assert.match(chained.refuse, /rekey-envelopes forget --purpose totp --yes/);
      assert.equal(chained.changed, false);
      assert.deepEqual(chained.entry, open);
      // the same once the re-key is done: a new re-key opens
      assert.deepEqual(rule(done, OTHER, NEW), { entry: { key: OTHER, rekey: { from: NEW, to: OTHER, startedAt: 1000 } }, changed: true, opened: true });
      assert.equal(openRekeyOf(open), open.rekey);
      assert.equal(openRekeyOf(done), null);
      for (const v of [stray, removed, chained, rule({ key: OLD }, NEW, null)]) {
        for (const k of [K_OLD, K_NEW]) assert.ok(!JSON.stringify(v).includes(b64(k)), 'no key in a verdict');
      }
    });

    it('[KRE3b] at the start: the row written with an insert-if-absent then a compare-and-set, the refusals thrown, a failed read or write only warns', async () => {
      const kv = memoryKv();
      const key = envelopesRowKey('c1');
      assert.equal(key, ENVELOPES_ROW_PREFIX + 'c1');
      assert.equal(envelopesRowKey(null), ENVELOPES_ROW_PREFIX + 'single');
      const out = { log: [], warn: [] };
      const boot = (values, k = kv) => envelopesAtBoot({ kv: k, config: configOf(values), coreId: 'c1', log: (m) => out.log.push(m), warn: (m) => out.warn.push(m), now: 5, release: 'r1' });
      await boot({ [TOTP]: b64(K_OLD) });
      assert.deepEqual(parseEnvelopesRow(kv.rows.get(key)), { v: 1, at: 5, release: 'r1', purposes: { totp: { key: OLD } } });
      const first = kv.rows.get(key);
      await boot({ [TOTP]: b64(K_OLD) });
      assert.equal(kv.rows.get(key), first, 'not rewritten');
      // changed without previous: refused, the row unchanged
      await assert.rejects(boot({ [TOTP]: b64(K_NEW) }), (err) => err.name === KEY_ROOT_MISMATCH_ERROR_NAME && /Refusing to start/.test(err.message));
      assert.equal(kv.rows.get(key), first);
      // with the former key: opened, logged
      await boot({ [TOTP]: b64(K_NEW), [TOTP_PREV]: b64(K_OLD) });
      assert.deepEqual(parseEnvelopesRow(kv.rows.get(key)).purposes.totp, { key: NEW, rekey: { from: OLD, to: NEW, startedAt: 5 } });
      assert.match(out.log.join('\n'), /a re-key of the TOTP secrets is open on this core/);
      // previous removed before the run: refused
      await assert.rejects(boot({ [TOTP]: b64(K_NEW) }), /not recorded done/);
      // a key derived from the root counts as the key in effect: the same key pinned is the same check
      const kv2 = memoryKv();
      await boot({ 'auth:keyRoot': ROOT }, kv2);
      await boot({ 'auth:keyRoot': 'another-root-0123456789abcdef0123456789', [TOTP]: b64(deriveKey(ROOT, TOTP_KEY_PURPOSE)), [IDENTITY]: b64(deriveKey(ROOT, IDENTITY_KEY_PURPOSE)) }, kv2);
      await assert.rejects(boot({ 'auth:keyRoot': 'another-root-0123456789abcdef0123456789' }, kv2), /changed and its former value is not in/);
      // failures: warnings, never a refusal
      out.warn.length = 0;
      await boot({ [TOTP]: b64(K_OLD) }, memoryKv(new Map(), { failRead: true }));
      assert.match(out.warn.join('\n'), /could not be read \(store down\)/);
      await boot({ [TOTP]: b64(K_OLD) }, memoryKv(new Map(), { failWrite: true }));
      assert.match(out.warn.join('\n'), /could not be written \(store read-only\)/);
      const later = memoryKv(new Map([[key, JSON.stringify({ v: 2, purposes: {} })]]));
      await boot({ [TOTP]: b64(K_NEW) }, later);
      assert.match(out.warn.join('\n'), /not readable by this release/);
      // a store without compare-and-set: not checked
      await envelopesAtBoot({ kv: { getPlatformKv: async () => null }, config: configOf({ [TOTP]: b64(K_NEW) }), coreId: 'c1', log: () => {}, warn: () => {} });
      // a tool: read-only, the refusal as a warning
      const toolWarn = [];
      await envelopesBeforeTool({ kv, config: configOf({ [TOTP]: b64(K_NEW) }), coreId: 'c1', tool: 'bin/x.js', warn: (m) => toolWarn.push(m) });
      assert.match(toolWarn.join('\n'), /^bin\/x\.js: a core start with this configuration is refused: the re-key/);
      for (const m of [...out.log, ...out.warn, ...toolWarn]) for (const k of [K_OLD, K_NEW]) assert.ok(!m.includes(b64(k)));
    });

    it('[KRE3c] through keyRootAtBoot, after the key-root check', async () => {
      const kv = memoryKv();
      const values = { 'auth:keyRoot': ROOT, [TOTP]: b64(K_OLD) };
      await keyRootAtBoot({ kv, config: configOf(values), coreId: 'c2', log: () => {}, warn: () => {}, now: 7 });
      assert.equal(parseEnvelopesRow(kv.rows.get(envelopesRowKey('c2'))).purposes.totp.key, OLD);
      await assert.rejects(keyRootAtBoot({ kv, config: configOf({ ...values, [TOTP]: b64(K_NEW) }), coreId: 'c2', log: () => {}, warn: () => {} }),
        (err) => err.name === KEY_ROOT_MISMATCH_ERROR_NAME && /former value is not in services\.mfa\.methods\.totp\.secretsKeyPrevious/.test(err.message));
    });
  });

  it('[KRE4] the re-seal: under the key in effect only once opened again; another context never opens it; the walk keeps every other field and a change made meanwhile', async () => {
    const env = encrypt('JBSWY3DPEHPK3PXP', K_OLD);
    const next = resealEnvelope(env, K_OLD, K_NEW);
    assert.equal(decrypt(next, K_NEW).toString(), 'JBSWY3DPEHPK3PXP');
    assert.throws(() => decrypt(next, K_OLD), /authentication failed/);
    assert.throws(() => resealEnvelope(env, K_OTHER, K_NEW), /authentication failed/, 'nothing to write when it does not open');
    // a bound envelope stays bound to its context
    const bound = resealEnvelope(encrypt('v', K_OLD, 'transfer-identity:u1'), K_OLD, K_NEW, 'transfer-identity:u1');
    assert.throws(() => decrypt(bound, K_NEW, 'transfer-identity:u2'), /authentication failed/);
    assert.equal(classifyEnvelope(next, { current: K_NEW, previous: K_OLD }), 'current');
    assert.equal(classifyEnvelope(env, { current: K_NEW, previous: K_OLD }), 'previous');
    assert.equal(classifyEnvelope(env, { current: K_NEW, previous: null }), 'neither');
    assert.equal(classifyEnvelope(env, { current: K_NEW, previous: K_OTHER }), 'neither');

    const profiles = memoryProfiles();
    const users = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, username: 'user-' + id }));
    profiles.items.set('a', totpItem('AAAA', K_OLD));
    profiles.items.set('b', totpItem('BBBB', K_NEW));
    profiles.items.set('c', totpItem('CCCC', K_OTHER));
    profiles.items.set('d', { id: 'private', data: { mfa: { method: 'sms', content: { phone: '1' }, recoveryCodes: [] } } });
    profiles.items.set('f', totpItem('FFFF', K_OLD, { confirmedAt: null, lastUsedStep: -1 }));
    const keys = { current: K_NEW, previous: K_OLD };
    const before = structuredClone(profiles.items.get('a'));
    const unopenedBefore = profiles.items.get('c').data.mfa.totp.secret;
    const count = await walkTotpSecrets({ profileStorage: profiles, users, keys, mode: 'count' });
    assert.deepEqual({ ...count, unopened: count.unopened }, { accounts: 6, current: 1, previous: 2, resealed: 0, changedMeanwhile: 0, unopened: ['c'], failed: [], stopped: false });
    const dry = await walkTotpSecrets({ profileStorage: profiles, users, keys, mode: 'dry-run' });
    assert.equal(dry.previous, 2);
    assert.deepEqual(profiles.items.get('a'), before, 'a dry run writes nothing');
    const run = await walkTotpSecrets({ profileStorage: profiles, users, keys, mode: 'run' });
    assert.equal(run.resealed, 2);
    const a = profiles.items.get('a');
    assert.equal(decrypt(a.data.mfa.totp.secret, K_NEW).toString(), 'AAAA');
    assert.deepEqual({ ...a.data.mfa.totp, secret: null }, { ...before.data.mfa.totp, secret: null }, 'the replay guard and the rest kept');
    assert.deepEqual(a.data.mfa.recoveryCodes, before.data.mfa.recoveryCodes);
    assert.deepEqual(a.data.mfaThrottle, before.data.mfaThrottle);
    assert.equal(decrypt(profiles.items.get('f').data.mfa.totp.secret, K_NEW).toString(), 'FFFF', 'a pending enrolment too');
    assert.equal(profiles.items.get('c').data.mfa.totp.secret, unopenedBefore, 'a row under neither key is left as it is');
    const again = await walkTotpSecrets({ profileStorage: profiles, users, keys, mode: 'run' });
    assert.equal(again.resealed, 0, 'a second run re-seals nothing');
    assert.equal(again.current, 3);

    // a re-enrolment between the read and the write: kept as written
    profiles.items.set('a', totpItem('AAAA', K_OLD));
    const reenrolled = encrypt('ZZZZ', K_NEW);
    const raced = await walkTotpSecrets({
      profileStorage: profiles,
      users: [users[0]],
      keys,
      mode: 'run',
      beforeWrite: async (u) => { profiles.items.get(u.id).data.mfa.totp.secret = reenrolled; }
    });
    assert.equal(raced.resealed, 0);
    assert.equal(raced.changedMeanwhile, 1);
    assert.equal(raced.current, 1);
    assert.equal(profiles.items.get('a').data.mfa.totp.secret, reenrolled);
    assert.deepEqual(TOTP_SECRET_PATH, ['data', 'mfa', 'totp', 'secret']);

    // stopped midway, then run again: every row under the key in effect
    for (const id of ['a', 'b', 'f']) profiles.items.set(id, totpItem(id.toUpperCase() + 'AAA', K_OLD));
    const half = await walkTotpSecrets({ profileStorage: profiles, users, keys, mode: 'run', stopAfter: 1 });
    assert.equal(half.stopped, true);
    assert.equal(half.resealed, 1);
    const rest = await walkTotpSecrets({ profileStorage: profiles, users, keys, mode: 'run' });
    assert.equal(rest.resealed, 2);
    assert.equal((await walkTotpSecrets({ profileStorage: profiles, users, keys, mode: 'count' })).previous, 0);
    // nothing in the results but counts and ids
    for (const r of [count, run, raced, half, rest]) for (const k of [K_OLD, K_NEW]) assert.ok(!JSON.stringify(r).includes(b64(k)));
  });

  it('[KRE6] the round trip of the re-seal: a sealing that gives an envelope not opening to the same value under the new key throws, and the walk writes nothing', async () => {
    const env = encrypt('JBSWY3DPEHPK3PXP', K_OLD);
    const foreign = (clear, key, context) => encrypt(clear, K_OTHER, context);
    const otherValue = (clear, key, context) => encrypt('ANOTHERVALUE', key, context);
    const truncated = (clear, key, context) => encrypt(clear.subarray(0, clear.length - 1), key, context);
    assert.throws(() => resealEnvelope(env, K_OLD, K_NEW, '', foreign), /authentication failed/);
    assert.throws(() => resealEnvelope(env, K_OLD, K_NEW, '', otherValue), /does not open to the same value/);
    assert.throws(() => resealEnvelope(env, K_OLD, K_NEW, '', truncated), /does not open to the same value/);
    const profiles = memoryProfiles();
    profiles.items.set('a', totpItem('AAAA', K_OLD));
    const before = structuredClone(profiles.items.get('a'));
    for (const seal of [foreign, otherValue]) {
      const res = await walkTotpSecrets({ profileStorage: profiles, users: [{ id: 'a' }], keys: { current: K_NEW, previous: K_OLD }, mode: 'run', seal });
      assert.equal(res.resealed, 0);
      assert.deepEqual(res.failed.map((f) => f.userId), ['a']);
      assert.deepEqual(profiles.items.get('a'), before, 'nothing written');
    }
  });

  describe('[KRE8] what `rekey-envelopes run` and `forget` record', () => {
    const OLD = envelopeKeyCheck(K_OLD);
    const NEW = envelopeKeyCheck(K_NEW);
    const OTHER = envelopeKeyCheck(K_OTHER);
    const open = { key: NEW, rekey: { from: OLD, to: NEW, startedAt: 1, runAt: 5, left: 2 } };
    const none = { lost: 0, notRead: 0 };

    it('[KRE8a] `run`: only on the re-key it walked; done, accepted unopened rows, a run that finds rows left', () => {
      const counts = { resealed: 3, current: 4, left: 0, unopened: 0, done: true };
      const run = (entry, from = OLD, to = NEW, c = counts) => rekeyRunEntry(entry, from, to, c, 9);
      assert.deepEqual(run(open), {
        key: NEW,
        rekey: { from: OLD, to: NEW, startedAt: 1, runAt: 9, left: 0, resealed: 3, current: 4, unopened: 0, doneAt: 9 }
      });
      const accepted = run(open, OLD, NEW, { ...counts, unopened: 2 });
      assert.equal(accepted.rekey.acceptedUnopened, 2);
      assert.equal(accepted.rekey.doneAt, 9);
      // a run that finds rows left clears what an earlier run recorded done
      const doneBefore = { key: NEW, rekey: { ...open.rekey, doneAt: 7, acceptedUnopened: 1 } };
      const again = run(doneBefore, OLD, NEW, { ...counts, left: 1, done: false });
      assert.equal(again.rekey.doneAt, undefined);
      assert.equal(again.rekey.acceptedUnopened, undefined);
      assert.equal(again.rekey.left, 1);
      // the row moved under the run: nothing recorded
      assert.equal(run(null), null, 'the entry gone');
      assert.equal(run({ key: NEW }), null, 'no re-key recorded');
      assert.equal(run({ ...open, key: OTHER }), null, 'another key in effect');
      assert.equal(run({ key: NEW, rekey: { ...open.rekey, to: OTHER } }), null, 'another target');
      assert.equal(run({ key: NEW, rekey: { ...open.rekey, from: OTHER } }), null, 'another former key');
      assert.equal(run(open, OLD, OTHER), null, 'the run walked another re-key');
    });

    it('[KRE8b] `forget`: the key the loss is from; recorded only on the entry it read, with accounts not read', () => {
      assert.equal(forgetFromOf(open, NEW), OLD, 'an open re-key: its former key');
      assert.equal(forgetFromOf({ key: OLD }, NEW), OLD, 'a key replaced: the recorded one');
      assert.equal(forgetFromOf({ key: NEW }, NEW), null, 'nothing to forget');
      assert.equal(forgetFromOf(null, NEW), null, 'no entry');
      assert.deepEqual(forgetEntry(open, open, NEW, OLD, { lost: 3, notRead: 0 }, 9),
        { key: NEW, rekey: { from: OLD, to: NEW, startedAt: 1, runAt: 5, doneAt: 9, lossAccepted: 3 } });
      assert.deepEqual(forgetEntry({ key: OLD }, { key: OLD }, NEW, OLD, { lost: 0, notRead: 2 }, 9),
        { key: NEW, rekey: { from: OLD, to: NEW, startedAt: 9, doneAt: 9, lossAccepted: 0, notRead: 2 } },
        'the accounts not read recorded');
      assert.equal(forgetEntry({ key: OLD }, null, NEW, OLD, none, 9), null, 'a row appeared meanwhile');
      assert.equal(forgetEntry(null, { key: OLD }, NEW, OLD, none, 9), null, 'the row gone meanwhile');
      const ranMeanwhile = { ...open, rekey: { ...open.rekey, runAt: 6 } };
      assert.equal(forgetEntry(ranMeanwhile, open, NEW, OLD, none, 9), null, 'a run meanwhile');
      assert.notEqual(forgetEntry(null, null, NEW, OLD, none, 9), null, 'no entry, still none');
    });
  });
});

/** An account storage in memory: one version per field, with the conditional in-place write of both engines. */
function memoryAccounts () {
  const fields = new Map();
  const k = (userId, field) => userId + '\u0000' + field;
  return {
    fields,
    set (userId, field, value) { fields.set(k(userId, field), { value, time: 100, createdBy: 'holder' }); },
    row (userId, field) { return fields.get(k(userId, field)) ?? null; },
    async getAccountField (userId, field) { return structuredClone(fields.get(k(userId, field))?.value ?? null); },
    async setAccountField (userId, field, value, createdBy) { fields.set(k(userId, field), { value, time: 200, createdBy }); },
    async deleteAccountField (userId, field) { fields.delete(k(userId, field)); },
    async rewriteAccountFieldValue (userId, field, expected, next) {
      const row = fields.get(k(userId, field));
      if (row == null || JSON.stringify(row.value) !== JSON.stringify(expected)) return false;
      row.value = next;
      return true;
    },
    getKeyValueDataForStore () { return { get: async () => null, set: async () => {} }; }
  };
}

describe('[KRE9] stored account-transfer identities moved to a new key', () => {
  const identityOf = (userId, identity, key) => encryptJson(identity, key, identityContext(userId));

  it('[KRE9a] the previous-key setting of the identities: refused without a key of its own, equal to it, or not 32 bytes; secret, platform-wide; the keys of a configuration', () => {
    assert.deepEqual(envelopeKeyProblems(configOf({ [IDENTITY]: b64(K_NEW), [IDENTITY_PREV]: b64(K_OLD) })), []);
    assert.deepEqual(envelopeKeyProblems(configOf({ [IDENTITY]: null, [IDENTITY_PREV]: null })), [], 'the YAML default (null)');
    const noSibling = envelopeKeyProblems(configOf({ [IDENTITY_PREV]: b64(K_OLD), 'auth:keyRoot': ROOT }));
    assert.equal(noSibling.length, 1);
    assert.equal(noSibling[0].setting, 'account.autoDeletion.transfer.identitySecretsKeyPrevious');
    assert.match(noSibling[0].message, /is set while account\.autoDeletion\.transfer\.identitySecretsKey is not/);
    assert.match(envelopeKeyProblems(configOf({ [IDENTITY]: b64(K_OLD), [IDENTITY_PREV]: b64(K_OLD) }))[0].message, /must differ from/);
    assert.match(envelopeKeyProblems(configOf({ [IDENTITY]: b64(K_NEW), [IDENTITY_PREV]: crypto.randomBytes(16).toString('base64') }))[0].message, /32 bytes \(got 16 bytes\)/);
    for (const p of noSibling) assert.ok(!p.message.includes(b64(K_OLD)), 'no value in a message');
    const rule = findRule(['account', 'autoDeletion', 'transfer', 'identitySecretsKeyPrevious']);
    assert.equal(rule.class, 'secret');
    assert.equal(rule.scope, 'platform');
    // the auto-deletion block checks it as its sibling, and keeps it
    assert.deepEqual(describeAutoDeletionConfig({ transfer: { identitySecretsKeyPrevious: b64(K_OLD) } }, { accessTrackingActive: true, mailOk: true, accountAppSet: true }).problems, []);
    assert.deepEqual(describeAutoDeletionConfig({ transfer: { identitySecretsKeyPrevious: 'short' } }, { accessTrackingActive: true, mailOk: true, accountAppSet: true })
      .problems.map((p) => p.path.join('.')), ['account.autoDeletion.transfer.identitySecretsKeyPrevious']);
    assert.equal(normalizeAutoDeletionConfig({ transfer: { identitySecretsKeyPrevious: b64(K_OLD) } }).transfer.identitySecretsKeyPrevious, b64(K_OLD));
    assert.equal(normalizeAutoDeletionConfig({}).transfer.identitySecretsKeyPrevious, null);
    // empty reads as not set, as the TOTP sibling's
    assert.deepEqual(describeAutoDeletionConfig({ transfer: { identitySecretsKeyPrevious: '' } }, { accessTrackingActive: true, mailOk: true, accountAppSet: true }).problems, []);
    assert.equal(normalizeAutoDeletionConfig({ transfer: { identitySecretsKeyPrevious: '' } }).transfer.identitySecretsKeyPrevious, null);
    assert.equal(envelopeKeysOf(configOf({ [IDENTITY]: b64(K_NEW), [IDENTITY_PREV]: '' }), 'transfer-identity').previous, null);
    // the keys: dedicated, derived from the root, previous
    assert.deepEqual(envelopeKeysOf(configOf({ [IDENTITY]: b64(K_NEW), [IDENTITY_PREV]: b64(K_OLD) }), 'transfer-identity'), { current: K_NEW, source: 'dedicated', previous: K_OLD });
    const derived = envelopeKeysOf(configOf({ 'auth:keyRoot': ROOT }), 'transfer-identity');
    assert.deepEqual(derived.current, deriveKey(ROOT, IDENTITY_KEY_PURPOSE));
    assert.equal(derived.source, 'keyRoot');
    assert.deepEqual(resolveIdentityKeyPrevious(b64(K_OLD)), K_OLD);
    assert.equal(resolveIdentityKeyPrevious(null), null);
    assert.throws(() => resolveIdentityKeyPrevious('c2hvcnQ='), /identitySecretsKeyPrevious must decode to 32 bytes/);
  });

  it('[KRE9b] the start rule of the identities: a key changed without its former value refused, a re-key opened with it, the TOTP purpose apart', async () => {
    const OLD = envelopeKeyCheck(K_OLD);
    const NEW = envelopeKeyCheck(K_NEW);
    const refused = envelopeStartRule('transfer-identity', { key: OLD }, NEW, null, 1);
    assert.match(refused.refuse, /the key of the account-transfer identities changed and its former value is not in account\.autoDeletion\.transfer\.identitySecretsKeyPrevious/);
    assert.match(refused.refuse, /rekey-envelopes forget --purpose transfer-identity --yes/);
    assert.match(envelopeStartRule('transfer-identity', { key: NEW, rekey: { from: OLD, to: NEW, startedAt: 1 } }, NEW, null, 2).refuse,
      /not recorded done, and account\.autoDeletion\.transfer\.identitySecretsKeyPrevious is not set/);
    const kv = memoryKv();
    const out = { log: [], warn: [] };
    const boot = (values) => envelopesAtBoot({ kv, config: configOf(values), coreId: 'c9', log: (m) => out.log.push(m), warn: (m) => out.warn.push(m), now: 3 });
    await boot({ 'auth:keyRoot': ROOT });
    const row = () => parseEnvelopesRow(kv.rows.get(envelopesRowKey('c9')));
    assert.deepEqual(Object.keys(row().purposes).sort(), ['totp', 'transfer-identity']);
    const derived = envelopeKeyCheck(deriveKey(ROOT, IDENTITY_KEY_PURPOSE));
    assert.equal(row().purposes['transfer-identity'].key, derived);
    // a key of its own without the former one: refused, nothing written
    const first = kv.rows.get(envelopesRowKey('c9'));
    await assert.rejects(boot({ 'auth:keyRoot': ROOT, [IDENTITY]: b64(K_NEW) }), /account-transfer identities changed and its former value is not in/);
    assert.equal(kv.rows.get(envelopesRowKey('c9')), first);
    // with the former key (the derived one) as previous: opened for the identities only
    await boot({ 'auth:keyRoot': ROOT, [IDENTITY]: b64(K_NEW), [IDENTITY_PREV]: b64(deriveKey(ROOT, IDENTITY_KEY_PURPOSE)) });
    assert.deepEqual(row().purposes['transfer-identity'], { key: NEW, rekey: { from: derived, to: NEW, startedAt: 3 } });
    assert.equal(row().purposes.totp.rekey, undefined, 'the TOTP purpose untouched');
    assert.match(out.log.join('\n'), /a re-key of the account-transfer identities is open on this core/);
    await assert.rejects(boot({ 'auth:keyRoot': ROOT, [IDENTITY]: b64(K_NEW) }), /re-key of the account-transfer identities of this core is not recorded done/);
    for (const m of [...out.log, ...out.warn]) for (const key of [K_OLD, K_NEW]) assert.ok(!m.includes(b64(key)));
  });

  it('[KRE9c] the walk of the identities: bound to their account id, sealed again in place (same time and author), a change made meanwhile kept, nothing written on a bad seal; read under both keys', async () => {
    const accounts = memoryAccounts();
    const users = ['u1', 'u2', 'u3', 'u4', 'u5'].map((id) => ({ id, username: 'user-' + id }));
    accounts.set('u1', IDENTITY_FIELD, identityOf('u1', { name: 'Ada', dateOfBirth: '1970-01-01' }, K_OLD));
    accounts.set('u2', IDENTITY_FIELD, identityOf('u2', { name: 'Bea' }, K_NEW));
    accounts.set('u3', IDENTITY_FIELD, identityOf('u3', { name: 'Cy' }, K_OTHER));
    // u4: an envelope of u1 copied under u4: bound to u1, it opens for no key as u4's
    accounts.set('u4', IDENTITY_FIELD, identityOf('u1', { name: 'Ada' }, K_OLD));
    accounts.set('u5', 'language', 'fr');
    const keys = { current: K_NEW, previous: K_OLD };
    const count = await walkTransferIdentities({ accountStorage: accounts, users, keys, mode: 'count' });
    assert.deepEqual(count, { accounts: 5, current: 1, previous: 1, resealed: 0, changedMeanwhile: 0, unopened: ['u3', 'u4'], failed: [], stopped: false });
    const before = structuredClone(accounts.row('u1', IDENTITY_FIELD));
    await walkTransferIdentities({ accountStorage: accounts, users, keys, mode: 'dry-run' });
    assert.deepEqual(accounts.row('u1', IDENTITY_FIELD), before, 'a dry run writes nothing');
    const run = await walkTransferIdentities({ accountStorage: accounts, users, keys, mode: 'run' });
    assert.equal(run.resealed, 1);
    const after = accounts.row('u1', IDENTITY_FIELD);
    assert.deepEqual(decryptJson(after.value, K_NEW, identityContext('u1')), { name: 'Ada', dateOfBirth: '1970-01-01' });
    assert.throws(() => decryptJson(after.value, K_NEW, identityContext('u2')), /authentication failed/, 'still bound to its account');
    assert.equal(after.time, before.time, 'same time');
    assert.equal(after.createdBy, before.createdBy, 'same author');
    assert.equal(accounts.row('u5', 'language').value, 'fr', 'other fields untouched');
    assert.equal((await walkTransferIdentities({ accountStorage: accounts, users, keys, mode: 'run' })).resealed, 0, 'a second run re-seals nothing');

    // an identity given again by the holder between the read and the write: kept
    accounts.set('u1', IDENTITY_FIELD, identityOf('u1', { name: 'Ada' }, K_OLD));
    const given = identityOf('u1', { name: 'Ada Lovelace' }, K_NEW);
    const raced = await walkTransferIdentities({
      accountStorage: accounts,
      users: [users[0]],
      keys,
      mode: 'run',
      beforeWrite: async (u) => { accounts.set(u.id, IDENTITY_FIELD, given); }
    });
    assert.equal(raced.resealed, 0);
    assert.equal(raced.changedMeanwhile, 1);
    assert.equal(raced.current, 1);
    assert.equal(accounts.row('u1', IDENTITY_FIELD).value, given);
    // erased meanwhile: nothing written back
    accounts.set('u1', IDENTITY_FIELD, identityOf('u1', { name: 'Ada' }, K_OLD));
    const erased = await walkTransferIdentities({ accountStorage: accounts, users: [users[0]], keys, mode: 'run', beforeWrite: async (u) => accounts.deleteAccountField(u.id, IDENTITY_FIELD) });
    assert.equal(erased.resealed, 0);
    assert.equal(accounts.row('u1', IDENTITY_FIELD), null, 'an erased identity stays erased');

    // a bad seal: nothing written, the account reported
    accounts.set('u1', IDENTITY_FIELD, identityOf('u1', { name: 'Ada' }, K_OLD));
    const kept = accounts.row('u1', IDENTITY_FIELD).value;
    for (const seal of [(clear, key, context) => encrypt(clear, K_OTHER, context), (clear, key) => encrypt(clear, key, identityContext('u2'))]) {
      const res = await walkTransferIdentities({ accountStorage: accounts, users: [users[0]], keys, mode: 'run', seal });
      assert.equal(res.resealed, 0);
      assert.deepEqual(res.failed.map((f) => f.userId), ['u1']);
      assert.equal(accounts.row('u1', IDENTITY_FIELD).value, kept, 'nothing written');
    }

    // stopped midway, run again
    accounts.set('u2', IDENTITY_FIELD, identityOf('u2', { name: 'Bea' }, K_OLD));
    const half = await walkTransferIdentities({ accountStorage: accounts, users, keys, mode: 'run', stopAfter: 1 });
    assert.equal(half.stopped, true);
    assert.equal(half.resealed, 1);
    assert.equal((await walkTransferIdentities({ accountStorage: accounts, users, keys, mode: 'run' })).resealed, 1);
    assert.equal((await walkTransferIdentities({ accountStorage: accounts, users, keys, mode: 'count' })).previous, 0);
    for (const r of [count, run, raced, half]) for (const key of [K_OLD, K_NEW]) assert.ok(!JSON.stringify(r).includes(b64(key)));

    // the state reads under the key in effect, then the previous one; writes under the key in effect
    const state = createAutoDeletionState(accounts);
    accounts.set('u3', IDENTITY_FIELD, identityOf('u3', { name: 'Cy' }, K_OLD));
    assert.deepEqual(await state.getIdentity('u3', [K_NEW, K_OLD]), { name: 'Cy' });
    assert.deepEqual(await state.getIdentity('u3', K_OLD), { name: 'Cy' }, 'one key, as before');
    await assert.rejects(state.getIdentity('u3', [K_NEW]), /authentication failed/);
    await assert.rejects(state.getIdentity('u3', []), /no key/);
    await state.setIdentity('u3', { name: 'Cyd' }, K_NEW, 'holder');
    assert.equal(classifyEnvelope(accounts.row('u3', IDENTITY_FIELD).value, keys, identityContext('u3')), 'current');
  });
});
