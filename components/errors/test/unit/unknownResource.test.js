/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { factory, ErrorIds, errorHandling } = require('../../src/index.ts');

function capturingLogger () {
  const lines = [];
  const capture = (msg, meta) => lines.push({ msg, meta });
  return { lines, logger: { debug: capture, info: capture, warn: capture, error: capture } };
}

describe('[UNKR] unknown resource errors', function () {
  it('[UNKR1] without an id the message has no trailing space', function () {
    const err = factory.unknownResource('external id');
    assert.strictEqual(err.id, ErrorIds.UnknownResource);
    assert.strictEqual(err.httpStatus, 404);
    assert.strictEqual(err.message, 'Unknown external id');
    assert.strictEqual(factory.unknownResource().message, 'Unknown resource');
  });

  it('[UNKR2] with an id the id is quoted after one space', function () {
    assert.strictEqual(factory.unknownResource('stream', 'diary').message, 'Unknown stream "diary"');
  });

  it('[UNKR3] on an administration request the log names neither the account nor the error data values; the answer keeps them', function () {
    const err = factory.unknownResource('user', 'mistyped-name');
    err.data = { subdomain: 'mistyped-name' };
    const { lines, logger } = capturingLogger();
    errorHandling.logError(err, { url: '/system/user-info/***', method: 'GET' }, logger, { adminRequest: true });
    const logged = JSON.stringify(lines);
    assert.ok(!logged.includes('mistyped-name'), logged);
    assert.match(lines[0].msg, /Unknown user "\.\.\."/);
    assert.deepStrictEqual(lines[0].meta.errorData, { keys: ['subdomain'] });
    assert.strictEqual(errorHandling.getPublicErrorData(err).message, 'Unknown user "mistyped-name"');
  });

  it('[UNKR4] on any other request the log is unchanged', function () {
    const err = factory.unknownResource('stream', 'diary');
    const { lines, logger } = capturingLogger();
    errorHandling.logError(err, { url: '/alice/streams', method: 'GET' }, logger);
    assert.match(lines[0].msg, /Unknown stream "diary"/);
  });
});
