/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * The keys a transfer claim or decline link is checked against: the key in
 * effect, the key the root derives while the identity key is a pin of it
 * (links mailed before the pin), the key the previous root derives while
 * `auth.keyRootPrevious` is set (links mailed before a change of root).
 */

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { transferLinkKey, transferLinkKeys } = require('api-server/src/methods/helpers/autoDeletionPolicy.ts');
const { resolveLinkKey } = require('business/src/autoDeletion/state.ts');
const { deriveLinkToken, linkTokenMatches, newSalt } = require('business/src/autoDeletion/transfer.ts');
const { pinSettings } = require('business/src/keys/keyStatus.ts');

const R1 = 'the-root-in-effect-today-0123456789abcd';
const R2 = 'the-new-key-root-0123456789abcdef012345';

/** A config reader over a nested object (`a:b:c` keys). */
function configOf (values) {
  return { get: (key) => key.split(':').reduce((n, s) => (n == null ? undefined : n[s]), values), has: () => true };
}

function withPin (values, pin) {
  return { ...values, account: { autoDeletion: { transfer: { identitySecretsKey: pin } } } };
}

const verifies = (config, token, userId, salt) => transferLinkKeys(config).some((k) => linkTokenMatches(k, 'claim', userId, salt, token));

describe('[KRC8] transfer link keys', () => {
  it('[KRC8] the three candidates, without repeats; a link made under the root verifies after an identity pin, after a change of root with the previous root set, and not once it is removed', () => {
    const userId = 'u-krc8';
    const salt = newSalt();
    const rootOnly = configOf({ auth: { keyRoot: R1 } });
    // 1. the key in effect only
    assert.deepEqual(transferLinkKeys(rootOnly), [transferLinkKey(rootOnly)]);
    assert.deepEqual(transferLinkKeys(configOf({})), [], 'no root, no identity key: none');
    const beforePin = deriveLinkToken(transferLinkKey(rootOnly), 'claim', userId, salt);

    // 2. the identity key pinned: the key in effect moves, the root's stays a candidate
    const pin = pinSettings(rootOnly, ['transfer-identity']).settings[0].value;
    const pinned = configOf(withPin({ auth: { keyRoot: R1 } }, pin));
    const keys = transferLinkKeys(pinned);
    assert.equal(keys.length, 2);
    assert.deepEqual(keys[0], transferLinkKey(pinned), 'links are made with the key in effect');
    assert.deepEqual(keys[1], resolveLinkKey(null, R1));
    assert.ok(!linkTokenMatches(transferLinkKey(pinned), 'claim', userId, salt, beforePin), 'the key in effect alone would refuse it');
    assert.ok(verifies(pinned, beforePin, userId, salt), 'a link mailed before the pin verifies');

    // a decline link mailed before the pin verifies too
    const declineBeforePin = deriveLinkToken(transferLinkKey(rootOnly), 'decline', userId, salt);
    assert.ok(transferLinkKeys(pinned).some((k) => linkTokenMatches(k, 'decline', userId, salt, declineBeforePin)), 'a decline link mailed before the pin verifies');

    // 3. a later root with the previous one set: the pin no longer equals the
    // key the new root derives, so the new root adds nothing; the previous root's key does
    const changed = configOf(withPin({ auth: { keyRoot: R2, keyRootPrevious: R1 } }, pin));
    assert.equal(transferLinkKeys(changed).length, 2);
    assert.deepEqual(transferLinkKeys(changed)[1], resolveLinkKey(null, R1));
    assert.ok(verifies(changed, beforePin, userId, salt), 'verifies after the change of root with the previous root set');
    const afterPin = deriveLinkToken(transferLinkKey(pinned), 'claim', userId, salt);
    assert.ok(verifies(changed, afterPin, userId, salt), 'a link made under the pinned key, whatever the root');
    const removed = configOf(withPin({ auth: { keyRoot: R2 } }, pin));
    assert.ok(!verifies(removed, beforePin, userId, salt), 'not once auth.keyRootPrevious is removed');
    assert.ok(verifies(removed, afterPin, userId, salt));

    // without a pin, a change of root with the previous root set: the previous root's link verifies
    const unpinned = configOf({ auth: { keyRoot: R2, keyRootPrevious: R1 } });
    assert.equal(transferLinkKeys(unpinned).length, 2);
    assert.ok(verifies(unpinned, beforePin, userId, salt));
    assert.ok(!verifies(configOf({ auth: { keyRoot: R2 } }), beforePin, userId, salt));

    // without repeats: the previous root equal to the root in effect adds nothing
    assert.equal(transferLinkKeys(configOf({ auth: { keyRoot: R1, keyRootPrevious: R1 } })).length, 1);
    // the legacy root (the admin key) counts as the root in effect
    const legacy = configOf(withPin({ auth: { adminAccessKey: R1 } }, pin));
    assert.ok(verifies(legacy, beforePin, userId, salt));
    // another kind or another account never verifies
    assert.ok(!transferLinkKeys(changed).some((k) => linkTokenMatches(k, 'decline', userId, salt, beforePin)));
    assert.ok(!transferLinkKeys(changed).some((k) => linkTokenMatches(k, 'claim', 'u-other', salt, beforePin)));
  });

  it('[KRC8a] an identity key of its own (not a pin) takes the links mailed under the root off it: one candidate, plus the previous root when set', () => {
    const userId = 'u-krc8-own';
    const salt = newSalt();
    const rootOnly = configOf({ auth: { keyRoot: R1 } });
    const underRoot = deriveLinkToken(transferLinkKey(rootOnly), 'claim', userId, salt);
    const declineUnderRoot = deriveLinkToken(transferLinkKey(rootOnly), 'decline', userId, salt);
    const own = randomBytes(32).toString('base64');

    const independent = configOf(withPin({ auth: { keyRoot: R1 } }, own));
    assert.deepEqual(transferLinkKeys(independent), [transferLinkKey(independent)], 'exactly one candidate: the key in effect');
    assert.ok(!verifies(independent, underRoot, userId, salt), 'a claim link under the root does not verify');
    assert.ok(!transferLinkKeys(independent).some((k) => linkTokenMatches(k, 'decline', userId, salt, declineUnderRoot)), 'a decline link under the root does not verify');
    const underOwn = deriveLinkToken(transferLinkKey(independent), 'claim', userId, salt);
    assert.ok(verifies(independent, underOwn, userId, salt), 'a link made under the key in effect verifies');

    // with the previous root set: the key in effect and the previous root's, not the root in effect
    const withPrevious = configOf(withPin({ auth: { keyRoot: R2, keyRootPrevious: R1 } }, own));
    const keys = transferLinkKeys(withPrevious);
    assert.equal(keys.length, 2);
    assert.deepEqual(keys[0], transferLinkKey(withPrevious));
    assert.deepEqual(keys[1], resolveLinkKey(null, R1));
    const underR2 = deriveLinkToken(resolveLinkKey(null, R2), 'claim', userId, salt);
    assert.ok(!verifies(withPrevious, underR2, userId, salt), 'a link under the root in effect does not verify');
  });
});
