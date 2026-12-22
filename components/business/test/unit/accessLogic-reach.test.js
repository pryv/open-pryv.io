/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [RFOU] The `relationshipReach` feature permission: the one default-deny
 * feature, and the anchor region the CMC namespace is for an access of OAuth
 * lineage.
 */

import assert from 'node:assert/strict';
import { AccessLogic } from '../../src/accesses/AccessLogic.ts';
import { FEATURE_PERMISSION_NAMES, INHERITED_RESTRICTION_FEATURES } from '../../src/accesses/permissionSet.ts';
import * as hr from '../../src/streams/hiddenRegions.ts';

async function app (features, extra = {}) {
  const logic = new AccessLogic('rfo-user', {
    id: 'rfo-access',
    type: 'app',
    token: 'rfo-token',
    permissions: [{ streamId: 'diary', level: 'read' }, ...features],
    ...extra,
  });
  await logic.loadPermissions();
  return logic;
}

describe('[RFOU] relationshipReach and the anchor region', () => {
  it('[RFO5] default deny: absent and forbidden do not reach, allowed and the personal access do; a creator without it gives forbidden only', async () => {
    assert.ok(FEATURE_PERMISSION_NAMES.includes('relationshipReach'));
    assert.ok(!INHERITED_RESTRICTION_FEATURES.includes('relationshipReach'));
    assert.equal((await app([])).canReachRelationships(), false);
    assert.equal((await app([{ feature: 'relationshipReach', setting: 'forbidden' }])).canReachRelationships(), false);
    const holder = await app([{ feature: 'relationshipReach', setting: 'allowed' }]);
    assert.equal(holder.canReachRelationships(), true);
    const personal = new AccessLogic('rfo-user', { id: 'p', type: 'personal', token: 'p' });
    assert.equal(personal.canReachRelationships(), true);
    // children
    const without = await app([]);
    assert.equal(without._canCreateAccessWithFeaturePermission({ feature: 'relationshipReach', setting: 'allowed' }), false);
    assert.equal(without._canCreateAccessWithFeaturePermission({ feature: 'relationshipReach', setting: 'forbidden' }), true);
    assert.equal(holder._canCreateAccessWithFeaturePermission({ feature: 'relationshipReach', setting: 'allowed' }), true);
    const child = { type: 'shared', permissions: [{ streamId: 'diary', level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }] };
    assert.equal(await without.canCreateAccess(child), false);
    assert.equal(await holder.canCreateAccess(child), true);
    // nothing to inherit: a child without the entry has no reach
    const plain = { permissions: [{ streamId: 'diary', level: 'read' }] };
    holder.inheritRestrictions(plain);
    assert.deepEqual(plain.permissions, [{ streamId: 'diary', level: 'read' }]);
  });

  it('[ALRA1] a child holding the feature: its app scope anchors must be the creator\'s anchors or below one', async () => {
    const FEATURE = { feature: 'relationshipReach', setting: 'allowed' };
    const child = (streamId, features = [FEATURE]) => ({ type: 'shared', permissions: [{ streamId, level: 'read' }, ...features] });
    const anchored = await app([{ streamId: ':_cmc:apps:study', level: 'read' }, FEATURE]);
    assert.equal(await anchored.canCreateAccess(child(':_cmc:apps:study')), true, 'its own anchor');
    assert.equal(await anchored.canCreateAccess(child('diary')), true, 'no app scope: nothing to cover');
    const star = await app([{ streamId: '*', level: 'read' }, FEATURE]);
    assert.equal(await star.canCreateAccess(child(':_cmc:apps:study')), false, 'read through `*`: no anchor');
    assert.equal(await star.canCreateAccess(child(':_cmc:apps:study', [])), true, 'the same child without the feature');
    assert.equal(await star.canCreateAccess(child(':_cmc:apps:study', [{ feature: 'relationshipReach', setting: 'forbidden' }])), true, 'forbidden only narrows');
    const other = await app([{ streamId: '*', level: 'read' }, { streamId: ':_cmc:apps:other', level: 'read' }, FEATURE]);
    assert.equal(await other.canCreateAccess(child(':_cmc:apps:study')), false, 'another scope');
    assert.equal(await other.canCreateAccess(child(':_cmc:apps:other')), true, 'its anchor');
    // Cover is by `:` segment, below the anchor only (levels through `*`, so
    // the anchors alone decide).
    const study = await app([{ streamId: '*', level: 'read' }, { streamId: ':_cmc:apps:study', level: 'read' }, FEATURE]);
    assert.equal(await study.canCreateAccess(child(':_cmc:apps:study:sub')), true, 'a scope below its anchor');
    assert.equal(await study.canCreateAccess(child(':local::_cmc:apps:study:sub')), true, 'the same in its :local: spelling');
    const sub = await app([{ streamId: '*', level: 'read' }, { streamId: ':_cmc:apps:study:sub', level: 'read' }, FEATURE]);
    assert.equal(await sub.canCreateAccess(child(':_cmc:apps:study')), false, 'the parent of its anchor');
    assert.equal(await sub.canCreateAccess(child(':_cmc:apps:study:sub')), true, 'its anchor');
    const roster = await app([{ streamId: '*', level: 'read' }, { streamId: ':_cmc:apps:clinic:roster-a', level: 'read' }, FEATURE]);
    assert.equal(await roster.canCreateAccess(child(':_cmc:apps:clinic:roster-ab')), false, 'a sibling sharing its name as a prefix');
    assert.equal(await roster.canCreateAccess(child(':_cmc:apps:clinic:roster-a:x')), true, 'below it');
  });

  it('[RFO13] the anchor rule: a registry grant, a registry or unknown lineage, and any OAuth access holding the feature; never an access without clientData.oauth', async () => {
    const FEATURE = { feature: 'relationshipReach', setting: 'allowed' };
    const ANCHOR = { streamId: ':_cmc:apps:study', level: 'read' };
    const rows = [
      // [clientData.oauth, with the feature?, anchored?]
      [{ grantOf: 'client-1' }, false, true],
      [{ grantOf: 'client-1', lineage: 'cmc' }, false, true],
      [{ grantOf: '' }, false, false],
      [{ dataGrantId: 'g1', lineage: 'registry' }, false, true],
      [{ dataGrantId: 'g1', lineage: 'registry' }, true, true],
      [{ dataGrantId: 'g1', lineage: 'cmc' }, false, false],
      [{ dataGrantId: 'g1', lineage: 'cmc' }, true, true],
      [{ dataGrantId: 'g1', lineage: 'access' }, false, false],
      [{ dataGrantId: 'g1', lineage: 'access' }, true, true],
      [{ dataGrantId: 'g1', lineage: 'other' }, false, true],
      [{ dataGrantId: 'g1', lineage: null }, false, true],
      [{ dataGrantId: 'g1' }, false, false],
      [{ dataGrantId: 'g1' }, true, true],
      [undefined, false, false],
      [undefined, true, false],
      ['x', true, false],
      [['registry'], true, false],
    ];
    for (const [oauth, feature, anchored] of rows) {
      const clientData = oauth === undefined ? {} : { oauth };
      const permissions = feature ? [ANCHOR, FEATURE] : [ANCHOR];
      const label = JSON.stringify({ oauth, feature });
      // the plain row shape (as canReadEvent may get it) and the loaded access
      assert.equal(hr.namedRegionFor({ clientData, permissions }, ':_cmc:apps:study') != null, anchored, 'row ' + label);
      const logic = await app(feature ? [ANCHOR, FEATURE] : [ANCHOR], { clientData });
      assert.equal(await logic.canGetEventsOnStream(':_cmc:apps:study', 'local'), !anchored, 'read ' + label);
    }
  });

  it('[RFO13C] an anchored access manages no stream under :_cmc:, whatever its level; others are unchanged', async () => {
    const managing = [{ streamId: ':_cmc:apps:study', level: 'manage' }, { feature: 'relationshipReach', setting: 'allowed' }];
    const anchored = await app(managing, { clientData: { oauth: { dataGrantId: 'g1', lineage: 'access' } } });
    const plain = await app(managing);
    for (const id of [':_cmc:apps:study', ':_cmc:apps:study:x']) {
      assert.equal(await anchored.canCreateChildOnStream(id), false, 'child ' + id);
      assert.equal(await anchored.canUpdateStream(id), false, 'update ' + id);
      assert.equal(await anchored.canDeleteStream(id), false, 'delete ' + id);
    }
    assert.equal(await plain.canCreateChildOnStream(':_cmc:apps:study'), true, 'plain child');
    assert.equal(await plain.canUpdateStream(':_cmc:apps:study'), true, 'plain update');
    assert.equal(await anchored.canUpdateStream('diary'), false, 'diary is read');
  });

  it('[RFO13B] an anchored access reaches nothing under :_cmc:, whatever its permissions; others are unchanged', async () => {
    const anchors = [{ streamId: ':_cmc:apps:study', level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }];
    const oauth = await app(anchors, { clientData: { oauth: { dataGrantId: 'g1' } } });
    const plain = await app(anchors);
    for (const id of [':_cmc:apps:study', ':_cmc:apps:study:a', ':_cmc:apps:study:chats:bob', ':local::_cmc:apps:study', ':_cmc:', ':_cmc', ':_cmc:inbox']) {
      assert.equal(await oauth.canGetEventsOnStream(id, 'local'), false, 'read ' + id);
      assert.equal(await oauth.canListStream(id), false, 'list ' + id);
      assert.equal(await oauth.canCreateEventsOnStream(id), false, 'write ' + id);
      assert.equal(hr.isShownInListing(oauth, id), false, 'listing ' + id);
      assert.equal(hr.isNamedStreamWithheldFrom(oauth, id), true, 'withheld ' + id);
    }
    assert.equal(await oauth.canGetEventsOnStream('diary', 'local'), true);
    assert.ok(hr.namedRootsOutOfReach(oauth).includes(':_cmc:'));
    // the same permissions without the OAuth link: read as today
    assert.equal(await plain.canGetEventsOnStream(':_cmc:apps:study', 'local'), true);
    assert.equal(hr.isShownInListing(plain, ':_cmc:apps:study'), true);
    assert.ok(!hr.namedRootsOutOfReach(plain).includes(':_cmc:'));
    assert.ok(!hr.wildcardExcludedRoots().includes(':_cmc:'));
    // a stored, non-object value is no OAuth link
    assert.equal(hr.namedRegionFor({ clientData: { oauth: 'x' } }, ':_cmc:apps:study'), null);
    assert.equal(hr.namedRegionOf(':_cmc:apps:study'), null);
  });
});
