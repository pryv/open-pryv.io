/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const helpers = require('./helpers');
const server = helpers.dependencies.instanceManager;
const assert = require('node:assert');
const http = require('node:http');
const { getConfig } = require('@pryv/boiler');
const testData = helpers.data;

/**
 * A site of the platform store whose name an account holds is not served on
 * the core (the API workers leave it out): the previews worker, which serves
 * no site, gives that host back to the account as well, so the account's
 * previews answer on `<username>.<domain>`.
 */
describe('[PVHS] previews on the host of an account a site of the platform store names', function () {
  this.timeout(60000);
  const DOMAIN = 'pvhs.test';
  const PROXY = { proxy: 'https://pvhs-row.example.net/' };
  const user = structuredClone(testData.users[0]);
  const token = testData.accesses[2].token;
  const event = testData.events[2]; // picture/attached
  const by = { kind: 'cli', coreId: 'pvhs' };
  let db, pc;

  before(async function () {
    assert.match(user.username, /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
    await testData.resetUsers();
    await new Promise((resolve, reject) => testData.resetAccesses((err) => (err ? reject(err) : resolve())));
    await new Promise((resolve, reject) => testData.resetEvents((err) => (err ? reject(err) : resolve())));
    const storages = require('storages');
    if (storages.platformDB == null) await storages.init(await getConfig());
    db = storages.platformDB;
    pc = require('business/src/platformConfig/index.ts');
    // The row reaches the store although an account holds one of its names (a forced write, or the account created after it).
    await pc.setEntry(db, 'hostedSites', { [user.username]: PROXY, pvhsfree: PROXY }, by);
    const settings = structuredClone(helpers.dependencies.settings);
    settings.dnsLess = Object.assign({}, settings.dnsLess, { isActive: false });
    settings.dns = Object.assign({}, settings.dns, { domain: DOMAIN });
    await server.ensureStartedAsync(settings);
  });

  after(async function () {
    if (pc != null) await pc.unsetEntry(db, 'hostedSites', by);
    await server.stopAsync();
  });

  function get (path, host) {
    const url = new URL(server.url);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: url.hostname, port: url.port, path, headers: { host } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('[PVHS1] the account\'s host is rewritten for the account; a site served stays a site', async function () {
    const account = await get(`/events/${event.id}?w=64&auth=${token}`, `${user.username}.${DOMAIN}`);
    assert.strictEqual(account.status, 200, account.body.toString().slice(0, 200));
    assert.strictEqual(account.type, 'image/jpeg');
    const site = await get(`/events/${event.id}?w=64&auth=${token}`, `pvhsfree.${DOMAIN}`);
    assert.strictEqual(site.status, 404, 'not read as an account: ' + site.body.toString().slice(0, 200));
  });
});
