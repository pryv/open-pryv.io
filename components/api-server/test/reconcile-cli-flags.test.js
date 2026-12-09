/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
/* global assert */

const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');

const CLI = path.resolve(__dirname, '../../../bin/reconcile-user-cores.js');

/**
 * [BQRC] bin/reconcile-user-cores.js: a flag the pass run does not read is
 * refused before anything is read or written, never ignored.
 */
describe('[BQRC] bin/reconcile-user-cores.js flags of other passes', () => {
  it('[BQRC1] --settle, --old-pepper and --force-empty-local are refused with a pass that does not read them', function () {
    this.timeout(60000);
    const cases = [
      [['--emails', '--settle', '30'], /--settle belongs to the username pass/],
      [['--ext-ids', '--settle', '30', '--dry-run'], /--settle belongs to the username pass/],
      [['--address-alias-shape', '--settle', '0'], /--settle belongs to the username pass/],
      [['--old-pepper', 'QUJDREVGR0g=', '--dry-run'], /--old-pepper belongs to the --ext-ids pass/],
      [['--emails', '--old-pepper', 'QUJDREVGR0g='], /--old-pepper belongs to the --ext-ids pass/],
      [['--registrations', '--old-pepper', 'QUJDREVGR0g='], /--old-pepper belongs to the --ext-ids pass/],
      [['--emails', '--force-empty-local'], /--force-empty-local does not go with --emails or --address-alias-shape/],
      [['--address-alias-shape', '--force-empty-local'], /--force-empty-local does not go with/]
    ];
    for (const [args, message] of cases) {
      const res = spawnSync('node', [CLI, ...args], {
        cwd: path.resolve(__dirname, '../../../'),
        env: { ...process.env, ...childStorageEngineEnv() },
        encoding: 'utf8',
        timeout: 30000
      });
      assert.strictEqual(res.status, 1, args.join(' ') + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, message, args.join(' '));
      assert.doesNotMatch(res.stdout, /reconcile-user-cores/, args.join(' ') + ': no pass ran');
    }
  });
});
