/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Loaded before the suites (.mocharc.cjs): the seal of the delegation
 * records' credentials, as a core configures it at start (a real token
 * protection under a test key). A suite that unsets it restores it with
 * `configureTestSeal()`.
 */

const { createTokenProtection } = require('business/src/accesses/tokenProtection.ts');
const recordSeal = require('../src/recordSeal.ts');

const testProtection = createTokenProtection('delegation unit test key');

function configureTestSeal () {
  recordSeal.configureRecordSeal({
    seal: (context, value) => testProtection.sealSecret(context, value),
    open: (context, stored) => testProtection.openSecret(context, stored),
  });
}

configureTestSeal();

export { testProtection, configureTestSeal };
