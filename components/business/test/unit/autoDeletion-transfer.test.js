/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ATRU] account transfer, the pure part: the links (derived, never stored),
 * when the claim window needs a mail or has ended, the account-app links.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { deriveLinkToken, linkTokenMatches, newSalt, claimMailDue, windowEnded, accountAppLink } = require('../../src/autoDeletion/transfer.ts');
const { resolveLinkKey, resolveIdentityKey, isOpenTransfer } = require('../../src/autoDeletion/state.ts');

const DAY = 24 * 60 * 60;
const T0 = 1800000000;

describe('[ATRU] account transfer (pure)', function () {
  const key = crypto.randomBytes(32);

  it('[ATRU1] a link is bound to its kind, account and salt, and checked in constant time', function () {
    const salt = newSalt();
    const token = deriveLinkToken(key, 'claim', 'user-1', salt);
    assert.equal(token, deriveLinkToken(key, 'claim', 'user-1', salt), 'the same link when re-sent');
    assert.ok(linkTokenMatches(key, 'claim', 'user-1', salt, token));
    assert.ok(!linkTokenMatches(key, 'decline', 'user-1', salt, token), 'another kind');
    assert.ok(!linkTokenMatches(key, 'claim', 'user-2', salt, token), 'another account');
    assert.ok(!linkTokenMatches(key, 'claim', 'user-1', newSalt(), token), 'a new transfer');
    assert.ok(!linkTokenMatches(crypto.randomBytes(32), 'claim', 'user-1', salt, token), 'another key');
    for (const bad of [undefined, null, '', 42, token.slice(1), 'x'.repeat(201)]) {
      assert.ok(!linkTokenMatches(key, 'claim', 'user-1', salt, bad), String(bad));
    }
    assert.ok(!linkTokenMatches(key, 'claim', 'user-1', undefined, token), 'no salt: nothing matches');
  });

  it('[ATRU2] the link key comes from the dedicated key, else the admin key, for its own purpose', function () {
    const secrets = crypto.randomBytes(32).toString('base64');
    assert.ok(resolveLinkKey(secrets, 'admin').equals(resolveLinkKey(secrets, 'other admin')), 'the dedicated key wins');
    assert.ok(!resolveLinkKey(null, 'admin').equals(resolveLinkKey(null, 'other admin')));
    assert.ok(!resolveLinkKey(null, 'admin').equals(resolveIdentityKey(null, 'admin')), 'not the identity key');
    assert.equal(resolveLinkKey(null, null), null);
  });

  it('[ATRU3] the claim mail: the first one, then once at +30 and +60 days, never after the window', function () {
    const open = { email: 'b@x.example', status: 'open', createdAt: T0, openedAt: T0, endsAt: T0 + 90 * DAY, claimSalt: 's', claimMailsSent: [] };
    assert.equal(claimMailDue(open, T0), 'initial');
    const one = { ...open, claimMailsSent: [T0] };
    assert.equal(claimMailDue(one, T0 + 29 * DAY), null);
    assert.equal(claimMailDue(one, T0 + 30 * DAY), 'resend');
    const two = { ...open, claimMailsSent: [T0, T0 + 30 * DAY] };
    assert.equal(claimMailDue(two, T0 + 59 * DAY), null);
    assert.equal(claimMailDue(two, T0 + 61 * DAY), 'resend');
    assert.equal(claimMailDue({ ...open, claimMailsSent: [T0, 1, 2] }, T0 + 89 * DAY), null);
    assert.equal(claimMailDue(one, T0 + 90 * DAY), null, 'the window ended');
    assert.equal(claimMailDue({ ...one, status: 'claimed' }, T0 + 30 * DAY), null, 'claimed: no more claim mail');
  });

  it('[ATRU4] the window ends at its end, open or claimed; closed records never end again', function () {
    const open = { email: 'b@x.example', status: 'open', createdAt: T0, openedAt: T0, endsAt: T0 + 90 * DAY };
    assert.equal(windowEnded(open, T0 + 90 * DAY - 1), false);
    assert.equal(windowEnded(open, T0 + 90 * DAY), true);
    assert.equal(windowEnded({ ...open, status: 'claimed' }, T0 + 91 * DAY), true);
    for (const status of ['named', 'completed', 'lapsed', 'cancelled', 'declined', 'fallback-delete']) {
      assert.equal(windowEnded({ ...open, status }, T0 + 91 * DAY), false, status);
    }
    assert.ok(isOpenTransfer({ ...open, status: 'named' }) && isOpenTransfer({ ...open, status: 'claimed' }));
    assert.ok(!isOpenTransfer({ ...open, status: 'completed' }) && !isOpenTransfer(null));
  });

  it('[KRLR1] after a change of the key root: the mail whose links were made under another link key is due once (claim mail, notice at setup), a record without a key id counts as such, a mark not done is tried again a day later', function () {
    const { linkKeyId, linkRenewalDue, linkRenewalWaiting, LINK_RENEWAL_RETRY_SECONDS } = require('../../src/autoDeletion/transfer.ts');
    const id = linkKeyId(key);
    assert.match(id, /^[0-9a-f]{16}$/);
    assert.equal(linkKeyId(Buffer.from(key)), id, 'the same key, the same id');
    assert.notEqual(linkKeyId(crypto.randomBytes(32)), id);
    assert.ok(!id.includes(key.toString('hex').slice(0, 16)) && !id.includes(key.toString('base64').slice(0, 8)), 'never the key');
    const open = { email: 'b@x.example', status: 'open', createdAt: T0, openedAt: T0, endsAt: T0 + 90 * DAY, claimSalt: 's', declineSalt: 'd', claimMailsSent: [T0] };
    const now = T0 + 10 * DAY;
    // written before the key id was kept: due
    assert.equal(linkRenewalDue(open, id, now), 'claim');
    assert.equal(linkRenewalDue({ ...open, claimMailKeyId: 'another-key-id00' }, id, now), 'claim');
    assert.equal(linkRenewalDue({ ...open, claimMailKeyId: id }, id, now), null, 'made under the key in effect');
    assert.equal(linkRenewalDue({ ...open, status: 'claimed', claimedBy: { username: 'c', at: T0 } }, id, now), 'claim', 'claimed: the claim link still matters');
    assert.equal(linkRenewalDue({ ...open, claimMailsSent: [] }, id, now), null, 'no claim mail yet: the first one is made under the key in effect');
    assert.equal(linkRenewalDue(open, id, T0 + 90 * DAY), null, 'the window ended');
    const named = { email: 'b@x.example', status: 'named', createdAt: T0, declineSalt: 'd', namedAt: T0 };
    assert.equal(linkRenewalDue(named, id, now), 'named');
    assert.equal(linkRenewalDue({ ...named, namedKeyId: id }, id, now), null);
    assert.equal(linkRenewalDue({ ...named, namedAt: undefined }, id, now), null, 'the notice never went out: it is retried as it is, under the key in effect');
    for (const status of ['completed', 'lapsed', 'cancelled', 'declined', 'fallback-delete']) assert.equal(linkRenewalDue({ ...open, status }, id, now), null, status);
    // once: a mark done for this key; a mark not done, tried again a day later; a mark for another key does not count
    assert.equal(linkRenewalDue({ ...open, linkRenewal: { keyId: id, at: now - 5, doneAt: now - 5 } }, id, now), null);
    assert.equal(linkRenewalDue({ ...open, linkRenewal: { keyId: id, at: now - 5 } }, id, now), null);
    assert.equal(linkRenewalDue({ ...open, linkRenewal: { keyId: id, at: now - LINK_RENEWAL_RETRY_SECONDS } }, id, now), 'claim');
    assert.equal(linkRenewalDue({ ...open, linkRenewal: { keyId: 'another-key-id00', at: now, doneAt: now } }, id, now), 'claim');
    // waiting: due, or marked and not done; not once done or made under the key in effect
    assert.equal(linkRenewalWaiting(open, id, now), true);
    assert.equal(linkRenewalWaiting({ ...open, linkRenewal: { keyId: id, at: now - 5 } }, id, now), true);
    assert.equal(linkRenewalWaiting({ ...open, linkRenewal: { keyId: id, at: now - 5, doneAt: now - 5 } }, id, now), false);
    assert.equal(linkRenewalWaiting({ ...open, claimMailKeyId: id }, id, now), false);
    assert.equal(linkRenewalWaiting({ ...open, status: 'completed' }, id, now), false);
    // open, its first claim mail not out yet, its notice at setup out under another key: waiting (the decline link of
    // the notice), not due (the first claim mail goes out as a claim mail and renews it)
    const firstPending = { ...open, claimMailsSent: [], namedAt: T0 - DAY };
    assert.equal(linkRenewalWaiting(firstPending, id, now), true);
    assert.equal(linkRenewalDue(firstPending, id, now), null);
    assert.equal(linkRenewalWaiting({ ...firstPending, namedKeyId: id }, id, now), false);
  });

  it('[KRLR3] the live link mail, whatever its key: what a core that cannot mail links again counts as waiting', function () {
    const { liveLinkMail } = require('../../src/autoDeletion/transfer.ts');
    const open = { email: 'b@x.example', status: 'open', createdAt: T0, openedAt: T0, endsAt: T0 + 90 * DAY, claimSalt: 's', declineSalt: 'd', claimMailsSent: [T0], claimMailKeyId: 'the-key-in-effe0' };
    const now = T0 + 10 * DAY;
    // a mail made under the key in effect is live all the same (on such a core that key comes from the root)
    assert.deepEqual(liveLinkMail(open, now), { kind: 'claim', keyId: 'the-key-in-effe0' });
    assert.deepEqual(liveLinkMail({ ...open, status: 'claimed' }, now), { kind: 'claim', keyId: 'the-key-in-effe0' });
    assert.equal(liveLinkMail(open, T0 + 90 * DAY), null, 'the window ended');
    assert.equal(liveLinkMail({ ...open, claimMailsSent: [] }, now), null, 'nothing mailed yet');
    assert.deepEqual(liveLinkMail({ ...open, claimMailsSent: [], namedAt: T0, namedKeyId: 'k' }, now), { kind: 'claim', keyId: 'k', first: true });
    const named = { email: 'b@x.example', status: 'named', createdAt: T0, declineSalt: 'd', namedAt: T0 };
    assert.deepEqual(liveLinkMail(named, now), { kind: 'named', keyId: undefined });
    assert.equal(liveLinkMail({ ...named, namedAt: undefined }, now), null);
    for (const status of ['completed', 'lapsed', 'cancelled', 'declined', 'fallback-delete']) assert.equal(liveLinkMail({ ...open, status }, now), null, status);
  });

  it('[ATRU5] account-app links keep the query the operator configured', function () {
    assert.equal(accountAppLink('https://a.example/', 'transfer-claim', { username: 'u', token: 't' }), 'https://a.example/transfer-claim?username=u&token=t');
    assert.equal(accountAppLink('https://a.example/app', 'transfer-claim', { username: 'u', token: 't' }), 'https://a.example/app/transfer-claim?username=u&token=t');
    assert.equal(accountAppLink('https://a.example/?pryvServiceInfoUrl=https%3A%2F%2Freg.example%2Fservice%2Finfo', 'transfer-decline', { username: 'u', token: 't-_' }),
      'https://a.example/transfer-decline?pryvServiceInfoUrl=https%3A%2F%2Freg.example%2Fservice%2Finfo&username=u&token=t-_');
  });
});
