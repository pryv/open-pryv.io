/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — counterparty slug helper tests.
 *
 * [CMCSLUG] covers counterpartySlug build / parse round-trip + input
 * validation. There is no separate collector slug — the app and per-request
 * scoping live in the stream PATH, not in the slug.
 *
 * [SLGE] covers names that hold a double hyphen. The two vector tables are a
 * cross-core contract (both cores of a relationship compute the slug on their
 * own): the client library's test holds the same tables.
 */

const assert = require('node:assert/strict');
const slug = require('../src/slug.ts');

// What the helper gave before names holding `--` were supported: never changes
// (every slug and stream id of an existing relationship).
const FROZEN_VECTORS = [
  { username: 'bob', host: 'pryv.me', slug: 'bob--pryv-me' },
  { username: 'provider-a', host: 'provider.example.org', slug: 'provider-a--provider-example-org' },
  { username: 'Alice', host: 'Example.COM', slug: 'alice--example-com' },
  { username: 'bob', host: 'my-host.example.org', slug: 'bob--my-host-example-org' },
  { username: 'bob', host: 'pryv.me:8443', slug: 'bob--pryv-me' },
  { username: 'bob', host: 'localhost:3000', slug: 'bob--localhost' },
  { username: 'bob', host: 'd.', slug: 'bob--d-' },
  { username: 'a-b-c-d', host: 'e-f.g-h', slug: 'a-b-c-d--e-f-g-h' },
  { username: 'u1234', host: '127.0.0.1', slug: 'u1234--127-0-0-1' },
  { username: '00000', host: '0.example', slug: '00000--0-example' },
  // Names no verified identity has (a hyphen next to the separator).
  { username: 'bob', host: '-x', slug: 'bob---x' },
  { username: 'bob-', host: 'x', slug: 'bob---x' },
  { username: 'bob-', host: '-x', slug: 'bob----x' },
];
const ESCAPE_VECTORS = [
  { username: 'ab--cd', host: 'pryv.me', slug: 'ab---cd--pryv-me', hostSlug: 'pryv-me' },
  { username: 'AB--CD', host: 'PRYV.me:443', slug: 'ab---cd--pryv-me', hostSlug: 'pryv-me', lower: 'ab--cd' },
  { username: 'a---b1', host: 'h.io', slug: 'a----b1--h-io', hostSlug: 'h-io' },
  { username: 'a--b--c', host: 'h.io', slug: 'a---b---c--h-io', hostSlug: 'h-io' },
  { username: 'bob', host: 'xn--bcher-kva.example', slug: 'bob--xn---bcher-kva-example', hostSlug: 'xn--bcher-kva-example' },
  { username: 'ab--cd', host: 'xn--p1ai.example', slug: 'ab---cd--xn---p1ai-example', hostSlug: 'xn--p1ai-example' },
  { username: 'ab--cd', host: 'd.', slug: 'ab---cd--d-', hostSlug: 'd-' },
];

describe('[CMCSLUG] cmc/slug', () => {
  describe('[CMCSLUG-CP] counterpartySlug()', () => {
    it('[SLG01] composes <username>--<host-with-dashes>', () => {
      assert.equal(
        slug.counterpartySlug({ username: 'bob', host: 'pryv.me' }),
        'bob--pryv-me'
      );
    });

    it('[SLG02] lowercases username + host', () => {
      assert.equal(
        slug.counterpartySlug({ username: 'Alice', host: 'Example.COM' }),
        'alice--example-com'
      );
    });

    it('[SLG03] multi-dot host gets all dots replaced by hyphens', () => {
      assert.equal(
        slug.counterpartySlug({ username: 'bob', host: 'my-host.example.org' }),
        'bob--my-host-example-org'
      );
    });

    it('[SLG04] rejects empty username', () => {
      assert.throws(
        () => slug.counterpartySlug({ username: '', host: 'pryv.me' }),
        /username/
      );
    });

    it('[SLG05] rejects empty host', () => {
      assert.throws(
        () => slug.counterpartySlug({ username: 'bob', host: '' }),
        /host/
      );
    });

    it('[SLG07] rejects username with disallowed characters', () => {
      assert.throws(
        () => slug.counterpartySlug({ username: 'bob_smith', host: 'pryv.me' }),
        /username/
      );
    });
  });

  describe('[CMCSLUG-PRS] parseCounterpartySlug', () => {
    it('[SLP01] round-trips username + host-slug', () => {
      const built = slug.counterpartySlug({ username: 'bob', host: 'pryv.me' });
      const parsed = slug.parseCounterpartySlug(built);
      assert.deepEqual(parsed, { username: 'bob', hostSlug: 'pryv-me' });
    });

    it('[SLP02] rejects a 3-piece slug', () => {
      assert.throws(
        () => slug.parseCounterpartySlug('a--b--c'),
        /counterparty slug/
      );
    });

    it('[SLP03] rejects a piece with disallowed chars', () => {
      assert.throws(
        () => slug.parseCounterpartySlug('Alice--pryv.me'),
        /slug piece/
      );
    });
  });

  describe('[SLGE] names that hold a double hyphen', () => {
    it('[SLGE1] the slug of a name without one is what it always was (frozen vectors)', () => {
      for (const v of FROZEN_VECTORS) {
        assert.equal(slug.counterpartySlug({ username: v.username, host: v.host }), v.slug, JSON.stringify(v));
      }
    });

    it('[SLGE2] a run of two or more hyphens is written with one more, and read back (vectors)', () => {
      for (const v of ESCAPE_VECTORS) {
        assert.equal(slug.counterpartySlug({ username: v.username, host: v.host }), v.slug, JSON.stringify(v));
        assert.equal(slug.counterpartySlugOrNull({ username: v.username, host: v.host }), v.slug);
        assert.deepEqual(slug.parseCounterpartySlug(v.slug), { username: v.lower ?? v.username, hostSlug: v.hostSlug }, v.slug);
      }
    });

    /** Every string over `alphabet` of 1 to `max` characters. */
    function wordsOver (alphabet, max) {
      const out = [];
      let layer = [''];
      for (let n = 1; n <= max; n++) {
        layer = layer.flatMap((w) => alphabet.map((c) => w + c));
        out.push(...layer);
      }
      return out;
    }

    // The helper as it was before: the plain concatenation, refusing `--`.
    const formerSlug = (u, h) => (u.includes('--') || h.includes('--')) ? null : u + '--' + h;
    const formerParse = (s) => {
      const pieces = s.split('--');
      return pieces.length === 2 && pieces.every((p) => /^[a-z0-9-]+$/.test(p)) ? { username: pieces[0], hostSlug: pieces[1] } : null;
    };

    it('[SLGE3] exhaustive on small alphabets: one slug per pair of names, and it reads back', function () {
      this.timeout(120000);
      for (const [alphabet, max] of [[['a', '-'], 6], [['a', 'b', '-'], 4], [['a', '0', '-'], 3]]) {
        const words = wordsOver(alphabet, max);
        const usernames = words.filter((w) => !w.endsWith('-'));
        const hosts = words.filter((w) => !w.startsWith('-'));
        const bySlug = new Map();
        for (const username of usernames) {
          for (const host of hosts) {
            const built = slug.counterpartySlug({ username, host });
            assert.match(built, /^[a-z0-9-]+--[a-z0-9-]+$/);
            const other = bySlug.get(built);
            assert.equal(other, undefined, 'two pairs share ' + built + ': ' + other + ' and ' + username + ' ' + host);
            bySlug.set(built, username + ' ' + host);
            const parsed = slug.parseCounterpartySlug(built);
            assert.equal(parsed.username, username, built);
            assert.equal(parsed.hostSlug, host, built);
            const former = formerSlug(username, host);
            if (former != null) assert.equal(built, former);
          }
        }
        assert.equal(bySlug.size, usernames.length * hosts.length);
        // Outside the domain: the former bytes when no name holds `--` (none of
        // which is the slug of a pair of the domain), refused otherwise.
        for (const username of words) {
          for (const host of words) {
            if (!username.endsWith('-') && !host.startsWith('-')) continue;
            const former = formerSlug(username, host);
            assert.equal(slug.counterpartySlugOrNull({ username, host }), former);
            if (former != null) assert.equal(bySlug.has(former), false, former);
          }
        }
      }
    });

    it('[SLGE4] parsing: every string read before reads the same, every other one is a slug built here or is refused', () => {
      for (const s of wordsOver(['a', '-'], 12)) {
        const former = formerParse(s);
        let now = null;
        try { now = slug.parseCounterpartySlug(s); } catch (_e) { /* refused */ }
        if (former != null) {
          assert.deepEqual(now, former, s);
        } else if (now != null) {
          assert.equal(slug.counterpartySlug({ username: now.username, host: now.hostSlug }), s);
        }
      }
      assert.deepEqual(slug.parseCounterpartySlug('bob---x'), { username: 'bob', hostSlug: '-x' });
      for (const refused of ['a--b--c', 'no-separator', 'a--', '--a', '--', 'a----b', 'Alice--pryv.me', 'al_ce--pryv-me', '']) {
        assert.throws(() => slug.parseCounterpartySlug(refused), /cmc-slug/, refused);
      }
    });

    it('[SLGE5] a hyphen next to the separator is refused once a name holds a double hyphen, unchanged otherwise', () => {
      assert.throws(() => slug.counterpartySlug({ username: 'ab--c-', host: 'h' }), /username .* must not end with a hyphen/);
      assert.throws(() => slug.counterpartySlug({ username: 'ab--c', host: '-h' }), /host-slug .* must not start with a hyphen/);
      assert.throws(() => slug.counterpartySlug({ username: 'abc-', host: 'h--x' }), /must not end with a hyphen/);
      assert.equal(slug.counterpartySlugOrNull({ username: 'ab--c-', host: 'h' }), null);
      assert.equal(slug.counterpartySlugOrNull({ username: 'bob_smith', host: 'h' }), null);
      assert.equal(slug.counterpartySlug({ username: 'bob-', host: 'x' }), 'bob---x');
      assert.equal(slug.counterpartySlug({ username: 'bob', host: '-x' }), 'bob---x');
    });
  });

  describe('[CMCSLUG-UH] unslugifyHostHint (lossy fallback)', () => {
    it('[UH01] replaces hyphens with dots (display hint only)', () => {
      assert.equal(slug.unslugifyHostHint('pryv-me'), 'pryv.me');
    });
  });
});
