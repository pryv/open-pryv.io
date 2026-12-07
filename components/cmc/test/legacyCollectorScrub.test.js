/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [LGCU] Token removal from legacy collector records: the pure part, used by
 * `bin/cmc-scrub-credentials.js --legacy-collector`.
 */

const assert = require('node:assert/strict');
const {
  LEGACY_COLLECTOR_TYPES, takeLegacyCollector, accountedFor, scrubLegacyCollector, legacyCollectorCredentials, endpointNotUnderstood,
  leftoverFields, legacyCollectorState, collectorRecordInClientData, takeClientDataCopies, endpointUsernames, isOwnEndpoint, endpointAccount,
} = require('../src/legacyCollectorScrub.ts');

const [RESPONSE, INVITE, REQUEST] = LEGACY_COLLECTOR_TYPES;
const TOKEN = 'tok-1234567890';
const WITH_TOKEN = 'https://' + TOKEN + '@host.example.com:8443/bob/';
const NO_TOKEN = 'https://host.example.com:8443/bob/';

describe('[LGCU] cmc/legacyCollectorScrub', () => {
  describe('[LGCA] scrubLegacyCollector', () => {
    it('[LGU1] strips apiEndpoint in the three shapes, keeps scheme, host, port and path, and every other field', () => {
      const contents = {
        [RESPONSE]: { type: 'accept', eventId: 'e1', chat: { streamRead: 'a' }, system: { x: 1 }, extra: ['kept'] },
        [INVITE]: { name: 'Bob', customData: { a: 1 }, sourceEventId: 's1', errorType: 'x', extra: true },
        [REQUEST]: { requesterEventId: 'r1', requesterEventData: { title: 't' }, accessInfo: { id: 'a1', name: 'n' }, status: 'Active' },
      };
      for (const type of LEGACY_COLLECTOR_TYPES) {
        const content = { apiEndpoint: WITH_TOKEN, ...contents[type] };
        const before = structuredClone(content);
        const cleaned = scrubLegacyCollector(type, content);
        assert.deepEqual(cleaned, { apiEndpoint: NO_TOKEN, ...contents[type] }, type);
        assert.deepEqual(content, before, type + ': the input is not mutated');
        assert.equal(scrubLegacyCollector(type, cleaned), null, type + ': idempotent');
      }
    });

    it('[LGU2] strips the spellings of the user part: password, lenient slashes, in a text, percent-encoded', () => {
      for (const endpoint of [
        'https://u:' + TOKEN + '@host.example.com/bob/',
        'https:\\\\' + TOKEN + '@host.example.com/bob/',
        'see https://' + TOKEN + '@host.example.com/bob/ please',
        'https://host.example.com/?next=https%3A%2F%2F' + TOKEN + '%40other.example.com%2F',
      ]) {
        const cleaned = scrubLegacyCollector(RESPONSE, { apiEndpoint: endpoint });
        assert.ok(cleaned != null, endpoint);
        assert.ok(!JSON.stringify(cleaned).includes(TOKEN), endpoint);
        assert.deepEqual(legacyCollectorCredentials(RESPONSE, { apiEndpoint: endpoint }).map((c) => c.token).filter((t) => t !== 'u'),
          endpoint.includes('u:') ? [] : [TOKEN], endpoint);
      }
    });

    it('[LGU3] removes accessInfo.token, URLs in accessInfo and in deactivatedDetail, of requests only', () => {
      const content = {
        apiEndpoint: WITH_TOKEN,
        accessInfo: {
          id: 'a1',
          token: 'tok-plain-value',
          type: 'shared',
          clientData: { peer: { apiEndpoint: 'https://peer-token@peer.example.com/' } },
          user: { username: 'bob' },
        },
        deactivatedDetail: { message: 'failed for https://detail-token@d.example.com/x' },
        status: 'Deactivated',
      };
      assert.deepEqual(scrubLegacyCollector(REQUEST, content), {
        apiEndpoint: NO_TOKEN,
        accessInfo: {
          id: 'a1',
          type: 'shared',
          clientData: { peer: { apiEndpoint: 'https://peer.example.com/' } },
          user: { username: 'bob' },
        },
        deactivatedDetail: { message: 'failed for https://d.example.com/x' },
        status: 'Deactivated',
      });
      assert.equal(content.accessInfo.token, 'tok-plain-value', 'the input is not mutated');
      // The token alone, its endpoint already clean.
      assert.deepEqual(scrubLegacyCollector(REQUEST, { apiEndpoint: NO_TOKEN, accessInfo: { token: 't', id: 'i' } }),
        { apiEndpoint: NO_TOKEN, accessInfo: { id: 'i' } });
      // Not a field of the other two shapes.
      assert.equal(scrubLegacyCollector(INVITE, { accessInfo: { token: 't' } }), null);
    });

    it('[LGU4] missing, odd or foreign content: nothing to remove, nothing thrown', () => {
      for (const type of LEGACY_COLLECTOR_TYPES) {
        for (const content of [null, undefined, 'text', 12, [], [WITH_TOKEN], {}, { apiEndpoint: null }, { apiEndpoint: 12 },
          { apiEndpoint: '' }, { apiEndpoint: 'not a url' }, { apiEndpoint: NO_TOKEN }, { accessInfo: null },
          { accessInfo: 'x' }, { accessInfo: { token: 12 } }, { deactivatedDetail: 3 }]) {
          assert.equal(scrubLegacyCollector(type, content), null, type + ' ' + JSON.stringify(content));
          assert.deepEqual(legacyCollectorCredentials(type, content), [], type + ' ' + JSON.stringify(content));
        }
      }
      assert.equal(scrubLegacyCollector('note/txt', { apiEndpoint: WITH_TOKEN }), null);
      assert.equal(scrubLegacyCollector('consent/accept-cmc', { apiEndpoint: WITH_TOKEN }), null);
      assert.equal(scrubLegacyCollector(undefined, { apiEndpoint: WITH_TOKEN }), null);
    });
  });

  it('[LGU5] legacyCollectorCredentials gives each token with the endpoint and the username it names', () => {
    assert.deepEqual(legacyCollectorCredentials(INVITE, { apiEndpoint: WITH_TOKEN, accessInfo: { id: 'a', token: 'x' } }),
      [{ token: TOKEN, endpoint: NO_TOKEN, field: 'apiEndpoint', isEndpoint: true }]);
    assert.deepEqual(legacyCollectorCredentials(REQUEST, { apiEndpoint: NO_TOKEN, accessInfo: { token: 'tp', user: { username: 'bob' } } }),
      [{ token: 'tp', endpoint: NO_TOKEN, field: 'accessInfo.token', isEndpoint: true, username: 'bob' }]);
    const detail = 'https://td@d.example.com/';
    assert.deepEqual(legacyCollectorCredentials(REQUEST, { apiEndpoint: WITH_TOKEN, accessInfo: { id: 'a1', user: { username: 'bob' } }, deactivatedDetail: detail }), [
      { token: TOKEN, endpoint: NO_TOKEN, field: 'apiEndpoint', isEndpoint: true, username: 'bob', accessId: 'a1' },
      { token: 'td', endpoint: 'https://d.example.com/', field: 'deactivatedDetail', isEndpoint: false },
    ]);
    // Every token that the rewrite removes is found: a second one in the query too.
    assert.deepEqual(legacyCollectorCredentials(INVITE, { apiEndpoint: WITH_TOKEN + '?next=https%3A%2F%2Ftok2%40o.example.com%2F' }).map((c) => c.token), [TOKEN, 'tok2']);
  });

  it('[LGUD] every token removed is found, whatever the spelling around it', () => {
    const a = 'tok-aaaa-0001';
    const b = 'tok-bbbb-0002';
    for (const [text, tokens, host] of [
      ['100% https%3A%2F%2F' + a + '%40h.example%2F', [a], 'h.example'],
      ['https://' + a + '@ given', [a], null],
      ['https://' + a + '@h.example:99999/x', [a], null],
      ['see https://' + a + '@h.example/?u=https://' + b + '@k.example/', [a, b], 'h.example'],
      ['https://' + a + '@h.example/ and https%3A%2F%2F' + b + '%40k.example%2F', [a, b], 'h.example'],
      ['https://h.example/?next=https%3A%2F%2F' + b + '%40k.example%2F%zz', [b], null],
      ['https://' + a + '@h.example/?next=https%3A%2F%2F' + b + '%40k.example%2F%zz', [a, b], 'h.example'],
      ['https://' + a + '@h.example/#https://' + b + '@k.example/', [a, b], 'h.example'],
      ['https://:' + a + '@h.example/', [a], 'h.example'],
      ['https:/' + a + '@h.example/', [a], 'h.example']
    ]) {
      for (const [type, content] of [[INVITE, { apiEndpoint: text }], [REQUEST, { deactivatedDetail: { deep: [text] } }], [REQUEST, { accessInfo: { x: text } }]]) {
        const taken = takeLegacyCollector(type, content);
        assert.deepEqual(taken.found.map((c) => c.token), tokens, text);
        assert.equal(accountedFor(taken), true, text);
        assert.equal(taken.changed, 1, text);
        assert.equal(accountedFor({ ...taken, found: [] }), false, text);
        assert.ok(tokens.every((t) => !JSON.stringify(taken.cleaned).includes(t)), text);
        assert.ok(taken.found.every((c) => c.endpoint == null || !tokens.some((t) => c.endpoint.includes(t) && t === c.token)), text + ': no token in its own endpoint');
        if (host != null) assert.equal(endpointAccount(taken.found[0].endpoint).host, host, text);
        assert.equal(takeLegacyCollector(type, taken.cleaned).found.length, 0, text + ': nothing left');
      }
    }
  });

  it('[LGUE] every field is reached: a URL user part anywhere, then each token found removed from every string', () => {
    const tok = 'tok-reach-000001';
    const info = 'tok-info-000002';
    const content = {
      type: 'https://' + tok + '@t.example.com/bob/',
      apiEndpoint: 'https://h.example.com/bob/?auth=' + tok,
      requesterEventData: { ref: 'req-' + tok },
      accessInfo: { id: 'a1', token: info, accessToken: info, note: 'issued ' + info + ' today', list: [info, 'kept'] },
      unknownField: { deep: [{ text: 'see ' + tok }] },
      status: 'Active',
    };
    const before = structuredClone(content);
    const taken = takeLegacyCollector(REQUEST, content);
    assert.deepEqual(taken.cleaned, {
      type: 'https://t.example.com/bob/',
      apiEndpoint: 'https://h.example.com/bob/?auth=',
      requesterEventData: { ref: 'req-' },
      accessInfo: { id: 'a1', note: 'issued  today', list: ['', 'kept'] },
      unknownField: { deep: [{ text: 'see ' }] },
      status: 'Active',
    });
    assert.deepEqual(content, before, 'the input is not mutated');
    assert.equal(accountedFor(taken), true);
    assert.equal(taken.explained, taken.changed);
    assert.deepEqual(taken.found.map((c) => [c.token === tok ? 'tok' : 'info', c.field, c.bare === true]).sort(), [
      ['info', 'accessInfo.token', false],
      ['tok', 'apiEndpoint', true],
      ['tok', 'other', true],
      ['tok', 'requesterEventData', true],
      ['tok', 'type', false],
    ]);
    assert.equal(taken.cut, 7, 'strings cut as text or removed (not URL user parts)');
    assert.ok(!JSON.stringify(taken.cleaned).includes(tok) && !JSON.stringify(taken.cleaned).includes(info));
    assert.deepEqual(leftoverFields(taken.cleaned, taken.found.map((c) => c.token)), []);
    assert.equal(takeLegacyCollector(REQUEST, taken.cleaned).cleaned, null, 'idempotent');
    // The same in the two other shapes (no accessInfo.token there).
    for (const type of [RESPONSE, INVITE]) {
      const other = takeLegacyCollector(type, { type: content.type, chat: tok, customData: { u: 'x-' + tok } });
      assert.deepEqual(other.cleaned, { type: 'https://t.example.com/bob/', customData: { u: 'x-' } }, type);
      assert.equal(accountedFor(other), true, type);
    }
  });

  it('[LGUF] a token too short to tell, or one never found in a URL nor in accessInfo.token, stays', () => {
    const taken = takeLegacyCollector(INVITE, { apiEndpoint: 'https://short@h.example.com/', note: 'short', bare: 'tok-never-found-1' });
    assert.deepEqual(taken.cleaned, { apiEndpoint: 'https://h.example.com/', note: 'short', bare: 'tok-never-found-1' });
    assert.equal(takeLegacyCollector(INVITE, { note: 'tok-never-found-1' }).cleaned, null);
    // A token inside a longer one goes with it.
    const long = 'tok-outer-tok-inner-1';
    const inner = takeLegacyCollector(INVITE, { apiEndpoint: 'https://' + long + '@h.example.com/', a: 'https://tok-inner-1@k.example.com/', b: long + '/' + 'tok-inner-1' });
    assert.deepEqual(inner.cleaned.b, '/');
  });

  it('[LGUG] a string the finder did not explain is refused', () => {
    const taken = takeLegacyCollector(INVITE, { apiEndpoint: WITH_TOKEN, other: 'x ' + TOKEN });
    assert.equal(accountedFor(taken), true);
    assert.equal(taken.changed, 2);
    assert.equal(accountedFor({ ...taken, explained: 1 }), false, 'one changed string without a token found');
    assert.equal(accountedFor({ ...taken, found: [] }), false);
    assert.equal(accountedFor({ ...taken, undelimited: 1 }), false, 'an occurrence inside a longer word');
    assert.equal(accountedFor({ cleaned: null, found: [], changed: 0, explained: 0 }), true);
  });

  it('[LGUI] only an http(s) user part (or accessInfo.token) is looked for as text, never in an identity value nor inside a word', () => {
    // Another scheme: removed from its URL only (it may be a plain user name).
    const sftp = takeLegacyCollector(INVITE, { name: 'Lab', customData: { source: 'sftp://labresults@files.example.org/in', name: 'labresults-2024', folder: 'labresults' } });
    assert.deepEqual(sftp.cleaned, { name: 'Lab', customData: { source: 'sftp://files.example.org/in', name: 'labresults-2024', folder: 'labresults' } });
    assert.deepEqual(sftp.found.map((c) => [c.token, c.spreads]), [['labresults', false]]);
    assert.equal(accountedFor(sftp), true);
    assert.deepEqual(leftoverFields(sftp.cleaned, sftp.found.filter((c) => c.spreads !== false).map((c) => c.token)), []);
    // A user part with a password: removed from its URL only.
    const pw = takeLegacyCollector(INVITE, { customData: { u: 'https://johndoe12:secret@h.example.com/', note: 'johndoe12 here' } });
    assert.deepEqual(pw.cleaned, { customData: { u: 'https://h.example.com/', note: 'johndoe12 here' } });
    // A token equal to the username, a host label or a path segment of the row: not cut anywhere, listed.
    const alice = takeLegacyCollector(REQUEST, {
      apiEndpoint: 'https://alicesmith@alicesmith.example.me/',
      accessInfo: { user: { username: 'alicesmith' } },
      note: 'alicesmith',
    });
    assert.deepEqual(alice.cleaned, { apiEndpoint: 'https://alicesmith.example.me/', accessInfo: { user: { username: 'alicesmith' } }, note: 'alicesmith' });
    assert.deepEqual(leftoverFields(alice.cleaned, ['alicesmith']), ['accessInfo', 'apiEndpoint', 'other']);
    const path = takeLegacyCollector(INVITE, { apiEndpoint: 'https://bobsmith1@h.example.com/bobsmith1/', name: 'bobsmith1' });
    assert.deepEqual(path.cleaned, { apiEndpoint: 'https://h.example.com/bobsmith1/', name: 'bobsmith1' });
    // A token that is part of an id of the row: not cut.
    const id = takeLegacyCollector(INVITE, { apiEndpoint: 'https://tok-sub-0001@h.example.com/pat/', sourceEventId: 'evt-tok-sub-0001-x', note: 'see tok-sub-0001' });
    assert.deepEqual(id.cleaned, { apiEndpoint: 'https://h.example.com/pat/', sourceEventId: 'evt-tok-sub-0001-x', note: 'see tok-sub-0001' });
    // An occurrence inside a longer word (a stream id, say): the row is refused.
    const word = takeLegacyCollector(INVITE, { apiEndpoint: 'https://toksub00x1@h.example.com/pat/', customData: { stream: 'mytoksub00x1data', note: 'toksub00x1' } });
    assert.equal(word.undelimited, 1);
    assert.equal(accountedFor(word), false);
  });

  it('[LGU6] endpointNotUnderstood flags what may still hold a token', () => {
    for (const apiEndpoint of ['tok@host.example.com/bob/', 'plain text', 'ftp://host/', 'https://host/?auth=tok', { a: 1 }, 12,
      'https://tok en@host/x/', 'https://tok\ten@host/x/']) {
      assert.equal(endpointNotUnderstood({ apiEndpoint }), true, JSON.stringify(apiEndpoint));
    }
    for (const content of [{}, null, { apiEndpoint: null }, { apiEndpoint: '' }, { apiEndpoint: NO_TOKEN }, { apiEndpoint: NO_TOKEN + '?auth=' }]) {
      assert.equal(endpointNotUnderstood(content), false, JSON.stringify(content));
    }
  });

  it('[LGU7] leftoverFields names the known fields still holding a credential, any other as `other`', () => {
    assert.deepEqual(leftoverFields({ apiEndpoint: NO_TOKEN, customData: { u: WITH_TOKEN }, [TOKEN]: WITH_TOKEN }), ['customData', 'other']);
    assert.deepEqual(leftoverFields({ requesterEventData: { t: 'x ' + TOKEN } }, [TOKEN]), ['requesterEventData']);
    assert.deepEqual(leftoverFields({ requesterEventData: { t: 'a' } }, ['a']), [], 'too short to tell');
    assert.deepEqual(leftoverFields({ apiEndpoint: NO_TOKEN }, [TOKEN]), []);
  });

  it('[LGU8] legacyCollectorState: stream suffix, or a status that is a word', () => {
    assert.equal(legacyCollectorState(RESPONSE, ['c1-inbox'], {}), 'inbox');
    assert.equal(legacyCollectorState(RESPONSE, ['c1-archive'], {}), 'archive');
    assert.equal(legacyCollectorState(RESPONSE, ['c1-active'], {}), 'other');
    assert.equal(legacyCollectorState(INVITE, ['x', 'c1-pending'], {}), 'pending');
    assert.equal(legacyCollectorState(INVITE, undefined, {}), 'other');
    assert.equal(legacyCollectorState(REQUEST, [], { status: 'Active' }), 'Active');
    assert.equal(legacyCollectorState(REQUEST, [], {}), 'no status');
    assert.equal(legacyCollectorState(REQUEST, [], { status: 'cjk12token34567890abcdefgh' }), 'other');
  });

  it('[LGU9] collectorRecordInClientData finds the copy under any key, and tells whether it holds a token', () => {
    const copy = (content, type = REQUEST) => ({ 'some-key': { version: 0, eventData: { id: 'e', type, content } } });
    assert.deepEqual(collectorRecordInClientData(copy({ apiEndpoint: WITH_TOKEN })), { present: true, holdsCredential: true });
    assert.deepEqual(collectorRecordInClientData({ deep: [copy({ accessInfo: { token: 't' } })] }), { present: true, holdsCredential: true });
    assert.deepEqual(collectorRecordInClientData(copy({ apiEndpoint: NO_TOKEN })), { present: true, holdsCredential: false });
    assert.deepEqual(collectorRecordInClientData(copy({ apiEndpoint: WITH_TOKEN }, 'note/txt')), { present: false, holdsCredential: false });
    for (const odd of [null, undefined, 'x', [], {}, { eventData: null }]) {
      assert.deepEqual(collectorRecordInClientData(odd), { present: false, holdsCredential: false });
    }
  });

  it('[LGUH] takeClientDataCopies: each copy cleaned as a record and as a whole, under any key, nothing else touched', () => {
    const tok = 'tok-copy-000001';
    const other = 'tok-account-0002';
    const copyOf = (content, extra = {}) => ({ version: 0, eventData: { id: 'e', type: REQUEST, content }, ...extra });
    const clientData = {
      'app-a': copyOf({ apiEndpoint: 'https://' + tok + '@d.example.com/doc/', accessInfo: { token: 'tok-info-00003', id: 'a' } }, { note: 'copied ' + tok }),
      nested: { deeper: [copyOf({ apiEndpoint: 'https://d.example.com/doc/', requesterEventData: { ref: 'r-' + other } })] },
      unrelated: { u: 'https://keep-token@k.example.com/', t: tok, eventData: { type: 'note/txt', content: { apiEndpoint: 'https://' + tok + '@x.example.com/' } } },
    };
    const before = structuredClone(clientData);
    const taken = takeClientDataCopies(clientData, [other]);
    assert.equal(taken.present, true);
    assert.deepEqual(taken.cleaned, {
      'app-a': copyOf({ apiEndpoint: 'https://d.example.com/doc/', accessInfo: { id: 'a' } }, { note: 'copied ' }),
      nested: { deeper: [copyOf({ apiEndpoint: 'https://d.example.com/doc/', requesterEventData: { ref: 'r-' } })] },
      unrelated: before.unrelated,
    });
    assert.deepEqual(clientData, before, 'the input is not mutated');
    // The copy's token in its endpoint and, as text, in `note`; the account's token is removed, not listed.
    assert.deepEqual(taken.found.map((c) => c.token).sort(), [tok, tok, 'tok-info-00003']);
    assert.equal(accountedFor(taken), true);
    assert.equal(takeClientDataCopies(taken.cleaned, [other]).cleaned, null, 'idempotent');
    assert.deepEqual(collectorRecordInClientData(taken.cleaned), { present: true, holdsCredential: false });
    for (const odd of [null, undefined, 'x', [], {}, { eventData: null }, before.unrelated]) {
      assert.equal(takeClientDataCopies(odd, [other]).cleaned, null, JSON.stringify(odd));
    }
    // A copy whose only token is one of the account's records, as text: cleaned, counted, not listed.
    const onlyKnown = takeClientDataCopies({ k: copyOf({ apiEndpoint: 'https://d.example.com/doc/', note: 'see ' + other }) }, [other]);
    assert.deepEqual(onlyKnown.cleaned, { k: copyOf({ apiEndpoint: 'https://d.example.com/doc/', note: 'see ' }) });
    assert.deepEqual([onlyKnown.found.length, onlyKnown.known], [0, 1]);
    assert.equal(accountedFor(onlyKnown), true);
  });

  it('[LGUA] endpointUsernames: path segment and host label, lower case', () => {
    assert.deepEqual(endpointUsernames('https://t@host.example.com/Bob/'), ['bob', 'host']);
    assert.deepEqual(endpointUsernames('https://t@bob.example.com/'), ['bob']);
    assert.deepEqual(endpointUsernames('nope'), []);
    assert.deepEqual(endpointUsernames(null), []);
  });

  it('[LGUB] isOwnEndpoint compares the host (port included) with the ones the configuration gives', () => {
    const e = 'https://t@host.example.com/bob/';
    assert.equal(isOwnEndpoint(e, 'bob', { api: 'https://host.example.com/{username}/' }), true);
    assert.equal(isOwnEndpoint('https://t@bob.example.com/', 'bob', { api: 'https://{username}.example.com/' }), true);
    assert.equal(isOwnEndpoint('https://t@bob.example.com/', 'eve', { api: 'https://{username}.example.com/' }), false);
    assert.equal(isOwnEndpoint(e, 'bob', { publicUrl: 'https://host.example.com' }), true);
    assert.equal(isOwnEndpoint(e, 'bob', { coreUrl: 'https://HOST.example.com' }), true);
    assert.equal(isOwnEndpoint('https://t@bob.example.com/', 'bob', { domain: 'example.com' }), true);
    assert.equal(isOwnEndpoint('https://t@host.example.com:8443/bob/', 'bob', { publicUrl: 'https://host.example.com' }), false);
    for (const config of [{}, { domain: '' }, { api: 12, publicUrl: null }]) assert.equal(isOwnEndpoint(e, 'bob', config), false);
    assert.equal(isOwnEndpoint(null, 'bob', { publicUrl: 'https://host.example.com' }), false);
  });

  it('[LGUC] endpointAccount: host, and the path segment or else the first host label', () => {
    assert.deepEqual(endpointAccount('https://t@host.example.com:8443/Bob/'), { host: 'host.example.com:8443', account: 'bob' });
    assert.deepEqual(endpointAccount('https://t@bob.example.com/'), { host: 'bob.example.com', account: 'bob' });
    for (const odd of [null, 'nope']) assert.deepEqual(endpointAccount(odd), { host: null, account: null });
  });
});
