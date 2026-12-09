/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Config } from '../src/config.ts';
import { inspectAndHide, getLogger, setGlobalName } from '../src/logging.ts';

const TOKEN = 'ckzq8x4k2b7c9d0e1f2g3h4i5j';
const LOGGING_SRC = fileURLToPath(new URL('../src/logging.ts', import.meta.url));
const BOILER_SRC = fileURLToPath(new URL('../src/index.ts', import.meta.url));

const noop = () => {};
const quietLogging = {
  getLogger: () => ({ debug: noop, warn: noop, info: noop, error: noop }),
  initLoggerWithConfig: noop
};

function childEnv () {
  const env = Object.assign({}, process.env);
  for (const k of ['LOGS', 'LOG_FORMAT', 'DEBUG', 'NODE_ENV']) delete env[k];
  return env;
}

describe('[BCTY] boiler config: hard-coded defaults', function () {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcty-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('[BCTY1] the defaults add the logs settings only, no stray root key', function () {
    const config = new Config().initSync({ baseConfigDir: dir, skipOverrideConfig: true }, quietLogging);
    assert.strictEqual(config.get('type'), undefined);
    assert.strictEqual(config.has('type'), false);
    assert.ok(!Object.prototype.hasOwnProperty.call(config.get(), 'type'), 'no `type` in the whole tree');
    assert.strictEqual(config.get('logs:console:level'), 'info');
    assert.strictEqual(config.getScopeAndValue('logs:console:level').scope, 'defaults');
  });
});

describe('[BCAL] boiler console format: align', function () {
  this.timeout(30000);

  // The console output of one info entry with this `logs:console:format`.
  function consoleLine (format) {
    const values = {
      'logs:console': { active: true, level: 'info', format },
      'logs:console:active': true,
      'logs:file:active': false,
      'logs:custom:active': false,
      'logs:skipUncaughtException': true
    };
    const script = [
      `const logging = await import(${JSON.stringify(LOGGING_SRC)});`,
      "logging.setGlobalName('bcal');",
      'const values = JSON.parse(process.env.BCAL_VALUES);',
      'await logging.initLoggerWithConfig({ get: (key) => values[key] });',
      "logging.getLogger('bcal').info('bcal-entry');",
      'setTimeout(() => process.exit(0), 500);'
    ].join('\n');
    const env = Object.assign(childEnv(), { BCAL_VALUES: JSON.stringify(values) });
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const line = (res.stdout + res.stderr).split('\n').find((l) => l.includes('bcal-entry'));
    assert.ok(line != null, res.stdout + res.stderr);
    return line;
  }

  it('[BCAL1] `align: true` aligns the messages; `aligned: true` (never read) and neither set leave them as they are', function () {
    const plain = { color: false, time: false };
    assert.ok(consoleLine(Object.assign({ align: true }, plain)).includes('[info]: \t[bcal:bcal] bcal-entry'));
    assert.ok(consoleLine(Object.assign({ aligned: true }, plain)).includes('[info]: [bcal:bcal] bcal-entry'));
    assert.ok(consoleLine(plain).includes('[info]: [bcal:bcal] bcal-entry'));
  });
});

describe('[BCAF] boiler init: an async config source that fails', function () {
  this.timeout(30000);
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcaf-'));
    fs.writeFileSync(path.join(dir, 'default-config.yml'), [
      'logs:',
      '  console:',
      '    active: true',
      '    level: info',
      '    format:',
      '      color: false',
      '  file:',
      '    active: false',
      ''
    ].join('\n'));
  });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('[BCAF1] is logged by the boiler, then the process exits with an error code', function () {
    const missing = path.join(dir, 'bcaf-missing.json');
    const script = path.join(dir, 'boot.mjs');
    fs.writeFileSync(script, [
      `const { init } = await import(${JSON.stringify(BOILER_SRC)});`,
      `init({ appName: 'bcaf', baseConfigDir: ${JSON.stringify(dir)}, skipOverrideConfig: true, extraConfigs: [{ scope: 'remote', url: ${JSON.stringify('file://' + missing)} }] });`,
      'setTimeout(() => process.exit(0), 3000);'
    ].join('\n'));
    const res = spawnSync(process.execPath, [script], { cwd: dir, env: childEnv(), encoding: 'utf8', timeout: 20000 });
    const out = res.stdout + res.stderr;
    assert.strictEqual(res.status, 1, out);
    assert.match(out, /\[error\]: \[bcaf[^\]:]*:boiler\] Config loading failed: .*bcaf-missing\.json/, out);
  });
});

describe('[BLSP] boiler logging: credential pairs and query values inside text', function () {
  it('[BLSP1] pretty-printed JSON pairs and values holding escaped quotes are hidden', function () {
    const masked = inspectAndHide({
      pretty: 'body: ' + JSON.stringify({ password: TOKEN, user: 'alice' }, null, 2),
      spaced: '{"accessToken" : "' + TOKEN + '"}',
      escaped: '{"password":"ab\\"' + TOKEN + '","user":"alice"}'
    });
    assert.ok(!JSON.stringify(masked).includes(TOKEN), JSON.stringify(masked));
    assert.match(masked.pretty, /"user": "alice"/);
    assert.match(masked.escaped, /"user":"alice"/);
  });

  it('[BLQK1] the credential query values a request URL can carry are hidden in a message, the rest of the URL is kept', function () {
    setGlobalName('blqk');
    const logger = getLogger('blqk1');
    const printed = [];
    logger.debugInstance = Object.assign((...args) => printed.push(args[0]), { enabled: true });
    for (const key of ['readToken', 'resetToken', 'verifyToken', 'mfaToken', 'token', 'key', 'poll', 'code', 'state']) {
      logger.debug('GET /u/events/e1/file?' + key + '=' + TOKEN + '&limit=3');
      logger.debug('GET /u/events?limit=3&' + key + '=' + TOKEN);
    }
    logger.debug('refused with error code=E_LIMIT');
    assert.ok(!JSON.stringify(printed).includes(TOKEN), JSON.stringify(printed));
    assert.strictEqual(printed[0], 'GET /u/events/e1/file?readToken=(hidden)&limit=3');
    assert.strictEqual(printed[1], 'GET /u/events?limit=3&readToken=(hidden)');
    assert.strictEqual(printed[printed.length - 1], 'refused with error code=E_LIMIT');
  });
});
