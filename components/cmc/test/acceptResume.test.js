/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: an accept received through an invite link is recorded in the
 * retry queue before it is handled, so a handling cut between two of its
 * writes (a worker stopped or crashed) is finished by the retry loop after a
 * restart, each step once.
 *
 * [CMCRES] dispatch writes the record, settles or re-arms it; a process cut
 * after each write in turn, then a restarted one running the loop, always
 * ends in the same state.
 */

const assert = require('node:assert/strict');
const dispatchMod = require('../src/dispatch.ts');
const retryQueue = require('../src/retryQueue.ts');
const C = require('../src/constants.ts');
const { CmcErrorIds } = require('../src/errorIds.ts');
const { consumedByRef } = require('../src/capability.ts');
const { openedContent, configureTestSeal } = require('./_seal.js');

const USER = 'u1';
const SELF = { username: 'requester', host: 'example.com' };
const SCOPE = ':_cmc:apps:my-app:campaign-2026';
const GRANTED = 'https://granted-tok@accepter.pryv.me/';
const ACCEPTER_HOST = 'accepter.pryv.me';
const RESUME_AFTER_MS = dispatchMod.INCOMING_ACCEPT_RESUME_AFTER_MS;

/**
 * The requester's store, shared by the processes of one test (a cut one and
 * the restarted one): the capability access, its offer copy, the invite, the
 * received accept as the api stored it, the accesses, events and streams.
 */
function store (mode) {
  const capability = {
    id: 'cap-acc-1',
    clientData: { cmc: { kind: 'capability', capabilityId: 'cap-xyz', requestEventId: 'invite-1', capability: { mode, state: 'open', stateChangedAt: 1 } } },
  };
  const accesses = [capability];
  const offer = { id: 'orig-req-1', type: C.ET_REQUEST, streamIds: [C.offerStreamIdFor('cap-xyz')], content: { originStreamId: SCOPE, request: {} } };
  const accept = {
    id: 'accept-1',
    type: C.ET_ACCEPT,
    streamIds: [':_cmc:_internal:responses:cap-xyz'],
    createdBy: 'cap-acc-1 caller-1',
    created: 1000,
    content: { grantedAccess: { apiEndpoint: GRANTED }, from: { username: 'alice', host: ACCEPTER_HOST }, capabilityId: 'cap-xyz', originalEventId: 'orig-req-1', acceptEventId: 'alice-accept-1' },
  };
  const events = new Map([
    ['invite-1', { id: 'invite-1', type: C.ET_REQUEST, streamIds: [SCOPE], content: { status: 'delivered' } }],
    [accept.id, structuredClone(accept)],
  ]);
  const streams = new Map();
  const capabilityWrites = [];
  let minted = 0;
  const s = {
    accept,
    capability,
    accesses,
    events,
    streams,
    capabilityWrites,
    mall: {
      accesses: {
        async create (_u, params) {
          const a = { id: 'acc-new-' + (++minted), type: 'shared', apiEndpoint: 'https://back-tok@requester.example.com/', ...structuredClone(params) };
          accesses.push(a);
          return structuredClone(a);
        },
        async get () { return accesses.map((a) => structuredClone(a)); },
        async getOne (_u, { id }) { const a = accesses.find((x) => x.id === id); return a == null ? null : structuredClone(a); },
        async update (_u, params) {
          const a = accesses.find((x) => x.id === params.id);
          if (a == null) return null;
          if (a === capability) capabilityWrites.push(structuredClone(params.update));
          Object.assign(a, structuredClone(params.update));
          return structuredClone(a);
        },
      },
      events: {
        async getOne (_u, id) { return events.has(id) ? structuredClone(events.get(id)) : null; },
        async get (_u, params) {
          const any = params?.streams?.[0]?.any ?? [];
          const types = params?.types;
          return structuredClone([offer, ...events.values()].filter((e) => !e.deleted && e.streamIds.some((x) => any.includes(x)) && (types == null || types.includes(e.type))));
        },
        async create (_u, params) {
          const id = params.id ?? 'ev-' + (events.size + 1);
          if (events.has(id)) { const e = new Error('exists'); e.id = 'item-already-exists'; throw e; }
          events.set(id, { ...structuredClone(params), id });
          return { ...structuredClone(params), id };
        },
        async update (_u, event) { events.set(event.id, structuredClone(event)); return event; },
        async updateWithMerge (_u, id, merge) {
          if (!events.has(id)) throw Object.assign(new Error('no event ' + id), { id: 'invalid-item-id' });
          const next = merge(structuredClone(events.get(id)));
          if (next != null) events.set(id, { ...next, id });
          return next;
        },
        async delete (_u, event) { events.delete(event.id); },
      },
      streams: {
        async create (_u, params) {
          if (streams.has(params.id)) { const e = new Error('exists'); e.id = 'item-already-exists'; throw e; }
          streams.set(params.id, structuredClone(params));
          return { id: params.id };
        },
        async getOneWithNoChildren (_u, id) { return streams.has(id) ? structuredClone(streams.get(id)) : null; },
        async update (_u, params) { streams.set(params.id, { ...streams.get(params.id), ...structuredClone(params) }); return streams.get(params.id); },
      },
    },
  };
  return s;
}

const WRITES = {
  accesses: new Set(['create', 'update']),
  events: new Set(['create', 'update', 'updateWithMerge', 'delete']),
  streams: new Set(['create', 'update']),
};
const never = () => new Promise(() => {});

/**
 * One process over the store: its mall and its peer fetch. With `cutAfter`,
 * the process is gone once that many writes (mall writes and peer posts)
 * completed: every later mall call and fetch never answers. `writes` names
 * them in order.
 */
function processOver (s, { cutAfter = Infinity, posted }) {
  const writes = [];
  let resolveCut;
  const cut = new Promise((resolve) => { resolveCut = resolve; });
  let gone = false;
  const count = (name) => {
    writes.push(name);
    if (writes.length >= cutAfter) { gone = true; resolveCut(); }
  };
  const mall = {};
  for (const [part, methods] of Object.entries(s.mall)) {
    mall[part] = {};
    for (const [name, fn] of Object.entries(methods)) {
      mall[part][name] = async (...args) => {
        if (gone) return never();
        const r = await fn(...args);
        if (WRITES[part].has(name)) count(part + '.' + name + describeWrite(part, name, args));
        return r;
      };
    }
  }
  const fetch = async (url, init) => {
    if (gone) return never();
    posted.push({ url: String(url), body: JSON.parse(init.body) });
    count('post ' + JSON.parse(init.body).type);
    return { status: 201, ok: true, headers: new Headers(), async json () { return {}; }, async text () { return '{}'; } };
  };
  return { mall, fetch, writes, cut };
}

function describeWrite (part, name, args) {
  if (part === 'events' && name === 'create') return ' ' + (args[1]?.type ?? '');
  if (part === 'events' && name === 'updateWithMerge') return ' ' + args[1];
  if (part === 'events' && name === 'update') return ' ' + (args[1]?.type ?? '');
  if (part === 'accesses') return ' ' + (args[1]?.id ?? args[1]?.name ?? '');
  return ' ' + (args[1]?.id ?? '');
}

function dispatchDeps (mall, fetch, extra = {}) {
  return {
    mall,
    fetch,
    selfIdentityFor: () => SELF,
    logger: { debug: () => {}, info: () => {}, warn: () => {} },
    ...extra,
  };
}

/** The live dispatch of the stored accept (as the middleware runs it). */
function liveDispatch (s, mall, fetch, extra) {
  return dispatchMod.dispatch({ userId: USER, event: structuredClone(s.accept), deps: dispatchDeps(mall, fetch, extra) });
}

/** One pass of the retry loop, `atMs` its clock, on a restarted process. */
function loopPass (s, mall, fetch, atMs, extra = {}) {
  return retryQueue.runRetryLoop({
    userId: USER,
    deps: { mall, dispatch: dispatchMod.dispatch, dispatchDeps: dispatchDeps(mall, fetch, { enqueueRetries: false, ...extra }), now: () => atMs },
  });
}

const retryRecords = (s) => [...s.events.values()].filter((e) => e.type === C.ET_RETRY);
const relationships = (s) => s.accesses.filter((a) => a.clientData?.cmc?.role === 'counterparty');
const mirrors = (s) => [...s.events.values()].filter((e) => e.type === C.ET_ACCEPT && e.streamIds.includes(C.NS_INBOX));

describe('[CMCRES] cmc: an accept whose handling is cut is finished by the retry loop', () => {
  afterEach(() => configureTestSeal());

  it('[CD40] the record is written before the delivered stamp, first due no earlier than the resume delay, and settled with no credential once handled', async () => {
    const s = store('single-use');
    const posted = [];
    const p = processOver(s, { posted });
    const before = Date.now();
    const r = await liveDispatch(s, p.mall, p.fetch);
    assert.equal(r.status, 'completed', JSON.stringify(r));
    assert.equal(p.writes[0], 'events.create ' + C.ET_RETRY);
    assert.equal(p.writes[1], 'events.updateWithMerge accept-1', 'then the delivered stamp');
    assert.equal(p.writes.at(-1), 'events.update ' + C.ET_RETRY, 'settled last');
    const records = retryRecords(s);
    assert.equal(records.length, 1);
    const c = records[0].content;
    assert.equal(c.status, 'succeeded');
    assert.equal(c.settledReason, 'handled-live');
    assert.equal(JSON.stringify(c).includes('granted-tok'), false, 'no credential left');
    assert.equal(JSON.stringify(c).includes('sealed:'), false);
    assert.ok(RESUME_AFTER_MS >= 120_000);

    // While pending: sealed, the accept's own snapshot, due after the delay.
    const s2 = store('single-use');
    const p2 = processOver(s2, { cutAfter: 1, posted: [] });
    liveDispatch(s2, p2.mall, p2.fetch);
    await p2.cut;
    const pending = retryRecords(s2)[0];
    assert.equal(JSON.stringify(pending.content).includes('granted-tok'), false, 'stored sealed');
    const opened = openedContent(USER, pending);
    assert.equal(opened.status, 'pending');
    assert.equal(opened.lastFailureReason, CmcErrorIds.INCOMING_ACCEPT_UNFINISHED);
    assert.equal(opened.originalEventId, 'accept-1');
    assert.equal(opened.originalCreatedBy, 'cap-acc-1 caller-1');
    assert.equal(opened.originalContent.grantedAccess.apiEndpoint, GRANTED);
    assert.ok(opened.nextAttemptAfter >= before + RESUME_AFTER_MS, 'not due before the resume delay');
  });

  it('[CD41] a retryable failure re-arms the one record; a refusal settles it; nothing on a retry, with queueing off, or for an accept not received through a link; a record that cannot be written leaves the accept handled', async () => {
    // Retryable: the grant could not be read.
    const s = store('single-use');
    const p = processOver(s, { posted: [] });
    const unreadable = async () => ({ ok: false, reason: 'unavailable', cause: 'http-503', detail: { cause: 'http-503' } });
    const t0 = Date.now();
    const r = await liveDispatch(s, p.mall, p.fetch, { confirmGrant: unreadable });
    assert.equal(r.reason, CmcErrorIds.INCOMING_ACCEPT_GRANT_UNREADABLE);
    assert.equal(retryRecords(s).length, 1, 'one record, never two');
    const c = openedContent(USER, retryRecords(s)[0]);
    assert.equal(c.status, 'pending');
    assert.equal(c.attempts, 1);
    assert.equal(c.lastFailureReason, CmcErrorIds.INCOMING_ACCEPT_GRANT_UNREADABLE);
    assert.deepEqual(c.lastFailureDetail, { cause: 'http-503' });
    assert.ok(c.nextAttemptAfter < t0 + RESUME_AFTER_MS, 'on the normal schedule');
    // The re-armed record still holds the accept: its snapshot opens with the
    // grant token, and a loop pass, once due, finishes the accept.
    assert.equal(c.originalEventId, 'accept-1');
    assert.equal(c.originalContent.grantedAccess.apiEndpoint, GRANTED);
    const rearmedPosted = [];
    const rearmedRun = processOver(s, { posted: rearmedPosted });
    const rearmedPass = await loopPass(s, rearmedRun.mall, rearmedRun.fetch, c.nextAttemptAfter + 1);
    assert.equal(rearmedPass.succeeded, 1, JSON.stringify(rearmedPass));
    assert.equal(relationships(s).length, 1);
    assert.equal(mirrors(s).length, 1);
    assert.equal(rearmedPosted.filter((x) => x.body.type === C.ET_BACK_CHANNEL).length, 1);
    assert.equal(retryRecords(s).length, 1);
    assert.equal(retryRecords(s)[0].content.status, 'succeeded');
    assert.equal(s.capability.clientData.cmc.capability.state, 'consumed');

    // Refused for good: settled.
    const refused = store('single-use');
    const pr = processOver(refused, { posted: [] });
    const mismatch = async () => ({ ok: false, reason: 'mismatch', cause: 'role', detail: { cause: 'role' } });
    const rr = await liveDispatch(refused, pr.mall, pr.fetch, { confirmGrant: mismatch });
    assert.equal(rr.reason, CmcErrorIds.INCOMING_ACCEPT_GRANT_MISMATCH);
    assert.equal(retryRecords(refused).length, 1);
    assert.equal(retryRecords(refused)[0].content.status, 'succeeded');
    assert.equal(retryRecords(refused)[0].content.settledReason, 'handled-live');

    // A re-dispatch (the record's own run) and queueing off write none.
    for (const extra of [{ retryContext: { attempts: 1, lastFailureReason: CmcErrorIds.INCOMING_ACCEPT_UNFINISHED, lastFailureDetail: null } }, { enqueueRetries: false }]) {
      const none = store('single-use');
      const pn = processOver(none, { posted: [] });
      const rn = await liveDispatch(none, pn.mall, pn.fetch, extra);
      assert.equal(rn.status, 'completed', JSON.stringify(rn));
      assert.equal(retryRecords(none).length, 0, JSON.stringify(extra));
    }

    // An accept the account's own user writes (on an app stream) is not one received through a link.
    const local = store('single-use');
    const pl = processOver(local, { posted: [] });
    await dispatchMod.dispatch({ userId: USER, event: { id: 'local-accept', type: C.ET_ACCEPT, streamIds: [SCOPE], content: {} }, deps: dispatchDeps(pl.mall, pl.fetch) });
    assert.equal(retryRecords(local).some((e) => openedContent(USER, e).lastFailureReason === CmcErrorIds.INCOMING_ACCEPT_UNFINISHED), false);

    // No seal configured: the record is not written, the accept is still handled.
    retryQueue.configureCredentialSeal(null);
    const unsealed = store('single-use');
    const pu = processOver(unsealed, { posted: [] });
    const warns = [];
    const ru = await dispatchMod.dispatch({ userId: USER, event: structuredClone(unsealed.accept), deps: { ...dispatchDeps(pu.mall, pu.fetch), logger: { debug: () => {}, info: () => {}, warn: (m) => warns.push(m) } } });
    assert.equal(ru.status, 'completed', JSON.stringify(ru));
    assert.equal(retryRecords(unsealed).length, 0);
    assert.ok(warns.some((m) => m.includes('resumes a cut accept')), JSON.stringify(warns));
  });

  it('[CD43] a live handling still running when the loop runs the same accept (held at its back-channel post): the same writes twice, one relationship, at most a second inbox copy, both settled', async () => {
    const s = store('single-use');
    const posted = [];
    const live = processOver(s, { posted });
    let reached;
    const atPost = new Promise((resolve) => { reached = resolve; });
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const heldFetch = async (url, init) => {
      if (JSON.parse(init.body).type === C.ET_BACK_CHANNEL) { reached(); await held; }
      return live.fetch(url, init);
    };
    const liveRun = liveDispatch(s, live.mall, heldFetch);
    await atPost;

    // The loop runs the pending record beside it.
    const loop = processOver(s, { posted });
    const pass = await loopPass(s, loop.mall, loop.fetch, Date.now() + RESUME_AFTER_MS + 1000);
    assert.equal(pass.succeeded, 1, JSON.stringify(pass));
    release();
    assert.equal((await liveRun).status, 'completed');

    const rels = relationships(s);
    assert.equal(rels.length, 1, 'one relationship');
    assert.ok(mirrors(s).length >= 1 && mirrors(s).length <= 2, 'at most a second inbox copy: ' + mirrors(s).length);
    for (const m of mirrors(s)) assert.equal(m.content.backChannelAccessId, rels[0].id);
    const toAccepter = posted.filter((x) => x.body.type === C.ET_BACK_CHANNEL);
    assert.equal(toAccepter.length, 2, 'posted by both runs');
    assert.deepEqual(toAccepter[1].body, toAccepter[0].body, 'the same body');
    assert.equal(s.capability.clientData.cmc.capability.consumedBy, consumedByRef(rels[0].id));
    assert.equal(s.capabilityWrites.length, 1, 'consumed once');
    assert.equal(s.events.get('invite-1').content.status, 'accepted');
    assert.equal(s.events.get('accept-1').content.status, 'completed');
    const records = retryRecords(s);
    assert.equal(records.length, 1);
    assert.equal(records[0].content.status, 'succeeded');
  });

  for (const mode of ['single-use', 'open-link']) {
    it('[CD42] a process cut after each of its writes in turn, then a restart running the loop: always one relationship, one inbox copy, the back-channel delivered, the record settled (' + mode + ')', async () => {
      // The writes of an uncut handling, to cut after each of them.
      const ref = store(mode);
      const refRun = processOver(ref, { posted: [] });
      assert.equal((await liveDispatch(ref, refRun.mall, refRun.fetch)).status, 'completed');
      const plan = refRun.writes;
      // The record, the delivered stamp, the anchors, the relationship access,
      // its record, (the consume, the invite stamp,) the inbox copy, the
      // back-channel post, the completed stamp, the settle: each a cut point.
      const at = (w) => plan.indexOf(w);
      const order = [
        'events.create ' + C.ET_RETRY,
        'events.updateWithMerge accept-1',
        plan.find((w) => w.startsWith('streams.create ')),
        plan.find((w) => w.startsWith('accesses.create cmc-back-channel-')),
        'events.create ' + C.ET_RELATIONSHIP,
        ...(mode === 'single-use' ? ['accesses.update cap-acc-1', 'events.updateWithMerge invite-1'] : []),
        'events.create ' + C.ET_ACCEPT,
        'post ' + C.ET_BACK_CHANNEL,
      ];
      for (let i = 0; i < order.length; i++) {
        assert.ok(order[i] != null && at(order[i]) >= 0, 'write ' + order[i] + ' in ' + JSON.stringify(plan));
        if (i > 0) assert.ok(at(order[i]) > at(order[i - 1]), order[i] + ' after ' + order[i - 1]);
      }
      assert.deepEqual(plan.slice(-2), ['events.updateWithMerge accept-1', 'events.update ' + C.ET_RETRY], 'the completed stamp, then the settle');
      // Cut after every write from the record to the last before the settle.
      for (let k = 1; k < plan.length; k++) {
        const label = mode + ', cut after ' + plan[k - 1] + ' (' + k + ')';
        const s = store(mode);
        const posted = [];
        // The link's claim, as the core wires it: a live accept had it taken by
        // the write hook (never asked here), a re-run asks it itself.
        const claims = [];
        const claimAccept = async (...a) => { claims.push(a); return true; };
        const cutProcess = processOver(s, { cutAfter: k, posted });
        const live = liveDispatch(s, cutProcess.mall, cutProcess.fetch, { claimAccept });
        await Promise.race([cutProcess.cut, live]);
        assert.deepEqual(cutProcess.writes, plan.slice(0, k), label + ': the cut process followed the plan');
        assert.deepEqual(claims, [], label + ': the live handling asks no claim');

        // The restarted core: a new process over the same store, its loop
        // running once the record is due.
        const restarted = processOver(s, { posted });
        const pass = await loopPass(s, restarted.mall, restarted.fetch, Date.now() + RESUME_AFTER_MS + 1000, { claimAccept });
        assert.equal(pass.succeeded, 1, label + ': ' + JSON.stringify(pass));
        if (mode === 'single-use') {
          assert.deepEqual(claims, [[USER, 'cap-xyz', 'alice|' + ACCEPTER_HOST]], label + ': the re-run asked the claim once, in its accepter\'s name');
        } else {
          assert.deepEqual(claims, [], label + ': an open link has no claim');
        }

        const rels = relationships(s);
        assert.equal(rels.length, 1, label + ': one relationship');
        assert.equal(mirrors(s).length, 1, label + ': one inbox copy');
        assert.equal(mirrors(s)[0].content.backChannelAccessId, rels[0].id, label);
        const toAccepter = posted.filter((x) => x.body.type === C.ET_BACK_CHANNEL);
        assert.ok(toAccepter.length >= 1, label + ': the back-channel was delivered');
        for (const x of toAccepter) {
          assert.equal(new URL(x.url).host, ACCEPTER_HOST, label);
          assert.deepEqual(x.body, toAccepter[0].body, label + ': the same body each time');
        }
        assert.equal(s.events.get('accept-1').content.status, 'completed', label);
        const records = retryRecords(s);
        assert.equal(records.length, 1, label);
        assert.equal(records[0].content.status, 'succeeded', label);
        const cap = s.capability.clientData.cmc.capability;
        if (mode === 'single-use') {
          assert.equal(cap.state, 'consumed', label);
          assert.equal(cap.consumedBy, consumedByRef(rels[0].id), label);
          assert.equal(s.capabilityWrites.length, 1, label + ': consumed once, never rewritten');
          assert.equal(s.events.get('invite-1').content.status, 'accepted', label);
          assert.equal(s.events.get('invite-1').content.backChannelAccessId, rels[0].id, label);
        } else {
          assert.equal(cap.state, 'open', label);
          assert.equal(s.capabilityWrites.length, 0, label);
          assert.equal(s.events.get('invite-1').content.status, 'delivered', label);
        }
      }
    });
  }
});
