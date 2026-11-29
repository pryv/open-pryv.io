/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Loaded before the suites (.mocharc.cjs): the retry queue's credential seal,
 * as a core configures it at start (a real token protection under a test
 * key). A suite that unsets it restores it with `configureTestSeal()`.
 */

const { createTokenProtection } = require('business/src/accesses/tokenProtection.ts');
const retryQueue = require('../src/retryQueue.ts');

const testProtection = createTokenProtection('cmc unit test key');

function configureTestSeal () {
  retryQueue.configureCredentialSeal({
    seal: (context, value) => testProtection.sealSecret(context, value),
    open: (context, stored) => testProtection.openSecret(context, stored),
  });
}

/** The content of a stored retry record (or of the params it was created with), opened. */
function openedContent (userId, record) {
  return retryQueue.openRecord(userId, record).record.content;
}

configureTestSeal();

export { testProtection, configureTestSeal, openedContent };
