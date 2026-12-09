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
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const { fromCallback } = require('utils');

const CLI = path.resolve(__dirname, '../../../bin/admin.js');

function runCli (args, extraEnv = {}) {
  const res = spawnSync('node', [CLI, ...args], {
    cwd: path.resolve(__dirname, '../../../'),
    env: { ...process.env, ...childStorageEngineEnv(), ...extraEnv },
    encoding: 'utf8',
    timeout: 60000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/**
 * [ADAR] bin/admin.js accesses revoke: one access of an account deleted by the
 * operator without the owner's token, as accesses.delete deletes it (the
 * accesses it created go with it), recorded in the account's audit trail and
 * in the platform trail; --dry-run writes nothing, --unused-since refuses an
 * access used after the date (or never used and created after it), and where
 * access tracking is off; personal, platform, account-delegation and consent
 * relationship accesses are refused; a failure after the deletion is reported.
 */
describe('[ADAR] bin/admin.js accesses revoke', function () {
  this.timeout(180000);
  let fixtures, storageLayer, platform, config;
  const accessIndex = require('platform/src/accessIndex.ts');

  before(async function () {
    await initTests();
    await initCore();
    config = await require('@pryv/boiler').getConfig();
    storageLayer = await require('storage').getStorageLayer();
    platform = await require('platform').getPlatform();
    fixtures = getNewFixture();
  });

  after(async function () {
    await fixtures.context.cleanEverything();
  });

  const nowSeconds = () => Date.now() / 1000;

  async function newAccount (prefix) {
    const username = (prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)).slice(0, 23);
    const user = await fixtures.user(username);
    await user.stream({ id: 'sx', name: 'Sx' });
    const personalToken = cuid();
    const personalId = cuid();
    await user.access({ id: personalId, token: personalToken, type: 'personal' });
    await user.session(personalToken);
    return { username, user, id: user.attrs.id, personalToken, personalId };
  }

  async function newAccess (account, attrs) {
    const id = cuid();
    const token = cuid();
    await account.user.access({ id, token, name: 'adar-' + id, type: 'shared', permissions: [{ streamId: 'sx', level: 'read' }], ...attrs });
    return { id, token };
  }

  async function liveIds (account) {
    return (await fromCallback((cb) => storageLayer.accesses.find({ id: account.id, username: account.username }, {}, null, cb))).map((a) => a.id);
  }

  /** The `accesses.deleted` records of the account's audit trail (null: the audit keeps none here). */
  async function deletedRecords (account) {
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage == null) return null;
    const db = await storage.forUser(account.id);
    return (await db.getEvents({ query: [] }))
      .filter((e) => e.content?.action === 'accesses.deleted')
      .map((e) => ({ source: e.content.source.name, ...e.content.record }));
  }

  /** The `admin.cli.access.revoked` records of the platform trail on this account (null: no trail kept). */
  async function trailRecords (account) {
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return null;
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
    return (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.access.revoked'] }]] }] }))
      .filter((e) => e.content?.record?.target?.userId === account.id);
  }

  it('[ADAR1] a shared access is deleted: no longer listed, its token refused, recorded in the account\'s audit trail and the platform trail, its index row marked deleted', async function () {
    const account = await newAccount('adarone');
    const shared = await newAccess(account, {});
    const other = await newAccess(account, {});
    const res = runCli(['accesses', 'revoke', account.username, shared.id]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, new RegExp('Revoked: the access ' + shared.id + ' \\(shared\\) of ' + account.username + '\\.'));
    assert.match(res.stdout, /Running core: (told \(its workers drop the access from their cache|not told \(.*restart it to apply the revocation at once)/);
    assert.match(res.stdout, config.get('audit:active') === true
      ? /Record: recorded in the account's audit trail \(accesses\.deleted, cause operator-revoked\)\./
      : /Record: NOT recorded in the account's audit trail: audit\.active is not true/);
    assert.ok(!(res.stdout + res.stderr).includes(shared.token), 'never the token');
    const ids = await liveIds(account);
    assert.ok(!ids.includes(shared.id), 'deleted');
    assert.ok(ids.includes(other.id), 'the other access stays');
    const listed = await coreRequest.get('/' + account.username + '/accesses').set('Authorization', account.personalToken);
    assert.strictEqual(listed.status, 200, JSON.stringify(listed.body));
    assert.ok(!listed.body.accesses.some((a) => a.id === shared.id), 'accesses.get no longer lists it');
    const refused = await coreRequest.get('/' + account.username + '/events').set('Authorization', shared.token);
    assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
    const accepted = await coreRequest.get('/' + account.username + '/events').set('Authorization', other.token);
    assert.strictEqual(accepted.status, 200, 'a token of a live access of the same account still works');
    const entry = await accessIndex.getAccessIndex(platform, shared.id);
    assert.ok(entry?.deleted != null, 'index row marked deleted: ' + JSON.stringify(entry));
    const records = await deletedRecords(account);
    if (records != null) {
      const mine = records.filter((r) => r.accessId === shared.id);
      assert.strictEqual(mine.length, 1, JSON.stringify(records));
      assert.strictEqual(mine[0].source, 'operator-cli');
      assert.strictEqual(mine[0].cause, 'operator-revoked');
      assert.strictEqual(mine[0].accessType, 'shared');
    }
    const trail = await trailRecords(account);
    if (trail != null) {
      assert.strictEqual(trail.length, 1, JSON.stringify(trail));
      const record = trail[0].content.record;
      assert.strictEqual(record.subject.via, 'cli');
      assert.deepStrictEqual(record.target, { userId: account.id });
      assert.deepStrictEqual(record.diff, { accessId: shared.id, accessType: 'shared', cascaded: '0' });
      assert.ok(!JSON.stringify(trail[0]).includes(shared.token), 'never the token');
      assert.ok(!JSON.stringify(trail[0]).includes('adar-' + shared.id), 'never the access name');
    }
  });

  it('[ADAR2] an app access takes the accesses it created with it, as accesses.delete does; --dry-run lists them and writes nothing', async function () {
    const account = await newAccount('adarcasc');
    const app = await newAccess(account, { type: 'app' });
    const child = await newAccess(account, { createdBy: app.id });
    const childUnderCaller = await newAccess(account, { createdBy: app.id + ' some-caller' });
    const unrelated = await newAccess(account, {});
    const dry = runCli(['accesses', 'revoke', account.username, app.id, '--dry-run']);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /Dry run: nothing revoked, nothing recorded\./);
    assert.match(dry.stdout, new RegExp('access {4}' + app.id + ' {2}app {2}"adar-' + app.id + '" {2}created .* {2}last used never'));
    assert.match(dry.stdout, /with it {3}2 access\(es\) it created:/);
    for (const c of [child, childUnderCaller]) assert.ok(dry.stdout.includes('    ' + c.id + '  shared'), c.id + ' listed');
    assert.ok(!dry.stdout.includes(unrelated.id));
    assert.match(dry.stdout, /record {4}(recorded|NOT recorded) in the account's audit trail/);
    assert.deepStrictEqual((await liveIds(account)).filter((id) => [app.id, child.id, childUnderCaller.id].includes(id)).length, 3, 'nothing deleted');
    assert.deepStrictEqual((await deletedRecords(account)) ?? [], [], 'nothing recorded in the account\'s trail');
    assert.deepStrictEqual((await trailRecords(account)) ?? [], [], 'nothing recorded in the platform trail');
    const res = runCli(['accesses', 'revoke', account.username, app.id]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /and 2 access\(es\) it created: /);
    const ids = await liveIds(account);
    for (const gone of [app, child, childUnderCaller]) assert.ok(!ids.includes(gone.id), gone.id + ' deleted');
    assert.ok(ids.includes(unrelated.id), 'an access it did not create stays');
    const records = await deletedRecords(account);
    if (records != null) {
      const mine = records.filter((r) => r.accessId === app.id);
      assert.strictEqual(mine.length, 1, JSON.stringify(records));
      assert.deepStrictEqual([...mine[0].related].sort(), [child.id, childUnderCaller.id].sort());
    }
    const trail = await trailRecords(account);
    if (trail != null) {
      assert.strictEqual(trail.length, 1);
      assert.strictEqual(trail[0].content.record.diff.cascaded, '2');
      assert.deepStrictEqual([...trail[0].content.record.result.related].sort(), [child.id, childUnderCaller.id].sort());
    }
  });

  it('[ADAR3] --unused-since: refused when the access, or one going with it, was used after the date, or never used and created after it; passes otherwise (never used since before the date included)', async function () {
    const account = await newAccount('adarused');
    const longAgo = Date.parse('2024-06-01T00:00:00Z') / 1000;
    const recent = await newAccess(account, { created: longAgo, lastUsed: nowSeconds() - 2 * 86400 });
    const refused = runCli(['accesses', 'revoke', account.username, recent.id, '--unused-since', '30d']);
    assert.strictEqual(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /refused, nothing done: not unused since .* \(--unused-since\)/);
    assert.match(refused.stderr, new RegExp('used after it: +' + recent.id + ' {2}shared'));
    // Never used, but created after the date: not proven unused since then.
    const fresh = await newAccess(account, { created: nowSeconds() - 86400 });
    const freshRes = runCli(['accesses', 'revoke', account.username, fresh.id, '--unused-since', '30d']);
    assert.strictEqual(freshRes.status, 1, freshRes.stdout + freshRes.stderr);
    assert.match(freshRes.stderr, new RegExp('created after it, unused: +' + fresh.id + ' {2}shared'));
    assert.ok((await liveIds(account)).includes(fresh.id), 'not deleted');
    assert.ok((await liveIds(account)).includes(recent.id), 'not deleted');
    // A child used recently holds its parent back.
    const app = await newAccess(account, { type: 'app', created: longAgo, lastUsed: nowSeconds() - 90 * 86400 });
    const busyChild = await newAccess(account, { createdBy: app.id, created: longAgo, lastUsed: nowSeconds() - 3600 });
    const byChild = runCli(['accesses', 'revoke', account.username, app.id, '--unused-since', '7d']);
    assert.strictEqual(byChild.status, 1, byChild.stdout + byChild.stderr);
    assert.ok(byChild.stderr.includes(busyChild.id), 'the child named');
    assert.ok((await liveIds(account)).includes(app.id), 'not deleted');
    // Used before the date: revoked.
    const passed = runCli(['accesses', 'revoke', account.username, recent.id, '--unused-since', '1d']);
    assert.strictEqual(passed.status, 0, passed.stdout + passed.stderr);
    assert.ok(!(await liveIds(account)).includes(recent.id), 'deleted');
    // Never used, created before the date: revoked, a date given with its zone.
    const never = await newAccess(account, { created: longAgo });
    const neverUsed = runCli(['accesses', 'revoke', account.username, never.id, '--unused-since', '2025-01-01T00:00:00+01:00']);
    assert.strictEqual(neverUsed.status, 0, neverUsed.stdout + neverUsed.stderr);
    assert.ok(!(await liveIds(account)).includes(never.id), 'deleted');
    const trail = await trailRecords(account);
    if (trail != null) {
      assert.strictEqual(trail.length, 2, 'the two revocations, not the refusals');
      assert.ok(trail.some((e) => e.content.record.diff.unusedSince === '2024-12-31T23:00:00.000Z'), JSON.stringify(trail.map((e) => e.content.record.diff)));
    }
  });

  it('[ADAR4] --unused-since: a date-time without its zone, a date in the future or unreadable text is refused, nothing written', async function () {
    const account = await newAccount('adarzone');
    const shared = await newAccess(account, {});
    for (const bad of ['2026-01-01T00:00:00', '2026-01-01T00:00', '2999-01-01', 'last week']) {
      const res = runCli(['accesses', 'revoke', account.username, shared.id, '--unused-since', bad]);
      assert.strictEqual(res.status, 1, bad + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /--unused-since must/, bad);
    }
    assert.ok((await liveIds(account)).includes(shared.id), 'not deleted');
    assert.deepStrictEqual((await trailRecords(account)) ?? [], []);
  });

  it('[ADAR5] an unknown account, an unknown access and an access already deleted exit 1 with what is wrong', async function () {
    const account = await newAccount('adarunk');
    const shared = await newAccess(account, {});
    const noUser = runCli(['accesses', 'revoke', 'adar-nobody-' + Date.now().toString(36), shared.id]);
    assert.strictEqual(noUser.status, 1, noUser.stdout);
    assert.match(noUser.stderr, /not an account of this core/);
    const noAccess = runCli(['accesses', 'revoke', account.username, 'cnosuchaccess']);
    assert.strictEqual(noAccess.status, 1, noAccess.stdout);
    assert.match(noAccess.stderr, /holds no access cnosuchaccess/);
    // The access of another account is not this one's.
    const elsewhere = await newAccount('adarelse');
    const foreign = runCli(['accesses', 'revoke', elsewhere.username, shared.id]);
    assert.strictEqual(foreign.status, 1, foreign.stdout);
    assert.ok(foreign.stderr.includes(elsewhere.username + ' holds no access ' + shared.id + '.'), foreign.stderr);
    assert.ok((await liveIds(account)).includes(shared.id), 'not deleted');
    assert.strictEqual(runCli(['accesses', 'revoke', account.username, shared.id]).status, 0);
    const again = runCli(['accesses', 'revoke', account.username, shared.id]);
    assert.strictEqual(again.status, 1, again.stdout);
    assert.match(again.stderr, /is already deleted/);
    const trail = await trailRecords(account);
    if (trail != null) assert.strictEqual(trail.length, 1, 'one revocation recorded');
  });

  it('[ADAR6] a personal access and a consent relationship access are refused, nothing written', async function () {
    const account = await newAccount('adarpers');
    const personal = runCli(['accesses', 'revoke', account.username, account.personalId]);
    assert.strictEqual(personal.status, 1, personal.stdout);
    assert.match(personal.stderr, /refused, nothing done: .* is a personal access/);
    const consent = await newAccess(account, { clientData: { cmc: { role: 'counterparty' } } });
    const consentRes = runCli(['accesses', 'revoke', account.username, consent.id]);
    assert.strictEqual(consentRes.status, 1, consentRes.stdout);
    assert.match(consentRes.stderr, /is a consent relationship access/);
    const member = await newAccess(account, { clientData: { cmc: { role: 'member' } } });
    const memberRes = runCli(['accesses', 'revoke', account.username, member.id]);
    assert.strictEqual(memberRes.status, 1, memberRes.stdout);
    assert.match(memberRes.stderr, /this access is a consent relationship access/);
    // In the chain: an app whose child is a consent relationship access.
    const app = await newAccess(account, { type: 'app' });
    const consentChild = await newAccess(account, { createdBy: app.id, clientData: { cmc: { role: 'counterparty' } } });
    const chainRes = runCli(['accesses', 'revoke', account.username, app.id]);
    assert.strictEqual(chainRes.status, 1, chainRes.stdout);
    assert.ok(chainRes.stderr.includes('the access ' + consentChild.id + ', which would go with it,'), chainRes.stderr);
    const ids = await liveIds(account);
    for (const id of [account.personalId, consent.id, member.id, app.id, consentChild.id]) assert.ok(ids.includes(id), id + ' not deleted');
    assert.deepStrictEqual((await trailRecords(account)) ?? [], []);
  });

  it('[ADAR7] usage errors exit 2: missing or extra arguments, an option of another command; --help shows the command', function () {
    for (const args of [['accesses'], ['accesses', 'revoke'], ['accesses', 'revoke', 'someone'], ['accesses', 'revoke', 'someone', 'a', 'b'],
      ['accesses', 'list'], ['accesses', 'revoke', 'someone', 'a', '--unused-since'], ['accesses', 'revoke', 'someone', 'a', '--yes'],
      ['roles', 'list', '--unused-since', '1d']]) {
      assert.strictEqual(runCli(args).status, 2, args.join(' '));
    }
    // An option of another command is refused, not ignored.
    for (const extra of [['--since', '90d'], ['--before', '1d'], ['--force'], ['--role', 'owner'], ['--account', 'x'], ['--new'], ['--limit', '3']]) {
      const res = runCli(['accesses', 'revoke', 'someone', 'a', ...extra]);
      assert.strictEqual(res.status, 2, extra.join(' '));
      assert.ok(res.stderr.includes(extra[0] + ': not an option of accesses revoke'), res.stderr);
    }
    const help = runCli(['--help']);
    assert.strictEqual(help.status, 0);
    assert.match(help.stdout, /accesses revoke <username> <accessId> \[--unused-since <when>\] \[--dry-run\]/);
  });

  it('[ADAR8] --unused-since is refused where access tracking is off (no last use is recorded), dry run included, nothing written', async function () {
    const account = await newAccount('adartrk');
    const shared = await newAccess(account, { created: Date.parse('2024-06-01T00:00:00Z') / 1000 });
    for (const extra of [[], ['--dry-run']]) {
      const res = runCli(['accesses', 'revoke', account.username, shared.id, '--unused-since', '30d', ...extra], { accessTracking__isActive: 'false' });
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stderr, /refused, nothing done: --unused-since cannot be checked: accessTracking\.isActive is not true/);
    }
    // The same access with tracking on: the date is checked, and it passes.
    const dry = runCli(['accesses', 'revoke', account.username, shared.id, '--unused-since', '30d', '--dry-run']);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.ok((await liveIds(account)).includes(shared.id), 'not deleted');
    assert.deepStrictEqual((await trailRecords(account)) ?? [], []);
  });

  it('[ADAR9] a platform access of the managed store and an account-delegation access (itself or going with it) are refused; a stale composite id is refused; the dry run shows what each access is for', async function () {
    const account = await newAccount('adarplat');
    const root = await newAccess(account, { type: 'app', clientData: { managedStorage: { role: 'root' } } });
    const rootRes = runCli(['accesses', 'revoke', account.username, root.id]);
    assert.strictEqual(rootRes.status, 1, rootRes.stdout);
    assert.match(rootRes.stderr, /refused, nothing done: .* is a platform access of the managed store/);
    const control = await newAccess(account, { clientData: { delegation: { kind: 'control' } } });
    const controlRes = runCli(['accesses', 'revoke', account.username, control.id]);
    assert.strictEqual(controlRes.status, 1, controlRes.stdout);
    assert.match(controlRes.stderr, /this access is managed by the account-delegation plugin/);
    const app = await newAccess(account, { type: 'app' });
    const notify = await newAccess(account, { createdBy: app.id, clientData: { delegation: { kind: 'notify' } } });
    const chainRes = runCli(['accesses', 'revoke', account.username, app.id]);
    assert.strictEqual(chainRes.status, 1, chainRes.stdout);
    assert.ok(chainRes.stderr.includes('the access ' + notify.id + ', which would go with it, is managed by the account-delegation plugin'), chainRes.stderr);
    for (const id of [root.id, control.id, app.id, notify.id]) assert.ok((await liveIds(account)).includes(id), id + ' not deleted');
    // What the accesses are for, in the dry run: an OAuth grant and a child the delegation plugin does not own.
    const grant = await newAccess(account, { type: 'app', clientData: { oauth: { grantOf: 'some-client' } } });
    const delegatedChild = await newAccess(account, { createdBy: grant.id, clientData: { delegation: { kind: 'delegated-child' } } });
    const dry = runCli(['accesses', 'revoke', account.username, grant.id, '--dry-run']);
    assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, new RegExp('access {4}' + grant.id + ' {2}app \\(oauth-grant\\) {2}'));
    assert.ok(dry.stdout.includes('    ' + delegatedChild.id + '  shared (delegated-child)  '), dry.stdout);
    // A composite id names a version: only the current one is taken.
    const versioned = await newAccess(account, { serial: 2 });
    const stale = runCli(['accesses', 'revoke', account.username, versioned.id + ':1', '--dry-run']);
    assert.strictEqual(stale.status, 1, stale.stdout);
    assert.ok(stale.stderr.includes('is not the current version of the access ' + versioned.id + ' (now ' + versioned.id + ':2)'), stale.stderr);
    assert.strictEqual(runCli(['accesses', 'revoke', account.username, versioned.id + ':2', '--dry-run']).status, 0);
    assert.deepStrictEqual((await trailRecords(account)) ?? [], []);
  });

  it('[ADAR10] revokeAccess: a failure once the rows are deleted is reported unfinished, with its index pass; a failure before is reported not deleted; an access deleted that was not in the plan is reported', async function () {
    const { planRevoke, revokeAccess } = require('../src/methods/helpers/operatorAccessRevoke.ts');
    const account = await newAccount('adarfail');
    const who = { id: account.id, username: account.username };
    const accesses = storageLayer.accesses;
    const realDelete = accesses.delete;
    /** The next `delete` of the accesses fails, after (`commit`) or without deleting. */
    const failNextDelete = (commit) => {
      accesses.delete = function (user, query, cb) {
        accesses.delete = realDelete;
        if (!commit) return cb(new Error('injected: nothing deleted'));
        return realDelete.call(this, user, query, (err) => cb(err ?? new Error('injected: deleted, then failed')));
      };
    };
    try {
      // Fails before anything is deleted.
      const kept = await newAccess(account, {});
      failNextDelete(false);
      const notDeleted = await revokeAccess(who, await planRevoke(who, kept.id, null));
      assert.strictEqual(notDeleted.status, 'not-deleted', JSON.stringify(notDeleted));
      assert.match(notDeleted.error, /injected: nothing deleted/);
      assert.ok((await liveIds(account)).includes(kept.id), 'still live');
      // Fails once deleted: the access and the one going with it are gone, their index rows marked.
      const app = await newAccess(account, { type: 'app' });
      const child = await newAccess(account, { createdBy: app.id });
      failNextDelete(true);
      const unfinished = await revokeAccess(who, await planRevoke(who, app.id, null));
      assert.strictEqual(unfinished.status, 'unfinished', JSON.stringify(unfinished));
      assert.match(unfinished.error, /injected: deleted, then failed/);
      assert.deepStrictEqual(unfinished.related, [child.id]);
      assert.deepStrictEqual(unfinished.indexFailures, []);
      const ids = await liveIds(account);
      for (const gone of [app, child]) {
        assert.ok(!ids.includes(gone.id), gone.id + ' deleted');
        assert.ok((await accessIndex.getAccessIndex(platform, gone.id))?.deleted != null, gone.id + ' index row marked deleted');
      }
      assert.ok(unfinished.record != null, 'the record of the deletion was due');
      if (unfinished.record === 'written') {
        assert.ok((await deletedRecords(account)).some((r) => r.accessId === app.id && r.cause === 'operator-revoked'));
      }
    } finally {
      accesses.delete = realDelete;
    }
    // Created after the plan was read: deleted with it, reported.
    const app2 = await newAccess(account, { type: 'app' });
    const plan = await planRevoke(who, app2.id, null);
    assert.deepStrictEqual(plan.cascade, []);
    const late = await newAccess(account, { createdBy: app2.id });
    const outcome = await revokeAccess(who, plan);
    assert.strictEqual(outcome.status, 'deleted', JSON.stringify(outcome));
    assert.deepStrictEqual(outcome.related, [late.id]);
    assert.deepStrictEqual(outcome.unplanned, [late.id]);
  });
});
