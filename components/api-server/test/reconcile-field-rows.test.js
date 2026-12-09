/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
/* global initTests, initCore, assert, cuid */

/**
 * [RCFD] the unique and indexed platform rows of this core's accounts,
 * checked against their account stores and healed claim-only
 * (usersRepository.reconcileFieldRows, bin/reconcile-user-cores.js --fields).
 */

const PASSWORD = 'test-password-1';
const APP_ID = 'pryv-test-no-cors';

describe('[RCFD] platform field rows reconcile', function () {
  this.timeout(60000);
  let platform, platformDB, usersRepository, erasures, emailsContainer;
  // Accounts a test made, removed after it.
  let made;

  before(async function () {
    await initTests();
    await initCore();
    const { getUsersRepository } = require('business/src/users/index.ts');
    usersRepository = await getUsersRepository();
    platform = usersRepository.platform;
    platformDB = require('storages').platformDB;
    erasures = await require('business/src/auth/erasures.ts').getErasuresLocal();
    emailsContainer = require('business/src/emails/container.ts');
  });

  beforeEach(function () { made = []; });

  afterEach(async function () {
    for (const a of made) await removeAccount(a);
  });

  function freshName (prefix) {
    return uniqueName(prefix, 20);
  }

  async function account (prefix) {
    const { User } = require('business/src/users/index.ts');
    const uname = freshName(prefix);
    const user = new User({ username: uname, email: uname + '@example.com', password: PASSWORD, appId: APP_ID, language: 'fr', insurancenumber: '12345' });
    await usersRepository.insertOne(user);
    await platform.setUserCore(uname, platform.coreId);
    const a = { userId: user.id, uname, email: user.email };
    made.push(a);
    return a;
  }

  async function removeAccount ({ userId, uname }) {
    try {
      if (await usersRepository.usersIndex.getUsername(userId) != null) await usersRepository.deleteOne(userId, uname);
      await platform.deleteUserCore(uname);
    } catch (e) { /* best effort */ }
  }

  function fields (options = {}) {
    return usersRepository.reconcileFieldRows({ settleMs: 0, ...options });
  }

  const sortRows = (rows) => rows.map((r) => r.field + '|' + r.isUnique + '|' + r.value).sort();
  const own = (a) => platform.hashFor('username', a.uname);
  const of = (list, a) => list.filter((r) => r.userId === a.userId);

  async function addEmail (a, value, status) {
    await emailsContainer.ensureContainerStream(a.userId);
    await emailsContainer.createEmailEvent(a.userId, {
      value,
      primary: false,
      status,
      verifiedAt: status === 'verified' ? Date.now() / 1000 : null,
      verificationMethod: status === 'verified' ? 'operator' : null
    });
  }

  it('[RCF1] rows lost from the platform are reported, then restored by apply; the integrity check is clean for the account', async function () {
    const a = await account('rcfa');
    const before = sortRows(await platform.listUserRows(a.uname));
    assert.ok(before.some((r) => r.startsWith('email|true|')) && before.some((r) => r.startsWith('language|false|fr')), JSON.stringify(before));
    await platform.deleteUser(a.uname, null);
    await platform.setUserIndexedField(a.uname, 'language', 'de');

    const report = await fields({ userIds: [a.userId] });
    const rows = of(report.rows, a);
    assert.ok(rows.some((r) => r.field === 'email' && r.kind === 'unique' && r.issue === 'missing'), JSON.stringify(rows));
    assert.ok(rows.some((r) => r.field === 'language' && r.kind === 'indexed' && r.issue === 'different'), JSON.stringify(rows));
    assert.ok(rows.some((r) => r.field === 'appId' && r.kind === 'indexed' && r.issue === 'missing'), JSON.stringify(rows));
    assert.ok(rows.every((r) => r.status === 'to-heal'));
    assert.deepStrictEqual(sortRows(await platform.listUserRows(a.uname)), ['language|false|de'], 'a report writes nothing');

    const applied = await fields({ userIds: [a.userId], apply: true });
    assert.ok(of(applied.rows, a).length > 0 && of(applied.rows, a).every((r) => r.status === 'healed'), JSON.stringify(applied.rows));
    assert.deepStrictEqual(sortRows(await platform.listUserRows(a.uname)), before);
    const { errors } = await platform.checkIntegrity();
    assert.deepStrictEqual(errors.filter((e) => e.includes(a.uname) || e.includes(own(a))), []);
  });

  it('[RCF2] a unique value another account holds is a conflict: listed with its holder, never written over', async function () {
    const a = await account('rcfb');
    await platform.releaseUserUniqueValue(a.uname, 'email', a.email);
    const holder = freshName('rcfholder');
    assert.ok(await platform.setUserUniqueFieldIfNotExists(holder, 'email', a.email));
    try {
      const applied = await fields({ userIds: [a.userId], apply: true });
      assert.deepStrictEqual(of(applied.conflicts, a).map((c) => ({ field: c.field, kind: c.kind, heldBy: c.heldBy })),
        [{ field: 'email', kind: 'unique', heldBy: [platform.hashFor('username', holder)] }]);
      assert.ok(!of(applied.rows, a).some((r) => r.field === 'email'), 'not reported as missing');
      assert.strictEqual(await platform.getUniqueValueOwner('email', a.email), platform.hashFor('username', holder), 'the holder keeps it');
    } finally {
      await platform.releaseUserUniqueValue(holder, 'email', a.email);
    }
  });

  it('[RCF3] rows an account owns but does not hold are listed, none deleted; rows of a name no local account holds are not looked at', async function () {
    const a = await account('rcfc');
    const formerEmail = 'former-' + a.email;
    const ghost = freshName('rcfghost');
    assert.ok(await platform.setUserUniqueFieldIfNotExists(a.uname, 'email', formerEmail));
    await platform.setUserIndexedField(a.uname, 'retiredfield', 'x');
    await platform.setUserIndexedField(ghost, 'language', 'en');
    try {
      // Every account of the index, as a report.
      const report = await fields();
      assert.deepStrictEqual(of(report.stale, a).map((s) => s.field + '/' + s.kind).sort(), ['email/unique', 'retiredfield/indexed']);
      assert.ok(![...report.rows, ...report.stale, ...report.conflicts].some((r) => r.username === ghost));
      const applied = await fields({ userIds: [a.userId], apply: true });
      assert.deepStrictEqual(of(applied.stale, a).map((s) => s.field + '/' + s.kind).sort(), ['email/unique', 'retiredfield/indexed']);
      assert.strictEqual(await platform.getUniqueValueOwner('email', formerEmail), own(a), 'not deleted');
      assert.strictEqual(await platform.getUserIndexedField(a.uname, 'retiredfield'), 'x', 'not deleted');
      assert.strictEqual(await platform.getUserIndexedField(ghost, 'language'), 'en', 'another name\'s row untouched');
    } finally {
      await platform.deleteUserIndexedField(ghost, 'language');
      await platform.deleteUserIndexedField(a.uname, 'retiredfield');
      await platform.releaseUserUniqueValue(a.uname, 'email', formerEmail);
    }
  });

  it('[RCF4] --user-id limits the pass, report and writes; an id the index does not hold is reported', async function () {
    const a = await account('rcfd');
    const b = await account('rcfe');
    await platform.deleteUser(a.uname, null);
    await platform.deleteUser(b.uname, null);
    const applied = await fields({ userIds: [a.userId, 'rcfnosuchid'], apply: true });
    assert.deepStrictEqual(applied.unknownUserIds, ['rcfnosuchid']);
    assert.strictEqual(applied.accounts, 1);
    assert.ok(of(applied.rows, a).length > 0);
    assert.deepStrictEqual(of(applied.rows, b), []);
    assert.strictEqual(await platform.getUniqueValueOwner('email', a.email), own(a));
    assert.deepStrictEqual(await platform.listUserRows(b.uname), [], 'an account not named is not written');
  });

  it('[RCF5] a dry run writes nothing; a second apply finds nothing to do', async function () {
    const a = await account('rcff');
    const before = sortRows(await platform.listUserRows(a.uname));
    await platform.deleteUser(a.uname, null);
    await fields({ userIds: [a.userId] });
    assert.deepStrictEqual(await platform.listUserRows(a.uname), []);
    await fields({ userIds: [a.userId], apply: true });
    assert.deepStrictEqual(sortRows(await platform.listUserRows(a.uname)), before);
    const again = await fields({ userIds: [a.userId], apply: true });
    assert.deepStrictEqual([of(again.rows, a), of(again.conflicts, a), of(again.stale, a)], [[], [], []]);
    assert.deepStrictEqual(sortRows(await platform.listUserRows(a.uname)), before);
  });

  it('[RCF6] hashed mode: rows are restored in storage form and a lookup by the clear value finds the account', async function () {
    if (!platform.piiModeIsHashed) return this.skip();
    const a = await account('rcfg');
    await platform.deleteUser(a.uname, null);
    await fields({ userIds: [a.userId], apply: true });
    const emailRow = (await platform.listUserRows(a.uname)).find((r) => r.isUnique && r.field === 'email');
    assert.strictEqual(emailRow?.value, platform.hashFor('email', a.email));
    assert.notStrictEqual(emailRow.value, a.email);
    assert.strictEqual(await platform.getUsersUniqueField('email', a.email), own(a));
    assert.strictEqual(await platform.getUserIndexedField(a.uname, 'language'), 'fr');
  });

  it('[RCF7] the extra emails of the account that are not pending are restored', async function () {
    const a = await account('rcfh');
    const extra = 'extra-' + a.email;
    await addEmail(a, extra, 'verified');
    assert.ok(await platform.setUserUniqueFieldIfNotExists(a.uname, 'email', extra));
    await platform.deleteUser(a.uname, null);
    const applied = await fields({ userIds: [a.userId], apply: true });
    assert.strictEqual(of(applied.rows, a).filter((r) => r.field === 'email' && r.status === 'healed').length, 2, JSON.stringify(applied.rows));
    assert.strictEqual(await platform.getUniqueValueOwner('email', extra), own(a));
    assert.strictEqual(await platform.getUniqueValueOwner('email', a.email), own(a));
  });

  it('[RCF8] a pending extra email holds no row: not reported, not claimed, its row (if any) not listed', async function () {
    const a = await account('rcfi');
    const pending = 'pending-' + a.email;
    await addEmail(a, pending, 'pending');
    const applied = await fields({ userIds: [a.userId], apply: true });
    assert.deepStrictEqual([of(applied.rows, a), of(applied.conflicts, a), of(applied.stale, a)], [[], [], []]);
    assert.strictEqual(await platform.getUniqueValueOwner('email', pending), null, 'not claimed');
  });

  it('[RCF9] cleartext mode: the account\'s own row in another case is its address, no second row claimed, nothing listed', async function () {
    const original = platform._piiHasherForTests();
    platform._setDependenciesForTests(platformDB, null);
    const { User } = require('business/src/users/index.ts');
    const uname = freshName('rcfj');
    const email = 'Rcf9-' + uname + '@Case.example';
    const user = new User({ username: uname, email, password: PASSWORD, appId: APP_ID, language: 'fr' });
    try {
      await usersRepository.insertOne(user);
      await platform.setUserCore(uname, platform.coreId);
      await platformDB.deleteUserUniqueField('email', email);
      await platformDB.setUserUniqueField(uname, 'email', email.toLowerCase());
      const applied = await fields({ userIds: [user.id], apply: true });
      const a = { userId: user.id };
      assert.deepStrictEqual([of(applied.rows, a), of(applied.conflicts, a), of(applied.stale, a)], [[], [], []]);
      assert.deepStrictEqual(await platform.getUniqueValueRows('email', email), [{ value: email.toLowerCase(), username: uname }]);
    } finally {
      await removeAccount({ userId: user.id, uname });
      platform._setDependenciesForTests(platformDB, original);
    }
  });

  it('[RCF10] an account whose store reads empty or fails is listed unreadable, never healed from; when most are, nothing is written', async function () {
    const empty = await account('rcfk');
    const failing = await account('rcfl');
    const healthy = await account('rcfm');
    for (const a of [empty, failing, healthy]) await platform.deleteUser(a.uname, null);
    const original = usersRepository.getUserById;
    let unreadableIds = [empty.userId, failing.userId];
    usersRepository.getUserById = async function (id) {
      if (id === failing.userId) throw new Error('simulated storage error');
      if (unreadableIds.includes(id)) return null;
      return await original.call(this, id);
    };
    try {
      const some = await fields({ userIds: [empty.userId, failing.userId, healthy.userId], apply: true });
      assert.deepStrictEqual(some.unreadable.map((u) => u.userId).sort(), [empty.userId, failing.userId].sort());
      assert.strictEqual(some.mostUnreadable, false);
      assert.deepStrictEqual(await platform.listUserRows(empty.uname), [], 'not healed from an empty store');
      assert.deepStrictEqual(await platform.listUserRows(failing.uname), []);
      assert.strictEqual(await platform.getUniqueValueOwner('email', healthy.email), own(healthy), 'the readable account is healed');

      await platform.deleteUser(healthy.uname, null);
      const extra = await account('rcfn');
      await platform.deleteUser(extra.uname, null);
      unreadableIds = [empty.userId, extra.userId];
      const most = await fields({ userIds: [empty.userId, failing.userId, extra.userId, healthy.userId], apply: true });
      assert.strictEqual(most.mostUnreadable, true, JSON.stringify(most.unreadable));
      assert.ok(of(most.rows, healthy).length > 0 && of(most.rows, healthy).every((r) => r.status === 'to-heal'));
      assert.deepStrictEqual(await platform.listUserRows(healthy.uname), [], 'nothing written');
    } finally {
      delete usersRepository.getUserById;
    }
  });

  it('[RCF11] an account with a local erasure record is left alone and listed', async function () {
    const a = await account('rcfo');
    await platform.deleteUser(a.uname, null);
    const now = Date.now();
    await erasures.insertIfAbsent({ userId: a.userId, username: a.uname, trigger: 'test', startedAt: now, updatedAt: now, doneSteps: [], seriesNamespaces: null, attempts: 1, lastError: null });
    try {
      const applied = await fields({ userIds: [a.userId], apply: true });
      assert.deepStrictEqual(applied.skipped.map((s) => [s.userId, s.reason]), [[a.userId, 'erasure-record']]);
      assert.deepStrictEqual(of(applied.rows, a), []);
      assert.deepStrictEqual(await platform.listUserRows(a.uname), []);
    } finally {
      await erasures.delete(a.userId);
    }
  });

  /** Runs `during` once, right before the first unique-row claim for `uname`. */
  async function withClaimHook (uname, during, fn) {
    let done = false;
    const original = platform.setUserUniqueFieldIfNotExists;
    platform.setUserUniqueFieldIfNotExists = async function (username, ...rest) {
      if (username === uname && !done) {
        done = true;
        await during();
      }
      return await original.call(this, username, ...rest);
    };
    try {
      await fn();
    } finally {
      delete platform.setUserUniqueFieldIfNotExists;
    }
    assert.ok(done, 'the hook ran');
  }

  it('[RCF12] an account deleted, or renamed, between the read and the writes leaves no row under its former name', async function () {
    const deleted = await account('rcfp');
    await platform.deleteUser(deleted.uname, null);
    await withClaimHook(deleted.uname, () => usersRepository.deleteOne(deleted.userId, deleted.uname), async () => {
      const applied = await fields({ userIds: [deleted.userId], apply: true });
      assert.ok(of(applied.rows, deleted).some((r) => r.status === 'released'), JSON.stringify(applied.rows));
    });
    assert.deepStrictEqual(await platform.listUserRows(deleted.uname), [], 'nothing under the deleted name');
    assert.strictEqual(await platform.getUniqueValueOwner('email', deleted.email), null, 'the email is free');

    const renamed = await account('rcfq');
    const newName = freshName('rcfr');
    await platform.deleteUser(renamed.uname, null);
    await withClaimHook(renamed.uname, () => usersRepository.changeUsername(renamed.userId, renamed.uname, newName, 'system'), async () => {
      const applied = await fields({ userIds: [renamed.userId], apply: true });
      assert.ok(of(applied.rows, renamed).some((r) => r.status === 'released'), JSON.stringify(applied.rows));
    });
    assert.deepStrictEqual(await platform.listUserRows(renamed.uname), [], 'nothing under the former name');
    // The next run heals the account under its new name.
    await fields({ userIds: [renamed.userId], apply: true });
    assert.strictEqual(await platform.getUniqueValueOwner('email', renamed.email), platform.hashFor('username', newName));
    assert.strictEqual(await platform.getUsersUniqueField('alias', renamed.uname), platform.hashFor('username', newName), 'its former name stays its alias');
  });

  it('[RCF13] multi-core: an account whose name is routed to another core is left alone and listed', async function () {
    const a = await account('rcfs');
    await platform.deleteUser(a.uname, null);
    const { withInjectedConfig } = require('test-helpers');
    try {
      await withInjectedConfig({ core: { isSingleCore: false } }, async () => {
        assert.strictEqual(platform.isSingleCore, false);
        await platform.setUserCore(a.uname, 'rcf-other-core');
        const applied = await fields({ userIds: [a.userId], apply: true });
        assert.deepStrictEqual(applied.skipped.map((s) => [s.userId, s.reason]), [[a.userId, 'other-core']]);
        assert.deepStrictEqual(await platform.listUserRows(a.uname), []);
      });
    } finally {
      await platform.setUserCore(a.uname, platform.coreId);
    }
    assert.strictEqual(platform.isSingleCore, true, 'single core again');
  });

  it('[RCF14] an alias row is healed claim-only; sso and internal rows are neither written nor listed', async function () {
    const a = await account('rcft');
    const alias = await usersRepository.mintAlias(a.uname, a.userId);
    await platform.deleteUserUniqueField('alias', alias);
    const subject = 'rcfsubject' + cuid();
    assert.ok(await platform.setUserUniqueFieldIfNotExists(a.uname, 'sso-rcfprovider', subject));
    await platform.setUserIndexedField(a.uname, '_rcfinternal', 'x');
    const holder = freshName('rcfaliasholder');
    try {
      const applied = await fields({ userIds: [a.userId], apply: true });
      assert.deepStrictEqual(of(applied.rows, a).map((r) => [r.field, r.kind, r.status]), [['alias', 'alias', 'healed']]);
      assert.deepStrictEqual(of(applied.stale, a), []);
      assert.strictEqual(await platform.getUsersUniqueField('alias', alias), own(a));
      assert.strictEqual(await platform.getUsersUniqueField('sso-rcfprovider', subject), own(a), 'the binding untouched');
      assert.strictEqual(await platform.getUserIndexedField(a.uname, '_rcfinternal'), 'x');

      // An alias another name holds stays with it.
      await platform.deleteUserUniqueField('alias', alias);
      assert.ok(await platform.setUserUniqueFieldIfNotExists(holder, 'alias', alias));
      const conflict = await fields({ userIds: [a.userId], apply: true });
      assert.deepStrictEqual(of(conflict.conflicts, a).map((c) => [c.field, c.kind, c.heldBy]), [['alias', 'alias', [platform.hashFor('username', holder)]]]);
      assert.strictEqual(await platform.getUsersUniqueField('alias', alias), platform.hashFor('username', holder));
    } finally {
      await platform.releaseUserUniqueValue(holder, 'alias', alias);
      await platform.deleteUserIndexedField(a.uname, '_rcfinternal');
    }
  });

  it('[RCF16] with a settle delay, a row filled or an account value changed meanwhile is not written, nor anything of an account whose erasure started meanwhile; the rest is healed', async function () {
    const a = await account('rcfw');
    const erased = await account('rcfx');
    await platform.deleteUser(a.uname, null);
    await platform.deleteUser(erased.uname, null);
    // An update of the language in flight: the platform written first, the account not yet.
    await platform.setUserIndexedField(a.uname, 'language', 'it');
    const original = usersRepository.getUserById;
    const reads = {};
    // The second read of each account (after the settle) sees what happened meanwhile.
    usersRepository.getUserById = async function (id) {
      reads[id] = (reads[id] ?? 0) + 1;
      if (reads[id] === 2 && id === a.userId) {
        assert.ok(await platform.setUserUniqueFieldIfNotExists(a.uname, 'email', a.email));
        await usersRepository.updateOne({ id: a.userId }, { language: 'it' }, 'system');
      }
      if (reads[id] === 2 && id === erased.userId) {
        const now = Date.now();
        await erasures.insertIfAbsent({ userId: erased.userId, username: erased.uname, trigger: 'test', startedAt: now, updatedAt: now, doneSteps: [], seriesNamespaces: null, attempts: 1, lastError: null });
      }
      return await original.call(this, id);
    };
    try {
      const applied = await usersRepository.reconcileFieldRows({ userIds: [a.userId, erased.userId], apply: true, settleMs: 50 });
      assert.deepStrictEqual([reads[a.userId], reads[erased.userId]], [2, 2], 'read twice');
      const status = (who, field) => of(applied.rows, who).find((r) => r.field === field)?.status;
      assert.strictEqual(status(a, 'email'), 'changed', JSON.stringify(applied.rows));
      assert.strictEqual(status(a, 'language'), 'changed');
      for (const field of ['appId', 'invitationToken']) assert.strictEqual(status(a, field), 'healed', field);
      assert.strictEqual(await platform.getUserIndexedField(a.uname, 'language'), 'it', 'the new value is not written over');
      assert.ok(of(applied.rows, erased).length > 0 && of(applied.rows, erased).every((r) => r.status === 'changed'), JSON.stringify(applied.rows));
      assert.deepStrictEqual(await platform.listUserRows(erased.uname), [], 'nothing written for the account being erased');
    } finally {
      delete usersRepository.getUserById;
      await erasures.delete(erased.userId);
    }
  });

  it('[RCF15] bin/reconcile-user-cores.js --fields: a separate pass, reports by default (--user-id alone accepted), --apply heals, exit 0 / 2 / 3', async function () {
    this.timeout(240000);
    const { spawnSync } = require('node:child_process');
    const path = require('node:path');
    const { childStorageEngineEnv } = require('test-helpers');
    const repoRoot = path.resolve(path.dirname(require('node:url').fileURLToPath(import.meta.url)), '../../../');
    const cli = (args) => spawnSync('node', [path.join(repoRoot, 'bin/reconcile-user-cores.js'), ...args],
      { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, ...childStorageEngineEnv() }, timeout: 90000 });
    for (const [args, message] of [
      [['--fields', '--emails'], /--fields is a separate pass/],
      [['--fields', '--grace', '1'], /--grace/],
      [['--fields', '--apply', '--dry-run'], /contradict/],
      [['--apply'], /--apply belongs to the --registrations and --cmc-retries passes/],
      [['--emails', '--user-id', 'someid'], /--user-id/]
    ]) {
      const run = cli(args);
      assert.strictEqual(run.status, 1, args.join(' ') + ': ' + run.stdout + run.stderr);
      assert.match(run.stderr, message, args.join(' '));
    }

    const a = await account('rcfu');
    const before = sortRows(await platform.listUserRows(a.uname));
    await platform.deleteUser(a.uname, null);
    const report = cli(['--fields', '--user-id', a.userId]);
    assert.strictEqual(report.status, 0, report.stdout + report.stderr);
    assert.match(report.stdout, /--fields: DRY-RUN \(no writes\)/);
    assert.match(report.stdout, /rows to heal/);
    assert.ok(report.stdout.includes(a.uname), report.stdout);
    assert.deepStrictEqual(await platform.listUserRows(a.uname), [], 'a report writes nothing');

    const applied = cli(['--fields', '--apply', '--user-id', a.userId, '--settle', '0']);
    assert.strictEqual(applied.status, 0, applied.stdout + applied.stderr);
    assert.match(applied.stdout, /--fields: applied/);
    assert.deepStrictEqual(sortRows(await platform.listUserRows(a.uname)), before);

    const b = await account('rcfv');
    await platform.releaseUserUniqueValue(b.uname, 'email', b.email);
    const holder = freshName('rcfholder');
    assert.ok(await platform.setUserUniqueFieldIfNotExists(holder, 'email', b.email));
    try {
      const conflict = cli(['--fields', '--apply', '--user-id', b.userId, '--settle', '0']);
      assert.strictEqual(conflict.status, 2, conflict.stdout + conflict.stderr);
      assert.ok(conflict.stdout.includes(platform.hashFor('username', holder)), conflict.stdout);
      assert.strictEqual(await platform.getUniqueValueOwner('email', b.email), platform.hashFor('username', holder));
    } finally {
      await platform.releaseUserUniqueValue(holder, 'email', b.email);
    }

    // Exit 3: an empty users index facing routing rows of this core. Through
    // the CLI on SQLite (an empty storage directory); on the summary flag on
    // both engines.
    if (require('storages').databasePG == null) {
      const fs = require('node:fs');
      const os = require('node:os');
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcf-empty-index-'));
      try {
        const refused = spawnSync('node', [path.join(repoRoot, 'bin/reconcile-user-cores.js'), '--fields', '--apply', '--settle', '0'],
          { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, ...childStorageEngineEnv(), storages__engines__sqlite__path: emptyDir }, timeout: 90000 });
        assert.strictEqual(refused.status, 3, refused.stdout + refused.stderr);
        assert.match(refused.stdout, /REFUSED/);
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    }
    const usersIndex = usersRepository.usersIndex;
    const originalAll = usersIndex.getAllByUsername;
    usersIndex.getAllByUsername = async () => ({});
    try {
      for (const apply of [false, true]) {
        const s = await fields({ apply });
        assert.strictEqual(s.refusedEmptyLocal, true, 'apply ' + apply);
      }
      assert.strictEqual((await fields({ forceEmptyLocal: true })).refusedEmptyLocal, undefined);
    } finally {
      usersIndex.getAllByUsername = originalAll;
    }
  });
});
