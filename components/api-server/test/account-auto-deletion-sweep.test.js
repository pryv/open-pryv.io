/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { uniqueName } = require('test-helpers/src/uniqueName.ts');

/**
 * [ADSW] account auto-deletion sweep, on real storage with a fake clock and a
 * fake mailer: reminders, activity, presets, guards, no-email accounts, the
 * erasure and its resumption, the pass guards (overlap, cap, dry run).
 * [ACRM] the same sweep with its real mailer (mail transport mocked): the
 * reminder and blocked mails, the confirmation as the first notice, failures.
 *
 * Each sweep here lists only the test's own accounts.
 */

const fs = require('node:fs');
const path = require('node:path');
const timestamp = require('unix-timestamp');
const { getConfig } = require('@pryv/boiler');
const { getStorageLayer } = require('storage');
const { createAutoDeletionState } = require('business/src/autoDeletion/state.ts');
const { getActivity } = require('business/src/accesses/accountActivity.ts');
const { setDeletionGuard } = require('business/src/auth/deletionTeardown.ts');
const { Deletion } = require('business/src/auth/deletion.ts');
const { getUsersRepository } = require('business/src/users/index.ts');
const { getErasuresLocal } = require('business/src/auth/erasures.ts');
const { createAccountAutoDeletionSweep, startAccountAutoDeletionSweep, isDesignatedLoopWorker } = require('api-server/src/methods/helpers/autoDeletionSweep.ts');
const { withInjectedConfig, injectTestConfigSnapshot } = require('test-helpers');

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid, sinon */

const DAY = 24 * 60 * 60;
const PASSWORD = 'acsw-password-123';
const DELEGATE_KIND = { delegation: { kind: 'delegate-pat', relId: 'acsw-rel', delegate: { username: 'acsw-parent', hostSlug: 'core' } } };
const BASE_CONFIG = {
  'user-account': { delete: ['adminToken', 'personalToken'] },
  services: { email: { sendAccountDeletionScheduled: false, sendAccountDeletionReminder: false, sendAccountDeletionBlocked: false } }
};

// Accounts the guard below objects to.
const guarded = new Set();

describe('[ADSW] account auto-deletion sweep', function () {
  this.timeout(60000);

  let config, storageLayer, state, usersRepository, restoreBase, T0;

  before(async function () {
    await initTests();
    await initCore();
    config = await getConfig();
    storageLayer = await getStorageLayer();
    state = createAutoDeletionState(require('storages').userAccountStorage);
    usersRepository = await getUsersRepository();
    restoreBase = injectTestConfigSnapshot(BASE_CONFIG);
    setDeletionGuard('acsw-test-guard', async (account) => guarded.has(account.id) ? { message: 'test objection', data: { test: true } } : null);
  });

  after(function () {
    restoreBase();
    guarded.clear();
  });

  beforeEach(function () {
    T0 = Math.floor(timestamp.now());
  });

  async function freshUser (opts = {}) {
    const username = uniqueName('acsw', 20);
    const attrs = { password: PASSWORD, language: 'en' };
    attrs.email = opts.email === false ? null : username + '@acsw.example.com';
    const fu = await getNewFixture().user(username, attrs);
    const token = cuid();
    const access = await fu.access({ type: 'personal', token });
    await fu.session(token);
    return { fu, username, token, id: fu.attrs.id, personalAccessId: access.attrs.id };
  }

  function setLastUsed (u, accessId, lastUsed) {
    return new Promise((resolve, reject) => storageLayer.accesses.updateOne({ id: u.id, username: u.username }, { id: accessId }, { lastUsed },
      (err) => (err ? reject(err) : resolve())));
  }

  function accessesOf (u) {
    return new Promise((resolve, reject) => storageLayer.accesses.find({ id: u.id, username: u.username }, {}, null,
      (err, rows) => (err ? reject(err) : resolve(rows ?? []))));
  }

  const inactivity = (days, extra = {}) => ({ mode: 'inactivity', inactivityDays: days, action: 'delete', updatedAt: T0, ...extra });
  const onDate = (date, extra = {}) => ({ mode: 'date', date, action: 'delete', updatedAt: T0, ...extra });

  /**
   * What `read` answers for an erased account, `empty` when per-user file
   * storage (SQLite) refuses to reopen the erased account's files.
   */
  async function goneOr (read, empty) {
    try {
      return await read();
    } catch (err) {
      if (/user directory erased/.test(String(err?.message))) return empty;
      throw err;
    }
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

  /** The erasures in progress of these accounts (other suites may leave theirs). */
  async function pendingOf (users) {
    const ids = new Set(users.map((u) => u.id));
    return (await (await getErasuresLocal()).listAll()).filter((r) => ids.has(r.userId));
  }

  /** A sweep over `users`, with a fake clock, a fake mailer and a captured log. */
  async function sweepFor (users, overrides = {}) {
    const clock = { t: T0 };
    const { lines, logger } = captureLogger();
    const sent = { reminder: [], blocked: [] };
    const mail = { outcome: 'sent' };
    const sweep = await createAccountAutoDeletionSweep(config, {
      listAccounts: async () => users.map((u) => ({ id: u.id, username: u.username })),
      listPendingErasures: () => pendingOf(users),
      now: () => clock.t,
      logger,
      sendReminder: async (account, facts, notice) => { sent.reminder.push({ username: account.username, leadDays: notice.leadDays, at: notice.now }); return mail.outcome; },
      sendBlocked: async (account) => { sent.blocked.push({ username: account.username }); return 'sent'; },
      ...overrides
    });
    return {
      sweep,
      clock,
      lines,
      sent,
      mail,
      run: async (t) => { if (t != null) clock.t = t; return await sweep.runPass(); }
    };
  }

  const leadsTo = (s, username) => s.sent.reminder.filter((m) => m.username === username).map((m) => m.leadDays);

  it('[ADSW1] accounts without a policy are skipped and never written', async function () {
    const plain = await freshUser();
    const never = await freshUser();
    const noEmail = await freshUser({ email: false });
    const group = await freshUser();
    await group.fu.access({ type: 'shared', token: cuid(), name: 'acsw-member', permissions: [{ streamId: '*', level: 'read' }], clientData: { cmc: { role: 'member' } } });
    await state.setSetting(never.id, { mode: 'never', action: 'delete', updatedAt: T0 }, 'test');
    const s = await sweepFor([plain, never, noEmail, group]);
    for (const t of [T0, T0 + 400 * DAY]) {
      const r = await s.run(t);
      assert.equal(r.accounts, 0);
    }
    await withInjectedConfig({ account: { autoDeletion: { inactivity: { defaultDays: 365 } } } }, async () => {
      await s.run(T0 + 500 * DAY);
    });
    for (const u of [never, noEmail, group]) {
      assert.equal(await state.getBookkeeping(u.id), null, u.username + ': no bookkeeping row');
      assert.ok(await exists(u));
    }
    assert.ok(await state.getBookkeeping(plain.id) != null, 'the preset covers the plain account');
    assert.deepEqual(s.sent.reminder, []);
  });

  it('[ADSW2] reminders at 60, 30, 7 and 1 days, each once, then the account is erased', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, inactivity(100), 'test');
    const s = await sweepFor([u]);
    await s.run(T0);
    const b0 = await state.getBookkeeping(u.id);
    assert.equal(b0.policyAppliedAt, T0);
    assert.equal(b0.deadline, T0 + 100 * DAY);
    for (const d of [40, 40.25, 70, 70.5, 93, 99, 99.25]) await s.run(T0 + d * DAY);
    assert.deepEqual(leadsTo(s, u.username), [60, 30, 7, 1]);
    assert.ok(await exists(u), 'not before the deadline');
    const r = await s.run(T0 + 100 * DAY);
    assert.equal(r.erased, 1);
    assert.equal(await exists(u), false);
  });

  it('[ADSW3] a date trigger erases the account between two WARN lines, the trigger passed to the erasure', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    const s = await sweepFor([u]);
    const spy = sinon.spy(Deletion.prototype, 'eraseAccount');
    try {
      for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
      assert.deepEqual(leadsTo(s, u.username), [7, 1], 'leads already past when the date was set are not sent');
      const r = await s.run(T0 + 20 * DAY);
      assert.equal(r.erased, 1, JSON.stringify(s.lines));
      const calls = spy.getCalls().filter((c) => c.args[0].id === u.id);
      assert.equal(calls.length, 1);
      const { confirm, ...options } = calls[0].args[1];
      assert.deepEqual(options, { teardown: true, trigger: 'date' });
      assert.equal(typeof confirm, 'function', 'the last look before the first step');
    } finally {
      spy.restore();
    }
    const warns = s.lines.filter((l) => l.level === 'warn');
    const before = warns.findIndex((l) => l.msg.includes('erasing account') && l.msg.includes(u.username) && l.msg.includes(u.id));
    const afterIdx = warns.findIndex((l) => l.msg.includes('erased') && !l.msg.includes('erasing') && l.msg.includes(u.username));
    assert.ok(before >= 0 && afterIdx > before, JSON.stringify(warns));
    assert.equal(warns[before].ctx.trigger, 'date');
    assert.equal(warns[before].ctx.source, 'user');
    assert.equal(warns[before].ctx.notices.length, 2);
    assert.ok(!JSON.stringify(s.lines).includes('@acsw.example.com'), 'no email address in the log');
    // gone: index, accesses, account state (per-user files refuse to reopen)
    assert.equal(await usersRepository.getUserIdForUsername(u.username), null);
    assert.equal(await usersRepository.usersIndex.getUsername(u.id), null);
    assert.deepEqual(await goneOr(() => accessesOf(u), []), []);
    assert.equal(await goneOr(() => state.getBookkeeping(u.id), null), null);
    assert.equal(await goneOr(() => state.getSetting(u.id), null), null);
    assert.equal(await (await getErasuresLocal()).get(u.id), null, 'the erasure record goes with the last step');
  });

  it('[ADSW4] use of the account moves the deadline and restarts the reminders; a pass moves no lastUsed', async function () {
    const u = await freshUser();
    await setLastUsed(u, u.personalAccessId, T0 - DAY);
    await state.setSetting(u.id, inactivity(100), 'test');
    const s = await sweepFor([u]);
    await s.run(T0);
    await s.run(T0 + 40 * DAY);
    assert.deepEqual(leadsTo(s, u.username), [60]);
    const lastUsed = (await accessesOf(u)).map((a) => a.lastUsed);
    assert.deepEqual(lastUsed, [T0 - DAY], 'the sweep is not use of the account');
    await setLastUsed(u, u.personalAccessId, T0 + 45 * DAY);
    await s.run(T0 + 45 * DAY);
    const b = await state.getBookkeeping(u.id);
    assert.equal(b.deadline, T0 + 145 * DAY);
    assert.deepEqual(b.reminders.sent, [], 'the schedule restarts');
    await s.run(T0 + 85 * DAY);
    assert.deepEqual(leadsTo(s, u.username), [60, 60]);
  });

  it('[ADSWF] a stored use time later than the sweep clock is not use: the account is still erased on time', async function () {
    const u = await freshUser();
    const app = await u.fu.access({ type: 'app', token: cuid(), name: 'acsw-app', permissions: [{ streamId: '*', level: 'read' }] });
    await setLastUsed(u, u.personalAccessId, T0 - DAY);
    await setLastUsed(u, app.attrs.id, T0 + 3000 * DAY);
    await state.setSetting(u.id, inactivity(100), 'test');
    const s = await sweepFor([u]);
    await s.run(T0);
    const b = await state.getBookkeeping(u.id);
    assert.equal(b.lastActivity.app, null, 'the future use time is ignored: ' + JSON.stringify(b.lastActivity));
    assert.equal(b.deadline, T0 + 100 * DAY);
    for (const d of [40, 70, 93, 99]) await s.run(T0 + d * DAY);
    const r = await s.run(T0 + 100 * DAY);
    assert.equal(r.erased, 1, JSON.stringify(s.lines));
    assert.equal(await exists(u), false);
  });

  it('[ADSWG] a future use time already recorded in the bookkeeping is no floor: the account is still erased on time', async function () {
    const u = await freshUser();
    await setLastUsed(u, u.personalAccessId, T0 - DAY);
    await state.setSetting(u.id, inactivity(100), 'test');
    const s = await sweepFor([u]);
    await s.run(T0);
    const b0 = await state.getBookkeeping(u.id);
    // As recorded by a pass that still counted a planted use time.
    const planted = T0 + 3000 * DAY;
    await state.saveBookkeeping(u.id, b0, {
      ...b0,
      lastActivity: { ...b0.lastActivity, app: planted, max: planted, by: 'owner' },
      deadline: planted + 100 * DAY,
      deleteAt: planted + 100 * DAY,
      reminders: { deadlineDay: Math.floor((planted + 100 * DAY) / DAY), sent: [] }
    });
    await s.run(T0 + DAY);
    const b = await state.getBookkeeping(u.id);
    assert.equal(b.deadline, T0 + 100 * DAY, 'the recorded future use is dropped: ' + JSON.stringify(b.lastActivity));
    for (const d of [40, 70, 93, 99]) await s.run(T0 + d * DAY);
    const r = await s.run(T0 + 100 * DAY);
    assert.equal(r.erased, 1, JSON.stringify(s.lines));
    assert.equal(await exists(u), false);
  });

  it('[ADSW5] shared-access use is ignored, a delegate\'s use counts and is reported', async function () {
    const sharedUser = await freshUser();
    const shared = await sharedUser.fu.access({ type: 'shared', token: cuid(), name: 'acsw-shared', permissions: [{ streamId: '*', level: 'read' }] });
    const delegated = await freshUser();
    const delegate = await delegated.fu.access({ type: 'personal', token: 'deleg-' + cuid(), name: 'delegation:acsw-parent@core', clientData: DELEGATE_KIND });
    for (const u of [sharedUser, delegated]) await state.setSetting(u.id, inactivity(100), 'test');
    const s = await sweepFor([sharedUser, delegated]);
    await s.run(T0);
    await setLastUsed(sharedUser, shared.attrs.id, T0 + 50 * DAY);
    await setLastUsed(delegated, delegate.attrs.id, T0 + 50 * DAY);
    await s.run(T0 + 50 * DAY);
    assert.equal((await state.getBookkeeping(sharedUser.id)).deadline, T0 + 100 * DAY);
    const b = await state.getBookkeeping(delegated.id);
    assert.equal(b.deadline, T0 + 150 * DAY);
    assert.equal(b.lastActivity.by, 'delegate');
    assert.equal(b.lastActivity.delegate, T0 + 50 * DAY);
  });

  it('[ADSW6] a preset gives a dormant account the full schedule; shrinking restarts the clock, growing keeps it', async function () {
    const u = await freshUser();
    await setLastUsed(u, u.personalAccessId, T0 - 1000 * DAY);
    const s = await sweepFor([u]);
    const preset = (days) => ({ account: { autoDeletion: { inactivity: { defaultDays: days } } } });
    await withInjectedConfig(preset(365), async () => {
      await s.run(T0);
      await s.run(T0 + DAY);
    });
    let b = await state.getBookkeeping(u.id);
    assert.equal(b.appliedPolicy.source, 'operator');
    assert.equal(b.policyAppliedAt, T0);
    assert.equal(b.deadline, T0 + 365 * DAY);
    assert.ok(await exists(u));
    assert.deepEqual(s.sent.reminder, []);
    await withInjectedConfig(preset(200), async () => { await s.run(T0 + 10 * DAY); });
    b = await state.getBookkeeping(u.id);
    assert.equal(b.policyAppliedAt, T0 + 10 * DAY, 'shrink: the clock restarts');
    assert.equal(b.deadline, T0 + 210 * DAY);
    await withInjectedConfig(preset(300), async () => { await s.run(T0 + 20 * DAY); });
    b = await state.getBookkeeping(u.id);
    assert.equal(b.policyAppliedAt, T0 + 10 * DAY, 'growth: the clock is kept');
    assert.equal(b.deadline, T0 + 310 * DAY);
  });

  it('[ADSW7] after downtime one reminder is sent and the minimum notice holds the erasure back', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, inactivity(100), 'test');
    const s = await sweepFor([u]);
    await s.run(T0);
    await s.run(T0 + 99.5 * DAY);
    assert.deepEqual(leadsTo(s, u.username), [1]);
    const b = await state.getBookkeeping(u.id);
    assert.equal(b.deadlineReason, 'minimum-notice');
    assert.equal(b.deleteAt, T0 + 106.5 * DAY);
    await s.run(T0 + 101 * DAY);
    assert.ok(await exists(u), 'held back by the minimum notice');
    assert.equal((await s.run(T0 + 106.5 * DAY)).erased, 1);
    assert.equal(await exists(u), false);
  });

  it('[ADSW8] a guard refusal blocks the erasure, is mailed once, retried silently, then the erasure goes ahead', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    const s = await sweepFor([u]);
    guarded.add(u.id);
    try {
      for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
      const r = await s.run(T0 + 20 * DAY);
      assert.equal(r.blocked, 1);
      assert.ok(await exists(u));
      let b = await state.getBookkeeping(u.id);
      assert.equal(b.blocked.reason, 'deletion-guard');
      assert.equal(b.blocked.notifiedAt, T0 + 20 * DAY);
      assert.equal(s.sent.blocked.length, 1);
      const warnsBefore = s.lines.filter((l) => l.level === 'warn').length;
      const again = await s.run(T0 + 21 * DAY);
      assert.equal(again.blocked, 0);
      assert.equal(s.sent.blocked.length, 1, 'mailed once');
      assert.equal(s.lines.filter((l) => l.level === 'warn').length, warnsBefore, 'retried silently');
      b = await state.getBookkeeping(u.id);
      assert.equal(b.blocked.at, T0 + 20 * DAY);
    } finally {
      guarded.delete(u.id);
    }
    assert.equal((await s.run(T0 + 22 * DAY)).erased, 1);
    assert.equal(await exists(u), false);
  });

  it('[ADSW9] no email: a preset skips the account, a user setting pauses unless acknowledged', async function () {
    const underPreset = await freshUser({ email: false });
    const paused = await freshUser({ email: false });
    const acknowledged = await freshUser({ email: false });
    await state.setSetting(paused.id, inactivity(100), 'test');
    await state.setSetting(acknowledged.id, inactivity(100, { acknowledgedNoReminders: true }), 'test');
    const s = await sweepFor([underPreset, paused, acknowledged]);
    await withInjectedConfig({ account: { autoDeletion: { inactivity: { defaultDays: 365 } } } }, async () => {
      await s.run(T0);
      await s.run(T0 + 99 * DAY);
      assert.equal(await state.getBookkeeping(underPreset.id), null);
      assert.equal((await state.getBookkeeping(paused.id)).blocked.reason, 'no-email');
      await s.run(T0 + 400 * DAY);
    });
    assert.ok(await exists(underPreset));
    assert.ok(await exists(paused), 'paused');
    assert.equal(await exists(acknowledged), false, 'acknowledged: runs without reminders');
    assert.deepEqual(s.sent, { reminder: [], blocked: [] });
  });

  it('[ADSW10] enabled: false schedules nothing; the loop still starts, to complete unfinished erasures', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    const s = await sweepFor([u]);
    await withInjectedConfig({ account: { autoDeletion: { enabled: false } } }, async () => {
      for (const d of [0, 19, 30]) {
        const r = await s.run(T0 + d * DAY);
        assert.equal(r.accounts, 0);
      }
      const started = await startAccountAutoDeletionSweep(config, { firstPassDelayMs: 3600 * 1000 });
      started.stop();
    });
    assert.equal(await state.getBookkeeping(u.id), null, 'nothing written');
    assert.ok(await exists(u));
    assert.deepEqual(s.sent.reminder, []);
  });

  it('[ADSW11] a pass still running makes the next one a no-op', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, inactivity(100), 'test');
    let release, signalEntered;
    let entered = 0;
    const gate = new Promise((resolve) => { release = resolve; });
    const inSend = new Promise((resolve) => { signalEntered = resolve; });
    const s = await sweepFor([u], {
      sendReminder: async () => { entered++; signalEntered(); await gate; return 'sent'; }
    });
    await s.run(T0);
    s.clock.t = T0 + 40 * DAY;
    const first = s.sweep.runPass();
    await inSend;
    assert.equal(entered, 1);
    const second = await s.sweep.runPass();
    assert.equal(second.skipped, true);
    release();
    const r = await first;
    assert.equal(r.reminders, 1);
    assert.equal(entered, 1, 'one send');
    assert.ok(s.lines.some((l) => l.msg.includes('still running')));
  });

  it('[ADSW12] maxDeletionsPerPass caps the erasures of a pass; the rest wait for the next one', async function () {
    const users = [await freshUser(), await freshUser(), await freshUser()];
    for (const u of users) await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    const s = await sweepFor(users);
    for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
    await withInjectedConfig({ account: { autoDeletion: { maxDeletionsPerPass: 2 } } }, async () => {
      const r = await s.run(T0 + 20 * DAY);
      assert.equal(r.erased, 2);
      assert.equal(r.deferred, 1);
      const next = await s.run(T0 + 20.25 * DAY);
      assert.equal(next.erased, 1);
    });
    for (const u of users) assert.equal(await exists(u), false);
  });

  it('[ADSW13] a dry run sends, erases and writes nothing', async function () {
    const reminded = await freshUser();
    const due = await freshUser();
    const dormant = await freshUser();
    await state.setSetting(reminded.id, onDate(T0 + 40 * DAY), 'test');
    await state.setSetting(due.id, onDate(T0 + 20 * DAY), 'test');
    const s = await sweepFor([reminded, due, dormant]);
    for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
    const sentBefore = s.sent.reminder.length;
    const before = [await state.getBookkeeping(reminded.id), await state.getBookkeeping(due.id)];
    await withInjectedConfig({ account: { autoDeletion: { dryRun: true, inactivity: { defaultDays: 365 } } } }, async () => {
      const r = await s.run(T0 + 33 * DAY);
      assert.equal(r.wouldRemind, 1);
      assert.equal(r.wouldErase, 1);
      assert.equal(r.erased, 0);
      assert.equal(r.reminders, 0);
    });
    assert.equal(s.sent.reminder.length, sentBefore);
    assert.ok(await exists(due));
    assert.deepEqual([await state.getBookkeeping(reminded.id), await state.getBookkeeping(due.id)], before);
    assert.equal(await state.getBookkeeping(dormant.id), null, 'the preset\'s clock is not started by a dry run');
    assert.ok(s.lines.some((l) => l.msg.includes('dry run') && l.msg.includes('would erase') && l.msg.includes(due.username)));
  });

  // Fault injection between erasure steps: before the account is removed,
  // inside its removal (the index entry is already gone), after it (the
  // directory wipe fails). `restore` undoes the fault.
  async function injectFault (where) {
    const fail = function (context, params, result, next) { next(new Error('injected fault')); };
    if (where === 'before') return sinon.stub(Deletion.prototype, 'deleteAuditDataStorage').callsFake(fail);
    if (where === 'after') return sinon.stub(Deletion.prototype, 'deleteAuditData').callsFake(fail);
    const mall = await require('mall').getMall();
    return sinon.stub(mall, 'deleteUser').rejects(new Error('injected fault'));
  }

  const seriesConnection = () => require('storages').seriesConnection;

  async function writeSeries (username) {
    const SeriesRepository = require('business/src/series/repository.ts').default;
    const DataMatrix = require('business/src/series/data_matrix.ts').default;
    const series = await new SeriesRepository(seriesConnection()).get(`user.${username}`, `event.${cuid()}`);
    await series.append(new DataMatrix(['deltaTime', 'value'], [[0, 1], [1, 2]]));
  }

  async function hasSeries (username) {
    const conn = seriesConnection();
    if ((await conn.getDatabases()).includes(`user.${username}`)) return true;
    return typeof conn.existingPathForUser === 'function' && fs.existsSync(path.dirname(conn.existingPathForUser(`user.${username}`)));
  }

  /** As if the unfinished erasure had stopped long ago (a record must be idle for 15 minutes to be taken over). */
  async function ageRecord (u) {
    const store = await getErasuresLocal();
    const record = await store.get(u.id);
    await store.put({ ...record, updatedAt: record.updatedAt - 16 * 60 * 1000 });
  }

  /** Nothing of the account is left: index, user directory, series, erasure record. */
  async function assertFullyErased (u) {
    assert.equal(await exists(u), false, 'index');
    assert.equal(await usersRepository.usersIndex.getUsername(u.id), null);
    assert.equal(fs.existsSync(require('storage').userLocalDirectory.getPathForUser(u.id)), false, 'user directory');
    if (seriesConnection() != null) assert.equal(await hasSeries(u.username), false, 'series');
    assert.equal(await (await getErasuresLocal()).get(u.id), null, 'erasure record');
  }

  for (const [code, where] of [['ADSW14A', 'before'], ['ADSW14B', 'inside'], ['ADSW14C', 'after']]) {
    it(`[${code}] an erasure that fails ${where} the removal of the account is completed by the next pass`, async function () {
      const u = await freshUser();
      if (seriesConnection() != null) await writeSeries(u.username);
      await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
      const s = await sweepFor([u]);
      for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
      const fault = await injectFault(where);
      let r;
      try {
        r = await s.run(T0 + 20 * DAY);
      } finally {
        fault.restore();
      }
      assert.equal(r.erased, 0);
      assert.equal(r.failed, 1);
      assert.ok(s.lines.some((l) => l.level === 'error' && l.msg.includes('failed') && l.msg.includes('injected fault')), JSON.stringify(s.lines.slice(-3)));
      const record = await (await getErasuresLocal()).get(u.id);
      assert.ok(record != null, 'the unfinished erasure is recorded');
      assert.equal(record.trigger, 'date');
      assert.equal(record.username, u.username);
      assert.ok(record.lastError.includes('injected fault'), record.lastError);
      assert.ok(record.doneSteps.includes('deleteHFData'));
      assert.equal(record.doneSteps.includes('deleteUser'), where === 'after');
      assert.equal(await exists(u), where === 'before', 'the index entry goes first in the removal');
      // a sensor writes again through a cached series credential
      await ageRecord(u);
      if (seriesConnection() != null) await writeSeries(u.username);
      const teardown = sinon.spy(Deletion.prototype, 'runTeardownSteps');
      let again;
      try {
        again = await s.run(T0 + 20.25 * DAY);
      } finally {
        teardown.restore();
      }
      assert.equal(teardown.callCount, 0, 'steps done are not run again (no second notice to counterparties)');
      assert.equal(again.completed, 1, JSON.stringify(s.lines.slice(-4)));
      assert.equal(again.erased, 0, 'completed, not started again');
      await assertFullyErased(u);
      assert.ok(s.lines.some((l) => l.level === 'warn' && l.msg.includes('completing the unfinished erasure') && l.msg.includes(u.username)));
    });
  }

  it('[ADSW14D] a record whose last updates were lost (the directory already wiped) completes: steps on missing data succeed', async function () {
    const u = await freshUser();
    await new Deletion(null, storageLayer, config).eraseAccount({ id: u.id, username: u.username }, { trigger: 'date' });
    const store = await getErasuresLocal();
    assert.equal(await store.get(u.id), null);
    // as if the process had died right after the wipe, its progress unrecorded
    await store.put({
      userId: u.id,
      username: u.username,
      trigger: 'date',
      startedAt: 0,
      updatedAt: 0,
      doneSteps: ['runTeardownSteps', 'deleteUserFiles', 'deleteHFData', 'deleteAttachments', 'deleteAuditDataStorage'],
      seriesNamespaces: [`user.${u.username}`],
      attempts: 1,
      lastError: null
    });
    // a session row left behind: removed even where the account's files refuse to reopen
    const sessionData = { username: u.username, appId: 'acsw-app' };
    await new Promise((resolve, reject) => storageLayer.sessions.generate(sessionData, null, (err) => (err ? reject(err) : resolve())));
    const s = await sweepFor([u]);
    const r = await s.run(T0);
    assert.equal(r.completed, 1, JSON.stringify(s.lines));
    await assertFullyErased(u);
    const left = await new Promise((resolve, reject) => storageLayer.sessions.getMatching(sessionData, (err, id) => (err ? reject(err) : resolve(id))));
    assert.equal(left ?? null, null, 'session removed');
  });

  // Mutation caught: a record of the account under another name was
  // overwritten (a running erasure taken over, its history lost).
  it('[ADSW14E] a record of the account under another name: refused while it moves, then taken over with its history, every step run again', async function () {
    const u = await freshUser();
    const store = await getErasuresLocal();
    const deletion = new Deletion(null, storageLayer, config);
    const other = {
      userId: u.id,
      username: 'adsw14e' + Date.now(),
      trigger: 'date',
      startedAt: 1000,
      updatedAt: Date.now(),
      doneSteps: ['runTeardownSteps', 'recordAccountDeleted', 'deleteUserFiles'],
      seriesNamespaces: null,
      attempts: 2,
      lastError: 'deleteHFData: earlier failure'
    };
    await store.put(other);
    await assert.rejects(deletion.eraseAccount({ id: u.id, username: u.username }, { trigger: 'admin' }), /already in progress/);
    assert.deepEqual(await store.get(u.id), other, 'the running erasure keeps its record');
    assert.equal(await exists(u), true, 'nothing erased');

    await ageRecord(u);
    const fault = await injectFault('before');
    try {
      await assert.rejects(deletion.eraseAccount({ id: u.id, username: u.username }, { trigger: 'admin' }));
    } finally {
      fault.restore();
    }
    const record = await store.get(u.id);
    assert.equal(record.username, u.username);
    assert.equal(record.startedAt, 1000, 'started when the first erasure started');
    assert.equal(record.attempts, 3);
    assert.equal(record.trigger, 'date', 'what decided the first erasure');
    assert.deepEqual(record.doneSteps, ['runTeardownSteps', 'recordAccountDeleted', 'deleteUserFiles', 'deleteHFData', 'deleteAttachments'], 'run again under the new name');

    await ageRecord(u);
    await deletion.eraseAccount({ id: u.id, username: u.username }, { trigger: 'admin' });
    await assertFullyErased(u);
  });

  // Mutations caught: the recorded names left out of the check for another
  // holder (that holder's series dropped); the recorded namespaces not merged
  // into the drop (a free name's series left); the old name's namespace not
  // carried (its series left).
  it('[ADSW14F] taking over a record under another name: a recorded namespace another account holds now is left alone, a free one is dropped', async function () {
    if (seriesConnection() == null) this.skip();
    const u = await freshUser();
    const holder = await freshUser();
    const freeName = 'adsw14f' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
    // the old name, no longer an alias of the account (removed since), still holds points
    const oldName = 'adsw14fold' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
    await writeSeries(holder.username);
    await writeSeries(freeName);
    await writeSeries(oldName);
    const store = await getErasuresLocal();
    await store.put({
      userId: u.id,
      username: oldName,
      trigger: 'date',
      startedAt: 1000,
      updatedAt: Date.now() - 16 * 60 * 1000,
      doneSteps: ['runTeardownSteps', 'recordAccountDeleted', 'deleteUserFiles', 'deleteHFData'],
      seriesNamespaces: [`user.${holder.username}`, `user.${freeName}`],
      attempts: 1,
      lastError: 'deleteAttachments: earlier failure'
    });
    await new Deletion(null, storageLayer, config).eraseAccount({ id: u.id, username: u.username }, { trigger: 'admin' });
    await assertFullyErased(u);
    assert.equal(await hasSeries(holder.username), true, 'the series of the account holding a recorded name now survive');
    assert.ok(await exists(holder));
    assert.equal(await hasSeries(freeName), false, 'the series of a recorded name nobody holds are dropped');
    assert.equal(await hasSeries(oldName), false, 'the series of the name the record was taken under are dropped');
  });

  // Mutation caught: the names another account holds looked up once, when the
  // erasure starts (the newcomer's series dropped by the last step).
  it('[ADSW14G] a name the erasure freed, registered by another account before the last step: that account\'s series survive', async function () {
    if (seriesConnection() == null) this.skip();
    const u = await freshUser();
    await writeSeries(u.username);
    let newcomer = null;
    const original = Deletion.prototype.retainManagedData;
    // between the removal of the account (the name is free) and the last drop of its series
    const stub = sinon.stub(Deletion.prototype, 'retainManagedData').callsFake(async function (context, params, result, next) {
      if (context.user.id === u.id) {
        const newcomerId = 'acswnew' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
        newcomer = await getNewFixture().user(u.username, { id: newcomerId, password: PASSWORD, email: 'new-' + u.username + '@acsw.example.com' });
        await writeSeries(u.username);
      }
      return await original.call(this, context, params, result, next);
    });
    try {
      await new Deletion(null, storageLayer, config).eraseAccount({ id: u.id, username: u.username }, { trigger: 'admin' });
    } finally {
      stub.restore();
    }
    assert.ok(newcomer != null, 'the name was registered again during the erasure');
    assert.equal(await usersRepository.getUserIdForUsername(u.username), newcomer.attrs.id);
    assert.equal(await hasSeries(u.username), true, 'the newcomer\'s series survive');
    assert.equal(await (await getErasuresLocal()).get(u.id), null, 'the erasure completed');
    assert.equal(await usersRepository.usersIndex.getUsername(u.id), null);
  });

  it('[ADSW19] auth.delete records its erasure too: one that fails after the removal of the account is completed by the sweep, feature off included', async function () {
    // auth.delete binds its steps when registered: registered with the fault
    // in place, on the application coreRequest serves (initCore's)
    const registerDelete = () => require('api-server/src/methods/auth/delete.ts').default(globalThis.app.api);
    const u = await freshUser();
    const fault = await injectFault('after');
    let res;
    try {
      await registerDelete();
      res = await coreRequest.delete(`/users/${u.username}`).set('Authorization', config.get('auth:adminAccessKey'));
    } finally {
      fault.restore();
      await registerDelete();
    }
    assert.equal(res.status, 500, JSON.stringify(res.body));
    assert.equal(await exists(u), false);
    const record = await (await getErasuresLocal()).get(u.id);
    assert.equal(record.trigger, 'admin');
    assert.ok(record.doneSteps.includes('deleteUser'));
    const s = await sweepFor([u]);
    await withInjectedConfig({ account: { autoDeletion: { enabled: false } } }, async () => {
      const fresh = await s.run(Date.now() / 1000);
      assert.equal(fresh.completed, 0, 'a record touched less than 15 minutes ago may be an erasure still running');
      await ageRecord(u);
      const r = await s.run(Date.now() / 1000 + 16 * 60);
      assert.equal(r.completed, 1, JSON.stringify(s.lines));
    });
    await assertFullyErased(u);
  });

  it('[ADSW21] a reminder of a superseded deadline does not count: with no notice getting through for the new one, the account is kept', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, inactivity(100), 'test');
    const s = await sweepFor([u]);
    await s.run(T0);
    await s.run(T0 + 40 * DAY);
    assert.deepEqual(leadsTo(s, u.username), [60]);
    // the holder signs in; from then on the mailbox refuses every mail
    await setLastUsed(u, u.personalAccessId, T0 + 45 * DAY);
    s.mail.outcome = 'rejected';
    for (const d of [45, 85, 115, 138, 144, 145, 146, 160]) await s.run(T0 + d * DAY);
    assert.ok(await exists(u), 'no notice for the current deadline: not erased');
    const b = await state.getBookkeeping(u.id);
    assert.equal(b.deadline, T0 + 145 * DAY);
    assert.equal(b.firstNoticeAt, undefined);
    assert.equal(b.deadlineReason, 'minimum-notice');
  });

  it('[ADSW21B] a confirmation counts for the deadline it named only: once use moves the deadline, a schedule with no reminder of its own is kept', async function () {
    const u = await freshUser();
    // a 45-day period, reminders 60 days ahead only: no reminder applies
    await state.setSetting(u.id, inactivity(45), 'test');
    await withInjectedConfig({ account: { autoDeletion: { reminders: { leadDays: [60] } } } }, async () => {
      const s = await sweepFor([u]);
      await s.run(T0);
      const b0 = await state.getBookkeeping(u.id);
      await state.saveBookkeeping(u.id, b0, { ...b0, firstNoticeAt: T0 }); // the confirmation
      await setLastUsed(u, u.personalAccessId, T0 + 10 * DAY);
      for (const d of [10, 55, 56, 70]) await s.run(T0 + d * DAY);
      assert.ok(await exists(u), 'the confirmation named another deadline');
      assert.deepEqual(s.sent.reminder, []);
    });
  });

  it('[ADSW22] with access tracking off, an inactivity schedule past its deadline is suspended, not erased; date schedules still run', async function () {
    const inact = await freshUser();
    const dated = await freshUser();
    await state.setSetting(inact.id, inactivity(100), 'test');
    await state.setSetting(dated.id, onDate(T0 + 120 * DAY), 'test');
    const s = await sweepFor([inact, dated]);
    for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
    await withInjectedConfig({ accessTracking: { isActive: false } }, async () => {
      for (const d of [100, 113, 119, 120, 200]) await s.run(T0 + d * DAY);
    });
    assert.ok(await exists(inact), 'suspended');
    assert.equal(await exists(dated), false, 'a date does not depend on use');
    assert.equal((await state.getBookkeeping(inact.id)).blocked.reason, 'inactivity-unavailable');
    assert.equal(s.lines.filter((l) => l.msg.includes('is suspended')).length, 1, 'logged once');
    // tracking back: the clock starts again from that day
    await s.run(T0 + 300 * DAY);
    const b = await state.getBookkeeping(inact.id);
    assert.equal(b.blocked, undefined);
    assert.equal(b.policyAppliedAt, T0 + 300 * DAY);
    assert.ok(await exists(inact));
  });

  it('[ADSW23] a deletion guard that cannot answer holds the erasure (guard-unavailable, mailed once), the next pass goes ahead', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    let broken = true;
    setDeletionGuard('acsw-broken-guard', async (account) => {
      if (broken && account.id === u.id) throw new Error('store unreachable');
      return null;
    });
    try {
      const s = await sweepFor([u]);
      for (const d of [0, 13, 19, 20, 20.25]) await s.run(T0 + d * DAY);
      assert.ok(await exists(u), 'fails closed');
      const b = await state.getBookkeeping(u.id);
      assert.equal(b.blocked.reason, 'guard-unavailable');
      assert.equal(b.blocked.guard, 'acsw-broken-guard');
      assert.equal(s.sent.blocked.length, 1);
      broken = false;
      assert.equal((await s.run(T0 + 20.5 * DAY)).erased, 1);
    } finally {
      broken = false;
    }
  });

  it('[ADSW29] the guards run strict: one that cannot decide holds the erasure (guard-unavailable, logged, not counted as erased), the next pass retries it', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    let undecided = true;
    // Undecided only in a strict check, as the delegation guard when another core does not answer.
    setDeletionGuard('acsw-undecided-guard', async (account, options) => {
      if (undecided && account.id === u.id && options?.strict === true) return { message: 'test: another core did not answer', data: { unavailable: true, uncheckedRelationships: ['acsw-rel'] } };
      return null;
    });
    try {
      const s = await sweepFor([u]);
      for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
      const r = await s.run(T0 + 20 * DAY);
      assert.equal(r.erased, 0, 'not counted as erased');
      assert.equal(r.blocked, 1);
      assert.ok(await exists(u), 'held');
      const b = await state.getBookkeeping(u.id);
      assert.equal(b.blocked.reason, 'guard-unavailable');
      assert.equal(b.blocked.guard, 'acsw-undecided-guard');
      const held = s.lines.filter((l) => l.level === 'warn' && l.msg.includes(u.id) && l.msg.includes('deletion is refused'));
      assert.equal(held.length, 1, JSON.stringify(s.lines.slice(-3)));
      assert.ok(held[0].msg.includes('another core did not answer'), held[0].msg);
      assert.equal((await s.run(T0 + 20.25 * DAY)).erased, 0, 'still held');
      undecided = false;
      assert.equal((await s.run(T0 + 20.5 * DAY)).erased, 1, 'retried');
      assert.equal(await exists(u), false);
    } finally {
      undecided = false;
    }
  });

  it('[ADSW30] an objection that names what it objects to, with some relationships unchecked, is a deletion-guard objection', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    let objecting = true;
    setDeletionGuard('acsw-mixed-guard', async (account) => {
      if (objecting && account.id === u.id) return { message: 'test: controlled accounts without email', data: { controlledAccountsWithoutEmail: ['acsw-c'], unavailable: true, uncheckedRelationships: ['acsw-rel'] } };
      return null;
    });
    try {
      const s = await sweepFor([u]);
      for (const d of [0, 13, 19, 20]) await s.run(T0 + d * DAY);
      assert.ok(await exists(u));
      const b = await state.getBookkeeping(u.id);
      assert.equal(b.blocked.reason, 'deletion-guard');
      assert.equal(b.blocked.guard, 'acsw-mixed-guard');
    } finally {
      objecting = false;
    }
  });

  for (const [code, where] of [['ADSW24A', 'inside'], ['ADSW24B', 'after']]) {
    it(`[${code}] completing an erasure that failed ${where} the removal of the account leaves alone a new account that took the freed username`, async function () {
      const u = await freshUser();
      if (seriesConnection() != null) await writeSeries(u.username);
      await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
      const s = await sweepFor([u]);
      for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
      const fault = await injectFault(where);
      try {
        await s.run(T0 + 20 * DAY);
      } finally {
        fault.restore();
      }
      assert.equal(await exists(u), false, 'the name is free');
      // someone registers the same name and writes series
      const newcomerId = 'acswnew' + cuid().toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
      const newcomer = await getNewFixture().user(u.username, { id: newcomerId, password: PASSWORD, email: 'new-' + u.username + '@acsw.example.com' });
      const newcomerToken = cuid();
      await newcomer.session(newcomerToken);
      if (seriesConnection() != null) await writeSeries(u.username);
      await ageRecord(u);
      const r = await s.run(T0 + 20.25 * DAY);
      assert.equal(r.completed, 1, JSON.stringify(s.lines.slice(-3)));
      assert.equal(await usersRepository.getUserIdForUsername(u.username), newcomer.attrs.id, 'the newcomer keeps the name');
      assert.equal((await usersRepository.getUserById(newcomer.attrs.id))?.email, 'new-' + u.username + '@acsw.example.com');
      if (seriesConnection() != null) assert.equal(await hasSeries(u.username), true, 'the newcomer\'s series survive');
      assert.equal(await (await getErasuresLocal()).get(u.id), null);
      assert.equal(fs.existsSync(require('storage').userLocalDirectory.getPathForUser(u.id)), false);
      const session = await new Promise((resolve, reject) => storageLayer.sessions.get(newcomerToken, (err, data) => (err ? reject(err) : resolve(data))));
      assert.ok(session != null, 'the newcomer\'s session survives');
    });
  }

  it('[ADSW25] two completions of one unfinished erasure never run together; a fresh record is not taken over', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    const s = await sweepFor([u]);
    for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
    const fault = await injectFault('after');
    try {
      await s.run(T0 + 20 * DAY);
    } finally {
      fault.restore();
    }
    const erase = () => new Deletion(null, storageLayer, config).eraseAccount({ id: u.id, username: u.username });
    const fresh = await erase().then(() => null, (err) => err);
    assert.match(String(fresh?.message), /already in progress/, 'a record touched less than 15 minutes ago is running');
    await ageRecord(u);
    const outcomes = await Promise.allSettled([erase(), erase()]);
    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1, JSON.stringify(outcomes.map((o) => o.reason?.message)));
    assert.match(String(outcomes.find((o) => o.status === 'rejected').reason.message), /already in progress/);
    await assertFullyErased(u);
  });

  it('[ADSW26] a schedule armed during a dry run still gets its reminders before it is erased', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    const s = await sweepFor([u]);
    await s.run(T0);
    // the confirmation went out at T0 (first notice)
    const b0 = await state.getBookkeeping(u.id);
    await state.saveBookkeeping(u.id, b0, { ...b0, firstNoticeAt: T0 });
    await withInjectedConfig({ account: { autoDeletion: { dryRun: true } } }, async () => {
      for (const d of [13, 19]) await s.run(T0 + d * DAY);
    });
    assert.deepEqual(s.sent.reminder, [], 'logged only');
    const first = await s.run(T0 + 20 * DAY);
    assert.equal(first.erased, 0, 'not erased on the confirmation alone');
    assert.deepEqual(leadsTo(s, u.username), [1], 'the most imminent reminder goes out');
    assert.ok(await exists(u));
    await s.run(T0 + 26 * DAY);
    assert.ok(await exists(u), 'minimum notice runs from the reminder');
    assert.equal((await s.run(T0 + 27 * DAY)).erased, 1);
  });

  it('[ADSW27] a deletion the holder chose waits when self-deletion was withdrawn since; the operator preset does not', async function () {
    const chosen = await freshUser();
    const preset = await freshUser();
    await state.setSetting(chosen.id, inactivity(100), 'test');
    const s = await sweepFor([chosen, preset]);
    const presetOn = { account: { autoDeletion: { inactivity: { defaultDays: 100 } } } };
    await withInjectedConfig(presetOn, async () => {
      for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
    });
    await withInjectedConfig({ ...presetOn, 'user-account': { delete: ['adminToken'] } }, async () => {
      await s.run(T0 + 100 * DAY);
    });
    assert.ok(await exists(chosen));
    const b = await state.getBookkeeping(chosen.id);
    assert.equal(b.blocked.reason, 'self-deletion-disabled');
    assert.equal(s.sent.blocked.filter((m) => m.username === chosen.username).length, 1);
    assert.equal(await exists(preset), false, 'the operator\'s preset is the operator\'s act');
  });

  it('[ADSW20] a mail transport failure stops the mail of the pass (one summary line); a refused recipient does not', async function () {
    const users = [await freshUser(), await freshUser(), await freshUser()];
    for (const u of users) await state.setSetting(u.id, inactivity(100), 'test');
    const outcomes = [];
    const attempted = [];
    const s = await sweepFor(users, {
      sendReminder: async (account) => { attempted.push(account.username); return outcomes.shift() ?? 'sent'; }
    });
    await s.run(T0);
    outcomes.push('failed');
    let r = await s.run(T0 + 40 * DAY);
    assert.deepEqual(attempted, [users[0].username], 'no mail after the transport failed');
    assert.equal(r.mailHeld, 3);
    assert.equal(r.reminders, 0);
    assert.equal(s.lines.filter((l) => l.msg.includes('mail transport failed')).length, 1);
    for (const u of users) assert.deepEqual((await state.getBookkeeping(u.id)).reminders.sent, [], 'still due');
    attempted.length = 0;
    outcomes.push('rejected');
    r = await s.run(T0 + 40.25 * DAY);
    assert.deepEqual(attempted, users.map((u) => u.username), 'a refused recipient stops nothing');
    assert.equal(r.reminders, 2);
    assert.equal(r.reminderFailures, 1);
    assert.equal(s.lines.filter((l) => l.msg.includes('mail transport failed')).length, 1);
  });

  it('[ADSW31] a mail without a template is not a transport failure: the rest of the pass is sent, nothing recorded for it, never erased without its reminder', async function () {
    const users = [await freshUser(), await freshUser(), await freshUser()];
    for (const u of users) await state.setSetting(u.id, inactivity(100), 'test');
    const attempted = [];
    const s = await sweepFor(users, {
      sendReminder: async (account) => { attempted.push(account.username); return account.username === users[0].username ? 'no-template' : 'sent'; }
    });
    await s.run(T0);
    const r = await s.run(T0 + 40 * DAY);
    assert.deepEqual(attempted, users.map((u) => u.username), 'every reminder of the pass attempted');
    assert.equal(r.mailHeld, 0);
    assert.equal(r.mailNoTemplate, 1);
    assert.equal(r.reminders, 2);
    assert.equal(s.lines.filter((l) => l.msg.includes('mail transport failed')).length, 0);
    assert.equal(s.lines.filter((l) => l.level === 'warn' && l.msg.includes('no template for them')).length, 1);
    assert.deepEqual((await state.getBookkeeping(users[0].id)).reminders.sent, [], 'no notice recorded');
    for (const u of users.slice(1)) assert.deepEqual((await state.getBookkeeping(u.id)).reminders.sent.map((x) => x.leadDays), [60]);
    for (const d of [70, 93, 99, 100, 120]) await s.run(T0 + d * DAY);
    assert.ok(await exists(users[0]), 'no reminder ever went out: kept');
    assert.equal(await exists(users[1]), false);
  });

  it('[ADSW15] a transfer is never erased by the sweep, reported once', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY, { action: 'transfer', transfer: { email: 'b@acsw.example.com', notifyBeneficiary: 'atTrigger', fallback: 'delete' } }), 'test');
    const s = await sweepFor([u]);
    for (const d of [0, 19, 30, 31]) await s.run(T0 + d * DAY);
    assert.ok(await exists(u));
    assert.deepEqual(s.sent.reminder, []);
    assert.equal(s.lines.filter((l) => l.msg.includes('transferred')).length, 1);
  });

  it('[ADSW16] a use of the account between the evaluation and the erasure wins', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, inactivity(100), 'test');
    let race = false;
    const s = await sweepFor([u], {
      readActivity: async (account) => {
        if (race) await setLastUsed(u, u.personalAccessId, s.clock.t);
        return await getActivity(storageLayer.accesses, account, s.clock.t);
      }
    });
    for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
    race = true;
    const r = await s.run(T0 + 100 * DAY);
    assert.equal(r.erased, 0);
    assert.ok(await exists(u));
    assert.equal((await state.getBookkeeping(u.id)).deadline, T0 + 200 * DAY);
    assert.ok(s.lines.some((l) => l.msg.includes('used while being checked')));
  });

  it('[ADSW17] where the audit outlives the account, the erasure leaves an audit row', async function () {
    if (config.get('audit:active') !== true) this.skip();
    const auditStorage = require('storages').auditStorage;
    const userLocalDirectory = require('storage').userLocalDirectory;
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    const s = await sweepFor([u]);
    for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
    try {
      await withInjectedConfig({ audit: { onUserDelete: 'keep' } }, async () => {
        assert.equal((await s.run(T0 + 20 * DAY)).erased, 1);
      });
      assert.equal(await exists(u), false);
      const events = await (await auditStorage.forUser(u.id)).getEvents({ query: [], options: { limit: 1000 } });
      const row = (events ?? []).find((e) => e.content?.action === 'account.autoDeletion.erase');
      assert.ok(row != null, 'audit row of the erasure');
      assert.equal(row.createdBy, 'system');
      assert.equal(row.content.record.trigger, 'date');
      assert.equal(row.content.record.userId, u.id);
      // Mutation caught: the sweep's whole record (username included) copied to the audit.
      // (the fixture's id is its username: the id stays, the username field goes)
      assert.ok(!('username' in row.content.record), 'no username in a record that outlives the account: ' + JSON.stringify(row.content.record));
      assert.ok(s.lines.some((l) => l.msg.includes(`erasing account "${u.username}"`)), 'the operator log still names it');
    } finally {
      await auditStorage.deleteUser(u.id);
      await userLocalDirectory.deleteUserDirectory(u.id);
    }
  });

  // Mutations caught: the sweep's record waited for without a bound (the
  // erasure never starts); its late answer counted a second time.
  it('[ADSW28] the sweep\'s erasure record whose write never answers: counted as lost once past the bound, the erasure goes on', async function () {
    if (config.get('audit:active') !== true) this.skip();
    const auditStorage = require('storages').auditStorage;
    const userLocalDirectory = require('storage').userLocalDirectory;
    const audit = require('audit').default;
    const lossCounter = require('audit/src/lossCounter.ts');
    const { erasureRecordWait } = require('business/src/auth/accountAudit.ts');
    const originalForUser = auditStorage.forUser;
    const original = audit.eventForUser;
    const savedMs = erasureRecordWait.ms;
    const u = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    const s = await sweepFor([u]);
    for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
    let staging = false;
    let answerLate = null;
    auditStorage.forUser = async function (userId) {
      if (staging && userId === u.id) return { createEvent: () => new Promise((resolve, reject) => { answerLate = reject; }) };
      return await originalForUser.call(auditStorage, userId);
    };
    const stub = sinon.stub(audit, 'eventForUser').callsFake(async function (userId, event, methodId, ...rest) {
      staging = methodId === 'account.autoDeletion.erase' && userId === u.id;
      try {
        return await original.call(audit, userId, event, methodId, ...rest);
      } finally {
        staging = false;
      }
    });
    erasureRecordWait.ms = 300;
    const before = lossCounter.snapshot().lost.total;
    try {
      await withInjectedConfig({ audit: { onUserDelete: 'keep' } }, async () => {
        assert.equal((await s.run(T0 + 20 * DAY)).erased, 1);
      });
      assert.ok(answerLate != null, 'the staged write was reached');
      assert.equal(await exists(u), false);
      assert.strictEqual(lossCounter.snapshot().lost.total, before + 1, 'counted lost at the bound');
      assert.ok(s.lines.some((l) => l.level === 'error' && l.msg.includes('erasure record of account') && l.msg.includes('not written')), 'logged');
      answerLate(new Error('staged: a late failure'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(lossCounter.snapshot().lost.total, before + 1, 'the late answer is not counted again');
    } finally {
      erasureRecordWait.ms = savedMs;
      stub.restore();
      auditStorage.forUser = originalForUser;
      await auditStorage.deleteUser(u.id);
      await userLocalDirectory.deleteUserDirectory(u.id);
    }
  });

  // Mutations caught: account.deleted written before `confirm` (a withdrawn
  // erasure would leave it), the sweep's own record replaced by it, an
  // address or an access kept for a sweep erasure.
  it('[AADL6] a sweep erasure under `keep` writes account.autoDeletion.erase then account.deleted; a withdrawn one writes neither', async function () {
    if (config.get('audit:active') !== true) this.skip();
    const auditStorage = require('storages').auditStorage;
    const userLocalDirectory = require('storage').userLocalDirectory;
    const trail = async (u) => ((await (await auditStorage.forUser(u.id)).getEvents({ query: [], options: { limit: 1000 } })) ?? [])
      .filter((e) => ['account.autoDeletion.erase', 'account.deleted'].includes(e.content?.action));
    const u = await freshUser();
    const withdrawn = await freshUser();
    await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    await state.setSetting(withdrawn.id, onDate(T0 + 20 * DAY), 'test');
    const s = await sweepFor([u, withdrawn]);
    for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
    // The holder of `withdrawn` changes the schedule once its erasure is
    // recorded as in progress: the erasure's `confirm` withdraws it.
    const openRecord = Deletion.prototype.openErasureRecord;
    const stub = sinon.stub(Deletion.prototype, 'openErasureRecord').callsFake(async function (context, ...rest) {
      if (context.user.id === withdrawn.id) await state.setSetting(withdrawn.id, onDate(T0 + 400 * DAY), 'test');
      return await openRecord.call(this, context, ...rest);
    });
    try {
      await withInjectedConfig({ audit: { onUserDelete: 'keep' } }, async () => {
        assert.equal((await s.run(T0 + 20 * DAY)).erased, 1);
      });
      stub.restore();
      assert.equal(await exists(u), false);
      assert.ok(await exists(withdrawn), 'not erased');
      assert.ok(s.lines.some((l) => l.msg.includes('changed while being checked') && l.msg.includes(withdrawn.username)), JSON.stringify(s.lines));
      const rows = await trail(u);
      assert.deepEqual(rows.map((e) => e.content.action).sort(), ['account.autoDeletion.erase', 'account.deleted'], JSON.stringify(rows));
      const erase = rows.find((e) => e.content.action === 'account.autoDeletion.erase');
      const deleted = rows.find((e) => e.content.action === 'account.deleted');
      assert.ok(erase.time <= deleted.time, 'the sweep\'s record first');
      assert.equal(deleted.type, 'audit-log/account');
      assert.deepEqual(deleted.streamIds, ['action-account.deleted']);
      assert.deepEqual(deleted.content.source, { name: 'auto-deletion' });
      assert.deepEqual(deleted.content.record, { trigger: 'date' });
      assert.deepEqual(await trail(withdrawn), [], 'nothing for a withdrawn erasure');
    } finally {
      stub.restore();
      await auditStorage.deleteUser(u.id);
      await userLocalDirectory.deleteUserDirectory(u.id);
    }
  });

  it('[ADSW32] every pass logs a start line and an end line with its duration, an idle pass too', async function () {
    const plain = await freshUser();
    const s = await sweepFor([plain]);
    await s.run(T0);
    const info = s.lines.filter((l) => l.level === 'info').map((l) => l.msg);
    const start = info.findIndex((m) => /^auto-deletion sweep: pass started, 1 account\(s\) listed, full pass/.test(m));
    const end = info.findIndex((m) => /^auto-deletion sweep: pass ended in \d+ ms, 1 account\(s\) listed, 0 looked at, 1 skipped, 0 under erasure; 0 account\(s\) with a schedule, 0 reminder\(s\) sent/.test(m));
    assert.ok(start >= 0 && end > start, JSON.stringify(info));
  });

  it('[ADSW33] the schedules are read for all accounts at once: an account with nothing set is not read on its own; a setting, a row left after a cleared setting and a preset still get their look', async function () {
    const plain = await freshUser();
    const withSetting = await freshUser();
    const cleared = await freshUser();
    await state.setSetting(withSetting.id, inactivity(100), 'test');
    await state.setSetting(cleared.id, inactivity(100), 'test');
    const s = await sweepFor([plain, withSetting, cleared]);
    await s.run(T0);
    assert.ok(await state.getBookkeeping(cleared.id) != null);
    await state.setSetting(cleared.id, null, 'test');
    const uas = require('storages').userAccountStorage;
    const spy = sinon.spy(uas, 'getAccountField');
    try {
      const r = await s.run(T0 + DAY);
      assert.equal(r.accounts, 1, JSON.stringify(r));
      const readsOf = (u) => spy.getCalls().filter((c) => c.args[0] === u.id && c.args[1] === 'autoDeletion').length;
      assert.equal(readsOf(plain), 0, 'nothing set: not read on its own');
      assert.equal(readsOf(withSetting), 0, 'a schedule with nothing due before its first reminder: not read on its own (counted)');
      assert.ok(readsOf(cleared) > 0, 'a row left: looked at');
    } finally {
      spy.restore();
    }
    assert.equal(await state.getBookkeeping(cleared.id), null, 'the row left after the cleared setting goes');
    assert.ok(s.lines.some((l) => /pass ended in \d+ ms, 3 account\(s\) listed, 1 looked at, 2 skipped/.test(l.msg)), JSON.stringify(s.lines));
    await withInjectedConfig({ account: { autoDeletion: { inactivity: { defaultDays: 365 } } } }, async () => {
      await s.run(T0 + 2 * DAY);
    });
    assert.equal((await state.getBookkeeping(plain.id))?.appliedPolicy.source, 'operator', 'under a preset every account is looked at');
  });

  it('[ADSW34] a failed read of the schedules of many accounts is logged and the pass reads each account on its own', async function () {
    const u = await freshUser();
    await state.setSetting(u.id, inactivity(100), 'test');
    const s = await sweepFor([u], { loadHints: async () => { throw new Error('adsw34 read failure'); } });
    const r = await s.run(T0);
    assert.equal(r.accounts, 1);
    assert.ok(await state.getBookkeeping(u.id) != null, 'looked at all the same');
    assert.ok(s.lines.some((l) => l.level === 'warn' && l.msg.includes('could not be read at once') && l.msg.includes('adsw34 read failure')), JSON.stringify(s.lines));
  });

  /** Reads of the holder's setting of `u` (each account looked at reads it first), counted by a spy on the account storage. */
  function settingReads (spy, u) {
    return spy.getCalls().filter((c) => c.args[0] === u.id && c.args[1] === 'autoDeletion').length;
  }

  it('[ADSW35] under a preset, an account is not looked at before its first reminder and gets it at the first pass after', async function () {
    const u = await freshUser();
    await setLastUsed(u, u.personalAccessId, T0 - DAY);
    const s = await sweepFor([u]);
    const spy = sinon.spy(require('storages').userAccountStorage, 'getAccountField');
    try {
      await withInjectedConfig({ account: { autoDeletion: { inactivity: { defaultDays: 365 } } } }, async () => {
        await s.run(T0);
        assert.equal((await state.getBookkeeping(u.id)).deadline, T0 + 365 * DAY);
        spy.resetHistory();
        for (const d of [1, 100, 304.9]) {
          const r = await s.run(T0 + d * DAY);
          assert.equal(r.accounts, 1, 'still counted');
        }
        assert.equal(settingReads(spy, u), 0, 'not looked at before its first reminder');
        assert.deepEqual(s.sent.reminder, []);
        await s.run(T0 + 305.1 * DAY);
        assert.ok(settingReads(spy, u) > 0);
        assert.deepEqual(leadsTo(s, u.username), [60], 'the reminder at the first pass after its time');
      });
    } finally {
      spy.restore();
    }
  });

  it('[ADSW36] a skipped account is looked at again after a change of its setting, of the settings or of access tracking, and by a new sweep', async function () {
    const a = await freshUser();
    const b = await freshUser();
    const c = await freshUser();
    for (const u of [a, b, c]) await state.setSetting(u.id, inactivity(100), 'test');
    const s = await sweepFor([a, b, c]);
    await s.run(T0);
    const spy = sinon.spy(require('storages').userAccountStorage, 'getAccountField');
    const looked = () => {
      const out = [a, b, c].map((u) => settingReads(spy, u) > 0);
      spy.resetHistory();
      return out;
    };
    try {
      await s.run(T0 + DAY);
      assert.deepEqual(looked(), [false, false, false], 'nothing due before T0 + 40 days');
      await state.setSetting(a.id, inactivity(200), 'test');
      await s.run(T0 + 2 * DAY);
      assert.deepEqual(looked(), [true, false, false], 'the changed setting');
      assert.equal((await state.getBookkeeping(a.id)).appliedPolicy.inactivityDays, 200, 'judged on the new setting');
      await s.run(T0 + 3 * DAY);
      assert.deepEqual(looked(), [false, false, false], 'judged on its new setting, skipped again');
      await withInjectedConfig({ account: { autoDeletion: { reminders: { minNoticeDays: 8 } } } }, async () => {
        await s.run(T0 + 4 * DAY);
        assert.deepEqual(looked(), [true, true, true], 'the settings changed: a full pass');
        await s.run(T0 + 5 * DAY);
        assert.deepEqual(looked(), [false, false, false]);
      });
      await s.run(T0 + 6 * DAY);
      assert.deepEqual(looked(), [true, true, true], 'back to the previous settings: a full pass');
      await withInjectedConfig({ accessTracking: { isActive: false } }, async () => {
        await s.run(T0 + 7 * DAY);
        assert.deepEqual(looked(), [true, true, true], 'access tracking turned off: a full pass');
      });
      assert.equal((await state.getBookkeeping(c.id)).blocked?.reason, 'inactivity-unavailable');
      const fresh = await sweepFor([a]);
      await fresh.run(T0 + 8 * DAY);
      assert.deepEqual(looked(), [true, false, false], 'the first pass of a new sweep is a full one');
    } finally {
      spy.restore();
    }
  });

  it('[ADSW37] a full pass that ended with a failure, or with an account changed while it was checked, is followed by another full pass', async function () {
    const { loadAccountFacts } = require('api-server/src/methods/helpers/autoDeletion.ts');
    const ok = await freshUser();
    const bad = await freshUser();
    for (const u of [ok, bad]) await state.setSetting(u.id, inactivity(100), 'test');
    let failing = true;
    const s = await sweepFor([ok, bad], {
      loadFacts: async (account) => {
        if (failing && account.id === bad.id) throw new Error('adsw37 failure');
        return await loadAccountFacts(config, account, s.clock.t);
      }
    });
    assert.equal((await s.run(T0)).failed, 1);
    failing = false;
    const spy = sinon.spy(require('storages').userAccountStorage, 'getAccountField');
    try {
      await s.run(T0 + DAY);
      assert.ok(settingReads(spy, ok) > 0, 'the pass after a failed full pass is a full one');
      assert.ok(await state.getBookkeeping(bad.id) != null);
      spy.resetHistory();
      await s.run(T0 + 2 * DAY);
      assert.equal(settingReads(spy, ok) + settingReads(spy, bad), 0, 'then the idle rows are skipped');
    } finally {
      spy.restore();
    }
    const starts = (sw) => sw.lines.filter((l) => l.msg.startsWith('auto-deletion sweep: pass started')).map((l) => l.msg.includes('full pass'));
    assert.deepEqual(starts(s), [true, true, false]);

    // The schedule row written by someone else while the pass checked the
    // account (an administrator's reset, the holder's setting): left to the
    // next pass, which is a full one again.
    const meddled = await freshUser();
    await state.setSetting(meddled.id, inactivity(100), 'test');
    const pre = await sweepFor([meddled]);
    await pre.run(T0);
    const row = await state.getBookkeeping(meddled.id);
    await state.saveBookkeeping(meddled.id, row, null);
    let meddle = true;
    const m = await sweepFor([meddled], {
      loadFacts: async (account) => {
        if (meddle) {
          meddle = false;
          await state.saveBookkeeping(account.id, null, row);
        }
        return await loadAccountFacts(config, account, m.clock.t);
      }
    });
    const r0 = await m.run(T0);
    assert.equal(r0.failed, 0, JSON.stringify(r0));
    assert.ok(m.lines.some((l) => l.msg.includes('changed while being checked') && l.msg.includes(meddled.id)), JSON.stringify(m.lines));
    await m.run(T0 + DAY);
    await m.run(T0 + 2 * DAY);
    assert.deepEqual(starts(m), [true, true, false], 'the pass after a change while checking is a full one');
  });

  it('[ADSW38] a reminder refused for good is tried again after a wait doubling up to 7 days; a deferral keeps every pass; a change of the setting ends the wait', async function () {
    const refused = await freshUser();
    const deferred = await freshUser();
    for (const u of [refused, deferred]) await state.setSetting(u.id, inactivity(100), 'test');
    const outcomes = { [refused.username]: 'refused', [deferred.username]: 'rejected' };
    const attempts = { [refused.username]: [], [deferred.username]: [] };
    let s = null;
    s = await sweepFor([refused, deferred], {
      sendReminder: async (account) => { attempts[account.username].push((s.clock.t - T0) / DAY); return outcomes[account.username]; }
    });
    await s.run(T0);
    let held = 0;
    for (let d = 40; d <= 55; d += 0.25) held += (await s.run(T0 + d * DAY)).remindersHeldBack;
    // a 6 h interval: 12 h, 1 day, 2, 4, then 7 days (8 capped)
    assert.deepEqual(attempts[refused.username], [40, 40.5, 41.5, 43.5, 47.5, 54.5]);
    assert.equal(held, 61 - 6, 'every other pass of the period held it back');
    assert.equal(attempts[deferred.username].length, 61, 'a deferral is tried at every pass');
    const mark = (await state.getBookkeeping(refused.id)).reminders.refused;
    assert.equal(mark.count, 6);
    assert.equal(mark.retryAt, T0 + 61.5 * DAY);
    assert.ok(!JSON.stringify(mark).includes('@'), 'no address in the row');
    assert.equal(s.lines.filter((l) => l.msg.includes('refused for good') && l.msg.includes(refused.username)).length, 1, 'logged once');
    // the holder saves the setting again (the same schedule): tried at the next pass
    await state.setSetting(refused.id, inactivity(100, { updatedAt: T0 + 55 * DAY }), 'test');
    await s.run(T0 + 55.25 * DAY);
    assert.deepEqual(attempts[refused.username].slice(-1), [55.25]);
    assert.equal((await state.getBookkeeping(refused.id)).reminders.refused.count, 1, 'the count starts again');
    outcomes[refused.username] = 'sent';
    await s.run(T0 + 55.5 * DAY);
    assert.deepEqual(attempts[refused.username].slice(-1), [55.25], 'still in its first wait (12 h)');
    await s.run(T0 + 55.75 * DAY);
    assert.deepEqual(attempts[refused.username].slice(-1), [55.75]);
    const b = await state.getBookkeeping(refused.id);
    assert.equal(b.reminders.refused, undefined, 'sent: the mark goes');
    assert.deepEqual(b.reminders.sent.map((x) => x.leadDays), [60]);
  });

  // `emailHeld` is forced on facts that stay notifiable (loading the facts
  // makes such an account not notifiable): this pins how the real reminder
  // mail answers an address held at send time.
  it('[ADSW39] an address another account holds at send time is a refusal for good: the real reminder mail answers so and the sweep backs off', async function () {
    const { loadAccountFacts } = require('api-server/src/methods/helpers/autoDeletion.ts');
    const u = await freshUser();
    await state.setSetting(u.id, inactivity(100), 'test');
    const clock = { t: T0 };
    const { lines, logger } = captureLogger();
    const sweep = await createAccountAutoDeletionSweep(config, {
      listAccounts: async () => [{ id: u.id, username: u.username }],
      listPendingErasures: () => pendingOf([u]),
      now: () => clock.t,
      logger,
      loadFacts: async (account) => ({ ...(await loadAccountFacts(config, account, clock.t)), emailHeld: true })
    });
    await withInjectedConfig({ services: { email: { sendAccountDeletionReminder: true } } }, async () => {
      clock.t = T0;
      await sweep.runPass();
      clock.t = T0 + 40 * DAY;
      const r = await sweep.runPass();
      assert.equal(r.reminderFailures, 1, JSON.stringify(r));
      clock.t = T0 + 40.25 * DAY;
      assert.equal((await sweep.runPass()).remindersHeldBack, 1);
    });
    const mark = (await state.getBookkeeping(u.id)).reminders.refused;
    assert.equal(mark.count, 1);
    assert.equal(mark.retryAt, T0 + 40.5 * DAY);
    assert.ok(lines.some((l) => l.msg.includes('refused for good')), JSON.stringify(lines));
  });

  describe('[ADSWS] the real reminder mail over SMTP', function () {
    const net = require('node:net');
    let template, servers;

    before(async function () {
      template = 'adsw-smtp-' + cuid.slug().toLowerCase();
      const platformDB = require('storages').platformDB;
      await platformDB.setMailTemplate(template, 'en', 'subject', '| Reminder');
      await platformDB.setMailTemplate(template, 'en', 'html', 'p Reminder');
    });

    beforeEach(async function () {
      servers = [];
      // The in-process mail component starts with the transport each test sets.
      await require('mail').close();
    });

    afterEach(async function () {
      await require('mail').close();
      for (const server of servers) await server.close();
    });

    /**
     * A local SMTP server that answers MAIL FROM with `replies.mail` and each
     * RCPT TO with `replies.rcpt(address)`, so the failure has the shape the
     * real transport gives it. `seen` lists the commands it got.
     */
    async function smtpServer (replies) {
      const seen = { mail: 0, rcpt: [] };
      const server = net.createServer((socket) => {
        socket.setEncoding('utf8');
        socket.on('error', () => {});
        let buffer = '';
        socket.write('220 adsw.test ESMTP\r\n');
        socket.on('data', (chunk) => {
          buffer += chunk;
          let end;
          while ((end = buffer.indexOf('\r\n')) >= 0) {
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const verb = line.slice(0, 4).toUpperCase();
            if (verb === 'EHLO' || verb === 'HELO') socket.write('250 adsw.test\r\n');
            else if (verb === 'MAIL') { seen.mail++; socket.write((replies.mail ?? '250 2.1.0 Ok') + '\r\n'); } else if (verb === 'RCPT') {
              const address = (/<([^>]*)>/.exec(line) ?? [])[1] ?? '';
              seen.rcpt.push(address);
              socket.write(replies.rcpt(address) + '\r\n');
            } else if (verb === 'RSET') socket.write('250 2.0.0 Ok\r\n');
            else if (verb === 'QUIT') { socket.write('221 2.0.0 Bye\r\n'); socket.end(); } else socket.write('502 5.5.2 Error: command not recognized\r\n');
          }
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const handle = { port: server.address().port, seen, close: () => new Promise((resolve) => server.close(resolve)) };
      servers.push(handle);
      return handle;
    }

    function reminderMailConfig (server) {
      return {
        services: {
          email: {
            method: 'in-process',
            smtp: { host: '127.0.0.1', port: server.port, secure: false, ignoreTLS: true, connectionTimeout: 3000 },
            sendAccountDeletionReminder: true,
            accountDeletionReminderTemplate: template
          }
        }
      };
    }

    function realSweep (users) {
      const clock = { t: T0 };
      const { lines, logger } = captureLogger();
      return createAccountAutoDeletionSweep(config, {
        listAccounts: async () => users.map((u) => ({ id: u.id, username: u.username })),
        listPendingErasures: () => pendingOf(users),
        now: () => clock.t,
        logger
      }).then((sweep) => ({ sweep, clock, lines, run: (t) => { clock.t = t; return sweep.runPass(); } }));
    }

    const emailOf = (u) => u.username + '@acsw.example.com';

    it('[ADSW44] a 5xx recipient rejection is a refusal for good (backed off), a 4xx deferral a temporary one (retried at the next pass)', async function () {
      const rejected = await freshUser();
      const deferred = await freshUser();
      for (const u of [rejected, deferred]) await state.setSetting(u.id, inactivity(100), 'test');
      const server = await smtpServer({
        rcpt: (address) => address === emailOf(rejected)
          ? '550 5.1.1 Recipient address rejected: User unknown'
          : '450 4.7.1 Recipient address rejected: Greylisted, try again later'
      });
      const s = await realSweep([rejected, deferred]);
      await withInjectedConfig(reminderMailConfig(server), async () => {
        await s.run(T0);
        let r = await s.run(T0 + 40 * DAY);
        assert.equal(r.reminderFailures, 2, JSON.stringify(r));
        assert.equal(r.mailHeld, 0, 'a refused recipient is no transport failure: ' + JSON.stringify(r));
        assert.equal(r.remindersHeldBack, 0);
        r = await s.run(T0 + 40.25 * DAY);
        assert.equal(r.remindersHeldBack, 1, 'the refusal for good waits: ' + JSON.stringify(r));
        assert.equal(r.reminderFailures, 1, 'the deferral is tried again: ' + JSON.stringify(r));
        assert.equal(r.mailHeld, 0);
      });
      const tries = (u) => server.seen.rcpt.filter((a) => a === emailOf(u)).length;
      assert.equal(tries(rejected), 1, 'backed off: not tried at the second pass');
      assert.equal(tries(deferred), 2, 'no back-off: tried at every pass');
      const mark = (await state.getBookkeeping(rejected.id)).reminders.refused;
      assert.equal(mark.count, 1);
      assert.equal(mark.retryAt, T0 + 40.5 * DAY);
      const deferredBookkeeping = await state.getBookkeeping(deferred.id);
      assert.equal(deferredBookkeeping.reminders.refused, undefined, 'a deferral leaves no refusal mark');
      for (const u of [rejected, deferred]) assert.deepEqual((await state.getBookkeeping(u.id)).reminders.sent, [], 'still due');
      const linesOf = (u) => s.lines.filter((l) => l.level === 'warn' && l.msg.includes(u.username));
      assert.ok(linesOf(rejected).some((l) => l.msg.includes('refused for good')), JSON.stringify(s.lines));
      assert.ok(linesOf(deferred).some((l) => l.msg.includes('retried at every pass')), JSON.stringify(s.lines));
      assert.ok(!linesOf(deferred).some((l) => l.msg.includes('refused for good')), JSON.stringify(s.lines));
      assert.ok(!s.lines.some((l) => l.msg.includes('mail transport failed')), JSON.stringify(s.lines));
    });

    it('[ADSW45] an SMTP failure that is not about the recipient (MAIL FROM refused) stays a transport failure: the mail of the pass is held, no refusal mark, sent at the next pass', async function () {
      const users = [await freshUser(), await freshUser()];
      for (const u of users) await state.setSetting(u.id, inactivity(100), 'test');
      const server = await smtpServer({ mail: '550 5.7.1 Sender address rejected', rcpt: () => '250 2.1.5 Ok' });
      const s = await realSweep(users);
      await withInjectedConfig(reminderMailConfig(server), async () => {
        await s.run(T0);
        let r = await s.run(T0 + 40 * DAY);
        assert.equal(r.mailHeld, 2, 'the failed one and the one after it: ' + JSON.stringify(r));
        assert.equal(r.reminderFailures, 0, JSON.stringify(r));
        assert.equal(r.reminders, 0);
        assert.equal(server.seen.mail, 1, 'no mail after the transport failed');
        r = await s.run(T0 + 40.25 * DAY);
        assert.equal(r.remindersHeldBack, 0, 'no back-off: ' + JSON.stringify(r));
        assert.equal(server.seen.mail, 2, 'tried again at the next pass');
      });
      assert.deepEqual(server.seen.rcpt, [], 'never got to the recipient');
      for (const u of users) {
        const b = await state.getBookkeeping(u.id);
        assert.equal(b.reminders.refused, undefined, 'no refusal mark');
        assert.deepEqual(b.reminders.sent, [], 'still due');
      }
      assert.equal(s.lines.filter((l) => l.msg.includes('mail transport failed')).length, 2, 'one summary line per pass');
      assert.ok(!s.lines.some((l) => l.level === 'warn' && l.msg.includes('refused')), JSON.stringify(s.lines));
    });
  });

  it('[ADSW40] on passes that are not full: a suspended account is erased at the end of its grace, a guard-blocked one is asked again, a reset by the administrator is judged on its new schedule', async function () {
    const { resetAutoDeletion } = require('api-server/src/methods/helpers/autoDeletionAdminReset.ts');
    const suspended = await freshUser();
    const held = await freshUser();
    for (const u of [suspended, held]) await state.setSetting(u.id, inactivity(100), 'test');
    const s = await sweepFor([suspended, held], { sendSuspended: async () => 'sent' });
    guarded.add(held.id);
    try {
      await withInjectedConfig({ account: { autoDeletion: { suspension: { graceDays: 30 } } } }, async () => {
        for (const d of [0, 40, 70, 93, 99]) await s.run(T0 + d * DAY);
        const r = await s.run(T0 + 100 * DAY);
        assert.equal(r.suspended, 1, JSON.stringify(r));
        assert.equal(r.blocked, 1, JSON.stringify(r));
        assert.equal((await state.getBookkeeping(held.id)).blocked?.reason, 'deletion-guard');
        assert.equal((await s.run(T0 + 101 * DAY)).blocked, 0, 'held, asked again, not newly blocked');
        guarded.delete(held.id);
        assert.equal((await s.run(T0 + 102 * DAY)).suspended, 1, 'the guard asked again lets go: suspended');
        await s.run(T0 + 129.75 * DAY);
        assert.ok(await exists(suspended), 'not before the end of its grace');
        assert.equal((await s.run(T0 + 130 * DAY)).erased, 1);
        assert.equal(await exists(suspended), false);
      });
    } finally {
      guarded.delete(held.id);
    }
    const starts = s.lines.filter((l) => l.msg.startsWith('auto-deletion sweep: pass started')).map((l) => l.msg.includes('full pass'));
    assert.deepEqual(starts, [true, ...starts.slice(1).map(() => false)], 'only the first pass is a full one');

    // A reset restarts the clock from now (the real time, close to T0 here):
    // the next pass reads the new row, nothing is due before its first reminder.
    const reset = await freshUser();
    await state.setSetting(reset.id, inactivity(100), 'test');
    const s2 = await sweepFor([reset]);
    await s2.run(T0);
    // A schedule started 95 days ago: its deadline in 5 days.
    const b0 = await state.getBookkeeping(reset.id);
    const early = T0 + 5 * DAY;
    await state.saveBookkeeping(reset.id, b0, { ...b0, policyAppliedAt: T0 - 95 * DAY, deadline: early, deleteAt: early, reminders: { deadlineDay: Math.floor(early / DAY), sent: [] } });
    const res = await resetAutoDeletion(config, {}, { username: reset.username, reason: 'adsw40 support call' });
    assert.equal(res.result.cleared, true, JSON.stringify(res));
    const restarted = (await state.getBookkeeping(reset.id)).deadline;
    assert.ok(restarted >= T0 + 100 * DAY, 'restarted from now: ' + restarted);
    const spy = sinon.spy(require('storages').userAccountStorage, 'getAccountField');
    try {
      await s2.run(T0 + 8 * DAY);
      assert.equal(settingReads(spy, reset), 0, 'nothing due before the new first reminder: skipped');
      assert.ok(await exists(reset), 'not erased at the former deadline');
      await s2.run(restarted - 60 * DAY + 3600);
      assert.ok(settingReads(spy, reset) > 0);
    } finally {
      spy.restore();
    }
    assert.deepEqual(leadsTo(s2, reset.username).slice(-1), [60], 'the reminders start again with the new schedule');
  });

  it('[ADSW41] a reminder held back after a refusal for good is tried at the next pass after a use of the account or a change of its address, the count starting again', async function () {
    const { loadAccountFacts } = require('api-server/src/methods/helpers/autoDeletion.ts');
    const used = await freshUser();
    const moved = await freshUser();
    for (const u of [used, moved]) await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
    const attempts = { [used.username]: [], [moved.username]: [] };
    const newAddress = new Set();
    let s = null;
    s = await sweepFor([used, moved], {
      sendReminder: async (account) => { attempts[account.username].push((s.clock.t - T0) / DAY); return 'refused'; },
      loadFacts: async (account) => {
        const facts = await loadAccountFacts(config, account, s.clock.t);
        return newAddress.has(account.id) ? { ...facts, email: 'adsw41-new@acsw.example.com' } : facts;
      }
    });
    for (const d of [0, 13, 13.25, 13.5, 13.75]) await s.run(T0 + d * DAY);
    for (const u of [used, moved]) {
      assert.deepEqual(attempts[u.username], [13, 13.5], u.username + ': 12 h, then a day');
      assert.equal((await state.getBookkeeping(u.id)).reminders.refused.count, 2);
    }
    // A date schedule: use of the account does not move its deadline.
    await setLastUsed(used, used.personalAccessId, T0 + 13.8 * DAY);
    newAddress.add(moved.id);
    await s.run(T0 + 14 * DAY);
    for (const u of [used, moved]) {
      assert.deepEqual(attempts[u.username], [13, 13.5, 14], u.username + ': tried at once');
      assert.equal((await state.getBookkeeping(u.id)).reminders.refused.count, 1, u.username + ': the count starts again');
    }
  });

  it('[ADSW42] reminders refused for good never delay the erasure: erased at its deadline, as an account whose reminders all went out', async function () {
    const refused = await freshUser();
    const control = await freshUser();
    for (const u of [refused, control]) await state.setSetting(u.id, inactivity(100), 'test');
    let s = null;
    s = await sweepFor([refused, control], {
      sendReminder: async (account, facts, notice) => {
        s.sent.reminder.push({ username: account.username, leadDays: notice.leadDays, at: notice.now });
        return account.id === refused.id && notice.leadDays !== 60 ? 'refused' : 'sent';
      }
    });
    for (const d of [0, 40, 70, 70.25, 70.5, 93, 93.5, 99, 99.5, 99.75]) await s.run(T0 + d * DAY);
    assert.deepEqual(leadsTo(s, control.username), [60, 30, 7, 1]);
    const mark = (await state.getBookkeeping(refused.id)).reminders.refused;
    assert.ok(mark != null && mark.retryAt > T0 + 100 * DAY, 'its back-off runs past the deadline: ' + JSON.stringify(mark));
    for (const u of [refused, control]) assert.ok(await exists(u), 'not before the deadline');
    const r = await s.run(T0 + 100 * DAY);
    assert.equal(r.erased, 2, JSON.stringify(r));
    for (const u of [refused, control]) assert.equal(await exists(u), false);
  });

  it('[ADSW43] the schedules are read a chunk at a time: every account of every chunk gets its look', async function () {
    const users = [];
    for (let i = 0; i < 5; i++) users.push(await freshUser());
    for (const i of [1, 4]) await state.setSetting(users[i].id, inactivity(100), 'test');
    const chunks = [];
    const s = await sweepFor(users, { hintsPerRead: 2, loadHints: async (ids) => { chunks.push(ids.length); return await state.loadHints(ids); } });
    const r = await s.run(T0);
    assert.deepEqual(chunks, [2, 2, 1]);
    assert.equal(r.accounts, 2, JSON.stringify(r));
    for (const i of [1, 4]) assert.ok(await state.getBookkeeping(users[i].id) != null, 'account ' + i);
    assert.ok(s.lines.some((l) => /5 account\(s\) listed, 2 looked at, 3 skipped, 0 under erasure;/.test(l.msg)), JSON.stringify(s.lines));
  });

  it('[ADSW18] the sweep runs in the worker the master designates for the background loops', function () {
    assert.equal(isDesignatedLoopWorker({ PRYV_CMC_LOOP_WORKER: '1' }), true);
    assert.equal(isDesignatedLoopWorker({ PRYV_CMC_LOOP_WORKER: '0' }), false);
  });

  describe('[ACRM] reminder and blocked mails', function () {
    const nock = require('nock');
    const { useNock } = require('test-helpers/src/nockScope.ts');
    useNock();
    const MANDRILL = 'https://mandrillapp.local';
    const MANDRILL_PATH = '/api/1.0/messages/send-template.json';
    const MAIL_ON = {
      services: { email: { sendAccountDeletionScheduled: true, sendAccountDeletionReminder: true, sendAccountDeletionBlocked: true } },
      service: { account: 'https://account.acsw.example.com/' }
    };

    afterEach(function () {
      nock.cleanAll();
    });

    function capture () {
      const captured = [];
      nock(MANDRILL).post(MANDRILL_PATH).times(20).reply(200, (uri, body) => { captured.push(body); return {}; });
      return captured;
    }

    const varsOf = (mail) => Object.fromEntries(mail.message.global_merge_vars.map((x) => [x.name, x.content]));

    /** The sweep with its real mailer, over `users`. */
    async function realMailSweep (users) {
      const clock = { t: T0 };
      const { lines, logger } = captureLogger();
      const sweep = await createAccountAutoDeletionSweep(config, {
        listAccounts: async () => users.map((u) => ({ id: u.id, username: u.username })),
        listPendingErasures: () => pendingOf(users),
        now: () => clock.t,
        logger
      });
      return { clock, lines, run: async (t) => { clock.t = t; return await sweep.runPass(); } };
    }

    it('[ACRM1] a reminder goes out with the schedule\'s variables, once', async function () {
      await withInjectedConfig(MAIL_ON, async () => {
        const u = await freshUser();
        const preset = await freshUser();
        await state.setSetting(u.id, inactivity(100), 'test');
        const s = await realMailSweep([u, preset]);
        await withInjectedConfig({ account: { autoDeletion: { inactivity: { defaultDays: 365 } } } }, async () => {
          await s.run(T0);
          const captured = capture();
          await s.run(T0 + 40 * DAY);
          await s.run(T0 + 40.25 * DAY);
          assert.equal(captured.length, 1, 'once');
          const mail = captured[0];
          assert.equal(mail.template_name, 'account-deletion-reminder');
          assert.equal(mail.message.to[0].email, u.username + '@acsw.example.com');
          const vars = varsOf(mail);
          assert.equal(vars.USERNAME, u.username);
          assert.equal(vars.DAYS_LEFT, '60');
          assert.equal(vars.TRIGGER, 'inactivity');
          assert.equal(vars.TRIGGER_INACTIVITY, 'true');
          assert.equal(vars.INACTIVITY_DAYS, '100');
          assert.equal(vars.ACTION, 'delete');
          assert.equal(vars.POLICY_OPERATOR, '');
          assert.ok(vars.DEADLINE.length > 0);
          assert.equal(vars.ACCOUNT_APP_URL, 'https://account.acsw.example.com/');
          assert.equal(vars.EXPORT_URL, 'https://account.acsw.example.com/account/data');
          const b = await state.getBookkeeping(u.id);
          assert.deepEqual(b.reminders.sent.map((x) => x.leadDays), [60]);
          nock.cleanAll();
          const presetMails = capture();
          await s.run(T0 + 305 * DAY);
          const vp = varsOf(presetMails.find((m) => m.message.to[0].email.startsWith(preset.username)));
          assert.equal(vp.POLICY_OPERATOR, 'true');
          assert.equal(vp.INACTIVITY_DAYS, '365');
        });
      });
    });

    it('[ACRM2] a schedule with no reminder of its own: the confirmation is the first notice, a date two weeks out is erased on the day', async function () {
      // reminders 60 and 30 days ahead only: none applies to a date 15 days out
      await withInjectedConfig({ ...MAIL_ON, account: { autoDeletion: { reminders: { leadDays: [60, 30] } } } }, async () => {
        const confirmed = await freshUser();
        const unconfirmed = await freshUser();
        const date = new Date((T0 + 15 * DAY) * 1000).toISOString();
        capture();
        const res = await coreRequest.put(`/${confirmed.username}/account/auto-deletion`).set('Authorization', confirmed.token).send({ mode: 'date', date, password: PASSWORD });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(typeof (await state.getBookkeeping(confirmed.id)).firstNoticeAt, 'number');
        await withInjectedConfig({ services: { email: { sendAccountDeletionScheduled: false } } }, async () => {
          const res2 = await coreRequest.put(`/${unconfirmed.username}/account/auto-deletion`).set('Authorization', unconfirmed.token).send({ mode: 'date', date, password: PASSWORD });
          assert.equal(res2.status, 200, JSON.stringify(res2.body));
        });
        assert.equal((await state.getBookkeeping(unconfirmed.id)).firstNoticeAt, undefined);
        const s = await realMailSweep([confirmed, unconfirmed]);
        const at = Date.parse(date) / 1000;
        await s.run(at);
        assert.equal(await exists(confirmed), false, 'erased on the day');
        assert.ok(await exists(unconfirmed), 'no notice at all: kept');
        assert.equal((await state.getBookkeeping(unconfirmed.id)).deadlineReason, 'minimum-notice');
        await s.run(at + 30 * DAY);
        assert.ok(await exists(unconfirmed), 'never erased without a notice');
      });
    });

    it('[ACRM3] a transport failure ends the mail of the pass: one attempt, one summary line, nothing recorded, all sent at a later pass', async function () {
      await withInjectedConfig(MAIL_ON, async () => {
        const users = [await freshUser(), await freshUser()];
        for (const u of users) await state.setSetting(u.id, inactivity(100), 'test');
        const s = await realMailSweep(users);
        await s.run(T0);
        let attempts = 0;
        nock(MANDRILL).post(MANDRILL_PATH).times(5).reply(500, () => { attempts++; return {}; });
        const r = await s.run(T0 + 40 * DAY);
        assert.equal(attempts, 1, 'one attempt');
        assert.equal(r.mailHeld, 2);
        assert.equal(s.lines.filter((l) => l.msg.includes('mail transport failed')).length, 1);
        for (const u of users) assert.deepEqual((await state.getBookkeeping(u.id)).reminders.sent, []);
        nock.cleanAll();
        const captured = capture();
        await s.run(T0 + 40.25 * DAY);
        assert.equal(captured.length, 2);
        for (const u of users) assert.deepEqual((await state.getBookkeeping(u.id)).reminders.sent.map((x) => x.leadDays), [60]);
      });
    });

    it('[ACRM4] a blocked erasure is mailed once with its own template', async function () {
      await withInjectedConfig(MAIL_ON, async () => {
        const u = await freshUser();
        await state.setSetting(u.id, onDate(T0 + 20 * DAY), 'test');
        const s = await realMailSweep([u]);
        guarded.add(u.id);
        try {
          capture();
          for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
          nock.cleanAll();
          const captured = capture();
          await s.run(T0 + 20 * DAY);
          await s.run(T0 + 21 * DAY);
          const blocked = captured.filter((m) => m.template_name === 'account-deletion-blocked');
          assert.equal(blocked.length, 1);
          const vars = varsOf(blocked[0]);
          assert.equal(vars.USERNAME, u.username);
          assert.equal(vars.TRIGGER, 'date');
          assert.ok(vars.DEADLINE.length > 0);
        } finally {
          guarded.delete(u.id);
        }
      });
    });

    it('[ACRM5] reminders switched off: nothing is sent and the account is not erased', async function () {
      await withInjectedConfig({ ...MAIL_ON, services: { email: { sendAccountDeletionReminder: false } } }, async () => {
        const u = await freshUser();
        await state.setSetting(u.id, inactivity(100), 'test');
        const s = await realMailSweep([u]);
        const captured = capture();
        await s.run(T0);
        const r = await s.run(T0 + 40 * DAY);
        assert.equal(r.remindersOff, 1);
        await s.run(T0 + 200 * DAY);
        assert.equal(captured.length, 0);
        assert.ok(await exists(u), 'no notice, no erasure');
      });
    });

    it('[ACRM6] a reminder is copied once to the other proved addresses only, and not while the primary\'s does not go out', async function () {
      const container = require('business/src/emails/container.ts');
      const addAddress = async (u, value, status, verificationMethod) => {
        await container.ensureContainerStream(u.id);
        await container.createEmailEvent(u.id, { value, primary: false, status, verifiedAt: verificationMethod != null ? T0 : null, verificationMethod });
      };
      await withInjectedConfig(MAIL_ON, async () => {
        const u = await freshUser();
        const other = await freshUser();
        const primary = u.username + '@acsw.example.com';
        const proved = u.username + '.second@acsw.example.com';
        await addAddress(u, proved, 'verified', 'email-link');
        await addAddress(u, u.username + '.pending@acsw.example.com', 'pending', null);
        const byOperator = u.username + '.operator@acsw.example.com';
        await addAddress(u, byOperator, 'verified', 'operator');
        await addAddress(u, u.username + '.asserted@acsw.example.com', 'verified', 'legacy');
        await addAddress(u, u.username + '.no-method@acsw.example.com', 'verified', null);
        await addAddress(u, primary.toUpperCase(), 'verified', 'email-code');
        await addAddress(u, other.username + '@acsw.example.com', 'verified', 'email-link');
        await state.setSetting(u.id, inactivity(100), 'test');
        const s = await realMailSweep([u]);
        await s.run(T0);
        let attempts = 0;
        nock(MANDRILL).post(MANDRILL_PATH).times(5).reply(500, () => { attempts++; return {}; });
        await s.run(T0 + 40 * DAY);
        assert.equal(attempts, 1, 'the primary\'s reminder failed: no copy');
        nock.cleanAll();
        const captured = capture();
        await s.run(T0 + 40.25 * DAY);
        await s.run(T0 + 40.5 * DAY);
        const to = captured.map((m) => m.message.to[0].email);
        assert.equal(to[0], primary, 'the primary first');
        assert.deepEqual(to.slice(1).sort(), [proved, byOperator].sort());
        for (const copy of captured.slice(1)) {
          assert.equal(copy.template_name, 'account-deletion-reminder');
          assert.deepEqual(varsOf(copy), varsOf(captured[0]), 'the same reminder');
        }
        assert.deepEqual((await state.getBookkeeping(u.id)).reminders.sent.map((x) => x.leadDays), [60]);
        // An excluded address (any case) is never copied (the held check comes at the send).
        const { reminderCopyAddresses } = require('api-server/src/methods/helpers/autoDeletion.ts');
        const listed = await reminderCopyAddresses(u.id, primary, [proved.toUpperCase(), null]);
        assert.deepEqual(listed.sort(), [byOperator, other.username + '@acsw.example.com'].sort());
      });
    });

    it('[ACRM7] in-process, a reminder template missing on this core: every reminder of the pass is tried, none recorded, no transport failure; sent once the template is there', async function () {
      const mail = require('mail');
      const missing = 'acrm-missing-' + cuid.slug().toLowerCase();
      const rows = [];
      await mail.close();
      // Pre-initialised: the sends use this set, which has nothing for `missing`
      // (a name no shipped template stands for).
      await mail.init({ getAllMailTemplates: async () => rows, smtp: { jsonTransport: true }, defaultLang: 'en', rules: () => ({ defaultLang: 'en' }) });
      try {
        await withInjectedConfig({
          services: { email: { method: 'in-process', smtp: { host: 'smtp.acrm.invalid' }, sendAccountDeletionReminder: true, accountDeletionReminderTemplate: missing } }
        }, async () => {
          const users = [await freshUser(), await freshUser()];
          for (const u of users) await state.setSetting(u.id, inactivity(100), 'test');
          const s = await realMailSweep(users);
          await s.run(T0);
          const r = await s.run(T0 + 40 * DAY);
          assert.equal(r.mailHeld, 0, 'not a transport failure');
          assert.equal(r.mailNoTemplate, 2, 'both reminders tried');
          assert.equal(r.reminders, 0);
          assert.equal(s.lines.filter((l) => l.msg.includes('mail transport failed')).length, 0);
          for (const u of users) assert.deepEqual((await state.getBookkeeping(u.id)).reminders.sent, [], 'no notice recorded');
          rows.push({ type: missing, lang: 'en', part: 'subject', pug: '| Reminder' }, { type: missing, lang: 'en', part: 'html', pug: 'p #{USERNAME} #{DEADLINE}' });
          await mail.refresh();
          const again = await s.run(T0 + 40.25 * DAY);
          assert.equal(again.reminders, 2);
          assert.equal(again.mailNoTemplate, 0);
          for (const u of users) assert.deepEqual((await state.getBookkeeping(u.id)).reminders.sent.map((x) => x.leadDays), [60]);
        });
      } finally {
        await mail.close();
      }
    });
  });
});
