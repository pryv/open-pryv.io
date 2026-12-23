/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
/* global initTests, initCore, getNewFixture, coreRequest, assert */

/**
 * `bin/keys.js rekey-envelopes` on this engine's stores: the stored TOTP
 * secrets and account-transfer identities moved to new keys of their own with
 * the core running, without losing an enrolment or an identity; the start rule
 * of the per-core row; the refusals; the
 * restore of a backup made before the re-key; the API with two keys; the
 * platform store of a core refused at its start. Other accounts of the suite may
 * hold TOTP secrets under keys of their own (tests that set one): they open
 * under neither key here, and are counted as such.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');
const cuid = require('cuid');
const { getConfigSync } = require('@pryv/boiler');
const { childStorageEngineEnv } = require('test-helpers');
const { keyRootAtBoot, KEY_ROOT_CHECK_ROW, writeTransferLinksRow, transferLinksRowKey } = require('business/src/keys/keyRootGuard.ts');
const { envelopeKeysOf, envelopeKeyCheck, envelopesRowKey, parseEnvelopesRow } = require('business/src/keys/envelopeKeys.ts');
const { walkTotpSecrets, classifyEnvelope } = require('business/src/keys/envelopeRekey.ts');
const { encrypt, decrypt } = require('business/src/acme/AtRestEncryption.ts');
const TotpService = require('business/src/mfa/TotpService.ts').default;
const Profile = require('business/src/mfa/Profile.ts').default;
const { base32Decode, totpCode } = require('business/src/mfa/totp.ts');

const REPO_ROOT = path.resolve(__dirname, '../../../');
const ENV_KEY = 'services__mfa__methods__totp__secretsKey';
const ENV_PREV = 'services__mfa__methods__totp__secretsKeyPrevious';

function runCli (args, env = {}) {
  const res = spawnSync('node', [path.join(REPO_ROOT, 'bin', 'keys.js'), ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...childStorageEngineEnv(), ...env },
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 1e8
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function call (fn) {
  return new Promise((resolve, reject) => fn((err, res) => err != null ? reject(err) : resolve(res)));
}

describe('[KREA] bin/keys.js rekey-envelopes: the TOTP secrets moved to a new key', function () {
  this.timeout(0);

  let platformDB, config, coreId, rowKey, savedRow, profiles, tmp, K_DEF, K_NEW, K_OTHER, secrets, users, foreign;
  const b64 = (k) => k.toString('base64');

  /** A core start's key checks with this configuration plus `overrides` (colon paths). */
  async function boot (overrides = {}) {
    const reader = { get: (k) => (Object.prototype.hasOwnProperty.call(overrides, k) ? overrides[k] : config.get(k)) };
    const out = { log: [], warn: [] };
    await keyRootAtBoot({ kv: platformDB, config: reader, coreId, log: (m) => out.log.push(m), warn: (m) => out.warn.push(m) });
    return out;
  }
  async function refused (promise) {
    try { await promise; } catch (err) { return err; }
    assert.fail('the start should have been refused');
  }
  const totpOf = (k, p = null) => ({ 'services:mfa:methods:totp:secretsKey': k == null ? '' : b64(k), 'services:mfa:methods:totp:secretsKeyPrevious': p == null ? '' : b64(p) });
  const envOf = (k, p = null) => ({ [ENV_KEY]: k == null ? '' : b64(k), [ENV_PREV]: p == null ? '' : b64(p) });
  const entry = async () => parseEnvelopesRow(await platformDB.getPlatformKv(rowKey))?.purposes?.totp ?? null;
  const readProfile = async (u) => call((cb) => profiles.findOne({ id: u.id }, { id: 'private' }, null, cb));
  const writeMfa = async (u, mfa) => {
    const existing = await readProfile(u);
    if (existing == null) await call((cb) => profiles.insertOne({ id: u.id }, { id: 'private', data: { mfa } }, cb));
    else await call((cb) => profiles.updateOne({ id: u.id }, { id: 'private' }, { data: { mfa } }, cb));
  };
  function assertNoSecret (text, what) {
    for (const s of secrets) assert.ok(!text.includes(s), what + ' prints a secret');
  }
  /** A code of the user's authenticator, accepted by a TOTP method under `cfg` from the stored enrolment. */
  async function codeAccepted (u, cfg) {
    const stored = (await readProfile(u)).data.mfa;
    const profile = new Profile(stored.content, stored.recoveryCodes, stored.method, stored.totp);
    const code = totpCode(base32Decode(u.secret), { digits: 6, periodSeconds: 30 });
    const svc = new TotpService(cfg);
    await svc.verify(u.username, profile, { headers: {}, body: { code } });
    // the same code again: refused by the replay guard
    await assert.rejects(svc.verify(u.username, profile, { headers: {}, body: { code } }), /invalid/i);
  }

  before(async function () {
    await initTests();
    await initCore();
    platformDB = require('storages').platformDB;
    config = getConfigSync();
    coreId = String(config.get('core:id') || 'single');
    rowKey = envelopesRowKey(coreId);
    profiles = (await require('storage').getStorageLayer()).profile;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-rekey-'));
    K_DEF = envelopeKeysOf(config, 'totp').current;
    assert.ok(K_DEF != null, 'the test configuration has a TOTP key (derived from its root)');
    K_NEW = crypto.randomBytes(32);
    K_OTHER = crypto.randomBytes(32);
    // This core's row as this suite starts: the key in effect only.
    savedRow = await platformDB.getPlatformKv(rowKey);
    await platformDB.deletePlatformKv(rowKey);
    await boot();
    assert.deepEqual(await entry(), { key: envelopeKeyCheck(K_DEF) });

    // Accounts: a confirmed TOTP enrolment, a pending one, an SMS enrolment, none.
    const fixtures = getNewFixture();
    users = [];
    for (const kind of ['totp', 'pending', 'sms', 'none']) {
      const username = 'krea' + kind + cuid().slice(-8).toLowerCase();
      const user = await fixtures.user(username);
      const u = { id: user.attrs.id, username, kind };
      if (kind === 'totp' || kind === 'pending') {
        const profile = new Profile();
        const extra = await new TotpService({}).enroll(username, profile, {});
        u.secret = extra.secret;
        await writeMfa(u, { content: {}, recoveryCodes: ['digest-a', 'digest-b'], method: 'totp', totp: { ...profile.totp, confirmedAt: kind === 'totp' ? Date.now() : null } });
      } else if (kind === 'sms') {
        await writeMfa(u, { content: { phone: '+41000000000' }, recoveryCodes: ['digest-c'], method: 'sms' });
      }
      users.push(u);
    }
    // The accounts of other tests whose secrets are under keys of their own.
    const { getUsersLocalIndex } = require('storage');
    const all = Object.entries(await (await getUsersLocalIndex()).getAllByUsername()).map(([username, id]) => ({ id, username }));
    foreign = (await walkTotpSecrets({ profileStorage: profiles, users: all, keys: { current: K_DEF, previous: null }, mode: 'count' })).unopened;
    secrets = [];
    for (const k of [K_DEF, K_NEW, K_OTHER]) secrets.push(b64(k), k.toString('hex'), k.toString('base64url'));
    for (const u of users) if (u.secret != null) secrets.push(u.secret, (await readProfile(u)).data.mfa.totp.secret);
  });

  after(async () => {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (savedRow == null) await platformDB.deletePlatformKv(rowKey);
    else await platformDB.setPlatformKv(rowKey, savedRow);
  });

  let fragment;

  it('[KRE5] `prepare`: a new random key and the key in effect as previous, in a new 0600 file only; refused while a previous key is set or without the recorded root', async () => {
    const out = path.join(tmp, 'rekey.yml');
    const res = runCli(['rekey-envelopes', 'prepare', '--out', out]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    const text = fs.readFileSync(out, 'utf8');
    fragment = yaml.load(text).services.mfa.methods.totp;
    assert.equal(Buffer.from(fragment.secretsKey, 'base64').length, 32);
    assert.equal(fragment.secretsKeyPrevious, b64(K_DEF), 'the previous key is the key the rows are under (derived from the root here)');
    assert.ok(text.includes(envelopeKeyCheck(Buffer.from(fragment.secretsKey, 'base64'))) && text.includes(envelopeKeyCheck(K_DEF)), 'the check values');
    assert.ok(res.stdout.includes(envelopeKeyCheck(K_DEF)));
    secrets.push(fragment.secretsKey);
    assertNoSecret(res.stdout + res.stderr, 'prepare');
    // never overwritten; refused while a previous key is set
    assert.match(runCli(['rekey-envelopes', 'prepare', '--out', out]).stderr, /exists/);
    const twice = runCli(['rekey-envelopes', 'prepare', '--out', path.join(tmp, 'rekey2.yml')], envOf(K_NEW, K_DEF));
    assert.equal(twice.status, 2, twice.stdout + twice.stderr);
    assert.match(twice.stderr, /secretsKeyPrevious is already set: one re-key at a time/);
    assert.ok(!fs.existsSync(path.join(tmp, 'rekey2.yml')));
    // without the recorded root
    const checkRow = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    await platformDB.deletePlatformKv(KEY_ROOT_CHECK_ROW);
    try {
      const absent = runCli(['rekey-envelopes', 'prepare', '--out', path.join(tmp, 'rekey3.yml')]);
      assert.equal(absent.status, 2, absent.stdout + absent.stderr);
      assert.match(absent.stderr, /does not record the key root in effect \(absent\)/);
      assert.ok(!fs.existsSync(path.join(tmp, 'rekey3.yml')));
    } finally {
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, checkRow);
    }
  });

  it('[KREA1] the whole procedure: dual read from the restart, a dry run that changes nothing, the run, then the previous key removed: every code still verifies', async () => {
    K_NEW = Buffer.from(fragment.secretsKey, 'base64');
    const env = envOf(K_NEW, K_DEF);
    // the run before this core's start recorded the re-key: refused
    const early = runCli(['rekey-envelopes', 'run'], env);
    assert.equal(early.status, 2, early.stdout + early.stderr);
    assert.match(early.stderr, /no re-key of the TOTP secrets .* is recorded for this core/);
    // the restart with the fragment: the re-key opens, the codes verify under both keys
    const started = await boot(totpOf(K_NEW, K_DEF));
    assert.match(started.log.join('\n'), /a re-key of the TOTP secrets is open on this core/);
    assert.deepEqual(await entry(), { key: envelopeKeyCheck(K_NEW), rekey: { from: envelopeKeyCheck(K_DEF), to: envelopeKeyCheck(K_NEW), startedAt: (await entry()).rekey.startedAt } });
    const totpUser = users.find((u) => u.kind === 'totp');
    await codeAccepted(totpUser, { secretsKey: b64(K_NEW), secretsKeyPrevious: b64(K_DEF) });

    // `forget` while the re-key is in progress: the rows the previous key opens are named, nothing recorded without --lose-previous
    const rowOpen = await platformDB.getPlatformKv(rowKey);
    const forgetEarly = runCli(['rekey-envelopes', 'forget', '--purpose', 'totp', '--yes'], env);
    assert.equal(forgetEarly.status, 2, forgetEarly.stdout + forgetEarly.stderr);
    assert.match(forgetEarly.stdout, /[1-9]\d* of them open under services\.mfa\.methods\.totp\.secretsKeyPrevious: .* moves them to the key in effect without loss/);
    assert.match(forgetEarly.stderr, /open under services\.mfa\.methods\.totp\.secretsKeyPrevious: nothing recorded\. .*add --lose-previous to record them as lost/);
    assert.equal(await platformDB.getPlatformKv(rowKey), rowOpen, 'nothing recorded');
    assertNoSecret(forgetEarly.stdout + forgetEarly.stderr, 'forget during a re-key');

    // a dry run: nothing changes, byte for byte
    const before = await Promise.all(users.map(readProfile));
    const rowBefore = await platformDB.getPlatformKv(rowKey);
    const dry = runCli(['rekey-envelopes', 'run', '--dry-run'], env);
    assert.equal(dry.status, foreign.length > 0 ? 2 : 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /dry run, nothing written: \d+ would be sealed again/);
    assert.deepEqual(await Promise.all(users.map(readProfile)), before);
    assert.equal(await platformDB.getPlatformKv(rowKey), rowBefore, 'a dry run writes no row');

    // the run
    const accept = foreign.length > 0 ? ['--accept-unopened'] : [];
    const run = runCli(['rekey-envelopes', 'run', ...accept], env);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /sealed again (\d+)/);
    assert.ok(Number(/sealed again (\d+)/.exec(run.stdout)[1]) >= 2);
    assert.match(run.stdout, /left under the previous key 0/);
    assert.match(run.stdout, /recorded done on this core/);
    assertNoSecret(run.stdout + run.stderr, 'run');
    for (const id of foreign) assert.ok(run.stderr.includes(id), 'the account of another test is listed as unopened');
    for (const [i, u] of users.entries()) {
      const after = await readProfile(u);
      if (u.secret == null) {
        assert.deepEqual(after, before[i], u.kind + ': untouched');
        continue;
      }
      assert.equal(classifyEnvelope(after.data.mfa.totp.secret, { current: K_NEW, previous: K_DEF }), 'current', u.kind);
      assert.equal(decrypt(after.data.mfa.totp.secret, K_NEW).toString(), u.secret);
      assert.deepEqual({ ...after.data.mfa.totp, secret: null }, { ...before[i].data.mfa.totp, secret: null }, u.kind + ': the rest of the enrolment kept');
      assert.deepEqual(after.data.mfa.recoveryCodes, before[i].data.mfa.recoveryCodes);
    }
    const done = await entry();
    assert.ok(done.rekey.doneAt > 0, JSON.stringify(done));
    assert.equal(done.rekey.left, 0);
    for (const k of [K_DEF, K_NEW]) assert.ok(!(await platformDB.getPlatformKv(rowKey)).includes(b64(k)), 'no key in the row');

    // the same authenticator, with the new key only
    await codeAccepted(totpUser, { secretsKey: b64(K_NEW) });
    // status: this core done, nothing left under the previous key
    const status = runCli(['rekey-envelopes', 'status', '--json', '--purposes', 'totp'], env);
    assert.equal(status.status, foreign.length > 0 ? 2 : 0, status.stdout + status.stderr);
    const parsed = JSON.parse(status.stdout).purposes.totp;
    assert.equal(parsed.thisCore.underPrevious, 0);
    assert.equal(parsed.thisCore.unopened, foreign.length);
    assert.equal(parsed.cores.find((c) => c.id === coreId).state, 'done');
    // rows opening under neither key (accepted) do not hold the removal
    if (parsed.cores.filter((c) => c.listed !== false).length === 1) assert.equal(parsed.removable, true);
    assertNoSecret(status.stdout + status.stderr, 'status');
    const text = runCli(['rekey-envelopes', 'status', '--purposes', 'totp'], env);
    assert.match(text.stdout, new RegExp(coreId + ': done'));
    // `bin/keys.js status` shows the state
    const keysStatus = runCli(['status', '--json'], env);
    assert.equal(JSON.parse(keysStatus.stdout).envelopes.totp.rekey, 'done');

    // the previous key removed: the start passes, codes verify; a second run (previous set again) re-seals nothing
    await boot(totpOf(K_NEW));
    const again = runCli(['rekey-envelopes', 'run', ...accept], env);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /sealed again 0,/);

    // the trail record: check values and counts only
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true) {
      const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.keys.envelopesRekeyed'] }]] }] }))
        .map((e) => e.content.record);
      assert.ok(records.length >= 2, JSON.stringify(records));
      const rec = records.find((r) => r.purposes?.totp?.resealed >= 2);
      assert.ok(rec != null, JSON.stringify(records));
      assert.equal(rec.purposes.totp.from, envelopeKeyCheck(K_DEF));
      assert.equal(rec.purposes.totp.to, envelopeKeyCheck(K_NEW));
      assert.equal(rec.purposes.totp.left, 0);
      const all = JSON.stringify(records);
      assertNoSecret(all, 'the trail');
      for (const u of users) assert.ok(!all.includes(u.id), 'no account id in the trail');
    }
  });

  it('[KREA2] refusals and leftovers: no previous key, a wrong previous key, one damaged row (done only with --accept-unopened)', async () => {
    const noPrev = runCli(['rekey-envelopes', 'run'], envOf(K_NEW));
    assert.equal(noPrev.status, 2, noPrev.stdout + noPrev.stderr);
    assert.match(noPrev.stderr, /secretsKeyPrevious is not set in this configuration: nothing to re-key from/);
    const before = await Promise.all(users.map(readProfile));
    const wrong = runCli(['rekey-envelopes', 'run'], envOf(K_NEW, K_OTHER));
    assert.equal(wrong.status, 2, wrong.stdout + wrong.stderr);
    assert.match(wrong.stderr, /no re-key of the TOTP secrets/);
    assert.deepEqual(await Promise.all(users.map(readProfile)), before, 'no row touched');

    // The way back (DEF in effect again, NEW as previous), with one damaged row on the way.
    await boot(totpOf(K_DEF, K_NEW));
    assert.equal((await entry()).rekey.from, envelopeKeyCheck(K_NEW));
    const damaged = users.find((u) => u.kind === 'pending');
    const kept = (await readProfile(damaged)).data.mfa.totp.secret;
    await call((cb) => profiles.compareAndSetJson({ id: damaged.id }, { id: 'private' }, [{ path: ['data', 'mfa', 'totp', 'secret'], eq: kept }],
      [{ path: ['data', 'mfa', 'totp', 'secret'], value: encrypt(damaged.secret, K_OTHER) }], cb));
    const env = envOf(K_DEF, K_NEW);
    const left = runCli(['rekey-envelopes', 'run'], env);
    assert.equal(left.status, 2, left.stdout + left.stderr);
    assert.match(left.stdout, /left under the previous key 0, opening under neither key [1-9]/);
    assert.match(left.stdout, /is not done on this core/);
    assert.ok(left.stderr.includes(damaged.id), 'the damaged row is listed (by account id)');
    assert.equal((await entry()).rekey.doneAt, undefined);
    // the previous key removed now: refused
    const err = await refused(boot(totpOf(K_DEF)));
    assert.match(err.message, /not recorded done/);
    const accepted = runCli(['rekey-envelopes', 'run', '--accept-unopened'], env);
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    const e = await entry();
    assert.ok(e.rekey.doneAt > 0);
    assert.ok(e.rekey.acceptedUnopened >= 1);
    // status: the accepted row still listed (exit 2), and the previous key can be removed
    const st = runCli(['rekey-envelopes', 'status', '--json', '--purposes', 'totp'], env);
    assert.equal(st.status, 2, st.stdout + st.stderr);
    const stTotp = JSON.parse(st.stdout).purposes.totp;
    assert.ok(stTotp.thisCore.unopened >= 1);
    assert.equal(stTotp.cores.find((c) => c.id === coreId).state, 'done');
    if (stTotp.cores.filter((c) => c.listed !== false).length === 1) assert.equal(stTotp.removable, true, JSON.stringify(stTotp));
    assert.match(runCli(['rekey-envelopes', 'status', '--purposes', 'totp'], env).stdout, /can be removed from every core: (the case now\. \(\d+ row\(s\) of this core opening under neither key are not helped by it\.\)|not yet)/);
    assertNoSecret(left.stdout + left.stderr + accepted.stdout + accepted.stderr, 'run (damaged row)');
    // back to the stock configuration (its key derived from the root, the same key)
    await boot();
    await codeAccepted(users.find((u) => u.kind === 'totp'), {});
    // the damaged row repaired for what follows
    const stillDamaged = (await readProfile(damaged)).data.mfa.totp.secret;
    await call((cb) => profiles.compareAndSetJson({ id: damaged.id }, { id: 'private' }, [{ path: ['data', 'mfa', 'totp', 'secret'], eq: stillDamaged }],
      [{ path: ['data', 'mfa', 'totp', 'secret'], value: encrypt(damaged.secret, K_DEF) }], cb));
    assert.equal(classifyEnvelope((await readProfile(damaged)).data.mfa.totp.secret, { current: K_DEF, previous: null }), 'current');
  });

  it('[KREA3] the start guard: a key replaced without its former value is refused; `forget` records the loss and the core starts', async () => {
    const err = await refused(boot(totpOf(K_OTHER)));
    assert.match(err.message, /the key of the TOTP secrets changed and its former value is not in services\.mfa\.methods\.totp\.secretsKeyPrevious/);
    assertNoSecret(err.message, 'the refusal');
    const dry = runCli(['rekey-envelopes', 'forget', '--purpose', 'totp'], envOf(K_OTHER));
    assert.equal(dry.status, 2, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /\d+ row\(s\) of this core do not open under the key in effect/);
    assert.match(dry.stdout, /Nothing recorded: confirm with --yes/);
    await refused(boot(totpOf(K_OTHER)));
    const yes = runCli(['rekey-envelopes', 'forget', '--purpose', 'totp', '--yes'], envOf(K_OTHER));
    assert.equal(yes.status, 0, yes.stdout + yes.stderr);
    const e = await entry();
    assert.equal(e.key, envelopeKeyCheck(K_OTHER));
    assert.ok(e.rekey.lossAccepted >= 2, JSON.stringify(e));
    await boot(totpOf(K_OTHER));
    assertNoSecret(dry.stdout + dry.stderr + yes.stdout + yes.stderr, 'forget');
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true) {
      const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.keys.envelopesRekeyed'] }]] }] }))
        .map((r) => r.content.record);
      assert.ok(records.some((r) => r.forgotten === true && r.purposes.totp.lossAccepted === e.rekey.lossAccepted), JSON.stringify(records));
    }
    // back to the stock key: a re-key from OTHER (nothing under it) to the key derived from the root
    await boot(totpOf(K_DEF, K_OTHER));
    const back = runCli(['rekey-envelopes', 'run', '--accept-unopened'], envOf(K_DEF, K_OTHER));
    assert.equal(back.status, 0, back.stdout + back.stderr);
    await boot();
    assert.equal((await entry()).key, envelopeKeyCheck(K_DEF));

    // `--lose-previous`: only with --yes; during a re-key it records the rows the previous key opens as lost
    const usage = runCli(['rekey-envelopes', 'forget', '--purpose', 'totp', '--lose-previous'], envOf(K_NEW, K_DEF));
    assert.equal(usage.status, 1, usage.stdout + usage.stderr);
    assert.match(usage.stderr, /--lose-previous goes with --yes/);
    await boot(totpOf(K_NEW, K_DEF));
    assert.equal((await entry()).rekey.from, envelopeKeyCheck(K_DEF), 'a re-key from the key the rows are under');
    const lose = runCli(['rekey-envelopes', 'forget', '--purpose', 'totp', '--yes', '--lose-previous'],
      envOf(K_NEW, K_DEF));
    assert.equal(lose.status, 0, lose.stdout + lose.stderr);
    assert.match(lose.stdout, /[1-9]\d* of them open under services\.mfa\.methods\.totp\.secretsKeyPrevious/);
    const lost = await entry();
    assert.equal(lost.key, envelopeKeyCheck(K_NEW));
    assert.equal(lost.rekey.from, envelopeKeyCheck(K_DEF));
    assert.ok(lost.rekey.doneAt > 0 && lost.rekey.lossAccepted >= 2, JSON.stringify(lost));
    await boot(totpOf(K_NEW));
    assertNoSecret(usage.stdout + usage.stderr + lose.stdout + lose.stderr, 'forget --lose-previous');
    // `forget` moved nothing: the rows are still under the stock key, the way back finds them there
    await boot(totpOf(K_DEF, K_NEW));
    const home = runCli(['rekey-envelopes', 'run', '--accept-unopened'], envOf(K_DEF, K_NEW));
    assert.equal(home.status, 0, home.stdout + home.stderr);
    assert.match(home.stdout, /sealed again 0,/);
    await boot();
    assert.equal((await entry()).key, envelopeKeyCheck(K_DEF));
  });

  it('[KREA5] races on this engine: a re-enrolment between the read and the write is kept; a code consumed with the envelope read before the re-seal is refused once', async () => {
    const u = users.find((x) => x.kind === 'totp');
    const keys = { current: K_NEW, previous: K_DEF };
    const reenrolled = encrypt('REENROLLEDSECRET', K_NEW);
    const raced = await walkTotpSecrets({
      profileStorage: profiles,
      users: [u],
      keys,
      mode: 'run',
      beforeWrite: async () => {
        const env = (await readProfile(u)).data.mfa.totp.secret;
        await call((cb) => profiles.compareAndSetJson({ id: u.id }, { id: 'private' }, [{ path: ['data', 'mfa', 'totp', 'secret'], eq: env }],
          [{ path: ['data', 'mfa', 'totp', 'secret'], value: reenrolled }], cb));
      }
    });
    assert.equal(raced.resealed, 0);
    assert.equal(raced.changedMeanwhile, 1);
    assert.equal((await readProfile(u)).data.mfa.totp.secret, reenrolled, 'the re-enrolment kept');
    // put the enrolment back under DEF, re-seal it, then the step write guarded by the old envelope loses
    const old = encrypt(u.secret, K_DEF);
    await call((cb) => profiles.compareAndSetJson({ id: u.id }, { id: 'private' }, [{ path: ['data', 'mfa', 'totp', 'secret'], eq: reenrolled }],
      [{ path: ['data', 'mfa', 'totp', 'secret'], value: old }], cb));
    const run = await walkTotpSecrets({ profileStorage: profiles, users: [u], keys, mode: 'run' });
    assert.equal(run.resealed, 1);
    const stepWrite = await call((cb) => profiles.compareAndSetJson({ id: u.id }, { id: 'private' },
      [{ path: ['data', 'mfa', 'totp', 'secret'], eq: old }, { path: ['data', 'mfa', 'totp', 'lastUsedStep'], lt: 1e12 }],
      [{ path: ['data', 'mfa', 'totp', 'lastUsedStep'], value: 1 }], cb));
    assert.equal(stepWrite, false, 'the code read against the old envelope is refused');
    await codeAccepted(u, { secretsKey: b64(K_NEW), secretsKeyPrevious: b64(K_DEF) });
    // back under DEF for what follows
    const now = (await readProfile(u)).data.mfa.totp.secret;
    await call((cb) => profiles.compareAndSetJson({ id: u.id }, { id: 'private' }, [{ path: ['data', 'mfa', 'totp', 'secret'], eq: now }],
      [{ path: ['data', 'mfa', 'totp', 'secret'], value: old }], cb));
  });

  it('[KREA6] an interrupted run: both halves verify while the previous key is set; a second run completes', async () => {
    const mine = users.filter((u) => u.secret != null);
    const keys = { current: K_NEW, previous: K_DEF };
    const half = await walkTotpSecrets({ profileStorage: profiles, users: mine, keys, mode: 'run', stopAfter: 1 });
    assert.equal(half.stopped, true);
    assert.equal(half.resealed, 1);
    const classes = await Promise.all(mine.map(async (u) => classifyEnvelope((await readProfile(u)).data.mfa.totp.secret, keys)));
    assert.deepEqual(classes, ['current', 'previous']);
    for (const u of mine) {
      const stored = (await readProfile(u)).data.mfa.totp;
      const clear = (classifyEnvelope(stored.secret, keys) === 'current' ? decrypt(stored.secret, K_NEW) : decrypt(stored.secret, K_DEF)).toString();
      assert.equal(clear, u.secret);
    }
    await codeAccepted(mine[0], { secretsKey: b64(K_NEW), secretsKeyPrevious: b64(K_DEF) });
    const rest = await walkTotpSecrets({ profileStorage: profiles, users: mine, keys, mode: 'run' });
    assert.equal(rest.resealed, 1);
    assert.equal((await walkTotpSecrets({ profileStorage: profiles, users: mine, keys, mode: 'count' })).previous, 0);
    // back under DEF
    await walkTotpSecrets({ profileStorage: profiles, users: mine, keys: { current: K_DEF, previous: K_NEW }, mode: 'run' });
  });

  it('[KRER1] a restore of a backup made before the re-key: sealed again under the key in effect with the previous key set, reported without it', async () => {
    const RestoreOrchestrator = require('business/src/backup/RestoreOrchestrator.ts').default;
    const u = users.find((x) => x.kind === 'totp');
    const item = await readProfile(u);
    assert.equal(classifyEnvelope(item.data.mfa.totp.secret, { current: K_DEF, previous: null }), 'current', 'the backup holds the envelope under the former key');
    const logs = { warn: [], info: [] };
    const orchestrator = new RestoreOrchestrator();
    orchestrator.logger = { warn: (m) => logs.warn.push(m), info: (m) => logs.info.push(m), error: () => {}, debug: () => {} };
    // without the previous key: kept as it is, reported
    orchestrator.totpKeys = { current: K_NEW, previous: null };
    const asIs = await orchestrator._resealTotpSecret([item, { id: 'public', data: {} }], u.id);
    assert.equal(asIs[0].data.mfa.totp.secret, item.data.mfa.totp.secret);
    assert.match(logs.warn.join('\n'), new RegExp('the TOTP secret of user ' + u.id + ' opens under neither'));
    // with it: sealed again, the rest of the item kept
    orchestrator.totpKeys = { current: K_NEW, previous: K_DEF };
    const resealed = await orchestrator._resealTotpSecret([item, { id: 'public', data: {} }], u.id);
    assert.equal(decrypt(resealed[0].data.mfa.totp.secret, K_NEW).toString(), u.secret);
    assert.deepEqual({ ...resealed[0].data.mfa.totp, secret: null }, { ...item.data.mfa.totp, secret: null });
    assert.deepEqual(resealed[1], { id: 'public', data: {} });
    assert.equal(item.data.mfa.totp.secret, (await readProfile(u)).data.mfa.totp.secret, 'the input is not changed');
    // under the key in effect already: as it is
    orchestrator.totpKeys = { current: K_DEF, previous: null };
    assert.equal((await orchestrator._resealTotpSecret([item], u.id))[0], item);
    assertNoSecret(logs.warn.join('\n') + logs.info.join('\n'), 'the restore report');
  });

  it('[KRER2] a restore through the orchestrator: a TOTP secret backed up under the former key is stored under the key in effect', async () => {
    const BackupOrchestrator = require('business/src/backup/BackupOrchestrator.ts').default;
    const RestoreOrchestrator = require('business/src/backup/RestoreOrchestrator.ts').default;
    const backupIO = require('storages/interfaces/backup/index.ts');
    const u = users.find((x) => x.kind === 'totp');
    const backedUp = (await readProfile(u)).data.mfa.totp;
    assert.equal(classifyEnvelope(backedUp.secret, { current: K_DEF, previous: null }), 'current', 'backed up under the former key');
    const dir = fs.mkdtempSync(path.join(tmp, 'krer2-'));
    const backup = new BackupOrchestrator();
    await backup.init();
    await backup.backupUser(u.id, backupIO.createFilesystemBackupWriter(dir, { maxChunkSize: 50 * 1024 * 1024, compress: true }));
    const reader = backupIO.createFilesystemBackupReader(dir, {});
    const restore = await new RestoreOrchestrator().init();
    restore.totpKeys = { current: K_NEW, previous: K_DEF };
    try {
      await restore.restoreUser(u.id, reader, { overwrite: true, skipPlatform: true });
    } finally {
      await reader.close();
    }
    const stored = (await readProfile(u)).data.mfa.totp;
    assert.equal(classifyEnvelope(stored.secret, { current: K_NEW, previous: null }), 'current', 'stored under the key in effect');
    assert.equal(decrypt(stored.secret, K_NEW).toString(), u.secret);
    assert.deepEqual({ ...stored, secret: null }, { ...backedUp, secret: null }, 'the rest of the enrolment restored as backed up');
    // back under DEF for what follows
    await call((cb) => profiles.compareAndSetJson({ id: u.id }, { id: 'private' }, [{ path: ['data', 'mfa', 'totp', 'secret'], eq: stored.secret }],
      [{ path: ['data', 'mfa', 'totp', 'secret'], value: encrypt(u.secret, K_DEF) }], cb));
  });

  it('[KREA7] through the API with two keys: codes verify while the row is under the previous key and after the move; a sign-in opened before its row moves is refused as changed', async () => {
    const { injectTestConfigSnapshot } = require('test-helpers');
    const { _resetMFASingletons } = require('business/src/mfa/index.ts');
    const K_A = crypto.randomBytes(32);
    const K_B = crypto.randomBytes(32);
    secrets.push(b64(K_A), b64(K_B));
    const mfaConfig = (totp) => ({
      services: { mfa: { active: true, defaultMethod: 'totp', methods: { totp: { active: true, digits: 6, periodSeconds: 30, driftSteps: 1, ...totp }, sms: { active: false } }, sessions: { ttlSeconds: 1800 } } }
    });
    const username = 'kreaapi' + cuid().slice(-8).toLowerCase();
    const password = 'krea-api-pwd-123';
    const personalToken = cuid();
    const fixtureUser = await getNewFixture().user(username, { password });
    await fixtureUser.access({ type: 'personal', token: personalToken, name: 'pryv-test' });
    await fixtureUser.session(personalToken);
    const u = { id: fixtureUser.attrs.id, username };
    const login = () => coreRequest.post(`/${username}/auth/login`).set('Origin', 'http://test.pryv.local').send({ username, password, appId: 'pryv-test' });
    const verify = (mfaToken, code) => coreRequest.post(`/${username}/mfa/verify`).set('Authorization', mfaToken).send({ code });
    const codeAt = (secret, step) => totpCode(base32Decode(secret), { time: step * 30, periodSeconds: 30, digits: 6 });
    let restoreConfig = injectTestConfigSnapshot(mfaConfig({ secretsKey: b64(K_A) }));
    try {
      await _resetMFASingletons();
      // Steps S-1 (enrolment), S and S+1 (a drift of one step accepts them for the next minute).
      const left = 30 - (Math.floor(Date.now() / 1000) % 30);
      if (left < 10) await new Promise((resolve) => setTimeout(resolve, left * 1000 + 100));
      const S = Math.floor(Date.now() / 1000 / 30);
      const act = await coreRequest.post(`/${username}/mfa/activate`).set('Authorization', personalToken).send({ method: 'totp' });
      assert.equal(act.status, 200, JSON.stringify(act.body));
      const secret = act.body.secret;
      secrets.push(secret);
      const confirm = await coreRequest.post(`/${username}/mfa/confirm`).set('Authorization', act.body.mfaToken).send({ code: codeAt(secret, S - 1) });
      assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
      assert.equal(classifyEnvelope((await readProfile(u)).data.mfa.totp.secret, { current: K_A, previous: null }), 'current');

      // The restart with a new key and the former one as previous.
      restoreConfig();
      restoreConfig = injectTestConfigSnapshot(mfaConfig({ secretsKey: b64(K_B), secretsKeyPrevious: b64(K_A) }));
      await _resetMFASingletons();
      const first = await login();
      assert.ok(first.body.mfaToken != null, JSON.stringify(first.body));
      const underPrevious = await verify(first.body.mfaToken, codeAt(secret, S));
      assert.equal(underPrevious.status, 200, 'a code verifies with the row under the previous key: ' + JSON.stringify(underPrevious.body));

      // A sign-in whose password was given before its row moves.
      const pending = await login();
      assert.ok(pending.body.mfaToken != null, JSON.stringify(pending.body));
      const moved = await walkTotpSecrets({ profileStorage: profiles, users: [u], keys: { current: K_B, previous: K_A }, mode: 'run' });
      assert.equal(moved.resealed, 1);
      const changed = await verify(pending.body.mfaToken, codeAt(secret, S + 1));
      assert.equal(changed.status, 401, JSON.stringify(changed.body));
      assert.match(changed.body.error.message, /enrolment changed since login/);

      // Signed in again: the same authenticator, the row under the new key.
      const again = await login();
      const afterMove = await verify(again.body.mfaToken, codeAt(secret, S + 1));
      assert.equal(afterMove.status, 200, 'a code verifies after the move: ' + JSON.stringify(afterMove.body));
      assert.equal(classifyEnvelope((await readProfile(u)).data.mfa.totp.secret, { current: K_B, previous: null }), 'current');
    } finally {
      restoreConfig();
      await _resetMFASingletons();
    }
  });

  it('[KREA8] a core refused at its start, its own rqlited stopped: `rekey-envelopes` starts that rqlited for ' +
    'the command and stops it; refused on a core starting, never started or with a join pending; the other ' +
    'commands never start it', async function () {
    const rqliteProcess = require('storages/engines/rqlite/src/rqliteProcess.ts');
    const { DBrqlite } = require('storages/engines/rqlite/src/DBrqlite.ts');
    const { readAuthConfig } = require('storages/engines/rqlite/src/auth.ts');
    const { envelopesAtBoot } = require('business/src/keys/envelopeKeys.ts');
    if (rqliteProcess.isRunning()) this.skip();
    let bin = path.resolve(REPO_ROOT, config.get('storages:engines:rqlite:binPath') || 'bin-ext/rqlited');
    if (!fs.existsSync(bin)) {
      const which = spawnSync('which', ['rqlited'], { encoding: 'utf8' });
      if (which.status !== 0 || which.stdout.trim() === '') this.skip();
      bin = which.stdout.trim();
    }
    const [httpPort, raftPort] = await freePorts(2);
    const url = `http://localhost:${httpPort}`;
    const dataDir = fs.mkdtempSync(path.join(tmp, 'rqlite-'));
    const engine = { ...(config.get('storages:engines:rqlite') || {}), url, raftPort, dataDir, binPath: bin, external: false, logFile: path.join(tmp, 'rqlited-krea8.log') };
    const reader = { get: (k) => (k === 'storages:engines:rqlite' ? engine : config.get(k)) };
    const quiet = () => {};
    const startStore = async () => {
      await rqliteProcess.start(rqliteProcess.startOptionsFromConfig(reader, quiet, quiet));
      const db = new DBrqlite(url, { auth: readAuthConfig(engine.auth) });
      await db.init();
      return db;
    };
    const bootWith = (kv, k) => envelopesAtBoot({ kv, config: { get: (key) => totpOf(k)[key] ?? config.get(key) }, coreId, log: quiet, warn: quiet });
    const cliEnv = {
      storages__platform__engine: 'rqlite',
      storages__engines__rqlite__url: url,
      storages__engines__rqlite__raftPort: String(raftPort),
      storages__engines__rqlite__dataDir: dataDir,
      storages__engines__rqlite__binPath: bin,
      // no log file: the rqlited the tool starts writes to <dataDir>.keys-tool.log, never to the tool's streams
      storages__engines__rqlite__logFile: '',
      ...envOf(K_OTHER)
    };
    try {
      let db = await startStore();
      await bootWith(db, K_DEF);
      await assert.rejects(bootWith(db, K_OTHER), /changed and its former value is not in services\.mfa\.methods\.totp\.secretsKeyPrevious/);
      // as the refused master does: its rqlited stopped
      await db.close();
      await rqliteProcess.stop(quiet, quiet);
      assert.equal(await rqliteProcess.answersAt(url), false);

      const res = runCli(['rekey-envelopes', 'forget', '--purpose', 'totp', '--yes'], cliEnv);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stderr, /no platform store answers at http:\/\/localhost:\d+ .*starting its rqlited for this command/);
      assert.match(res.stdout, /Recorded on this core: the key in effect is the key of the TOTP secrets/);
      assert.ok(!res.stdout.includes('[rqlited]'), 'the output of rqlited is not on stdout');
      // rqlited's own output goes to a file next to the data dir, not to the tool's stderr (a pipe there can close).
      const toolLog = dataDir + '.keys-tool.log';
      assert.ok(res.stderr.includes('rqlited output: ' + toolLog), res.stderr);
      assert.match(fs.readFileSync(toolLog, 'utf8'), /\[store\]/, 'rqlited logged to its file');
      assert.doesNotMatch(res.stderr, /\[store\]/, 'nothing of rqlited\'s own log on the tool\'s stderr');
      assertNoSecret(res.stdout + res.stderr, 'forget with its own rqlited');
      assert.equal(await rqliteProcess.answersAt(url), false, 'the rqlited the tool started is stopped');

      // The same path with --json: stdout holds the JSON and nothing else.
      const st = runCli(['rekey-envelopes', 'status', '--json'], cliEnv);
      assert.ok([0, 2].includes(st.status), st.stdout + st.stderr);
      assert.match(st.stderr, /starting its rqlited for this command/);
      assert.equal(JSON.parse(st.stdout).purposes.totp.keyCheck, envelopeKeyCheck(K_OTHER), st.stdout);
      assert.equal(await rqliteProcess.answersAt(url), false, 'stopped after `status` too');

      // The other commands never start it: they say the store does not answer.
      const plain = runCli(['status', '--json'], cliEnv);
      assert.match(JSON.parse(plain.stdout).platformRowError, /no platform store answers at .*start the core first/,
        plain.stdout);
      assert.ok(!plain.stderr.includes('starting its rqlited'), plain.stderr);
      assert.equal(await rqliteProcess.answersAt(url), false);

      // A process on the Raft port (the core starting): refused, nothing started.
      const holder = require('node:net').createServer();
      await new Promise((resolve, reject) => {
        holder.once('error', reject);
        holder.listen(raftPort, '127.0.0.1', resolve);
      });
      try {
        const held = runCli(['rekey-envelopes', 'status', '--json'], cliEnv);
        assert.equal(held.status, 2, held.stdout + held.stderr);
        assert.match(held.stderr, /a process holds this core's Raft port \d+: the core is starting.*Nothing started/);
        assert.equal(held.stdout, '');
      } finally {
        await new Promise((resolve) => holder.close(resolve));
      }
      assert.equal(await rqliteProcess.answersAt(url), false);

      // A join left pending: refused, the data dir untouched.
      const marker = path.join(dataDir, rqliteProcess.JOIN_PENDING_FILE);
      fs.writeFileSync(marker, 'test\n');
      const listing = fs.readdirSync(dataDir).sort();
      try {
        const pending = runCli(['rekey-envelopes', 'status'], cliEnv);
        assert.equal(pending.status, 2, pending.stdout + pending.stderr);
        assert.match(pending.stderr, /never completed its join to the platform's cluster/);
        assert.deepEqual(fs.readdirSync(dataDir).sort(), listing);
      } finally {
        fs.rmSync(marker);
      }

      // A core that never ran (an empty data dir): refused, the dir stays empty (no cluster bootstrapped nor joined).
      const empty = fs.mkdtempSync(path.join(tmp, 'rqlite-empty-'));
      const never = runCli(['rekey-envelopes', 'forget', '--purpose', 'totp', '--yes'],
        { ...cliEnv, storages__engines__rqlite__dataDir: empty });
      assert.equal(never.status, 2, never.stdout + never.stderr);
      assert.match(never.stderr, /never completed a start \(no Raft state in .*Start the core first/);
      assert.deepEqual(fs.readdirSync(empty), []);
      assert.equal(await rqliteProcess.answersAt(url), false);
      assertNoSecret(st.stdout + st.stderr + plain.stdout + plain.stderr + never.stdout + never.stderr, 'the refusals');

      db = await startStore();
      const e = parseEnvelopesRow(await db.getPlatformKv(rowKey)).purposes.totp;
      assert.equal(e.key, envelopeKeyCheck(K_OTHER));
      assert.equal(e.rekey.from, envelopeKeyCheck(K_DEF));
      assert.ok(e.rekey.doneAt > 0 && e.rekey.lossAccepted >= 0, JSON.stringify(e));
      await bootWith(db, K_OTHER);
      await db.close();
    } finally {
      if (rqliteProcess.isRunning()) await rqliteProcess.stop(quiet, quiet);
    }
  });

  it('[KREA9] a signal to `rekey-envelopes` that started the core\'s rqlited: rqlited stopped, then the exit code ' +
    'of the signal', async function () {
    const rqliteProcess = require('storages/engines/rqlite/src/rqliteProcess.ts');
    if (rqliteProcess.isRunning()) this.skip();
    let bin = path.resolve(REPO_ROOT, config.get('storages:engines:rqlite:binPath') || 'bin-ext/rqlited');
    if (!fs.existsSync(bin)) {
      const which = spawnSync('which', ['rqlited'], { encoding: 'utf8' });
      if (which.status !== 0 || which.stdout.trim() === '') this.skip();
      bin = which.stdout.trim();
    }
    const [httpPort, raftPort] = await freePorts(2);
    const url = `http://localhost:${httpPort}`;
    const dataDir = fs.mkdtempSync(path.join(tmp, 'rqlite-sig-'));
    const engine = { ...(config.get('storages:engines:rqlite') || {}), url, raftPort, dataDir, binPath: bin, external: false, logFile: path.join(tmp, 'rqlited-krea9.log') };
    const reader = { get: (k) => (k === 'storages:engines:rqlite' ? engine : config.get(k)) };
    const quiet = () => {};
    const cliEnv = {
      storages__platform__engine: 'rqlite',
      storages__engines__rqlite__url: url,
      storages__engines__rqlite__raftPort: String(raftPort),
      storages__engines__rqlite__dataDir: dataDir,
      storages__engines__rqlite__binPath: bin,
      storages__engines__rqlite__logFile: '',
      ...envOf(K_DEF)
    };
    try {
      // A core that has run (Raft state), now stopped.
      await rqliteProcess.start(rqliteProcess.startOptionsFromConfig(reader, quiet, quiet));
      await rqliteProcess.stop(quiet, quiet);
      assert.equal(await rqliteProcess.answersAt(url), false);

      // Signalled as soon as the tool says it starts rqlited (before or around the spawn), once rqlited is spawned
      // (the tool waiting for it to be ready), and once it is ready (the command using the store, which then fails
      // under it): each time rqlited is stopped before the tool exits, with the signal's code.
      const cases = [
        { signal: 'SIGINT', code: 130, on: /starting its rqlited for this command/ },
        { signal: 'SIGTERM', code: 143, on: /\[rqlited\] Starting rqlited: /, spawned: true },
        { signal: 'SIGHUP', code: 129, on: /\[rqlited\] rqlited HTTP API ready/, spawned: true, inCommand: true }
      ];
      for (const c of cases) {
        const res = await runCliSignalledOn(['rekey-envelopes', 'status'], cliEnv, c.on, c.signal);
        assert.ok(res.sent, 'the signal was sent: ' + res.stderr);
        assert.equal(res.code, c.code, `${c.signal}: exit ${res.code} (signal ${res.signal}): ${res.stderr}`);
        assert.match(res.stderr, new RegExp(`${c.signal}: stopping the rqlited this command started`));
        if (c.spawned) assert.match(res.stderr, /\[rqlited\] rqlited exited \(code=/, 'the tool saw rqlited exit');
        if (!c.inCommand) assert.doesNotMatch(res.stderr, /^Error: /m, 'the signal is what is reported');
        assert.equal(await rqliteProcess.answersAt(url), false, `${c.signal}: nothing answers on the HTTP API`);
        assert.equal(await portAnswers(raftPort), false, `${c.signal}: the Raft port is free`);
      }
      // No rqlited left behind to bind the ports late.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(await rqliteProcess.answersAt(url), false);
      assert.equal(await portAnswers(raftPort), false);
    } finally {
      if (rqliteProcess.isRunning()) await rqliteProcess.stop(quiet, quiet);
    }
  });
});

describe('[KREI] bin/keys.js rekey-envelopes: the account-transfer identities moved to a new key', function () {
  this.timeout(0);

  const { walkTransferIdentities } = require('business/src/keys/envelopeRekey.ts');
  const { createAutoDeletionState, IDENTITY_FIELD, identityContext } = require('business/src/autoDeletion/state.ts');
  const { decryptJson } = require('business/src/acme/AtRestEncryption.ts');
  const ENV_ID = 'account__autoDeletion__transfer__identitySecretsKey';
  const ENV_ID_PREV = 'account__autoDeletion__transfer__identitySecretsKeyPrevious';
  let platformDB, config, coreId, rowKey, savedRow, accountStorage, state, tmp, K_DEF, K_NEW, K_OTHER, users, all, foreign, secrets;
  const b64 = (k) => k.toString('base64');
  const identityOf = (k, p = null) => ({ 'account:autoDeletion:transfer:identitySecretsKey': k == null ? null : b64(k), 'account:autoDeletion:transfer:identitySecretsKeyPrevious': p == null ? null : b64(p) });
  const envOf = (k, p = null) => ({ [ENV_ID]: k == null ? '' : b64(k), [ENV_ID_PREV]: p == null ? '' : b64(p) });
  const entry = async () => parseEnvelopesRow(await platformDB.getPlatformKv(rowKey))?.purposes?.['transfer-identity'] ?? null;
  const history = (u) => accountStorage.getAccountFieldHistory(u.id, IDENTITY_FIELD);
  async function boot (overrides = {}) {
    const reader = { get: (k) => (Object.prototype.hasOwnProperty.call(overrides, k) ? overrides[k] : config.get(k)) };
    const out = { log: [], warn: [] };
    await keyRootAtBoot({ kv: platformDB, config: reader, coreId, log: (m) => out.log.push(m), warn: (m) => out.warn.push(m) });
    return out;
  }
  async function refused (promise) {
    try { await promise; } catch (err) { return err; }
    assert.fail('the start should have been refused');
  }
  function assertNoSecret (text, what) {
    for (const s of secrets) assert.ok(!text.includes(s), what + ' prints a secret');
  }
  const ids = (k) => ({ current: k, previous: null });
  /** Every account of this core's identities back under the stock key (`from`: where they are now). */
  async function homeFrom (from) {
    await walkTransferIdentities({ accountStorage, users: all, keys: { current: K_DEF, previous: from }, mode: 'run' });
  }

  before(async function () {
    await initTests();
    await initCore();
    platformDB = require('storages').platformDB;
    accountStorage = require('storages').userAccountStorage;
    state = createAutoDeletionState(accountStorage);
    config = getConfigSync();
    coreId = String(config.get('core:id') || 'single');
    rowKey = envelopesRowKey(coreId);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-rekey-id-'));
    K_DEF = envelopeKeysOf(config, 'transfer-identity').current;
    assert.ok(K_DEF != null, 'the test configuration has an identity key (derived from its root)');
    K_NEW = crypto.randomBytes(32);
    K_OTHER = crypto.randomBytes(32);
    savedRow = await platformDB.getPlatformKv(rowKey);
    await platformDB.deletePlatformKv(rowKey);
    await boot();
    assert.equal((await entry()).key, envelopeKeyCheck(K_DEF));
    const fixtures = getNewFixture();
    users = [];
    for (const [kind, identity] of [['named', { name: 'Ada Example', dateOfBirth: '1970-01-01' }], ['dob', { dateOfBirth: '1980-05-17' }], ['none', null]]) {
      const username = 'krei' + kind + cuid().slice(-8).toLowerCase();
      const user = await fixtures.user(username);
      const u = { id: user.attrs.id, username, kind, identity };
      if (identity != null) await state.setIdentity(u.id, identity, K_DEF, 'krei-test');
      users.push(u);
    }
    const { getUsersLocalIndex } = require('storage');
    all = Object.entries(await (await getUsersLocalIndex()).getAllByUsername()).map(([username, id]) => ({ id, username }));
    foreign = (await walkTransferIdentities({ accountStorage, users: all, keys: ids(K_DEF), mode: 'count' })).unopened;
    secrets = [];
    for (const k of [K_DEF, K_NEW, K_OTHER]) secrets.push(b64(k), k.toString('hex'), k.toString('base64url'));
    for (const u of users) if (u.identity != null) secrets.push(await accountStorage.getAccountField(u.id, IDENTITY_FIELD), ...Object.values(u.identity));
  });

  after(async () => {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (savedRow == null) await platformDB.deletePlatformKv(rowKey);
    else await platformDB.setPlatformKv(rowKey, savedRow);
  });

  it('[KREI1] the whole procedure: `prepare` for the identities, dual read from the restart, a dry run that changes nothing, the run in place, the previous key removed: every identity reads the same', async () => {
    const out = path.join(tmp, 'rekey-id.yml');
    const prep = runCli(['rekey-envelopes', 'prepare', '--out', out, '--purposes', 'transfer-identity']);
    assert.equal(prep.status, 0, prep.stdout + prep.stderr);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    const parsed = yaml.load(fs.readFileSync(out, 'utf8'));
    assert.equal(parsed.services, undefined, 'the TOTP purpose left out');
    const fragment = parsed.account.autoDeletion.transfer;
    assert.equal(fragment.identitySecretsKeyPrevious, b64(K_DEF), 'the previous key is the key the identities are under');
    K_NEW = Buffer.from(fragment.identitySecretsKey, 'base64');
    assert.equal(K_NEW.length, 32);
    secrets.push(b64(K_NEW), K_NEW.toString('hex'));
    assertNoSecret(prep.stdout + prep.stderr, 'prepare');
    const env = envOf(K_NEW, K_DEF);
    const accept = foreign.length > 0 ? ['--accept-unopened'] : [];

    // the run before the restart: refused
    const early = runCli(['rekey-envelopes', 'run', '--purposes', 'transfer-identity'], env);
    assert.equal(early.status, 2, early.stdout + early.stderr);
    assert.match(early.stderr, /no re-key of the account-transfer identities .* is recorded for this core/);
    // the restart: the re-key opens; the identities read under both keys
    const started = await boot(identityOf(K_NEW, K_DEF));
    assert.match(started.log.join('\n'), /a re-key of the account-transfer identities is open on this core/);
    const named = users.find((u) => u.kind === 'named');
    assert.deepEqual(await state.getIdentity(named.id, [K_NEW, K_DEF]), named.identity);
    // `run` without --purposes: only the purpose whose former key this configuration holds
    const dryBefore = await Promise.all(users.map(history));
    const rowBefore = await platformDB.getPlatformKv(rowKey);
    const dry = runCli(['rekey-envelopes', 'run', '--dry-run'], env);
    assert.equal(dry.status, foreign.length > 0 ? 2 : 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /account-transfer identities: dry run, nothing written: \d+ would be sealed again/);
    assert.doesNotMatch(dry.stdout, /TOTP secrets/, 'the TOTP purpose is not walked');
    assert.deepEqual(await Promise.all(users.map(history)), dryBefore, 'a dry run changes nothing');
    assert.equal(await platformDB.getPlatformKv(rowKey), rowBefore);

    const run = runCli(['rekey-envelopes', 'run', ...accept], env);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.ok(Number(/sealed again (\d+)/.exec(run.stdout)[1]) >= 2, run.stdout);
    assert.match(run.stdout, /left under the previous key 0/);
    assert.match(run.stdout, /The re-key of the account-transfer identities is recorded done on this core/);
    assertNoSecret(run.stdout + run.stderr, 'run');
    for (const [i, u] of users.entries()) {
      const after = await history(u);
      if (u.identity == null) {
        assert.deepEqual(after, dryBefore[i], 'no identity: nothing written');
        continue;
      }
      assert.equal(after.length, 1, 'one version: no history kept');
      assert.deepEqual([after[0].time, after[0].createdBy], [dryBefore[i][0].time, dryBefore[i][0].createdBy], 'same time and author');
      assert.deepEqual(decryptJson(after[0].value, K_NEW, identityContext(u.id)), u.identity);
      assert.throws(() => decryptJson(after[0].value, K_DEF, identityContext(u.id)), /authentication failed/);
    }
    const done = await entry();
    assert.ok(done.rekey.doneAt > 0 && done.rekey.left === 0, JSON.stringify(done));
    assert.equal(parseEnvelopesRow(await platformDB.getPlatformKv(rowKey)).purposes.totp.rekey, undefined, 'the TOTP purpose untouched');

    // status: this core done; the transfer links of every core not reported since this start: not removable yet
    const status = runCli(['rekey-envelopes', 'status', '--json', '--purposes', 'transfer-identity'], env);
    assert.equal(status.status, foreign.length > 0 ? 2 : 0, status.stdout + status.stderr);
    const p = JSON.parse(status.stdout).purposes['transfer-identity'];
    assert.equal(p.thisCore.underPrevious, 0);
    assert.equal(p.cores.find((c) => c.id === coreId).state, 'done');
    assert.ok(p.transferLinks != null, status.stdout);
    assert.equal(p.transferLinks.cores.find((c) => c.id === coreId).reported, false, 'no sweep pass since this start');
    assert.deepEqual([p.transferLinks.done, p.removable], [false, false], 'waits for the links mailed again');
    assertNoSecret(status.stdout + status.stderr, 'status');
    assert.equal(JSON.parse(runCli(['status', '--json'], env).stdout).envelopes['transfer-identity'].rekey, 'done');

    // the links row of this core decides: nothing waiting since this start, or released since the re-key started
    const linksKey = transferLinksRowKey(coreId);
    const linksBefore = await platformDB.getPlatformKv(linksKey);
    const single = p.cores.filter((c) => c.listed !== false).length === 1 && p.transferLinks.cores.filter((c) => c.listed !== false).length === 1;
    // the positive cases below need this core alone listed (as the test platform is): say so rather than skip them
    assert.ok(single, 'one core listed: ' + JSON.stringify({ cores: p.cores, links: p.transferLinks.cores }));
    const startedAt = done.rekey.startedAt;
    assert.equal(typeof startedAt, 'number', JSON.stringify(done));
    const withLinks = async (report) => {
      await writeTransferLinksRow(platformDB, coreId, report);
      const st = runCli(['rekey-envelopes', 'status', '--json', '--purposes', 'transfer-identity'], env);
      assert.equal(st.status, foreign.length > 0 ? 2 : 0, st.stdout + st.stderr);
      return JSON.parse(st.stdout).purposes['transfer-identity'];
    };
    try {
      const counted = await withLinks({ waiting: 0, renewed: 1, renews: true, at: Date.now() });
      assert.equal(counted.transferLinks.cores.find((c) => c.id === coreId).reported, true, JSON.stringify(counted));
      assert.deepEqual([counted.transferLinks.done, counted.removable], [true, true], JSON.stringify(counted));
      const waiting = await withLinks({ waiting: 1, renewed: 0, renews: true, at: Date.now() });
      assert.deepEqual([waiting.transferLinks.done, waiting.removable], [false, false], 'a transfer still waiting holds the removal');
      const oldRelease = await withLinks({ waiting: 0, renewed: 0, renews: false, released: true, at: startedAt - 1 });
      assert.equal(oldRelease.transferLinks.cores.find((c) => c.id === coreId).reported, false, JSON.stringify(oldRelease));
      assert.deepEqual([oldRelease.transferLinks.done, oldRelease.removable], [false, false], 'a release made before the re-key started is not counted');
      // released there with transfers still waiting: shown with the way back, holds the removal
      const left = await withLinks({ waiting: 0, renewed: 0, renews: false, released: true, left: 2, at: Date.now() });
      const leftMine = left.transferLinks.cores.find((c) => c.id === coreId);
      assert.deepEqual([leftMine.released, leftMine.left, left.transferLinks.done, left.removable], [true, 2, false, false], JSON.stringify(left));
      const leftText = runCli(['rekey-envelopes', 'status', '--purposes', 'transfer-identity'], env);
      assert.match(leftText.stdout, new RegExp(coreId + ': 2 transfer\\(s\\) were still waiting when account\\.autoDeletion\\.transfer\\.identitySecretsKeyPrevious was removed there .*put it back on that core and restart'));
      assert.match(leftText.stdout, /identitySecretsKeyPrevious can be removed from every core: not yet/);
      const released = await withLinks({ waiting: 0, renewed: 0, renews: false, released: true, at: Date.now() });
      assert.deepEqual([released.transferLinks.done, released.removable], [true, true], JSON.stringify(released));
      const text = runCli(['rekey-envelopes', 'status', '--purposes', 'transfer-identity'], env);
      assert.match(text.stdout, /identitySecretsKeyPrevious can be removed from every core: the case now/);
    } finally {
      if (linksBefore == null) await platformDB.deletePlatformKv(linksKey);
      else await platformDB.setPlatformKv(linksKey, linksBefore);
    }

    // the previous key removed: the start passes, the identities read under the new key alone; a second run re-seals nothing
    await boot(identityOf(K_NEW));
    for (const u of users) if (u.identity != null) assert.deepEqual(await state.getIdentity(u.id, [K_NEW]), u.identity);
    const again = runCli(['rekey-envelopes', 'run', '--purposes', 'transfer-identity', ...accept], env);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, /sealed again 0,/);

    // the trail record: check values and counts only, no account id
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') === true && storage?.acceptsPlatformTrail?.() === true) {
      const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      const records = (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.keys.envelopesRekeyed'] }]] }] }))
        .map((e) => e.content.record);
      const rec = records.find((r) => r.purposes?.['transfer-identity']?.resealed >= 2);
      assert.ok(rec != null, JSON.stringify(records));
      assert.equal(rec.purposes['transfer-identity'].from, envelopeKeyCheck(K_DEF));
      assert.equal(rec.purposes['transfer-identity'].to, envelopeKeyCheck(K_NEW));
      const text = JSON.stringify(records);
      assertNoSecret(text, 'the trail');
      for (const u of users) assert.ok(!text.includes(u.id), 'no account id in the trail');
    }

    // the way back to the stock key, for what follows
    await boot(identityOf(K_DEF, K_NEW));
    const back = runCli(['rekey-envelopes', 'run', '--purposes', 'transfer-identity', ...accept], envOf(K_DEF, K_NEW));
    assert.equal(back.status, 0, back.stdout + back.stderr);
    await boot();
    assert.equal((await entry()).key, envelopeKeyCheck(K_DEF));
    for (const u of users) if (u.identity != null) assert.deepEqual(await state.getIdentity(u.id, K_DEF), u.identity);
  });

  it('[KREI2] the start guard of the identities: a key replaced without its former value is refused; `forget` records the loss and the core starts', async () => {
    const err = await refused(boot(identityOf(K_OTHER)));
    assert.match(err.message, /the key of the account-transfer identities changed and its former value is not in account\.autoDeletion\.transfer\.identitySecretsKeyPrevious/);
    assert.match(err.message, /forget --purpose transfer-identity --yes/);
    assertNoSecret(err.message, 'the refusal');
    const dry = runCli(['rekey-envelopes', 'forget', '--purpose', 'transfer-identity'], envOf(K_OTHER));
    assert.equal(dry.status, 2, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /[1-9]\d* row\(s\) of this core do not open under the key in effect .*they read as no identity/);
    const yes = runCli(['rekey-envelopes', 'forget', '--purpose', 'transfer-identity', '--yes'], envOf(K_OTHER));
    assert.equal(yes.status, 0, yes.stdout + yes.stderr);
    const e = await entry();
    assert.equal(e.key, envelopeKeyCheck(K_OTHER));
    assert.ok(e.rekey.lossAccepted >= 2, JSON.stringify(e));
    await boot(identityOf(K_OTHER));
    assertNoSecret(dry.stdout + dry.stderr + yes.stdout + yes.stderr, 'forget');
    // `forget` moved nothing: the way back finds the identities under the stock key
    await boot(identityOf(K_DEF, K_OTHER));
    const home = runCli(['rekey-envelopes', 'run', '--purposes', 'transfer-identity', '--accept-unopened'], envOf(K_DEF, K_OTHER));
    assert.equal(home.status, 0, home.stdout + home.stderr);
    assert.match(home.stdout, /sealed again 0,/);
    await boot();
    assert.equal((await entry()).key, envelopeKeyCheck(K_DEF));
  });

  it('[KREI3] races on this engine: an identity given again by the holder between the read and the write is kept; one erased stays erased', async () => {
    const u = users.find((x) => x.kind === 'named');
    const keys = { current: K_NEW, previous: K_DEF };
    try {
      const raced = await walkTransferIdentities({
        accountStorage,
        users: [u],
        keys,
        mode: 'run',
        beforeWrite: async () => { await state.setIdentity(u.id, { name: 'Ada Given Again' }, K_NEW, 'krei-holder'); }
      });
      assert.deepEqual([raced.resealed, raced.changedMeanwhile, raced.current], [0, 1, 1]);
      assert.deepEqual(await state.getIdentity(u.id, K_NEW), { name: 'Ada Given Again' }, 'the identity given meanwhile kept');
      await state.setIdentity(u.id, u.identity, K_DEF, 'krei-test');
      const erased = await walkTransferIdentities({ accountStorage, users: [u], keys, mode: 'run', beforeWrite: async () => { await state.eraseIdentity(u.id); } });
      assert.equal(erased.resealed, 0);
      assert.equal(await accountStorage.getAccountField(u.id, IDENTITY_FIELD), null, 'an erased identity stays erased');
    } finally {
      await state.setIdentity(u.id, u.identity, K_DEF, 'krei-test');
    }
  });

  it('[KRER3] a restore of a backup made before the re-key: the identity sealed again under the key in effect with the previous key set (same id and another id), kept and reported without it', async () => {
    const BackupOrchestrator = require('business/src/backup/BackupOrchestrator.ts').default;
    const RestoreOrchestrator = require('business/src/backup/RestoreOrchestrator.ts').default;
    const backupIO = require('storages/interfaces/backup/index.ts');
    const u = users.find((x) => x.kind === 'named');
    const backedUp = await accountStorage.getAccountField(u.id, IDENTITY_FIELD);
    assert.equal(classifyEnvelope(backedUp, { current: K_DEF, previous: null }, identityContext(u.id)), 'current', 'backed up under the former key');
    const dir = fs.mkdtempSync(path.join(tmp, 'krer3-'));
    const backup = new BackupOrchestrator();
    await backup.init();
    await backup.backupUser(u.id, backupIO.createFilesystemBackupWriter(dir, { maxChunkSize: 50 * 1024 * 1024, compress: true }));
    const restoreWith = async (current, previous) => {
      const logs = { warn: [], info: [] };
      const reader = backupIO.createFilesystemBackupReader(dir, {});
      const restore = await new RestoreOrchestrator().init();
      restore.transferIdentityKey = current;
      restore.transferIdentityKeyPrevious = previous;
      // the orchestrator's logger, its warnings and infos captured
      restore.logger = Object.assign(Object.create(restore.logger), { warn: (m) => logs.warn.push(m), info: (m) => logs.info.push(m) });
      try {
        await restore.restoreUser(u.id, reader, { overwrite: true, skipPlatform: true });
      } finally {
        await reader.close();
      }
      return logs;
    };
    try {
      // without the previous key: kept as it is, reported
      const asIs = await restoreWith(K_NEW, null);
      assert.equal(await accountStorage.getAccountField(u.id, IDENTITY_FIELD), backedUp);
      assert.match(asIs.warn.join('\n'), new RegExp('the transfer identity of user ' + u.id + ' opens under neither the identity key in effect nor a previous one'));
      // with it: sealed again under the key in effect, bound to the account
      const resealed = await restoreWith(K_NEW, K_DEF);
      const stored = await accountStorage.getAccountField(u.id, IDENTITY_FIELD);
      assert.deepEqual(decryptJson(stored, K_NEW, identityContext(u.id)), u.identity);
      assert.match(resealed.info.join('\n'), /was sealed again under the identity key in effect/);
      assertNoSecret(asIs.warn.join('\n') + resealed.info.join('\n'), 'the restore report');
      // under another id (method level): opened under the previous key with the source id, sealed under the key in effect with the target's
      const orchestrator = new RestoreOrchestrator();
      orchestrator.logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} };
      orchestrator.transferIdentityKey = K_NEW;
      orchestrator.transferIdentityKeyPrevious = K_DEF;
      const [moved] = await orchestrator._rebindIdentityFields([{ field: IDENTITY_FIELD, value: backedUp, time: 1, createdBy: 'x' }], u.id, 'krer3-target');
      assert.deepEqual(decryptJson(moved.value, K_NEW, identityContext('krer3-target')), u.identity);
      assert.deepEqual([moved.time, moved.createdBy], [1, 'x']);
    } finally {
      await state.setIdentity(u.id, u.identity, K_DEF, 'krei-test');
    }
  });

  it('[KREI4] nothing moved off the stock key is left behind by this suite', async () => {
    // a failed test above may have left identities under K_NEW or K_OTHER: back under the stock key
    await homeFrom(K_NEW);
    await homeFrom(K_OTHER);
    const count = await walkTransferIdentities({ accountStorage, users: all, keys: ids(K_DEF), mode: 'count' });
    assert.deepEqual(count.unopened.sort(), [...foreign].sort(), 'only the identities of other tests under keys of their own');
    await boot();
    assert.equal((await entry()).key, envelopeKeyCheck(K_DEF));
  });
});

/**
 * `bin/keys.js` run asynchronously, sent `signal` once its stderr matches
 * `pattern`; resolves on close with its exit code and output.
 */
function runCliSignalledOn (args, env, pattern, signal) {
  const { spawn } = require('node:child_process');
  return new Promise((resolve, reject) => {
    const child = spawn('node', [path.join(REPO_ROOT, 'bin', 'keys.js'), ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...childStorageEngineEnv(), ...env }
    });
    let stdout = '';
    let stderr = '';
    let sent = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (!sent && pattern.test(stderr)) {
        sent = true;
        child.kill(signal);
      }
    });
    child.once('error', reject);
    child.once('close', (code, sig) => {
      clearTimeout(timer);
      resolve({ code, signal: sig, sent, stdout, stderr });
    });
  });
}

/** Whether something accepts connections on `port` of the loopback. */
function portAnswers (port) {
  const net = require('node:net');
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

/** `n` TCP ports free on this host now. */
async function freePorts (n) {
  const net = require('node:net');
  const servers = [];
  try {
    for (let i = 0; i < n; i++) {
      const s = net.createServer();
      await new Promise((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', resolve); });
      servers.push(s);
    }
    return servers.map((s) => s.address().port);
  } finally {
    await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  }
}
