/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [CAAP] the CAA guard and ACME account pins (RFC 8657 `accounturi`): which
 * records allow Let's Encrypt for the platform's stored account, and which
 * account is the stored one of the directory in use.
 */

const assert = require('node:assert/strict');
const { caaBlocksLetsEncrypt, caaAccountUris } = require('api-server/src/methods/helpers/dnsRecords.ts');
const { storedAccountUrlsOf } = require('business/src/acme/CertRenewer.ts');

const PROD = 'https://acme-v02.api.letsencrypt.org/directory';
const STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';
const acct = (n) => 'https://acme-v02.api.letsencrypt.org/acme/acct/' + n;
const rec = (tag, value) => ({ flags: 0, tag, value });
const pin = (n, tag = 'issue') => rec(tag, 'letsencrypt.org; accounturi=' + acct(n));

describe('[CAAP] CAA account pins', () => {
  it('[CAAP1] accounturi parameters are read as written, the name in any case; none without parameters', () => {
    assert.deepEqual(caaAccountUris('letsencrypt.org'), []);
    assert.deepEqual(caaAccountUris('letsencrypt.org; validationmethods=dns-01'), []);
    assert.deepEqual(caaAccountUris('letsencrypt.org; AccountURI = ' + acct(1) + '; validationmethods=dns-01'), [acct(1)]);
    assert.deepEqual(caaAccountUris('letsencrypt.org; accounturi='), [''], 'an empty value is kept');
  });

  it('[CAAP2] a pin allows Let\'s Encrypt only for the stored account; no pin, or the account not known, as before', () => {
    assert.equal(caaBlocksLetsEncrypt([rec('issue', 'letsencrypt.org')], [acct(1)]), false, 'no pin');
    assert.equal(caaBlocksLetsEncrypt([pin(1)], [acct(1)]), false, 'the stored account');
    assert.equal(caaBlocksLetsEncrypt([pin(2)], [acct(1)]), true, 'another account');
    assert.equal(caaBlocksLetsEncrypt([pin(2), pin(1)], [acct(1)]), false, 'one record of the set allows');
    assert.equal(caaBlocksLetsEncrypt([pin(2)], null), false, 'not known: the CA name alone');
    assert.equal(caaBlocksLetsEncrypt([pin(1), pin(2, 'issuewild')], [acct(1)]), true, 'the wildcard pinned to another account');
    assert.equal(caaBlocksLetsEncrypt([rec('issue', 'pki.example.net; accounturi=' + acct(1))], [acct(1)]), true, 'another CA');
    assert.equal(caaBlocksLetsEncrypt([rec('iodef', 'mailto:ops@example.net')], [acct(1)]), false, 'no issue set');
    // an empty accounturi, or two in one record, allows no account, whatever is stored or known
    for (const known of [[acct(1)], null]) {
      assert.equal(caaBlocksLetsEncrypt([rec('issue', 'letsencrypt.org; accounturi=')], known), true, 'an empty pin: ' + known);
      assert.equal(caaBlocksLetsEncrypt([rec('issue', 'letsencrypt.org; accounturi=' + acct(2) + '; accounturi=' + acct(1))], known), true, 'two pins: ' + known);
    }
  });

  it('[CAAP3] the stored account of the directory in use: its own entry, else an earlier release\'s top-level account created there; none: empty', () => {
    const entry = (n) => ({ accountKey: 'k', accountUrl: acct(n), email: null });
    assert.deepEqual(storedAccountUrlsOf(null, PROD), []);
    assert.deepEqual(storedAccountUrlsOf({ directories: { [PROD]: entry(1), [STAGING]: entry(2) } }, PROD), [acct(1)]);
    assert.deepEqual(storedAccountUrlsOf({ directories: { [STAGING]: entry(2) } }, PROD), [], 'another directory\'s account is not this one\'s');
    assert.deepEqual(storedAccountUrlsOf({ ...entry(3) }, PROD), [acct(3)], 'an earlier release\'s account of the production origin');
    assert.deepEqual(storedAccountUrlsOf({ ...entry(3), directories: { [STAGING]: entry(3) } }, PROD), [], 'already taken over by another directory');
  });
});
