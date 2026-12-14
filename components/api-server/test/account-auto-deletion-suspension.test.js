/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { uniqueName } = require('test-helpers/src/uniqueName.ts');
const { pollUntil } = require('test-helpers');

/**
 * Account suspension before the auto-deletion erasure
 * (`account.autoDeletion.suspension.graceDays`):
 * [ASUC] the feature in service info;
 * [ASUS] the sweep: suspension at the deadline, erasure at the end of the
 *   grace, guards, cap, dry run, transfers, lifts by a change of policy;
 * [ASUL] the lock: every access refused, on every transport, but the few
 *   calls the holder needs;
 * [ASUR] `account.reactivate` and the administrator's reset;
 * [ASUM] the mails (real mailer, transport mocked).
 *
 * Sweeps run on a fake clock and list only the test's own accounts.
 */

const timestamp = require('unix-timestamp');
const nock = require('nock');
const { getConfig } = require('@pryv/boiler');
const { getStorageLayer } = require('storage');
const cache = require('cache').default;
const { MethodContext } = require('business/src/MethodContext.ts');
const { createAutoDeletionState } = require('business/src/autoDeletion/state.ts');
const { setDeletionGuard } = require('business/src/auth/deletionTeardown.ts');
const { Deletion } = require('business/src/auth/deletion.ts');
const { getUsersRepository } = require('business/src/users/index.ts');
const { getErasuresLocal } = require('business/src/auth/erasures.ts');
const { createAccountAutoDeletionSweep } = require('api-server/src/methods/helpers/autoDeletionSweep.ts');
const { withInjectedConfig, injectTestConfigSnapshot } = require('test-helpers');
const { useNock } = require('test-helpers/src/nockScope.ts');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, sinon */

const DAY = 24 * 60 * 60;
const PASSWORD = 'asus-password-123';
const DELEGATE_KIND = { delegation: { kind: 'delegate-pat', relId: 'asus-rel', delegate: { username: 'asus-parent', hostSlug: 'core' } } };
const MAILS_OFF = { sendAccountDeletionScheduled: false, sendAccountDeletionReminder: false, sendAccountDeletionBlocked: false, sendAccountSuspended: false };
// A grace by default here: the lock is in force only with one.
const BASE_CONFIG = {
  'user-account': { delete: ['adminToken', 'personalToken'] },
  service: { account: 'https://account.asus.example.com/' },
  services: { email: { ...MAILS_OFF } },
  account: { autoDeletion: { suspension: { graceDays: 30 } } }
};
const GRACE = (days = 30, extra = {}) => ({ account: { autoDeletion: { suspension: { graceDays: days }, ...extra } } });
const MANDRILL = 'https://mandrillapp.local';
const MANDRILL_PATH = '/api/1.0/messages/send-template.json';

// Accounts the guard below objects to.
const guarded = new Set();

describe('[ASUS] account suspension before the erasure', function () {
  this.timeout(60000);
  useNock();

  let config, storageLayer, state, usersRepository, restoreBase, adminKey, T0;

  before(async function () {
    await initTests();
    await initCore();
    if (!global.app.api.has?.('delegations.releaseControl')) await require('api-server/src/methods/delegations.ts').default(global.app.api);
    if (!global.app.systemAPI.has('system.autoDeletion.reset')) {
      await require('api-server/src/methods/system.ts').default(global.app.systemAPI, global.app.api);
    }
    config = await getConfig();
    storageLayer = await getStorageLayer();
    state = createAutoDeletionState(require('storages').userAccountStorage);
    usersRepository = await getUsersRepository();
    restoreBase = injectTestConfigSnapshot(BASE_CONFIG);
    adminKey = config.get('auth:adminAccessKey');
    setDeletionGuard('asus-test-guard', async (account) => guarded.has(account.id) ? { message: 'test objection', data: { test: true } } : null);
  });

  after(function () {
    restoreBase();
    guarded.clear();
  });

  beforeEach(function () {
    T0 = Math.floor(timestamp.now());
  });

  afterEach(function () {
    nock.cleanAll();
  });

  async function freshUser (opts = {}) {
    const username = uniqueName('asus', 20);
    const attrs = { password: PASSWORD, language: 'en' };
    attrs.email = username + '@asus.example.com';
    const fu = await getNewFixture().user(username, attrs);
    const token = cuid();
    const access = await fu.access({ type: 'personal', token });
    await fu.session(token);
    return { fu, username, token, id: fu.attrs.id, personalAccessId: access.attrs.id, email: attrs.email };
  }

  async function delegateToken (u) {
    const token = 'deleg-' + cuid();
    const access = await u.fu.access({ type: 'personal', token, name: 'delegation:asus-parent@core', clientData: DELEGATE_KIND });
    await u.fu.session(token);
    return { token, id: access.attrs.id };
  }

  function setLastUsed (u, accessId, lastUsed) {
    return new Promise((resolve, reject) => storageLayer.accesses.updateOne({ id: u.id, username: u.username }, { id: accessId }, { lastUsed },
      (err) => (err ? reject(err) : resolve())));
  }

  async function exists (u) {
    return (await usersRepository.getUserIdForUsername(u.username)) != null;
  }

  function captureLogger () {
    const lines = [];
    const logger = {};
    for (const level of ['info', 'warn', 'error']) logger[level] = (msg, ctx) => lines.push({ level, msg, ctx });
    return { lines, logger };
  }

  async function pendingOf (users) {
    const ids = new Set(users.map((u) => u.id));
    return (await (await getErasuresLocal()).listAll()).filter((r) => ids.has(r.userId));
  }

  /** A sweep over `users`, with a fake clock, fake mails and a captured log. */
  async function sweepFor (users, overrides = {}) {
    const clock = { t: T0 };
    const { lines, logger } = captureLogger();
    const sent = { reminder: [], blocked: [], suspended: [], reactivated: [], transfer: [] };
    const mail = { suspended: 'sent' };
    const sweep = await createAccountAutoDeletionSweep(config, {
      listAccounts: async () => users.map((u) => ({ id: u.id, username: u.username })),
      listPendingErasures: () => pendingOf(users),
      now: () => clock.t,
      logger,
      sendReminder: async (account, facts, notice) => { sent.reminder.push({ username: account.username, leadDays: notice.leadDays }); return 'sent'; },
      sendBlocked: async (account) => { sent.blocked.push({ username: account.username }); return 'sent'; },
      sendSuspended: async (account, facts, notice) => { sent.suspended.push({ username: account.username, final: notice.final === true, at: notice.now }); return mail.suspended; },
      sendReactivated: async (account, facts, notice) => { sent.reactivated.push({ username: account.username, mode: notice.policy?.mode ?? 'never' }); return 'sent'; },
      sendTransferMail: async (account, facts, notice) => { sent.transfer.push({ username: account.username, kind: notice.kind }); return 'sent'; },
      ...overrides
    });
    return { sweep, clock, lines, sent, mail, run: async (t) => { if (t != null) clock.t = t; return await sweep.runPass(); } };
  }

  const inactivity = (days, extra = {}) => ({ mode: 'inactivity', inactivityDays: days, action: 'delete', updatedAt: T0, ...extra });
  const onDate = (date, extra = {}) => ({ mode: 'date', date, action: 'delete', updatedAt: T0, ...extra });
  const errorId = (res) => res.body?.error?.id;
  /** The keys of an answer, its `meta` aside. */
  const answerKeys = (body) => Object.keys(body ?? {}).filter((k) => k !== 'meta').sort();

  /** An inactivity(100) schedule brought to its deadline by the sweep, with `graceDays`: suspended at T0 + 100 days. */
  async function suspendedBySweep (u, graceDays = 30, setting = inactivity(100)) {
    await state.setSetting(u.id, setting, 'test');
    const s = await sweepFor([u]);
    await withInjectedConfig(GRACE(graceDays), async () => {
      for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
      const r = await s.run(T0 + 100 * DAY);
      assert.equal(r.suspended, 1, JSON.stringify(s.lines));
    });
    return s;
  }

  /** A suspended row written directly (the sweep's lock, without its schedule), the cache told. */
  async function suspendDirectly (u, opts = {}) {
    const mode = opts.mode ?? 'inactivity';
    await state.setSetting(u.id, mode === 'date' ? onDate(T0 - DAY) : inactivity(100), 'test');
    const applied = mode === 'date' ? { source: 'user', mode: 'date', date: T0 - DAY } : { source: 'user', mode: 'inactivity', inactivityDays: 100 };
    await state.saveBookkeeping(u.id, null, {
      appliedPolicy: applied,
      policyAppliedAt: T0 - 200 * DAY,
      lastActivity: { personal: null, app: null, delegate: null, max: null, by: null },
      deadline: T0 - DAY,
      deleteAt: T0 - DAY,
      deadlineReason: mode,
      firstNoticeAt: T0 - 60 * DAY,
      reminders: { deadlineDay: Math.floor((T0 - DAY) / DAY), sent: [] },
      suspended: { at: T0 - DAY, eraseAt: T0 + 29 * DAY, notifiedAt: T0 - DAY }
    });
    cache.unsetUserData(u.id);
  }

  async function withGrace (fn, days = 30) {
    await withInjectedConfig(GRACE(days), fn);
  }

  describe('[ASUC] the feature in service info', function () {
    it('[ASUC4] features.autoDeletion.suspensionGraceDays: absent at 0, the grace otherwise', async function () {
      // Asked at the account's own path, as the other service-info tests do
      // (the bare `/service/info` is not served in every test setup).
      const u = await freshUser();
      let res;
      await withGrace(async () => {
        res = await coreRequest.get(`/${u.username}/service/info`);
        assert.equal(res.status, 200);
        assert.ok(res.body.features?.autoDeletion != null, JSON.stringify(res.body.features));
        assert.equal(res.body.features.autoDeletion.suspensionGraceDays, undefined);
      }, 0);
      await withGrace(async () => {
        res = await coreRequest.get(`/${u.username}/service/info`);
        assert.equal(res.status, 200);
        assert.equal(res.body.features.autoDeletion.suspensionGraceDays, 30);
      });
    });
  });

  describe('[ASUS] the sweep', function () {
    it('[ASUS1] with no grace an account is erased at its deadline, never suspended', async function () {
      const u = await freshUser();
      await state.setSetting(u.id, inactivity(100), 'test');
      const s = await sweepFor([u]);
      await withGrace(async () => {
        for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
        assert.equal((await state.getBookkeeping(u.id)).suspended, undefined);
        const r = await s.run(T0 + 100 * DAY);
        assert.equal(r.suspended, 0);
        assert.equal(r.erased, 1);
      }, 0);
      assert.equal(await exists(u), false);
      assert.deepEqual(s.sent.suspended, []);
    });

    it('[ASUS2] suspended at the deadline, erased at the end of the grace and not before', async function () {
      const u = await freshUser();
      const s = await suspendedBySweep(u, 30);
      const b = await state.getBookkeeping(u.id);
      assert.deepEqual(b.suspended, { at: T0 + 100 * DAY, eraseAt: T0 + 130 * DAY, notifiedAt: T0 + 100 * DAY });
      assert.equal(b.blocked, undefined);
      assert.ok(await exists(u));
      assert.deepEqual(s.sent.suspended.map((m) => m.final), [false], 'the suspension mail, once');
      const warn = s.lines.find((l) => l.level === 'warn' && l.msg.includes('suspended, erased on'));
      assert.ok(warn != null && warn.msg.includes(u.username), JSON.stringify(s.lines));
      await withGrace(async () => {
        assert.equal((await s.run(T0 + 129.9 * DAY)).erased, 0);
        assert.ok(await exists(u), 'not before eraseAt');
        const r = await s.run(T0 + 130 * DAY);
        assert.equal(r.erased, 1, JSON.stringify(s.lines));
      });
      assert.equal(await exists(u), false);
      const erasing = s.lines.find((l) => l.level === 'warn' && l.msg.includes('erasing account') && l.msg.includes(u.username));
      assert.equal(erasing.ctx.suspendedAt, T0 + 100 * DAY);
      assert.ok(erasing.ctx.notices.includes(T0 + 100 * DAY), 'the suspension mail among the notices');
    });

    it('[ASUS3] the erasure date is fixed at the suspension: a later change of the grace does not move it', async function () {
      const u = await freshUser();
      const s = await suspendedBySweep(u, 30);
      await withGrace(async () => {
        await s.run(T0 + 106 * DAY);
        assert.ok(await exists(u), 'a grace of 5 days now: still the stored date');
      }, 5);
      await withGrace(async () => {
        await s.run(T0 + 129 * DAY);
        assert.ok(await exists(u));
      }, 60);
      await withGrace(async () => {
        assert.equal((await s.run(T0 + 130 * DAY)).erased, 1);
      }, 0);
    });

    it('[ASUS4] a use of the account after its suspension lifts it and restarts the schedule; it is never erased', async function () {
      const u = await freshUser();
      const s = await suspendedBySweep(u, 30);
      await setLastUsed(u, u.personalAccessId, T0 + 110 * DAY);
      await withGrace(async () => {
        const r = await s.run(T0 + 131 * DAY);
        assert.equal(r.reactivated, 1, JSON.stringify(s.lines));
        assert.equal(r.erased, 0);
      });
      assert.ok(await exists(u));
      const b = await state.getBookkeeping(u.id);
      assert.equal(b.suspended, undefined);
      assert.equal(b.policyAppliedAt, T0 + 131 * DAY, 'the schedule restarts');
      assert.deepEqual(s.sent.reactivated, [{ username: u.username, mode: 'inactivity' }]);
      assert.ok(s.lines.some((l) => l.msg.includes('was used since its suspension') && l.ctx?.reason === 'use'), JSON.stringify(s.lines));
    });

    it('[ASUS4B] a use between the pass\'s read and the erasure wins: lifted, not erased', async function () {
      const u = await freshUser();
      const s = await suspendedBySweep(u, 30);
      const reads = { n: 0 };
      const s2 = await sweepFor([u], {
        readActivity: async () => {
          reads.n++;
          return { personal: T0 + 130 * DAY, app: null, delegate: null, at: T0 + 130 * DAY, by: 'owner' };
        }
      });
      await withGrace(async () => {
        const r = await s2.run(T0 + 130 * DAY);
        assert.equal(r.reactivated, 1);
        assert.equal(r.erased, 0);
      });
      assert.equal(reads.n, 1, 'read again right before the erasure');
      assert.ok(await exists(u));
      assert.ok(s != null);
    });

    it('[ASUS15] a use within the time the lock takes to reach every process proves nothing; one after it lifts', async function () {
      const u = await freshUser();
      const s = await suspendedBySweep(u, 30);
      const at = T0 + 100 * DAY;
      await setLastUsed(u, u.personalAccessId, at + 10);
      await withGrace(async () => {
        assert.equal((await s.run(at + DAY)).reactivated, 0);
        assert.ok((await state.getBookkeeping(u.id)).suspended != null, 'still suspended');
        await setLastUsed(u, u.personalAccessId, at + 301);
        assert.equal((await s.run(at + 2 * DAY)).reactivated, 1, JSON.stringify(s.lines));
      });
      // A store polled less often widens the window.
      const v = await freshUser();
      const s2 = await suspendedBySweep(v, 30);
      await setLastUsed(v, v.personalAccessId, at + 400);
      await withInjectedConfig({ ...GRACE(30), platform: { configPollSeconds: 600 } }, async () => {
        assert.equal((await s2.run(at + DAY)).reactivated, 0, 'within platform.configPollSeconds');
      });
    });

    it('[ASUS4C] a past date the holder chose is removed when a use lifts the suspension', async function () {
      const u = await freshUser();
      await suspendDirectly(u, { mode: 'date' });
      await setLastUsed(u, u.personalAccessId, T0);
      const s = await sweepFor([u]);
      const r = await s.run(T0 + DAY);
      assert.equal(r.reactivated, 1, JSON.stringify(s.lines));
      assert.equal(await state.getSetting(u.id), null);
      assert.equal(await state.getBookkeeping(u.id), null, 'no policy left');
    });

    it('[ASUS5] the policy that suspended the account changed or went: the suspension is lifted and the schedule restarts', async function () {
      const changed = await freshUser();
      const removed = await freshUser();
      const s = await sweepFor([changed, removed]);
      await withInjectedConfig(GRACE(30, { inactivity: { defaultDays: 365 } }), async () => {
        for (const d of [0, 305, 335, 358, 364]) await s.run(T0 + d * DAY);
        assert.equal((await s.run(T0 + 365 * DAY)).suspended, 2);
      });
      const sChanged = await sweepFor([changed]);
      const sRemoved = await sweepFor([removed]);
      await withInjectedConfig(GRACE(30, { inactivity: { defaultDays: 400 } }), async () => {
        const r = await sChanged.run(T0 + 370 * DAY);
        assert.equal(r.reactivated, 1, 'the preset changed: ' + JSON.stringify(sChanged.lines));
        const b = await state.getBookkeeping(changed.id);
        assert.equal(b.suspended, undefined);
        assert.equal(b.policyAppliedAt, T0 + 370 * DAY, 'the clock restarts');
        assert.equal(b.appliedPolicy.inactivityDays, 400);
        assert.equal(typeof b.firstNoticeAt, 'number', 'the confirmation is its first notice');
      });
      await withGrace(async () => {
        const r = await sRemoved.run(T0 + 371 * DAY);
        assert.equal(r.reactivated, 1, 'the preset removed');
        assert.equal(await state.getBookkeeping(removed.id), null, 'no schedule left');
      });
      assert.deepEqual(sChanged.sent.reactivated, [{ username: changed.username, mode: 'inactivity' }]);
      assert.deepEqual(sRemoved.sent.reactivated, [{ username: removed.username, mode: 'never' }]);
      const res = await coreRequest.get(`/${removed.username}/events`).set('Authorization', removed.token);
      assert.equal(res.status, 200, 'unlocked: ' + JSON.stringify(res.body));
    });

    it('[ASUS6] a guard objecting at the deadline holds the account: not suspended', async function () {
      const u = await freshUser();
      await state.setSetting(u.id, inactivity(100), 'test');
      const s = await sweepFor([u]);
      guarded.add(u.id);
      try {
        await withGrace(async () => {
          for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
          const r = await s.run(T0 + 100 * DAY);
          assert.equal(r.suspended, 0);
          assert.equal(r.blocked, 1);
        });
        const b = await state.getBookkeeping(u.id);
        assert.equal(b.suspended, undefined);
        assert.equal(b.blocked.reason, 'deletion-guard');
        assert.equal((await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)).status, 200, 'not locked');
      } finally {
        guarded.delete(u.id);
      }
    });

    it('[ASUS7] a guard objecting at the erasure: still suspended, the erasure held and asked again, mailed once', async function () {
      const u = await freshUser();
      const s = await suspendedBySweep(u, 30);
      guarded.add(u.id);
      try {
        await withGrace(async () => {
          assert.equal((await s.run(T0 + 130 * DAY)).blocked, 1);
          assert.equal((await s.run(T0 + 131 * DAY)).blocked, 0, 'held, not newly blocked');
        });
        assert.ok(await exists(u));
        const b = await state.getBookkeeping(u.id);
        assert.equal(b.suspended.eraseAt, T0 + 130 * DAY, 'still suspended');
        assert.equal(b.blocked.reason, 'deletion-guard');
        assert.equal(s.sent.blocked.length, 1, 'mailed once');
        assert.equal(errorId(await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)), 'account-suspended');
      } finally {
        guarded.delete(u.id);
      }
      await withGrace(async () => {
        assert.equal((await s.run(T0 + 132 * DAY)).erased, 1, 'erased once the guard lets go');
      });
    });

    it('[ASUS8] maxDeletionsPerPass caps the suspensions and the erasures of a pass, each on its own count', async function () {
      const users = [await freshUser(), await freshUser(), await freshUser()];
      for (const u of users) await state.setSetting(u.id, inactivity(100), 'test');
      const s = await sweepFor(users);
      await withInjectedConfig(GRACE(30, { maxDeletionsPerPass: 2 }), async () => {
        for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
        let r = await s.run(T0 + 100 * DAY);
        assert.equal(r.suspended, 2);
        assert.equal(r.deferred, 1);
        r = await s.run(T0 + 100.25 * DAY);
        assert.equal(r.suspended, 1, 'the third at the next pass');
        r = await s.run(T0 + 130.5 * DAY);
        assert.equal(r.erased, 2);
        assert.equal(r.deferred, 1);
      });
    });

    it('[ASUS9] dry run: nothing suspended, written, mailed or erased; a suspended account is not erased', async function () {
      const due = await freshUser();
      const suspended = await freshUser();
      await suspendedBySweep(suspended, 30);
      await state.setSetting(due.id, inactivity(100), 'test');
      const s = await sweepFor([due]);
      for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
      const before = await state.getBookkeeping(due.id);
      await withInjectedConfig(GRACE(30, { dryRun: true }), async () => {
        const r = await s.run(T0 + 100 * DAY);
        assert.equal(r.wouldSuspend, 1);
        assert.equal(r.suspended, 0);
        assert.deepEqual(await state.getBookkeeping(due.id), before, 'nothing written');
        const s2 = await sweepFor([suspended]);
        const r2 = await s2.run(T0 + 140 * DAY);
        assert.equal(r2.wouldErase, 1);
        assert.equal(r2.erased, 0);
      });
      assert.ok(await exists(suspended));
      assert.deepEqual(s.sent.suspended, []);
    });

    it('[ASUS10] a transfer is never suspended: its claim window opens at the deadline', async function () {
      const u = await freshUser();
      await state.setSetting(u.id, inactivity(100, { action: 'transfer', transfer: { email: 'heir@asus.example.com', notifyBeneficiary: 'atTrigger', fallback: 'keep' } }), 'test');
      const s = await sweepFor([u]);
      await withGrace(async () => {
        for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
        const r = await s.run(T0 + 100 * DAY);
        assert.equal(r.suspended, 0);
        assert.equal(r.transfersOpened, 1);
      });
      assert.equal((await state.getBookkeeping(u.id)).suspended, undefined);
    });

    it('[ASUS14] a transfer\'s `fallback: delete` at the end of its claim window erases the account at once, with a grace configured', async function () {
      const u = await freshUser();
      await state.setSetting(u.id, inactivity(100, { action: 'transfer', transfer: { email: 'heir2@asus.example.com', notifyBeneficiary: 'atTrigger', fallback: 'delete' } }), 'test');
      const s = await sweepFor([u]);
      await withGrace(async () => {
        for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
        assert.equal((await s.run(T0 + 100 * DAY)).transfersOpened, 1);
        const r = await s.run(T0 + 191 * DAY);
        assert.equal(r.suspended, 0);
        assert.equal(r.erased, 1, JSON.stringify(s.lines));
      });
      assert.equal(await exists(u), false);
    });

    it('[ASUS11] a reactivation between the last look and the first step of the erasure wins', async function () {
      const u = await freshUser();
      const s = await suspendedBySweep(u, 30);
      const openRecord = Deletion.prototype.openErasureRecord;
      const stub = sinon.stub(Deletion.prototype, 'openErasureRecord').callsFake(async function (context, ...rest) {
        if (context.user.id === u.id) {
          const row = await state.getBookkeeping(u.id);
          const { suspended: _s, ...rest2 } = row;
          await state.saveBookkeeping(u.id, row, { ...rest2, policyAppliedAt: T0 + 120 * DAY });
        }
        return await openRecord.call(this, context, ...rest);
      });
      try {
        await withGrace(async () => {
          assert.equal((await s.run(T0 + 130 * DAY)).erased, 0);
        });
      } finally {
        stub.restore();
      }
      assert.ok(await exists(u));
      assert.ok(s.lines.some((l) => l.msg.includes('changed while being checked') && l.msg.includes(u.username)), JSON.stringify(s.lines));
    });

    it('[ASUS12] idle passes over a suspended account write nothing', async function () {
      const u = await freshUser();
      await suspendedBySweep(u, 30);
      const spied = createAutoDeletionState(require('storages').userAccountStorage);
      const writes = [];
      for (const name of ['saveBookkeeping', 'setSetting', 'saveTransfer']) {
        const original = spied[name].bind(spied);
        spied[name] = async (...args) => {
          const written = await original(...args);
          if (written !== false) writes.push(name);
          return written;
        };
      }
      const s = await sweepFor([u], { state: spied });
      await withGrace(async () => {
        for (const d of [101, 105, 110, 120]) await s.run(T0 + d * DAY);
      });
      assert.deepEqual(writes, [], 'no write');
      assert.deepEqual(s.sent.suspended, [], 'no mail');
    });

    it('[ASUS13] the suspension mail not sent at the suspension is sent by a later pass', async function () {
      const u = await freshUser();
      await state.setSetting(u.id, inactivity(100), 'test');
      const s = await sweepFor([u]);
      await withGrace(async () => {
        for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
        s.mail.suspended = 'failed';
        assert.equal((await s.run(T0 + 100 * DAY)).suspended, 1);
        assert.equal((await state.getBookkeeping(u.id)).suspended.notifiedAt, undefined);
        s.mail.suspended = 'sent';
        await s.run(T0 + 100.25 * DAY);
        assert.equal((await state.getBookkeeping(u.id)).suspended.notifiedAt, T0 + 100.25 * DAY);
        await s.run(T0 + 100.5 * DAY);
      });
      assert.equal(s.sent.suspended.length, 2, 'the failed one, then the one recorded');
    });
  });

  describe('[ASUL] the lock', function () {
    it('[ASUL1] every kind of access is refused with account-suspended (403), the erasure date to personal accesses only', async function () {
      const u = await freshUser();
      const app = await u.fu.access({ type: 'app', token: cuid(), name: 'asul-app', permissions: [{ streamId: '*', level: 'read' }] });
      const shared = await u.fu.access({ type: 'shared', token: cuid(), name: 'asul-shared', permissions: [{ streamId: '*', level: 'read' }] });
      const oauth = await u.fu.access({ type: 'app', token: cuid(), name: 'oauth:asul-client', permissions: [{ streamId: '*', level: 'read' }] });
      const delegate = await delegateToken(u);
      for (const token of [u.token, app.attrs.token, shared.attrs.token, oauth.attrs.token, delegate.token]) {
        assert.equal((await coreRequest.get(`/${u.username}/events`).set('Authorization', token)).status, 200, 'before');
      }
      await suspendDirectly(u);
      for (const [label, token, personal] of [['personal', u.token, true], ['app', app.attrs.token, false], ['shared', shared.attrs.token, false],
        ['oauth', oauth.attrs.token, false], ['delegate', delegate.token, true]]) {
        const res = await coreRequest.get(`/${u.username}/events`).set('Authorization', token);
        assert.equal(res.status, 403, label);
        assert.equal(errorId(res), 'account-suspended', label);
        assert.equal(res.body.error.data?.eraseAt, personal ? T0 + 29 * DAY : undefined, label);
      }
      for (const path of ['/account', '/streams', '/accesses', '/profile/private']) {
        assert.equal(errorId(await coreRequest.get(`/${u.username}${path}`).set('Authorization', u.token)), 'account-suspended', path);
      }
    });

    it('[ASUL3] an unknown token or an expired session keeps its own answer', async function () {
      const u = await freshUser();
      const sessionless = cuid();
      await u.fu.access({ type: 'personal', token: sessionless });
      await suspendDirectly(u);
      assert.equal(errorId(await coreRequest.get(`/${u.username}/events`).set('Authorization', 'not-a-token')), 'invalid-access-token');
      assert.equal(errorId(await coreRequest.get(`/${u.username}/events`).set('Authorization', sessionless)), 'invalid-access-token');
    });

    it('[ASUL4] the schedule is read over its HTTP route; the same call in a batch is refused', async function () {
      const u = await freshUser();
      await suspendDirectly(u);
      const res = await coreRequest.get(`/${u.username}/account/auto-deletion`).set('Authorization', u.token);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.autoDeletion.suspended, true);
      const batch = await coreRequest.post(`/${u.username}`).set('Authorization', u.token).send([{ method: 'account.getAutoDeletion', params: {} }]);
      assert.equal(errorId(batch), 'account-suspended', JSON.stringify(batch.body));
      assert.equal(errorId(await coreRequest.put(`/${u.username}/account/auto-deletion`).set('Authorization', u.token).send({ mode: 'never' })),
        'account-suspended', 'the setting is not changed while suspended');
    });

    it('[ASUL5] socket.io, series, OAuth, in-process deliveries: every transport is refused at the shared check; a live socket fails its re-validation', async function () {
      const u = await freshUser();
      const live = new MethodContext({ name: 'socket.io', ip: null }, u.username, u.token, null, {}, {}, null);
      await live.init();
      await live.retrieveExpandedAccess(storageLayer);
      live.methodId = 'events.get';
      await suspendDirectly(u);
      await assert.rejects(live.refreshExpandedAccessFromStorage(storageLayer), (err) => err.id === 'account-suspended');
      for (const name of ['socket.io', 'hf', 'oauth2', 'local-delivery', 'credential-handoff']) {
        const context = new MethodContext({ name, ip: null }, u.username, u.token, null, {}, {}, null);
        await context.init();
        context.methodId = 'account.getAutoDeletion';
        await assert.rejects(context.retrieveExpandedAccess(storageLayer), (err) => err.id === 'account-suspended', name);
        assert.equal(context.access, null, name + ': the access is dropped');
      }
      const sso = new MethodContext({ name: 'sso', ip: null }, u.username, u.token, null, {}, {}, null);
      await sso.init();
      await sso.retrieveExpandedAccess(storageLayer);
      assert.ok(sso.access != null, 'the sign-in hand-off stores its session');
    });

    it('[ASUL7] an attachment read token is refused', async function () {
      const u = await freshUser();
      await u.fu.stream({ id: 'asul-files', name: 'asul-files' });
      const created = await coreRequest.post(`/${u.username}/events`).set('Authorization', u.token)
        .field('event', JSON.stringify({ streamIds: ['asul-files'], type: 'file/attached' }))
        .attach('file', Buffer.from('hello'), { filename: 'a.txt', contentType: 'text/plain' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const event = created.body.event;
      const path = `/${u.username}/events/${event.id}/${event.attachments[0].id}`;
      assert.equal((await coreRequest.get(path).query({ readToken: event.attachments[0].readToken })).status, 200, 'before');
      await suspendDirectly(u);
      const res = await coreRequest.get(path).query({ readToken: event.attachments[0].readToken });
      assert.equal(errorId(res), 'account-suspended', JSON.stringify(res.body));
    });

    it('[ASUL8] signing in, signing out and a password-reset request still work', async function () {
      const u = await freshUser();
      await suspendDirectly(u);
      const login = await coreRequest.post(`/${u.username}/auth/login`).set('Origin', 'http://test.pryv.local')
        .send({ username: u.username, password: PASSWORD, appId: 'pryv-test' });
      assert.equal(login.status, 200, JSON.stringify(login.body));
      const token = login.body.token;
      assert.equal((await coreRequest.get(`/${u.username}/account/auto-deletion`).set('Authorization', token)).status, 200);
      assert.equal(errorId(await coreRequest.get(`/${u.username}/events`).set('Authorization', token)), 'account-suspended');
      const reset = await coreRequest.post(`/${u.username}/account/request-password-reset`).set('Origin', 'http://test.pryv.local').send({ appId: 'pryv-test' });
      assert.notEqual(errorId(reset), 'account-suspended', JSON.stringify(reset.body));
      const logout = await coreRequest.post(`/${u.username}/auth/logout`).set('Authorization', token).send({});
      assert.equal(logout.status, 200, JSON.stringify(logout.body));
      // None of these calls is use of the account: the sweep keeps it suspended.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const lastUsed = (await new Promise((resolve, reject) => storageLayer.accesses.find({ id: u.id, username: u.username }, {}, null,
        (err, rows) => (err ? reject(err) : resolve(rows))))).map((a) => a.lastUsed).filter((t) => t != null);
      assert.deepEqual(lastUsed, [], 'no lastUsed written while suspended');
      const s = await sweepFor([u]);
      const r = await s.run(T0 + DAY);
      assert.equal(r.reactivated, 0, JSON.stringify(s.lines));
      assert.ok((await state.getBookkeeping(u.id)).suspended != null);
    });

    it('[ASUL9] with the feature off, nothing is locked', async function () {
      const u = await freshUser();
      await suspendDirectly(u);
      await withInjectedConfig({ account: { autoDeletion: { enabled: false } } }, async () => {
        assert.equal((await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)).status, 200);
      });
      assert.equal(errorId(await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)), 'account-suspended');
    });

    it('[ASUL10] the state is cached, and a bust from another process (synchro) drops it', async function () {
      const u = await freshUser();
      await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token);
      const cached = cache.getAccountSuspension(u.id);
      if (!cache.isActive) this.skip();
      assert.deepEqual(cached, { suspension: null }, 'the negative answer is cached');
      // What the synchro receiver calls on another process's bust.
      cache.unsetUserData(u.id, false);
      assert.equal(cache.getAccountSuspension(u.id), null);
    });

    it('[ASUL11] socket.io: a handshake is refused, a live socket is dropped at its re-validation', async function () {
      const http = require('node:http');
      const ioClient = require('socket.io-client');
      const setupSocketIO = require('../src/socket-io/index.ts').default;
      const s = http.createServer(global.app.expressApp);
      const setup = await setupSocketIO(s, global.app.api, global.app.getCustomAuthFunction('test'));
      await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
      const port = s.address().port;
      const u = await freshUser();
      const connect = () => ioClient.connect(`http://127.0.0.1:${port}/${u.username}?auth=${u.token}`, { forceNew: true, transports: ['websocket'], reconnection: false });
      const live = connect();
      try {
        await new Promise((resolve, reject) => { live.once('connect', resolve); live.once('connect_error', reject); });
        await suspendDirectly(u);
        const refused = connect();
        const err = await new Promise((resolve) => { refused.once('connect_error', resolve); refused.once('connect', () => resolve(null)); });
        refused.disconnect();
        assert.ok(err != null, 'refused at the handshake');
        assert.match(String(err.message), /suspended/);
        const dropped = new Promise((resolve) => live.once('disconnect', resolve));
        setup.manager.revalidateConnections();
        await Promise.race([dropped, new Promise((resolve, reject) => setTimeout(() => reject(new Error('the live socket was not dropped')), 10000))]);
      } finally {
        live.disconnect();
        s.closeAllConnections();
        await new Promise((resolve) => setup.io.close(() => resolve()));
      }
    });

    it('[ASUL12] the sweep busts the cached state: an account cached as not suspended is locked as soon as it is suspended', async function () {
      const u = await freshUser();
      await state.setSetting(u.id, inactivity(100), 'test');
      const s = await sweepFor([u]);
      for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
      assert.equal((await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)).status, 200);
      if (cache.isActive) assert.deepEqual(cache.getAccountSuspension(u.id), { suspension: null }, 'cached as not suspended');
      assert.equal((await s.run(T0 + 100 * DAY)).suspended, 1);
      assert.equal(errorId(await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)), 'account-suspended');
    });

    it('[ASUL13] a read that straddles a bust is not cached (epoch fence), and a bust from another process unlocks', async function () {
      if (!cache.isActive) this.skip();
      const u = await freshUser();
      await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token); // follow the user
      cache.unsetUserData(u.id, false);
      const epoch = cache.getAccessLogicEpoch(u.id);
      cache.unsetUserData(u.id, false); // a bust lands during the read
      cache.setAccountSuspension(u.id, { at: 1, eraseAt: 2 }, epoch);
      assert.equal(cache.getAccountSuspension(u.id), null, 'not cached');
      // locked and cached, then unlocked by a bust received from another process
      await suspendDirectly(u);
      assert.equal(errorId(await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)), 'account-suspended');
      const row = await state.getBookkeeping(u.id);
      const { suspended: _s, ...unlocked } = row;
      await state.saveBookkeeping(u.id, row, unlocked);
      assert.equal(errorId(await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)), 'account-suspended', 'still cached');
      cache.unsetUserData(u.id, false);
      assert.equal((await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)).status, 200);
    });

    it('[ASUL14] grace set back to 0: suspended accounts are unlocked; one used is lifted, one unused is erased at its stored date', async function () {
      const used = await freshUser();
      const unused = await freshUser();
      await suspendDirectly(used);
      await suspendDirectly(unused);
      await withGrace(async () => {
        assert.equal((await coreRequest.get(`/${used.username}/events`).set('Authorization', used.token)).status, 200, 'unlocked');
        // The use, as the usage tracker records it (not wired in this test core).
        await setLastUsed(used, used.personalAccessId, timestamp.now());
        const s = await sweepFor([used, unused]);
        let r = await s.run(timestamp.now() + DAY);
        assert.equal(r.reactivated, 1, JSON.stringify(s.lines));
        assert.equal((await state.getBookkeeping(used.id)).suspended, undefined);
        r = await s.run(T0 + 29 * DAY);
        assert.equal(r.erased, 1);
      }, 0);
      assert.ok(await exists(used));
      assert.equal(await exists(unused), false);
    });

    it('[ASUL15] the feature switched off then on: an account used meanwhile is lifted, never erased', async function () {
      const u = await freshUser();
      await suspendDirectly(u);
      await withInjectedConfig({ account: { autoDeletion: { enabled: false } } }, async () => {
        assert.equal((await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)).status, 200);
        await setLastUsed(u, u.personalAccessId, timestamp.now());
      });
      const s = await sweepFor([u]);
      const r = await s.run(T0 + 40 * DAY);
      assert.equal(r.erased, 0);
      assert.equal(r.reactivated, 1, JSON.stringify(s.lines));
      assert.ok(await exists(u));
    });

    it('[ASUL16] a call a suspended account answers writes no lastUsed; any other call does', async function () {
      const getUpdate = require('api-server/src/methods/helpers/updateAccessUsageStats.ts').default;
      const update = await getUpdate();
      const u = await freshUser();
      const spy = sinon.spy(storageLayer.accesses, 'updateOne');
      try {
        const call = (allowedWhileSuspended) => update({ user: { id: u.id, username: u.username }, access: { id: u.personalAccessId }, methodId: 'account.getAutoDeletion', allowedWhileSuspended }, {}, {}, () => {});
        call('holder');
        call('peer-write');
        assert.equal(spy.getCalls().filter((c) => c.args[0]?.id === u.id).length, 0, 'not use');
        call(null);
        assert.equal(spy.getCalls().filter((c) => c.args[0]?.id === u.id).length, 1, 'use');
      } finally {
        spy.restore();
      }
    });
  });

  describe('[ASUB] what other accounts still do in a suspended account', function () {
    async function relationship (u) {
      await u.fu.stream({ id: 'asub-data', name: 'asub-data' });
      const access = await u.fu.access({
        type: 'shared',
        token: cuid(),
        name: 'asub-peer',
        permissions: [{ streamId: ':_cmc:inbox', level: 'create-only' }, { streamId: 'asub-data', level: 'contribute' }],
        clientData: { cmc: { role: 'counterparty', counterparty: { username: 'asub-peer', host: 'core' } } }
      });
      return access.attrs;
    }

    it('[ASUB1] a peer\'s notice is taken; any other write or read by the same access is refused', async function () {
      const u = await freshUser();
      const peer = await relationship(u);
      await suspendDirectly(u);
      const chat = await coreRequest.post(`/${u.username}/events`).set('Authorization', peer.token)
        .send({ streamIds: [':_cmc:inbox'], type: 'consent/request-cmc', content: {} });
      assert.equal(errorId(chat), 'account-suspended', 'a request is not a notice');
      const data = await coreRequest.post(`/${u.username}/events`).set('Authorization', peer.token)
        .send({ streamIds: ['asub-data'], type: 'note/txt', content: 'x' });
      assert.equal(errorId(data), 'account-suspended', 'a data write');
      for (const path of ['/events', '/streams']) {
        assert.equal(errorId(await coreRequest.get(`/${u.username}${path}`).set('Authorization', peer.token)), 'account-suspended', 'read ' + path);
      }
      // A shared access never lists accesses: refused before the lock, all the same.
      assert.equal((await coreRequest.get(`/${u.username}/accesses`).set('Authorization', peer.token)).status, 403);
      assert.equal(errorId(await coreRequest.post(`/${u.username}/events`).set('Authorization', u.token)
        .send({ streamIds: ['asub-data'], type: 'note/txt', content: 'x' })), 'account-suspended', 'the holder\'s own write');
      // Last: a revocation tears the relationship (and this access) down.
      const notice = await coreRequest.post(`/${u.username}/events`).set('Authorization', peer.token)
        .send({ streamIds: [':_cmc:inbox'], type: 'consent/revoke-cmc', content: { accessId: 'asub-x', revokedAt: timestamp.now() } });
      assert.equal(notice.status, 201, JSON.stringify(notice.body));
      assert.deepEqual(answerKeys(notice.body), ['event'], 'the event it wrote, nothing else');
      assert.equal(notice.body.event.type, 'consent/revoke-cmc');
      assert.deepEqual(notice.body.event.streamIds, [':_cmc:inbox']);
    });

    it('[ASUB3] a peer deletes the relationship access it holds in a suspended account; the answer names the deleted ids only', async function () {
      const u = await freshUser();
      const peer = await relationship(u);
      await suspendDirectly(u);
      const res = await coreRequest.delete(`/${u.username}/accesses/${peer.id}`).set('Authorization', peer.token);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      for (const key of answerKeys(res.body)) assert.ok(['accessDeletion', 'relatedDeletions'].includes(key), 'answer key ' + key);
      assert.equal(res.body.accessDeletion.id, peer.id);
      assert.equal(errorId(await coreRequest.get(`/${u.username}/events`).set('Authorization', peer.token)), 'invalid-access-token', 'gone');
    });

    it('[ASUB2] delegation: the calls that end a relationship are taken (flags only), those that answer a token or a fact of the account are refused', async function () {
      const u = await freshUser();
      const marked = async (kind) => (await u.fu.access({
        type: 'app',
        token: cuid(),
        name: 'asub-' + kind,
        permissions: [],
        clientData: { delegation: { kind, relId: 'asub-rel-' + kind, delegate: { username: 'asub-parent', hostSlug: 'core' } } }
      })).attrs.token;
      const control = await marked('control');
      const notify = await marked('notify');
      const capability = await marked('invite-capability');
      await suspendDirectly(u);
      const post = (path, token) => coreRequest.post(`/${u.username}/delegations/controlled-side/${path}`).set('Authorization', token).send({});
      // First the refused ones: the calls below tear their accesses down.
      for (const path of ['token', 'status']) {
        assert.equal(errorId(await post(path, control)), 'account-suspended', path);
      }
      assert.equal(errorId(await post('accept-response', capability)), 'account-suspended');
      const release = await post('release', control);
      assert.equal(release.status, 200, JSON.stringify(release.body));
      assert.deepEqual(answerKeys(release.body), ['released']);
      for (const [path, token] of [['detach-notify', notify], ['refuse-response', capability], ['accept-complete', capability]]) {
        const res = await post(path, token);
        assert.equal(res.status, 200, path + ': ' + JSON.stringify(res.body));
        for (const key of answerKeys(res.body)) assert.ok(['ok'].includes(key), path + ' answer key ' + key);
      }
      // Refused by its own checks (not a creation of minutes ago), not by the lock.
      assert.notEqual(errorId(await post('undo-creation', control)), 'account-suspended');
    });
  });

  describe('[ASUR] reactivation', function () {
    function reactivate (u, token = u.token) {
      return coreRequest.post(`/${u.username}/account/auto-deletion/reactivate`).set('Authorization', token).send({});
    }

    it('[ASUR1] inactivity: the holder reactivates, the lock goes at once, the clock and the reminders start again', async function () {
      const u = await freshUser();
      const s = await suspendedBySweep(u, 30);
      assert.equal(errorId(await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)), 'account-suspended');
      const res = await reactivate(u);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.autoDeletion.suspended, false);
      assert.equal(res.body.reactivated.dateCleared, false);
      assert.equal((await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)).status, 200, 'unlocked');
      const b = await state.getBookkeeping(u.id);
      assert.equal(b.suspended, undefined);
      assert.deepEqual(b.reminders.sent, []);
      assert.ok(Math.abs(b.policyAppliedAt - timestamp.now()) < 120);
      // the sweep then counts down again
      await withGrace(async () => {
        const r = await s.run(timestamp.now() + DAY);
        assert.equal(r.erased + r.suspended, 0);
      });
    });

    it('[ASUR2] date: the past date is removed, the platform policy applies afresh', async function () {
      const u = await freshUser();
      await suspendDirectly(u, { mode: 'date' });
      await withInjectedConfig({ account: { autoDeletion: { inactivity: { defaultDays: 365 } } } }, async () => {
        const res = await reactivate(u);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.reactivated.dateCleared, true);
        assert.equal(res.body.autoDeletion.setting, null);
        assert.equal(res.body.autoDeletion.effective.source, 'operator');
        assert.equal(await state.getSetting(u.id), null);
        assert.equal((await state.getBookkeeping(u.id)).appliedPolicy.source, 'operator');
      });
    });

    it('[ASUR3] an account that is not suspended: refused', async function () {
      const u = await freshUser();
      const res = await reactivate(u);
      assert.equal(errorId(res), 'invalid-operation');
      assert.equal(res.body.error.data.reason, 'not-suspended');
    });

    it('[ASUR4] a delegate may reactivate an inactivity schedule, not a date the holder chose', async function () {
      const byDate = await freshUser();
      const byInactivity = await freshUser();
      const d1 = await delegateToken(byDate);
      const d2 = await delegateToken(byInactivity);
      await suspendDirectly(byDate, { mode: 'date' });
      await suspendDirectly(byInactivity);
      assert.equal(errorId(await reactivate(byDate, d1.token)), 'auto-deletion-delegate-refused');
      assert.equal((await state.getBookkeeping(byDate.id)).suspended != null, true);
      assert.equal((await reactivate(byInactivity, d2.token)).status, 200);
      assert.equal((await state.getBookkeeping(byInactivity.id)).suspended, undefined);
    });

    it('[ASUR5] an erasure already started wins: erasure-in-progress', async function () {
      const u = await freshUser();
      await suspendDirectly(u);
      const erasures = await getErasuresLocal();
      const now = Date.now();
      await erasures.put({ userId: u.id, username: u.username, trigger: 'inactivity', startedAt: now, updatedAt: now, doneSteps: ['asur'], seriesNamespaces: null, attempts: 0, lastError: null });
      try {
        const res = await reactivate(u);
        assert.equal(errorId(res), 'invalid-operation');
        assert.equal(res.body.error.data.reason, 'erasure-in-progress');
        assert.ok((await state.getBookkeeping(u.id)).suspended != null, 'nothing written');
      } finally {
        await erasures.delete(u.id);
      }
    });

    it('[ASUR7] the administrator\'s reset lifts the suspension and says so', async function () {
      const u = await freshUser();
      await suspendDirectly(u);
      const res = await coreRequest.post('/system/admin/auto-deletion/clear').set('authorization', adminKey).send({ username: u.username, reason: 'asur7 support call' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.was.suspended, true);
      assert.equal(res.body.cleared, true);
      assert.equal((await state.getBookkeeping(u.id)).suspended, undefined);
      assert.equal((await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)).status, 200, 'unlocked at once');
    });

    it('[ASUR8] the account\'s trail records the suspension and the reactivation', async function () {
      if (config.get('audit:active') !== true) this.skip();
      const u = await freshUser();
      await suspendedBySweep(u, 30);
      assert.equal((await reactivate(u)).status, 200);
      // The record of a call is written after its response: read until the reactivation's has landed.
      const res = await pollUntil(
        () => coreRequest.get(`/${u.username}/events`).set('Authorization', u.token).query({ streams: [':_audit:'], limit: 200 }),
        (r) => r.status !== 200 || (r.body.events ?? []).some((e) => e.content?.action === 'account.reactivate'),
        { timeoutMs: 5000 });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const actions = (res.body.events ?? []).map((e) => e.content?.action);
      assert.ok(actions.includes('account.autoDeletion.suspend'), JSON.stringify(actions));
      assert.ok(actions.includes('account.reactivate'), JSON.stringify(actions));
      const suspend = res.body.events.find((e) => e.content?.action === 'account.autoDeletion.suspend');
      assert.equal(suspend.content.record.eraseAt, T0 + 130 * DAY);
      assert.ok(!('username' in suspend.content.record));
    });

    it('[ASUR9] the view: not suspended, suspended with its dates, then reactivated', async function () {
      const u = await freshUser();
      const view = async () => (await coreRequest.get(`/${u.username}/account/auto-deletion`).set('Authorization', u.token)).body.autoDeletion;
      let v = await view();
      assert.deepEqual([v.suspended, v.suspendedAt, v.eraseAt], [false, null, null]);
      await suspendDirectly(u);
      v = await view();
      assert.deepEqual([v.suspended, v.suspendedAt, v.eraseAt], [true, T0 - DAY, T0 + 29 * DAY]);
      assert.equal(v.deleteAt, T0 - DAY, 'the stored schedule, not one moved by the sign-in');
      await reactivate(u);
      v = await view();
      assert.deepEqual([v.suspended, v.suspendedAt, v.eraseAt], [false, null, null]);
      assert.equal(v.username, u.username, 'the account\'s own name');
    });

    it('[ASUR11] a reactivation is use of the account: a suspension written back later is lifted by the next pass, not erased', async function () {
      const u = await freshUser();
      await suspendDirectly(u);
      const suspendedRow = await state.getBookkeeping(u.id);
      assert.equal((await reactivate(u)).status, 200);
      const rows = await new Promise((resolve, reject) => storageLayer.accesses.find({ id: u.id, username: u.username }, {}, null,
        (err, r) => (err ? reject(err) : resolve(r))));
      const personal = rows.find((a) => a.id === u.personalAccessId);
      assert.ok(Math.abs(personal.lastUsed - timestamp.now()) < 60, 'lastUsed recorded: ' + personal.lastUsed);
      // A stalled sweep write lands after the settle: the old suspended row is back.
      await require('storages').userAccountStorage.getKeyValueDataForStore(':_autoDeletion').set(u.id, 'state', suspendedRow);
      const s = await sweepFor([u]);
      const r = await s.run(suspendedRow.suspended.eraseAt + DAY);
      assert.equal(r.erased, 0);
      assert.equal(r.reactivated, 1, JSON.stringify(s.lines));
      assert.ok(await exists(u));
    });

    it('[ASUR10] a sweep write of the suspended row crossing the reactivation is written over', async function () {
      const u = await freshUser();
      await suspendDirectly(u);
      const suspendedRow = await state.getBookkeeping(u.id);
      // What a sweep pass that read the row before the reactivation writes
      // back: right after the reactivation's own write (its cache bust).
      let crossing = null;
      const unset = cache.unsetUserData;
      const stub = sinon.stub(cache, 'unsetUserData').callsFake(function (userId, ...rest) {
        if (userId === u.id && crossing == null) {
          crossing = require('storages').userAccountStorage.getKeyValueDataForStore(':_autoDeletion').set(u.id, 'state', suspendedRow);
        }
        return unset.call(this, userId, ...rest);
      });
      let res;
      try {
        res = await reactivate(u);
      } finally {
        stub.restore();
      }
      assert.ok(crossing != null, 'the crossing write happened');
      await crossing;
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal((await state.getBookkeeping(u.id)).suspended, undefined, 'the reactivation stands');
      assert.equal((await coreRequest.get(`/${u.username}/events`).set('Authorization', u.token)).status, 200);
    });
  });

  describe('[ASUM] mails', function () {
    const MAIL_ON = { services: { email: { sendAccountDeletionScheduled: true, sendAccountDeletionReminder: true, sendAccountDeletionBlocked: true, sendAccountSuspended: true } } };

    function capture () {
      const captured = [];
      nock(MANDRILL).post(MANDRILL_PATH).times(20).reply(200, (uri, body) => { captured.push(body); return {}; });
      return captured;
    }
    const varsOf = (mail) => Object.fromEntries(mail.message.global_merge_vars.map((x) => [x.name, x.content]));

    async function realMailSweep (users) {
      const clock = { t: T0 };
      const { lines, logger } = captureLogger();
      const sweep = await createAccountAutoDeletionSweep(config, {
        listAccounts: async () => users.map((u) => ({ id: u.id, username: u.username })),
        listPendingErasures: () => pendingOf(users),
        now: () => clock.t,
        logger
      });
      return { lines, run: async (t) => { clock.t = t; return await sweep.runPass(); } };
    }

    it('[ASUM1] the suspension mail goes out once, to the primary and the other proved addresses, with the erasure date', async function () {
      const container = require('business/src/emails/container.ts');
      await withInjectedConfig({ ...MAIL_ON, ...GRACE(30) }, async () => {
        const u = await freshUser();
        const proved = u.username + '.second@asus.example.com';
        await container.ensureContainerStream(u.id);
        await container.createEmailEvent(u.id, { value: proved, primary: false, status: 'verified', verifiedAt: T0, verificationMethod: 'email-link' });
        await state.setSetting(u.id, inactivity(100), 'test');
        const s = await realMailSweep([u]);
        capture();
        for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
        nock.cleanAll();
        const captured = capture();
        await s.run(T0 + 100 * DAY);
        await s.run(T0 + 100.25 * DAY);
        const mails = captured.filter((m) => m.template_name === 'account-suspended');
        assert.deepEqual(mails.map((m) => m.message.to[0].email), [u.email, proved]);
        const vars = varsOf(mails[0]);
        assert.equal(vars.USERNAME, u.username);
        assert.equal(vars.GRACE_DAYS, '30');
        assert.equal(vars.DAYS_LEFT, '30');
        assert.equal(vars.FINAL_NOTICE, '');
        assert.ok(vars.ERASE_DATE.length > 0);
        assert.equal(vars.ACCOUNT_APP_URL, 'https://account.asus.example.com/');
      });
    });

    it('[ASUM6] its own switch: sendAccountSuspended off, the reminders on: suspended without its mail', async function () {
      await withInjectedConfig({ ...MAIL_ON, ...GRACE(30) }, async () => {
        await withInjectedConfig({ services: { email: { sendAccountSuspended: false } } }, async () => {
          const u = await freshUser();
          await state.setSetting(u.id, inactivity(100), 'test');
          const s = await realMailSweep([u]);
          const captured = capture();
          for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
          assert.ok(captured.some((m) => m.template_name === 'account-deletion-reminder'), 'the reminders go out');
          assert.equal((await s.run(T0 + 100 * DAY)).suspended, 1);
          assert.equal(captured.filter((m) => m.template_name === 'account-suspended').length, 0);
          assert.equal((await state.getBookkeeping(u.id)).suspended.notifiedAt, undefined);
        });
      });
    });

    it('[ASUM2] the mail switched off: the account is suspended and erased all the same, nothing mailed', async function () {
      const u = await freshUser();
      const s = await sweepFor([u], { sendSuspended: async () => 'off' });
      await state.setSetting(u.id, inactivity(100), 'test');
      await withGrace(async () => {
        for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
        assert.equal((await s.run(T0 + 100 * DAY)).suspended, 1);
        assert.equal((await state.getBookkeeping(u.id)).suspended.notifiedAt, undefined);
        assert.equal((await s.run(T0 + 130 * DAY)).erased, 1);
      });
    });

    it('[ASUM3] a recipient the mail server refuses: retried at every pass, logged once, the erasure date unmoved', async function () {
      const u = await freshUser();
      const s = await suspendedBySweep(u, 30);
      // the row as if the first send had been refused
      const row = await state.getBookkeeping(u.id);
      const { notifiedAt: _n, ...unsent } = row.suspended;
      await state.saveBookkeeping(u.id, row, { ...row, suspended: unsent });
      s.mail.suspended = 'rejected';
      await withGrace(async () => {
        for (const d of [101, 102, 103]) await s.run(T0 + d * DAY);
      });
      assert.equal(s.sent.suspended.length, 1 + 3, 'retried at every pass');
      assert.equal(s.lines.filter((l) => l.msg.includes('was refused by the mail server') && l.msg.includes(u.username)).length, 1);
      assert.equal((await state.getBookkeeping(u.id)).suspended.eraseAt, T0 + 130 * DAY);
    });

    it('[ASUM4] the final notice goes out once, the day before the erasure, and only for a grace of 2 days or more', async function () {
      const long = await freshUser();
      const short = await freshUser();
      const s30 = await suspendedBySweep(long, 30);
      const s1 = await suspendedBySweep(short, 1);
      await withGrace(async () => {
        for (const d of [120, 128.9, 129, 129.5]) await s30.run(T0 + d * DAY);
      });
      assert.deepEqual(s30.sent.suspended.map((m) => [m.final, m.at]), [[false, T0 + 100 * DAY], [true, T0 + 129 * DAY]]);
      assert.equal((await state.getBookkeeping(long.id)).suspended.finalNoticeAt, T0 + 129 * DAY);
      await withGrace(async () => {
        await s1.run(T0 + 100.5 * DAY);
      }, 1);
      assert.deepEqual(s1.sent.suspended.map((m) => m.final), [false], 'no final notice for one day');
    });

    it('[ASUM5] the reactivation is confirmed by mail (REACTIVATED, DATE_CLEARED)', async function () {
      const u = await freshUser();
      await suspendDirectly(u, { mode: 'date' });
      await withInjectedConfig(MAIL_ON, async () => {
        const captured = capture();
        const res = await coreRequest.post(`/${u.username}/account/auto-deletion/reactivate`).set('Authorization', u.token).send({});
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const mail = captured.find((m) => m.template_name === 'account-deletion-scheduled');
        assert.ok(mail != null, 'confirmed');
        const vars = varsOf(mail);
        assert.equal(vars.REACTIVATED, 'true');
        assert.equal(vars.DATE_CLEARED, 'true');
      });
    });
  });
});
