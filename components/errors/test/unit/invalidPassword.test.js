/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('test-helpers/src/api-server-tests-config.ts');
const assert = require('node:assert');
const { ErrorIds, ErrorMessages } = require('../../src/index.ts');

describe('[ERPW] errors: the invalid-password message', function () {
  before(async () => {
    // The registration schema reads the account streams when loaded.
    await require('business/src/system-streams/index.ts').init();
  });

  it('[ERPW1] names the password length bounds the registration schema enforces', function () {
    const { register } = require('api-server/src/schema/authMethods.ts');
    const password = register.params.properties.password;
    const message = ErrorMessages[ErrorIds.InvalidPassword];
    assert.strictEqual(message, 'Password should have between ' + password.minLength + ' and ' + password.maxLength + ' characters');
    assert.strictEqual(register.params.messages.password.MIN_LENGTH.message, message);
  });
});
