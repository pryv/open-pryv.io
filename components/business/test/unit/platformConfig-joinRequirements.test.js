/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [PCJR] the values a core joining the platform requires at its first boot
 * that only the platform store can give it (`unseededBootKeys`, read by
 * `bin/bootstrap.js new-core`): a row counts as the boot counts it, and the
 * pages of the mails are required as the boot requires them.
 */

const assert = require('node:assert/strict');
const { unseededBootKeys } = require('business/src/platformConfig/joinRequirements.ts');
const { BOOT_REQUIRED_KEYS, ROW_PREFIX } = require('business/src/platformConfig/index.ts');
const { bootRequiredValues } = require('../../../../config/plugins/config-validation.js');

const BY = Object.freeze({ kind: 'cli', coreId: 'pcjr-core' });
const ALWAYS = ['service.name', 'service.home', 'service.support', 'service.terms', 'service.eventTypes', 'auth.trustedApps'];
const VALUES = Object.freeze({
  'service.name': 'Join Test',
  'service.home': 'https://home.example.com',
  'service.support': 'https://support.example.com',
  'service.terms': 'https://terms.example.com',
  'service.eventTypes': 'https://types.example.com/flat.json',
  'auth.passwordResetPageURL': 'https://account.example.com/reset-password',
  'auth.emailVerificationPageURL': 'https://account.example.com/verify-email',
  'auth.trustedApps': '*@https://account.example.com'
});

function memoryKv (rows = new Map()) {
  return {
    rows,
    async listPlatformKvEntries (prefix) { return [...rows].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })); }
  };
}

const rowOf = (value) => JSON.stringify({ value, updatedAt: 1, updatedBy: BY });

function storeWith (values) {
  return memoryKv(new Map(Object.entries(values).map(([key, value]) => [ROW_PREFIX + key, rowOf(value)])));
}

/** A configuration reader over `tree`; `scopeOf(path)` names the scope of a value (`test` by default: the operator's). */
function reader (tree, scopeOf = () => 'test') {
  const at = (p) => p.split(':').reduce((node, seg) => (node != null && typeof node === 'object' ? node[seg] : undefined), tree);
  return {
    get: (p) => (p == null ? tree : at(p)),
    getLocal: at,
    getScopeAndValue: (p) => (at(p) === undefined ? null : { scope: scopeOf(p), value: at(p) })
  };
}

const MAILS_OFF = { services: { email: { enabled: false } } };

describe('[PCJR] platformConfig/joinRequirements: what a joining core requires of the platform store', () => {
  it('[PCJR1] an empty store: every value required at boot is missing, in the order of BOOT_REQUIRED_KEYS', async () => {
    const out = await unseededBootKeys(reader(MAILS_OFF), memoryKv());
    assert.deepEqual(out, { ignored: false, missing: ALWAYS });
    // The password-reset mail on (the shipped default): its page too.
    const resetOn = await unseededBootKeys(reader({ services: { email: { enabled: true, sendResetPassword: true, sendVerifyEmail: false } } }), memoryKv());
    assert.deepEqual(resetOn.missing, [...ALWAYS.slice(0, 5), 'auth.passwordResetPageURL', 'auth.trustedApps']);
  });

  it('[PCJR2] a row the boot loads, holding a value it does not call missing, counts; others do not', async () => {
    assert.deepEqual(await unseededBootKeys(reader(MAILS_OFF), storeWith(VALUES)), { ignored: false, missing: [] });
    const store = storeWith(VALUES);
    store.rows.set(ROW_PREFIX + 'service.name', rowOf('')); // refused by the schema
    store.rows.set(ROW_PREFIX + 'service.home', '{not json'); // malformed
    store.rows.set(ROW_PREFIX + 'service.terms', JSON.stringify({ updatedAt: 1 })); // no value
    store.rows.set(ROW_PREFIX + 'service.support', rowOf('ftp://support.example.com')); // a value the schema refuses: the load skips it
    store.rows.set(ROW_PREFIX + 'auth.trustedApps', rowOf('   ')); // blank: missing for the boot check
    store.rows.delete(ROW_PREFIX + 'service.eventTypes');
    const out = await unseededBootKeys(reader(MAILS_OFF), store);
    assert.deepEqual(out.missing, ['service.name', 'service.home', 'service.support', 'service.terms', 'service.eventTypes', 'auth.trustedApps']);
  });

  it('[PCJR3] a page is required when its mail is on in the files and still on with the rows over them, as at boot', async () => {
    const pagesLess = { ...VALUES };
    delete pagesLess['auth.passwordResetPageURL'];
    delete pagesLess['auth.emailVerificationPageURL'];
    const onInFiles = { services: { email: { enabled: true, sendResetPassword: true, sendVerifyEmail: true } } };
    // On in the files (sendVerifyEmail set by the operator): both pages.
    assert.deepEqual((await unseededBootKeys(reader(onInFiles), storeWith(pagesLess))).missing,
      ['auth.passwordResetPageURL', 'auth.emailVerificationPageURL']);
    // A row the schema accepts that holds a placeholder: missing for the boot check.
    const placeholder = storeWith({ ...VALUES, 'auth.passwordResetPageURL': 'https://REPLACE-ME.example.com/reset-password' });
    assert.deepEqual((await unseededBootKeys(reader(onInFiles), placeholder)).missing, ['auth.passwordResetPageURL']);
    // sendVerifyEmail left at the shipped default: the verification page is not required.
    const shipped = (p) => (p === 'services:email:sendVerifyEmail' ? 'default-file' : 'test');
    assert.deepEqual((await unseededBootKeys(reader(onInFiles, shipped), storeWith(pagesLess))).missing, ['auth.passwordResetPageURL']);
    // On in the files, switched off by a row: not required.
    const offByRow = storeWith({ ...pagesLess, 'services.email.enabled': false });
    assert.deepEqual((await unseededBootKeys(reader(onInFiles), offByRow)).missing, []);
    // Off in the files, on by a row: the boot checks (before the load) do not wait for the page.
    const onByRow = storeWith({ ...pagesLess, 'services.email.enabled': true, 'services.email.sendResetPassword': true });
    assert.deepEqual((await unseededBootKeys(reader(MAILS_OFF), onByRow)).missing, []);
  });

  it('[PCJR4] a core that ignores the platform store checks nothing', async () => {
    const out = await unseededBootKeys(reader({ ...MAILS_OFF, platform: { configStore: { ignore: true } } }), memoryKv());
    assert.deepEqual(out, { ignored: true, missing: [] });
  });

  it('[PCJR5] a store that cannot be read is an error, never "nothing missing"', async () => {
    const down = { async listPlatformKvEntries () { throw new Error('connection refused'); } };
    await assert.rejects(unseededBootKeys(reader(MAILS_OFF), down), /connection refused/);
  });

  it('[PCJR6] every key of BOOT_REQUIRED_KEYS is one the boot checks know, all required with every mail on', () => {
    const allOn = reader({ services: { email: { enabled: true, sendResetPassword: true, sendVerifyEmail: true } } });
    assert.deepEqual(bootRequiredValues(allOn).map((r) => r.key), [...BOOT_REQUIRED_KEYS]);
    assert.deepEqual(bootRequiredValues(reader(MAILS_OFF)).map((r) => r.key), ALWAYS);
  });
});
