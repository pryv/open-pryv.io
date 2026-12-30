/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/* global initTests, initCore, coreRequest, assert */

/**
 * [RQDS] `requesterDisplay` on access requests: the name, logo and purpose an
 * app declares for itself. Stored and served to the auth page on the pending
 * poll only, never writable by the outcome post, refused when malformed
 * (naming the key, not the value), dropped when not allowed (a logo off
 * `access:logoHosts`, or everything with `access:requesterDisplay: off`).
 */

const accessState = require('../src/routes/reg/accessState.ts');
const { withInjectedConfig } = require('test-helpers');
const { collectWarnings } = require('../../../config/plugins/config-validation.js');

const PERMISSIONS = [{ streamId: 'diary', level: 'read' }];

function create (extra = {}) {
  return coreRequest.post('/reg/access')
    .send({ requestingAppId: 'rqd-app', requestedPermissions: PERMISSIONS, ...extra });
}

function poll (key) {
  return coreRequest.get('/reg/access/' + key);
}

describe('[RQDS] access requests: requesterDisplay', () => {
  before(async function () {
    this.timeout(30000);
    await initTests();
    await initCore();
  });

  afterEach(async () => {
    await accessState.clear();
  });

  it('[RQDA] a valid requesterDisplay is echoed by the creation and carried by the pending poll', async () => {
    const requesterDisplay = { name: 'Cycle Intelligence', purpose: 'Reads your cycle data to predict the next period.' };
    const res = await create({ requesterDisplay });
    assert.strictEqual(res.status, 201);
    assert.deepStrictEqual(res.body.requesterDisplay, requesterDisplay);
    const polled = await poll(res.body.key);
    assert.strictEqual(polled.body.status, 'NEED_SIGNIN');
    assert.deepStrictEqual(polled.body.requesterDisplay, requesterDisplay);
    // The identity travels in the stored state, never in the auth URL.
    await withInjectedConfig({ access: { defaultAuthUrl: 'https://auth.example.com/access' } }, async () => {
      const withUrl = await create({ requesterDisplay });
      assert.strictEqual(withUrl.status, 201);
      const authUrl = new URL(withUrl.body.authUrl);
      assert.ok(!authUrl.searchParams.has('requesterDisplay'), withUrl.body.authUrl);
      assert.ok(!withUrl.body.authUrl.includes('Cycle') && !withUrl.body.authUrl.includes('predict'), withUrl.body.authUrl);
    });
  });

  it('[RQDB] a request without it has no requesterDisplay key in the creation answer nor in the poll', async () => {
    const res = await create();
    assert.strictEqual(res.status, 201);
    assert.ok(!('requesterDisplay' in res.body));
    const polled = await poll(res.body.key);
    assert.strictEqual(polled.body.status, 'NEED_SIGNIN');
    assert.ok(!('requesterDisplay' in polled.body));
  });

  it('[RQDC] a name map is stored trimmed and NFC-normalised; a bad language code is refused', async () => {
    const res = await create({ requesterDisplay: { name: { en: '  Cafe\u0301 Health  ', 'de-CH': 'Gesundheit' }, purpose: { fr: ' Lire vos donne\u0301es ' } } });
    assert.strictEqual(res.status, 201);
    const expected = { name: { en: 'Caf\u00e9 Health', 'de-CH': 'Gesundheit' }, purpose: { fr: 'Lire vos donn\u00e9es' } };
    assert.deepStrictEqual(res.body.requesterDisplay, expected);
    assert.deepStrictEqual((await poll(res.body.key)).body.requesterDisplay, expected);

    const bad = await create({ requesterDisplay: { name: { english: 'Health' } } });
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.body.error.id, 'invalid-parameters');
    assert.match(bad.body.error.message, /requesterDisplay\.name/);
    assert.ok(!bad.body.error.message.includes('english'), 'the language code is not echoed');

    // The length ceiling applies to the stored form: surrounding spaces and
    // a decomposed input whose NFC form fits are accepted.
    const spaced = await create({ requesterDisplay: { name: '  ' + 'N'.repeat(64) + ' ' } });
    assert.strictEqual(spaced.status, 201);
    assert.strictEqual(spaced.body.requesterDisplay.name, 'N'.repeat(64));
    const decomposed = await create({ requesterDisplay: { name: 'e\u0301'.repeat(64) } });
    assert.strictEqual(decomposed.status, 201);
    assert.strictEqual(decomposed.body.requesterDisplay.name, '\u00e9'.repeat(64));
    // Emoji count for two UTF-16 code units.
    assert.strictEqual((await create({ requesterDisplay: { name: 'A' + '\u{1f600}'.repeat(32) } })).status, 400);
    assert.strictEqual((await create({ requesterDisplay: { name: 'A' + '\u{1f600}'.repeat(31) } })).status, 201);
  });

  it('[RQDD] malformed values are refused with 400, naming the key and never echoing the value', async () => {
    const cases = [
      [42, /^requesterDisplay must be an object/],
      [false, /^requesterDisplay must be an object/],
      [0, /^requesterDisplay must be an object/],
      ['', /^requesterDisplay must be an object/],
      [['Cycle'], /^requesterDisplay must be an object/],
      ['Cycle Intelligence', /^requesterDisplay must be an object/],
      [{ purpose: 'Reads your data' }, /^requesterDisplay\.name is required/],
      [{ name: '' }, /^requesterDisplay\.name must be/],
      [{ name: '   ' }, /^requesterDisplay\.name must be/],
      [{ name: 'N'.repeat(65) }, /^requesterDisplay\.name must be/],
      [{ name: 'Cycle\nIntelligence' }, /^requesterDisplay\.name must be/],
      [{ name: 'Cycle \u202eecnegilletnI' }, /^requesterDisplay\.name must be/],
      [{ name: 'Cycle\u200bIntelligence' }, /^requesterDisplay\.name must be/],
      [{ name: { en: 42 } }, /^requesterDisplay\.name must be/],
      [{ name: {} }, /^requesterDisplay\.name must be/],
      [{ name: 'Cycle', purpose: 'P'.repeat(141) }, /^requesterDisplay\.purpose must be/],
      [{ name: 'Cycle', purpose: 'line one\nline two' }, /^requesterDisplay\.purpose must be/],
      // Invisible characters: format, private-use, unassigned, separators and
      // the blank letters that render as nothing (a lone surrogate: below).
      ...['\u00ad', '\u061c', '\u2061', '\u2064', '\u180e', '\u{e0041}', '\u2028', '\u2029', '\u034f', '\u115f',
        '\u1160', '\u17b4', '\u17b5', '\u180b', '\u180f', '\u2800', '\u3164', '\uffa0', '\ue000', '\u0378', '\ufeff',
        '\ufe00', '\ufe0e', '\ufe0f', '\u{e0100}', '\u{e01ef}', '\u{16fe4}', '\u{1d159}', '\u200c', '\u200d']
        .map((c) => [{ name: 'Cy' + c + 'cle' }, /^requesterDisplay\.name must be/]),
      // The emoji presentation selector at the start of a text (also once
      // trimmed) or after a letter or digit, and U+FE0E after a symbol.
      [{ name: '\ufe0fCycle' }, /^requesterDisplay\.name must be/],
      [{ name: ' \ufe0fCycle' }, /^requesterDisplay\.name must be/],
      [{ name: 'Cycle 7\ufe0f' }, /^requesterDisplay\.name must be/],
      [{ name: 'Cycle \u2600\ufe0e' }, /^requesterDisplay\.name must be/],
      // A name needs a letter or digit: a mark or a symbol alone is refused.
      [{ name: '\u0301' }, /^requesterDisplay\.name must be/],
      [{ name: '\u2600\u2600' }, /^requesterDisplay\.name must be/],
      [{ name: '-- . --' }, /^requesterDisplay\.name must be/],
      [{ name: { en: 'Cycle', fr: '\u2600' } }, /^requesterDisplay\.name must be/],
      [{ name: '\u3164\u3164' }, /^requesterDisplay\.name must be/],
      [{ name: ' \u2800 ' }, /^requesterDisplay\.name must be/],
      [{ name: { en: 'Cycle', fr: 'Cy\u00adcle' } }, /^requesterDisplay\.name must be/],
      [{ name: 'Cycle', purpose: 'Reads\u00ad your data' }, /^requesterDisplay\.purpose must be/],
      [{ name: 'Cycle', purpose: { en: 'Reads\u{e0020}data' } }, /^requesterDisplay\.purpose must be/]
    ];
    for (const [requesterDisplay, message] of cases) {
      const res = await create({ requesterDisplay });
      const label = JSON.stringify(requesterDisplay);
      assert.strictEqual(res.status, 400, label);
      assert.strictEqual(res.body.error.id, 'invalid-parameters', label);
      assert.match(res.body.error.message, message, label);
      for (const text of [requesterDisplay?.name, requesterDisplay?.purpose]) {
        if (typeof text === 'string' && text.trim() !== '') assert.ok(!res.body.error.message.includes(text), 'value not echoed: ' + label);
      }
    }
    // A lone surrogate is refused before the request is read, like in any API
    // input, naming where it is and not echoing the value.
    const lone = await create({ requesterDisplay: { name: 'Cy\ud800cle' } });
    assert.strictEqual(lone.status, 400);
    assert.strictEqual(lone.body.error.id, 'invalid-parameters-format');
    assert.match(lone.body.error.message, /^Invalid parameters: requesterDisplay\.name holds a lone UTF-16 surrogate/);
    assert.ok(!lone.body.error.message.includes('Cy'), 'value not echoed');
    // Limits are inclusive.
    const atLimit = await create({ requesterDisplay: { name: 'N'.repeat(64), purpose: 'P'.repeat(140) } });
    assert.strictEqual(atLimit.status, 201);
    // Visible text in any script, symbols included, passes.
    const visible = {
      name: { en: 'Cycle \u2600 Intelligence', ja: '\u5468\u671f', ar: '\u062f\u0648\u0631\u0629' },
      purpose: 'Lit vos donn\u00e9es (\u00ab cycle \u00bb).'
    };
    const ok = await create({ requesterDisplay: visible });
    assert.strictEqual(ok.status, 201);
    assert.deepStrictEqual(ok.body.requesterDisplay, visible);
    // The emoji presentation selector after a symbol or an emoji is kept.
    const emoji = { name: 'Cycle \u2600\ufe0f \u{1f600}\ufe0f', purpose: '\u2764\ufe0f your data' };
    const withEmoji = await create({ requesterDisplay: emoji });
    assert.strictEqual(withEmoji.status, 201);
    assert.deepStrictEqual(withEmoji.body.requesterDisplay, emoji);
  });

  it('[RQDE] a logo that is not https, or carries user information or a fragment, is refused', async () => {
    await withInjectedConfig({ access: { logoHosts: ['logos.example.com'] } }, async () => {
      for (const logoUri of [
        'http://logos.example.com/a.png',
        'https://user:pass@logos.example.com/a.png',
        'https://logos.example.com@evil.example/a.png',
        'https://logos.example.com/a.png#frag',
        'not a url',
        42,
        'https://logos.example.com/' + 'a'.repeat(2048)
      ]) {
        const res = await create({ requesterDisplay: { name: 'Cycle', logoUri } });
        assert.strictEqual(res.status, 400, String(logoUri).slice(0, 60));
        assert.match(res.body.error.message, /^requesterDisplay\.logoUri must be an https URL/);
        assert.ok(!res.body.error.message.includes('logos.example.com'), 'value not echoed');
      }
    });
  });

  it('[RQDF] a logo on a host absent from access:logoHosts is dropped; the name is kept', async () => {
    // Default: empty list, no declared logo is ever served.
    const res = await create({ requesterDisplay: { name: 'Cycle', logoUri: 'https://logos.example.com/a.png' } });
    assert.strictEqual(res.status, 201);
    assert.deepStrictEqual(res.body.requesterDisplay, { name: 'Cycle' });
    assert.deepStrictEqual((await poll(res.body.key)).body.requesterDisplay, { name: 'Cycle' });
    await withInjectedConfig({ access: { logoHosts: ['other.example.com'] } }, async () => {
      const r = await create({ requesterDisplay: { name: 'Cycle', logoUri: 'https://logos.example.com/a.png' } });
      assert.strictEqual(r.status, 201);
      assert.deepStrictEqual(r.body.requesterDisplay, { name: 'Cycle' });
    });
  });

  it('[RQDG] a logo on a listed host (or a listed host:port) is served', async () => {
    await withInjectedConfig({ access: { logoHosts: ['Logos.Example.com', 'cdn.example.org:8443'] } }, async () => {
      for (const logoUri of ['https://logos.example.com/a.png', 'https://cdn.example.org:8443/b.png?v=2']) {
        const res = await create({ requesterDisplay: { name: 'Cycle', logoUri } });
        assert.strictEqual(res.status, 201, logoUri);
        assert.strictEqual(res.body.requesterDisplay.logoUri, logoUri);
        assert.strictEqual((await poll(res.body.key)).body.requesterDisplay.logoUri, logoUri);
      }
      // Another port than the listed one is another host.
      const r = await create({ requesterDisplay: { name: 'Cycle', logoUri: 'https://cdn.example.org/b.png' } });
      assert.strictEqual(r.status, 201);
      assert.strictEqual(r.body.requesterDisplay.logoUri, undefined);
    });
  });

  it('[RQDN] the logo is stored and served in its canonical URL form, the one its host was checked on', async () => {
    await withInjectedConfig({ access: { logoHosts: ['logos.example.com', 'xn--bcher-kva.example'] } }, async () => {
      const served = [
        // A backslash is a path separator to the URL parser: the host checked is logos.example.com.
        ['https://logos.example.com\u005c@evil.example/a.png', 'https://logos.example.com/@evil.example/a.png'],
        ['  https://logos.example.com/a.png  ', 'https://logos.example.com/a.png'],
        ['https://logos.example.com/a\u000a.png', 'https://logos.example.com/a.png'],
        ['ht\u0009tps://logos.example.com/a.png', 'https://logos.example.com/a.png'],
        ['https://logos.example.com/\u202ea.png', 'https://logos.example.com/%E2%80%AEa.png'],
        ['https://logos.example.com/a.png\u200b', 'https://logos.example.com/a.png%E2%80%8B'],
        ['https://logos.example.com/"><script>', 'https://logos.example.com/%22%3E%3Cscript%3E'],
        ['https:logos.example.com/a.png', 'https://logos.example.com/a.png'],
        ['https:///logos.example.com/a.png', 'https://logos.example.com/a.png'],
        ['https://@logos.example.com/a.png', 'https://logos.example.com/a.png'],
        ['https://logos.example.com:443/a.png', 'https://logos.example.com/a.png'],
        ['https://LOGOS.Example.COM/a.png', 'https://logos.example.com/a.png'],
        ['https://b\u00fccher.example/a.png', 'https://xn--bcher-kva.example/a.png']
      ];
      for (const [logoUri, canonical] of served) {
        const res = await create({ requesterDisplay: { name: 'Cycle', logoUri } });
        assert.strictEqual(res.status, 201, JSON.stringify(logoUri));
        assert.strictEqual(res.body.requesterDisplay.logoUri, canonical, JSON.stringify(logoUri));
        assert.strictEqual((await poll(res.body.key)).body.requesterDisplay.logoUri, canonical, JSON.stringify(logoUri));
      }
      // A trailing dot is another host: dropped.
      const dot = await create({ requesterDisplay: { name: 'Cycle', logoUri: 'https://logos.example.com./a.png' } });
      assert.strictEqual(dot.status, 201);
      assert.strictEqual(dot.body.requesterDisplay.logoUri, undefined);
      // Percent-encoding can push the canonical form past the ceiling: refused.
      const grown = await create({ requesterDisplay: { name: 'Cycle', logoUri: 'https://logos.example.com/' + '"'.repeat(700) } });
      assert.strictEqual(grown.status, 400);
      assert.match(grown.body.error.message, /^requesterDisplay\.logoUri must be an https URL/);
    });
  });

  it('[RQDH] with access:requesterDisplay off, a valid value is accepted and ignored, a malformed one is still refused', async () => {
    for (const mode of ['off', 'something-else']) {
      await withInjectedConfig({ access: { requesterDisplay: mode, logoHosts: ['logos.example.com'] } }, async () => {
        const res = await create({ requesterDisplay: { name: 'Cycle', logoUri: 'https://logos.example.com/a.png', purpose: 'Reads data' } });
        assert.strictEqual(res.status, 201, mode);
        assert.ok(!('requesterDisplay' in res.body), mode);
        const polled = await poll(res.body.key);
        assert.ok(!('requesterDisplay' in polled.body), mode);
        assert.strictEqual((await accessState.get(res.body.key)).requesterDisplay, undefined, 'nothing stored');
        const bad = await create({ requesterDisplay: { name: 'N'.repeat(65) } });
        assert.strictEqual(bad.status, 400, mode);
      });
    }
  });

  it('[RQDI] the outcome post cannot set or change requesterDisplay', async () => {
    const original = { name: 'Cycle' };
    const res = await create({ requesterDisplay: original });
    const forged = { name: 'Official Support', logoUri: 'https://evil.example.com/x.png' };
    const refused = await coreRequest.post('/reg/access/' + res.body.key)
      .send({ status: 'REFUSED', reasonId: 'REFUSED_BY_USER', message: 'no', requesterDisplay: forged });
    assert.strictEqual(refused.status, 403);
    assert.deepStrictEqual((await accessState.get(res.body.key)).requesterDisplay, original);

    const plain = await create();
    const accepted = await coreRequest.post('/reg/access/' + plain.body.key)
      .send({ status: 'ACCEPTED', username: 'testuser', token: 'abc123token', apiEndpoint: 'https://testuser.pryv.me/', requesterDisplay: forged });
    assert.strictEqual(accepted.status, 200);
    assert.ok(!('requesterDisplay' in accepted.body));
    assert.strictEqual((await accessState.get(plain.body.key)).requesterDisplay, undefined);
  });

  it('[RQDJ] ACCEPTED and REFUSED polls (and decision answers) carry no requesterDisplay', async () => {
    const requesterDisplay = { name: 'Cycle', purpose: 'Reads data' };
    const a = await create({ requesterDisplay });
    const accepted = await coreRequest.post('/reg/access/' + a.body.key)
      .send({ status: 'ACCEPTED', username: 'testuser', token: 'abc123token', apiEndpoint: 'https://testuser.pryv.me/' });
    assert.strictEqual(accepted.status, 200);
    assert.ok(!('requesterDisplay' in accepted.body));
    const aPoll = await poll(a.body.key);
    assert.strictEqual(aPoll.body.status, 'ACCEPTED');
    assert.ok(!('requesterDisplay' in aPoll.body));

    const r = await create({ requesterDisplay });
    const refused = await coreRequest.post('/reg/access/' + r.body.key)
      .send({ status: 'REFUSED', reasonId: 'REFUSED_BY_USER', message: 'no' });
    assert.ok(!('requesterDisplay' in refused.body));
    const rPoll = await poll(r.body.key);
    assert.strictEqual(rPoll.body.status, 'REFUSED');
    assert.ok(!('requesterDisplay' in rPoll.body));

    const e = await create({ requesterDisplay });
    const errored = await coreRequest.post('/reg/access/' + e.body.key)
      .send({ status: 'ERROR', reasonId: 'rqdj', message: 'failed' });
    assert.strictEqual(errored.body.status, 'ERROR', JSON.stringify(errored.body));
    assert.ok(!('requesterDisplay' in errored.body));
    const ePoll = await poll(e.body.key);
    assert.strictEqual(ePoll.body.status, 'ERROR');
    assert.ok(!('requesterDisplay' in ePoll.body));
  });

  it('[RQDK] null is "not sent"; unknown keys inside the object are ignored and not stored', async () => {
    const res = await create({ requesterDisplay: null });
    assert.strictEqual(res.status, 201);
    assert.ok(!('requesterDisplay' in res.body));
    assert.ok(!('requesterDisplay' in (await poll(res.body.key)).body));

    const withExtra = await create({ requesterDisplay: { name: 'Cycle', logoUri: null, purpose: null, colour: 'red', html: '<b>x</b>' } });
    assert.strictEqual(withExtra.status, 201);
    assert.deepStrictEqual(withExtra.body.requesterDisplay, { name: 'Cycle' });
    assert.deepStrictEqual((await accessState.get(withExtra.body.key)).requesterDisplay, { name: 'Cycle' });
  });

  it('[RQDL] an oversized language map is refused: over 32 languages, or past access:maxRequestBytes', async () => {
    const languages = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => ['l' + String.fromCharCode(97 + Math.floor(i / 26)) + String.fromCharCode(97 + (i % 26)), 'N'.repeat(64)]));
    const tooMany = await create({ requesterDisplay: { name: languages(33) } });
    assert.strictEqual(tooMany.status, 400);
    assert.match(tooMany.body.error.message, /^requesterDisplay\.name must be/);

    await withInjectedConfig({ access: { maxLiveRequests: 0, maxRequestBytes: 2048 } }, async () => {
      const big = await create({ requesterDisplay: { name: languages(32), purpose: { en: 'P'.repeat(140) } } });
      assert.strictEqual(big.status, 413);
      assert.strictEqual(big.body.error.id, 'payload-too-large');
      assert.strictEqual(big.body.key, undefined, 'no request was created');
    });
  });
});

describe('[RQDW] access.requesterDisplay boot warning', () => {
  function config (access) {
    const all = { services: { email: { enabled: false } }, auth: { adminAccessKey: 'admin-key-'.repeat(4) }, access };
    const get = (key) => key == null ? all : key.split(':').reduce((node, seg) => (node == null ? undefined : node[seg]), all);
    return { get, getScopeAndValue: (key) => ({ value: get(key), scope: 'override-file', info: '' }) };
  }
  const warnings = (access) => collectWarnings(config(access)).filter((w) => w.includes("'access.requesterDisplay'"));

  it('[RQDM] an unknown mode warns that it counts as off; declared, off and unset (read as declared) do not', () => {
    for (const mode of [undefined, 'declared', 'off']) assert.deepStrictEqual(warnings({ requesterDisplay: mode }), [], String(mode));
    for (const mode of ['on', 'Declared', true, null]) {
      const w = warnings({ requesterDisplay: mode });
      assert.strictEqual(w.length, 1, String(mode));
      assert.match(w[0], /counts as 'off'/);
    }
    const { requesterDisplayModeOf } = require('../src/routes/reg/requesterDisplay.ts');
    assert.strictEqual(requesterDisplayModeOf(undefined), 'declared', 'the route agrees: unset is declared');
    assert.strictEqual(requesterDisplayModeOf(null), 'off');
  });

  it('[RQDO] access.logoHosts: a value that is not a list, or entries that never match a URL host, warn', () => {
    const logoWarnings = (logoHosts) => collectWarnings(config({ logoHosts })).filter((w) => w.includes("'access.logoHosts'"));
    for (const fine of [undefined, [], ['logos.example.com', 'Logos.Example.com', 'cdn.example.org:8443', 'xn--bcher-kva.example']]) {
      assert.deepStrictEqual(logoWarnings(fine), [], JSON.stringify(fine));
    }
    const notList = logoWarnings('logos.example.com');
    assert.strictEqual(notList.length, 1);
    assert.match(notList[0], /must be a list/);
    const bad = ['logos.example.com:443', 'b\u00fccher.example', 'https://logos.example.com', 'logos.example.com/', 'logos.example.com.', '', 42, 'a@b.example'];
    const w = logoWarnings(['logos.example.com', ...bad]);
    assert.strictEqual(w.length, 1);
    assert.match(w[0], /never match a logo URL/);
    for (const entry of bad) assert.ok(w[0].includes(JSON.stringify(entry)), String(entry));
    assert.ok(!w[0].includes('"logos.example.com"'), 'a correct entry is not listed');
  });
});
