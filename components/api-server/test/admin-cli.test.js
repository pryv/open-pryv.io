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
/* global initTests, initCore, assert */

const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');

const CLI = path.resolve(__dirname, '../../../bin/admin.js');
const CODE_RE = /[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{6}/;

function runCli (args, input) {
  const res = spawnSync('node', [CLI, ...args], {
    cwd: path.resolve(__dirname, '../../../'),
    env: { ...process.env, ...childStorageEngineEnv() },
    encoding: 'utf8',
    timeout: 60000,
    ...(input != null ? { input } : {})
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/**
 * [ADMC] bin/admin.js: the setup code (state, replacement printed once, the
 * hash helper), claim codes, the role list and revocation (the last owner
 * kept unless --force), the revocation of an administrator's sessions; on the
 * platform store the core uses, with the API not involved.
 */
describe('[ADMC] bin/admin.js', function () {
  this.timeout(120000);
  let db, coreId;
  const setup = require('business/src/admin/setupState.ts');
  const roles = require('business/src/admin/roles.ts');
  const codes = require('business/src/admin/codes.ts');
  const { KEYS } = require('business/src/admin/store.ts');

  before(async function () {
    await initTests();
    await initCore();
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    await reset();
  });

  async function reset () {
    await db.deletePlatformKv(KEYS.setupState);
    for (const { key } of await db.listPlatformKvEntries(KEYS.rolePrefix)) await db.deletePlatformKv(key);
  }

  afterEach(reset);

  const cleanUps = [];
  after(async () => {
    for (const cleanUp of cleanUps) {
      try { await cleanUp(); } catch (_e) { /* best-effort */ }
    }
  });

  /** The id of a new account of this core (a grant names an existing account). */
  async function account (prefix) {
    const fixtures = globalThis.getNewFixture();
    cleanUps.push(() => fixtures.clean());
    const name = (prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)).slice(0, 23);
    return (await fixtures.user(name)).attrs.id;
  }

  it('[ADMC1] --help prints the usage; an unknown command exits 2', () => {
    const help = runCli(['--help']);
    assert.strictEqual(help.status, 0);
    assert.match(help.stdout, /setup-code --new/);
    assert.match(help.stdout, /claim-code/);
    assert.strictEqual(runCli(['nope']).status, 2);
  });

  it('[ADMC2] setup-code --hash: the SHA-256 of a chosen code (canonical form), or a new code with its hash', () => {
    const code = codes.generateCode();
    const hashed = runCli(['setup-code', '--hash', codes.formatCode(code).toLowerCase()]);
    assert.strictEqual(hashed.status, 0, hashed.stderr);
    assert.strictEqual(hashed.stdout.trim(), codes.hashCode(code));
    assert.strictEqual(runCli(['setup-code', '--hash', 'not-a-code']).status, 2);
    const fresh = runCli(['setup-code', '--hash']);
    assert.strictEqual(fresh.status, 0, fresh.stderr);
    const shown = CODE_RE.exec(fresh.stdout)[0];
    assert.match(fresh.stdout, new RegExp('hash\\s+' + codes.hashCode(codes.normalizeCode(shown))));
  });

  it('[ADMC3] setup-code: the state; --new replaces the pending code, printed once, the old one stops working', async () => {
    assert.strictEqual(runCli(['setup-code']).status, 1, 'no setup state yet');
    assert.strictEqual(await setup.claimFreshPending(db, { coreId, now: Date.now() }), true);
    const old = await setup.mintSetupCode(db, { coreId, ttlMs: 3600000, now: Date.now() });
    const status = runCli(['setup-code']);
    assert.strictEqual(status.status, 0, status.stderr);
    assert.match(status.stdout, /setup state\s+pending/);
    assert.match(status.stdout, /valid until/);
    assert.ok(!status.stdout.includes(old.display), 'a pending code is never shown again');
    const replaced = runCli(['setup-code', '--new']);
    assert.strictEqual(replaced.status, 0, replaced.stderr);
    assert.match(replaced.stdout, /PRYV SETUP CODE/);
    assert.match(replaced.stdout, /\/system\/setup\//);
    const shown = CODE_RE.exec(replaced.stdout)[0];
    assert.strictEqual(replaced.stdout.split(shown).length - 1, 1, 'printed once');
    assert.strictEqual(await setup.redeemSetupCode(db, old.code), null, 'the old code is refused');
    assert.notStrictEqual(await setup.redeemSetupCode(db, shown), null, 'the new code works');
    await setup.markReady(db, { by: 'admin-key', now: Date.now() });
    assert.strictEqual(runCli(['setup-code', '--new']).status, 1, 'nothing to replace once ready');
  });

  it('[ADMC6] setup finish: ready without a first administrator; a second run says so', async () => {
    assert.strictEqual(await setup.claimFreshPending(db, { coreId, now: Date.now() }), true);
    const pendingCode = await setup.mintSetupCode(db, { coreId, ttlMs: 3600000, now: Date.now() });
    const res = runCli(['setup', 'finish']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /claim-code --role owner/);
    const state = await setup.readSetupState(db);
    assert.strictEqual(state.state, 'ready');
    assert.strictEqual(state.readyBy, 'cli');
    assert.strictEqual(await setup.redeemSetupCode(db, pendingCode.code), null, 'the code no longer works');
    const again = runCli(['setup', 'finish']);
    assert.strictEqual(again.status, 0);
    assert.match(again.stdout, /already ready/);
    assert.ok(!res.stdout.includes(pendingCode.display) && !res.stderr.includes(pendingCode.display));
  });

  it('[ADMC4] claim-code: a one-time code for the role, with its TTL; a bad role or TTL is refused', async () => {
    const res = runCli(['claim-code', '--role', 'owner', '--ttl', '10m']);
    assert.strictEqual(res.status, 0, res.stderr);
    const shown = CODE_RE.exec(res.stdout)[0];
    const row = await db.getAccessState(KEYS.claimCodePrefix + codes.hashCode(codes.normalizeCode(shown)));
    assert.ok(row != null);
    assert.strictEqual(row.value.mintedBy, 'cli');
    assert.ok(row.expiresAt <= Date.now() + 10 * 60000 + 1000);
    const claimed = await roles.claimRole(db, shown, { userId: 'adcl-claimer', now: Date.now() });
    assert.strictEqual(claimed.grant.role, 'owner');
    assert.strictEqual(runCli(['claim-code', '--role', 'god']).status, 1);
    assert.strictEqual(runCli(['claim-code', '--ttl', '25h']).status, 1);
  });

  it('[ADMC5] roles list and revoke: the last lasting owner is kept unless --force; sessions revoke', async () => {
    const now = Date.now();
    await roles.grantRole(db, 'adcl-owner-1', { role: 'owner', scope: 'platform', grantedBy: 'test', via: 'grant', now });
    const list = runCli(['roles', 'list']);
    assert.strictEqual(list.status, 0, list.stderr);
    assert.match(list.stdout, /adcl-owner-1/);
    assert.match(list.stdout, /owner @ platform\s+via grant/);
    const kept = runCli(['roles', 'revoke', 'adcl-owner-1']);
    assert.strictEqual(kept.status, 1);
    assert.match(kept.stderr, /last lasting owner/);
    assert.notStrictEqual(await roles.readRoleRow(db, 'adcl-owner-1'), null);
    const sessions = runCli(['sessions', 'revoke', 'adcl-owner-1']);
    assert.strictEqual(sessions.status, 0, sessions.stderr);
    assert.ok((await roles.readRoleRow(db, 'adcl-owner-1')).sessionsRevokedAt >= now);
    assert.strictEqual(runCli(['sessions', 'revoke', 'adcl-nobody']).status, 1);
    const forced = runCli(['roles', 'revoke', 'adcl-owner-1', '--force']);
    assert.strictEqual(forced.status, 0, forced.stderr);
    assert.strictEqual(await roles.readRoleRow(db, 'adcl-owner-1'), null);
    assert.strictEqual(runCli(['roles', 'revoke', 'adcl-owner-1']).status, 1, 'nothing left');
  });

  it('[ADMC7] roles grant: a role at a scope, with an expiry; bad role, scope or expiry refused; the last lasting owner kept unless --force; orphan scopes flagged', async () => {
    const now = Date.now();
    const support1 = await account('adclsupport');
    const owner2 = await account('adclowner');
    const ok = runCli(['roles', 'grant', support1, '--role', 'support', '--scope', 'core:' + coreId, '--expires', '2d']);
    assert.strictEqual(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /Granted: support @ core:/);
    const row = await roles.readRoleRow(db, support1);
    assert.deepStrictEqual(row.grants.map((g) => [g.role, g.scope, g.via, g.grantedBy]), [['support', 'core:' + coreId, 'grant', 'cli']]);
    assert.ok(row.grants[0].expiresAt > now + 47 * 3600000 && row.grants[0].expiresAt < now + 49 * 3600000, 'two days');
    const orphan = runCli(['roles', 'grant', support1, '--role', 'viewer', '--scope', 'zone:nowhere']);
    assert.strictEqual(orphan.status, 0, orphan.stderr);
    assert.match(orphan.stdout, /names no region, zone, hosting or core/);
    const list = runCli(['roles', 'list']);
    assert.match(list.stdout, /viewer @ zone:nowhere .*\[orphan scope\]/);
    assert.doesNotMatch(list.stdout, /support @ core:\S+ .*\[orphan scope\]/);
    assert.strictEqual(runCli(['roles', 'grant', 'adcl-x', '--role', 'god', '--scope', 'platform']).status, 1, 'unknown role');
    const badScope = runCli(['roles', 'grant', 'adcl-x', '--role', 'viewer', '--scope', 'continent:eu']);
    assert.strictEqual(badScope.status, 1);
    assert.match(badScope.stderr, /region:<id>/);
    assert.strictEqual(runCli(['roles', 'grant', 'adcl-x', '--role', 'viewer', '--scope', 'platform', '--expires', '2000-01-01T00:00:00Z']).status, 1, 'past expiry');
    assert.strictEqual(runCli(['roles', 'grant', 'adcl-x', '--role', 'viewer', '--scope', 'platform', '--expires', 'soon']).status, 1, 'unreadable expiry');
    assert.strictEqual(runCli(['roles', 'grant', 'adcl-x', '--role', 'viewer']).status, 1, 'no scope');
    assert.strictEqual(await roles.readRoleRow(db, 'adcl-x'), null, 'nothing written on a refusal');
    // The last lasting owner: replacing its grant by an expiring one needs --force.
    await roles.grantRole(db, owner2, { role: 'owner', scope: 'platform', grantedBy: 'test', via: 'grant', now });
    const kept = runCli(['roles', 'grant', owner2, '--role', 'owner', '--scope', 'platform', '--expires', '1h']);
    assert.strictEqual(kept.status, 1);
    assert.match(kept.stderr, /last lasting owner/);
    assert.strictEqual((await roles.readRoleRow(db, owner2)).grants[0].expiresAt, undefined, 'unchanged');
    const forced = runCli(['roles', 'grant', owner2, '--role', 'owner', '--scope', 'platform', '--expires', '1h', '--force']);
    assert.strictEqual(forced.status, 0, forced.stderr);
    assert.ok((await roles.readRoleRow(db, owner2)).grants[0].expiresAt > now);
  });

  it('[ADEXP] roles grant --expires: a date-time without its zone is refused, as for --since; a date, or a date-time with its zone, is read as UTC', async () => {
    const target = await account('adexp');
    for (const zoneless of ['2099-01-01T12:00', '2099-01-01T12:00:00', '2099-01-01T12:00:00.000']) {
      const res = runCli(['roles', 'grant', target, '--role', 'viewer', '--scope', 'platform', '--expires', zoneless]);
      assert.strictEqual(res.status, 1, zoneless + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /--expires must be .* with its zone/, zoneless);
    }
    assert.strictEqual(await roles.readRoleRow(db, target), null, 'nothing written on a refusal');
    for (const [when, at] of [['2099-01-01', Date.UTC(2099, 0, 1)], ['2099-01-01T12:00:00+02:00', Date.UTC(2099, 0, 1, 10)]]) {
      const ok = runCli(['roles', 'grant', target, '--role', 'viewer', '--scope', 'platform', '--expires', when]);
      assert.strictEqual(ok.status, 0, when + ': ' + ok.stdout + ok.stderr);
      assert.strictEqual((await roles.readRoleRow(db, target)).grants[0].expiresAt, at, when);
    }
  });

  it('[ADMC11] roles grant names an account of this core: an id or a name that is none is refused, nothing written; a stray row is not taken for an account', async () => {
    for (const ghost of ['adcl-ghost-' + Date.now(), 'undefined']) {
      const refused = runCli(['roles', 'grant', ghost, '--role', 'owner', '--scope', 'platform']);
      assert.strictEqual(refused.status, 1, ghost + ': ' + refused.stdout);
      assert.match(refused.stderr, /not an account of this core/);
      assert.strictEqual(await roles.readRoleRow(db, ghost), null, ghost + ': nothing written');
    }
    const stray = 'adcl-stray-' + Date.now();
    await roles.grantRole(db, stray, { role: 'viewer', scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() });
    const onStray = runCli(['roles', 'grant', stray, '--role', 'owner', '--scope', 'platform']);
    assert.strictEqual(onStray.status, 1, onStray.stdout);
    assert.deepStrictEqual((await roles.readRoleRow(db, stray)).grants.map((g) => g.role), ['viewer'], 'unchanged');
    assert.strictEqual(runCli(['roles', 'revoke', stray]).status, 0, 'a stray row is still revoked');
    const id = await account('adclreal');
    const byId = runCli(['roles', 'grant', id, '--role', 'viewer', '--scope', 'platform']);
    assert.strictEqual(byId.status, 0, byId.stderr);
  });

  it('[ADMC8] audit tail: the last records of the platform trail, by method and time, oldest first; bad options refused', async function () {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.roles.set')) await require('api-server/src/methods/systemAdminRoles.ts').default(app.systemAPI);
    const adminKey = config.get('auth:adminAccessKey');
    // A grant names an account of this core.
    const fixtures = globalThis.getNewFixture();
    cleanUps.push(() => fixtures.clean());
    const ids = [];
    for (const name of ['adcltaila', 'adcltailb']) ids.push((await fixtures.user(name + Date.now().toString(36))).attrs.id);
    for (const id of ids) {
      const res = await globalThis.coreRequest.put('/system/admin/roles/' + id).set('authorization', adminKey).send({ role: 'viewer', scope: 'platform' });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    }
    let tail;
    for (let i = 0; i < 50; i++) { // the record is written once the answer is sent
      tail = runCli(['audit', 'tail', '--method', 'system.roles.set', '--since', '10m', '--limit', '2']);
      if (tail.stdout.includes(ids[1])) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.strictEqual(tail.status, 0, tail.stderr);
    const lines = tail.stdout.trim().split('\n');
    assert.strictEqual(lines.length, 2, tail.stdout);
    assert.match(lines[0], new RegExp('system\\.roles\\.set  done  by admin-key  on \\{"userId":"' + ids[0] + '"\\}'));
    assert.ok(lines[1].includes(ids[1]), 'the most recent last');
    const none = runCli(['audit', 'tail', '--method', 'system.no-such-method']);
    assert.strictEqual(none.status, 0, none.stderr);
    assert.match(none.stdout, /No record of system\.no-such-method/);
    assert.strictEqual(runCli(['audit', 'tail', '--limit', '0']).status, 1);
    assert.strictEqual(runCli(['audit', 'tail', '--since', 'yesterday']).status, 1);
    assert.strictEqual(runCli(['audit', 'tail', '--method', 'bad method']).status, 1);
    assert.strictEqual(runCli(['audit', 'tail', 'extra']).status, 2);
  });

  it('[ADMC10] audit tail --username: the acts on that account, matched by the keyed hash of its name; never prints the name', async function () {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const app = globalThis.app;
    if (!app.systemAPI.has('system.getUserInfo')) await require('api-server/src/methods/system.ts').default(app.systemAPI, app.api);
    const username = ('admctail' + Date.now().toString(36)).slice(0, 20);
    const fu = await globalThis.getNewFixture().user(username, { password: 'admc-password-123' });
    try {
      const res = await globalThis.coreRequest.get('/system/user-info/' + username).set('authorization', config.get('auth:adminAccessKey'));
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      let tail;
      for (let i = 0; i < 50; i++) { // the record is written once the answer is sent
        tail = runCli(['audit', 'tail', '--username', username.toUpperCase(), '--method', 'system.getUserInfo', '--since', '10m']);
        if (tail.stdout.includes('system.getUserInfo  done')) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.strictEqual(tail.status, 0, tail.stderr);
      assert.match(tail.stdout, /system\.getUserInfo {2}done {2}by admin-key {2}on .*usernameHash/);
      // (A test fixture may give the account its name as id: that id is not the name printed.)
      assert.ok(!tail.stdout.split(fu.attrs.id).join('').toLowerCase().includes(username), 'the name is not printed');
      const none = runCli(['audit', 'tail', '--username', username + 'x', '--method', 'system.getUserInfo']);
      assert.strictEqual(none.status, 0, none.stderr);
      assert.match(none.stdout, /No record of system\.getUserInfo on that account/);
      // Kept out of the shell history: the name from the standard input, or the account id.
      const fromStdin = runCli(['audit', 'tail', '--username', '-', '--method', 'system.getUserInfo', '--since', '10m'], username + '\n');
      assert.strictEqual(fromStdin.status, 0, fromStdin.stderr);
      assert.match(fromStdin.stdout, /system\.getUserInfo {2}done {2}by admin-key/);
      const byId = runCli(['audit', 'tail', '--account', fu.attrs.id, '--method', 'system.getUserInfo', '--since', '10m']);
      assert.strictEqual(byId.status, 0, byId.stderr);
      assert.match(byId.stdout, /system\.getUserInfo {2}done {2}by admin-key/);
      assert.strictEqual(runCli(['audit', 'tail', '--account', 'bad id']).status, 1);
      assert.match(runCli(['--help']).stdout, /lands in your shell history/);
    } finally {
      await (await require('business/src/users/index.ts').getUsersRepository()).deleteOne(fu.attrs.id).catch(() => {});
    }
  });

  it('[ADMC9] each act of the tool leaves a platform-trail record: subject cli with the OS user, the account by id, role and scope, never a code', async function () {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    const since = Date.now() / 1000 - 1;
    const recordsOf = async (methodId) => {
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      return (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + methodId] }]] }] })).filter((e) => e.time >= since);
    };
    const id = await account('adcltrail');
    assert.strictEqual(runCli(['roles', 'grant', id, '--role', 'viewer', '--scope', 'platform']).status, 0);
    assert.strictEqual(runCli(['sessions', 'revoke', id]).status, 0);
    assert.strictEqual(runCli(['roles', 'revoke', id]).status, 0);
    const claim = runCli(['claim-code', '--role', 'support', '--scope', 'platform']);
    assert.strictEqual(claim.status, 0, claim.stderr);
    const code = CODE_RE.exec(claim.stdout)[0];
    const [granted] = await recordsOf('admin.cli.role.granted');
    assert.ok(granted != null, 'grant recorded');
    assert.ok(granted.streamIds.includes('access-admin-cli'), JSON.stringify(granted.streamIds));
    assert.strictEqual(granted.content.record.subject.via, 'cli');
    assert.strictEqual(typeof granted.content.record.subject.osUser, 'string');
    assert.deepStrictEqual(granted.content.record.target, { userId: id });
    assert.deepStrictEqual(granted.content.record.diff, { role: 'viewer', scope: 'platform' });
    assert.deepStrictEqual((await recordsOf('admin.cli.sessions.revoked')).map((e) => e.content.record.target), [{ userId: id }]);
    assert.deepStrictEqual((await recordsOf('admin.cli.role.deleted')).map((e) => e.content.record.target), [{ userId: id }]);
    const [minted] = await recordsOf('admin.cli.claimCode.created');
    assert.ok(minted != null, 'claim code recorded');
    assert.strictEqual(minted.content.record.diff.role, 'support');
    assert.ok(!JSON.stringify(minted).includes(code) && !JSON.stringify(minted).includes(code.replace(/-/g, '')), 'never the code');
    const tail = runCli(['audit', 'tail', '--method', 'admin.cli.role.granted', '--since', '10m']);
    assert.match(tail.stdout, /admin\.cli\.role\.granted {2}done {2}by cli/);
  });

  describe('[CMAPC] cmc audit-peers', () => {
    async function trailRecords (since) {
      const config = await require('@pryv/boiler').getConfig();
      const storage = require('storages').auditStorage;
      if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return null;
      const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
      const trail = await storage.forUser(PLATFORM_TRAIL_USER_ID);
      return (await trail.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-admin.cli.cmc.peersAudited'] }]] }] })).filter((e) => e.time >= since);
    }

    async function seededAccount (prefix, counterparty) {
      const fixtures = globalThis.getNewFixture();
      cleanUps.push(() => fixtures.clean());
      const name = (prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)).slice(0, 23);
      const id = (await fixtures.user(name)).attrs.id;
      if (counterparty != null) {
        const mall = await require('api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
        await mall.accesses.create(id, {
          type: 'shared', name: 'cmapc', permissions: [{ streamId: ':_cmc:inbox', level: 'create-only' }], clientData: { cmc: { role: 'counterparty', appCode: 'a', scopeStreamId: ':_cmc:apps:a:b', counterparty } },
        });
      }
      return { name, id };
    }

    it('[CMAP7] an account without a finding: exit 0; one platform-trail record with counts only; an unknown account is refused', async () => {
      const since = Date.now() / 1000 - 1;
      const { name, id } = await seededAccount('cmapclean', null);
      const res = runCli(['cmc', 'audit-peers', '--username', name, '--offline']);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /accounts 1, relationships 0/);
      assert.match(res.stdout, /cmc\.allowedPeerHosts {2}off/);
      const records = await trailRecords(since);
      if (records != null) {
        assert.strictEqual(records.length, 1);
        const record = records[0].content.record;
        assert.strictEqual(record.subject.via, 'cli');
        assert.deepStrictEqual(record.target, { userId: id });
        assert.deepStrictEqual(record.diff, { offline: 'true' });
        assert.deepStrictEqual(record.result, { accounts: 1, accountsFailed: 0, relationships: 0, notAllowed: 0, unverified: 0, unreachable: 0, notChecked: 0, hostsLookedUp: 0 });
        // The account is named by its id only (the fixture's id is its name).
        assert.strictEqual(JSON.stringify({ ...records[0], content: { ...records[0].content, record: { ...record, target: null } } }).includes(name), false, 'no user name');
      }
      assert.strictEqual(runCli(['cmc', 'audit-peers', '--username', 'nobody-at-all']).status, 1);
    });

    it('[CMAP8] findings: exit 3, --json lines that parse, no token, the trail holds no name nor host; bad usage exits 2', async () => {
      const since = Date.now() / 1000 - 1;
      const host = 'cmapc bad host';
      const { name } = await seededAccount('cmapfind', { username: 'cmapcvictim', host, apiEndpoint: 'https://cmapctoken@cmapc-evil.example.com/v/' });
      const text = runCli(['cmc', 'audit-peers', '--username', name, '--offline']);
      assert.strictEqual(text.status, 3, text.stdout + text.stderr);
      assert.match(text.stdout, /cmapcvictim@cmapc\?bad\?host {2}https:\/\/cmapc-evil\.example\.com\/v {2}\S+ {2}before-check {2}unverified \(invalid-claim\)/);
      const json = runCli(['cmc', 'audit-peers', '--username', name, '--offline', '--json', '--max-hosts', '5']);
      assert.strictEqual(json.status, 3, json.stdout + json.stderr);
      const lines = json.stdout.trim().split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
      assert.strictEqual(lines[0].counterparty.username, 'cmapcvictim');
      assert.strictEqual(lines[0].endpoint, 'https://cmapc-evil.example.com/v');
      assert.strictEqual(lines[lines.length - 1].summary.relationships, 1);
      assert.strictEqual((text.stdout + json.stdout + text.stderr + json.stderr).includes('cmapctoken'), false, 'no token');
      for (const r of (await trailRecords(since)) ?? []) {
        for (const secret of ['cmapcvictim', 'cmapc-evil', 'bad host', 'cmapctoken']) assert.strictEqual(JSON.stringify(r).includes(secret), false, secret + ' in the trail');
      }
      for (const bad of [['--max-hosts', '0'], ['--max-hosts', '1001'], ['--max-hosts', 'x'], ['extra']]) {
        assert.strictEqual(runCli(['cmc', 'audit-peers', ...bad]).status, 2, bad.join(' '));
      }
      assert.strictEqual(runCli(['cmc']).status, 2);
      // Never verified and without an endpoint to check: listed, no finding.
      const unpaired = await seededAccount('cmapunp', { username: 'cmapcunpaired', host: 'cmapc.example.com' });
      const listed = runCli(['cmc', 'audit-peers', '--username', unpaired.name, '--offline']);
      assert.strictEqual(listed.status, 0, listed.stdout + listed.stderr);
      assert.match(listed.stdout, /never verified, no endpoint to check \(to review, not findings\):\n.*cmapcunpaired@cmapc\.example\.com {2}\(none\) {2}\S+ {2}before-check {2}unpaired\n/);
      assert.strictEqual(text.stdout.includes('never verified'), false);
      assert.strictEqual(runCli(['roles', 'list', '--json']).status, 2);
    });
  });

  it('[ADMCW1] an act whose platform-trail record this process cannot write is refused before it is done', async function () {
    const config = await require('@pryv/boiler').getConfig();
    const storage = require('storages').auditStorage;
    if (config.get('audit:active') !== true || storage?.acceptsPlatformTrail?.() !== true) return this.skip();
    if (typeof storage.existingPathForUser !== 'function' || process.getuid?.() === 0) return this.skip(); // a file per account, not run as root
    const fs = require('fs');
    const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
    await storage.forUser(PLATFORM_TRAIL_USER_ID); // the trail file exists
    const file = storage.existingPathForUser(PLATFORM_TRAIL_USER_ID);
    const mode = fs.statSync(file).mode & 0o777;
    const id = await account('adclro');
    fs.chmodSync(file, 0o444);
    try {
      const granted = runCli(['roles', 'grant', id, '--role', 'viewer', '--scope', 'platform']);
      assert.strictEqual(granted.status, 1, granted.stdout);
      assert.match(granted.stderr, /refused, nothing done/);
      assert.strictEqual(await roles.readRoleRow(db, id), null, 'the act is not done');
      const minted = runCli(['claim-code', '--role', 'support']);
      assert.strictEqual(minted.status, 1);
      assert.ok(!CODE_RE.test(minted.stdout), 'no code minted');
    } finally {
      fs.chmodSync(file, mode);
    }
    const ok = runCli(['roles', 'grant', id, '--role', 'viewer', '--scope', 'platform']);
    assert.strictEqual(ok.status, 0, ok.stderr);
  });

  it('[ADMCW2] a trail file of another OS user is a reason not to write it from this process', function () {
    if (typeof process.getuid !== 'function' || process.getuid() === 0) return this.skip();
    const fs = require('fs');
    const rootOwned = ['/etc/hosts', '/etc/passwd'].find((p) => { try { return fs.statSync(p).uid === 0; } catch { return false; } });
    if (rootOwned == null) return this.skip();
    const { trailWriteProblem } = require('api-server/src/methods/systemAdminAudit.ts');
    assert.match(trailWriteProblem({ existingPathForUser: () => rootOwned }), /belongs to the OS user with uid 0/);
    assert.strictEqual(trailWriteProblem({}), null, 'a database server: nothing to check');
  });
});
