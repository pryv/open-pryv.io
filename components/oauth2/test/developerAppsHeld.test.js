/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ODVH] Developer acts on a held client and failed rotations:
 * - a suspended client whose app review still stands is never changed by a
 *   draft, even one that changes only fields the review digest leaves out;
 * - a secret rotation that writes nothing does not count against the daily
 *   limit.
 */

const assert = require('node:assert/strict');
const extension = require('../src/extension.ts');
const cv = require('../src/clientValidation.ts');
const { getClient } = require('../src/clientRegistry.ts');
const { approveClient, setClientStatus } = require('../src/clientReview.ts');
const apps = require('../src/developer/apps.ts');

const REDIRECT = 'https://app.example.com/cb';
const AUD = 'https://resource.example.com/base';
const OWNER = { userId: 'u-owner', username: 'owner-one' };
const REG = { name: 'My app', redirectUris: [REDIRECT], scope: ['read/a'], allowedAudiences: [AUD] };

const toy = {
  apiVersion: 1,
  name: 'toy-dev-held',
  scopeGrammar: {
    parse (s) {
      const tokens = s.split(/\s+/).filter((t) => t !== '');
      for (const t of tokens) if (!/^read\/[a-z]+$/.test(t)) return { ok: false, description: 'unknown token ' + t };
      return { ok: true, tokens, offer: { permissions: tokens.map((t) => ({ streamId: t.slice(5), level: 'read' })) } };
    },
    echo: ({ requestedTokens }) => requestedTokens,
  },
};

function fakePlatform () {
  const kv = new Map();
  const counters = new Map();
  return {
    async setPlatformKv (k, v) { kv.set(k, v); },
    async getPlatformKv (k) { return kv.has(k) ? kv.get(k) : null; },
    async deletePlatformKv (k) { kv.delete(k); },
    async listPlatformKvKeys (p) { return [...kv.keys()].filter((k) => k.startsWith(p)); },
    async listPlatformKvEntries (p) { return [...kv.entries()].filter(([k]) => k.startsWith(p)).map(([key, value]) => ({ key, value })); },
    async setPlatformKvIfAbsent (k, v) { if (kv.has(k)) return false; kv.set(k, v); return true; },
    async replacePlatformKvIfValue (k, expected, next) {
      if (kv.get(k) !== expected) return false;
      if (next == null) kv.delete(k); else kv.set(k, next);
      return true;
    },
    async bumpWindowedCounter (k, max, windowMs, now) {
      const c = counters.get(k);
      if (c == null || c.until <= now) { counters.set(k, { n: 1, until: now + windowMs }); return null; }
      if (c.n >= max) return c.until;
      c.n++;
      return null;
    },
    async releaseWindowedCounter (k) { const c = counters.get(k); if (c != null && c.n > 0) c.n--; },
    _kv: kv,
    _counters: counters,
  };
}

function config () {
  const block = { mode: 'delegated', whoMayRegister: 'anyAccount', audiences: [AUD] };
  return {
    get (k) {
      if (k === 'oauth:clientRegistration') return block;
      if (k.startsWith('oauth:clientRegistration:')) return k.split(':').slice(2).reduce((v, p) => v?.[p], block);
      return undefined;
    },
  };
}

describe('[ODVH] developer acts on held clients and failed rotations', function () {
  this.timeout(20000);
  before(() => { extension.setExtension(toy); cv._resetForTests(); });
  after(() => { extension._resetForTests(); });

  let platform, deps;
  const drafts = new Map();
  const readDraft = async (id) => drafts.get(id) ?? null;
  beforeEach(() => {
    platform = fakePlatform();
    deps = { platform, config: config() };
    drafts.clear();
  });
  function draft (id, clientId, content) {
    drafts.set(id, { id, type: apps.DRAFT_EVENT_TYPE, streamIds: [apps.appStreamId(clientId)], content, modified: 1 });
    return id;
  }

  it('[ODVH1] a suspended client with a standing review: a draft changing only contacts is not applied, it waits as pending', async () => {
    const out = await apps.createApp(deps, OWNER, REG);
    const id = out.app.clientId;
    await approveClient(platform, id, { digest: cv.validationDigest(await getClient(platform, id)), by: 'rev' });
    await setClientStatus(platform, id, { status: 'suspended', by: 'rev' });
    const before = await getClient(platform, id);
    assert.equal(cv.reviewStands(before), true, 'the review still stands while suspended');
    draft('d1', id, { ...REG, contacts: ['dev@example.com'] });
    const s = await apps.submitApp(deps, OWNER, { clientId: id, draftModified: 1, draftEventId: 'd1' }, readDraft);
    assert.deepEqual([s.applied, s.pending], [false, true]);
    const after = await getClient(platform, id);
    assert.equal(after.contacts, undefined, 'the suspended row is not changed');
    assert.equal(after.status, 'suspended');
    assert.equal(after.pending.eventId, 'd1');
  });

  it('[ODVH2] a rotation whose update fails gives its slot back: the daily limit counts written rotations only', async () => {
    const out = await apps.createApp(deps, OWNER, { ...REG, tokenEndpointAuthMethod: 'client_secret_basic' });
    const id = out.app.clientId;
    const key = 'oauth-dev-rotations/' + id;
    // The row changes between the ownership read and the update (another method): refused, nothing written.
    const realGet = platform.getPlatformKv.bind(platform);
    let reads = 0;
    platform.getPlatformKv = async (k) => {
      const raw = await realGet(k);
      // Read 1: the ownership check; read 2: the compare-and-set update.
      if (k === apps.PREFIX_CLIENT + id && raw != null && ++reads === 2) {
        return JSON.stringify({ ...JSON.parse(raw), tokenEndpointAuthMethod: 'none', clientSecretHash: undefined });
      }
      return raw;
    };
    await assert.rejects(apps.rotateAppSecret(deps, OWNER, id), (e) => e.code === 'unknown-client');
    platform.getPlatformKv = realGet;
    assert.equal(platform._counters.get(key)?.n ?? 0, 0, 'the refused rotation is not counted');
    // A storage failure on the write is not counted either.
    const realReplace = platform.replacePlatformKvIfValue.bind(platform);
    platform.replacePlatformKvIfValue = async () => { throw new Error('platform down'); };
    await assert.rejects(apps.rotateAppSecret(deps, OWNER, id), /platform down/);
    platform.replacePlatformKvIfValue = realReplace;
    assert.equal(platform._counters.get(key)?.n ?? 0, 0, 'the failed rotation is not counted');
    // A written rotation is counted.
    await apps.rotateAppSecret(deps, OWNER, id);
    assert.equal(platform._counters.get(key).n, 1);
  });
});
