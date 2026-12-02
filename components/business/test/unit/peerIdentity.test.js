/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const {
  endpointIdentity,
  templateProblem,
  isAnchored,
  trustedPeersProblems,
  createPeerIdentityVerifier,
  resetPeerIdentityCacheForTests,
  REFETCH_AFTER_MS,
  UNREACHABLE_TTL_MS,
  TEMPLATE_TTL_MS,
} = require('../../src/outbound/peerIdentity.ts');
const { describeCmcConfig } = require('../../src/outbound/peerFetch.ts');

function json (status, body) {
  return { status, text: async () => JSON.stringify(body) };
}

/** A fetch answering service info per URL from `routes` (url -> answer or function). */
function fakeFetch (routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push(url);
    assert.equal(init?.headers?.authorization, undefined, 'no credentials are sent');
    const r = routes[url];
    if (r == null) return json(404, { error: 'not found' });
    if (typeof r === 'function') return await r(url);
    return r;
  };
  fn.calls = calls;
  return fn;
}

function verifierWith ({ routes = {}, localHost = 'local.example', localApi = 'https://{username}.local.example/', trustedPeers = [], allowInsecure = false, clock } = {}) {
  const fetch = fakeFetch(routes);
  const verify = createPeerIdentityVerifier({
    fetch,
    settings: () => ({ localHost, localApi, trustedPeers, allowInsecure }),
    now: clock != null ? () => clock.t : undefined,
  });
  return { verify, fetch };
}

describe('[PIDV] counterparty identity bound to its endpoint (peerIdentity)', function () {
  beforeEach(() => resetPeerIdentityCacheForTests());
  after(() => resetPeerIdentityCacheForTests());

  it('[PIDV1] endpointIdentity drops credentials, query, trailing slashes and the default port', function () {
    assert.equal(endpointIdentity('https://tok@Bob.Example.com:443/a/b//'), 'https://bob.example.com/a/b');
    // The string verified must be the one used: no query, no fragment.
    for (const e of ['https://tok@bob.example.com/a/?x=1', 'https://bob.example.com/a#h', 'https://bob.example.com/a?', 'https://bob.example.com/a#']) {
      assert.equal(endpointIdentity(e), null, e);
    }
    assert.equal(endpointIdentity('https://bob.example.com'), 'https://bob.example.com');
    assert.equal(endpointIdentity('http://127.0.0.1:3000/bob/'), 'http://127.0.0.1:3000/bob');
    assert.equal(endpointIdentity('ftp://x/'), null);
    assert.equal(endpointIdentity('not a url'), null);
    assert.equal(endpointIdentity(null), null);
  });

  it('[PIDV2] templateProblem: {username} once, as the whole first host label or a whole path segment, https', function () {
    assert.equal(templateProblem('https://{username}.example.com/', false), null);
    assert.equal(templateProblem('https://example.com/{username}/', false), null);
    assert.equal(templateProblem('https://example.com/pryv/{username}/', false), null);
    assert.notEqual(templateProblem('http://example.com/{username}/', false), null);
    assert.equal(templateProblem('http://example.com/{username}/', true), null);
    assert.notEqual(templateProblem('https://example.com/', false), null, 'no placeholder');
    assert.notEqual(templateProblem('https://{username}.example.com/{username}/', false), null, 'twice');
    assert.notEqual(templateProblem('https://a{username}.example.com/', false), null, 'part of a label');
    assert.notEqual(templateProblem('https://x.{username}.example.com/', false), null, 'not the first label');
    assert.notEqual(templateProblem('https://example.com/u-{username}/', false), null, 'part of a segment');
    assert.notEqual(templateProblem('https://example.com/{username}/?a=1', false), null, 'query');
    assert.notEqual(templateProblem('https://u:p@example.com/{username}/', false), null, 'credentials');
    assert.notEqual(templateProblem(42, false), null);
  });

  it('[PIDV3] anchoring: a path template on the host itself, a subdomain template on host or x.host', function () {
    assert.equal(isAnchored('https://pryv.example.com/{username}/', 'pryv.example.com'), true);
    assert.equal(isAnchored('https://pryv.example.com:8443/{username}/', 'pryv.example.com:8443'), true);
    assert.equal(isAnchored('https://pryv.example.com/{username}/', 'example.com'), false);
    assert.equal(isAnchored('https://other.example.org/{username}/', 'pryv.example.com'), false);
    assert.equal(isAnchored('https://{username}.example.com/', 'example.com'), true);
    assert.equal(isAnchored('https://{username}.example.com/', 'x.example.com'), true);
    assert.equal(isAnchored('https://{username}.example.com/', 'evil.example.com'), false);
    assert.equal(isAnchored('https://{username}.example.com/', 'example.org'), false);
  });

  it('[PIDV4] local: the platform\'s own identity host is resolved from its own template, without a call', async function () {
    const { verify, fetch } = verifierWith();
    const ok = await verify({ claimed: { username: 'Alice01', host: 'local.example' }, endpoint: 'https://tok@alice01.local.example/' });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(ok.identity, { username: 'alice01', host: 'local.example' });
    assert.equal(ok.endpointIdentity, 'https://alice01.local.example');
    assert.equal(ok.via, 'local');
    const ko = await verify({ claimed: { username: 'alice01', host: 'local.example' }, endpoint: 'https://tok@evil.example.net/' });
    assert.equal(ko.ok, false);
    assert.equal(ko.reason, 'unverified');
    assert.equal(ko.cause, 'endpoint-mismatch');
    assert.equal(ko.detail.endpoint.includes('tok'), false, 'no token in the detail');
    const other = await verify({ claimed: { username: 'bobby01', host: 'local.example' }, endpoint: 'https://tok@alice01.local.example/' });
    assert.equal(other.cause, 'endpoint-mismatch', 'another account of the same platform');
    assert.equal(fetch.calls.length, 0);
  });

  it('[PIDV5] claim syntax: malformed usernames and hosts are refused before any call', async function () {
    const { verify, fetch } = verifierWith();
    for (const claimed of [
      { username: 'ab', host: 'remote.example' },
      { username: 'a/b-cdef', host: 'remote.example' },
      { username: 'abc.def', host: 'remote.example' },
      { username: 'alice01', host: 'remote.example/path' },
      { username: 'alice01', host: 'user@remote.example' },
      { username: 'alice01', host: '' },
      { username: 42, host: 'remote.example' },
    ]) {
      const r = await verify({ claimed, endpoint: 'https://tok@remote.example/alice01/' });
      assert.equal(r.cause, 'invalid-claim', JSON.stringify(claimed));
    }
    const noEndpoint = await verify({ claimed: { username: 'alice01', host: 'remote.example' }, endpoint: 'nope' });
    assert.equal(noEndpoint.cause, 'invalid-claim');
    const withQuery = await verify({ claimed: { username: 'alice01', host: 'local.example' }, endpoint: 'https://tok@alice01.local.example/?auth=secret#x' });
    assert.equal(withQuery.cause, 'invalid-claim', 'an endpoint with a query or a fragment');
    assert.equal(JSON.stringify(withQuery.detail).includes('secret'), false, 'the query is not kept in the detail');
    // A peer-supplied claim is kept at most 256 characters long in the detail.
    const long = await verify({ claimed: { username: 'a'.repeat(5000), host: 'h'.repeat(5000) }, endpoint: 'https://tok@remote.example/x/' });
    assert.equal(long.detail.claimed.username.length, 256);
    assert.equal(long.detail.claimed.host.length, 256);
    assert.equal(fetch.calls.length, 0);
  });

  it('[PIDV6] service info: path-style platform at <host>/reg/service/info, cached', async function () {
    const { verify, fetch } = verifierWith({ routes: { 'https://remote.example/reg/service/info': json(200, { api: 'https://remote.example/{username}/' }) } });
    const r = await verify({ claimed: { username: 'alice01', host: 'remote.example' }, endpoint: 'https://tok@remote.example/alice01/' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.via, 'service-info');
    const r2 = await verify({ claimed: { username: 'bobby01', host: 'remote.example' }, endpoint: 'https://tok2@remote.example/bobby01' });
    assert.equal(r2.ok, true);
    assert.deepEqual(fetch.calls, ['https://remote.example/reg/service/info'], 'one read for two verifications');
    const r3 = await verify({ claimed: { username: 'bobby01', host: 'remote.example' }, endpoint: 'https://tok@remote.example/alice01/' });
    assert.equal(r3.cause, 'endpoint-mismatch', 'one account\'s endpoint naming another');
  });

  it('[PIDV7] service info: DNS-style platform at reg.<host>/service/info when the apex does not answer', async function () {
    const { verify, fetch } = verifierWith({ routes: { 'https://dns.example/reg/service/info': json(503, {}), 'https://reg.dns.example/service/info': json(200, { api: 'https://{username}.dns.example/' }) } });
    const r = await verify({ claimed: { username: 'alice01', host: 'dns.example' }, endpoint: 'https://tok@alice01.dns.example/' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(fetch.calls, ['https://dns.example/reg/service/info', 'https://reg.dns.example/service/info']);
  });

  it('[PIDV8] anchoring: another domain\'s template, or a subdomain posing as identity host, is refused host-not-anchored', async function () {
    const { verify } = verifierWith({
      routes: {
        'https://liar.example/reg/service/info': json(200, { api: 'https://victim.example/{username}/' }),
        'https://evil.dns.example/reg/service/info': json(200, { api: 'https://{username}.dns.example/' }),
      },
    });
    const a = await verify({ claimed: { username: 'alice01', host: 'liar.example' }, endpoint: 'https://tok@victim.example/alice01/' });
    assert.equal(a.cause, 'host-not-anchored');
    const b = await verify({ claimed: { username: 'alice01', host: 'evil.dns.example' }, endpoint: 'https://tok@alice01.dns.example/' });
    assert.equal(b.cause, 'host-not-anchored');
  });

  it('[PIDV9] an invalid template is refused service-info-invalid; no usable answer is unavailable (retryable), then cached a short while', async function () {
    const clock = { t: 1_000_000 };
    let down = true;
    const routes = {
      'https://bad.example/reg/service/info': json(200, { api: 'https://bad.example/' }),
      'https://down.example/reg/service/info': async () => { if (down) throw new Error('ECONNREFUSED'); return json(200, { api: 'https://down.example/{username}/' }); },
      'https://reg.down.example/service/info': async () => { if (down) return json(503, {}); return json(404, {}); },
    };
    const { verify, fetch } = verifierWith({ routes, clock });
    const bad = await verify({ claimed: { username: 'alice01', host: 'bad.example' }, endpoint: 'https://tok@bad.example/alice01/' });
    assert.equal(bad.cause, 'service-info-invalid');
    const off = await verify({ claimed: { username: 'alice01', host: 'down.example' }, endpoint: 'https://tok@down.example/alice01/' });
    assert.equal(off.ok, false);
    assert.equal(off.reason, 'unavailable');
    assert.equal(off.cause, 'service-info-unreachable');
    const before = fetch.calls.length;
    down = false;
    const cached = await verify({ claimed: { username: 'alice01', host: 'down.example' }, endpoint: 'https://tok@down.example/alice01/' });
    assert.equal(cached.reason, 'unavailable', 'the unreachable verdict is cached');
    assert.equal(fetch.calls.length, before);
    clock.t += UNREACHABLE_TTL_MS;
    const back = await verify({ claimed: { username: 'alice01', host: 'down.example' }, endpoint: 'https://tok@down.example/alice01/' });
    assert.equal(back.ok, true, JSON.stringify(back));
  });

  it('[PIDVA] a peerFetch refusal on every candidate is refused destination-refused (not retried); a refused first candidate falls through to the next', async function () {
    const refusing = (kind) => async () => { const e = new Error('refused'); e.code = 'EPEERREFUSED'; e.kind = kind; throw e; };
    const both = verifierWith({ routes: { 'https://private.example/reg/service/info': refusing('address'), 'https://reg.private.example/service/info': refusing('redirect') } });
    const r = await both.verify({ claimed: { username: 'alice01', host: 'private.example' }, endpoint: 'https://tok@private.example/alice01/' });
    assert.equal(r.reason, 'unverified');
    assert.equal(r.cause, 'destination-refused');
    assert.equal(r.detail.kind, 'address', 'the first refusal\'s kind');
    // An apex that redirects (a website) does not hide reg.<host>.
    const apex = verifierWith({ routes: { 'https://dns.example/reg/service/info': refusing('redirect'), 'https://reg.dns.example/service/info': json(200, { api: 'https://{username}.dns.example/' }) } });
    const ok = await apex.verify({ claimed: { username: 'alice01', host: 'dns.example' }, endpoint: 'https://tok@alice01.dns.example/' });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(apex.fetch.calls, ['https://dns.example/reg/service/info', 'https://reg.dns.example/service/info']);
    // An oversized answer on the first falls through too.
    const big = verifierWith({ routes: { 'https://dns.example/reg/service/info': refusing('too-large'), 'https://reg.dns.example/service/info': json(200, { api: 'https://{username}.dns.example/' }) } });
    assert.equal((await big.verify({ claimed: { username: 'alice01', host: 'dns.example' }, endpoint: 'https://tok@alice01.dns.example/' })).ok, true);
    // Refused then unreachable: refused (the refusal is the verdict).
    const mixed = verifierWith({ routes: { 'https://mix.example/reg/service/info': refusing('redirect'), 'https://reg.mix.example/service/info': json(503, {}) } });
    assert.equal((await mixed.verify({ claimed: { username: 'alice01', host: 'mix.example' }, endpoint: 'https://tok@mix.example/alice01/' })).cause, 'destination-refused');
  });

  it('[PIDVF] the cache is keyed by scheme and host; concurrent claims for one host share one lookup', async function () {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const routes = {
      'https://shared.example/reg/service/info': async () => { await gate; return json(200, { api: 'https://shared.example/{username}/' }); },
      'http://shared.example/reg/service/info': json(200, { api: 'http://shared.example/{username}/' }),
    };
    const { verify, fetch } = verifierWith({ routes, allowInsecure: true });
    const pending = ['alice01', 'bobby01', 'carol01'].map((u) => verify({ claimed: { username: u, host: 'shared.example' }, endpoint: 'https://t@shared.example/' + u + '/' }));
    release();
    for (const r of await Promise.all(pending)) assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(fetch.calls.filter((u) => u === 'https://shared.example/reg/service/info').length, 1, 'one lookup for three claims');
    // An http read is its own entry: it never answers an https claim, nor the reverse.
    const insecure = await verify({ claimed: { username: 'alice01', host: 'shared.example' }, endpoint: 'http://t@shared.example/alice01/' });
    assert.equal(insecure.ok, true, JSON.stringify(insecure));
    assert.equal(fetch.calls.filter((u) => u === 'http://shared.example/reg/service/info').length, 1);
  });

  it('[PIDVB] a mismatch against a cached template older than 60 s reads it again once', async function () {
    const clock = { t: 5_000_000 };
    let api = 'https://moved.example/old/{username}/';
    const { verify, fetch } = verifierWith({ routes: { 'https://moved.example/reg/service/info': async () => json(200, { api }) }, clock });
    assert.equal((await verify({ claimed: { username: 'alice01', host: 'moved.example' }, endpoint: 'https://t@moved.example/old/alice01/' })).ok, true);
    api = 'https://moved.example/new/{username}/';
    const fresh = await verify({ claimed: { username: 'alice01', host: 'moved.example' }, endpoint: 'https://t@moved.example/new/alice01/' });
    assert.equal(fresh.cause, 'endpoint-mismatch', 'a recent template is not read again');
    assert.equal(fetch.calls.length, 1);
    clock.t += REFETCH_AFTER_MS;
    const re = await verify({ claimed: { username: 'alice01', host: 'moved.example' }, endpoint: 'https://t@moved.example/new/alice01/' });
    assert.equal(re.ok, true, JSON.stringify(re));
    assert.equal(fetch.calls.length, 2);
    clock.t += TEMPLATE_TTL_MS;
    await verify({ claimed: { username: 'alice01', host: 'moved.example' }, endpoint: 'https://t@moved.example/new/alice01/' });
    assert.equal(fetch.calls.length, 3, 'an expired template is read again');
  });

  it('[PIDVC] pinned peers replace discovery; the endpoint must still match the pin', async function () {
    const { verify, fetch } = verifierWith({ trustedPeers: [{ host: 'Closed.Example', api: 'https://gw.closed.example/pryv/{username}/' }] });
    const ok = await verify({ claimed: { username: 'alice01', host: 'closed.example' }, endpoint: 'https://t@gw.closed.example/pryv/alice01/' });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.via, 'pinned');
    const ko = await verify({ claimed: { username: 'alice01', host: 'closed.example' }, endpoint: 'https://t@evil.example/pryv/alice01/' });
    assert.equal(ko.cause, 'endpoint-mismatch');
    assert.equal(fetch.calls.length, 0);
  });

  it('[PIDVD] host candidates: tried in order when the claim names no host', async function () {
    const { verify } = verifierWith({ routes: { 'https://alice01.dns.example/reg/service/info': json(404, {}), 'https://reg.alice01.dns.example/service/info': json(404, {}), 'https://dns.example/reg/service/info': json(200, { api: 'https://{username}.dns.example/' }) } });
    const r = await verify({ claimed: { username: 'alice01' }, endpoint: 'https://t@alice01.dns.example/', hostCandidates: ['alice01.dns.example', 'dns.example'] });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.identity.host, 'dns.example');
  });

  it('[PIDVE] trustedPeers config check (describeCmcConfig)', function () {
    assert.deepEqual(trustedPeersProblems(undefined, false), []);
    assert.deepEqual(trustedPeersProblems([{ host: 'a.example', api: 'https://a.example/{username}/' }], false), []);
    assert.equal(trustedPeersProblems('a.example', false).length, 1);
    assert.equal(trustedPeersProblems([{ host: 'a.example', api: 'http://a.example/{username}/' }], false).length, 1);
    assert.deepEqual(trustedPeersProblems([{ host: 'a.example', api: 'http://a.example/{username}/' }], true), []);
    assert.equal(trustedPeersProblems([{ host: 'a b', api: 'https://a.example/' }], false).length, 2);
    assert.equal(describeCmcConfig({ trustedPeers: [null] }).problems.length, 1);
    assert.deepEqual(describeCmcConfig({ trustedPeers: [{ host: 'a.example:8443', api: 'https://a.example:8443/{username}/' }] }).problems, []);
  });
});
