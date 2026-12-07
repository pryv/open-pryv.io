/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2 session glue, driven directly with stubbed storage: which grant
 * introspection reads, and which access the DPoP binding may write.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { createIntrospect } = require('../../../src/routes/oauth2/introspect.ts');
const { createSessions } = require('../../../src/routes/oauth2/sessions.ts');

const NOW_S = () => Date.now() / 1000;

function glueEnv (accesses) {
  const logger = { warn () {}, debug () {}, info () {} };
  return { config: { get: () => undefined }, storageLayer: { accesses }, logger, apiRead: null, apiWrite: null };
}

describe('[OSGL] OAuth2 session glue', function () {
  it('[OSGL1] introspection reads the grant the session row names, not the index row\'s copy', async function () {
    const session = {
      id: 'session-1',
      type: 'app',
      name: 'oauth:client-1',
      expires: NOW_S() + 3600,
      created: NOW_S(),
      permissions: [],
      clientData: { oauth: { dataGrantId: 'grant-a' } }
    };
    const asked = [];
    const sessions = {
      resolveUsername: async () => 'alice',
      findOAuthSessionAccess: async () => session,
      readDataGrantHead: async (_userId, _username, grantId) => {
        asked.push(grantId);
        if (grantId !== 'grant-a') {
          const revoked = new Error('revoked');
          revoked.code = 'data-grant-revoked';
          throw revoked;
        }
        return { id: 'grant-a' };
      },
      grantSubject: (grant) => ({ subject: 'subject-of-' + grant.id, aliased: false }),
      storedSessionPermissions: (p) => p ?? []
    };
    const { introspectAccess } = createIntrospect(glueEnv({}), sessions);
    const answer = await introspectAccess({ userId: 'u1', accessId: 'session-1', clientId: 'client-1', dataGrantAccessId: 'grant-b' });
    assert.deepStrictEqual(asked, ['grant-a']);
    assert.ok(answer != null, 'the session of a live grant is active');
    assert.strictEqual(answer.subject, 'subject-of-grant-a');

    // A session row without a grant id falls back to the index row's copy.
    delete session.clientData.oauth.dataGrantId;
    asked.length = 0;
    assert.strictEqual(await introspectAccess({ userId: 'u1', accessId: 'session-1', clientId: 'client-1', dataGrantAccessId: 'grant-b' }), null);
    assert.deepStrictEqual(asked, ['grant-b']);
  });

  it('[OSGL2] the DPoP binding writes only the session access of the exchanging client', async function () {
    const rows = {
      personal: { id: 'personal', type: 'personal', name: 'personal-app' },
      other: { id: 'other', type: 'app', name: 'oauth:another-client' },
      session: { id: 'session', type: 'app', name: 'oauth:client-1', clientData: { oauth: { dataGrantId: 'g' } } }
    };
    const updates = [];
    const accesses = {
      findOne: (_user, query, _opts, cb) => cb(null, rows[query.id] ?? null),
      updateOne: (_user, query, update, cb) => { updates.push({ id: query.id, update }); cb(null); }
    };
    const { bindAccessDpop } = createSessions(glueEnv(accesses));
    for (const accessId of ['personal', 'other', 'missing']) {
      await assert.rejects(bindAccessDpop({ userId: 'u-osgl', username: 'osgl', accessId, clientId: 'client-1', jkt: 'thumb' }));
    }
    assert.deepStrictEqual(updates, [], 'nothing written for an access that is not the client\'s session');

    await bindAccessDpop({ userId: 'u-osgl', username: 'osgl', accessId: 'session', clientId: 'client-1', jkt: 'thumb' });
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].id, 'session');
    assert.deepStrictEqual(updates[0].update.clientData, { oauth: { dataGrantId: 'g' }, dpop: { jkt: 'thumb' } });
  });

  it('[OSGL3] the wrong-core url of introspection, revocation and token exchange: null for a core with no usable url, this core\'s own in any spelling included', async function () {
    const { platform } = require('platform');
    const urls = { 'core-a': 'https://core-a.example.com/', 'core-b': 'https://core-b.example.com/', 'core-c': 'HTTPS://Core-A.example.com:443', 'core-d': 'null/' };
    const fake = { coreId: 'core-a', coreUrl: null, coreIdToUrl: (id) => urls[id] ?? '' };
    // an own property, hiding the class method, removed below
    platform.init = async () => fake;
    try {
      const { coreUrlFor } = createIntrospect(glueEnv({}), {});
      assert.strictEqual(await coreUrlFor('core-b'), 'https://core-b.example.com/');
      for (const id of ['core-c', 'core-d', 'core-e']) assert.strictEqual(await coreUrlFor(id), null, id);
    } finally {
      delete platform.init;
    }
  });
});
