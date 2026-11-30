/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [OCRV] OAuth2: the review acts shared by the operator CLI and the
 * administration routes (approve, withdraw, suspend, resume), and the
 * decisions about publishers: what each act writes in the row and its trail,
 * the digest rule, the held changes, the compare-and-set update, and that the
 * CLI and the shared functions write the same row (apart from `by`).
 * Run against an in-memory platform store.
 */

const assert = require('node:assert/strict');
const review = require('../src/clientReview.ts');
const cv = require('../src/clientValidation.ts');
const { persistClient, getClient } = require('../src/clientRegistry.ts');
const { setClient } = require('../src/storage.ts');
const cli = require('../../../bin/oauth-client.js');

const REDIRECT = 'https://app.example.com/redirect';
const AUD = 'https://resource.example.com/base';
const OWNER = 'u-owner';

function fakePlatform () {
  const kv = new Map();
  return {
    kv,
    // Set to a function to run once between the read and the write of the next compare-and-set.
    beforeReplace: null,
    async setPlatformKv (k, v) { kv.set(k, v); },
    async getPlatformKv (k) { return kv.has(k) ? kv.get(k) : null; },
    async deletePlatformKv (k) { kv.delete(k); },
    async listPlatformKvKeys (p) { return [...kv.keys()].filter((k) => k.startsWith(p)); },
    async listPlatformKvEntries (p) { return [...kv.entries()].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })); },
    async setPlatformKvIfAbsent (k, v) { if (kv.has(k)) return false; kv.set(k, v); return true; },
    async replacePlatformKvIfValue (k, expected, next) {
      if (this.beforeReplace != null) { const f = this.beforeReplace; this.beforeReplace = null; await f(); }
      if (kv.get(k) !== expected) return false;
      if (next == null) kv.delete(k); else kv.set(k, next);
      return true;
    },
  };
}

const BASE = {
  kind: 'registry',
  redirectUris: [REDIRECT],
  scope: ['read/a'],
  grantTypes: ['authorization_code'],
  tokenEndpointAuthMethod: 'none',
  allowedAudiences: [AUD],
  subjectType: 'public',
  clientName: 'Review app',
};
const developerClient = (extra = {}) => ({ ...BASE, clientId: 'dev-app', origin: 'developer', owner: { userId: OWNER }, ...extra });
const operatorClient = (extra = {}) => ({ ...BASE, clientId: 'op-app', ...extra });

async function quietly (fn) {
  const log = console.log;
  console.log = () => {};
  try { return await fn(); } finally { console.log = log; }
}

/** The row without what differs between two acts made at other times by other actors. */
function comparable (row) {
  const { updatedAt: _u, ...rest } = row;
  return JSON.parse(JSON.stringify({
    ...rest,
    validation: rest.validation == null ? undefined : { app: { ...rest.validation.app, at: 0, by: '-' } },
    statusLog: (rest.statusLog ?? []).map((e) => ({ ...e, at: 0, by: '-' })),
  }));
}

describe('[OCRV] OAuth2 review acts and publisher decisions', () => {
  it('[OCRV1] approve: a developer\'s client gets its app review with the digest given; a changed row, a missing digest or another origin is refused and nothing is written', async () => {
    const platform = fakePlatform();
    await persistClient(platform, developerClient());
    await persistClient(platform, operatorClient());
    const row = await getClient(platform, 'dev-app');
    const digest = cv.validationDigest(row);
    await assert.rejects(review.approveClient(platform, 'dev-app', { digest: undefined, by: 'u1' }), (e) => e.code === 'digest-required');
    await assert.rejects(review.approveClient(platform, 'dev-app', { digest: 'x'.repeat(43), by: 'u1' }), (e) => e.code === 'stale-digest' && e.data.digest === digest);
    assert.deepEqual(await getClient(platform, 'dev-app'), row, 'nothing written');
    await assert.rejects(review.approveClient(platform, 'op-app', { digest: 'x', by: 'u1' }), (e) => e.code === 'not-applicable' && /appValidated by rule/.test(e.message));
    await assert.rejects(review.approveClient(platform, 'nope', { digest, by: 'u1' }), (e) => e.code === 'unknown-client');
    await assert.rejects(review.approveClient(platform, 'dev-app', { digest, by: 'u1', allow: () => false }), (e) => e.code === 'unknown-client', 'out of reach reads as missing');
    const out = await review.approveClient(platform, 'dev-app', { digest, by: 'u1', note: 'checked the policy page' });
    assert.equal(out.changed, true);
    assert.deepEqual([out.client.validation.app.by, out.client.validation.app.digest, out.client.validation.app.v], ['u1', digest, cv.VALIDATION_DIGEST_VERSION]);
    assert.deepEqual(out.client.statusLog.map((e) => [e.from, e.to, e.reason, e.by, e.note]), [['active', 'active', 'validate', 'u1', 'checked the policy page']]);
    assert.equal(cv.reviewStands(await getClient(platform, 'dev-app')), true);
    // Withdrawn, then unchanged when there is nothing to withdraw.
    const w = await review.withdrawReview(platform, 'dev-app', { by: 'u2' });
    assert.equal(w.changed, true);
    assert.equal(w.client.validation, undefined);
    assert.equal(w.client.statusLog.at(-1).reason, 'unvalidate');
    assert.equal((await review.withdrawReview(platform, 'dev-app', { by: 'u2' })).changed, false);
    await assert.rejects(review.withdrawReview(platform, 'op-app', { by: 'u2' }), (e) => e.code === 'not-applicable');
  });

  it('[OCRV2] approve applies the held changes too: a client under review goes active, a suspended one\'s changes are approved and it stays suspended; an operator\'s client under review is approved alone', async () => {
    const platform = fakePlatform();
    const reviewEntry = { at: 1, by: 'cli:op', from: 'active', to: 'review', reason: 'review', fields: ['redirectUris'] };
    await setClient(platform, developerClient({ status: 'review', statusLog: [reviewEntry] }));
    let row = await getClient(platform, 'dev-app');
    let out = await review.approveClient(platform, 'dev-app', { digest: cv.validationDigest(row), by: 'u1' });
    assert.equal(out.client.status, 'active');
    assert.deepEqual(out.client.statusLog.slice(1).map((e) => [e.from, e.to, e.reason]), [['review', 'active', 'approve'], ['active', 'active', 'validate']]);
    // The CLI's validate leaves the held changes to update --approve.
    await setClient(platform, developerClient({ status: 'review', statusLog: [reviewEntry] }));
    row = await getClient(platform, 'dev-app');
    out = await review.approveClient(platform, 'dev-app', { digest: cv.validationDigest(row), by: 'u1', approveChanges: false });
    assert.equal(out.client.status, 'review');
    // An operator's client: approve the changes only (no app review on it).
    await setClient(platform, operatorClient({ status: 'review', statusLog: [reviewEntry] }));
    row = await getClient(platform, 'op-app');
    out = await review.approveClient(platform, 'op-app', { digest: cv.validationDigest(row), by: 'admin-key' });
    assert.deepEqual([out.client.status, out.client.validation, out.client.statusLog.at(-1).reason], ['active', undefined, 'approve']);
    // Suspended with changes made meanwhile: resume refused until approved; the approval keeps it suspended.
    await setClient(platform, operatorClient({ status: 'suspended', statusLog: [{ ...reviewEntry, from: 'suspended', to: 'suspended' }] }));
    await assert.rejects(review.setClientStatus(platform, 'op-app', { status: 'active', by: 'u1' }),
      (e) => e.code === 'needs-approval' && e.data.status === 'suspended' && e.data.fields[0] === 'redirectUris');
    row = await getClient(platform, 'op-app');
    out = await review.approveClient(platform, 'op-app', { digest: cv.validationDigest(row), by: 'u1' });
    assert.deepEqual([out.client.status, out.client.statusLog.at(-1).reason], ['suspended', 'approve']);
    out = await review.setClientStatus(platform, 'op-app', { status: 'active', by: 'u1' });
    assert.deepEqual([out.client.status, out.client.statusLog.at(-1).reason], ['active', 'resume']);
  });

  it('[OCRV3] suspend and resume: one trail entry each with the note, unchanged when already so, a client under review is not resumed', async () => {
    const platform = fakePlatform();
    await persistClient(platform, operatorClient());
    const s = await review.setClientStatus(platform, 'op-app', { status: 'suspended', by: 'u1', note: 'abuse report 12' });
    assert.deepEqual(s.client.statusLog.map((e) => [e.from, e.to, e.reason, e.by, e.note]), [['active', 'suspended', 'suspend', 'u1', 'abuse report 12']]);
    assert.equal((await review.setClientStatus(platform, 'op-app', { status: 'suspended', by: 'u1' })).changed, false);
    assert.equal((await getClient(platform, 'op-app')).statusLog.length, 1);
    await setClient(platform, { ...(await getClient(platform, 'op-app')), status: 'review' });
    await assert.rejects(review.setClientStatus(platform, 'op-app', { status: 'active', by: 'u1' }), (e) => e.code === 'needs-approval' && e.data.status === 'review');
    assert.equal(review.inReviewQueue({ status: 'review' }, true), true);
    assert.equal(review.inReviewQueue({ origin: 'developer' }, false), true);
    assert.equal(review.inReviewQueue({ origin: 'developer' }, true), false);
    assert.equal(review.inReviewQueue({ origin: 'operator' }, false), false);
  });

  it('[OCRV4] compare-and-set: a change made between the read and the write is not overwritten (the act runs again on the new row)', async () => {
    const platform = fakePlatform();
    await persistClient(platform, operatorClient());
    platform.beforeReplace = async () => {
      const r = JSON.parse(platform.kv.get('oauth-client/op-app'));
      platform.kv.set('oauth-client/op-app', JSON.stringify({ ...r, clientName: 'Renamed meanwhile' }));
    };
    const out = await review.setClientStatus(platform, 'op-app', { status: 'suspended', by: 'u1' });
    const stored = await getClient(platform, 'op-app');
    assert.deepEqual([stored.clientName, stored.status], ['Renamed meanwhile', 'suspended']);
    assert.equal(out.client.clientName, 'Renamed meanwhile');
    // A digest checked on the row as written: approving a row changed under the act is refused.
    await persistClient(platform, developerClient());
    const digest = cv.validationDigest(await getClient(platform, 'dev-app'));
    platform.beforeReplace = async () => {
      const r = JSON.parse(platform.kv.get('oauth-client/dev-app'));
      platform.kv.set('oauth-client/dev-app', JSON.stringify({ ...r, redirectUris: [REDIRECT, 'https://evil.example/cb'] }));
    };
    await assert.rejects(review.approveClient(platform, 'dev-app', { digest, by: 'u1' }), (e) => e.code === 'stale-digest');
    assert.equal((await getClient(platform, 'dev-app')).validation, undefined);
  });

  it('[OCRV5] the CLI and the shared functions write the same row for the same act, apart from who and when', async () => {
    const viaCli = fakePlatform();
    const viaFn = fakePlatform();
    for (const p of [viaCli, viaFn]) await persistClient(p, developerClient());
    const digest = cv.validationDigest(await getClient(viaCli, 'dev-app'));
    await quietly(() => cli.runValidate(viaCli, cli.parseArgs(['validate', 'dev-app', '--digest', digest]), getClient, persistClient));
    await review.approveClient(viaFn, 'dev-app', { digest, by: 'u1', approveChanges: false });
    assert.deepEqual(comparable(await getClient(viaCli, 'dev-app')), comparable(await getClient(viaFn, 'dev-app')));
    assert.match((await getClient(viaCli, 'dev-app')).validation.app.by, /^cli:/);
    await quietly(() => cli.runSetStatus(viaCli, cli.parseArgs(['suspend', 'dev-app']), getClient, persistClient));
    await review.setClientStatus(viaFn, 'dev-app', { status: 'suspended', by: 'u1' });
    assert.deepEqual(comparable(await getClient(viaCli, 'dev-app')), comparable(await getClient(viaFn, 'dev-app')));
    await quietly(() => cli.runValidate(viaCli, cli.parseArgs(['unvalidate', 'dev-app']), getClient, persistClient));
    await review.withdrawReview(viaFn, 'dev-app', { by: 'u1' });
    assert.deepEqual(comparable(await getClient(viaCli, 'dev-app')), comparable(await getClient(viaFn, 'dev-app')));
  });

  it('[OCRV6] publisher decisions: a trail entry each, name and regions kept unless given (null removes), refused values, out of reach reads as missing; the badge follows', async () => {
    const platform = fakePlatform();
    await persistClient(platform, developerClient());
    // A row written before decisions had a trail is still read.
    await platform.setPlatformKv('dev-publisher/' + OWNER, JSON.stringify({ status: 'pending' }));
    assert.deepEqual(await cv.getPublisher(platform, OWNER), { status: 'pending' });
    let d = await cv.decidePublisher(platform, OWNER, { status: 'validated', displayName: 'Acme', regions: ['eu'], reason: 'KYC done', by: 'u1', now: 10 });
    assert.deepEqual(d.row, {
      status: 'validated',
      displayName: 'Acme',
      regions: ['eu'],
      updatedAt: 10,
      statusLog: [{ at: 10, by: 'u1', from: 'pending', to: 'validated', reason: 'KYC done' }],
    });
    assert.equal(d.before.status, 'pending');
    assert.deepEqual((await cv.resolveClientValidation(platform, null, await getClient(platform, 'dev-app'))).publisher, { name: 'Acme', validated: true });
    d = await cv.decidePublisher(platform, OWNER, { status: 'suspended', reason: 'complaints', by: 'u2', now: 20 });
    assert.deepEqual([d.row.displayName, d.row.regions, d.row.statusLog.length], ['Acme', ['eu'], 2]);
    assert.equal((await cv.resolveClientValidation(platform, null, await getClient(platform, 'dev-app'))).level, 'nonValidated');
    d = await cv.decidePublisher(platform, OWNER, { status: 'suspended', displayName: null, regions: null, reason: 'reset', by: 'u2' });
    assert.deepEqual([d.row.displayName, d.row.regions], [undefined, undefined]);
    for (const bad of [
      { status: 'god' }, { displayName: 'x'.repeat(129) }, { regions: [] }, { regions: ['eu', 'eu'] }, { regions: ['bad key'] }, { reason: '' }, { reason: 'a\u0007' },
    ]) {
      await assert.rejects(cv.decidePublisher(platform, OWNER, { status: 'validated', reason: 'ok', by: 'u1', ...bad }), (e) => e.code === 'invalid', JSON.stringify(bad));
    }
    await assert.rejects(cv.decidePublisher(platform, 'bad/id', { status: 'validated', reason: 'ok', by: 'u1' }), (e) => e.code === 'invalid');
    await assert.rejects(cv.decidePublisher(platform, OWNER, { status: 'validated', reason: 'ok', by: 'u1', allow: () => false }), (e) => e.code === 'unknown-publisher');
    assert.equal((await cv.readPublisher(platform, OWNER)).status, 'suspended', 'nothing written on a refusal');
    // Every row, by id; an unreadable row left out.
    await platform.setPlatformKv('dev-publisher/zz-broken', '{');
    assert.deepEqual((await cv.listPublishers(platform)).map((p) => p.userId), [OWNER]);
  });

  it('[OCRV7] the caller\'s reach is judged on the row the act writes: regions moved out of reach between the read and the write answer unknown, nothing written', async () => {
    const platform = fakePlatform();
    const inEu = (row) => Array.isArray(row?.regions) && row.regions.length > 0 && row.regions.every((r) => r === 'eu');
    const moveToUs = (key) => async () => {
      const r = JSON.parse(platform.kv.get(key));
      platform.kv.set(key, JSON.stringify({ ...r, regions: ['us'] }));
    };
    for (const act of ['approve', 'suspend', 'unvalidate']) {
      await setClient(platform, developerClient({
        regions: ['eu'],
        ...(act === 'unvalidate' ? { validation: { app: { v: 1, at: 1, by: 'u0', digest: 'a'.repeat(43) } } } : {}),
      }));
      const digest = cv.validationDigest(await getClient(platform, 'dev-app'));
      platform.beforeReplace = moveToUs('oauth-client/dev-app');
      const run = act === 'approve'
        ? review.approveClient(platform, 'dev-app', { digest, by: 'u1', allow: inEu })
        : act === 'suspend'
          ? review.setClientStatus(platform, 'dev-app', { status: 'suspended', by: 'u1', allow: inEu })
          : review.withdrawReview(platform, 'dev-app', { by: 'u1', allow: inEu });
      await assert.rejects(run, (e) => e.code === 'unknown-client', act);
      const stored = await getClient(platform, 'dev-app');
      assert.deepEqual([stored.regions, stored.status, stored.statusLog], [['us'], undefined, undefined], act + ': only the concurrent change');
    }
    // A publisher row moved out of reach the same way.
    await platform.setPlatformKv('dev-publisher/' + OWNER, JSON.stringify({ status: 'pending', regions: ['eu'] }));
    platform.beforeReplace = moveToUs('dev-publisher/' + OWNER);
    await assert.rejects(cv.decidePublisher(platform, OWNER, { status: 'validated', displayName: 'Acme', reason: 'ok', by: 'u1', allow: inEu }), (e) => e.code === 'unknown-publisher');
    assert.deepEqual(await cv.readPublisher(platform, OWNER), { status: 'pending', regions: ['us'] });
  });

  it('[OCRV8] a row the registration rules now refuse: approve answers invalid-row (nothing written); suspend still works', async () => {
    const platform = fakePlatform();
    // Written before the no-fragment rule (setClient writes as is).
    await setClient(platform, developerClient({ redirectUris: ['https://app.example.com/cb#old'] }));
    const digest = cv.validationDigest(await getClient(platform, 'dev-app'));
    await assert.rejects(review.approveClient(platform, 'dev-app', { digest, by: 'u1' }), (e) => e.code === 'invalid-row' && /fragment/.test(e.message));
    assert.equal((await getClient(platform, 'dev-app')).validation, undefined);
    assert.equal((await review.setClientStatus(platform, 'dev-app', { status: 'suspended', by: 'u1' })).client.status, 'suspended');
  });

  describe('submissions', () => {
    const extension = require('../src/extension.ts');
    const apps = require('../src/developer/apps.ts');
    const toy = {
      apiVersion: 1,
      name: 'toy-review',
      scopeGrammar: {
        parse (s) {
          const tokens = s.split(/\s+/).filter((t) => t !== '');
          for (const t of tokens) if (!/^read\/[a-z]+$/.test(t)) return { ok: false, description: 'unknown token ' + t };
          return { ok: true, tokens, offer: { permissions: tokens.map((t) => ({ streamId: t.slice(5), level: 'read' })) } };
        },
        echo: ({ requestedTokens }) => requestedTokens,
      },
    };
    before(() => extension.setExtension(toy));
    after(() => extension._resetForTests());

    // The registration of the live row (BASE as a developer sets it).
    const REG = { name: 'Review app', redirectUris: [REDIRECT], scope: ['read/a'], allowedAudiences: [AUD], subjectType: 'public', grantTypes: ['authorization_code'] };
    const SUBMITTED_AT = 1_000_000;
    const draftOf = (content, extra = {}) => ({ id: 'ev-1', type: apps.DRAFT_EVENT_TYPE, streamIds: [apps.appStreamId('dev-app')], content, modified: 900, ...extra });

    /** A developer's client (App Validated when `validated`) waiting with the submission of `content`, as `oauthApps.submit` leaves it. */
    async function submitted (platform, content, { validated = true, applied = false, eventModified } = {}) {
      await setClient(platform, developerClient({ name: 'Review app', redirectUris: [REDIRECT] }));
      let row = await getClient(platform, 'dev-app');
      if (validated) row = (await review.approveClient(platform, 'dev-app', { digest: cv.validationDigest(row), by: 'rev0' })).client;
      const candidate = apps.draftCandidate(row, content, SUBMITTED_AT);
      const base = applied ? { ...candidate.row } : row;
      const pending = { digest: candidate.digest, submittedAt: SUBMITTED_AT, by: 'delegate:rel-1', eventId: 'ev-1', ...(eventModified != null ? { eventModified } : {}) };
      await setClient(platform, { ...base, pending });
      return { row: await getClient(platform, 'dev-app'), digest: candidate.digest };
    }

    it('[OCRV14] the event version submitted is the one approved (its `modified`, by equality, whatever the clocks); a draft listing an audience no longer offered is reported, its approval refused', async () => {
      const platform = fakePlatform();
      const content = { ...REG, redirectUris: [REDIRECT, 'https://app.example.com/cb3'] };
      const { row, digest } = await submitted(platform, content, { eventModified: 900 });
      // Modified again, still before `submittedAt` on the clock: not the version submitted.
      const edited = draftOf(content, { modified: 901 });
      assert.ok(edited.modified * 1000 < SUBMITTED_AT, 'the edit lies before submittedAt');
      assert.equal(review.readSubmission(row, edited).changedSinceSubmit, true);
      await assert.rejects(review.approveSubmission(platform, 'dev-app', { digest, draft: edited, by: 'rev1' }), (e) => e.code === 'submission-changed');
      assert.deepEqual(await getClient(platform, 'dev-app'), row, 'nothing written');
      // A submission recorded before the event version was: the clock comparison stands.
      const legacy = { ...row, pending: { ...row.pending } };
      delete legacy.pending.eventModified;
      assert.equal(review.readSubmission(legacy, edited).changedSinceSubmit, false);
      assert.equal(review.readSubmission(legacy, draftOf(content, { modified: SUBMITTED_AT / 1000 + 1 })).changedSinceSubmit, true);

      // The audience bound, judged again at the review.
      const outsideAudiences = (list) => (list ?? []).filter((a) => a === AUD);
      const s = review.readSubmission(row, draftOf(content), Date.now(), { outsideAudiences });
      assert.deepEqual([s.matches, s.changedSinceSubmit, s.audiencesOutsideBound], [true, false, [AUD]]);
      assert.deepEqual(review.readSubmission(row, draftOf(content)).audiencesOutsideBound, [], 'nothing checked without a bound');
      await assert.rejects(review.approveSubmission(platform, 'dev-app', { digest, draft: draftOf(content), by: 'rev1', outsideAudiences }),
        (e) => e.code === 'invalid-submission' && e.data.audiences?.[0] === AUD);
      assert.deepEqual(await getClient(platform, 'dev-app'), row, 'nothing written');
      const ok = await review.approveSubmission(platform, 'dev-app', { digest, draft: draftOf(content), by: 'rev1', outsideAudiences: () => [] });
      assert.deepEqual([ok.client.pending, ok.client.redirectUris], [undefined, [REDIRECT, 'https://app.example.com/cb3']]);
    });

    it('[OCRV9] approve a submission: the draft read gives the digest submitted, the row takes its content with a new review, pending cleared; stale, changed, gone or refused drafts write nothing', async () => {
      const platform = fakePlatform();
      const content = { ...REG, redirectUris: [REDIRECT, 'https://app.example.com/cb2'] };
      const { row, digest } = await submitted(platform, content);
      assert.deepEqual(row.redirectUris, [REDIRECT], 'the live row is untouched until approved');
      const s = review.readSubmission(row, draftOf(content));
      assert.deepEqual([s.digest, s.matches, s.applied, s.changedSinceSubmit, s.fields], [digest, true, false, false, ['redirectUris']]);
      assert.deepEqual(s.candidate.redirectUris, [REDIRECT, 'https://app.example.com/cb2']);

      const refusals = [
        [{ digest: undefined, draft: draftOf(content) }, 'digest-required'],
        [{ digest: 'x'.repeat(43), draft: draftOf(content) }, 'stale-digest'],
        // The team changed the draft after the submit: refused, whatever it holds now.
        [{ digest, draft: draftOf({ ...content, redirectUris: ['https://evil.example.com/cb'] }) }, 'submission-changed'],
        [{ digest, draft: draftOf(content, { modified: SUBMITTED_AT / 1000 + 5 }) }, 'submission-changed'],
        [{ digest, draft: null }, 'submission-gone'],
        [{ digest, draft: draftOf(content, { trashed: true }) }, 'submission-gone'],
        [{ digest, draft: draftOf(content, { streamIds: [apps.appStreamId('other-app')] }) }, 'submission-gone'],
        [{ digest, draft: draftOf(content, { id: 'ev-2' }) }, 'submission-gone'],
        [{ digest, draft: draftOf(content, { type: 'note/txt' }) }, 'submission-gone'],
        [{ digest, draft: draftOf({ ...content, regions: ['eu'] }) }, 'invalid-submission'],
      ];
      for (const [opts, code] of refusals) {
        await assert.rejects(review.approveSubmission(platform, 'dev-app', { ...opts, by: 'rev1' }), (e) => e.code === code, code + ' ' + JSON.stringify(opts.draft?.content ?? null));
      }
      await assert.rejects(review.approveSubmission(platform, 'dev-app', { digest, draft: draftOf(content), by: 'rev1', allow: () => false }), (e) => e.code === 'unknown-client');
      assert.deepEqual(await getClient(platform, 'dev-app'), row, 'nothing written by a refusal');

      const out = await review.approveSubmission(platform, 'dev-app', { digest, draft: draftOf(content), by: 'rev1', note: 'checked the new redirect' });
      const after = await getClient(platform, 'dev-app');
      assert.deepEqual(after.redirectUris, [REDIRECT, 'https://app.example.com/cb2']);
      assert.equal(after.pending, undefined);
      assert.equal(cv.reviewStands(after), true, 'App Validated on the content approved');
      assert.deepEqual([after.validation.app.by, after.validation.app.digest], ['rev1', digest]);
      assert.deepEqual(after.statusLog.at(-1), { at: after.statusLog.at(-1).at, by: 'rev1', from: 'active', to: 'active', reason: 'validate', note: 'checked the new redirect', fields: ['redirectUris'] });
      assert.equal(out.changed, true);
      assert.equal(after.owner.userId, OWNER, 'the owner never comes from a draft');
      await assert.rejects(review.approveSubmission(platform, 'dev-app', { digest, draft: draftOf(content), by: 'rev1' }), (e) => e.code === 'no-submission');
      await persistClient(platform, operatorClient());
      await assert.rejects(review.approveSubmission(platform, 'op-app', { digest, draft: draftOf(content), by: 'rev1' }), (e) => e.code === 'not-applicable');
    });

    it('[OCRV10] reject a submission: pending cleared, the row otherwise untouched (applied content stays), the digest seen required; approving the row as it stands clears a submission it holds and keeps one it does not', async () => {
      const platform = fakePlatform();
      const content = { ...REG, name: 'Renamed app' };
      let { row, digest } = await submitted(platform, content);
      await assert.rejects(review.rejectSubmission(platform, 'dev-app', { digest: undefined, by: 'rev1' }), (e) => e.code === 'digest-required');
      await assert.rejects(review.rejectSubmission(platform, 'dev-app', { digest: 'y'.repeat(43), by: 'rev1' }), (e) => e.code === 'stale-digest');
      const r = await review.rejectSubmission(platform, 'dev-app', { digest, by: 'rev1', note: 'name taken by another app' });
      const { pending: _p, statusLog: _l, updatedAt: _u, ...rest } = row;
      const { pending: p2, statusLog, updatedAt: _u2, ...after } = r.client;
      assert.deepEqual(after, rest, 'only pending and the trail changed');
      assert.equal(p2, undefined);
      assert.deepEqual([statusLog.at(-1).reason, statusLog.at(-1).note, statusLog.at(-1).from, statusLog.at(-1).to], ['reject', 'name taken by another app', 'active', 'active']);
      assert.equal(cv.reviewStands(r.client), true, 'the live, reviewed version keeps serving');
      await assert.rejects(review.rejectSubmission(platform, 'dev-app', { digest, by: 'rev1' }), (e) => e.code === 'no-submission');

      // Applied at submit (no standing review): the row approved as it stands holds the submission, which is cleared.
      ({ row, digest } = await submitted(platform, content, { validated: false, applied: true }));
      assert.equal(review.readSubmission(row, draftOf(content)).applied, true);
      let a = await review.approveClient(platform, 'dev-app', { digest: cv.validationDigest(row), by: 'rev2' });
      assert.deepEqual([a.client.pending, cv.reviewStands(a.client)], [undefined, true]);
      // Held content (App Validated): approving the row as it stands leaves the submission waiting.
      ({ row, digest } = await submitted(platform, content));
      a = await review.approveClient(platform, 'dev-app', { digest: cv.validationDigest(row), by: 'rev2' });
      assert.equal(a.client.pending.digest, digest);
      assert.equal(a.client.name, 'Review app');
      // The queue: a validated client with a submission waits for a reviewer.
      assert.equal(review.inReviewQueue(a.client, true), true);
      assert.equal(review.inReviewQueue({ ...a.client, pending: undefined }, true), false);
    });

    it('[OCRV11] a client of any kind left under review is brought back by approve (and only then resumed)', async () => {
      const platform = fakePlatform();
      await setClient(platform, operatorClient({ kind: 'app-account', accountUserId: 'u-acc', status: 'review' }));
      const row = await getClient(platform, 'op-app');
      assert.equal(review.holdsChanges(row), true);
      await assert.rejects(review.setClientStatus(platform, 'op-app', { status: 'active', by: 'u1' }), (e) => e.code === 'needs-approval');
      const out = await review.approveClient(platform, 'op-app', { digest: cv.validationDigest(row), by: 'u1' });
      assert.deepEqual([out.client.status, out.client.statusLog.at(-1).reason], ['active', 'approve']);
      // A suspended client of another kind holds no unapproved changes.
      assert.equal(review.holdsChanges({ ...row, status: 'suspended', statusLog: [{ reason: 'review', fields: ['scope'] }] }), false);
    });

    it('[OCRV12] a publisher row that cannot be read is never replaced unseen: refused unless replaceUnreadable, judged as no row by the caller\'s reach, its trail says so', async () => {
      const platform = fakePlatform();
      await platform.setPlatformKv('dev-publisher/' + OWNER, '{"status":"weird"');
      const decision = { status: 'validated', displayName: 'Acme', reason: 'KYC', by: 'u1' };
      await assert.rejects(cv.decidePublisher(platform, OWNER, decision), (e) => e.code === 'unreadable');
      // A reviewer whose reach needs the row's regions (a regional one) does not reach it.
      await assert.rejects(cv.decidePublisher(platform, OWNER, { ...decision, replaceUnreadable: true, allow: (r) => r != null }), (e) => e.code === 'unknown-publisher');
      assert.equal(await platform.getPlatformKv('dev-publisher/' + OWNER), '{"status":"weird"', 'nothing written');
      const d = await cv.decidePublisher(platform, OWNER, { ...decision, replaceUnreadable: true, allow: (r) => r == null });
      assert.deepEqual([d.row.status, d.row.statusLog.at(-1).from, d.before], ['validated', 'unreadable', null]);
    });

    it('[OCRV13] the CLI rejects a submission as the routes do (apart from who and when), with a reason and the digest seen', async () => {
      const viaCli = fakePlatform();
      const viaFn = fakePlatform();
      const content = { ...REG, name: 'Renamed app' };
      const { digest } = await submitted(viaCli, content);
      await submitted(viaFn, content);
      await assert.rejects(quietly(() => cli.runRejectSubmission(viaCli, cli.parseArgs(['reject-submission', 'dev-app', '--digest', digest]))), /--reason/);
      await assert.rejects(quietly(() => cli.runRejectSubmission(viaCli, cli.parseArgs(['reject-submission', 'dev-app', '--reason', 'no']))), /--digest/);
      await assert.rejects(quietly(() => cli.runRejectSubmission(viaCli, cli.parseArgs(['reject-submission', 'dev-app', '--digest', 'z'.repeat(43), '--reason', 'no']))), /changed since/);
      await quietly(() => cli.runRejectSubmission(viaCli, cli.parseArgs(['reject-submission', 'dev-app', '--digest', digest, '--reason', 'name taken'])));
      await review.rejectSubmission(viaFn, 'dev-app', { digest, by: 'u1', note: 'name taken' });
      assert.deepEqual(comparable(await getClient(viaCli, 'dev-app')), comparable(await getClient(viaFn, 'dev-app')));
      assert.match((await getClient(viaCli, 'dev-app')).statusLog.at(-1).by, /^cli:/);
    });
  });
});
