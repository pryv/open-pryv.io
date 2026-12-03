/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * The consent offer of an OAuth client is read through the guarded client,
 * end to end (real sockets): a host name that resolves to a loopback address is
 * refused, one of this platform's own names is called, a redirect is not
 * followed. The literal addresses and `http:` are covered in the oauth2 component.
 */

/* global initTests, assert, injectTestConfigSnapshot */

const http = require('node:http');
const { resolveOffer, clearOfferCache } = require('oauth2/src/offerResolver.ts');
const { setPeerTransportForTests, getPeerTransportForTests } = require('business/src/outbound/peerFetch.ts');

describe('[OFRR] the offer read of /oauth2/authorize', function () {
  let server, port, previous, restoreConfig;
  let requests = [];
  let answer;

  before(async function () {
    await initTests();
    previous = getPeerTransportForTests();
    setPeerTransportForTests(null); // the guarded client itself
    server = http.createServer((req, res) => { requests.push(req.url); answer(res); });
    await new Promise((resolve) => server.listen(0, 'localhost', resolve));
    port = server.address().port;
  });

  after(async function () {
    setPeerTransportForTests(previous);
    if (server != null) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(function () { clearOfferCache(); requests = []; });

  afterEach(function () { restoreConfig?.(); restoreConfig = null; });

  const offer = (res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ events: [{ id: 'offer-1', type: 'consent/request-cmc', content: { capabilityId: 'c', request: { title: { en: 't' }, consent: { en: 'c' }, permissions: [{ streamId: 'health', level: 'read' }] } } }] }));
  };
  const read = () => resolveOffer({ offerName: 'study', capabilityUrl: 'http://tok@localhost:' + port + '/' });
  const strict = (extra = {}) => injectTestConfigSnapshot({ cmc: { allowedPrivateHosts: [] }, cluster: { allowInsecurePeerUrl: true }, ...extra });

  it('[OFRR1] a name that resolves to a private address is refused, before any request', async function () {
    restoreConfig = strict();
    answer = offer;
    await assert.rejects(read(), (e) => e.cmcErrorId === 'cmc-capability-destination-refused' && !e.message.includes('localhost'));
    assert.deepStrictEqual(requests, []);
  });

  it('[OFRR2] a name of this platform is called, wherever it resolves', async function () {
    restoreConfig = strict({ core: { url: 'http://localhost:' + port + '/' } });
    answer = offer;
    assert.strictEqual((await read()).offerEventId, 'offer-1');
    assert.strictEqual(requests.length, 1);
  });

  it('[OFRR3] a redirect is not followed; a failing host is reported without its answer', async function () {
    restoreConfig = strict({ core: { url: 'http://localhost:' + port + '/' } });
    answer = (res) => { res.writeHead(302, { location: 'http://localhost:' + port + '/elsewhere' }); res.end(); };
    await assert.rejects(read(), (e) => e.cmcErrorId === 'cmc-capability-destination-refused');
    assert.strictEqual(requests.length, 1);
    answer = (res) => { res.writeHead(503); res.end('{}'); };
    await assert.rejects(read(), (e) => e.message === 'offer "study" cannot be resolved: it could not be read');
  });
});
