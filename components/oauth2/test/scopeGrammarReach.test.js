/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [RFOG] OAuth2: a registry client's offer on the account's app scope streams.
 * Only `read`, only on a user-creatable stream of `:_cmc:apps:`, only with
 * `relationshipReach: allowed` in the same offer, and only for a client row
 * registered for that feature (`allowFeatures`).
 */

import assert from 'node:assert/strict';
import * as extension from '../src/extension.ts';
import * as scopeGrammar from '../src/scopeGrammar.ts';
import { checkedClientRow, VETTED_FIELDS, REGISTRY_OPT_IN_FEATURES } from '../src/clientRegistry.ts';

const BASE = {
  clientId: 'reach-app',
  kind: 'registry',
  redirectUris: ['https://app.example.com/redirect'],
  grantTypes: ['authorization_code'],
  tokenEndpointAuthMethod: 'none',
  subjectType: 'public',
  anyAudience: true,
  updatedAt: 1,
};

// Tokens: `reach` (the feature allowed), `<level>/<streamId>`.
function grammar () {
  return {
    apiVersion: 1,
    name: 'toy-reach',
    scopeGrammar: {
      parse (scopeString) {
        const tokens = [...new Set(scopeString.split(/\s+/).filter((t) => t !== ''))];
        const permissions = tokens.map((t) => {
          if (t === 'reach') return { feature: 'relationshipReach', setting: 'allowed' };
          const slash = t.indexOf('/');
          return { streamId: t.slice(slash + 1), level: t.slice(0, slash) };
        });
        return { ok: true, tokens, offer: { permissions } };
      },
      echo ({ requestedTokens }) { return requestedTokens; },
    },
  };
}

let counter = 0;
function resolve (registered, requested, client = {}) {
  const row = { ...BASE, scope: registered.split(' '), allowFeatures: ['relationshipReach'], ...client, updatedAt: ++counter };
  const orig = console.error;
  console.error = () => {};
  try {
    return scopeGrammar.resolveRequestedScope(row, requested);
  } finally {
    console.error = orig;
  }
}

describe('[RFOG] OAuth2: registry offers on app scope streams', () => {
  beforeEach(() => {
    extension.setExtension(grammar());
    scopeGrammar._resetForTests();
  });
  afterEach(() => {
    extension._resetForTests();
  });

  it('[RFO1] an app scope stream at read is refused without the feature and accepted with it', () => {
    const without = resolve('read/:_cmc:apps:study:a', 'read/:_cmc:apps:study:a');
    assert.equal(without.ok, false);
    assert.match(without.description, /account or system stream/);
    const ok = resolve('reach read/:_cmc:apps:study:a', 'reach read/:_cmc:apps:study:a');
    assert.equal(ok.ok, true, ok.description);
    const root = resolve('reach read/:_cmc:apps:study', 'reach read/:_cmc:apps:study');
    assert.equal(root.ok, true, root.description);
  });

  it('[RFO2] contribute and create-only on an app scope stream are refused with the feature', () => {
    for (const level of ['contribute', 'create-only']) {
      const r = resolve(`reach ${level}/:_cmc:apps:study:a`, `reach ${level}/:_cmc:apps:study:a`);
      assert.equal(r.ok, false, level);
    }
  });

  it('[RFO3] the inbox, the internal subtree, the apps root and a chats / collectors segment are refused with the feature', () => {
    for (const id of [':_cmc:inbox', ':_cmc:_internal:x', ':_cmc:_internal', ':_cmc:apps', ':_cmc:apps:', ':_cmc:apps::x', ':_cmc:',
      ':_cmc:apps:study:chats', ':_cmc:apps:study:a:chats:bob', ':_cmc:apps:study:collectors', ':local::_cmc:apps:study:collectors:x',
      ':local::_cmc:inbox']) {
      const r = resolve(`reach read/${id}`, `reach read/${id}`);
      assert.equal(r.ok, false, id);
    }
    // the local-store spelling of an admitted stream passes
    const local = resolve('reach read/:local::_cmc:apps:study', 'reach read/:local::_cmc:apps:study');
    assert.equal(local.ok, true, local.description);
  });

  it('[RFO4] the feature is refused for a row not registered for it (request and maximum set); allowFeatures accepts it and is vetted', () => {
    const request = resolve('reach read/data', 'reach read/data', { allowFeatures: [] });
    assert.equal(request.ok, false);
    assert.match(request.description, /may not be given relationshipReach/);
    // the maximum set alone holds it: every request of the client is refused
    const max = resolve('reach read/data', 'read/data', { allowFeatures: undefined });
    assert.equal(max.ok, false);
    // registered: the request passes
    assert.equal(resolve('reach read/data', 'reach read/data').ok, true);
    // a forbidden entry needs no registration
    assert.deepEqual([...REGISTRY_OPT_IN_FEATURES], ['relationshipReach']);
    // the row accepts the name; allowFeatures is a vetted field
    const row = checkedClientRow({ ...BASE, scope: ['read/data'], allowFeatures: ['relationshipReach', 'webhooks'] }, 2);
    assert.deepEqual(row.allowFeatures, ['relationshipReach', 'webhooks']);
    assert.throws(() => checkedClientRow({ ...BASE, scope: ['read/data'], allowFeatures: ['selfAudit'] }, 2), /allowFeatures may only list/);
    assert.ok(VETTED_FIELDS.includes('allowFeatures'));
  });
});
