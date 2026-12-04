/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Resolving the stored scopes of a webhook again: a scope the access is
 * refused now is dropped, a failure of the server is thrown (the stored
 * scopes must not be lost to a passing failure).
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { reprepareWebhookScopes } = require('../../src/methods/helpers/webhookScopes.ts');

/* global assert */

const stored = {
  watch: { kind: 'accesses', query: { types: ['note/txt'] }, prepared: { types: ['note/txt'] } }
};

describe('[WHRP] webhook scopes resolved again', function () {
  it('[WHRP1] a scope refused to the access now is dropped', async function () {
    const context = { access: { isPersonal: () => false } };
    const kept = await reprepareWebhookScopes(context, stored);
    assert.deepStrictEqual(kept, {});
  });

  it('[WHRP2] a scope still in reach is kept', async function () {
    const context = { access: { isPersonal: () => true } };
    const kept = await reprepareWebhookScopes(context, stored);
    assert.deepStrictEqual(Object.keys(kept), ['watch']);
    assert.deepStrictEqual(kept.watch.prepared, { types: ['note/txt'] });
  });

  it('[WHRP3] a failure that is not a refusal is thrown, the scope is not dropped', async function () {
    const context = { access: { isPersonal: () => { throw new Error('storage unreachable'); } } };
    await assert.rejects(() => reprepareWebhookScopes(context, stored), /storage unreachable/);
  });
});
