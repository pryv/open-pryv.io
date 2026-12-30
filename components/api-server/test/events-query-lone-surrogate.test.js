/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

// A string holding a lone UTF-16 surrogate cannot be stored nor compared as
// JSON text by every engine (PostgreSQL's jsonb refuses the escape), so a
// `content` / `clientData` condition carrying one is refused as malformed on
// every engine, while a well-formed surrogate pair (an emoji) still matches.
describe('[QSUR] events.get conditions with lone surrogates', function () {
  this.timeout(60_000);

  let fixtures, username, token;
  const eventId = cuid();
  const tagged = 'sur😀ok'; // 'sur', an emoji (a surrogate pair), 'ok'

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = 'qsur-' + cuid().slice(-8);
    token = cuid();
    const user = await fixtures.user(username);
    await user.access({ token, type: 'personal' });
    await user.session(token);
    await user.stream({ id: 'sur', name: 'sur' });
    await user.event({ id: eventId, streamIds: ['sur'], type: 'note/txt', content: tagged, clientData: { tag: tagged } });
  });

  after(async function () {
    if (fixtures != null) {
      try { await fixtures.clean(); } catch (_e) { /* best-effort */ }
    }
  });

  function get (field, conditions) {
    return coreRequest.get('/' + username + '/events').set('Authorization', token)
      .query({ [field]: JSON.stringify(conditions) });
  }

  const pathFor = (field) => field === 'content' ? '$' : 'tag';
  const lone = { high: 'a\ud800b', low: 'a\udc00b', 'trailing high': 'ab\ud83d', 'reversed pair': 'a\ude00\ud83db' };

  function conditionsWith (field, op, value) {
    const path = pathFor(field);
    if (op === 'in') return [{ path, in: ['ok', value] }];
    return [{ path, [op]: value }];
  }

  function assertRefused (res, label, message = /lone UTF-16 surrogate/) {
    assert.strictEqual(res.status, 400, label + ': ' + res.status + ' ' + JSON.stringify(res.body));
    assert.strictEqual(res.body.error.id, 'invalid-parameters-format', label);
    assert.match(res.body.error.message, message, label);
  }

  it('[QSUR1] a lone surrogate in an `eq`, `neq`, `in` or `prefix` value is refused with a 400', async function () {
    for (const field of ['clientData', 'content']) {
      for (const op of ['eq', 'neq', 'in', 'prefix']) {
        for (const [kind, value] of Object.entries(lone)) {
          const res = await get(field, conditionsWith(field, op, value));
          assertRefused(res, `${field} ${op} ${kind}`);
        }
      }
    }
  });

  it('[QSUR2] a lone surrogate in a condition path is refused with a 400', async function () {
    for (const field of ['clientData', 'content']) {
      const res = await get(field, [{ path: 'a\ud800', exists: true }]);
      assertRefused(res, field + ' path', /invalid path/);
    }
  });

  it('[QSUR3] a lone surrogate in a batch call condition is refused', async function () {
    // native arrays: the batch's own parameters hold the surrogate
    const res = await coreRequest.post('/' + username).set('Authorization', token)
      .send([{ method: 'events.get', params: { clientData: [{ path: 'tag', in: ['a\udc00'] }] } }]);
    assertRefused(res, 'batch, native');
    // stringified conditions, as in a query string: refused by the call itself
    const stringified = await coreRequest.post('/' + username).set('Authorization', token)
      .send([{ method: 'events.get', params: { content: JSON.stringify([{ path: '$', in: ['a\ud800'] }]) } }]);
    assert.strictEqual(stringified.status, 200, JSON.stringify(stringified.body));
    const result = stringified.body.results[0];
    assert.strictEqual(result.error?.id, 'invalid-parameters-format', JSON.stringify(result));
    assert.match(result.error.message, /lone UTF-16 surrogate/);
  });

  it('[QSUR4] a value with a well-formed surrogate pair still finds the event', async function () {
    for (const field of ['clientData', 'content']) {
      const path = pathFor(field);
      for (const conditions of [
        [{ path, eq: tagged }],
        [{ path, in: ['ok', tagged] }],
        [{ path, prefix: 'sur😀' }]
      ]) {
        const res = await get(field, conditions);
        assert.strictEqual(res.status, 200, JSON.stringify(conditions) + ' ' + JSON.stringify(res.body));
        assert.deepStrictEqual(res.body.events.map((e) => e.id), [eventId], field + ' ' + JSON.stringify(conditions));
      }
    }
  });
});
