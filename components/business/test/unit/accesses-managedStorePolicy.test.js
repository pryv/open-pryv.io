/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [MSP] The managed-store policy module: which ids route to the managed
 * store (any spelling), which accesses are platform accesses (the
 * server-owned marker in the shape the server writes), and the level the
 * user policy gives (own entry, nearest ancestor, store root), failing
 * closed on an invalid or inactive policy.
 */

import assert from 'node:assert/strict';
import {
  MANAGED_STORE_ID, MANAGED_STORE_ROOT, MAX_POLICY_ENTRIES,
  isManagedStream, managedInStoreId, platformAccessRole, isPlatformAccess,
  policyProblems, userPolicyLevel, userPolicyEntries, userPolicyWithholdsReading, policyRevision,
  setPolicySourceForTests
} from '../../src/accesses/managedStorePolicy.ts';
import { PERMISSION_LEVEL_VALUES } from '../../src/accesses/permissionSet.ts';
import { SCHEMA } from '../../src/platformConfig/schema.ts';
import { CAPABILITY_NAMES, offeredCapabilities } from '../../src/admin/capabilities.ts';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createValidator } = require('utils/src/jsonValidator.ts');

// usage -> usage-llm -> usage-llm-x ; budget ; loop-a <-> loop-b (a stored cycle)
const PARENTS = { usage: null, 'usage-llm': 'usage', 'usage-llm-x': 'usage-llm', budget: null, 'loop-a': 'loop-b', 'loop-b': 'loop-a' };
const parentIdOf = async (id) => PARENTS[id] ?? null;

function policy (permissions, active = true) {
  setPolicySourceForTests({ active, permissions });
}

describe('[MSP] managed-store policy', () => {
  after(() => setPolicySourceForTests(null));

  it('[MSP1] isManagedStream judges the canonical id: every spelling that routes to the store, nothing else', () => {
    assert.equal(MANAGED_STORE_ID, '_managed');
    assert.equal(MANAGED_STORE_ROOT, ':_managed:');
    for (const id of [':_managed:', ':_managed:usage', ':local::_managed:usage', ':local::local::_managed:usage', ':local::_managed:']) {
      assert.equal(isManagedStream(id), true, id);
    }
    for (const id of ['_managed', ':_managed', ':_managedx:a', ':_audit:x', ':_system:account', 'usage', '*', ':local:usage', '', null, undefined, 3, {}]) {
      assert.equal(isManagedStream(id), false, String(id));
    }
    assert.equal(managedInStoreId(':_managed:'), '*');
    assert.equal(managedInStoreId(':local::_managed:usage'), 'usage');
    assert.equal(managedInStoreId('usage'), null);
  });

  it('[MSP2] a platform access is read from the server-owned marker in its written shape only', () => {
    const marker = (m) => ({ managedStorage: m });
    assert.equal(platformAccessRole({ type: 'app', clientData: marker({ role: 'root' }) }), 'root');
    assert.equal(platformAccessRole({ type: 'shared', createdBy: 'r1', clientData: marker({ role: 'child', rootId: 'r1' }) }), 'child');
    assert.equal(platformAccessRole({ type: 'shared', createdBy: 'r1 caller', clientData: marker({ role: 'child', rootId: 'r1' }) }), 'child');
    assert.equal(platformAccessRole({ type: 'shared', createdBy: 'r1:2', clientData: marker({ role: 'child', rootId: 'r1' }) }), 'child');
    const refused = [
      // a child marker on an access its root did not create
      { type: 'shared', clientData: marker({ role: 'child', rootId: 'r1' }) },
      { type: 'shared', createdBy: 'system', clientData: marker({ role: 'child', rootId: 'r1' }) },
      { type: 'shared', createdBy: 'r2', clientData: marker({ role: 'child', rootId: 'r1' }) },
      { type: 'shared', clientData: marker({ role: 'root' }) },
      { type: 'personal', clientData: marker({ role: 'root' }) },
      { type: 'app', clientData: marker({ role: 'child', rootId: 'r1' }) },
      { type: 'shared', clientData: marker({ role: 'child' }) },
      { type: 'shared', clientData: marker({ role: 'child', rootId: '' }) },
      { type: 'app', clientData: marker({ role: 'admin' }) },
      { type: 'app', clientData: marker([{ role: 'root' }]) },
      { type: 'app', clientData: marker(null) },
      { type: 'app', clientData: marker('root') },
      { type: 'app', clientData: { other: { role: 'root' } } },
      { type: 'app', clientData: null },
      { type: 'app' },
      null,
      undefined
    ];
    for (const access of refused) assert.equal(isPlatformAccess(access), false, JSON.stringify(access));
    // An inherited key is not the marker.
    const inherited = Object.create({ managedStorage: { role: 'root' } });
    assert.equal(isPlatformAccess({ type: 'app', clientData: inherited }), false);
  });

  it('[MSP3] policy validation: entries of the managed store, standard levels, no other property, no stream twice, at most 100', () => {
    assert.deepEqual(policyProblems(null), []);
    assert.deepEqual(policyProblems(undefined), []);
    assert.deepEqual(policyProblems([]), []);
    assert.deepEqual(policyProblems([{ streamId: ':_managed:', level: 'read' }, { streamId: ':_managed:usage', level: 'none' }]), []);
    for (const level of PERMISSION_LEVEL_VALUES) assert.deepEqual(policyProblems([{ streamId: ':_managed:a', level }]), [], level);
    const bad = {
      'not a list': { streamId: ':_managed:a', level: 'read' },
      'a string': ':_managed:a',
      'another store': [{ streamId: ':_audit:a', level: 'read' }],
      'a local stream': [{ streamId: 'a', level: 'read' }],
      'the local root': [{ streamId: '*', level: 'read' }],
      'a local prefix': [{ streamId: ':local:a', level: 'read' }],
      'no stream id': [{ level: 'read' }],
      'unknown level': [{ streamId: ':_managed:a', level: 'admin' }],
      'no level': [{ streamId: ':_managed:a' }],
      'other property': [{ streamId: ':_managed:a', level: 'read', defaultName: 'A' }],
      'feature permission': [{ feature: 'selfRevoke', setting: 'forbidden' }],
      'null entry': [null],
      'array entry': [[':_managed:a', 'read']],
      'same stream twice': [{ streamId: ':_managed:a', level: 'read' }, { streamId: ':_managed:a', level: 'none' }],
      'same stream in another spelling': [{ streamId: ':_managed:a', level: 'read' }, { streamId: ':local::_managed:a', level: 'manage' }],
      'too many': Array.from({ length: MAX_POLICY_ENTRIES + 1 }, (_, i) => ({ streamId: ':_managed:s' + i, level: 'read' }))
    };
    for (const [name, value] of Object.entries(bad)) assert.ok(policyProblems(value).length > 0, name);
    assert.deepEqual(policyProblems(Array.from({ length: MAX_POLICY_ENTRIES }, (_, i) => ({ streamId: ':_managed:s' + i, level: 'read' }))), []);
  });

  it('[MSP4] the level resolves on the stream, else its nearest ancestor, else the store root', async () => {
    policy([
      { streamId: ':_managed:', level: 'read' },
      { streamId: ':_managed:usage', level: 'contribute' },
      { streamId: ':_managed:usage-llm-x', level: 'none' }
    ]);
    assert.equal(await userPolicyLevel('u', ':_managed:usage', parentIdOf), 'contribute');
    assert.equal(await userPolicyLevel('u', ':_managed:usage-llm', parentIdOf), 'contribute', 'nearest ancestor');
    assert.equal(await userPolicyLevel('u', ':_managed:usage-llm-x', parentIdOf), 'none', 'own entry over the ancestor');
    assert.equal(await userPolicyLevel('u', ':_managed:budget', parentIdOf), 'read', 'store root');
    assert.equal(await userPolicyLevel('u', ':_managed:', parentIdOf), 'read', 'the root itself');
    assert.equal(await userPolicyLevel('u', ':_managed:unknown-stream', parentIdOf), 'read', 'a stream with no known parent falls to the root');
    assert.equal(await userPolicyLevel('u', ':local::_managed:usage-llm', parentIdOf), 'contribute', 'an alias spelling is judged on the canonical id');
    assert.equal(await userPolicyLevel('u', ':_managed:loop-a', parentIdOf), 'read', 'a stored parent cycle ends the walk');
    assert.equal(await userPolicyLevel('u', 'usage', parentIdOf), null, 'not a managed stream');
    assert.equal(await userPolicyLevel('u', ':_audit:usage', parentIdOf), null);

    policy([{ streamId: ':_managed:usage', level: 'read' }]);
    assert.equal(await userPolicyLevel('u', ':_managed:usage-llm-x', parentIdOf), 'read');
    assert.equal(await userPolicyLevel('u', ':_managed:budget', parentIdOf), null, 'no root entry: nothing');
    assert.equal(await userPolicyLevel('u', ':_managed:', parentIdOf), null);
  });

  it('[MSP5] fail closed: an absent, empty, invalid or inactive policy gives nothing', async () => {
    const valid = [{ streamId: ':_managed:', level: 'manage' }];
    for (const [name, source] of Object.entries({
      absent: { active: true, permissions: undefined },
      empty: { active: true, permissions: [] },
      inactive: { active: false, permissions: valid },
      'active unset': { active: undefined, permissions: valid },
      'active as a string': { active: 'true', permissions: valid },
      'one bad entry among good ones': { active: true, permissions: [...valid, { streamId: 'diary', level: 'read' }] },
      duplicate: { active: true, permissions: [...valid, { streamId: ':local::_managed:', level: 'read' }] },
      'not a list': { active: true, permissions: { streamId: ':_managed:', level: 'manage' } }
    })) {
      setPolicySourceForTests(source);
      assert.equal(await userPolicyLevel('u', ':_managed:usage', parentIdOf), null, name);
      assert.equal(await userPolicyLevel('u', ':_managed:', parentIdOf), null, name);
      assert.deepEqual(userPolicyEntries(), [], name);
      assert.equal(userPolicyWithholdsReading(), false, name);
    }
  });

  it('[MSP6] entries, withholding and revision follow the value in force', () => {
    policy([{ streamId: ':_managed:', level: 'read' }]);
    const r1 = policyRevision();
    assert.deepEqual(userPolicyEntries(), [{ streamId: '*', level: 'read' }]);
    assert.equal(userPolicyWithholdsReading(), false);
    // The same value in a new object: same policy, same revision.
    policy([{ streamId: ':_managed:', level: 'read' }]);
    assert.equal(policyRevision(), r1);
    policy([{ streamId: ':_managed:', level: 'read' }, { streamId: ':local::_managed:usage', level: 'create-only' }]);
    const r2 = policyRevision();
    assert.notEqual(r2, r1);
    assert.deepEqual(userPolicyEntries(), [{ streamId: '*', level: 'read' }, { streamId: 'usage', level: 'create-only' }]);
    assert.equal(userPolicyWithholdsReading(), true);
    policy([{ streamId: ':_managed:', level: 'read' }], false);
    assert.notEqual(policyRevision(), r2);
    assert.deepEqual(userPolicyEntries(), []);
  });

  it('[MSP7] the platform-wide key: live, step-up, capability managedStorage; what its schema accepts the policy check accepts', () => {
    const def = SCHEMA['managedStorage.userAccess.permissions'];
    assert.ok(def != null);
    assert.equal(def.appliesAt, 'live');
    assert.equal(def.stepUp, true);
    assert.equal(def.sensitive, false);
    assert.equal(def.capability, 'managedStorage');
    assert.deepEqual([...def.schema.items.properties.level.enum].sort(), [...PERMISSION_LEVEL_VALUES].sort());
    assert.ok(CAPABILITY_NAMES.includes('managedStorage'));
    const v = createValidator();
    const accepted = [
      [],
      [{ streamId: ':_managed:', level: 'read' }],
      [{ streamId: ':_managed:ai-usage', level: 'read' }, { streamId: ':_managed:ai-budget', level: 'contribute' }],
      [{ streamId: ':_managed:' + 'a'.repeat(100), level: 'none' }]
    ];
    for (const value of accepted) {
      assert.equal(v.validate(value, def.schema), true, JSON.stringify(value));
      assert.deepEqual(policyProblems(value), [], JSON.stringify(value));
    }
    const refused = [
      null, 'x', [{ streamId: ':_managed:a' }], [{ streamId: ':_managed:a', level: 'admin' }],
      [{ streamId: ':local::_managed:a', level: 'read' }], [{ streamId: ':_audit:a', level: 'read' }], [{ streamId: 'a', level: 'read' }],
      [{ streamId: ':_managed:A', level: 'read' }], [{ streamId: ':_managed:a b', level: 'read' }], [{ streamId: ':_managed:' + 'a'.repeat(101), level: 'read' }],
      [{ streamId: ':_managed:a', level: 'read', defaultName: 'A' }],
      Array.from({ length: 101 }, (_, i) => ({ streamId: ':_managed:s' + i, level: 'read' }))
    ];
    for (const value of refused) assert.equal(v.validate(value, def.schema), false, JSON.stringify(value));
  });

  it('[MSP8] the managedStorage capability is offered when the store is active only', () => {
    const reader = (active) => ({ get: (p) => p === 'managedStorage:active' ? active : undefined });
    assert.ok(offeredCapabilities(reader(true)).includes('managedStorage'));
    assert.ok(!offeredCapabilities(reader(false)).includes('managedStorage'));
    assert.ok(!offeredCapabilities(reader(undefined)).includes('managedStorage'));
  });
});
