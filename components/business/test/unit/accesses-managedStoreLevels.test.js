/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [MSA] AccessLogic on the managed store, judged before every personal
 * shortcut:
 *   - a platform access holds its stored permissions there, and nothing
 *     outside it (the entries the server injects aside);
 *   - the personal access holds the user-policy level;
 *   - any other access holds the narrower of its own grant (never through
 *     `*`) and the user-policy level.
 * Creation refuses a managed permission above the creator's level there.
 * Fake accesses over a fake stream tree: no data is read.
 */

import assert from 'node:assert/strict';
import { AccessLogic } from '../../src/accesses/AccessLogic.ts';
import { setPolicySourceForTests } from '../../src/accesses/managedStorePolicy.ts';
import { canReadEvent, isEventHiddenByGrants } from '../../src/accesses/canReadEvent.ts';

// Managed store tree: usage > usage-llm > usage-llm-x ; budget ; secret
const MANAGED_PARENTS = { usage: null, 'usage-llm': 'usage', 'usage-llm-x': 'usage-llm', budget: null, secret: null };

function policy (permissions, active = true) {
  setPolicySourceForTests({ active, permissions });
}

/** An AccessLogic whose stream tree is the fake one (local streams have no parent). */
async function logic (access, { load = true } = {}) {
  const l = new AccessLogic('msa-user', access);
  l._parentIdOf = async (storeId, id) => storeId === '_managed' ? (MANAGED_PARENTS[id] ?? null) : null;
  if (load && access.type !== 'personal') await l.loadPermissions();
  return l;
}

const personal = () => logic({ id: 'msa-personal', type: 'personal', token: 'msa-p' });
const app = (permissions, extra = {}) => logic({ id: 'msa-app', type: 'app', token: 'msa-a', permissions, ...extra });
const shared = (permissions, extra = {}) => logic({ id: 'msa-shared', type: 'shared', token: 'msa-s', createdBy: 'msa-app', permissions, ...extra });
const root = (permissions) => app(permissions, { id: 'msa-root', clientData: { managedStorage: { role: 'root' } } });
const child = (permissions) => shared(permissions, { id: 'msa-child', createdBy: 'msa-root', clientData: { managedStorage: { role: 'child', rootId: 'msa-root' } } });

const M = (id) => ':_managed:' + id;

async function reads (l, id) { return await l.canGetEventsOnStream(id, 'local'); }
async function creates (l, id) { return await l.canCreateEventsOnStream(id); }
async function updates (l, id) { return await l.canUpdateEventsOnStream(id); }
async function manages (l, id) { return await l.canUpdateStream(id); }
async function lists (l, id) { return await l.canListStream(id); }

describe('[MSA] AccessLogic: levels on the managed store', () => {
  afterEach(() => setPolicySourceForTests(null));

  describe('personal access', () => {
    it('[MSA1] no policy: the store does not exist for it, its own streams are untouched', async () => {
      policy(undefined);
      const p = await personal();
      for (const id of [M(''), M('usage'), M('budget')]) {
        assert.equal(await reads(p, id), false, id);
        assert.equal(await lists(p, id), false, id);
        assert.equal(await creates(p, id), false, id);
        assert.equal(await updates(p, id), false, id);
        assert.equal(await manages(p, id), false, id);
        assert.equal(await p.canCreateChildOnStream(id), false, id);
        assert.equal(await p.canDeleteStream(id), false, id);
      }
      assert.equal(await p.canGetEventsOnStream('*', '_managed'), false);
      assert.equal(await p.canReadWholeStore('_managed'), false);
      assert.equal(await p._getStreamPermissionLevel(M('usage')), null);
      // the personal shortcut still holds elsewhere
      assert.equal(await reads(p, 'diary'), true);
      assert.equal(await manages(p, 'diary'), true);
      assert.equal(await p.canCreateChildOnStream(null), true);
      assert.equal(await p.canReadWholeStore('local'), true);
      assert.equal(await p._getStreamPermissionLevel('diary'), 'manage');
    });

    it('[MSA2] a narrower policy: read where it says, inherited below, nothing elsewhere, no write', async () => {
      policy([{ streamId: M('usage'), level: 'read' }]);
      const p = await personal();
      assert.equal(await reads(p, M('usage')), true);
      assert.equal(await reads(p, M('usage-llm-x')), true, 'inherited');
      assert.equal(await lists(p, M('usage-llm')), true);
      assert.equal(await reads(p, M('budget')), false);
      assert.equal(await reads(p, M('')), false, 'not the store root');
      assert.equal(await lists(p, M('')), false);
      assert.equal(await creates(p, M('usage')), false);
      assert.equal(await updates(p, M('usage-llm')), false);
      assert.equal(await manages(p, M('usage')), false);
      assert.equal(await p.canDeleteStream(M('usage')), false);
      assert.equal(await p.canCreateChildOnStream(M('usage')), false);
      assert.equal(await p.isStreamForbiddenForReading(M('budget')), false, 'no level is not forbidden');
      assert.equal(await p.canReadWholeStore('_managed'), false);
      assert.deepEqual(p.getStoresPermissions('_managed'), [{ streamId: 'usage', level: 'read' }]);
      assert.deepEqual(p.getForbiddenGetEventsStreamIds('_managed'), []);
    });

    it('[MSA3] a policy with exceptions: the withheld subtree is forbidden and the whole store is not readable', async () => {
      policy([{ streamId: M(''), level: 'read' }, { streamId: M('usage-llm'), level: 'none' }, { streamId: M('secret'), level: 'create-only' }]);
      const p = await personal();
      assert.equal(await reads(p, M('budget')), true, 'from the root entry');
      assert.equal(await reads(p, M('usage')), true);
      assert.equal(await reads(p, M('usage-llm-x')), false);
      assert.equal(await p.isStreamForbiddenForReading(M('usage-llm-x')), true);
      assert.equal(await reads(p, M('secret')), false);
      assert.equal(await creates(p, M('secret')), true, 'create-only creates without reading');
      assert.equal(await updates(p, M('secret')), false, 'create-only does not update');
      assert.equal(await p.canReadWholeStore('_managed'), false);
      assert.deepEqual(p.getForbiddenGetEventsStreamIds('_managed').sort(), ['secret', 'usage-llm']);
      assert.deepEqual(p.getCannotListStreamsStreamIds('_managed'), ['usage-llm']);
      policy([{ streamId: M(''), level: 'read' }]);
      assert.equal(await p.canReadWholeStore('_managed'), true, 'root read and no exception');
    });

    it('[MSA4] a wider policy gives what it says, up to manage, and nothing else', async () => {
      policy([{ streamId: M('budget'), level: 'manage' }, { streamId: M('usage'), level: 'contribute' }]);
      const p = await personal();
      assert.equal(await manages(p, M('budget')), true);
      assert.equal(await p.canCreateChildOnStream(M('budget')), true);
      assert.equal(await p.canDeleteStream(M('budget')), true);
      assert.equal(await creates(p, M('budget')), true);
      assert.equal(await creates(p, M('usage-llm')), true);
      assert.equal(await updates(p, M('usage-llm')), true);
      assert.equal(await manages(p, M('usage')), false, 'contribute does not manage');
      assert.equal(await p.canCreateChildOnStream(M('')), false, 'nothing at the root');
      assert.equal(await reads(p, M('secret')), false);
    });

    it('[MSA5] an invalid policy fails closed', async () => {
      policy([{ streamId: M(''), level: 'manage' }, { streamId: 'diary', level: 'read' }]);
      const p = await personal();
      assert.equal(await reads(p, M('usage')), false);
      assert.equal(await manages(p, M('')), false);
      policy([{ streamId: M(''), level: 'manage' }], false);
      assert.equal(await reads(p, M('usage')), false, 'inactive');
    });

    it('[MSA6] alias spellings are judged on the canonical id', async () => {
      policy([{ streamId: M(''), level: 'read' }, { streamId: M('secret'), level: 'none' }]);
      const p = await personal();
      for (const alias of [':local::_managed:secret', ':local::local::_managed:secret']) {
        assert.equal(await reads(p, alias), false, alias);
        assert.equal(await lists(p, alias), false, alias);
        assert.equal(await p.isStreamForbiddenForReading(alias), true, alias);
      }
      for (const alias of [':local::_managed:budget', ':local::_managed:']) {
        assert.equal(await reads(p, alias), true, alias);
        assert.equal(await creates(p, alias), false, alias);
        assert.equal(await manages(p, alias), false, alias);
        assert.equal(await p.canCreateChildOnStream(alias), false, alias);
      }
    });

    it('[MSA7] a policy change applies at once to an access already in use', async () => {
      policy([{ streamId: M('usage'), level: 'read' }]);
      const p = await personal();
      assert.equal(await reads(p, M('usage')), true);
      policy([]);
      assert.equal(await reads(p, M('usage')), false);
      policy([{ streamId: M('usage'), level: 'manage' }]);
      assert.equal(await manages(p, M('usage-llm')), true);
    });

    it('[MSA8] single-event reads: a managed event is judged by the policy, a local one as before', async () => {
      policy([{ streamId: M(''), level: 'read' }, { streamId: M('secret'), level: 'none' }]);
      const p = await personal();
      assert.equal(await canReadEvent(p, { streamIds: [M('usage')] }), true);
      assert.equal(await canReadEvent(p, { streamIds: [M('secret')] }), false);
      assert.equal(await isEventHiddenByGrants(p, [M('secret')]), true);
      assert.equal(await isEventHiddenByGrants(p, [M('usage')]), false);
      assert.equal(await canReadEvent(p, { streamIds: ['diary'] }), true);
      policy([]);
      assert.equal(await canReadEvent(p, { streamIds: [M('usage')] }), false);
    });

    it('[MSA9] create-time: the owner hands on at most the policy level on the store, anything elsewhere', async () => {
      policy([{ streamId: M('usage'), level: 'read' }, { streamId: M('budget'), level: 'contribute' }]);
      const p = await personal();
      const ok = (permissions) => p.canCreateAccess({ type: 'app', permissions });
      assert.equal(await ok([{ streamId: M('usage'), level: 'read' }]), true);
      assert.equal(await ok([{ streamId: M('usage-llm'), level: 'read' }]), true, 'below a policy entry');
      assert.equal(await ok([{ streamId: M('budget'), level: 'contribute' }]), true);
      assert.equal(await ok([{ streamId: M('usage'), level: 'contribute' }]), false);
      assert.equal(await ok([{ streamId: M('usage'), level: 'manage' }]), false);
      assert.equal(await ok([{ streamId: M('secret'), level: 'read' }]), false);
      assert.equal(await ok([{ streamId: M(''), level: 'read' }]), false, 'not the store root');
      assert.equal(await ok([{ streamId: ':local::_managed:usage', level: 'contribute' }]), false, 'alias spelling');
      assert.equal(await ok([{ streamId: M('secret'), level: 'none' }]), true, 'none only narrows');
      assert.equal(await ok([{ streamId: 'diary', level: 'manage' }, { streamId: '*', level: 'manage' }]), true, 'the account itself');
      assert.equal(await ok([{ streamId: 'diary', level: 'manage' }, { streamId: M('usage'), level: 'contribute' }]), false);
      assert.equal(await p.canManageAsChild({ type: 'shared', permissions: [{ streamId: M('budget'), level: 'manage' }] }), false);
      assert.equal(await p.canManageAsChild({ type: 'shared', permissions: [{ streamId: M('budget'), level: 'read' }] }), true);
      policy(undefined);
      assert.equal(await ok([{ streamId: M('usage'), level: 'read' }]), false, 'no policy: nothing to hand on');
    });
  });

  describe('other accesses (app, shared, consent, delegation): own grant capped by the policy', () => {
    it('[MSA10] the narrower of own grant and policy; none when either is missing', async () => {
      policy([{ streamId: M('usage'), level: 'read' }, { streamId: M('budget'), level: 'manage' }]);
      const a = await app([{ streamId: M(''), level: 'contribute' }]);
      assert.equal(await reads(a, M('usage')), true, 'read: own contribute, policy read');
      assert.equal(await creates(a, M('usage')), false, 'policy read caps own contribute');
      assert.equal(await creates(a, M('budget')), true, 'own contribute, policy manage');
      assert.equal(await manages(a, M('budget')), false, 'own contribute caps policy manage');
      assert.equal(await reads(a, M('secret')), false, 'no policy entry');
      assert.equal(await a.canGetEventsOnStream('*', '_managed'), false, 'no policy on the root');
      assert.equal(await a.canReadWholeStore('_managed'), false);
      const b = await app([{ streamId: M('usage'), level: 'read' }]);
      assert.equal(await reads(b, M('budget')), false, 'no own grant');
    });

    it('[MSA11] a wider policy never widens an own grant; no policy closes it', async () => {
      policy([{ streamId: M(''), level: 'manage' }]);
      const a = await app([{ streamId: M('usage'), level: 'read' }]);
      assert.equal(await reads(a, M('usage-llm')), true);
      assert.equal(await creates(a, M('usage')), false);
      assert.equal(await reads(a, M('budget')), false);
      policy(undefined);
      assert.equal(await reads(a, M('usage')), false, 'no policy');
      policy([{ streamId: M(''), level: 'manage' }, { streamId: 'diary', level: 'read' }]);
      assert.equal(await reads(a, M('usage')), false, 'invalid policy');
    });

    it('[MSA12] `*` never reaches the store; a grant stored in an alias spelling is capped like the canonical one', async () => {
      policy([{ streamId: M(''), level: 'read' }]);
      const star = await app([{ streamId: '*', level: 'manage' }]);
      assert.equal(await reads(star, M('usage')), false);
      assert.equal(await star.canGetEventsOnStream('*', '_managed'), false);
      assert.equal(await reads(star, 'diary'), true, 'its own reach is unchanged');
      // `:local::_managed:usage` routes to the managed stream `usage`.
      const alias = await app([{ streamId: ':local::_managed:usage', level: 'manage' }]);
      assert.equal(await reads(alias, M('usage')), true);
      assert.equal(await reads(alias, ':local::_managed:usage-llm'), true);
      assert.equal(await creates(alias, M('usage')), false, 'capped by the policy');
      assert.equal(await manages(alias, ':local::_managed:usage'), false, 'capped by the policy');
      assert.equal(await reads(alias, M('budget')), false);
    });

    it('[MSA13] shared accesses, with or without a consent or delegation marker, are capped the same way', async () => {
      policy([{ streamId: M('usage'), level: 'read' }]);
      for (const clientData of [undefined, { cmc: { role: 'data-grant' } }, { delegation: { kind: 'pat' } }, { managedStorage: { role: 'root' } }]) {
        const s = await shared([{ streamId: M('usage'), level: 'manage' }, { streamId: 'diary', level: 'read' }], clientData ? { clientData } : {});
        assert.equal(s.isPlatformAccess(), false, JSON.stringify(clientData));
        assert.equal(await reads(s, M('usage')), true);
        assert.equal(await creates(s, M('usage')), false);
        assert.equal(await manages(s, M('usage')), false);
        assert.equal(await reads(s, 'diary'), true, 'not a platform access: its other grants stay');
      }
    });

    it('[MSA14] list helpers: candidates from both sides, what either side withholds', async () => {
      policy([{ streamId: M(''), level: 'read' }, { streamId: M('secret'), level: 'none' }, { streamId: M('budget'), level: 'create-only' }]);
      const a = await app([{ streamId: M('usage'), level: 'read' }, { streamId: M('usage-llm-x'), level: 'none' }, { streamId: M('budget'), level: 'contribute' }]);
      const candidates = a.getStoresPermissions('_managed').map((e) => e.streamId).sort();
      assert.deepEqual(candidates, ['*', 'budget', 'secret', 'usage', 'usage-llm-x']);
      assert.deepEqual(a.getForbiddenGetEventsStreamIds('_managed').sort(), ['budget', 'secret', 'usage-llm-x']);
      assert.deepEqual(a.getCannotListStreamsStreamIds('_managed').sort(), ['budget', 'secret', 'usage-llm-x']);
      assert.equal(await reads(a, M('usage')), true);
      assert.equal(await reads(a, M('budget')), false, 'contribute and create-only leave create-only');
      assert.equal(await creates(a, M('budget')), true);
      assert.equal(await a.isStreamForbiddenForReading(M('budget')), true);
      assert.equal(await a.isStreamForbiddenForReading(M('secret')), false, 'no own grant: no level, not forbidden');
    });

    it('[MSA15] create-time: an app hands on at most its capped level on the store', async () => {
      policy([{ streamId: M('usage'), level: 'read' }]);
      const a = await app([{ streamId: M('usage'), level: 'contribute' }, { streamId: 'diary', level: 'manage' }]);
      const ok = (permissions) => a.canCreateAccess({ type: 'shared', permissions });
      assert.equal(await ok([{ streamId: M('usage'), level: 'read' }]), true);
      assert.equal(await ok([{ streamId: M('usage'), level: 'contribute' }]), false, 'above the capped level');
      assert.equal(await ok([{ streamId: M('budget'), level: 'read' }]), false);
      assert.equal(await ok([{ streamId: 'diary', level: 'contribute' }]), true);
      policy([{ streamId: M('usage'), level: 'contribute' }]);
      assert.equal(await ok([{ streamId: M('usage'), level: 'contribute' }]), true, 'a wider policy: its own grant');
    });
  });

  describe('platform accesses', () => {
    it('[MSA16] a root holds its stored permissions on the store, whatever the policy', async () => {
      policy(undefined);
      const r = await root([{ streamId: M(''), level: 'manage' }]);
      assert.equal(r.isPlatformAccess(), true);
      for (const id of [M(''), M('usage'), M('usage-llm-x'), M('budget')]) {
        assert.equal(await manages(r, id), true, id);
        assert.equal(await creates(r, id), true, id);
        assert.equal(await reads(r, id), true, id);
      }
      assert.equal(await r.canCreateChildOnStream(M('')), true);
      assert.equal(await r.canReadWholeStore('_managed'), true);
      policy([{ streamId: M('usage'), level: 'none' }]);
      assert.equal(await reads(r, M('usage')), true, 'the policy does not cap a platform access');
      assert.equal(await r.canReadWholeStore('_managed'), true);
      assert.deepEqual(r.getForbiddenGetEventsStreamIds('_managed'), []);
    });

    it('[MSA17] a platform access reaches nothing outside the store, even with stored grants there', async () => {
      policy(undefined);
      const r = await root([{ streamId: M(''), level: 'manage' }, { streamId: '*', level: 'manage' }, { streamId: 'diary', level: 'manage' }, { streamId: ':_audit:', level: 'read' }]);
      assert.equal(await reads(r, 'diary'), false);
      assert.equal(await manages(r, 'diary'), false);
      assert.equal(await r.canGetEventsOnStream('*', 'local'), false);
      assert.equal(await r.canCreateChildOnStream(null), false);
      assert.equal(await r.canGetEventsOnStream('*', '_audit'), false);
      assert.equal(await r.canReadWholeStore('local'), false);
      assert.deepEqual(r.getStoresPermissions('local'), []);
      // the entries the server injects stay
      assert.equal(r.getStreamPermission('account', ':_system:account')?.level, 'none');
      // and it creates no access outside the store
      assert.equal(await r.canCreateAccess({ type: 'shared', permissions: [{ streamId: 'diary', level: 'read' }] }), false);
      assert.equal(await r.canCreateAccess({ type: 'shared', permissions: [{ streamId: M('usage'), level: 'contribute' }] }), true);
    });

    it('[MSA18] a child holds what it was given, no more', async () => {
      policy([{ streamId: M(''), level: 'manage' }]);
      const c = await child([{ streamId: M('usage'), level: 'contribute' }, { streamId: M('budget'), level: 'read' }, { streamId: 'diary', level: 'read' }]);
      assert.equal(c.isPlatformAccess(), true);
      assert.equal(await creates(c, M('usage-llm')), true);
      assert.equal(await manages(c, M('usage')), false);
      assert.equal(await reads(c, M('budget')), true);
      assert.equal(await creates(c, M('budget')), false);
      assert.equal(await reads(c, M('secret')), false);
      assert.equal(await reads(c, 'diary'), false, 'outside the store');
      assert.equal(await c.canCreateAccess({ type: 'shared', permissions: [{ streamId: M('usage'), level: 'read' }] }), false, 'a shared access creates nothing');
    });
  });
});
