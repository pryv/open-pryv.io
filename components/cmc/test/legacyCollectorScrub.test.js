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
  leftoverFields, legacyCollectorState, collectorRecordInClientData, endpointUsernames, isOwnEndpoint, endpointAccount,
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

  it('[LGU6] endpointNotUnderstood flags what may still hold a token', () => {
    for (const apiEndpoint of ['tok@host.example.com/bob/', 'plain text', 'ftp://host/', 'https://host/?auth=tok', { a: 1 }, 12,
      'https://tok en@host/x/', 'https://tok\ten@host/x/']) {
      assert.equal(endpointNotUnderstood({ apiEndpoint }), true, JSON.stringify(apiEndpoint));
    }
    for (const content of [{}, null, { apiEndpoint: null }, { apiEndpoint: '' }, { apiEndpoint: NO_TOKEN }]) {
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
