/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ETSR] where the event types catalogue is loaded from: the platform store's
 * value first (guarded: https, public hosts, no redirect), then the core's
 * local value when it differs; a failing store value falls back to the local
 * one; the load state shows an upstream failure by its status class only.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Config, PLATFORM_STORE_SCOPE } = require('@pryv/boiler/src/config.ts');
const { eventTypesSources } = require('business/src/platformConfig/index.ts');
const { TypeRepository, _resetEventTypesLoadStateForTests, getEventTypesLoadState } = require('business/src/types.ts');

const noop = () => {};
const logging = { getLogger: () => ({ debug: noop, warn: noop, info: noop, error: noop }), initLoggerWithConfig: noop };

describe('[ETSR] event types sources', function () {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'etsr-')); });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    _resetEventTypesLoadStateForTests();
  });

  function config (local) {
    fs.writeFileSync(path.join(dir, 'default-config.yml'), 'http:\n  port: 3000\n');
    fs.writeFileSync(path.join(dir, 'override-config.yml'), JSON.stringify(local == null ? {} : { service: { eventTypes: local } }));
    return new Config().initSync({ baseConfigDir: dir }, logging);
  }

  it('[ETSR1] no row: the local value; a row: the row (guarded) then the local value; a row equal to the local value: not guarded', () => {
    const c = config('https://local.example.com/types.json');
    assert.deepEqual(eventTypesSources(c), [{ url: 'https://local.example.com/types.json', guarded: false }]);
    c.replaceScopeConfig(PLATFORM_STORE_SCOPE, { service: { eventTypes: 'https://store.example.com/types.json' } });
    assert.deepEqual(eventTypesSources(c), [
      { url: 'https://store.example.com/types.json', guarded: true },
      { url: 'https://local.example.com/types.json', guarded: false }
    ]);
    c.replaceScopeConfig(PLATFORM_STORE_SCOPE, { service: { eventTypes: 'https://local.example.com/types.json' } });
    assert.deepEqual(eventTypesSources(c), [{ url: 'https://local.example.com/types.json', guarded: false }]);
    assert.deepEqual(eventTypesSources(config(null)), []);
  });

  it('[ETSR2] a guarded URL is refused before any connection: http, credentials, loopback, private and link-local hosts', async () => {
    const repo = new TypeRepository();
    for (const url of ['http://example.com/types.json', 'https://u:p@example.com/types.json', 'https://127.0.0.1/types.json',
      'https://localhost/types.json', 'https://10.1.2.3/types.json', 'https://169.254.169.254/latest', 'https://[::1]/types.json']) {
      await assert.rejects(repo.tryUpdate(url, '0', { guarded: true }), /refused: /, url);
    }
  });

  it('[ETSR3] the sources are tried in order: a failing store value falls back to the next one, reported', async () => {
    const repo = new TypeRepository();
    const fallbacks = [];
    const missing = 'file://' + path.join(dir, 'missing.json');
    await assert.rejects(
      repo.tryUpdateFrom([{ url: 'https://127.0.0.1/types.json', guarded: true }, { url: missing, guarded: false }], '0',
        (failed, next, err) => fallbacks.push({ failed, next, message: err.message })),
      /missing\.json/, 'the last failure is the one thrown');
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0].failed, 'https://127.0.0.1/types.json');
    assert.equal(fallbacks[0].next, missing);
    assert.match(fallbacks[0].message, /private, loopback or link-local/);
  });

  it('[ETSR5] the guarded lookup refuses a name with any private, loopback or link-local address, and answers both lookup forms', async () => {
    const { guardedLookup, _setGuardedResolverForTests } = require('business/src/types.ts');
    const answer = (addresses) => (host, opts, cb) => { assert.equal(opts.all, true); cb(null, addresses); };
    const run = (options) => new Promise((resolve) => guardedLookup('types.example.com', options, (err, address, family) => resolve({ err, address, family })));
    try {
      _setGuardedResolverForTests(answer([{ address: '93.184.216.34', family: 4 }]));
      assert.deepEqual(await run({}), { err: null, address: '93.184.216.34', family: 4 });
      assert.deepEqual((await run({ all: true })).address, [{ address: '93.184.216.34', family: 4 }]);
      for (const bad of [[{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }], [{ address: '::1', family: 6 }],
        [{ address: '169.254.169.254', family: 4 }], [{ address: '::ffff:127.0.0.1', family: 6 }], []]) {
        _setGuardedResolverForTests(answer(bad));
        assert.match((await run({})).err?.message ?? '', /^refused: /, JSON.stringify(bad));
      }
    } finally {
      _setGuardedResolverForTests(null);
    }
  });

  it('[ETSR6] a store URL whose name resolves to a refused address at connection time never connects (no second resolution)', async () => {
    const { _setGuardedResolverForTests } = require('business/src/types.ts');
    let connections = 0;
    let resolutions = 0;
    const server = http.createServer((req, res) => res.end('{}'));
    server.on('connection', () => { connections++; });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    _setGuardedResolverForTests((host, opts, cb) => { resolutions++; cb(null, [{ address: '127.0.0.1', family: 4 }]); });
    try {
      const url = 'https://rebind.example.com:' + server.address().port + '/types.json';
      await assert.rejects(new TypeRepository().tryUpdate(url, '0', { guarded: true }), /private, loopback or link-local/);
      assert.equal(resolutions, 1, 'one resolution, made by the connection');
      assert.equal(connections, 0);
    } finally {
      _setGuardedResolverForTests(null);
      server.close();
    }
  });

  describe('a guarded fetch that connects (a local TLS server, its loopback address allowed for the test)', function () {
    this.timeout(30000);
    const https = require('node:https');
    const { guardedGetJson, _setGuardedResolverForTests, _setGuardedFetchForTests } = require('business/src/types.ts');
    const HOST = 'types.example.com';
    let server, port, handler, ca;
    const requests = [];

    before(async () => {
      const { generate } = require('business/src/acme/selfSignedPlaceholder.ts');
      const { keyPem, certPem } = generate({ commonName: HOST, altNames: [HOST] });
      ca = certPem;
      server = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
        requests.push({ url: req.url, headers: req.headers });
        handler(req, res);
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = server.address().port;
      _setGuardedResolverForTests((host, opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]));
      _setGuardedFetchForTests({ isRefused: () => false, ca, maxBytes: 1024 });
    });
    after(() => {
      _setGuardedResolverForTests(null);
      _setGuardedFetchForTests(null);
      server.close();
    });
    beforeEach(() => { requests.length = 0; });

    const get = (pathAndQuery) => guardedGetJson('https://' + HOST + ':' + port + pathAndQuery, 'Pryv.io/test', new AbortController().signal);

    it('[ETSR7] a 2xx answer: its JSON, the path and query, the user agent, no compression asked', async () => {
      handler = (req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"types":{"a/b":{"type":"string"}}}'); };
      assert.deepEqual(await get('/types.json?v=2'), { types: { 'a/b': { type: 'string' } } });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, '/types.json?v=2');
      assert.equal(requests[0].headers['user-agent'], 'Pryv.io/test');
      assert.equal(requests[0].headers['accept-encoding'], undefined);
    });

    it('[ETSR8] a redirect is a failure by its status class, and is not followed', async () => {
      handler = (req, res) => { res.statusCode = 302; res.setHeader('location', 'https://' + HOST + ':' + port + '/elsewhere.json'); res.end(); };
      await assert.rejects(get('/types.json'), /HTTP 3xx/);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(requests.map((r) => r.url), ['/types.json'], 'one request only');
    });

    it('[ETSR9] an answer larger than the cap, or not JSON, is refused', async () => {
      handler = (req, res) => res.end('[' + '1,'.repeat(2000) + '1]');
      await assert.rejects(get('/big.json'), /larger than 1024 bytes/);
      handler = (req, res) => res.end('<html>not json</html>');
      await assert.rejects(get('/page.html'), SyntaxError);
    });

    it('[ETSR10] the server certificate is verified: an untrusted one is refused before any request', async () => {
      _setGuardedFetchForTests({ isRefused: () => false, maxBytes: 1024 });
      try {
        handler = (req, res) => res.end('{}');
        await assert.rejects(get('/types.json'), (err) => typeof err.code === 'string' && /CERT|SELF_SIGNED|UNABLE/.test(err.code));
        assert.equal(requests.length, 0);
      } finally {
        _setGuardedFetchForTests({ isRefused: () => false, ca, maxBytes: 1024 });
      }
    });
  });

  it('[ETSR4] an upstream failure is shown by its status class only', async () => {
    const server = http.createServer((req, res) => { res.statusMessage = 'Internal Detail 42'; res.statusCode = 404; res.end('<html>secret page</html>'); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = 'http://127.0.0.1:' + server.address().port + '/types.json';
      await assert.rejects(new TypeRepository().tryUpdate(url, '0'), /HTTP 4xx/);
      const state = getEventTypesLoadState();
      assert.match(state.lastError, /HTTP 4xx/);
      assert.ok(!/Internal Detail|\b404\b|secret/.test(state.lastError), state.lastError);
    } finally {
      server.close();
    }
  });
});
