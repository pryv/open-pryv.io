/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { getConfig } = require('@pryv/boiler');
const storage = require('storage');
const { fromCallback } = require('utils');
const { childStorageEngineEnv } = require('test-helpers');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');

/**
 * [ACCV] An app access's narrower entries below a stream it grants to a
 * shared access it creates (`none`, `create-only`, a lower level) are carried
 * into that shared access, on accesses.create and accesses.update; the
 * read-only audit tool lists the shared accesses created before that.
 */
describe('[ACCV] accesses: creator carve-outs carried into child accesses', function () {
  this.timeout(60_000);
  let username, fixtureUser, user, accessStorage, personalToken;

  before(async function () {
    await initTests();
    await initCore();
    await getConfig();
    username = cuid();
    user = { id: username, username };
    accessStorage = (await storage.getStorageLayer()).accesses;
    fixtureUser = await getNewFixture().user(username);
    personalToken = cuid();
    await fixtureUser.access({ type: 'personal', token: personalToken });
    await fixtureUser.session(personalToken);
  });

  // A, A/B, A/B/C and Z, with one event in A, A/B and A/B/C.
  async function tree () {
    const t = { A: 'a' + cuid(), B: 'b' + cuid(), C: 'c' + cuid(), Z: 'z' + cuid() };
    const a = await fixtureUser.stream({ id: t.A, name: t.A });
    const b = await a.stream({ id: t.B, name: t.B });
    await b.stream({ id: t.C, name: t.C });
    await fixtureUser.stream({ id: t.Z, name: t.Z });
    t.evA = cuid(); t.evB = cuid(); t.evC = cuid();
    await fixtureUser.event({ id: t.evA, type: 'note/txt', content: 'in A', streamIds: [t.A] });
    await fixtureUser.event({ id: t.evB, type: 'note/txt', content: 'in B', streamIds: [t.B] });
    await fixtureUser.event({ id: t.evC, type: 'note/txt', content: 'in C', streamIds: [t.C] });
    return t;
  }

  async function appAccess (permissions) {
    const id = cuid();
    const token = cuid();
    await fixtureUser.access({ id, token, name: 'app ' + id, type: 'app', permissions });
    return { id, token };
  }

  async function createShared (token, permissions) {
    const res = await coreRequest.post('/' + username + '/accesses').set('Authorization', token)
      .send({ name: 'shared ' + cuid(), type: 'shared', permissions });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.access;
  }

  async function storedPermissions (accessId) {
    const row = await fromCallback((cb) => accessStorage.findOne(user, { id: accessId }, null, cb));
    return row.permissions;
  }

  function levelOf (permissions, streamId) {
    const p = permissions.find((x) => x.streamId === streamId);
    return p ? p.level : undefined;
  }

  async function listedEventIds (token) {
    const res = await coreRequest.get('/' + username + '/events').set('Authorization', token).query({ limit: 1000 });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.events.map((e) => e.id);
  }

  async function getOneStatus (token, eventId) {
    const res = await coreRequest.get('/' + username + '/events/' + eventId).set('Authorization', token);
    return res.status;
  }

  it('[ACCV01] `none` below the grant: the child carries it and cannot read A/B (events.get, getOne)', async function () {
    const t = await tree();
    const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }]);
    const child = await createShared(app.token, [{ streamId: t.A, level: 'read' }]);
    assert.strictEqual(await getOneStatus(child.token, t.evA), 200);
    assert.strictEqual(await getOneStatus(child.token, t.evB), 403);
    assert.strictEqual(await getOneStatus(child.token, t.evC), 403);
    const listed = await listedEventIds(child.token);
    assert.ok(listed.includes(t.evA), 'A is still readable');
    assert.ok(!listed.includes(t.evB), 'A/B is not listed');
    assert.ok(!listed.includes(t.evC), 'A/B/C is not listed');
    assert.strictEqual(levelOf(await storedPermissions(child.id), t.B), 'none');
  });

  it('[ACCV02] `create-only` below the grant: the child carries it and cannot read or update A/B', async function () {
    const t = await tree();
    const app = await appAccess([{ streamId: t.A, level: 'contribute' }, { streamId: t.B, level: 'create-only' }]);
    const child = await createShared(app.token, [{ streamId: t.A, level: 'contribute' }]);
    assert.strictEqual(levelOf(await storedPermissions(child.id), t.B), 'create-only');
    assert.ok(!(await listedEventIds(child.token)).includes(t.evB));
    assert.strictEqual(await getOneStatus(child.token, t.evB), 403);
    const upd = await coreRequest.put('/' + username + '/events/' + t.evB).set('Authorization', child.token)
      .send({ content: 'changed' });
    assert.strictEqual(upd.status, 403);
  });

  it('[ACCV03] a lower level below the grant: the child carries it and cannot write in A/B', async function () {
    const t = await tree();
    const app = await appAccess([{ streamId: t.A, level: 'contribute' }, { streamId: t.B, level: 'read' }]);
    const child = await createShared(app.token, [{ streamId: t.A, level: 'contribute' }]);
    assert.strictEqual(levelOf(await storedPermissions(child.id), t.B), 'read');
    const inB = await coreRequest.post('/' + username + '/events').set('Authorization', child.token)
      .send({ type: 'note/txt', content: 'x', streamIds: [t.B] });
    assert.strictEqual(inB.status, 403);
    const inA = await coreRequest.post('/' + username + '/events').set('Authorization', child.token)
      .send({ type: 'note/txt', content: 'x', streamIds: [t.A] });
    assert.strictEqual(inA.status, 201);
    assert.strictEqual(await getOneStatus(child.token, t.evB), 200, 'reading A/B stays allowed');
  });

  it('[ACCV04] `read` below a `create-only` grant leaves nothing: the child gets `none` there', async function () {
    const t = await tree();
    const app = await appAccess([{ streamId: t.A, level: 'contribute' }, { streamId: t.B, level: 'read' }]);
    const child = await createShared(app.token, [{ streamId: t.A, level: 'create-only' }]);
    assert.strictEqual(levelOf(await storedPermissions(child.id), t.B), 'none');
  });

  it('[ACCV05] a `*` grant carries the creator\'s carve-outs anywhere in the store', async function () {
    const t = await tree();
    const app = await appAccess([{ streamId: '*', level: 'read' }, { streamId: t.B, level: 'none' }]);
    const child = await createShared(app.token, [{ streamId: '*', level: 'read' }]);
    assert.strictEqual(levelOf(await storedPermissions(child.id), t.B), 'none');
    assert.strictEqual(await getOneStatus(child.token, t.evB), 403);
    assert.strictEqual(await getOneStatus(child.token, t.evA), 200);
  });

  it('[ACCV06] a grant inside a carve-out keeps its reach: A/B/C stays readable under A/B none', async function () {
    const t = await tree();
    const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }, { streamId: t.C, level: 'read' }]);
    const child = await createShared(app.token, [{ streamId: t.A, level: 'read' }]);
    const perms = await storedPermissions(child.id);
    assert.strictEqual(levelOf(perms, t.B), 'none');
    assert.strictEqual(levelOf(perms, t.C), 'read');
    assert.strictEqual(await getOneStatus(child.token, t.evB), 403);
    assert.strictEqual(await getOneStatus(child.token, t.evC), 200);
  });

  it('[ACCV07] regression: entries outside the granted streams, or not narrower, are not added', async function () {
    const t = await tree();
    const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'read' }, { streamId: t.Z, level: 'none' }]);
    const child = await createShared(app.token, [{ streamId: t.A, level: 'read' }]);
    const streamPerms = (await storedPermissions(child.id)).filter((p) => p.streamId != null);
    assert.deepStrictEqual(streamPerms, [{ streamId: t.A, level: 'read' }]);
  });

  it('[ACCV08] regression: a personal token creates exactly what it asks for', async function () {
    const t = await tree();
    const child = await createShared(personalToken, [{ streamId: t.A, level: 'read' }]);
    const streamPerms = (await storedPermissions(child.id)).filter((p) => p.streamId != null);
    assert.deepStrictEqual(streamPerms, [{ streamId: t.A, level: 'read' }]);
  });

  it('[ACCV09] accesses.update widening a child to A carries the managing app\'s carve-out', async function () {
    const t = await tree();
    const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }, { streamId: t.Z, level: 'read' }]);
    // The child starts on Z only, then is widened to A, by the owner and by the app.
    const child = await createShared(app.token, [{ streamId: t.Z, level: 'read' }]);
    let head = child.id;
    for (const token of [personalToken, app.token]) {
      const narrow = await coreRequest.put('/' + username + '/accesses/' + head).set('Authorization', personalToken)
        .send({ permissions: [{ streamId: t.Z, level: 'read' }] });
      assert.strictEqual(narrow.status, 200, JSON.stringify(narrow.body));
      assert.strictEqual(levelOf(await storedPermissions(child.id), t.B), undefined, 'fixture: no carve-out yet');
      const res = await coreRequest.put('/' + username + '/accesses/' + narrow.body.access.id).set('Authorization', token)
        .send({ permissions: [{ streamId: t.A, level: 'read' }] });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      head = res.body.access.id;
      assert.strictEqual(levelOf(await storedPermissions(child.id), t.B), 'none');
      assert.strictEqual(await getOneStatus(child.token, t.evA), 200);
      assert.strictEqual(await getOneStatus(child.token, t.evB), 403);
      assert.ok(!(await listedEventIds(child.token)).includes(t.evB));
    }
  });

  describe('[ACCV10] bin/access-scope-audit.js', function () {
    async function runTool (...args) {
      return execFileSync(process.execPath, ['bin/access-scope-audit.js', '--user', username, ...args], {
        cwd: repoRoot,
        env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test', ...childStorageEngineEnv() },
        encoding: 'utf8'
      });
    }

    it('[ACCV10A] reports a child planted without the carve-out, ignores a compliant one, and writes nothing', async function () {
      const t = await tree();
      const app = await appAccess([{ streamId: t.A, level: 'read' }, { streamId: t.B, level: 'none' }]);
      const overId = cuid();
      const overToken = cuid();
      await fixtureUser.access({
        id: overId,
        token: overToken,
        name: 'over ' + overId,
        type: 'shared',
        permissions: [{ streamId: t.A, level: 'read' }],
        createdBy: app.id,
        modifiedBy: app.id
      });
      const okChild = await createShared(app.token, [{ streamId: t.A, level: 'read' }]);
      const before = await fromCallback((cb) => accessStorage.findOne(user, { id: overId }, null, cb));

      const out = await runTool();
      assert.match(out, /REPORT ONLY/);
      assert.ok(out.includes('access ' + overId + ' (shared, created by ' + app.id + '): reaches a carve-out (1 missing entry)'), out);
      assert.ok(!out.includes(okChild.id), 'the compliant child is not listed');
      assert.ok(!out.includes(overToken) && !out.includes(app.token), 'tokens are never printed');

      const after = await fromCallback((cb) => accessStorage.findOne(user, { id: overId }, null, cb));
      assert.deepStrictEqual(after.permissions, before.permissions);
      assert.strictEqual(after.modified, before.modified);
      assert.strictEqual(after.serial ?? null, before.serial ?? null);
    });

    it('[ACCV10D] lists a live access whose non-personal creator is gone, not one whose personal creator was deleted', async function () {
      const t = await tree();
      // A grant removed without its sub-access (a revoke through the consent
      // helpers used to leave it behind): the creator row is gone altogether.
      const gone = await appAccess([{ streamId: t.A, level: 'read' }]);
      const orphan = await createShared(gone.token, [{ streamId: t.A, level: 'read' }]);
      await fromCallback((cb) => accessStorage.removeOne(user, { id: gone.id }, cb));
      // An app created while logged in, whose login session was deleted: kept
      // on purpose, so not reported.
      const patId = cuid();
      await fixtureUser.access({ id: patId, token: cuid(), type: 'personal' });
      const appOfPat = cuid();
      await fixtureUser.access({ id: appOfPat, token: cuid(), name: 'app ' + appOfPat, type: 'app', permissions: [{ streamId: t.A, level: 'read' }], createdBy: patId });
      await fromCallback((cb) => accessStorage.delete(user, { id: patId }, cb));
      // Minted by the platform itself (a consent grant, an OAuth session...):
      // managed by no access, and not an orphan.
      const systemMinted = cuid();
      await fixtureUser.access({ id: systemMinted, token: cuid(), name: 'grant ' + systemMinted, type: 'app', permissions: [{ streamId: t.A, level: 'read' }], createdBy: 'system', modifiedBy: 'system' });

      const out = await runTool();
      assert.ok(out.includes('access ' + orphan.id + ' (shared, created by ' + gone.id + '): no longer managed (creator absent; no expiry)'), out);
      assert.ok(!out.includes(appOfPat), 'the app of a deleted personal access is not listed: ' + out);
      assert.ok(!out.includes(systemMinted), 'a platform-minted access is not listed: ' + out);
      assert.ok(!out.includes(orphan.token), 'tokens are never printed');
      const still = await fromCallback((cb) => accessStorage.findOne(user, { id: orphan.id }, null, cb));
      assert.ok(still != null, 'the tool deletes nothing');
    });

    it('[ACCV10C] checks a child of an app access holding an audit stream permission', async function () {
      const t = await tree();
      const app = await appAccess([
        { streamId: t.A, level: 'read' },
        { streamId: t.B, level: 'none' },
        { streamId: ':_audit:access-' + cuid(), level: 'read' }
      ]);
      const overId = cuid();
      await fixtureUser.access({
        id: overId,
        token: cuid(),
        name: 'over ' + overId,
        type: 'shared',
        permissions: [{ streamId: t.A, level: 'read' }],
        createdBy: app.id,
        modifiedBy: app.id
      });
      // the API server resolves the same audit stream when the app creates a child
      const okChild = await createShared(app.token, [{ streamId: t.A, level: 'read' }]);
      assert.strictEqual(levelOf(await storedPermissions(okChild.id), t.B), 'none');
      const before = await fromCallback((cb) => accessStorage.findOne(user, { id: overId }, null, cb));

      const out = await runTool('--dry-run');
      assert.ok(out.includes('access ' + overId + ' (shared, created by ' + app.id + '): reaches a carve-out (1 missing entry)'), out);
      assert.ok(!out.includes(okChild.id), 'the compliant child is not listed');
      const after = await fromCallback((cb) => accessStorage.findOne(user, { id: overId }, null, cb));
      assert.deepStrictEqual(after, before);
    });

    it('[ASAF] creates no audit database for an account that has none (SQLite audit storage)', async function () {
      const config = await getConfig();
      if (config.get('storages:audit:engine') !== 'sqlite') this.skip();
      const audit = require('audit').default;
      // An account of its own, written straight to storage: no API call has
      // opened its audit database.
      const other = cuid();
      const otherFixture = await getNewFixture().user(other);
      const otherUser = { id: other, username: other };
      const s = { A: 'a' + cuid(), B: 'b' + cuid() };
      const a = await otherFixture.stream({ id: s.A, name: s.A });
      await a.stream({ id: s.B, name: s.B });
      const appId = cuid();
      await otherFixture.access({
        id: appId,
        token: cuid(),
        name: 'app ' + appId,
        type: 'app',
        permissions: [
          { streamId: s.A, level: 'read' },
          { streamId: s.B, level: 'none' },
          { streamId: ':_audit:accesses', level: 'read' },
          { streamId: ':_audit:actions', level: 'read' }
        ]
      });
      const overId = cuid();
      await otherFixture.access({
        id: overId,
        token: cuid(),
        name: 'over ' + overId,
        type: 'shared',
        permissions: [{ streamId: s.A, level: 'read' }],
        createdBy: appId,
        modifiedBy: appId
      });
      // A fixture account's id is its username.
      const planted = await fromCallback((cb) => accessStorage.findOne(otherUser, { id: overId }, null, cb));
      assert.ok(planted != null, 'precondition: the planted access is stored under the account id');
      const auditDbPath = audit.storage.existingPathForUser(other);
      assert.strictEqual(fs.existsSync(auditDbPath), false, 'precondition: the account has no audit database');

      const out = execFileSync(process.execPath, ['bin/access-scope-audit.js', '--user', other], {
        cwd: repoRoot,
        env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test', ...childStorageEngineEnv() },
        encoding: 'utf8'
      });
      assert.ok(out.includes('access ' + overId + ' (shared, created by ' + appId + '): reaches a carve-out (1 missing entry)'), out);
      assert.strictEqual(fs.existsSync(auditDbPath), false, 'the tool created an audit database for the account');
    });

    it('[ACCV10E] lists restrictions not carried, children outliving their creator, the orphan split, and what accesses.childClip changes', async function () {
      // An account of its own: the closing counts are this account's.
      const other = cuid();
      const otherFixture = await getNewFixture().user(other);
      const otherUser = { id: other, username: other };
      const s = { A: 'a' + cuid(), B: 'b' + cuid() };
      const a = await otherFixture.stream({ id: s.A, name: s.A });
      await a.stream({ id: s.B, name: s.B });
      const now = Date.now() / 1000;
      const read = [{ streamId: s.A, level: 'read' }];
      const plant = async (attrs) => {
        const id = cuid();
        await otherFixture.access({ name: attrs.type + ' ' + id, token: cuid(), ...attrs, id });
        return id;
      };
      const child = (creator, extra = {}) => plant({ type: 'shared', permissions: read, createdBy: creator, modifiedBy: creator, ...extra });
      // A restriction its creator holds and it does not.
      const noHooks = await plant({ type: 'app', permissions: [...read, { feature: 'webhooks', setting: 'forbidden' }] });
      const lacksFeature = await child(noHooks);
      // Outliving a creator that expires later, and one whose creator has expired.
      const expiring = await plant({ type: 'app', permissions: read, expires: now + 3600 });
      const outlives = await child(expiring);
      const expired = await plant({ type: 'app', permissions: read, expires: now - 60 });
      const ofExpired = await child(expired, { expires: now + 3600 });
      // Creator deleted (its deletion record says app), creator absent (no trace).
      const deletedApp = await plant({ type: 'app', permissions: read });
      const ofDeleted = await child(deletedApp);
      await fromCallback((cb) => accessStorage.delete(otherUser, { id: deletedApp }, cb));
      const absentCreator = cuid();
      const ofAbsent = await child(absentCreator);
      // Created through an OAuth session since retired and deleted: checked against the consent grant.
      const grant = await plant({ type: 'app', permissions: [...read, { streamId: s.B, level: 'none' }], createdBy: 'system', modifiedBy: 'system' });
      const session = await plant({ type: 'app', permissions: read, createdBy: 'system', modifiedBy: 'system', clientData: { oauth: { dataGrantId: grant } } });
      const ofSession = await child(session);
      await fromCallback((cb) => accessStorage.delete(otherUser, { id: session }, cb));
      // Sessions exchanged from a listed shared access: a live one counted, an expired one and one of an unlisted access not.
      const exchangeOf = (subject, extra = {}) => plant({ type: 'app', permissions: read, createdBy: 'system', modifiedBy: 'system', clientData: { oauth: { dataGrantId: subject, accessExchange: true } }, ...extra });
      await exchangeOf(lacksFeature);
      await exchangeOf(outlives, { expires: now - 60 });
      await exchangeOf(ofAbsent);

      const out = execFileSync(process.execPath, ['bin/access-scope-audit.js', '--user', other], {
        cwd: repoRoot,
        env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test', ...childStorageEngineEnv() },
        encoding: 'utf8'
      });
      const line = (id) => out.split('\n').filter((l) => l.includes('access ' + id + ' ')).join('\n');
      assert.match(line(lacksFeature), /created by .*\): lacks its creator's restrictions webhooks: forbidden/, out);
      assert.match(line(outlives), /\): no expiry, after its creator \(/, out);
      assert.match(line(ofExpired), /\): its creator expired /, out);
      assert.match(line(ofDeleted), /no longer managed \(creator deleted; no expiry\)/, out);
      assert.match(line(ofAbsent), /no longer managed \(creator absent; no expiry\)/, out);
      assert.ok(line(ofSession).includes('created by ' + grant + '): reaches a carve-out (1 missing entry)'), out);
      assert.ok(!line(ofSession).includes('no longer managed'), 'a retired session leads to its grant: ' + out);
      assert.match(out, /accesses\.childClip is off on this core\./);
      // Narrowed: lacksFeature, outlives, ofSession; refused: ofExpired, ofDeleted; ofAbsent: not limited.
      assert.match(out, /Set to enforce, it would limit .*: 3 narrowed, 2 refused\./, out);
      assert.match(out, /Live sessions exchanged from those shared accesses: 1\./, out);
    });

    it('[ASAPC] the childClip verdict reads this core\'s row of the platform configuration, as the server does', async function () {
      const pc = require('business/src/platformConfig/index.ts');
      const db = require('storages').platformDB;
      const config = await getConfig();
      const coreId = config.get('core:id') || 'single';
      const rowKey = pc.coreRowPrefix(coreId) + 'accesses.childClip';
      const run = () => execFileSync(process.execPath, ['bin/access-scope-audit.js', '--user', username], {
        cwd: repoRoot,
        env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test', ...childStorageEngineEnv() },
        encoding: 'utf8'
      });
      assert.match(run(), /accesses\.childClip is off on this core\./, 'fixture: no row, the files say off');
      await db.setPlatformKv(rowKey, JSON.stringify({ value: 'enforce', updatedAt: Date.now(), updatedBy: { kind: 'cli', coreId } }));
      try {
        const out = run();
        assert.match(out, /accesses\.childClip is enforce on this core \(set by the platform configuration; this core's files say off\)\./, out);
        assert.match(out, /With it, the shared accesses listed above/, out);
      } finally {
        await db.deletePlatformKv(rowKey);
      }
      assert.match(run(), /accesses\.childClip is off on this core\./, 'the row removed');
    });

    it('[ACCV10F] lists a shared access holding relationshipReach on a scope its creator does not anchor, and counts it as narrowed by accesses.childClip', async function () {
      // An account of its own: the closing counts are this account's.
      const other = cuid();
      const otherFixture = await getNewFixture().user(other);
      const scope = (name) => ':_cmc:apps:accv10f:' + name;
      const reach = { feature: 'relationshipReach', setting: 'allowed' };
      const plant = async (attrs) => {
        const id = cuid();
        await otherFixture.access({ name: attrs.type + ' ' + id, token: cuid(), ...attrs, id });
        return id;
      };
      const child = (creator, permissions) => plant({ type: 'shared', permissions, createdBy: creator, modifiedBy: creator });
      // Reads every scope through `*` only: it anchors none.
      const star = await plant({ type: 'app', permissions: [{ streamId: '*', level: 'read' }, reach] });
      const ofStar = await child(star, [{ streamId: scope('a'), level: 'read' }, reach]);
      // Anchors scope a (and reads the rest through `*`).
      const anchored = await plant({ type: 'app', permissions: [{ streamId: '*', level: 'read' }, { streamId: scope('a'), level: 'read' }, reach] });
      const below = await child(anchored, [{ streamId: scope('a') + ':sub', level: 'read' }, reach]);
      const elsewhere = await child(anchored, [{ streamId: scope('b'), level: 'read' }, reach]);
      const noReach = await child(anchored, [{ streamId: scope('b'), level: 'read' }]);

      const out = execFileSync(process.execPath, ['bin/access-scope-audit.js', '--user', other], {
        cwd: repoRoot,
        env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test', ...childStorageEngineEnv() },
        encoding: 'utf8'
      });
      const line = (id) => out.split('\n').filter((l) => l.includes('access ' + id + ' ')).join('\n');
      assert.ok(line(ofStar).includes('created by ' + star + '): reaches relationships its creator does not anchor (1 scope)'), out);
      assert.ok(line(elsewhere).includes('created by ' + anchored + '): reaches relationships its creator does not anchor (1 scope)'), out);
      assert.ok(!line(below).includes('does not anchor'), 'a scope below its creator\'s anchor: ' + out);
      assert.ok(!line(noReach).includes('does not anchor'), 'without the feature: ' + out);
      assert.match(out, /reaching unanchored scopes\s+2\n/, out);
      assert.match(out, /Set to enforce, it would limit .*: 2 narrowed, 0 refused\./, out);
    });

    it('[ACCV10B] --help prints the usage and exits 0', function () {
      const out = execFileSync(process.execPath, ['bin/access-scope-audit.js', '--help'], { cwd: repoRoot, encoding: 'utf8' });
      assert.match(out, /Report only: nothing is written/);
    });
  });
});
