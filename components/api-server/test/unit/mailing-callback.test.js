/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { sendmail } = require('../../src/methods/helpers/mailing.ts');

/**
 * [MLCB] A callback of `sendmail` that throws, on the paths that call it from
 * a promise handler, is logged: it never becomes an unhandled rejection.
 */
describe('[MLCB] mail send: a callback that throws', function () {
  let rejections;
  const onRejection = (reason) => { rejections.push(reason); };

  beforeEach(function () {
    rejections = [];
    process.on('unhandledRejection', onRejection);
  });

  afterEach(function () {
    process.removeListener('unhandledRejection', onRejection);
  });

  /** Sends through the mail service at an address nothing listens on; resolves once the callback ran and a tick passed. */
  function sendWith (callback) {
    return new Promise((resolve) => {
      const settings = { method: 'microservice', url: 'http://127.0.0.1:1/', key: 'k', defaultLang: 'en' };
      sendmail(settings, 'welcome-email', { email: 'mlcb@example.test', name: 'mlcb', type: 'to' }, {}, 'en', (err, res) => {
        setTimeout(resolve, 50);
        return callback(err, res);
      });
    });
  }

  it('[MLCB1] a callback that throws after a failed send: no unhandled rejection', async function () {
    await sendWith((err) => { assert.ok(err != null, 'the send failed'); throw new Error('callback failed'); });
    assert.deepStrictEqual(rejections.map(String), []);
  });

  it('[MLCB2] a callback whose promise rejects: no unhandled rejection', async function () {
    await sendWith(async () => { throw new Error('async callback failed'); });
    assert.deepStrictEqual(rejections.map(String), []);
  });
});
