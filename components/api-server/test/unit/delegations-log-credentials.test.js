/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');

/**
 * [DLOG] what the delegation methods log of a failed peer call: the error
 * text with the user-info part (a token) of every URL in it removed.
 */

describe('[DLOG] delegation log lines without URL credentials', function () {
  const { withoutUrlCredentials } = require('api-server/src/methods/helpers/urlCredentials.ts');

  it('[DLOG1] removes the token of every URL, keeps the rest', () => {
    const text = 'fetch failed for https://ctl-token@core-b.example.com/bob/delegations/controlled-side/token, then http://user:pw@10.0.0.2:3000/x and HTTPS://T0k3n@h/';
    const out = withoutUrlCredentials(text);
    assert.strictEqual(out, 'fetch failed for https://core-b.example.com/bob/delegations/controlled-side/token, then http://10.0.0.2:3000/x and HTTPS://h/');
    for (const secret of ['ctl-token', 'user:pw', 'T0k3n']) assert.strictEqual(out.includes(secret), false, secret);
  });

  it('[DLOG2] a text without a URL credential is unchanged', () => {
    for (const text of ['connect ECONNREFUSED 127.0.0.1:443', 'see https://core-b.example.com/bob/ for details', 'mail a@b.example']) {
      assert.strictEqual(withoutUrlCredentials(text), text);
    }
  });
});
