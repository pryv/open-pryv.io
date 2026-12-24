/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configFileProblem, configFileArg } = require('../src/configFileFlag.ts');

describe('[CFFL] the --config file of the server and the bin/ tools', () => {
  let dir, file;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-file-flag-'));
    file = path.join(dir, 'host-config.yml');
    fs.writeFileSync(file, 'core:\n  id: cffl\n');
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const problem = (argv, env = {}) => configFileProblem(argv, env, dir);

  it('[CFFL1] an existing file is taken, as --config <file>, --config=<file> or the environment\'s config, relative to the working directory', () => {
    for (const argv of [['list', '--config', file], ['list', '--config=' + file], ['--config', 'host-config.yml', 'list'], ['list', '--config=host-config.yml']]) {
      assert.equal(problem(argv), null, argv.join(' '));
    }
    assert.equal(problem(['list'], { config: file }), null);
    assert.equal(problem(['list'], { config: 'host-config.yml' }), null);
    // the arguments win over the environment, as in boiler
    assert.equal(problem(['list', '--config', file], { config: path.join(dir, 'missing.yml') }), null);
  });

  it('[CFFL2] no --config at all, or an empty config in the environment, is no setting', () => {
    assert.equal(problem([]), null);
    assert.equal(problem(['list', '--configure', 'x', '--config-from', 'y']), null);
    assert.equal(problem(['list'], { config: '' }), null);
  });

  it('[CFFL3] a missing file is refused in every form', () => {
    assert.equal(problem(['list', '--config', 'missing.yml']), '--config: file not found: missing.yml');
    assert.equal(problem(['list', '--config=missing.yml']), '--config: file not found: missing.yml');
    assert.equal(problem(['list'], { config: 'missing.yml' }), '--config: file not found: missing.yml (the environment\'s config)');
  });

  it('[CFFL4] a flag without a file is refused: last, followed by a flag, or empty after "="', () => {
    for (const argv of [['list', '--config'], ['list', '--config', '--force'], ['list', '--config', '-x'], ['list', '--config=']]) {
      assert.equal(problem(argv), '--config requires a file', argv.join(' '));
    }
  });

  it('[CFFL5] the flag given more than once is refused, whatever the forms and even when both files exist', () => {
    assert.equal(problem(['--config', file, 'list', '--config', file]), '--config: given 2 times, give one file');
    assert.equal(problem(['--config', file, '--config=' + file]), '--config: given 2 times, give one file');
    assert.equal(problem(['--config=' + file, '--config=' + file, '--config', file]), '--config: given 3 times, give one file');
  });

  it('[CFFL6] a directory is refused, and so is a key under config (boiler would read no file name)', () => {
    assert.equal(problem(['--config', dir]), '--config: not a file: ' + dir);
    assert.equal(problem(['list'], { config: dir }), '--config: not a file: ' + dir + ' (the environment\'s config)');
    assert.equal(problem(['--config.file', file]), '--config takes a file: --config.file');
  });

  it('[CFFL7] configFileArg returns the file the arguments give, as written, or null', () => {
    assert.equal(configFileArg(['list', '--config', 'a.yml']), 'a.yml');
    assert.equal(configFileArg(['list', '--config=a.yml']), 'a.yml');
    assert.equal(configFileArg(['list']), null);
    assert.equal(configFileArg(['list', '--config']), null);
    assert.equal(configFileArg(['list', '--config', '--force']), null);
    assert.equal(configFileArg(['list', '--config=']), null);
  });
});
