/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const { getConfig } = require('@pryv/boiler');
const { pollUntil } = require('test-helpers');

/**
 * [XSAC] events.get over two stores (local events and audit records) in one
 * call: one list sorted by time across both, skip and limit applied to that
 * list. Ties on time: the local store first.
 */
describe('[XSAC] events.get across stores (Pattern C)', function () {
  const AUDIT_STREAM = ':_audit:action-streams.get';
  let fixtures, username, token, localStreamId, emptyStreamId, personalAccessId, appToken;
  let auditTimes; // ascending
  const localIds = [];
  let tieLocalId;

  before(async function () {
    await initTests();
    const config = await getConfig();
    if (!config.get('audit:active')) {
      this.skip();
      return;
    }
    await initCore();
    fixtures = getNewFixture();
    username = cuid();
    localStreamId = 'xs-' + cuid();
    emptyStreamId = 'xs-empty-' + cuid();
    const user = await fixtures.user(username);
    await user.stream({ id: localStreamId, name: 'cross-store' });
    await user.stream({ id: emptyStreamId, name: 'cross-store empty' });
    token = cuid();
    const personal = await user.access({ type: 'personal', token });
    personalAccessId = personal.attrs.id;
    await user.session(token);
    appToken = cuid();
    await user.access({ type: 'app', name: 'xs app ' + cuid(), token: appToken, permissions: [{ streamId: localStreamId, level: 'read' }] });

    // Three audit records of a method this file calls nowhere else, at three
    // distinct times: the tests read "after t2", which two records written in
    // the same millisecond would leave empty.
    for (let i = 0; i < 3; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 20));
      const res = await coreRequest.get(`/${username}/streams`).set('Authorization', token);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    }
    const rows = await pollUntil(
      async () => (await get({ streams: [AUDIT_STREAM] })).body.events ?? [],
      (rows) => rows.length >= 3,
      { timeoutMs: 5000 });
    assert.strictEqual(rows.length, 3, 'three audit records: ' + JSON.stringify(rows));
    auditTimes = rows.map((e) => e.time).sort((a, b) => a - b);
    const [t1, t2, t3] = auditTimes;
    assert.ok(t1 < t2 && t2 < t3, 'three distinct audit record times: ' + JSON.stringify(auditTimes));

    // Local events before, between, at (exactly t2) and after the records.
    const times = [t1 - 10, (t1 + t2) / 2, t2, (t2 + t3) / 2, t3 + 1];
    for (const time of times) {
      const res = await coreRequest.post(`/${username}/events`).set('Authorization', token)
        .send({ streamIds: [localStreamId], type: 'note/txt', content: 'cross-store', time });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      localIds.push(res.body.event.id);
      if (time === t2) tieLocalId = res.body.event.id;
    }
  });

  after(async function () {
    await fixtures?.clean();
  });

  // `streams` and the other JSON values are sent stringified.
  function get (query) {
    const q = Object.assign({}, query);
    if (q.streams != null) q.streams = JSON.stringify(q.streams);
    return coreRequest.get(`/${username}/events`).set('Authorization', token).query(q);
  }

  async function getEvents (query) {
    const res = await get(query);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return res.body.events;
  }

  // The expected merged ids, from each store read on its own: sorted by time
  // in `dir`, the local store first on a tie, each store's own order kept.
  async function expectedIds (query, dir) {
    const local = await getEvents(Object.assign({}, query, { streams: [localStreamId] }));
    const audit = await getEvents(Object.assign({}, query, { streams: [AUDIT_STREAM] }));
    const tagged = [
      ...local.map((e, i) => ({ e, store: 0, i })),
      ...audit.map((e, i) => ({ e, store: 1, i }))
    ];
    tagged.sort((a, b) => dir * (a.e.time - b.e.time) || a.store - b.store || a.i - b.i);
    return tagged.map((t) => t.e.id);
  }

  const BOTH = () => [{ any: [localStreamId] }, { any: [AUDIT_STREAM] }];

  it('[XS08] returns the events of both stores in one list sorted by time, descending by default; on a tie the local event first', async function () {
    const events = await getEvents({ streams: BOTH() });
    const got = events.map((e) => e.id);
    assert.deepStrictEqual(got, await expectedIds({}, -1));
    assert.strictEqual(events.filter((e) => e.id.startsWith(':_audit:')).length, 3, 'the three audit records');
    for (const id of localIds) assert.ok(got.includes(id), 'local event ' + id);
    const tieAt = got.indexOf(tieLocalId);
    const t2 = auditTimes[1];
    for (const e of events) {
      if (e.id.startsWith(':_audit:') && e.time === t2) assert.ok(tieAt < got.indexOf(e.id), 'local event before the audit record of the same time');
    }
  });

  it('[XS09] sorts ascending with sortAscending', async function () {
    const events = await getEvents({ streams: BOTH(), sortAscending: true });
    assert.deepStrictEqual(events.map((e) => e.id), await expectedIds({ sortAscending: true }, 1));
    for (let i = 1; i < events.length; i++) assert.ok(events[i].time >= events[i - 1].time, 'ascending at ' + i);
  });

  it('[XS10] applies limit and skip to the merged list; the string-array form gives the same answer; the audit row counts what was delivered', async function () {
    const all = await expectedIds({}, -1);
    assert.strictEqual(all.length, 8);
    const limited = await getEvents({ streams: BOTH(), limit: 2 });
    assert.deepStrictEqual(limited.map((e) => e.id), all.slice(0, 2));
    const paged = [];
    for (let skip = 0; skip < all.length + 2; skip += 2) {
      const page = await getEvents({ streams: BOTH(), limit: 2, skip });
      paged.push(...page.map((e) => e.id));
    }
    assert.deepStrictEqual(paged, all, 'pages put together are the whole list');
    const fromStrings = await getEvents({ streams: [localStreamId, AUDIT_STREAM] });
    assert.deepStrictEqual(fromStrings.map((e) => e.id), all);

    // A marked call: its audit record counts the 3 events delivered, not the
    // events read from each store.
    const marked = await getEvents({ streams: BOTH(), limit: 3, skip: 1 });
    assert.deepStrictEqual(marked.map((e) => e.id), all.slice(1, 4));
    const isMarked = (e) => e.content?.query?.limit === '3' && e.content?.query?.skip === '1';
    const rows = await pollUntil(
      async () => (await get({ streams: [':_audit:action-events.get'], limit: 100 })).body.events ?? [],
      (rows) => rows.some(isMarked),
      { timeoutMs: 5000 });
    const row = rows.find(isMarked);
    assert.ok(row, 'audit record of the marked call');
    assert.strictEqual(row.content.recordCount, 3);
    assert.ok(row.content.recordCountIncomplete !== true, 'count complete');
  });

  it('[XS11] one store matching nothing, state, modifiedSince and deletions reach both stores', async function () {
    // the local stream holds no event: the audit records alone
    const onlyAudit = await getEvents({ streams: [{ any: [emptyStreamId] }, { any: [AUDIT_STREAM] }] });
    assert.deepStrictEqual(onlyAudit.map((e) => e.id), (await getEvents({ streams: [AUDIT_STREAM] })).map((e) => e.id));
    assert.strictEqual(onlyAudit.length, 3);

    // a trashed local event: left out by default, back with state 'all'
    const trashedId = localIds[1];
    const trash = await coreRequest.delete(`/${username}/events/${trashedId}`).set('Authorization', token);
    assert.strictEqual(trash.status, 200, JSON.stringify(trash.body));
    const byDefault = (await getEvents({ streams: BOTH() })).map((e) => e.id);
    assert.ok(!byDefault.includes(trashedId), 'trashed event left out');
    assert.strictEqual(byDefault.length, 7);
    const all = await getEvents({ streams: BOTH(), state: 'all' });
    assert.deepStrictEqual(all.map((e) => e.id), await expectedIds({ state: 'all' }, -1));
    assert.ok(all.some((e) => e.id === trashedId), 'trashed event with state all');
    assert.strictEqual(all.filter((e) => e.id.startsWith(':_audit:')).length, 3);

    // modifiedSince: the audit records modified (written) after t2 only, and
    // the local events (all modified later than the records)
    const t2 = auditTimes[1];
    const since = await getEvents({ streams: BOTH(), modifiedSince: t2 });
    const sinceAudit = since.filter((e) => e.id.startsWith(':_audit:'));
    assert.ok(sinceAudit.length >= 1 && sinceAudit.every((e) => e.time > t2), 'audit records after t2 only: ' + JSON.stringify(sinceAudit.map((e) => e.time)));
    assert.deepStrictEqual(since.map((e) => e.id), await expectedIds({ modifiedSince: t2 }, -1));

    // deletions: from the local store only, in their own list
    const del = await coreRequest.delete(`/${username}/events/${trashedId}`).set('Authorization', token);
    assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    const withDeletions = await get({ streams: BOTH(), modifiedSince: t2, includeDeletions: true });
    assert.strictEqual(withDeletions.status, 200, JSON.stringify(withDeletions.body));
    assert.deepStrictEqual(withDeletions.body.eventDeletions.map((d) => d.id), [trashedId]);
    assert.deepStrictEqual(withDeletions.body.events.map((e) => e.id), await expectedIds({ modifiedSince: t2 }, -1));
    assert.ok(withDeletions.body.events.some((e) => e.id.startsWith(':_audit:')), 'audit records still merged in');
  });

  it('[XS20] an app access asking for its stream and the audit stream of another access is forbidden, no event of either store', async function () {
    const streams = [{ any: [localStreamId] }, { any: [':_audit:access-' + personalAccessId] }];
    const res = await coreRequest.get(`/${username}/events`).set('Authorization', appToken)
      .query({ streams: JSON.stringify(streams) });
    assert.strictEqual(res.status, 403, JSON.stringify(res.body));
    assert.strictEqual(res.body.error?.id, 'forbidden');
    assert.strictEqual(res.body.events, undefined, 'no event');
    // control: its own stream alone is readable
    const own = await coreRequest.get(`/${username}/events`).set('Authorization', appToken)
      .query({ streams: JSON.stringify([localStreamId]) });
    assert.strictEqual(own.status, 200, JSON.stringify(own.body));
  });
});
