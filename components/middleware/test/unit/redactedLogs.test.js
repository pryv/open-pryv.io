/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');

// Preview and attachment links carry the access token in `?auth=`; neither the
// request trace nor the error log may write it out.
describe('[RDLG] access tokens kept out of request logs', function () {
  it('[RDL1] the request trace logs the URL with auth redacted', function () {
    require('../../src/requestTrace.ts'); // registers the token
    const morgan = require('morgan');
    const url = morgan['redacted-url']({ originalUrl: '/alice/previews/events/ev1?w=64&auth=secret-token' });
    assert.strictEqual(url, '/alice/previews/events/ev1?w=64&auth=***');
  });

  it('[RDL2] the error log context carries the URL with auth redacted', function () {
    const { errorHandling } = require('errors/src/errorHandling.ts');
    const logged = [];
    const capture = (msg, meta) => logged.push(meta);
    const logger = { debug: capture, info: capture, warn: capture, error: capture };
    errorHandling.logError(new Error('boom'), { url: '/alice/events/ev1?auth=secret-token&w=1', method: 'GET' }, logger);
    assert.ok(logged.length > 0);
    const text = JSON.stringify(logged);
    assert.ok(!text.includes('secret-token'), text);
    assert.ok(text.includes('auth=***'), text);
  });

  it('[RDL3] the error log keeps the request body keys, never credential values', function () {
    const { errorHandling } = require('errors/src/errorHandling.ts');
    const { APIError } = require('errors');
    const logged = [];
    const capture = (msg, meta) => logged.push(meta);
    const logger = { debug: capture, info: capture, warn: capture, error: capture };
    const body = {
      appId: 'rdl-app',
      resetToken: 'live-reset-token-rdl3',
      oldPassword: 'old-pass-rdl3',
      newPassword: 'short',
      recoveryCode: 'recovery-rdl3',
      invitationToken: 'invite-rdl3',
      emailProof: 'proof-rdl3',
      token: 'app-token-rdl3'
    };
    errorHandling.logError(new APIError('invalid-parameters-format', 'bad'), { url: '/alice/account/reset-password', method: 'POST', body }, logger);
    errorHandling.logError(new Error('boom'), { url: '/reg/access/key', method: 'POST', body }, logger);
    const text = JSON.stringify(logged);
    for (const secret of ['live-reset-token-rdl3', 'old-pass-rdl3', 'recovery-rdl3', 'invite-rdl3', 'proof-rdl3', 'app-token-rdl3', 'short']) {
      assert.ok(!text.includes(secret), 'not logged: ' + secret + ' in ' + text);
    }
    assert.ok(text.includes('resetToken') && text.includes('rdl-app'), 'keys and harmless values stay: ' + text);
  });

  it('[RDL4] URLs and messages hide current-format tokens and one-time link tokens', function () {
    const { redactUrl } = require('utils/src/redactUrl.ts');
    assert.strictEqual(redactUrl('/s/x?resetToken=abc&w=1&mfaToken=def'), '/s/x?resetToken=***&w=1&mfaToken=***');
    const { inspectAndHide } = require('@pryv/boiler/src/logging.ts');
    const hidden = JSON.stringify(inspectAndHide({ msg: 'GET /u/ev?auth=zq8x4k2b7c9d0e1f2g3h4i5j', resetToken: 'r', oldPassword: 'o' }));
    assert.ok(!hidden.includes('zq8x4k2b7c9d0e1f2g3h4i5j') && !hidden.includes('"r"') && !hidden.includes('"o"'), hidden);
  });

  // The access-request key alone fetches the granted token: it is a credential
  // wherever it appears in a URL (poll path, auth page query).
  it('[RDL5] the request trace hides the access-request key in the poll path', function () {
    require('../../src/requestTrace.ts');
    const morgan = require('morgan');
    assert.strictEqual(morgan['redacted-url']({ originalUrl: '/reg/access/k1k2k3k4k5k6k7k8?x=1' }), '/reg/access/***?x=1');
    // reg.<domain>/access/<key>: the path the poll URL has behind the register host
    assert.strictEqual(morgan['redacted-url']({ originalUrl: '/access/k1k2k3k4k5k6k7k8' }), '/access/***');
    // the routes that are not keyed stay readable
    assert.strictEqual(morgan['redacted-url']({ originalUrl: '/reg/access' }), '/reg/access');
    assert.strictEqual(morgan['redacted-url']({ originalUrl: '/reg/access/invitationtoken/check' }), '/reg/access/invitationtoken/check');
    assert.strictEqual(morgan['redacted-url']({ originalUrl: '/alice/accesses/acc1' }), '/alice/accesses/acc1');
  });

  it('[RDL6] URLs hide the key, poll and readToken query values', function () {
    const { redactUrl } = require('utils/src/redactUrl.ts');
    const shown = redactUrl('/auth?key=K1rdl6xx&poll=https%3A%2F%2Fc%2Freg%2Faccess%2FK1rdl6xx&lang=en');
    assert.ok(!shown.includes('K1rdl6xx'), shown);
    assert.ok(shown.includes('lang=en'), shown);
    const attachment = redactUrl('/alice/events/ev1/f1/a.png?readToken=rt-rdl6&w=1');
    assert.ok(!attachment.includes('rt-rdl6'), attachment);
  });

  it('[RDL7] the request trace never prints a Basic-auth user name (a token in Pryv)', function () {
    const { COMBINED_REDACTED } = require('../../src/requestTrace.ts');
    const morgan = require('morgan');
    const line = morgan.compile(COMBINED_REDACTED)(morgan, {
      ip: '10.0.0.1',
      method: 'GET',
      url: '/alice/',
      originalUrl: '/alice/',
      httpVersionMajor: 1,
      httpVersionMinor: 1,
      headers: { authorization: 'Basic ' + Buffer.from('tok-rdl7:').toString('base64') }
    }, { headersSent: false });
    assert.ok(!line.includes('tok-rdl7'), line);
    assert.ok(line.startsWith('10.0.0.1 - - ['), line);
  });

  it('[RDL8] URLs hide the code and state of an authorization-code callback', function () {
    const { redactUrl } = require('utils/src/redactUrl.ts');
    const shown = redactUrl('/auth/sso/acme/callback?code=c0de-rdl8&state=st4te-rdl8&lang=en');
    assert.ok(!shown.includes('c0de-rdl8') && !shown.includes('st4te-rdl8'), shown);
    assert.ok(shown.includes('code=***') && shown.includes('state=***') && shown.includes('lang=en'), shown);
  });

  it('[RDL9] the request trace prints the Referer with its credentials redacted', function () {
    const { COMBINED_REDACTED } = require('../../src/requestTrace.ts');
    const morgan = require('morgan');
    const format = morgan.compile(COMBINED_REDACTED);
    const req = (headers) => ({
      ip: '10.0.0.1',
      method: 'GET',
      url: '/alice/',
      originalUrl: '/alice/',
      httpVersionMajor: 1,
      httpVersionMinor: 1,
      headers
    });
    const line = format(morgan, req({ referer: 'https://sw.example.com/reset-password.html?resetToken=rst-rdl9&lang=fr' }), { headersSent: false });
    assert.ok(!line.includes('rst-rdl9'), line);
    assert.ok(line.includes('"https://sw.example.com/reset-password.html?resetToken=***&lang=fr"'), line);
    const none = format(morgan, req({}), { headersSent: false });
    assert.ok(none.includes('"-"'), none);
  });

  // The administration records name an account by the keyed hash of its name:
  // the request log of an administrator's read or trail search must not name it.
  it('[RDLB1] the request trace and the error log hide the username an administrator searches the trail for', function () {
    require('../../src/requestTrace.ts');
    const morgan = require('morgan');
    assert.strictEqual(morgan['redacted-url']({ originalUrl: '/system/admin/audit?methodId=system.getUserInfo&targetUsername=rdlb-alice&limit=5' }),
      '/system/admin/audit?methodId=system.getUserInfo&targetUsername=***&limit=5');
    const { errorHandling } = require('errors/src/errorHandling.ts');
    const logged = [];
    const capture = (msg, meta) => logged.push(meta);
    const logger = { debug: capture, info: capture, warn: capture, error: capture };
    errorHandling.logError(new Error('boom'), { url: '/system/admin/audit?targetUsername=rdlb-alice', method: 'GET' }, logger);
    const text = JSON.stringify(logged);
    assert.ok(!text.includes('rdlb-alice') && text.includes('targetUsername=***'), text);
  });

  it('[RDLB3] the request trace and the error log hide the username prefix of the administrators\' account list', function () {
    require('../../src/requestTrace.ts');
    const morgan = require('morgan');
    assert.strictEqual(morgan['redacted-url']({ originalUrl: '/system/admin/users?limit=20&search=rdlb-dav&skip=0' }),
      '/system/admin/users?limit=20&search=***&skip=0');
    const { errorHandling } = require('errors/src/errorHandling.ts');
    const logged = [];
    const capture = (msg, meta) => logged.push(meta);
    const logger = { debug: capture, info: capture, warn: capture, error: capture };
    errorHandling.logError(new Error('boom'), { url: '/system/admin/users?search=rdlb-dav', method: 'GET' }, logger);
    const text = JSON.stringify(logged);
    assert.ok(!text.includes('rdlb-dav') && text.includes('search=***'), text);
  });

  it('[RDLB2] the request trace and the error log hide the account name of an administrator\'s read of an account', function () {
    require('../../src/requestTrace.ts');
    const morgan = require('morgan');
    const shown = (originalUrl) => morgan['redacted-url']({ originalUrl });
    assert.strictEqual(shown('/reg/admin/users/rdlb-bob'), '/reg/admin/users/***');
    assert.strictEqual(shown('/admin/users/rdlb-bob?x=1'), '/admin/users/***?x=1');
    assert.strictEqual(shown('/system/user-info/rdlb-bob'), '/system/user-info/***');
    assert.strictEqual(shown('https://reg.example.com/reg/admin/users/rdlb-bob'), 'https://reg.example.com/reg/admin/users/***');
    // the routes without an account name stay readable
    assert.strictEqual(shown('/reg/admin/users'), '/reg/admin/users');
    assert.strictEqual(shown('/system/admin/users?limit=5'), '/system/admin/users?limit=5');
    assert.strictEqual(shown('/reg/admin/servers/core-1/users'), '/reg/admin/servers/core-1/users');
    const { errorHandling } = require('errors/src/errorHandling.ts');
    const logged = [];
    const capture = (msg, meta) => logged.push(meta);
    const logger = { debug: capture, info: capture, warn: capture, error: capture };
    errorHandling.logError(new Error('boom'), { url: '/system/user-info/rdlb-carol', method: 'GET' }, logger);
    errorHandling.logError(new Error('boom'), { url: '/reg/admin/users/rdlb-carol', method: 'GET' }, logger);
    const text = JSON.stringify(logged);
    assert.ok(!text.includes('rdlb-carol'), text);
  });

  it('[RDLB4] the request trace hides the account name of the administration acts on an account', function () {
    require('../../src/requestTrace.ts');
    const morgan = require('morgan');
    const shown = (originalUrl) => morgan['redacted-url']({ originalUrl });
    assert.strictEqual(shown('/system/users/rdlb-erin'), '/system/users/***');
    assert.strictEqual(shown('/system/users/rdlb-erin/mfa'), '/system/users/***/mfa');
    assert.strictEqual(shown('/system/users/rdlb-erin?onlyReg=true'), '/system/users/***?onlyReg=true');
    assert.strictEqual(shown('/system/admin/roles/by-username/rdlb-erin'), '/system/admin/roles/by-username/***');
    assert.strictEqual(shown('/users/rdlb-erin'), '/users/***');
    assert.strictEqual(shown('https://core.example.com/users/rdlb-erin'), 'https://core.example.com/users/***');
    // the routes without an account name stay readable
    assert.strictEqual(shown('/system/users'), '/system/users');
    assert.strictEqual(shown('/users'), '/users');
    assert.strictEqual(shown('/system/admin/roles'), '/system/admin/roles');
    assert.strictEqual(shown('/alice/events'), '/alice/events');
  });

  it('[RDLA] error logs keep where a validation error points, never the rejected value', function () {
    const { errorHandling } = require('errors/src/errorHandling.ts');
    const { factory } = require('errors');
    const logged = [];
    const capture = (msg, meta) => logged.push({ msg, meta });
    const logger = { debug: capture, info: capture, warn: capture, error: capture };
    const data = [{
      code: 'PATTERN',
      params: ['^[0-9]{6}$', '12345x-rdla'],
      message: 'String does not match pattern ^[0-9]{6}$: 12345x-rdla',
      path: '#/code',
      inner: [{ code: 'PATTERN', params: ['+4179000-rdla'], message: '+4179000-rdla', path: '#/phone' }]
    }, {
      code: 'username-invalid',
      message: 'Username should have from 5 to 60 characters',
      path: '#/username',
      param: 'username'
    }];
    const error = factory.invalidParametersFormat("The parameters' format is invalid.", data);
    errorHandling.logError(error, { url: '/alice/mfa/challenge', method: 'POST' }, logger);
    const text = JSON.stringify(logged);
    assert.ok(!text.includes('12345x-rdla') && !text.includes('+4179000-rdla'), text);
    assert.deepEqual(logged[0].meta.errorData, [
      { code: 'PATTERN', path: '#/code' },
      { code: 'username-invalid', path: '#/username', param: 'username' }
    ]);
    // the client answer is unchanged
    assert.deepEqual(errorHandling.getPublicErrorData(error).data, data);
  });
});
