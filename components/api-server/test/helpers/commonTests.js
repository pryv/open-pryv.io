/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
/**
 * Regroups acceptance tests reused in different places.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const request = require('superagent');

const validation = require('./validation');
const ErrorIds = require('errors').ErrorIds;

/**
 * Checks that a GET on `path` without an access token answers 401 with
 * the `InvalidAccessToken` error id.
 * @param {String} serverURL
 * @param {String} path
 * @param {Function} done
 */
export const checkAccessTokenAuthentication = function (serverURL, path, done) {
  request.get(new URL(path, serverURL).toString()).end(function (err, res) { // eslint-disable-line n/handle-callback-err
    validation.check(res, {
      status: 401,
      id: ErrorIds.InvalidAccessToken
    }, done);
  });
};
