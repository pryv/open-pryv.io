/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * The delegation limits read from the configuration: defaults, the 500
 * clamp of the invite caps, values set through the environment (strings),
 * and malformed values reported rather than silently defaulted.
 */

const assert = require('node:assert/strict');
const { describeDelegationLimits } = require('../../src/methods/helpers/delegationInvites.ts');

function configOf (values) {
  return { get: (key) => values[key] };
}

describe('[DLIM] delegation limits from the configuration', function () {
  it('[DLIM1] defaults, clamp, environment strings, and malformed values reported', function () {
    assert.deepEqual(describeDelegationLimits(configOf({})), {
      value: { maxPendingInvitesReceived: 50, maxPendingInvitesSent: 20, followRegistrationPolicy: true, accountCreationMaxPerDay: 20 },
      problems: [],
    });
    const set = describeDelegationLimits(configOf({
      'delegation:maxPendingInvitesReceived': 10000,
      'delegation:maxPendingInvitesSent': '7',
      'delegation:accountCreation:followRegistrationPolicy': 'false',
      'delegation:accountCreation:maxPerDay': 0,
    }));
    assert.deepEqual(set, {
      value: { maxPendingInvitesReceived: 500, maxPendingInvitesSent: 7, followRegistrationPolicy: false, accountCreationMaxPerDay: 20 },
      problems: [],
    });
    const bad = describeDelegationLimits(configOf({
      'delegation:maxPendingInvitesReceived': 'fifty',
      'delegation:maxPendingInvitesSent': 2.5,
      'delegation:accountCreation:followRegistrationPolicy': 'no',
      'delegation:accountCreation:maxPerDay': -3,
    }));
    assert.deepEqual(bad.value, { maxPendingInvitesReceived: 50, maxPendingInvitesSent: 20, followRegistrationPolicy: true, accountCreationMaxPerDay: 20 });
    assert.equal(bad.problems.length, 3, bad.problems.join('; '));
    assert.ok(bad.problems.every((p) => p.startsWith('delegation.')));
  });
});
