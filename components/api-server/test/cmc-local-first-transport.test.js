/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
/* global initTests, initCore, getNewFixture, assert, cuid */

const { getPeerTransportForTests, setPeerTransportForTests } = require('business/src/outbound/peerFetch.ts');

/**
 * [LDFT] The CMC notices and the group-member sweep reach an account of this
 * core in-process (the core's own public URL may be out of its reach), any
 * other account through the guarded peer transport.
 */
describe('[LDFT] CMC notices to an account of this core: the local-first transport', function () {
  let fixtures, config, username, token, previousTransport, network;

  before(async function () {
    await initTests();
    await initCore();
    config = await require('@pryv/boiler').getConfig();
    fixtures = getNewFixture();
    username = 'ldft-' + cuid().slice(-8).toLowerCase();
    const user = await fixtures.user(username);
    await user.stream({ id: 'ldft-s', name: 'S' });
    token = cuid();
    await user.access({ type: 'app', token, name: 'ldft-app', permissions: [{ streamId: 'ldft-s', level: 'contribute' }] });
    previousTransport = getPeerTransportForTests();
    setPeerTransportForTests(async (url) => { network.push(String(url)); return Response.json({}, { status: 418 }); });
  });

  beforeEach(function () { network = []; });

  after(async function () {
    setPeerTransportForTests(previousTransport);
    await fixtures.clean();
  });

  function eventsUrl (name) {
    return config.get('service:api').replace('{username}', name) + 'events';
  }

  const post = (body) => ({ method: 'POST', headers: { authorization: token, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('[LDFT1] the member sweep\'s fetch: an account of this core in-process, any other through the peer transport', async function () {
    // The sweep's own fetch: bound to the API of the method family that built
    // it, whatever application instance other suites created since.
    const { sweepFetch } = require('api-server/src/methods/helpers/cmcMemberSweep.ts');
    // As in a full run, where a suite made another application the singleton:
    // the singleton's API here registers no method.
    const singleton = require('api-server/src/application.ts').getApplication();
    const savedApi = singleton.api;
    singleton.api = { call: (_context, _params, cb) => cb(Object.assign(new Error('Invalid method id'), { id: 'invalid-method', httpStatus: 404 })), has: () => false };
    let local;
    try {
      local = await sweepFetch(eventsUrl(username), post({ streamIds: ['ldft-s'], type: 'note/txt', content: 'ldft' }));
    } finally {
      singleton.api = savedApi;
    }
    assert.strictEqual(local.status, 201, JSON.stringify(await local.json()));
    assert.deepStrictEqual(network, [], 'no network call for an account of this core');

    let outcome;
    try {
      outcome = (await sweepFetch(eventsUrl('ldft-nobody-' + cuid().slice(-6).toLowerCase()), post({ streamIds: ['x'], type: 'note/txt', content: 'x' }))).status;
    } catch (err) {
      outcome = err.code;
    }
    assert.ok(network.length === 1 || outcome === 'EPEERREFUSED', 'another account goes to the peer transport: ' + outcome + ' ' + JSON.stringify(network));
    assert.notStrictEqual(outcome, 201);
  });

  it('[LDFT2] every CMC notice and the sweep are given the local-first fetch (update and delete hooks, detach notice, sweep and its dispatch)', function () {
    const src = (file) => fs.readFileSync(path.resolve(import.meta.dirname, '../src/methods', file), 'utf8');
    const sites = [
      ['accesses.ts', 'cmc.createAccessesUpdatePostHook({'],
      ['accesses.ts', 'cmc.createAccessesDeletePostHook({'],
      ['delegations.ts', 'cmc.createAccessesDeletePostHook({'],
      ['helpers/cmcMemberSweep.ts', 'const dispatchDeps = {'],
      ['helpers/cmcMemberSweep.ts', 'cmc.createMemberSweep({']
    ];
    for (const [file, opening] of sites) {
      const source = src(file);
      const at = source.indexOf(opening);
      assert.ok(at >= 0, file + ': ' + opening + ' not found');
      const fetch = /\bfetch:\s*([^,\n]+)/.exec(source.slice(at, at + 2000))?.[1];
      assert.match(String(fetch), /^(localFirstFetch\(|sweepFetch$|cmcDeliveryFetch$)/, file + ' ' + opening + ' uses ' + fetch);
    }
  });
});
