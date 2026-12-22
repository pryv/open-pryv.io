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
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { childTestEnv } = require('test-helpers');

const MASTER = path.resolve(__dirname, '../../../bin/master.js');

/**
 * [BQMA] `bin/master.js --bootstrap-config-dir`: the master and its workers
 * read bootstrap-config.yml from the base configuration directory only, so a
 * join written anywhere else is refused before the bundle is read.
 */
describe('[BQMA] bin/master.js --bootstrap-config-dir', () => {
  let tmp;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bqma-'));
  });

  after(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('[BQMA1] a directory other than the server\'s configuration directory is refused before anything is read or written', function () {
    this.timeout(30000);
    const bundle = path.join(tmp, 'core-b.bundle');
    const pass = path.join(tmp, 'pass');
    const configDir = path.join(tmp, 'conf');
    fs.writeFileSync(bundle, 'not a bundle');
    fs.writeFileSync(pass, 'passphrase');
    const res = spawnSync('node', [MASTER, '--bootstrap', bundle, '--bootstrap-passphrase-file', pass,
      '--bootstrap-config-dir', configDir, '--bootstrap-tls-dir', path.join(tmp, 'tls')], {
      cwd: path.resolve(__dirname, '../../../'), encoding: 'utf8', env: { ...process.env, ...childTestEnv() }, timeout: 20000
    });
    assert.strictEqual(res.status, 1, (res.stdout || '') + (res.stderr || ''));
    assert.match(res.stderr, /--bootstrap-config-dir must be the server's configuration directory/);
    assert.match(res.stderr, /join token is unused/);
    assert.doesNotMatch(res.stdout || '', /starting --bootstrap/, 'the bundle was not read');
    assert.ok(!fs.existsSync(configDir), 'nothing written there');
    assert.ok(!fs.existsSync(path.join(tmp, 'tls')), 'nor in the TLS directory');
    assert.ok(fs.existsSync(bundle), 'the bundle is kept');
  });
});
