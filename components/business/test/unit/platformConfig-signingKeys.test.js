/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PSSK] the OpenID Connect signing keys of the platform as one sealed row
 * (`oauth.signingKeys`): its schema and value check, the rotation acts and
 * their waits on a store in memory, one row read by two cores; [PSXO] the
 * OAuth extension's options as an early platform secret.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const pc = require('business/src/platformConfig/index.ts');
const secrets = require('business/src/platformConfig/secrets.ts');
const row = require('business/src/platformConfig/signingKeysRow.ts');
const signingKeys = require('oauth2/src/signingKeys.ts');
const { SCHEMA, earlyLocalCheck, extensionOptionsProblem, EXTENSION_OPTIONS_MAX_BYTES } = require('business/src/platformConfig/schema.ts');

const KEY = 'oauth.signingKeys';
const ROOT = 'pssk-key-root-' + 'r'.repeat(40);
const BY = Object.freeze({ kind: 'cli', coreId: 'pssk-a' });
const pem = (bits = 2048) => crypto.generateKeyPairSync('rsa', { modulusLength: bits }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const PEM_A = pem();
const PEM_B = pem();
/** A PEM's base64 body: the part a leak would show. */
const bodyOf = (p) => p.split('\n').filter((l) => !l.startsWith('-----')).join('');

function memoryKv () {
  const rows = new Map();
  const likeRe = (prefix) => new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '.').replace(/%/g, '.*'));
  return {
    rows,
    async getPlatformKv (k) { return rows.has(k) ? rows.get(k) : null; },
    async setPlatformKv (k, v) { rows.set(k, v); },
    async setPlatformKvIfAbsent (k, v) { if (rows.has(k)) return false; rows.set(k, v); return true; },
    async replacePlatformKvIfValue (k, old, v) {
      if (rows.get(k) !== old) return false;
      if (v == null) rows.delete(k); else rows.set(k, v);
      return true;
    },
    async deletePlatformKv (k) { rows.delete(k); },
    async listPlatformKvEntries (prefix) { const re = likeRe(prefix); return [...rows].filter(([k]) => re.test(k)).map(([key, value]) => ({ key, value })); },
    dump () { return [...rows].map(([k, v]) => k + '=' + v).join('\n'); }
  };
}

function reader (values = {}) {
  const tree = { 'auth:keyRoot': ROOT, 'core:id': 'pssk-a', ...values };
  return { get: (p) => tree[p], getLocal: (p) => tree[p] };
}

/** Every core current and reading the row. */
async function currentCores (db, ids = ['pssk-a', 'pssk-b']) {
  const rev = await pc.currentRev(db);
  for (const id of ids) await db.setPlatformKv(pc.CORE_REV_PREFIX + id, JSON.stringify({ rev, at: Date.now() }));
  return ids.map((id) => ({ id, release: '2.0.0-test', features: [row.PLATFORM_SIGNING_KEYS_FEATURE] }));
}

describe('[PSSK] OpenID Connect signing keys of the platform (unit)', function () {
  this.timeout(60000);

  it('[PSSK10] the key: a sealed platform secret read at each use, owner-only with a second factor; the schema and the value check refuse a file, an open member, a fifth key, a bad PEM, a duplicate kid, without quoting the input', () => {
    const def = SCHEMA[KEY];
    assert.deepEqual(
      { secret: def.secret, sensitive: def.sensitive, ownerOnly: def.ownerOnly, stepUp: def.stepUp, replaces: def.replaces, appliesAt: def.appliesAt, capability: def.capability, early: def.early, perCore: def.perCore },
      { secret: true, sensitive: true, ownerOnly: true, stepUp: true, replaces: true, appliesAt: 'live', capability: 'oauthClients', early: undefined, perCore: undefined });
    const ok = (v) => pc.valueErrors(KEY, v) == null;
    const entry = (extra = {}) => ({ kid: 'k1', privateKeyPem: PEM_A, createdAt: 1, ...extra });
    assert.ok(ok([entry()]));
    assert.ok(ok([entry({ signingSince: 2 }), { kid: 'k2', privateKeyPem: PEM_B, createdAt: 3, signedUntil: 4 }]));
    const refused = [
      [],
      [{ kid: 'k1', privateKeyFile: '/etc/key.pem', createdAt: 1 }],
      [entry({ privateKeyFile: '/etc/key.pem' })],
      [entry({ extra: 1 })],
      [entry({ alg: 'RS256' })],
      [{ kid: 'k1', privateKeyPem: PEM_A }],
      [entry({ kid: 'has space' })],
      [entry({ createdAt: -1 })],
      [1, 2, 3, 4, 5].map((i) => ({ kid: 'k' + i, privateKeyPem: PEM_A, createdAt: i })),
      [entry(), entry()],
      [entry({ privateKeyPem: pem(1024) })],
      [entry({ privateKeyPem: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) })],
      [entry({ privateKeyPem: 'not a pem ' + bodyOf(PEM_A).slice(0, 40) })],
      [entry({ privateKeyPem: 'x'.repeat(8193) })]
    ];
    for (const value of refused) {
      const errors = pc.valueErrors(KEY, value);
      assert.ok(errors != null, 'refused: ' + JSON.stringify(value).slice(0, 120));
      const text = JSON.stringify(errors);
      assert.ok(!text.includes(bodyOf(PEM_A).slice(0, 40)) && !text.includes(bodyOf(PEM_A).slice(-40)), 'no key material in ' + text.slice(0, 200));
    }
    // The value check is the reader's own (no file in a row).
    assert.deepEqual(signingKeys.signingKeysProblems([entry()]), []);
    assert.match(signingKeys.signingKeysProblems([{ kid: 'k', privateKeyFile: '/x' }]).join(), /never a file name/);
    assert.deepEqual(signingKeys.signingKeysProblems([{ kid: 'k', privateKeyFile: '/x' }], { allowFiles: true }), []);
    // Classified platform; the PEM leaf secret; the kid shown.
    const { findRule } = require('business/src/effectiveConfig/classification.ts');
    assert.equal(findRule(['oauth', 'signingKeys']).scope, 'platform');
    assert.equal(findRule(['oauth', 'signingKeys', '0', 'privateKeyPem']).class, 'secret');
    // The id_token lifetime as the signer reads it.
    const { idTokenTTL } = require('oauth2/src/responseHooks.ts');
    for (const v of [undefined, 0, 'x', 60, 900, 99999]) assert.equal(row.idTokenTtlOf({ get: () => v }), idTokenTTL({ get: () => v }), String(v));
    // The thumbprint is RFC 7638's, as jwks.ts computes it.
    const { computeThumbprint } = require('oauth2/src/jwks.ts');
    const parsed = signingKeys.parseSigningKey('k1', PEM_A).key;
    assert.equal(signingKeys.publicThumbprint(parsed), computeThumbprint({ kty: 'RSA', n: parsed.publicJwk.n, e: parsed.publicJwk.e }));
  });

  it('[PSKR2] while a change of the key root is declared: every act refused before a key is generated, unless forced (the guard named, the change said)', async () => {
    const { KEY_ROOT_CHECK_ROW } = require('business/src/keys/keyRootGuard.ts');
    const { keyRootCheck } = require('business/src/keys/keyRoot.ts');
    const db = memoryKv();
    const config = reader();
    const first = await row.signingKeysAct(db, config, 'pssk-a', 'generate', BY, { coreInfos: await currentCores(db) });
    assert.equal(first.keyRootChangeDeclared, false);
    const c1 = keyRootCheck(ROOT);
    const c2 = keyRootCheck('pskr2-a-new-key-root-' + 'n'.repeat(24));
    await db.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [c1, c2], writtenAt: Date.now(), coreId: 'pssk-a', change: { from: c1, to: c2, startedAt: Date.now(), by: 'pssk-a' } }));
    const raw = await db.getPlatformKv(pc.ROW_PREFIX + KEY);
    for (const [action, kid] of [['generate'], ['promote', first.kid], ['retire', first.kid], ['adopt']]) {
      await assert.rejects(row.signingKeysAct(db, config, 'pssk-a', action, BY, { kid, coreInfos: await currentCores(db), files: [{ kid: 'f1', privateKeyPem: PEM_A }] }),
        row.SigningKeysKeyRootChangeError, action);
    }
    assert.equal(await db.getPlatformKv(pc.ROW_PREFIX + KEY), raw, 'nothing written');
    const forced = await row.signingKeysAct(db, config, 'pssk-a', 'generate', BY, { coreInfos: await currentCores(db), force: true });
    assert.equal(forced.keyRootChangeDeclared, true);
    assert.equal(forced.forced, true);
    assert.deepEqual(forced.overridden, [row.KEY_ROOT_CHANGE_GUARD]);
    assert.equal(forced.keysAfter.length, 2);
  });

  it('[PSSK11] the acts: the first key signs at once; a second is published, promoted after the wait with every core current and reading the row, the former retired after the id_token lifetime; force lifts the waits and is said; the last key and the signing key; four at most', async () => {
    const db = memoryKv();
    const config = reader({ 'platform:configPollSeconds': 15, 'oauth:idTokenTTL': 300 });
    const waits = row.signingKeysWaits(config);
    assert.deepEqual(waits, { publishSeconds: 330, retireSeconds: 390 });
    const t0 = Date.parse('2026-12-21T10:00:00Z');
    const act = async (action, opts = {}) => row.signingKeysAct(db, config, 'pssk-a', action, BY, { coreInfos: await currentCores(db), ...opts });
    const first = await act('generate', { now: t0 });
    assert.equal(first.keysBefore.length, 0);
    assert.equal(first.keysAfter.length, 1);
    assert.equal(first.keysAfter[0].signing, true);
    assert.equal(first.keysAfter[0].signingSince, t0, 'the only key signs at once');
    assert.match(first.kid, /^2026-12-21-[0-9a-f]{4}$/);
    assert.match(first.thumbprint, /^[A-Za-z0-9_-]{43}$/);
    // A drawn kid a stored key holds: drawn again, same day.
    const again = row.freshKid(first.kid, new Set([first.kid]));
    assert.notEqual(again, first.kid);
    assert.match(again, /^2026-12-21-[0-9a-f]{4}$/);
    assert.equal(row.freshKid('2026-12-21-0000', new Set([first.kid])), '2026-12-21-0000', 'kept when free');
    const second = await act('generate', { now: t0 + 1000 });
    assert.deepEqual(second.keysAfter.map((k) => [k.kid, k.signing]), [[first.kid, true], [second.kid, false]]);
    // Not yet published long enough: the seconds left.
    await assert.rejects(act('promote', { kid: second.kid, now: t0 + 2000 }), (err) => err instanceof row.SigningKeyNotPublishedError && err.secondsLeft === 329 && err.cores.length === 0);
    // A core that did not load the current revision.
    const behind = [...await currentCores(db), { id: 'pssk-c', release: '2.0.0-test', features: [row.PLATFORM_SIGNING_KEYS_FEATURE] }];
    await assert.rejects(row.signingKeysAct(db, config, 'pssk-a', 'promote', BY, { kid: second.kid, now: t0 + 400000, coreInfos: behind }),
      (err) => err instanceof row.SigningKeyNotPublishedError && err.secondsLeft === 0 && err.cores.join() === 'pssk-c');
    // A core of an earlier release (no feature published).
    const old = [...await currentCores(db), { id: 'pssk-old', release: '2.0.0-rc.110' }];
    await assert.rejects(row.signingKeysAct(db, config, 'pssk-a', 'promote', BY, { kid: second.kid, now: t0 + 400000, coreInfos: old }),
      (err) => err instanceof row.SigningKeysCoresBehindError && err.cores.join() === 'pssk-old');
    await assert.rejects(row.signingKeysAct(db, config, 'pssk-a', 'generate', BY, { coreInfos: old }), row.SigningKeysCoresBehindError);
    // The wait over, every core current: promoted.
    const tp = t0 + 1000 + waits.publishSeconds * 1000;
    const promoted = await act('promote', { kid: second.kid, now: tp });
    assert.equal(promoted.forced, false);
    assert.deepEqual(promoted.keysAfter.map((k) => [k.kid, k.signing]), [[second.kid, true], [first.kid, false]]);
    assert.equal(promoted.keysAfter[0].signingSince, tp);
    assert.equal(promoted.keysAfter[1].signedUntil, tp);
    // The key that signs is not promoted again, not retired while another exists.
    await assert.rejects(act('promote', { kid: second.kid }), row.SigningKeyStateError);
    await assert.rejects(act('retire', { kid: second.kid }), row.SigningKeyStateError);
    await assert.rejects(act('retire', { kid: 'nope' }), row.SigningKeyUnknownError);
    // The former key: retired once the id_tokens it signed expired.
    await assert.rejects(act('retire', { kid: first.kid, now: tp + 1000 }), (err) => err instanceof row.SigningKeyInUseError && err.secondsLeft === 389 && !err.last);
    // The wait over, but a core did not load the current revision: it may still sign with the former key.
    const lagging = [...await currentCores(db), { id: 'pssk-c', release: '2.0.0-test', features: [row.PLATFORM_SIGNING_KEYS_FEATURE] }];
    await assert.rejects(row.signingKeysAct(db, config, 'pssk-a', 'retire', BY, { kid: first.kid, now: tp + waits.retireSeconds * 1000, coreInfos: lagging }),
      (err) => err instanceof row.SigningKeyInUseError && err.secondsLeft === 0 && err.cores.join() === 'pssk-c' && !err.last && /pssk-c/.test(err.message));
    const retired = await act('retire', { kid: first.kid, now: tp + waits.retireSeconds * 1000 });
    assert.deepEqual(retired.keysAfter.map((k) => k.kid), [second.kid]);
    // A key that never signed retires at once.
    const third = await act('generate');
    assert.equal((await act('retire', { kid: third.kid })).keysAfter.length, 1);
    // Forced: the waits lifted, said in the result.
    const fourth = await act('generate');
    const forced = await act('promote', { kid: fourth.kid, force: true });
    assert.equal(forced.forced, true);
    assert.deepEqual(forced.overridden, ['not-published']);
    const forcedRetire = await act('retire', { kid: second.kid, force: true });
    assert.deepEqual(forcedRetire.overridden, ['in-use']);
    // Four at most.
    for (let i = 0; i < 3; i++) await act('generate');
    await assert.rejects(act('generate'), row.SigningKeysFullError);
    // The last key: only forced (OpenID Connect off where the row applies); the row removed.
    const list = (await act('promote', { kid: (await row.storedSigningKeys(db, config, 'pssk-a')).keys[3].kid, force: true })).keysAfter;
    for (const k of list.slice(1)) await act('retire', { kid: k.kid, force: true });
    const last = list[0].kid;
    await assert.rejects(act('retire', { kid: last }), (err) => err instanceof row.SigningKeyInUseError && err.last === true);
    const gone = await act('retire', { kid: last, force: true });
    assert.deepEqual(gone.overridden, ['last-key']);
    assert.equal(gone.after, null);
    assert.equal(await pc.getEntry(db, KEY), null);
    // Sealed: no key material in the store, a history by fingerprint.
    const dump = db.dump();
    assert.ok(!dump.includes('PRIVATE KEY') && !dump.includes('privateKeyPem'), 'sealed rows only');
  });

  it('[PSSK12] the first key while this core\'s files hold some is refused (adopt them first) unless forced; adopt keeps the files\' order with no row, appends published keys, skips a known kid or key, and writes nothing when there is nothing new', async () => {
    const db = memoryKv();
    const config = reader();
    const cores = await currentCores(db);
    await assert.rejects(row.signingKeysAct(db, config, 'pssk-a', 'generate', BY, { coreInfos: cores, filesCount: 2 }),
      (err) => err instanceof row.SigningKeysFilesNotAdoptedError && err.count === 2);
    assert.equal(await pc.getEntry(db, KEY), null, 'nothing written');
    const t = Date.now();
    const adopted = await row.signingKeysAct(db, config, 'pssk-a', 'adopt', BY, { coreInfos: cores, now: t, files: [{ kid: 'a1', privateKeyPem: PEM_A }, { kid: 'a2', privateKeyPem: PEM_B }] });
    assert.deepEqual(adopted.adopt, { added: ['a1', 'a2'], skipped: [] });
    assert.deepEqual(adopted.keysAfter.map((k) => [k.kid, k.signing, k.signingSince ?? null, k.signedUntil ?? null]), [['a1', true, t, null], ['a2', false, null, t]]);
    const other = pem();
    const again = await row.signingKeysAct(db, config, 'pssk-a', 'adopt', BY, {
      coreInfos: cores, files: [{ kid: 'a1', privateKeyPem: other }, { kid: 'b1', privateKeyPem: PEM_B }, { kid: 'b2', privateKeyPem: other }]
    });
    assert.deepEqual(again.adopt, { added: ['b2'], skipped: [{ kid: 'a1', why: 'kid' }, { kid: 'b1', why: 'thumbprint' }] });
    const raw = await db.getPlatformKv(pc.ROW_PREFIX + KEY);
    await assert.rejects(row.signingKeysAct(db, config, 'pssk-a', 'adopt', BY, { coreInfos: cores, files: [{ kid: 'a2', privateKeyPem: PEM_B }] }), row.SigningKeysNothingToAdoptError);
    assert.equal(await db.getPlatformKv(pc.ROW_PREFIX + KEY), raw, 'nothing written');
    // A file key the reader refuses: refused, no key material in the message.
    await assert.rejects(row.signingKeysAct(db, config, 'pssk-a', 'adopt', BY, { coreInfos: cores, files: [{ kid: 'c1', privateKeyPem: pem(1024) }] }),
      (err) => /1024 bits/.test(err.message) && !err.message.includes('PRIVATE'));
    // Forced: the first generate goes ahead (here the row exists already; a fresh store shows the override).
    const fresh = memoryKv();
    const forced = await row.signingKeysAct(fresh, config, 'pssk-a', 'generate', BY, { coreInfos: await currentCores(fresh), filesCount: 1, force: true });
    assert.deepEqual(forced.overridden, ['files-not-adopted']);
  });

  it('[PSSK5] one row read by two cores: an id_token signed by the first core verifies with the JWK Set the second serves', async () => {
    const db = memoryKv();
    const a = reader({ 'core:id': 'pssk-a' });
    const b = reader({ 'core:id': 'pssk-b' });
    await row.signingKeysAct(db, a, 'pssk-a', 'generate', BY, { coreInfos: await currentCores(db) });
    const stored = await pc.getEntry(db, KEY);
    const openOn = (cfg) => secrets.open('platform', cfg.get('core:id'), KEY, stored.value, stored.updatedAt, secrets.openingKey('platform', cfg));
    const onA = openOn(a);
    const onB = openOn(b);
    assert.ok(!('refused' in onA) && !('refused' in onB), 'both cores open the platform row');
    signingKeys._resetForTests();
    const keysA = signingKeys.loadSigningKeys({ get: (p) => p === 'oauth:signingKeys' ? onA.value : undefined });
    const jwt = signingKeys.signJwt(keysA[0], { iss: 'https://a.example.com', sub: 's', aud: 'c' });
    signingKeys._resetForTests();
    const setB = signingKeys.publicJwkSet(signingKeys.loadSigningKeys({ get: (p) => p === 'oauth:signingKeys' ? onB.value : undefined }));
    const [h, p, s] = jwt.split('.');
    const kid = JSON.parse(Buffer.from(h, 'base64url').toString()).kid;
    const jwk = setB.keys.find((k) => k.kid === kid);
    assert.ok(jwk != null, 'the second core publishes the key that signed');
    const publicKey = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + p), { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(s, 'base64url')));
    signingKeys._resetForTests();
  });
});

describe('[PSXO] the OAuth extension\'s options as a platform secret (unit)', function () {
  it('[PSXO1] an early sealed secret applied at a restart; plain JSON bounded in size and depth, no prototype member; the messages name the rule, never a member or a value', () => {
    const def = SCHEMA['oauth.extensionOptions'];
    assert.deepEqual(
      { secret: def.secret, sensitive: def.sensitive, ownerOnly: def.ownerOnly, stepUp: def.stepUp, replaces: def.replaces, appliesAt: def.appliesAt, early: def.early, capability: def.capability },
      { secret: true, sensitive: true, ownerOnly: true, stepUp: true, replaces: true, appliesAt: 'restart', early: true, capability: 'oauthClients' });
    assert.equal(def.localCheck, earlyLocalCheck);
    assert.equal(pc.NOT_IN_STORE['oauth.extensionOptions'], undefined, 'no longer a file-only line');
    const CANARY = 'PSXO-canary-' + 'z'.repeat(12);
    assert.equal(extensionOptionsProblem({ a: 1, b: [true, null, 'x', { c: 2.5 }] }), null);
    assert.equal(pc.valueErrors('oauth.extensionOptions', { vendor: { setting: CANARY } }), null);
    let deep = { leaf: 1 };
    for (let i = 0; i < 8; i++) deep = { [CANARY + i]: deep };
    const refused = [
      [[1], /an object/],
      ['x', /an object/],
      [JSON.parse('{"' + CANARY + '": {"__proto__": {"x": 1}}}'), /__proto__/],
      [{ [CANARY]: { constructor: 1 } }, /__proto__, constructor or prototype/],
      [{ prototype: CANARY }, /__proto__, constructor or prototype/],
      [deep, /levels deep/],
      [{ [CANARY]: 'v'.repeat(EXTENSION_OPTIONS_MAX_BYTES) }, /bytes serialised/],
      [{ [CANARY]: Infinity }, /not finite/],
      [{ [CANARY]: new Date() }, /not plain JSON/],
      [{ [CANARY + ':x']: 1 }, /holding ":"/],
      [{ [CANARY]: { ['a:' + CANARY]: true } }, /holding ":"/]
    ];
    assert.equal(extensionOptionsProblem({ 'c.d': { e: 1 } }), null, 'a dot is kept as it is');
    for (const [value, re] of refused) {
      const problem = extensionOptionsProblem(value);
      assert.match(problem ?? '', re, String(problem));
      assert.ok(!problem.includes(CANARY), 'no member named: ' + problem);
      const errors = pc.valueErrors('oauth.extensionOptions', value);
      assert.ok(errors != null && !JSON.stringify(errors).includes(CANARY));
    }
  });
});
