/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
/* global initTests, initCore, coreRequest, getNewFixture, assert */

const { withInjectedConfig } = require('test-helpers');
const roles = require('business/src/admin/roles.ts');
const sessions = require('business/src/admin/sessions.ts');
const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
const timestamp = require('unix-timestamp');

/**
 * [MAST] who may write a mail template that carries a one-time secret: an
 * owner with a recent second factor (and the admin key), never an operator
 * alone; what the list, the dry run and the trail say of one.
 */

const MIN = 60 * 1000;
const BASE = '/system/admin/mail/templates/';
const SENSITIVE = ['reset-password', 'verify-email', 'welcome-email', 'email-challenge', 'account-transfer-named', 'account-transfer-claim'];
const ELSEWHERE = '| <img src="//other.example/p.gif?t=#{RESET_TOKEN}">';

describe('[MAST] mail templates that carry a secret, over /system', function () {
  this.timeout(60000);
  let db, adminKey, coreId, operator, owner, staleOwner;
  const roleUsers = [];

  before(async function () {
    await initTests();
    await initCore();
    adminKey = (await require('@pryv/boiler').getConfig()).get('auth:adminAccessKey');
    db = require('storages').platformDB;
    coreId = require('platform').platform.coreId;
    operator = await roleSession('operator', Date.now());
    owner = await roleSession('owner', Date.now());
    staleOwner = await roleSession('owner', null);
    await cleanup();
  });

  afterEach(cleanup);
  after(async () => { for (const id of roleUsers) await db.deletePlatformKv('admin-role/' + id); });

  async function cleanup () {
    for (const r of await db.getAllMailTemplates()) await db.deleteMailTemplate(r.type, r.lang, r.part);
  }

  async function roleSession (role, mfaAt, userId = uniqueName('mast', 20)) {
    roleUsers.push(userId);
    await roles.grantRole(db, userId, { role, scope: 'platform', grantedBy: 'test', via: 'grant', now: Date.now() - 1000 });
    return 'AdminSession ' + (await sessions.createAdminSession(db, { userId, homeCore: coreId, mfaAt, now: Date.now(), ttlMs: 60 * MIN })).token;
  }

  const put = (path, body, authorization) => coreRequest.put(BASE + path).set('authorization', authorization).send(typeof body === 'string' ? { pug: body } : body);
  const del = (path, authorization) => coreRequest.delete(BASE + path).set('authorization', authorization);
  const list = async (authorization = adminKey) => {
    const res = await coreRequest.get(BASE.slice(0, -1)).set('authorization', authorization);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.templates;
  };
  function assertNeedsOwner (res, label) {
    assert.equal(res.status, 403, label + ': ' + JSON.stringify(res.body));
    assert.equal(res.body.error.id, 'forbidden', label);
    assert.deepEqual(res.body.error.data, { permission: 'config:security' }, label);
  }

  async function trail (methodId, since, userId = PLATFORM_TRAIL_USER_ID) {
    const deadline = Date.now() + 5000;
    for (;;) {
      const store = await require('storages').auditStorage.forUser(userId);
      const rows = (await store.getEvents({ query: [{ type: 'streamsQuery', content: [[{ any: ['action-' + methodId] }]] }] })).filter((e) => e.time >= since);
      if (rows.length > 0 || Date.now() > deadline) return rows;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  async function auditActive () {
    return (await require('@pryv/boiler').getConfig()).get('audit:active') === true;
  }

  it('[MA61] an operator writes and removes no template of a mail that carries a secret, in any language or part', async () => {
    for (const type of SENSITIVE) {
      await db.setMailTemplate(type, 'en', 'html', 'p stored');
      for (const path of [type + '/en/html', type + '/en/subject', type + '/zz/html', type + '/en/text']) {
        assertNeedsOwner(await put(path, 'p Hello', operator), 'PUT ' + path);
        assertNeedsOwner(await del(path, operator), 'DELETE ' + path);
      }
      assert.equal(await db.getMailTemplate(type, 'en', 'html'), 'p stored', type);
    }
    assert.equal((await db.getAllMailTemplates()).length, SENSITIVE.length, 'nothing else stored');
  });

  it('[MA62] a template that names a secret is owner-only whatever its type, as is every part of a type with such a row', async () => {
    assertNeedsOwner(await put('my-own/en/html', 'p #{RESET_TOKEN}', operator), 'PUT by content');
    assert.equal(await db.getMailTemplate('my-own', 'en', 'html'), null);
    await db.setMailTemplate('my-own', 'en', 'html', 'p #{RESET_TOKEN}');
    assertNeedsOwner(await put('my-own/en/html', 'p Call us', operator), 'PUT over it');
    assertNeedsOwner(await put('my-own/en/subject', '| Call us', operator), 'PUT beside it');
    assertNeedsOwner(await del('my-own/en/html', operator), 'DELETE');
    assert.equal(await db.getMailTemplate('my-own', 'en', 'html'), 'p #{RESET_TOKEN}');
    await withInjectedConfig({ services: { email: { resetPasswordTemplate: 'renamed-reset' } } }, async () => {
      assertNeedsOwner(await put('renamed-reset/en/html', 'p Hello', operator), 'configured name');
      assertNeedsOwner(await put('reset-password/en/html', 'p Hello', operator), 'default name');
    });
  });

  it('[MA63] an operator still writes the notices that carry no secret, whatever the rows of other types', async () => {
    await db.setMailTemplate('my-own', 'en', 'html', 'p #{RESET_TOKEN}');
    for (const path of ['mfa-change/en/html', 'account-transfer-started/en/html', 'notice-x/en/subject']) {
      const res = await put(path, '| Hello #{USERNAME}', operator);
      assert.equal(res.status, 204, path + ': ' + JSON.stringify(res.body));
      assert.equal((await del(path, operator)).status, 204, path);
    }
  });

  it('[MA64] an owner needs a recent second factor; with it, and with the admin key, the write goes through', async () => {
    for (const res of [await put('reset-password/en/html', 'p #{RESET_LINK}', staleOwner), await del('reset-password/en/html', staleOwner)]) {
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.deepEqual(res.body.error.data, { stepUp: true });
    }
    assert.equal(await db.getMailTemplate('reset-password', 'en', 'html'), null);
    for (const authorization of [owner, adminKey]) {
      const res = await put('reset-password/en/html', 'p #{RESET_LINK}', authorization);
      assert.equal(res.status, 204, JSON.stringify(res.body));
      assert.equal((await del('reset-password/en/html', authorization)).status, 204);
    }
    assert.equal((await put('mfa-change/en/html', 'p Hello', staleOwner)).status, 204, 'no second factor asked for a notice');
  });

  it('[MA65] a template that would send a secret elsewhere is refused to the owner and the admin key too', async () => {
    for (const pug of [ELSEWHERE, 'p https://other.example/?t=#{RESET_TOKEN}', 'img(src=RESET_LINK)', 'p #{RESET_LINK}\na(href="https://other.example/") x']) {
      for (const authorization of [owner, adminKey]) {
        const res = await put('reset-password/en/html', pug, authorization);
        assert.equal(res.status, 400, pug + ': ' + JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'invalid-parameters-format');
        assert.ok(res.body.error.data.problems.length > 0);
      }
    }
    assert.equal(await db.getMailTemplate('reset-password', 'en', 'html'), null);
    await withInjectedConfig({ services: { email: { templateLinkHosts: ['other.example'] } } }, async () => {
      assert.equal((await put('reset-password/en/html', 'p #{RESET_LINK}\na(href="https://other.example/") x', adminKey)).status, 204, 'a listed host');
    });
  });

  it('[MA66] the list says which templates carry a secret, which are in use and why not', async () => {
    await db.setMailTemplate('reset-password', 'en', 'subject', '| Stored');
    await db.setMailTemplate('reset-password', 'en', 'html', ELSEWHERE);
    await db.setMailTemplate('my-own', 'en', 'html', 'p #{CODE}\np https://other.example/x');
    await db.setMailTemplate('mfa-change', 'en', 'html', 'p Hello');
    const rows = await list(operator);
    const of = (type, part) => rows.find((r) => r.type === type && r.part === part);
    assert.deepEqual([of('reset-password', 'html').sensitive, of('reset-password', 'html').inUse, of('reset-password', 'html').secretLocals], [true, false, ['RESET_TOKEN']]);
    assert.ok(of('reset-password', 'html').problems.length > 0);
    assert.deepEqual([of('reset-password', 'subject').sensitive, of('reset-password', 'subject').inUse, of('reset-password', 'subject').problems], [true, false, []]);
    assert.deepEqual([of('my-own', 'html').sensitive, of('my-own', 'html').inUse, of('my-own', 'html').warnings.length], [true, true, 1]);
    // A body stored without its subject: the shipped pair is sent, as for a send.
    assert.deepEqual([of('mfa-change', 'html').sensitive, of('mfa-change', 'html').secretLocals, of('mfa-change', 'html').inUse], [false, [], false]);
    assert.match(of('mfa-change', 'html').sha256, /^[0-9a-f]{64}$/);
    assert.equal(of('mfa-change', 'html').length, 'p Hello'.length);
  });

  it('[MA67] the trail: digests before and after, what it prints and links to, never the text; a refusal with its target', async function () {
    if (!await auditActive()) return this.skip();
    const first = 'p one #{RESET_LINK}';
    const second = 'p two #{RESET_LINK}\na(href="mailto:x@y.example") x\np https://other.example/x';
    await db.setMailTemplate('reset-password', 'en', 'html', first);
    let since = timestamp.now();
    assert.equal((await put('reset-password/en/html', second, owner)).status, 204);
    let [rec] = await trail('system.mailTemplates.set', since);
    const { diff } = rec.content.record;
    assert.equal(diff.pug.length, second.length);
    assert.equal(diff.previous.length, first.length);
    assert.match(diff.previous.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual([diff.sensitive, diff.secretLocals, diff.hosts, diff.warnings.length], [true, ['RESET_LINK'], ['other.example'], 1]);
    assert.ok(!JSON.stringify(rec).includes('RESET_LINK}'), 'never the text');

    since = timestamp.now();
    assert.equal((await del('reset-password/en/html', owner)).status, 204);
    [rec] = await trail('system.mailTemplates.delete', since);
    assert.equal(rec.content.record.diff.previous.length, second.length);
    assert.equal(rec.content.record.diff.sensitive, true);

    since = timestamp.now();
    assertNeedsOwner(await put('reset-password/en/html', second, operator), 'refused');
    [rec] = await trail('system.mailTemplates.set', since);
    assert.equal(rec.type, 'audit-log/pryv-api-error');
    assert.deepEqual(rec.content.record.target, { type: 'reset-password', lang: 'en', part: 'html' });
    assert.equal(rec.content.record.subject.role, 'operator');
  });

  it('[MA68] validateOnly: the same permission, every check, nothing stored nor recorded, no second factor asked', async function () {
    const since = timestamp.now();
    assertNeedsOwner(await put('reset-password/en/html', { pug: 'p x', validateOnly: true }, operator), 'operator');
    let res = await put('reset-password/en/html', { pug: ELSEWHERE, validateOnly: true }, staleOwner);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.valid, false);
    assert.ok(res.body.problems.length > 0);
    assert.deepEqual([res.body.sensitive, res.body.stepUp, res.body.secretLocals], [true, true, ['RESET_TOKEN']]);
    res = await put('mfa-change/en/html', { pug: 'p x', validateOnly: true }, operator);
    assert.deepEqual([res.status, res.body.valid, res.body.problems, res.body.sensitive, res.body.stepUp], [200, true, [], false, false]);
    assert.equal((await put('mfa-change/en/html', { pug: 'p x', validateOnly: 'yes' }, operator)).status, 400);
    assert.deepEqual(await db.getAllMailTemplates(), []);
    assert.equal((await put('mfa-change/en/html', { pug: 'p x', validateOnly: false }, operator)).status, 204, 'false is a write');
    if (await auditActive()) {
      const rows = await trail('system.mailTemplates.set', since);
      assert.equal(rows.length, 1, 'the write alone');
      assert.equal(rows[0].content.record.target.type, 'mfa-change');
    }
  });

  it('[MA71] a dry run leaves nothing in the administrator\'s own trail, a write does', async function () {
    if (!await auditActive()) return this.skip();
    const user = await getNewFixture().user(uniqueName('mast', 20), { password: 'mast-password-123' });
    const session = await roleSession('owner', Date.now(), user.attrs.id);
    const since = timestamp.now();
    assert.equal((await put('mfa-change/en/html', { pug: 'p x', validateOnly: true }, session)).status, 200);
    assert.equal((await put('mfa-change/en/html', 'p x', session)).status, 204);
    const rows = await trail('admin.act', since, user.attrs.id);
    assert.deepEqual(rows.map((r) => r.content.record.methodId), ['system.mailTemplates.set']);
  });

  it('[MA72] a permission at scope platform: held on this core and from a platform grant, or the admin key', () => {
    const { holdsPlatformPermission } = require('api-server/src/methods/helpers/ownerGate.ts');
    const grant = (role, scope) => ({ grants: [{ role, scope, grantedAt: Date.now() - 1000, grantedBy: 'test', via: 'grant' }], updatedAt: Date.now() });
    const held = new Set(['config:security']);
    const of = (subject) => holdsPlatformPermission(subject, 'config:security');
    assert.equal(of({ kind: 'session', permissions: held, denied: [], role: grant('owner', 'platform') }), true);
    assert.equal(of({ kind: 'key', permissions: held, denied: [] }), true);
    assert.equal(of({ kind: 'session', permissions: new Set(), denied: [], role: grant('owner', 'platform') }), false, 'withheld on this core');
    assert.equal(of({ kind: 'session', permissions: held, denied: [], role: grant('operator', 'platform') }), false, 'not from a platform grant');
    assert.equal(of({ kind: 'session', permissions: held, denied: [], role: null }), false);
    assert.equal(of({ kind: 'key', permissions: new Set(), denied: [] }), false);
    assert.equal(of(undefined), false);
  });

  it('[MA69] under lockdown of mail the owner is refused too', async () => {
    await withInjectedConfig({ admin: { lockdown: { capabilities: { mail: 'readonly' } } } }, async () => {
      for (const res of [await put('reset-password/en/html', 'p #{RESET_LINK}', owner), await put('mfa-change/en/html', 'p x', adminKey), await del('reset-password/en/html', owner)]) {
        assert.equal(res.status, 403, JSON.stringify(res.body));
        assert.equal(res.body.error.id, 'admin-lockdown-capability');
      }
    });
    assert.deepEqual(await db.getAllMailTemplates(), []);
  });

  it('[MA70] a stored row that is refused loses no mail: the shipped template is sent', async () => {
    const mail = require('mail');
    const { mailTemplateRules } = require('business/src/emails/sensitiveTemplates.ts');
    const config = await require('@pryv/boiler').getConfig();
    await db.setMailTemplate('reset-password', 'en', 'subject', '| Stored');
    await db.setMailTemplate('reset-password', 'en', 'html', ELSEWHERE);
    await mail.close();
    await mail.init({ getAllMailTemplates: () => db.getAllMailTemplates(), smtp: { jsonTransport: true }, from: 'test@example.com', rules: () => mailTemplateRules(config) });
    try {
      const { result } = await mail.send({
        type: 'reset-password', lang: 'en', recipient: { email: 'ma70@example.com', name: 'ma70' }, substitutions: { RESET_TOKEN: 'S3CR3T', RESET_LINK: 'https://account.example.com/?resetToken=S3CR3T' }
      });
      const message = JSON.parse(result.message);
      assert.equal(message.subject, 'Password reset');
      assert.ok(message.html.includes('https://account.example.com/?resetToken=S3CR3T'));
      assert.ok(!message.html.includes('other.example'));
    } finally {
      await mail.close();
    }
  });
});
