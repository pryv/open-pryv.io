/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert');
const http = require('node:http');
const cuid = require('cuid');
const { spawnContext, produceStorageConnection } = require('./test-helpers');
const { databaseFixture } = require('test-helpers');
const { getConfig } = require('@pryv/boiler');

/**
 * A site of the platform store whose name an account holds is not served on
 * the core (the API workers leave it out): the HFS worker, which serves no
 * site, gives that host back to the account as well, so the account's series
 * answer on `<username>.<domain>`.
 */
describe('[HFHS] series on the host of an account a site of the platform store names', function () {
  this.timeout(60000);
  const DOMAIN = 'hfhs.test';
  const PROXY = { proxy: 'https://hfhs-row.example.net/' };
  const username = 'hfhs' + cuid().slice(-10).toLowerCase();
  const eventId = cuid();
  const token = cuid();
  const by = { kind: 'cli', coreId: 'hfhs' };
  let pryv, server, db, pc;

  before(async function () {
    pryv = databaseFixture(await produceStorageConnection());
    const user = await pryv.user(username, {});
    const streamId = cuid();
    await user.stream({ id: streamId });
    await user.event({ id: eventId, type: 'series:mass/kg', streamIds: [streamId] });
    await user.access({ token, type: 'personal' });
    await user.session(token);
    const storages = require('storages');
    if (storages.platformDB == null) await storages.init(await getConfig());
    db = storages.platformDB;
    pc = require('business/src/platformConfig/index.ts');
    // The row reaches the store although an account holds one of its names (a forced write, or the account created after it).
    await pc.setEntry(db, 'hostedSites', { [username]: PROXY, hfhsfree: PROXY }, by);
    server = await spawnContext.spawn({ dnsLess: { isActive: false }, dns: { domain: DOMAIN } });
  });

  after(async function () {
    if (pc != null) await pc.unsetEntry(db, 'hostedSites', by);
    if (server != null) await server.stop();
    if (pryv != null) await pryv.clean();
  });

  function get (path, host) {
    const url = new URL(server.baseUrl);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: url.hostname, port: url.port, path, headers: { host, authorization: token } }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('[HFHS1] the account\'s host is rewritten for the account; a site served stays a site', async function () {
    const account = await get(`/events/${eventId}/series`, `${username}.${DOMAIN}`);
    assert.strictEqual(account.status, 200, account.body);
    assert.ok(Array.isArray(JSON.parse(account.body).points), account.body);
    const site = await get(`/events/${eventId}/series`, `hfhsfree.${DOMAIN}`);
    assert.strictEqual(site.status, 404, 'not read as an account: ' + site.body);
  });
});
