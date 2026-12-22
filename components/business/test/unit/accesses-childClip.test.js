/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [CCVT] A shared access limited to its managing access at use time
 * (`AccessLogic.attachManagingAccess`), and the resolution of that managing
 * access (`accesses/managingAccess.ts`). Hand-built accesses over a fake
 * stream tree, a fake storage for the resolution: no data is read.
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { AccessLogic } from '../../src/accesses/AccessLogic.ts';
import { resolveManagingAccess, childClipOn } from '../../src/accesses/managingAccess.ts';
import { getConfigSync } from '@pryv/boiler';
import { childClipEnforced, childClipProblem } from '../../src/accesses/childClipConfig.ts';
const require = createRequire(import.meta.url);
const timestamp = require('unix-timestamp');

// Local stream tree: A > A/B > A/B/C ; Z ; X (no parent)
const PARENTS = { A: null, 'A/B': 'A', 'A/B/C': 'A/B', Z: null, X: null };
const USER = 'ccv-user';
const LEVELS = ['none', 'read', 'create-only', 'contribute', 'manage'];
const RANK = { none: -1, read: 0, 'create-only': 1, contribute: 1, manage: 2 };

async function logic (access, parents = PARENTS) {
  const l = new AccessLogic(USER, access);
  l._parentIdOf = async (storeId, id) => storeId === 'local' ? (parents[id] ?? null) : null;
  if (access.type !== 'personal') await l.loadPermissions();
  return l;
}
const app = (permissions, extra = {}) => logic({ id: 'ccv-app', type: 'app', token: 'ccv-app-t', permissions, ...extra });
const shared = (permissions, extra = {}) => logic({ id: 'ccv-shared', type: 'shared', token: 'ccv-shared-t', createdBy: 'ccv-app', permissions, ...extra });

/** The level the table of levels gives a child granted `child` under a managing access holding `manager`. */
function expectedMeet (manager, child) {
  if (!(manager in RANK) || !(child in RANK)) return 'none';
  if (manager === 'none' || child === 'none') return 'none';
  if (manager === child) return manager;
  if (manager === 'create-only' || child === 'create-only') {
    const other = manager === 'create-only' ? child : manager;
    return other === 'read' ? 'none' : 'create-only';
  }
  return RANK[manager] < RANK[child] ? manager : child;
}

describe('[CCVT] AccessLogic: a shared access limited to its managing access', function () {
  it('[CCV01] each stream level is the narrower of the two (every pair, and a name that is no level); none where the managing access holds nothing; detached again: its own', async () => {
    for (const m of [...LEVELS, 'bogus']) {
      for (const c of [...LEVELS, 'bogus']) {
        const manager = await app([{ streamId: 'A', level: m }]);
        const child = await shared([{ streamId: 'A', level: c }]);
        assert.equal(await child._getStreamPermissionLevel('A/B'), c, 'unattached: its own (' + c + ')');
        child.attachManagingAccess(manager);
        assert.equal(child.isClipped(), true);
        assert.equal(await child._getStreamPermissionLevel('A/B'), expectedMeet(m, c), m + ' x ' + c);
        assert.equal(await child._getStreamPermissionLevel('A'), expectedMeet(m, c), m + ' x ' + c + ' on the entry itself');
        child.attachManagingAccess(null);
        assert.equal(child.isClipped(), false);
        assert.equal(await child._getStreamPermissionLevel('A'), c, 'detached: its own again');
      }
    }
    const manager = await app([{ streamId: 'Z', level: 'manage' }]);
    const child = await shared([{ streamId: 'A', level: 'read' }]);
    child.attachManagingAccess(manager);
    assert.equal(await child._getStreamPermissionLevel('A'), 'none', 'the managing access holds nothing there');
    assert.equal(await child.canGetEventsOnStream('A', 'local'), false);
    assert.equal(await child._getStreamPermissionLevel('Z'), undefined, 'nothing of its own there: nothing gained');
    assert.equal(await child.canGetEventsOnStream('Z', 'local'), false);
  });

  it('[CCV02] candidates and exclusion sets are the union of both sides, each once; forced streams too; unattached: unchanged', async () => {
    const manager = await app([
      { streamId: 'A', level: 'read' },
      { streamId: 'A/B', level: 'none' },
      { streamId: 'Z', level: 'create-only' },
      { streamId: ':ext:E', level: 'read' },
      { feature: 'forcedStreams', streams: ['F'] }
    ]);
    const child = await shared([
      { streamId: 'A', level: 'read' },
      { streamId: 'X', level: 'none' }
    ]);
    const before = {
      stores: child.getStoresPermissions('local'),
      forbidden: child.getForbiddenGetEventsStreamIds('local'),
      cannotList: child.getCannotListStreamsStreamIds('local'),
      forced: child.getForcedStreamsGetEventsStreamIds('local'),
      listable: child.getListableStreamIds(),
      storeIds: child.getStoreIdsWithPermissions()
    };
    assert.deepEqual(before.forbidden, ['X']);
    assert.equal(before.forced, undefined);
    assert.equal(before.storeIds.includes('ext'), false);

    child.attachManagingAccess(manager);
    assert.deepEqual(child.getStoresPermissions('local').map((p) => p.streamId).sort(), ['A', 'A/B', 'X', 'Z']);
    assert.deepEqual(child.getForbiddenGetEventsStreamIds('local').sort(), ['A/B', 'X', 'Z']);
    const cannotList = child.getCannotListStreamsStreamIds('local');
    for (const id of ['X', 'A/B']) assert.ok(cannotList.includes(id), id);
    assert.equal(new Set(cannotList).size, cannotList.length, 'each once');
    assert.deepEqual(child.getForcedStreamsGetEventsStreamIds('local'), ['F']);
    // (The audit store aside: each side holds a read entry on its own audit trail.)
    assert.deepEqual(child.getListableStreamIds().filter((l) => l.storeId !== '_audit').map((l) => l.storeId + '/' + l.streamId).sort(), ['ext/E', 'local/A', 'local/Z']);
    assert.ok(child.getStoreIdsWithPermissions().includes('ext'));
    assert.deepEqual(child.getStoresPermissions('ext').map((p) => p.streamId), ['E']);
    // A candidate of the managing access is judged with this access's own grant: none here.
    assert.equal(await child.canGetEventsOnStream('E', 'ext'), false);

    child.attachManagingAccess(null);
    assert.deepEqual(child.getStoresPermissions('local'), before.stores);
    assert.deepEqual(child.getForbiddenGetEventsStreamIds('local'), before.forbidden);
    assert.deepEqual(child.getCannotListStreamsStreamIds('local'), before.cannotList);
    assert.equal(child.getForcedStreamsGetEventsStreamIds('local'), undefined);
    assert.deepEqual(child.getListableStreamIds(), before.listable);
    assert.deepEqual(child.getStoreIdsWithPermissions(), before.storeIds);
  });

  it('[CCV03] whole-store read needs both sides; an event in a stream either side withholds is hidden', async () => {
    const child = await shared([{ streamId: '*', level: 'read' }]);
    assert.equal(await child.canReadWholeStore('local'), true, 'unattached');
    child.attachManagingAccess(await app([{ streamId: '*', level: 'read' }]));
    assert.equal(await child.canReadWholeStore('local'), true);
    child.attachManagingAccess(await app([{ streamId: '*', level: 'read' }, { streamId: 'A/B', level: 'none' }]));
    assert.equal(await child.canReadWholeStore('local'), false, 'a none entry of the managing access');
    assert.equal(await child.isStreamForbiddenForReading('A/B/C'), true);
    assert.equal(await child.isStreamForbiddenForReading('A'), false);
    child.attachManagingAccess(await app([{ streamId: 'A', level: 'read' }]));
    assert.equal(await child.canReadWholeStore('local'), false, 'the managing access reads A only');
    assert.equal(await child.canGetEventsOnStream('*', 'local'), false);
    assert.equal(await child.canGetEventsOnStream('A/B', 'local'), true);
    assert.equal(await child.isStreamForbiddenForReading('Z'), true, 'its own `*` there, nothing of the managing access: none');
    child.attachManagingAccess(await app([{ streamId: '*', level: 'read' }, { feature: 'forcedStreams', streams: ['A'] }]));
    assert.equal(await child.canReadWholeStore('local'), false, 'forced streams of the managing access');
  });

  it('[CCV04] the hand-down restrictions of the managing access bind; selfRevoke and selfAudit stay its own; relationship reach needs both', async () => {
    const features = {
      webhooks: (l) => l.canUseWebhooks(),
      secretSharing: (l) => l.canCreateSharedSecrets(),
      accessCreation: (l) => l.canCreateAccesses()
    };
    for (const [feature, allowed] of Object.entries(features)) {
      const child = await shared([{ streamId: 'A', level: 'read' }]);
      child.attachManagingAccess(await app([{ streamId: 'A', level: 'read' }, { feature, setting: 'forbidden' }]));
      assert.equal(allowed(child), false, feature);
      child.attachManagingAccess(await app([{ streamId: 'A', level: 'read' }]));
      assert.equal(allowed(child), true, feature + ': not forbidden by the managing access');
    }
    const child = await shared([{ streamId: 'A', level: 'read' }, { feature: 'webhooks', setting: 'forbidden' }]);
    child.attachManagingAccess(await app([{ streamId: 'A', level: 'read' }]));
    assert.equal(child.canUseWebhooks(), false, 'its own restriction stays');
    assert.equal(child.can('webhooks.create'), 'Webhooks are not allowed with this access: it carries the feature permission "webhooks: forbidden".');

    const own = await shared([{ streamId: 'A', level: 'read' }]);
    own.attachManagingAccess(await app([{ streamId: 'A', level: 'read' }, { feature: 'selfRevoke', setting: 'forbidden' }, { feature: 'selfAudit', setting: 'forbidden' }]));
    assert.equal(own._canSelfRevoke(), true, 'selfRevoke: its own');
    if (own.permissions.some((p) => p.streamId === ':_audit:access-ccv-shared')) {
      assert.equal(await own._getStreamPermissionLevel(':_audit:access-ccv-shared'), 'read', 'its own audit trail: not narrowed');
    }

    const reach = await shared([{ streamId: 'A', level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }]);
    reach.attachManagingAccess(await app([{ streamId: 'A', level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }]));
    assert.equal(reach.canReachRelationships(), true);
    reach.attachManagingAccess(await app([{ streamId: 'A', level: 'read' }]));
    assert.equal(reach.canReachRelationships(), false, 'the managing access no longer reaches relationships');
  });

  it('[CCV10] a platform child access is met with its platform root on the managed store', async () => {
    const M = (id) => ':_managed:' + id;
    const root = (permissions) => logic({ id: 'ccv-root', type: 'app', token: 'ccv-root-t', permissions, clientData: { managedStorage: { role: 'root' } } });
    const child = await logic({ id: 'ccv-pchild', type: 'shared', token: 'ccv-pchild-t', createdBy: 'ccv-root', permissions: [{ streamId: M('reports'), level: 'contribute' }], clientData: { managedStorage: { role: 'child', rootId: 'ccv-root' } } });
    assert.equal(child.isPlatformAccess(), true, 'fixture: a platform child');
    assert.equal(await child._getStreamPermissionLevel(M('reports')), 'contribute', 'unattached: its own');
    child.attachManagingAccess(await root([{ streamId: M(''), level: 'manage' }]));
    assert.equal(await child._getStreamPermissionLevel(M('reports')), 'contribute', 'a root holding more: its own');
    assert.equal(await child.canCreateEventsOnStream(M('reports')), true);
    child.attachManagingAccess(await root([{ streamId: M(''), level: 'read' }]));
    assert.equal(await child._getStreamPermissionLevel(M('reports')), 'read', 'a root narrowed to read');
    assert.equal(await child.canCreateEventsOnStream(M('reports')), false);
    assert.equal(await child.canGetEventsOnStream('reports', '_managed'), true);
    child.attachManagingAccess(await root([{ streamId: M('other'), level: 'read' }]));
    assert.equal(await child._getStreamPermissionLevel(M('reports')), 'none', 'a root that lost the grant');
    assert.equal(await child.canGetEventsOnStream('reports', '_managed'), false);
    child.attachManagingAccess(null);
    assert.equal(await child._getStreamPermissionLevel(M('reports')), 'contribute', 'detached: its own again');
  });

  it('[CCV07] accesses.childClip: off (default, unset, the YAML 1.1 boolean) or enforce; any other value counts as enforce and is reported', () => {
    const cfg = (value) => ({ get: (key) => key === 'accesses:childClip' ? value : undefined });
    for (const v of [undefined, null, 'off', false]) {
      assert.equal(childClipEnforced(cfg(v)), false, String(v));
      assert.equal(childClipProblem(v), null, String(v));
    }
    assert.equal(childClipEnforced(cfg('enforce')), true);
    assert.equal(childClipProblem('enforce'), null);
    assert.equal(childClipEnforced(cfg('on')), true);
    assert.match(childClipProblem('on'), /must be 'off' or 'enforce'/);
  });

  it('[CCV11] childClipOn: a failure to read the setting is thrown, never read as off', function () {
    let config;
    try { config = getConfigSync(); } catch { return this.skip(); } // configuration not loaded in this run
    const own = Object.prototype.hasOwnProperty.call(config, 'get');
    const get = config.get;
    config.get = function (key) {
      if (key === 'accesses:childClip') throw new Error('ccv11 read failure');
      return get.call(this, key);
    };
    try {
      assert.throws(() => childClipOn(), /ccv11 read failure/);
    } finally {
      if (own) config.get = get; else delete config.get;
    }
    assert.equal(typeof childClipOn(), 'boolean', 'restored');
  });

  it('[CCU28] a level computed against a managing access replaced meanwhile is not served afterwards', async () => {
    const wide = await app([{ streamId: 'A', level: 'read' }]);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const realLevel = wide._getStreamPermissionLevel.bind(wide);
    wide._getStreamPermissionLevel = async (id) => { await gate; return await realLevel(id); };
    const narrow = await app([{ streamId: 'Z', level: 'read' }]);
    const child = await shared([{ streamId: 'A', level: 'read' }]);
    child.attachManagingAccess(wide);
    const inFlight = child._getStreamPermissionLevel('A');
    child.attachManagingAccess(narrow);
    release();
    assert.equal(await inFlight, 'read', 'the request already running keeps its answer');
    assert.equal(await child._getStreamPermissionLevel('A'), 'none', 'the next one is judged against the current managing access');
    // The same managing object attached again keeps the cache; another one starts afresh.
    child.attachManagingAccess(narrow);
    assert.equal(await child._getStreamPermissionLevel('A'), 'none');
    child.attachManagingAccess(await app([{ streamId: 'A', level: 'contribute' }]));
    assert.equal(await child._getStreamPermissionLevel('A'), 'read');
  });
});

describe('[CCVR] resolution of the managing access', function () {
  const NOW = () => timestamp.now();
  let counter = 0;
  /** A fake storage over `live` and `deleted` rows (by id); `reads` counts its reads. */
  function storage (live, deleted = {}) {
    const s = {
      reads: 0,
      accesses: {
        findOne (user, query, opts, cb) { s.reads++; cb(null, live[query.id] ?? null); },
        findDeletionRecords (user, query, opts, cb) { s.reads++; cb(null, deleted[query.id] ? [deleted[query.id]] : []); }
      }
    };
    return s;
  }
  function user () { return { id: 'ccvr-user-' + (++counter), username: 'ccvr-' + counter }; }
  const resolve = (u, child, st) => resolveManagingAccess(u, child, { storage: st, useCache: false });
  const childRow = (createdBy, extra = {}) => new AccessLogic('x', { id: 'ccvr-child', type: 'shared', token: 't', createdBy, permissions: [{ streamId: 'A', level: 'read' }], ...extra });
  const appRow = (id, extra = {}) => ({ id, type: 'app', token: id + '-t', createdBy: 'ccvr-owner', permissions: [{ streamId: 'A', level: 'read' }], ...extra });

  it('[CCV05] one outcome per kind of creator', async () => {
    const live = {
      'ccvr-owner': { id: 'ccvr-owner', type: 'personal', token: 'p' },
      'ccvr-app': appRow('ccvr-app'),
      'ccvr-expired': appRow('ccvr-expired', { expires: NOW() - 10 }),
      'ccvr-grant': appRow('ccvr-grant', { createdBy: 'system' }),
      'ccvr-session': appRow('ccvr-session', { createdBy: 'system', expires: NOW() - 10, clientData: { oauth: { dataGrantId: 'ccvr-grant' } } })
    };
    const deleted = {
      'ccvr-gone-app': appRow('ccvr-gone-app', { deleted: NOW() }),
      'ccvr-gone-owner': { id: 'ccvr-gone-owner', type: 'personal', deleted: NOW() },
      'ccvr-retired-session': appRow('ccvr-retired-session', { createdBy: 'system', deleted: NOW(), clientData: { oauth: { dataGrantId: 'ccvr-grant' } } })
    };
    const st = storage(live, deleted);
    const kind = async (child) => (await resolve(user(), child, st)).kind;
    assert.equal(await kind(new AccessLogic('x', { id: 'c', type: 'app', token: 't', createdBy: 'ccvr-owner', permissions: [] })), 'none', 'an app access');
    assert.equal(await kind(new AccessLogic('x', { id: 'c', type: 'personal', token: 't' })), 'none', 'a personal access');
    assert.equal(await kind(childRow('system')), 'none', 'minted by the platform');
    assert.equal(await kind(childRow(':bad')), 'none', 'no readable reference');
    assert.equal(await kind(childRow(undefined)), 'none', 'no creator');
    assert.equal(await kind(childRow('ccvr-owner')), 'personal', 'created by the owner');
    assert.equal(await kind(childRow('ccvr-gone-owner')), 'personal', 'created by a deleted personal access');
    for (const createdBy of ['ccvr-app', 'ccvr-app caller-1', 'ccvr-app:2']) {
      const r = await resolve(user(), childRow(createdBy), st);
      assert.equal(r.kind, 'managed', createdBy);
      assert.equal(r.manager.id, 'ccvr-app', createdBy);
    }
    for (const [what, child] of [
      ['stamped with its grant', childRow('ccvr-anything', { clientData: { oauth: { dataGrantId: 'ccvr-grant' } } })],
      ['of a live session, not stamped (the session expired)', childRow('ccvr-session')],
      ['of a retired session, not stamped', childRow('ccvr-retired-session')]
    ]) {
      const r = await resolve(user(), child, st);
      assert.equal(r.kind, 'managed', what);
      assert.equal(r.manager.id, 'ccvr-grant', what);
    }
    assert.equal(await kind(childRow('ccvr-expired')), 'expired');
    assert.equal(await kind(childRow('ccvr-gone-app')), 'orphan');
    assert.equal(await kind(childRow('ccvr-nobody')), 'absent');
  });

  it('[CCV08] an outcome that cannot change is remembered on the access; managed and expired are read again', async () => {
    const st = storage({ 'ccvr-owner': { id: 'ccvr-owner', type: 'personal', token: 'p' }, 'ccvr-app': appRow('ccvr-app') });
    const u = user();
    for (const [createdBy, expected, remembered] of [['ccvr-owner', 'personal', true], ['ccvr-nobody', 'absent', true], ['ccvr-app', 'managed', false]]) {
      const child = childRow(createdBy);
      assert.equal((await resolve(u, child, st)).kind, expected);
      const reads = st.reads;
      assert.equal((await resolve(u, child, st)).kind, expected);
      assert.equal(st.reads === reads, remembered, createdBy + ': remembered ' + remembered);
    }
  });

  it('[CCV09] a managing access in the access cache (as the request paths put it there) is used without a storage read', async function () {
    const cache = require('cache').default;
    const RequiredAccessLogic = require('../../src/accesses/AccessLogic.ts').default;
    const u = user();
    const manager = new RequiredAccessLogic(u.id, appRow('ccvr-cached'));
    cache.setAccessLogic(u.id, manager);
    if (cache.getAccessLogicForId(u.id, 'ccvr-cached') == null) return this.skip(); // caching off in this run
    const st = storage({});
    const r = await resolveManagingAccess(u, childRow('ccvr-cached'), { storage: st, useCache: true });
    assert.equal(r.kind, 'managed');
    assert.equal(r.manager, manager);
    assert.equal(st.reads, 0);
  });

  it('[CCV12] a storage failure rejects (fails closed), for the live row and for the deletion record', async () => {
    const failing = (which) => ({
      accesses: {
        findOne (u, query, opts, cb) { if (which === 'findOne') return cb(new Error('ccv12 ' + which)); cb(null, null); },
        findDeletionRecords (u, query, opts, cb) { if (which === 'findDeletionRecords') return cb(new Error('ccv12 ' + which)); cb(null, []); }
      }
    });
    for (const which of ['findOne', 'findDeletionRecords']) {
      const child = childRow('ccvr-app');
      await assert.rejects(resolve(user(), child, failing(which)), new RegExp('ccv12 ' + which), which);
      assert.equal(child._managingOutcome, undefined, which + ': nothing remembered');
    }
  });

  it('[CCV06] a shared managing access is limited in turn; a loop or a chain past three accesses is refused', async () => {
    const sharedRow = (id, createdBy) => ({ id, type: 'shared', token: id + '-t', createdBy, permissions: [{ streamId: 'A', level: 'read' }] });
    const st = storage({
      'ccvr-app': appRow('ccvr-app'),
      s1: sharedRow('s1', 'ccvr-app'),
      s2: sharedRow('s2', 's1'),
      s3: sharedRow('s3', 's2'),
      l1: sharedRow('l1', 'l2'),
      l2: sharedRow('l2', 'l1')
    });
    const r = await resolve(user(), childRow('s1'), st);
    assert.equal(r.kind, 'managed');
    assert.equal(r.manager.id, 's1');
    assert.equal(r.manager.isClipped(), true, 's1 limited by its own manager');
    assert.equal(r.manager._managing.id, 'ccvr-app');
    assert.equal((await resolve(user(), childRow('s2'), st)).kind, 'managed', 'three accesses up: still followed');
    assert.equal((await resolve(user(), childRow('s3'), st)).kind, 'orphan', 'four: refused');
    assert.equal((await resolve(user(), childRow('l1'), st)).kind, 'orphan', 'a loop: refused');
  });
});
