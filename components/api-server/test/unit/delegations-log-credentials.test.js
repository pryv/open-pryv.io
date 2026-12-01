/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const util = require('node:util');

/**
 * [DLOG] what the delegation methods log of a failed peer call or account
 * creation: the step, the error's name and codes, never its message (which
 * may quote a request body with a password, or an endpoint with its token).
 */

describe('[DLOG] delegation log lines without the error message', function () {
  const { errorSummary, logErrorSummary, logThrown } = require('api-server/src/methods/helpers/errorSummary.ts');

  const SECRETS = ['s3cret-Passw0rd', 'ctl-token', 'notify-T0ken'];
  function secretError () {
    const payload = { username: 'dlog-new', password: SECRETS[0], notifyEndpoint: 'https://' + SECRETS[2] + '@core-b.example.com/x' };
    const err = new TypeError('fetch failed while posting ' + JSON.stringify(payload) + ' to https://' + SECRETS[1] + '@core-b.example.com/bob/delegations/controlled-side/token');
    err.cause = Object.assign(new Error('connect ECONNREFUSED 10.0.0.2:443 ' + SECRETS[0]), { code: 'ECONNREFUSED' });
    return err;
  }
  function capture () {
    const lines = [];
    return { lines, logger: { warn: (...args) => lines.push(args) } };
  }
  const assertNoSecret = (lines) => {
    const text = util.inspect(lines, { depth: 10 });
    for (const secret of SECRETS) assert.strictEqual(text.includes(secret), false, secret + ' in ' + text);
    assert.strictEqual(text.includes('fetch failed while posting'), false, 'no message: ' + text);
  };

  it('[DLOG3] a call that throws a message quoting a password and tokens is logged by its step, name and codes only, then rethrown', async () => {
    const { lines, logger } = capture();
    const thrown = secretError();
    const call = logThrown(logger, 'delegation account creation call', () => false, async () => { throw thrown; });
    await assert.rejects(call(), (err) => err === thrown);
    assert.strictEqual(lines.length, 1);
    assert.deepStrictEqual(lines[0], ['delegation account creation call failed', { error: { name: 'TypeError', causeCode: 'ECONNREFUSED' } }]);
    assertNoSecret(lines);
  });

  it('[DLOG4] an expected error (a delegation refusal) is rethrown without a log line; a result passes through', async () => {
    const { lines, logger } = capture();
    const refusal = Object.assign(new Error('refused'), { id: 'x', httpStatus: 403 });
    const isExpected = (e) => e === refusal;
    await assert.rejects(logThrown(logger, 'step', isExpected, async () => { throw refusal; })(), (err) => err === refusal);
    assert.strictEqual(await logThrown(logger, 'step', isExpected, async (a, b) => a + b)(2, 3), 5);
    assert.strictEqual(lines.length, 0);
  });

  it('[DLOG5] the account-creation failure line keeps no message either; a code that is not an identifier is left out', () => {
    const { lines, logger } = capture();
    logErrorSummary(logger, 'delegated-account creation failed', secretError());
    logErrorSummary(logger, 'delegated-account creation failed', Object.assign(new Error(SECRETS[0]), { code: 'pw=' + SECRETS[0] + ' and more' }));
    logErrorSummary(logger, 'delegated-account creation failed', 'a thrown text with ' + SECRETS[0]);
    assertNoSecret(lines);
    assert.deepStrictEqual(lines[1][1], { error: { name: 'Error' } });
    assert.deepStrictEqual(lines[2][1], { error: { name: 'string' } });
    assert.deepStrictEqual(errorSummary(Object.assign(new Error('x'), { code: 'ERR_INVALID_URL' })), { name: 'Error', code: 'ERR_INVALID_URL' });
  });
});
