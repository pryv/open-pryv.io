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
const { uniqueName } = require('test-helpers/src/uniqueName.ts');

/**
 * [KRLS] after a change of the key root, the sweep mails once more the
 * beneficiary mail whose links were made under another link key (the claim
 * mail of an open or claimed transfer, the notice at setup of a named one):
 * once, without moving the re-sends of day 30 and 60 nor the window; not from
 * a core whose link key comes from the root; tried again a day later when the
 * mail is refused; reported per core in the platform store and shown by
 * `bin/keys.js change-root status`.
 *
 * The sweep runs with a fake clock and a captured transfer mailer.
 */

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const timestamp = require('unix-timestamp');
const { getConfig } = require('@pryv/boiler');
const { createAutoDeletionState } = require('business/src/autoDeletion/state.ts');
const { createAccountAutoDeletionSweep } = require('api-server/src/methods/helpers/autoDeletionSweep.ts');
const { transferLinkKeyId } = require('api-server/src/methods/helpers/autoDeletionPolicy.ts');
const { keyRootAtBoot, KEY_ROOT_CHECK_ROW, transferLinksRowKey, parseTransferLinksRow } = require('business/src/keys/keyRootGuard.ts');
const { keyRootCheck, readKeyRoot, forgetRecordedKeyRootsForTests } = require('business/src/keys/keyRoot.ts');
const { pinSettings } = require('business/src/keys/keyStatus.ts');
const { withInjectedConfig, injectTestConfigSnapshot, childStorageEngineEnv } = require('test-helpers');

/* global initTests, initCore, getNewFixture, assert, cuid */

const DAY = 24 * 60 * 60;
const REPO_ROOT = path.resolve(__dirname, '../../../');
const ACCOUNT_APP = 'https://account.krls.example.com/';
const BASE_CONFIG = {
  'user-account': { delete: ['adminToken', 'personalToken'] },
  service: { account: ACCOUNT_APP },
  services: {
    email: {
      sendAccountDeletionScheduled: false,
      sendAccountDeletionReminder: false,
      sendAccountDeletionBlocked: false,
      sendAccountTransferNamed: true,
      sendAccountTransferClaim: true,
      sendAccountTransferStarted: false,
      sendAccountTransferCancelled: false,
      sendAccountTransferLapsed: false,
      sendAccountTransferCompleted: false
    }
  }
};

describe('[KRLS] transfer links mailed again after a change of the key root', function () {
  this.timeout(60000);

  let config, state, restoreBase, T0;

  before(async function () {
    await initTests();
    await initCore();
    config = await getConfig();
    state = createAutoDeletionState(require('storages').userAccountStorage);
    restoreBase = injectTestConfigSnapshot(BASE_CONFIG);
  });

  after(function () {
    restoreBase();
    forgetRecordedKeyRootsForTests();
  });

  beforeEach(function () {
    T0 = Math.floor(timestamp.now());
  });

  async function freshUser () {
    const username = uniqueName('krls', 20);
    const fu = await getNewFixture().user(username, { password: 'krls-password-123', language: 'en', email: username + '@krls.example.com' });
    await fu.access({ type: 'personal', token: cuid() });
    return { username, id: fu.attrs.id };
  }

  /** A date transfer due on day 20 (no mail, no password). */
  async function armTransfer (u, extra = {}) {
    await state.setSetting(u.id, { mode: 'date', date: T0 + 20 * DAY, action: 'transfer', transfer: { email: 'b@krls.example.com', notifyBeneficiary: 'atTrigger', fallback: 'keep', ...extra }, updatedAt: T0 }, 'test');
  }

  /**
   * A sweep over `users` with a fake clock and a captured mailer. `renewal`:
   * what `linkRenewal` answers (undefined: the real one, from the platform row).
   */
  async function sweepFor (users, { renewal, outcome = () => 'sent', ...overrides } = {}) {
    const clock = { t: T0 };
    const sent = [];
    const reports = [];
    const lines = [];
    const logger = {};
    for (const level of ['info', 'warn', 'error']) logger[level] = (msg) => lines.push({ level, msg });
    const sweep = await createAccountAutoDeletionSweep(config, {
      listAccounts: async () => users.map((u) => ({ id: u.id, username: u.username })),
      listPendingErasures: async () => [],
      now: () => clock.t,
      logger,
      sendReminder: async () => 'sent',
      sendBlocked: async () => 'sent',
      sendTransferMail: async (account, facts, notice) => {
        const out = outcome(notice);
        sent.push({ kind: notice.kind, to: notice.to, at: notice.now, status: notice.record.status, outcome: out });
        return out;
      },
      delegationOf: async () => 'invite',
      withdrawInvite: async () => {},
      ...(renewal !== undefined ? { linkRenewal: async () => renewal.value, reportLinkRenewal: async (r) => { reports.push(r); } } : {}),
      ...overrides
    });
    return { sweep, clock, sent, reports, lines, run: async (t) => { if (t != null) clock.t = t; return await sweep.runPass(); } };
  }

  const claims = (s) => s.sent.filter((m) => m.kind === 'claim' && m.to === 'beneficiary' && m.outcome === 'sent');

  /** `bin/keys.js change-root status`, as JSON and as text. */
  function statusOf (coreId) {
    const run = (extra) => spawnSync('node', [path.join(REPO_ROOT, 'bin', 'keys.js'), 'change-root', 'status', ...extra], {
      cwd: REPO_ROOT, env: { ...process.env, ...childStorageEngineEnv(), core__id: coreId }, encoding: 'utf8', timeout: 600000
    });
    const json = run(['--json']);
    assert.equal(json.status, 0, json.stdout + json.stderr);
    const text = run([]);
    assert.equal(text.status, 0, text.stdout + text.stderr);
    return { json: JSON.parse(json.stdout), text: text.stdout };
  }

  /** Opens the claim window on day 21 (the first claim mail goes out). */
  async function openWindow (u, s) {
    await armTransfer(u);
    for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
    assert.equal((await s.run(T0 + 21 * DAY)).transfersOpened, 1);
  }

  it('[KRLS1] a claim mail made under another key (or before the key id was kept) is sent once more, the re-sends of day 30 and 60 and the window unchanged; a mail under the key in effect is not', async function () {
    const u = await freshUser();
    const renewal = { value: null };
    const s = await sweepFor([u], { renewal });
    await openWindow(u, s);
    const opened = await state.getTransfer(u.id);
    assert.equal(opened.claimMailKeyId, transferLinkKeyId(config), 'the first claim mail records its link key id');
    assert.equal(claims(s).length, 1);
    // a change declared: the mail was made under the key in effect, nothing to do
    renewal.value = { renews: true };
    const quiet = await s.run(T0 + 22 * DAY);
    assert.deepEqual([quiet.linksRenewed, quiet.linksWaiting, claims(s).length], [0, 0, 1]);
    assert.deepEqual(s.reports.at(-1), { waiting: 0, renewed: 0, renews: true, at: T0 + 22 * DAY });
    // a record written before the key id was kept
    const { claimMailKeyId: _id, ...legacy } = await state.getTransfer(u.id);
    await state.saveTransfer(u.id, legacy);
    const renewed = await s.run(T0 + 25 * DAY);
    assert.deepEqual([renewed.linksRenewed, renewed.linksWaiting], [1, 0]);
    assert.equal(claims(s).length, 2, 'sent once more');
    assert.equal(s.sent.at(-1).status, 'open');
    const record = await state.getTransfer(u.id);
    assert.equal(record.claimMailKeyId, transferLinkKeyId(config));
    assert.deepEqual(record.linkRenewal, { keyId: transferLinkKeyId(config), at: T0 + 25 * DAY, doneAt: T0 + 25 * DAY });
    assert.deepEqual(record.claimMailsSent, opened.claimMailsSent, 'not counted as a claim mail');
    assert.deepEqual([record.endsAt, record.claimSalt, record.openedAt], [opened.endsAt, opened.claimSalt, opened.openedAt], 'the window and the link are the same');
    assert.deepEqual(s.reports.at(-1), { waiting: 0, renewed: 1, renews: true, at: T0 + 25 * DAY });
    // once: a later pass sends nothing more
    await s.run(T0 + 26 * DAY);
    assert.equal(claims(s).length, 2);
    // the re-send of day 30 still goes out; on a record made under another key it renews the links by itself: one mail
    const { claimMailKeyId: _id2, linkRenewal: _mark, ...legacyAgain } = await state.getTransfer(u.id);
    await state.saveTransfer(u.id, legacyAgain);
    const resent = await s.run(T0 + 51 * DAY);
    assert.equal(claims(s).length, 3, 're-sent at +30 days, and only that mail');
    assert.deepEqual([resent.linksRenewed, resent.linksWaiting, resent.unprocessed], [0, 0, 0]);
    const afterResend = await state.getTransfer(u.id);
    assert.equal(afterResend.claimMailsSent.length, 2);
    assert.equal(afterResend.claimMailKeyId, transferLinkKeyId(config), 'the re-send records the key in effect');
    assert.equal(afterResend.linkRenewal, undefined, 'no renewal mark: the claim mail was the renewal');
    await s.run(T0 + 52 * DAY);
    assert.equal(claims(s).length, 3);
    // a second sweep (another process, a later start) finds nothing to do
    const other = await sweepFor([u], { renewal: { value: { renews: true } } });
    const again = await other.run(T0 + 53 * DAY);
    assert.deepEqual([again.linksRenewed, claims(other).length], [0, 0]);
  });

  it('[KRLS2] a core whose link key comes from the root sends nothing again, reports every transfer holding a live link as waiting (also one mailed under the key in effect there) and says why', async function () {
    const u = await freshUser();
    const renewal = { value: null };
    const s = await sweepFor([u], { renewal });
    await openWindow(u, s);
    // the claim mail made under the key in effect there, which comes from the root: its links die with that root
    renewal.value = { renews: false };
    const live = await s.run(T0 + 24 * DAY);
    assert.deepEqual([live.linksRenewed, live.linksWaiting, claims(s).length], [0, 1, 1], 'never 0 waiting on such a core');
    assert.deepEqual(s.reports.at(-1), { waiting: 1, renewed: 0, renews: false, at: T0 + 24 * DAY });
    renewal.value = null;
    const { claimMailKeyId: _id, ...legacy } = await state.getTransfer(u.id);
    await state.saveTransfer(u.id, legacy);
    renewal.value = { renews: false };
    const r = await s.run(T0 + 25 * DAY);
    assert.deepEqual([r.linksRenewed, r.linksWaiting, claims(s).length], [0, 1, 1]);
    assert.deepEqual(await state.getTransfer(u.id), legacy, 'nothing marked');
    assert.deepEqual(s.reports.at(-1), { waiting: 1, renewed: 0, renews: false, at: T0 + 25 * DAY });
    assert.ok(s.lines.some((l) => l.level === 'warn' && l.msg.includes('account.autoDeletion.transfer.identitySecretsKey is not set')), JSON.stringify(s.lines));
    // the feature off: no transfer runs, none waits
    await withInjectedConfig({ account: { autoDeletion: { enabled: false } } }, async () => {
      await s.run(T0 + 26 * DAY);
    });
    assert.deepEqual(s.reports.at(-1), { waiting: 0, renewed: 0, renews: false, off: true, at: T0 + 26 * DAY });
  });

  it('[KRLS3] a mail refused: marked, waiting, not tried again the same day, sent once a day later; the transport down unmarks it, tried at the next pass', async function () {
    const u = await freshUser();
    const renewal = { value: null };
    const answer = { claim: 'sent' };
    const s = await sweepFor([u], { renewal, outcome: (n) => answer[n.kind] ?? 'sent' });
    await openWindow(u, s);
    const { claimMailKeyId: _id, ...legacy } = await state.getTransfer(u.id);
    await state.saveTransfer(u.id, legacy);
    renewal.value = { renews: true };
    answer.claim = 'rejected';
    const tries = () => s.sent.filter((m) => m.kind === 'claim').length;
    const before = tries();
    const refused = await s.run(T0 + 25 * DAY);
    assert.deepEqual([refused.linksRenewed, refused.linksWaiting, tries()], [0, 1, before + 1]);
    const marked = await state.getTransfer(u.id);
    assert.deepEqual(marked.linkRenewal, { keyId: transferLinkKeyId(config), at: T0 + 25 * DAY });
    assert.equal(marked.claimMailKeyId, undefined);
    assert.equal((await s.run(T0 + 25 * DAY + 3600)).linksWaiting, 1);
    assert.equal(tries(), before + 1, 'not tried again within the day');
    // the transport down: nothing went out, the mark is taken back (the earlier one stays), tried at the next pass
    answer.claim = 'failed';
    const down = await s.run(T0 + 26 * DAY + 60);
    assert.deepEqual([down.linksWaiting, down.linksRenewed], [1, 0]);
    assert.deepEqual((await state.getTransfer(u.id)).linkRenewal, { keyId: transferLinkKeyId(config), at: T0 + 25 * DAY });
    const triesDown = tries();
    await s.run(T0 + 26 * DAY + 120);
    assert.equal(tries(), triesDown + 1, 'tried again at the next pass');
    answer.claim = 'sent';
    const done = await s.run(T0 + 28 * DAY);
    assert.deepEqual([done.linksRenewed, done.linksWaiting], [1, 0]);
    assert.equal((await state.getTransfer(u.id)).claimMailKeyId, transferLinkKeyId(config));
    await s.run(T0 + 29 * DAY);
    assert.equal(claims(s).length, 2, 'the first claim mail and the one sent again, once');
  });

  it('[KRLS4] a named transfer gets its notice at setup again (the decline link), a claimed one its claim mail; once each', async function () {
    const renewal = { value: { renews: true } };
    // named: the notice at setup went out before the key id was kept
    const n = await freshUser();
    await armTransfer(n, { notifyBeneficiary: 'atSetup' });
    await state.saveTransfer(n.id, { email: 'b@krls.example.com', status: 'named', createdAt: T0, declineSalt: 'krls-decline', namedAt: T0 });
    // claimed: bound to a claimant, its invite out, the claim mail made under another key
    const c = await freshUser();
    await armTransfer(c);
    await state.saveTransfer(c.id, {
      email: 'b@krls.example.com',
      status: 'claimed',
      createdAt: T0,
      declineSalt: 'krls-d2',
      openedAt: T0,
      endsAt: T0 + 90 * DAY,
      claimSalt: 'krls-c2',
      claimMailsSent: [T0],
      claimMailKeyId: 'not-the-key-0000',
      ownerToldAt: T0,
      claimedBy: { username: 'krls-claimant', relId: 'rel-1', at: T0 }
    });
    const s = await sweepFor([n, c], { renewal });
    const r = await s.run(T0 + DAY);
    assert.equal(r.linksRenewed, 2, JSON.stringify(s.sent));
    assert.deepEqual(s.sent.filter((m) => m.to === 'beneficiary').map((m) => [m.kind, m.status]).sort(), [['claim', 'claimed'], ['named', 'named']]);
    assert.equal((await state.getTransfer(n.id)).namedKeyId, transferLinkKeyId(config));
    assert.equal((await state.getTransfer(n.id)).namedAt, T0, 'the notice time is unchanged');
    assert.equal((await state.getTransfer(c.id)).claimMailKeyId, transferLinkKeyId(config));
    await s.run(T0 + 2 * DAY);
    assert.equal(s.sent.filter((m) => m.to === 'beneficiary').length, 2, 'once each');
  });

  it('[KRLS6] after a failed send in the same pass a renewal is held, not marked; a mail without template or switched off is unmarked and tried at the next pass (the kind off reported); a dry run counts and mails nothing; accounts not processed are reported', async function () {
    const u1 = await freshUser();
    const u2 = await freshUser();
    const renewal = { value: null };
    let queue = [];
    const s = await sweepFor([u1, u2], { renewal, outcome: (n) => (n.kind === 'claim' && queue.length > 0 ? queue.shift() : 'sent') });
    await armTransfer(u1);
    await armTransfer(u2);
    for (const d of [0, 13, 19]) await s.run(T0 + d * DAY);
    assert.equal((await s.run(T0 + 21 * DAY)).transfersOpened, 2);
    for (const u of [u1, u2]) {
      const { claimMailKeyId: _id, ...legacy } = await state.getTransfer(u.id);
      await state.saveTransfer(u.id, legacy);
    }
    renewal.value = { renews: true };
    const tries = () => s.sent.filter((m) => m.kind === 'claim').length;
    const before = tries();
    const unmarked = async () => { for (const u of [u1, u2]) assert.equal((await state.getTransfer(u.id)).linkRenewal, undefined, u.username); };
    // the first renewal fails at the transport: the second is held, not even marked
    queue = ['failed'];
    const down = await s.run(T0 + 22 * DAY);
    assert.equal(tries(), before + 1, 'one attempt, the other held');
    assert.deepEqual([down.linksWaiting, down.linksRenewed, down.mailHeld], [2, 0, 2]);
    await unmarked();
    // no template, then the kind off: nothing went out, unmarked, tried at each pass; the kind off is reported
    queue = ['no-template', 'no-template'];
    const noTemplate = await s.run(T0 + 22 * DAY + 60);
    assert.deepEqual([noTemplate.linksWaiting, noTemplate.mailNoTemplate, tries()], [2, 2, before + 3]);
    queue = ['off', 'off'];
    const off = await s.run(T0 + 22 * DAY + 120);
    assert.deepEqual([off.linksWaiting, off.linksMailOff, tries()], [2, 2, before + 5]);
    assert.deepEqual(s.reports.at(-1), { waiting: 2, renewed: 0, renews: true, mailOff: 2, at: T0 + 22 * DAY + 120 });
    await unmarked();
    // a dry run: counted and reported as such, nothing mailed nor marked
    await withInjectedConfig({ account: { autoDeletion: { dryRun: true } } }, async () => {
      const dry = await s.run(T0 + 23 * DAY);
      assert.deepEqual([dry.linksWaiting, dry.linksRenewed, tries()], [2, 0, before + 5]);
    });
    assert.deepEqual(s.reports.at(-1), { waiting: 2, renewed: 0, renews: true, dryRun: true, at: T0 + 23 * DAY });
    await unmarked();
    // accounts a pass does not get through: reported, so that 0 waiting is never claimed for them
    const failing = await sweepFor([u1, u2], { renewal, loadFacts: async () => { throw new Error('krls6 storage down'); } });
    const failed = await failing.run(T0 + 23 * DAY + 60);
    assert.deepEqual([failed.unprocessed, failed.linksWaiting], [2, 0]);
    assert.deepEqual(failing.reports.at(-1), { waiting: 0, renewed: 0, renews: true, unprocessed: 2, at: T0 + 23 * DAY + 60 });
    // the mail switched on again: sent, once each
    const done = await s.run(T0 + 24 * DAY);
    assert.deepEqual([done.linksRenewed, done.linksWaiting], [2, 0]);
    await s.run(T0 + 25 * DAY);
    assert.equal(tries(), before + 7);
  });

  it('[KRLS7] the transfer changed during the send of its renewal (claimed, the same transfer): the renewal is written onto it, the rest of the account\'s pass waits for the next one, and the mail is not sent again', async function () {
    const u = await freshUser();
    const renewal = { value: null };
    const mails = [];
    let duringSend = null;
    const s = await sweepFor([u], {
      renewal,
      sendTransferMail: async (account, facts, notice) => {
        if (duringSend != null) {
          const change = duringSend;
          duringSend = null;
          await change();
        }
        mails.push({ kind: notice.kind, to: notice.to });
        return 'sent';
      }
    });
    await openWindow(u, s);
    const { claimMailKeyId: _id, ...legacy } = await state.getTransfer(u.id);
    await state.saveTransfer(u.id, legacy);
    renewal.value = { renews: true };
    const toBeneficiary = () => mails.filter((m) => m.to === 'beneficiary').length;
    const before = toBeneficiary();
    // the beneficiary claims while the mail is out: same salts, another state
    duringSend = async () => {
      const current = await state.getTransfer(u.id);
      await state.saveTransfer(u.id, { ...current, status: 'claimed', claimedBy: { username: 'krls7-claimant', relId: 'rel-krls7', at: T0 + 25 * DAY } });
    };
    const r = await s.run(T0 + 25 * DAY);
    assert.deepEqual([r.linksRenewed, r.unprocessed, toBeneficiary()], [1, 1, before + 1]);
    const stored = await state.getTransfer(u.id);
    assert.deepEqual([stored.status, stored.claimedBy.username], ['claimed', 'krls7-claimant'], 'the change made during the send is kept');
    assert.equal(stored.claimMailKeyId, transferLinkKeyId(config));
    assert.deepEqual(stored.linkRenewal, { keyId: transferLinkKeyId(config), at: T0 + 25 * DAY, doneAt: T0 + 25 * DAY });
    // the next pass: nothing mailed again to the beneficiary, every account processed
    const next = await s.run(T0 + 26 * DAY);
    assert.deepEqual([next.linksRenewed, next.unprocessed, toBeneficiary()], [0, 0, before + 1]);
  });

  it('[KRLS5] the real wiring: links mailed again while the platform row declares a change, only with the identity key pinned; the report is in the platform store and in `bin/keys.js change-root status`', async function () {
    const platformDB = require('storages').platformDB;
    const coreId = require('platform').platform.coreId;
    await keyRootAtBoot({ kv: platformDB, config, coreId, log: () => {}, warn: () => {} });
    const row = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    const linksKey = transferLinksRowKey(String(config.get('core:id') ?? 'single'));
    const mineId = linksKey.slice('key-root/links/'.length);
    const c1 = keyRootCheck(readKeyRoot(config).ikm);
    const c2 = keyRootCheck('krls-a-new-root-' + 'n3w'.repeat(10));
    const startedAt = Date.now();
    const u = await freshUser();
    try {
      const s = await sweepFor([u]);
      await openWindow(u, s);
      const { claimMailKeyId: _id, ...legacy } = await state.getTransfer(u.id);
      await state.saveTransfer(u.id, legacy);
      // no change declared: nothing
      assert.equal((await s.run(T0 + 22 * DAY)).linksWaiting, 0);
      assert.equal(claims(s).length, 1);
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [c1, c2], writtenAt: startedAt, coreId, change: { from: c1, to: c2, startedAt, by: coreId } }));
      // declared, the identity key not pinned (the link key comes from the root): waiting, reported
      const unpinned = await s.run(T0 + 23 * DAY);
      assert.deepEqual([unpinned.linksRenewed, unpinned.linksWaiting], [0, 1]);
      assert.deepEqual(parseTransferLinksRow(await platformDB.getPlatformKv(linksKey)), { v: 1, waiting: 1, renewed: 0, renews: false, at: (T0 + 23 * DAY) * 1000 });
      // pinned: the link key is the pin's, the mail goes out once more under it
      const pin = pinSettings(config, ['transfer-identity']).settings[0].value;
      await withInjectedConfig({ account: { autoDeletion: { transfer: { identitySecretsKey: pin } } } }, async () => {
        const pinnedSweep = await sweepFor([u]);
        const r = await pinnedSweep.run(T0 + 24 * DAY);
        assert.deepEqual([r.linksRenewed, r.linksWaiting, claims(pinnedSweep).length], [1, 0, 1]);
        assert.equal((await state.getTransfer(u.id)).claimMailKeyId, transferLinkKeyId(config));
      });
      assert.deepEqual(parseTransferLinksRow(await platformDB.getPlatformKv(linksKey)), { v: 1, waiting: 0, renewed: 1, renews: true, at: (T0 + 24 * DAY) * 1000 });
      // the tool shows it
      const res = spawnSync('node', [path.join(REPO_ROOT, 'bin', 'keys.js'), 'change-root', 'status', '--json'], {
        cwd: REPO_ROOT, env: { ...process.env, ...childStorageEngineEnv(), core__id: coreId }, encoding: 'utf8', timeout: 600000
      });
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const block = JSON.parse(res.stdout);
      const mine = block.transferLinks.cores.find((x) => x.id === linksKey.slice('key-root/links/'.length));
      assert.deepEqual([mine.waiting, mine.renews], [0, true], res.stdout);
      const text = spawnSync('node', [path.join(REPO_ROOT, 'bin', 'keys.js'), 'change-root', 'status'], {
        cwd: REPO_ROOT, env: { ...process.env, ...childStorageEngineEnv(), core__id: coreId }, encoding: 'utf8', timeout: 600000
      });
      assert.equal(text.status, 0, text.stdout + text.stderr);
      assert.match(text.stdout, /Open transfers waiting for their links mailed again under the link key in effect/);
      assert.match(text.stdout, /auth\.keyRootPrevious can be removed from every core after `change-root finish`, once every core reports 0 waiting/);
      assert.match(text.stdout, /the first pass comes about 10 minutes after the core starts/);

      // the core restarts: its report, made before, is not counted (no pass since its last start), status warns
      await keyRootAtBoot({ kv: platformDB, config, coreId, now: (T0 + 30 * DAY) * 1000, log: () => {}, warn: () => {} });
      const stale = statusOf(coreId);
      const staleMine = stale.json.transferLinks.cores.find((x) => x.id === mineId);
      assert.deepEqual([staleMine.reported, staleMine.reason, staleMine.lastAt, stale.json.transferLinks.done], [false, 'before-start', (T0 + 24 * DAY) * 1000, false], JSON.stringify(stale.json));
      assert.match(stale.text, new RegExp(mineId + ': no sweep pass since its last start'));
      assert.match(stale.text, /WARNING: \d+ core\(s\) have no sweep pass since their last start or since the change was declared: the count is not complete, do not remove auth\.keyRootPrevious yet/);

      // finished, this core still holding auth.keyRootPrevious: it still reports, status shows it (no `finish` step left)
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [c1], writtenAt: startedAt + 1, coreId, changed: { from: c2, at: startedAt + 1 } }));
      const previous = 'krls-a-previous-root-' + 'p'.repeat(24);
      await withInjectedConfig({ auth: { keyRootPrevious: previous }, account: { autoDeletion: { transfer: { identitySecretsKey: pin } } } }, async () => {
        const after = await (await sweepFor([u])).run(T0 + 31 * DAY);
        assert.deepEqual([after.linksRenewed, after.linksWaiting], [0, 0]);
      });
      assert.deepEqual(parseTransferLinksRow(await platformDB.getPlatformKv(linksKey)), { v: 1, waiting: 0, renewed: 0, renews: true, at: (T0 + 31 * DAY) * 1000 });
      const finished = statusOf(coreId);
      assert.equal(finished.json.declared, false);
      const finishedMine = finished.json.transferLinks.cores.find((x) => x.id === mineId);
      assert.deepEqual([finishedMine.reported, finishedMine.waiting], [true, 0], JSON.stringify(finished.json));
      assert.match(finished.text, /auth\.keyRootPrevious can be removed from every core once every core reports 0 waiting/);
      assert.doesNotMatch(finished.text, /after `change-root finish`/);
      // auth.keyRootPrevious removed: the row says released, and status no longer counts this core as waiting
      await (await sweepFor([u])).run(T0 + 32 * DAY);
      assert.deepEqual(parseTransferLinksRow(await platformDB.getPlatformKv(linksKey)), { v: 1, waiting: 0, renewed: 0, renews: false, released: true, at: (T0 + 32 * DAY) * 1000 });
      const released = statusOf(coreId);
      // the block is left out only when every listed core (core-info rows, and this one) has released with nothing left
      const listedIds = new Set([...(await platformDB.getAllCoreInfos()).map((x) => x?.id).filter((id) => typeof id === 'string' && id !== ''), mineId]);
      if (listedIds.size === 1) {
        assert.equal(released.json.transferLinks, undefined, JSON.stringify(released.json));
        assert.doesNotMatch(released.text, /Open transfers waiting for their links mailed again/);
      } else {
        const releasedMine = released.json.transferLinks.cores.find((x) => x.id === mineId);
        assert.deepEqual([releasedMine.reported, releasedMine.released, releasedMine.waiting, releasedMine.left, releasedMine.at], [true, true, 0, undefined, (T0 + 32 * DAY) * 1000], JSON.stringify(released.json));
        assert.match(released.text, new RegExp(mineId + ': auth\\.keyRootPrevious no longer set there \\(nothing mailed again\\), since [^;\\n]*\\n'));
      }
    } finally {
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, row);
      await platformDB.deletePlatformKv(linksKey);
      forgetRecordedKeyRootsForTests();
      // the progress row back to a start of now
      await keyRootAtBoot({ kv: platformDB, config, coreId, log: () => {}, warn: () => {} });
      forgetRecordedKeyRootsForTests();
    }
  });

  it('[KREL2] a re-key of the identities (identitySecretsKeyPrevious set, no change of root): the beneficiary mail is sent once more under the new link key, the link mailed before verifies meanwhile, the count is reported and `rekey-envelopes status` waits for it', async function () {
    const crypto = require('node:crypto');
    const { transferLinkKeys, transferLinkKey, transferIdentityKey } = require('api-server/src/methods/helpers/autoDeletionPolicy.ts');
    const { transferVars } = require('api-server/src/methods/helpers/autoDeletion.ts');
    const { linkTokenMatches, deriveLinkToken } = require('business/src/autoDeletion/transfer.ts');
    const { envelopesRowKey } = require('business/src/keys/envelopeKeys.ts');
    const platformDB = require('storages').platformDB;
    const coreId = String(config.get('core:id') || 'single');
    const linksKey = transferLinksRowKey(coreId);
    const envelopesKey = envelopesRowKey(coreId);
    const linksBefore = await platformDB.getPlatformKv(linksKey);
    const envelopesBefore = await platformDB.getPlatformKv(envelopesKey);
    const former = transferIdentityKey(config);
    const fresh = crypto.randomBytes(32);
    const rekeyed = { account: { autoDeletion: { transfer: { identitySecretsKey: fresh.toString('base64'), identitySecretsKeyPrevious: former.toString('base64') } } } };
    const u = await freshUser();
    try {
      const s = await sweepFor([u]);
      await openWindow(u, s);
      const opened = await state.getTransfer(u.id);
      const claimLink = deriveLinkToken(transferLinkKey(config), 'claim', u.id, opened.claimSalt);
      // no change of root, no re-key: nothing to mail again
      assert.equal((await s.run(T0 + 22 * DAY)).linksWaiting, 0);
      assert.equal(claims(s).length, 1);
      await withInjectedConfig(rekeyed, async () => {
        // the restart with the new identity key and the former one as previous: the start opens the re-key
        await keyRootAtBoot({ kv: platformDB, config, coreId, log: () => {}, warn: () => {} });
        assert.ok(transferLinkKeys(config).some((k) => linkTokenMatches(k, 'claim', u.id, opened.claimSalt, claimLink)), 'the link mailed before verifies meanwhile');
        assert.ok(!linkTokenMatches(transferLinkKey(config), 'claim', u.id, opened.claimSalt, claimLink), 'not under the new link key');
        const r = await (await sweepFor([u])).run(T0 + 24 * DAY);
        assert.deepEqual([r.linksRenewed, r.linksWaiting], [1, 0]);
        const record = await state.getTransfer(u.id);
        assert.equal(record.claimMailKeyId, transferLinkKeyId(config), 'mailed again under the new link key');
        assert.deepEqual([record.claimMailsSent, record.endsAt, record.claimSalt], [opened.claimMailsSent, opened.endsAt, opened.claimSalt], 'not a claim mail; the window and the salts unchanged');
        // once
        assert.equal((await (await sweepFor([u])).run(T0 + 25 * DAY)).linksRenewed, 0);
        // the running core's mails read an identity still under the former key (the dual read of `transferVars`)
        await state.setIdentity(u.id, { name: 'Krel Example', dateOfBirth: '1970-01-01' }, former, 'krel-test');
        const named = { action: 'transfer', transfer: { email: 'b@krls.example.com', identityGiven: true } };
        const vars = await transferVars(config, u, named);
        assert.deepEqual([vars.BENEFICIARY_NAME, vars.BENEFICIARY], ['Krel Example', 'Krel Example'], 'read under the previous key');
      });
      // the previous key removed before the identity moved: it reads as none (the address names the beneficiary)
      await withInjectedConfig({ account: { autoDeletion: { transfer: { identitySecretsKey: fresh.toString('base64'), identitySecretsKeyPrevious: null } } } }, async () => {
        const vars = await transferVars(config, u, { action: 'transfer', transfer: { email: 'b@krls.example.com', identityGiven: true } });
        assert.deepEqual([vars.BENEFICIARY_NAME, vars.BENEFICIARY], ['', 'b@krls.example.com']);
      });
      assert.deepEqual(parseTransferLinksRow(await platformDB.getPlatformKv(linksKey)), { v: 1, waiting: 0, renewed: 0, renews: true, at: (T0 + 25 * DAY) * 1000 });

      // the tool: this core counted, nothing waiting; the re-key itself is not done here (no run), so not removable yet
      const env = {
        account__autoDeletion__transfer__identitySecretsKey: fresh.toString('base64'),
        account__autoDeletion__transfer__identitySecretsKeyPrevious: former.toString('base64')
      };
      const res = spawnSync('node', [path.join(REPO_ROOT, 'bin', 'keys.js'), 'rekey-envelopes', 'status', '--json', '--purposes', 'transfer-identity'], {
        cwd: REPO_ROOT, env: { ...process.env, ...childStorageEngineEnv(), ...env }, encoding: 'utf8', timeout: 600000
      });
      assert.ok([0, 2].includes(res.status), res.stdout + res.stderr);
      const p = JSON.parse(res.stdout).purposes['transfer-identity'];
      const mine = p.transferLinks.cores.find((c) => c.id === coreId);
      assert.deepEqual([mine.reported, mine.waiting, mine.renews], [true, 0, true], res.stdout);
      assert.equal(p.cores.find((c) => c.id === coreId).state, 'open');
      assert.equal(p.removable, false);
      for (const k of [former, fresh]) assert.ok(!(res.stdout + res.stderr).includes(k.toString('base64')), 'no key printed');
      const text = spawnSync('node', [path.join(REPO_ROOT, 'bin', 'keys.js'), 'rekey-envelopes', 'status', '--purposes', 'transfer-identity'], {
        cwd: REPO_ROOT, env: { ...process.env, ...childStorageEngineEnv(), ...env }, encoding: 'utf8', timeout: 600000
      });
      assert.match(text.stdout, /open transfers waiting for their beneficiary mail sent once more with links under the new link key/);
      assert.match(text.stdout, new RegExp(coreId + ': 0 waiting, last pass at'));
      assert.match(text.stdout, /identitySecretsKeyPrevious can be removed from every core: not yet/);
    } finally {
      if (linksBefore == null) await platformDB.deletePlatformKv(linksKey);
      else await platformDB.setPlatformKv(linksKey, linksBefore);
      if (envelopesBefore == null) await platformDB.deletePlatformKv(envelopesKey);
      else await platformDB.setPlatformKv(envelopesKey, envelopesBefore);
      forgetRecordedKeyRootsForTests();
      await keyRootAtBoot({ kv: platformDB, config, coreId, log: () => {}, warn: () => {} });
      forgetRecordedKeyRootsForTests();
    }
  });

  it('[KREL3] identitySecretsKeyPrevious removed while transfers still waited for their links: the next pass releases the row once and names the removed setting, on a platform that never changed its root and on one that did', async function () {
    const { writeTransferLinksRow } = require('business/src/keys/keyRootGuard.ts');
    const platformDB = require('storages').platformDB;
    const coreId = require('platform').platform.coreId;
    await keyRootAtBoot({ kv: platformDB, config, coreId, log: () => {}, warn: () => {} });
    const mine = String(config.get('core:id') ?? 'single');
    const linksKey = transferLinksRowKey(mine);
    const row = await platformDB.getPlatformKv(KEY_ROOT_CHECK_ROW);
    const linksBefore = await platformDB.getPlatformKv(linksKey);
    const c1 = keyRootCheck(readKeyRoot(config).ikm);
    const c2 = keyRootCheck('krel3-a-former-root-' + 'f0r'.repeat(10));
    const startedAt = Date.now();
    const removed = (s) => s.lines.filter((l) => l.level === 'warn' && l.msg.startsWith('key root: ') && l.msg.includes(' still waited for their links mailed again'));
    try {
      // never changed: the last report of the re-key still had transfers waiting
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [c1], writtenAt: startedAt, coreId }));
      await writeTransferLinksRow(platformDB, mine, { waiting: 2, renewed: 0, renews: true, unprocessed: 1, at: startedAt });
      const s = await sweepFor([]);
      await s.run(T0 + DAY);
      assert.equal(removed(s).length, 1, JSON.stringify(s.lines));
      assert.match(removed(s)[0].msg, /account\.autoDeletion\.transfer\.identitySecretsKeyPrevious was removed \(or a change of the key root aborted\) while 2 account transfer\(s\) still waited for their links mailed again \(and 1 account\(s\) were not processed/);
      assert.match(removed(s)[0].msg, /a link made under the removed key no longer verifies/);
      assert.doesNotMatch(removed(s)[0].msg, /^key root: auth\.keyRootPrevious was removed/);
      assert.deepEqual(parseTransferLinksRow(await platformDB.getPlatformKv(linksKey)), { v: 1, waiting: 0, renewed: 0, renews: false, unprocessed: 1, released: true, left: 2, at: (T0 + DAY) * 1000 });
      // once
      await s.run(T0 + 2 * DAY);
      assert.equal(removed(s).length, 1);
      // a core that never reported: no row is added
      await platformDB.deletePlatformKv(linksKey);
      await (await sweepFor([])).run(T0 + 3 * DAY);
      assert.equal(await platformDB.getPlatformKv(linksKey), null);

      // changed before: the release names both settings (either may be the one removed)
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, JSON.stringify({ v: 1, checks: [c1], writtenAt: startedAt + 1, coreId, changed: { from: c2, at: startedAt + 1 } }));
      await writeTransferLinksRow(platformDB, mine, { waiting: 1, renewed: 0, renews: true, at: startedAt + 2 });
      const s2 = await sweepFor([]);
      await s2.run(T0 + 4 * DAY);
      assert.equal(removed(s2).length, 1, JSON.stringify(s2.lines));
      assert.match(removed(s2)[0].msg, /the former key \(auth\.keyRootPrevious or account\.autoDeletion\.transfer\.identitySecretsKeyPrevious\) was removed while 1 account transfer\(s\) still waited/);
      assert.deepEqual(parseTransferLinksRow(await platformDB.getPlatformKv(linksKey)), { v: 1, waiting: 0, renewed: 0, renews: false, released: true, left: 1, at: (T0 + 4 * DAY) * 1000 });
    } finally {
      await platformDB.setPlatformKv(KEY_ROOT_CHECK_ROW, row);
      if (linksBefore == null) await platformDB.deletePlatformKv(linksKey);
      else await platformDB.setPlatformKv(linksKey, linksBefore);
      forgetRecordedKeyRootsForTests();
      await keyRootAtBoot({ kv: platformDB, config, coreId, log: () => {}, warn: () => {} });
      forgetRecordedKeyRootsForTests();
    }
  });
});
