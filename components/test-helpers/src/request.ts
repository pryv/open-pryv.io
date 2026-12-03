/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const superagent = require('superagent');
const assert = require('node:assert');
export default request;
export { request };
/**
 * Helper for HTTP requests to a server. Its `get` / `post` / ... methods take a
 * path and a token, and return a SuperAgent request:
 * - that sets the `authorization` header with the given token (else the one `login()` got)
 * - that always succeeds regardless of the HTTP status code (see SuperAgent's `ok()` method)
 * - whose `end()` method calls the given callback function with a single argument if expected
 */
function request (serverURL: any) {
  return new (Request as any)(serverURL);
}
function Request (this: any, serverURL: any) {
  this.serverURL = serverURL;
  this.token = null;
}
['get', 'post', 'put', 'del', 'options'].forEach((method) => {
  (Request as any).prototype[method] = function (...args: any[]) {
    return this.execute(method, ...args);
  };
});
Request.prototype.execute = function (method: any, path: any, token: any) {
  if (method === 'del') {
    method = 'delete';
  }
  const destURL = new URL(path, this.serverURL).href;
  const authToken = token || this.token;
  return new (PryvTestRequest as any)(method, destURL)
    .ok(() => true)
    .set('authorization', authToken);
};
/**
 * Logs `user` in and keeps the token for the requests made without one.
 * Calls back with an error unless the login succeeded.
 */
Request.prototype.login = function (this: any, user: any, callback: any) {
  const targetURL = new URL(user.username + '/auth/login', this.serverURL).href;
  const authData = {
    username: user.username,
    password: user.password,
    appId: 'pryv-test'
  };
  return superagent
    .post(targetURL)
    .set('Origin', 'http://test.pryv.local')
    .send(authData)
    .end((err: any, res: any) => {
      // Wrap assertions in try/catch and forward to callback. Without
      // this, an AssertionError inside the superagent callback throws
      // synchronously, gets re-raised by boiler's logging as
      // an unhandledRejection, and kills the whole test runner before
      // mocha can report the failing test.
      // The server's error id and message say WHY a login was refused
      // (wrong password, failed-password backoff, revoked session, …).
      const apiError = res?.body?.error;
      const detail = apiError != null ? ` [${apiError.id}: ${apiError.message}]` : '';
      try {
        assert.strictEqual(err?.message || null, null, `Request must be a success — login(${user.username}) got: ${err?.message || res?.statusCode || 'unknown'}${detail}`);
        assert.ok(res !== undefined, 'Request has a result');
        assert.strictEqual(res.statusCode, 200, `Login expected 200, got ${res?.statusCode}${detail}`);
        if (res.body.token == null) {
          return callback(new Error('Expected "token" in login response body.'));
        }
        this.token = res.body.token;
        callback();
      } catch (e: any) {
        callback(e);
      }
    });
};
/**
 * SuperAgent request sub-constructor.
 *
 * NOTE: This can be removed if/when we don't need the `end()` override (see below).
 */
function PryvTestRequest (this: any, method: any, url: any) {
  superagent.Request.call(this, method, url);
}
PryvTestRequest.prototype = Object.create(superagent.Request.prototype);
/**
 * Overrides SuperAgent's `end()` to call the given callback function with a
 * single argument (the HTTP response object) _if the callback expects just
 * one argument_.
 */
PryvTestRequest.prototype.end = function (callback: any) {
  superagent.Request.prototype.end.call(this, (err: any, res: any) => {
    callback.length === 1 ? callback(res || err) : callback(err, res);
  });
};
