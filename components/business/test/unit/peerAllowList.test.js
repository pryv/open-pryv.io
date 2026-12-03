/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * `cmc.allowedPeerHosts` (business/src/outbound/peerAllowList.ts): which
 * counterparty hosts consent exchanges are limited to, and which URLs may be
 * contacted before a counterparty is known.
 */

const assert = require('node:assert/strict');
const { createPeerHostPolicy, allowAllPeers, allowedPeerHostsProblems, allowedPeerHostsWarnings } = require('../../src/outbound/peerAllowList.ts');
const { describeCmcConfig, platformHostMatcher } = require('../../src/outbound/peerFetch.ts');

function policyOf (allowedPeerHosts, over = {}) {
  return createPeerHostPolicy({
    settings: () => ({
      allowedPeerHosts,
      localHost: 'x.own.example',
      trustedPeers: [],
      allowInsecure: false,
      isPlatformHost: platformHostMatcher({ serviceApi: 'https://{username}.own.example/' }),
      ...over,
    }),
  });
}

describe('[CAPH] cmc allowed peer hosts', () => {
  it('[CAPH1] null or absent: no restriction; an empty list: this platform only; a value that is no list closes', () => {
    for (const off of [null, undefined]) {
      const p = policyOf(off);
      assert.equal(p.active, false);
      assert.equal(p.hostAllowed('anything.example'), true);
      assert.equal(p.hostAllowed(42), true);
      assert.equal(p.urlAllowed('https://anything.example/bob/'), true);
      assert.equal(p.urlAllowed('not a url'), true);
    }
    for (const closed of [[], 'partner.example', {}, 0, false]) {
      const p = policyOf(closed);
      assert.equal(p.active, true, JSON.stringify(closed));
      assert.equal(p.hostAllowed('x.own.example'), true);
      assert.equal(p.hostAllowed('partner.example'), false);
      assert.equal(p.urlAllowed('https://bob.own.example/'), true);
      assert.equal(p.urlAllowed('https://partner.example/bob/'), false);
    }
    assert.equal(allowAllPeers.active, false);
    assert.equal(allowAllPeers.hostAllowed('a'), true);
  });

  it('[CAPH2] an identity host is compared exactly: case and one trailing dot aside, port kept, no subdomain', () => {
    const p = policyOf(['Partner.Example.', 'ported.example:8443', 'xn--p1ai.example']);
    for (const yes of ['partner.example', 'PARTNER.example.', ' partner.example ', 'ported.example:8443', 'xn--p1ai.example', 'X.Own.Example', 'x.own.example.']) {
      assert.equal(p.hostAllowed(yes), true, yes);
    }
    for (const no of ['sub.partner.example', 'artner.example', 'partner.example:443', 'partner.example:8443', 'ported.example', 'own.example', 'bob.own.example',
      'partner.example..', 'partner.example/x', 'user@partner.example', 'https://partner.example', '*.example', '', null, undefined, 42, ['partner.example'], {}]) {
      assert.equal(p.hostAllowed(no), false, String(no));
    }
  });

  it('[CAPH3] a URL is contacted only on the platform\'s own hosts, an allowed host, one label below it, or an allowed host\'s pin', () => {
    const p = policyOf(['h.example', 'd.example', 'x.s.example', 'p.example:8443', 'pinned.example', 'pinsub.example', '[2001:db8::1]:3000'], {
      trustedPeers: [
        { host: 'pinned.example', api: 'https://gw.other.example/pryv/{username}/' },
        { host: 'pinsub.example', api: 'https://{username}.users.other.example/' },
        // A pin does not allow its host.
        { host: 'notlisted.example', api: 'https://gw2.other.example/{username}/' },
        { host: 'pinned.example', api: 'http://insecure.other.example/{username}/' },
      ],
    });
    for (const yes of [
      'https://bob.own.example/', 'https://BOB.own.example/',
      'https://h.example/bob/', 'https://token@h.example/bob/', 'https://H.Example./bob/', 'https://h.example:443/bob/', 'http://h.example/bob/',
      'https://d.example/reg/service/info', 'https://bob.d.example/', 'https://reg.d.example/service/info', 'https://ab--cd.d.example/',
      'https://bob.s.example/', 'https://x.s.example/',
      'https://p.example:8443/bob/', 'https://bob.p.example:8443/',
      'https://gw.other.example/pryv/bob/', 'https://pinned.example/bob/', 'https://bob.users.other.example/',
      'https://[2001:db8::1]:3000/bob/',
    ]) assert.equal(p.urlAllowed(yes), true, yes);
    for (const no of [
      'https://other.example/', 'https://xh.example/bob/', 'https://xyh.example/bob/', 'https://h.example.evil.example/bob/', 'https://a.b.d.example/', 'https://d.example.evil.example/',
      'https://own.example.evil.example/', 'https://p.example/bob/', 'https://p.example:8444/', 'https://h.example:8443/bob/',
      'https://h.example@evil.example/bob/', 'https://gw2.other.example/bob/', 'https://insecure.other.example/bob/',
      'https://other.example/h.example', 'https://a.gw.other.example/pryv/bob/', 'https://users.other.example/',
      'ftp://h.example/bob/', 'file:///etc/passwd', 'h.example', '', 'garbage', null, undefined, 42,
    ]) assert.equal(p.urlAllowed(no), false, String(no));
  });

  it('[CAPH3C] an `x.<single label>` entry allows itself and what is under it, never the top-level domain', () => {
    const p = policyOf(['x.org', 'x.ai:8443', 'x.co.example']);
    for (const yes of ['https://x.org/bob/', 'https://bob.x.org/', 'https://x.ai:8443/bob/', 'https://bob.co.example/']) assert.equal(p.urlAllowed(yes), true, yes);
    for (const no of ['https://evil.org/', 'https://org/', 'https://evil.ai:8443/', 'https://evil.ai/']) assert.equal(p.urlAllowed(no), false, no);
  });

  it('[CAPH3B] settings are read on every call', () => {
    let allowedPeerHosts = null;
    const p = createPeerHostPolicy({ settings: () => ({ allowedPeerHosts, localHost: 'own.example', trustedPeers: null, allowInsecure: false, isPlatformHost: () => false }) });
    assert.equal(p.hostAllowed('a.example'), true);
    allowedPeerHosts = ['b.example'];
    assert.equal(p.active, true);
    assert.equal(p.hostAllowed('a.example'), false);
    assert.equal(p.urlAllowed('https://b.example/u/'), true);
    allowedPeerHosts = ['a.example'];
    assert.equal(p.hostAllowed('a.example'), true);
    assert.equal(p.urlAllowed('https://b.example/u/'), false);
  });

  it('[CAPH4] the config check: not a list, unusable entries with their index, too many; what is worth a warning', () => {
    for (const fine of [undefined, null, [], ['a.example', 'a.example', 'x.own.example', 'b.example:8443', '[::1]:3000', 'A.Example.']]) {
      assert.deepEqual(allowedPeerHostsProblems(fine), [], JSON.stringify(fine));
      assert.deepEqual(describeCmcConfig({ allowedPeerHosts: fine }).problems, []);
    }
    for (const notAList of ['a.example', { host: 'a.example' }, true, 3]) {
      const problems = describeCmcConfig({ allowedPeerHosts: notAList }).problems;
      assert.equal(problems.length, 1);
      assert.deepEqual(problems[0].path, ['cmc', 'allowedPeerHosts']);
    }
    const bad = ['ok.example', 'https://a.example', '*.example', 'a.example/path', '10.0.0.0/8', '', null, 7, 'user@a.example', 'bücher.example'];
    assert.deepEqual(allowedPeerHostsProblems(bad).map((p) => p.path), bad.slice(1).map((_b, i) => ['cmc', 'allowedPeerHosts', i + 1]));
    assert.equal(allowedPeerHostsProblems(Array.from({ length: 1001 }, (_v, i) => 'h' + i + '.example')).length, 1);
    assert.deepEqual(allowedPeerHostsProblems(Array.from({ length: 1000 }, (_v, i) => 'h' + i + '.example')), []);

    const pins = [{ host: 'A.example', api: 'x' }, { host: 'b.example', api: 'y' }, null];
    const [unused] = allowedPeerHostsWarnings(['a.example'], pins);
    assert.match(unused, /trustedPeers.*: b\.example$/);
    assert.deepEqual(allowedPeerHostsWarnings(['a.example', 'B.example.'], pins), []);
    assert.deepEqual(allowedPeerHostsWarnings(null, pins), []);
    assert.match(allowedPeerHostsWarnings(['a.example:443', 'b.example:8443'], null).join(), /default port.*: a\.example:443$/);
    assert.deepEqual(allowedPeerHostsWarnings(['b.example:8443', 'c.example:1443'], null), []);
    assert.match(allowedPeerHostsWarnings([], null).join(), /empty list: .* limited to this platform/);
    assert.deepEqual(describeCmcConfig({ allowedPeerHosts: [] }).warnings.length, 1);
    assert.deepEqual(describeCmcConfig(undefined).warnings, []);
  });
});
