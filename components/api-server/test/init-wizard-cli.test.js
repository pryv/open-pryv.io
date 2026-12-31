/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { ACCOUNT_LIMIT_DEFAULTS, ACCOUNT_LIMIT_KEYS } from 'business/src/limits/accountLimits.ts';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
/* global assert */
const yaml = createRequire(import.meta.url)('js-yaml');

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CLI = path.resolve(__dirname, '../../../bin/init.js');
const CHECK_CLI = path.resolve(__dirname, '../../../bin/check-config.js');
const REPO_ROOT = path.resolve(__dirname, '../../../');
const BOILER_SRC = path.resolve(REPO_ROOT, 'components/boiler/src/index.ts');

const ANSWERS = `
dnsless: true
publicurl: https://core.example.com
db.engine: sqlite
service.name: Test
secrets.autogenerate: true
authui.url: https://account.example.com
tls.strategy: letsEncrypt
le.email: ops@example.com
le.staging: false
hfs.enabled: false
email.enabled: false
`;

/** Runs the wizard unattended into a fresh directory (local mode, no docker). */
// The wizard and check-config each boot a node process: on a loaded machine
// (several suites at once) that can take well over 30 s, and a killed child
// reads as a wrong exit status, not as a timeout.
const CLI_SPAWN_TIMEOUT_MS = 120000;
const CLI_TEST_TIMEOUT_MS = 300000;

function runWizard (configDir, extraArgs = [], answers = ANSWERS, extraEnv = {}) {
  const args = ['--non-interactive', ...extraArgs];
  if (answers != null) {
    const answersFile = path.join(configDir, 'answers.yml');
    fs.writeFileSync(answersFile, answers);
    args.push('--config-from=' + answersFile);
  }
  return runCli(configDir, args, extraEnv);
}

/**
 * Runs bin/init.js with exactly these arguments, PRYV_INIT_* variables cleared.
 * `input`: what the prompts read on stdin (none: stdin closed).
 */
function runCli (configDir, args, extraEnv = {}, input = '') {
  const env = { ...process.env, PRYV_CONFIG_DIR: configDir };
  for (const k of Object.keys(env)) if (k.startsWith('PRYV_INIT_')) delete env[k];
  delete env.PRYV_IMAGE_TAG;
  delete env.DATABASE_URL;
  Object.assign(env, extraEnv);
  const res = spawnSync('node', [CLI, ...args], {
    cwd: REPO_ROOT,
    env,
    input,
    encoding: 'utf8',
    timeout: CLI_SPAWN_TIMEOUT_MS
  });
  return { status: res.status, output: (res.stdout || '') + (res.stderr || '') };
}

function readConfig (configDir) {
  return yaml.load(fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8'));
}

function checkConfig (configDir) {
  const check = spawnSync('node', [CHECK_CLI, path.join(configDir, 'pryv-config.yml')], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: CLI_SPAWN_TIMEOUT_MS
  });
  return { status: check.status, output: check.stdout + check.stderr };
}

/** Every file and directory under `dir`, relative, sorted. */
function listTree (dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const r = rel ? rel + '/' + name : name;
      out.push(r);
      if (fs.statSync(path.join(d, name)).isDirectory()) walk(path.join(d, name), r);
    }
  };
  walk(dir, '');
  return out;
}

// Snapshots of what the wizard writes: the config structure (comments left
// out, so appendix wording can change) and the launcher scripts, with the
// install directory, generated secrets and the date masked.
// UPDATE_INIT_SNAPSHOTS=1 rewrites them.
const SNAPSHOT_DIR = path.resolve(__dirname, 'fixtures/init-wizard');
const SECRET_KEYS = new Set(['adminAccessKey', 'keyRoot', 'filesReadTokenSecret', 'stateKey', 'piiHmacKey', 'atRestKey', 'peerKey', 'password', 'hmacKey', 'secretsKey']);

function snapshotOf (configDir) {
  const mask = (v, key) => {
    if (SECRET_KEYS.has(key)) return '<secret>';
    if (key === 'serial') return '<date>';
    if (typeof v === 'string') return v.split(configDir).join('<DIR>');
    if (Array.isArray(v)) return v.map((x) => mask(x, null));
    if (v != null && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = mask(x, k);
      return o;
    }
    return v;
  };
  // `ca.srl` (the CA's serial file) is written by some OpenSSL versions only.
  const files = listTree(configDir).filter((f) => f !== 'answers.yml' && !f.endsWith('/ca.srl'));
  const launchers = {};
  for (const f of ['run-pryv.sh', 'check-config.sh', 'config-to-env.sh']) {
    if (fs.existsSync(path.join(configDir, f))) launchers[f] = fs.readFileSync(path.join(configDir, f), 'utf8').split(configDir).join('<DIR>');
  }
  return { files, config: mask(readConfig(configDir), null), launchers };
}

/** `adjust(snapshot)`: changes the actual snapshot before the comparison. */
function assertSnapshot (name, configDir, adjust) {
  const actual = snapshotOf(configDir);
  adjust?.(actual);
  const file = path.join(SNAPSHOT_DIR, name + '.json');
  if (process.env.UPDATE_INIT_SNAPSHOTS === '1') {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(actual, null, 2) + '\n');
    return;
  }
  assert.ok(fs.existsSync(file), `snapshot ${file} missing (run with UPDATE_INIT_SNAPSHOTS=1)`);
  assert.deepStrictEqual(actual, JSON.parse(fs.readFileSync(file, 'utf8')));
}

const DNS_ACTIVE_ANSWERS = ANSWERS.replace(/^dnsless:.*\n/m, 'dnsless: false\n')
  .replace(/^publicurl:.*\n/m, 'dnsdomain: example.invalid\npublicip: 192.0.2.10\n');

describe('[INWZ] bin/init.js generated files', function () {
  this.timeout(CLI_TEST_TIMEOUT_MS);
  let configDir;

  before(function () {
    // The mode assertions rely on POSIX file modes
    if (process.platform === 'win32') this.skip();
  });

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
  });

  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it('[INWZ1] run-pryv.sh restarts the container after a reboot and gives it 30 s to stop', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const runScript = fs.readFileSync(path.join(configDir, 'run-pryv.sh'), 'utf8');
    assert.match(runScript, /docker run -d --name "\$NAME" --restart unless-stopped --stop-timeout 30 /);
  });

  it('[INWZ2] pryv-config.yml, which holds the secrets, is readable by its owner only', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const mode = fs.statSync(path.join(configDir, 'pryv-config.yml')).mode & 0o777;
    assert.strictEqual(mode.toString(8), '600');
  });

  it('[INWZ4] the Let\'s Encrypt contact email is optional', () => {
    const res = runWizard(configDir, [], ANSWERS.replace(/^le\.email:.*\n/m, ''));
    assert.strictEqual(res.status, 0, res.output);
    const config = fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8');
    assert.match(config, /^letsEncrypt:\n {2}enabled: true$/m);
    assert.doesNotMatch(config, /^ {2}email:/m);
    const check = spawnSync('node', [CHECK_CLI, path.join(configDir, 'pryv-config.yml')], {
      cwd: REPO_ROOT, encoding: 'utf8', timeout: CLI_SPAWN_TIMEOUT_MS
    });
    assert.doesNotMatch(check.stdout + check.stderr, /letsEncrypt\.email/);
    assert.strictEqual(check.status, 0, check.stdout + check.stderr);
  });

  it('[INWZ6] UI assets are written explicitly, the public Pryv set by default', () => {
    const res = runWizard(configDir, ['--files=full']);
    assert.strictEqual(res.status, 0, res.output);
    const config = yaml.load(fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8'));
    assert.strictEqual(config.service.assets.definitions, 'https://pryv.github.io/assets-pryv.me/index.json');
    // dnsLess: the trusted origins stay the public URL and the auth UI, plus the portal's app id.
    assert.deepStrictEqual(config.auth.trustedApps.split(',').map((s) => s.trim()).sort(),
      ['*@https://account.example.com', '*@https://core.example.com', 'pryv-platform-portal@https://core.example.com']);
  });

  it('[INWZA] the OAuth consent page defaults to the auth UI\'s /oauth2-authorize route, a key default-config.yml also carries; a consent-state key of its own is generated', () => {
    const res = runWizard(configDir, ['--files=full']);
    assert.strictEqual(res.status, 0, res.output);
    const config = yaml.load(fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8'));
    assert.strictEqual(config.oauth.consentUrl, 'https://account.example.com/oauth2-authorize');
    const defaults = yaml.load(fs.readFileSync(path.join(REPO_ROOT, 'config/default-config.yml'), 'utf8'));
    assert.ok(Object.hasOwn(defaults.oauth, 'consentUrl'), 'default-config.yml declares oauth.consentUrl');
    // The consent-state key is generated, of its own (not the admin key).
    assert.ok(typeof config.oauth.stateKey === 'string' && config.oauth.stateKey.length >= 32, 'oauth.stateKey generated');
    assert.notStrictEqual(config.oauth.stateKey, config.auth.adminAccessKey);
    assert.ok(Object.hasOwn(defaults.oauth, 'stateKey'), 'default-config.yml declares oauth.stateKey');
  });

  it('[INWZB] a sign-in state key of its own is generated, distinct from the admin and consent-state keys', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const config = yaml.load(fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8'));
    assert.ok(typeof config.sso.stateKey === 'string' && config.sso.stateKey.length >= 32, 'sso.stateKey generated');
    assert.notStrictEqual(config.sso.stateKey, config.auth.adminAccessKey);
    assert.notStrictEqual(config.sso.stateKey, config.oauth.stateKey);
    // Sign-in stays off until the operator turns it on.
    assert.notStrictEqual(config.sso.enabled, true);
    const defaults = yaml.load(fs.readFileSync(path.join(REPO_ROOT, 'config/default-config.yml'), 'utf8'));
    assert.ok(Object.hasOwn(defaults.sso, 'stateKey'), 'default-config.yml declares sso.stateKey');
  });

  it('[INWZC] a new install requires credentials on the rqlite HTTP API and signs core-to-core calls (signed-only), with generated secrets of their own', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const config = readConfig(configDir);
    const password = config.storages.engines.rqlite.auth.password;
    const peerKey = config.cluster.peerKey;
    assert.ok(typeof password === 'string' && password.length >= 32, 'rqlite password generated');
    assert.ok(typeof peerKey === 'string' && peerKey.length >= 32, 'cluster.peerKey generated');
    // enforce and username are left to their defaults (true, pryv)
    assert.deepStrictEqual(Object.keys(config.storages.engines.rqlite.auth), ['password']);
    assert.strictEqual(config.cluster.peerAuth, 'signed-only');
    const others = [config.auth.adminAccessKey, config.auth.filesReadTokenSecret, config.platform.piiHmacKey, config.oauth.stateKey, config.sso.stateKey];
    for (const secret of [password, peerKey]) assert.ok(!others.includes(secret), 'a secret of its own');
    assert.notStrictEqual(password, peerKey);
    // --non-interactive: named in the summary, never printed
    assert.match(res.output, /Generated secrets \([^)]*storages\.engines\.rqlite\.auth\.password, cluster\.peerKey, accountErasure\.ledger\.hmacKey, core\.secretsKey\) were written to/);
    assert.ok(!res.output.includes(password) && !res.output.includes(peerKey), 'values not printed');
    // documented in the appendix (the defaults, commented out)
    const text = fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8');
    assert.match(text, /^# # storages\.engines\.rqlite\.auth: credentials on the rqlite HTTP API/m);
    assert.match(text, /^# # cluster\.peerKey \/ cluster\.peerAuth: the core-to-core credential/m);
    assert.doesNotMatch(text, /it is\s*\n# # unauthenticated/);
    const check = checkConfig(configDir);
    assert.strictEqual(check.status, 0, check.output);

    // Typed (not generated) secrets: the two cluster credentials are still generated.
    const typedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
    try {
      const typed = ANSWERS.replace(/^secrets\.autogenerate:.*\n/m, 'secrets.autogenerate: false\n' +
        'auth.adminaccesskey: ' + crypto.randomBytes(32).toString('base64') + '\n' +
        'auth.filesreadtokensecret: ' + crypto.randomBytes(32).toString('base64') + '\n' +
        'platform.piihmackey: ' + crypto.randomBytes(32).toString('base64') + '\n' +
        'le.atrestkey: ' + crypto.randomBytes(32).toString('base64') + '\n');
      const r2 = runWizard(typedDir, [], typed);
      assert.strictEqual(r2.status, 0, r2.output);
      const c2 = readConfig(typedDir);
      assert.ok(c2.storages.engines.rqlite.auth.password.length >= 32);
      assert.ok(c2.cluster.peerKey.length >= 32);
      assert.match(r2.output, /Generated secrets \(auth\.keyRoot, storages\.engines\.rqlite\.auth\.password, cluster\.peerKey, accountErasure\.ledger\.hmacKey, core\.secretsKey\) were written to/);
      assert.ok(c2.core.secretsKey.length >= 32, 'this core\'s own secrets key too');
      assert.ok(c2.accountErasure.ledger.hmacKey.length >= 43, 'the erasure ledger key too');
      assert.ok(c2.auth.keyRoot.length >= 32 && c2.auth.keyRoot !== c2.auth.adminAccessKey, 'and a key root apart from the typed admin key');
    } finally {
      fs.rmSync(typedDir, { recursive: true, force: true });
    }
  });

  it('[INWZE] a new install gets an erasure ledger key of its own: valid, not printed, and check-config no longer warns that it is missing', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const config = readConfig(configDir);
    const key = config.accountErasure.ledger.hmacKey;
    const { explicitKeyBytes } = createRequire(import.meta.url)('business/src/erasureLedger/config.ts');
    assert.ok(explicitKeyBytes(key) != null, 'base64 of 32 bytes: ' + String(key).length);
    const others = [config.auth.adminAccessKey, config.auth.filesReadTokenSecret, config.platform.piiHmacKey, config.cluster.peerKey];
    assert.ok(!others.includes(key), 'a key of its own');
    assert.ok(!res.output.includes(key), 'not printed');
    const check = checkConfig(configDir);
    assert.strictEqual(check.status, 0, check.output);
    assert.doesNotMatch(check.output, /hmacKey and auth\.keyRoot are not set/);
    assert.doesNotMatch(check.output, /auth\.keyRoot is not set/, 'the wizard writes a key root too');
    // Without it, the key is derived from the key root: still no warning.
    const file = path.join(configDir, 'pryv-config.yml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^( {4}hmacKey: ).*$/m, "$1''"), { mode: 0o600 });
    assert.equal(readConfig(configDir).accountErasure.ledger.hmacKey, '');
    assert.doesNotMatch(checkConfig(configDir).output, /hmacKey and auth\.keyRoot are not set/);
    // Without the key root either (a config written before): an error, such a core does not start.
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^( {2}keyRoot: ).*$/m, "$1''"), { mode: 0o600 });
    assert.equal(readConfig(configDir).auth.keyRoot, '');
    const unset = checkConfig(configDir);
    assert.notStrictEqual(unset.status, 0, unset.output);
    assert.match(unset.output, /auth\.keyRoot is not set: since 2\.0\.0-rc\.\d+ a core without it does not start/);
  });

  it('[INWZD] the appendix lists every services.email mail switch of default-config.yml, with its default, and no other', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const defaults = yaml.load(fs.readFileSync(path.join(REPO_ROOT, 'config/default-config.yml'), 'utf8'));
    const switches = Object.keys(defaults.services.email).filter((k) => /^send[A-Z]/.test(k));
    assert.ok(switches.length >= 15, 'default-config.yml mail switches: ' + switches.join(', '));
    const text = fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8');
    for (const key of switches) {
      const line = new RegExp('^# {5}' + key + ': ' + String(defaults.services.email[key]) + '$', 'm');
      assert.match(text, line, key + ' listed in the appendix with its default');
    }
    const listed = [...text.matchAll(/^# {5}(send[A-Za-z]+):/gm)].map((m) => m[1]);
    assert.deepStrictEqual(listed.filter((k) => !switches.includes(k)), [], 'no switch default-config.yml does not have');
    assert.strictEqual(new Set(listed).size, listed.length, 'each switch listed once');
  });

  it('[INWZL] the appendix lists every account limit with its default, and no dead attachment setting', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const defaults = yaml.load(fs.readFileSync(path.join(REPO_ROOT, 'config/default-config.yml'), 'utf8'));
    const text = fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8');
    const block = /^# # limits:\n((?:# # {3}.*\n)+)/m.exec(text);
    assert.ok(block != null, 'the limits block is listed');
    const listed = yaml.load(block[1].replace(/^# # {3}/gm, ''));
    for (const [name, key] of Object.entries(ACCOUNT_LIMIT_KEYS)) {
      const read = (from, segments) => segments.reduce((o, k) => o?.[k], from);
      const segments = key.split('.').slice(1);
      assert.strictEqual(read(defaults.limits, segments), ACCOUNT_LIMIT_DEFAULTS[name], key + ' in default-config.yml');
      assert.strictEqual(read(listed, segments), ACCOUNT_LIMIT_DEFAULTS[name], key + ' in the appendix');
    }
    assert.doesNotMatch(text, /attachmentSizeMaxKB/);
  });

  it('[INWZ7] dns-active: the default trustedApps include the register and access hosts', () => {
    const answers = ANSWERS.replace(/^dnsless:.*\n/m, 'dnsless: false\n')
      .replace(/^publicurl:.*\n/m, 'dnsdomain: example.invalid\npublicip: 192.0.2.10\n');
    const res = runWizard(configDir, [], answers);
    assert.strictEqual(res.status, 0, res.output);
    const config = yaml.load(fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8'));
    const trustedApps = config.auth.trustedApps.split(',').map((s) => s.trim());
    for (const origin of ['https://core.example.invalid', 'https://reg.example.invalid', 'https://access.example.invalid']) {
      assert.ok(trustedApps.includes('*@' + origin), origin + ' in ' + trustedApps.join(', '));
    }
  });

  it('[INWZ8] the generated config sets log targets: console at info, errors in a file on the data volume', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const config = yaml.load(fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8'));
    assert.deepStrictEqual(config.logs.console, { active: true, level: 'info', format: { color: false } });
    assert.strictEqual(config.logs.file.active, true);
    assert.strictEqual(config.logs.file.level, 'error');
    assert.strictEqual(config.logs.file.path, path.join(configDir, 'data', 'logs', 'api-server.errors.log'));
    const check = spawnSync('node', [CHECK_CLI, path.join(configDir, 'pryv-config.yml')], {
      cwd: REPO_ROOT, encoding: 'utf8', timeout: CLI_SPAWN_TIMEOUT_MS
    });
    assert.strictEqual(check.status, 0, check.stdout + check.stderr);
  });

  it('[INWZ9] a core booted on the generated config writes console logs without ANSI colour codes', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const script = path.join(configDir, 'boot.mjs');
    fs.writeFileSync(script, [
      `const { init, getLogger } = await import(${JSON.stringify(BOILER_SRC)});`,
      `init({ appName: 'inwz', baseConfigDir: ${JSON.stringify(path.join(REPO_ROOT, 'config'))}, skipOverrideConfig: true });`,
      "const l = getLogger('wizard');",
      "l.info('inwz-info', { nested: { list: [1, 'two'] } }); l.error('inwz-error', { code: 'E1' });",
      'setTimeout(() => process.exit(0), 1500);'
    ].join('\n'));
    const env = { ...process.env };
    for (const k of ['LOGS', 'LOG_FORMAT', 'DEBUG', 'NODE_ENV']) delete env[k];
    const boot = spawnSync(process.execPath, [script, '--config', path.join(configDir, 'pryv-config.yml')], {
      cwd: configDir, env, encoding: 'utf8', timeout: CLI_SPAWN_TIMEOUT_MS
    });
    assert.strictEqual(boot.status, 0, boot.stdout + boot.stderr);
    const out = boot.stdout + boot.stderr;
    assert.match(out, /inwz-info/);
    assert.match(out, /inwz-error/);
    assert.ok(!out.includes('\u001b['), JSON.stringify(out));
    // and the error reached the (daily) error file on the data volume
    const logDir = path.join(configDir, 'data', 'logs');
    const errorFile = fs.readdirSync(logDir).find((n) => n.startsWith('api-server.errors.log.'));
    assert.ok(errorFile, 'error log file in ' + logDir);
    assert.match(fs.readFileSync(path.join(logDir, errorFile), 'utf8'), /inwz-error/);
  });

  it('[INWZ5] a Let\'s Encrypt contact that is not an email address is refused', () => {
    const res = runWizard(configDir, [], ANSWERS.replace(/^le\.email:.*$/m, 'le.email: ops'));
    assert.notStrictEqual(res.status, 0);
    assert.match(res.output, /le\.email/);
    assert.ok(!fs.existsSync(path.join(configDir, 'pryv-config.yml')), 'no config written');
  });

  it('[INWZ3] an existing world-readable config overwritten with --force ends up 0600', () => {
    const configFile = path.join(configDir, 'pryv-config.yml');
    fs.writeFileSync(configFile, 'previous: true\n', { mode: 0o644 });
    fs.chmodSync(configFile, 0o644);
    const res = runWizard(configDir, ['--force']);
    assert.strictEqual(res.status, 0, res.output);
    assert.doesNotMatch(fs.readFileSync(configFile, 'utf8'), /previous: true/);
    const mode = fs.statSync(configFile).mode & 0o777;
    assert.strictEqual(mode.toString(8), '600');
  });
});

describe('[INWP] bin/init.js profiles, diagnostics, cluster gating, PaaS mode and portal entry', function () {
  this.timeout(CLI_TEST_TIMEOUT_MS);
  let configDir;

  before(function () {
    if (process.platform === 'win32') this.skip();
  });

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
  });

  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  describe('--profile', () => {
    it('[INWP1] --profile=dev --non-interactive writes a working config with no prompt', () => {
      const res = runCli(configDir, ['--profile=dev', '--non-interactive']);
      assert.strictEqual(res.status, 0, res.output);
      const config = readConfig(configDir);
      assert.strictEqual(config.dnsLess.isActive, true);
      assert.strictEqual(config.dnsLess.publicUrl, 'http://127.0.0.1:3000');
      assert.strictEqual(config.http.port, 3000);
      assert.strictEqual(config.storages.base.engine, 'sqlite');
      const check = checkConfig(configDir);
      assert.strictEqual(check.status, 0, check.output);
    });

    it('[INWP2] a --config-from answer wins over the env, which wins over the profile', () => {
      let res = runCli(configDir, ['--profile=ci', '--non-interactive']);
      assert.strictEqual(res.status, 0, res.output);
      assert.strictEqual(readConfig(configDir).service.name, 'Pryv CI');

      res = runCli(configDir, ['--profile=ci', '--non-interactive', '--force'], { PRYV_INIT_SERVICE_NAME: 'From env' });
      assert.strictEqual(res.status, 0, res.output);
      assert.strictEqual(readConfig(configDir).service.name, 'From env');

      const answersFile = path.join(configDir, 'answers.yml');
      fs.writeFileSync(answersFile, 'service.name: From file\n');
      res = runCli(configDir, ['--profile=ci', '--non-interactive', '--force', '--config-from=' + answersFile], { PRYV_INIT_SERVICE_NAME: 'From env' });
      assert.strictEqual(res.status, 0, res.output);
      assert.strictEqual(readConfig(configDir).service.name, 'From file');
    });

    it('[INWP3] an unknown profile is refused and nothing is written', () => {
      const res = runCli(configDir, ['--profile=nope', '--non-interactive']);
      assert.strictEqual(res.status, 2, res.output);
      assert.match(res.output, /unknown profile "nope"/);
      assert.match(res.output, /dev/);
      assert.deepStrictEqual(fs.readdirSync(configDir), []);
    });

    it('[INWP4] a profile that leaves a required answer out fails under --non-interactive, naming it', () => {
      const res = runCli(configDir, ['--profile=production-dnsless', '--non-interactive']);
      assert.strictEqual(res.status, 2, res.output);
      assert.match(res.output, /PRYV_INIT_PUBLICURL/);
      assert.ok(!fs.existsSync(path.join(configDir, 'pryv-config.yml')));
    });

    it('[INWP5] every shipped profile matches its snapshot', () => {
      const cases = [
        ['dev', {}],
        ['ci', {}],
        ['production-dnsless', { PRYV_INIT_PUBLICURL: 'https://pryv.example.com' }],
        ['production-subdomains', { PRYV_INIT_DNSDOMAIN: 'example.invalid', PRYV_INIT_PUBLICIP: '192.0.2.10' }]
      ];
      for (const [profile, env] of cases) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
        try {
          const res = runCli(dir, ['--profile=' + profile, '--non-interactive'], env);
          assert.strictEqual(res.status, 0, profile + ': ' + res.output);
          assertSnapshot('profile-' + profile, dir);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    });

    it('[INWP6] with no portal, the default answers give the same files as before the portal step, plus the admin key scope written as full', () => {
      // The snapshot was recorded with the wizard as it was before the portal,
      // cluster and profile steps existed, from these same answers (plus the
      // cluster credentials every install gets since). The admin key scope is
      // written since too: `full`, the value boot took without it; and the core's own
      // secrets key (core.secretsKey), generated whatever the answers.
      const res = runWizard(configDir, [], ANSWERS + 'portal.mode: none\n');
      assert.strictEqual(res.status, 0, res.output);
      assertSnapshot('default-dnsless-before-portal', configDir, (s) => {
        assert.strictEqual(s.config.auth.adminAccessKeyScope, 'full');
        delete s.config.auth.adminAccessKeyScope;
      });
    });
  });

  describe('--diagnose', () => {
    it('[INWP7] reports a taken DNS port, exits 1 and writes nothing', async () => {
      const holder = (await import('node:dgram')).createSocket('udp4');
      await new Promise((resolve) => holder.bind(0, '0.0.0.0', resolve));
      const takenPort = holder.address().port;
      const freeHttp = await freeTcpPort();
      try {
        fs.writeFileSync(path.join(configDir, 'pryv-config.yml'), yaml.dump({
          dnsLess: { isActive: false },
          dns: { active: true, domain: 'example.invalid', port: takenPort },
          http: { port: freeHttp }
        }));
        const before = listTree(configDir);
        const res = runCli(configDir, ['--diagnose']);
        assert.strictEqual(res.status, 1, res.output);
        assert.match(res.output, new RegExp(`Port ${takenPort}/udp is already in use`));
        assert.match(res.output, /systemd-resolved/);
        assert.deepStrictEqual(listTree(configDir), before);
      } finally {
        holder.close();
      }
    });

    it('[INWP8] exits 0 on a dnsLess config whose port is free, without a TTY or a prompt', async () => {
      const freeHttp = await freeTcpPort();
      fs.writeFileSync(path.join(configDir, 'pryv-config.yml'), yaml.dump({
        dnsLess: { isActive: true, publicUrl: 'https://pryv.example.com' },
        http: { port: freeHttp }
      }));
      const before = listTree(configDir);
      const res = runCli(configDir, ['--diagnose']);
      assert.strictEqual(res.status, 0, res.output);
      assert.match(res.output, new RegExp(`${freeHttp}/tcp is free`));
      assert.match(res.output, /No problem found/);
      assert.deepStrictEqual(listTree(configDir), before);
    });
  });

  describe('cluster gating', () => {
    it('[INWP9] dnsLess asks no cluster question (a cluster answer is reported unused)', () => {
      const res = runWizard(configDir, [], ANSWERS + 'cluster.mode: join\n');
      assert.strictEqual(res.status, 0, res.output);
      assert.match(res.output, /keys no prompt asked for[^\n]*cluster\.mode/);
      assert.ok(fs.existsSync(path.join(configDir, 'pryv-config.yml')));
      assert.strictEqual(readConfig(configDir).storages.engines.rqlite.tls, undefined);
    });

    it('[INWPA] joining an existing cluster prints the bootstrap procedure and writes nothing', () => {
      const res = runWizard(configDir, [], DNS_ACTIVE_ANSWERS + 'cluster.mode: join\n');
      assert.strictEqual(res.status, 0, res.output);
      assert.match(res.output, /bin\/bootstrap\.js new-core --id/);
      assert.match(res.output, /bin\/master\.js --bootstrap/);
      assert.deepStrictEqual(fs.readdirSync(configDir), ['answers.yml']);
    });

    it('[INWPB] starting a new platform leaves this core initialised as the cluster CA holder', () => {
      const res = runWizard(configDir, [], DNS_ACTIVE_ANSWERS + 'cluster.mode: new\n');
      assert.strictEqual(res.status, 0, res.output);
      const config = readConfig(configDir);
      const clusterDir = path.join(configDir, 'data', 'cluster');
      assert.strictEqual(config.cluster.ca.path, path.join(clusterDir, 'ca'));
      assert.strictEqual(config.cluster.tokens.path, path.join(clusterDir, 'bootstrap-tokens.json'));
      const tls = config.storages.engines.rqlite.tls;
      assert.deepStrictEqual(tls, {
        caFile: path.join(clusterDir, 'tls', 'ca.crt'),
        certFile: path.join(clusterDir, 'tls', 'node.crt'),
        keyFile: path.join(clusterDir, 'tls', 'node.key'),
        verifyClient: true
      });
      for (const f of [path.join(clusterDir, 'ca', 'ca.crt'), path.join(clusterDir, 'ca', 'ca.key'), tls.caFile, tls.certFile, tls.keyFile]) {
        assert.ok(fs.existsSync(f), f + ' exists');
      }
      assert.strictEqual((fs.statSync(tls.keyFile).mode & 0o777).toString(8), '600');
      // the node certificate is signed by the cluster CA and names this host
      const ca = new crypto.X509Certificate(fs.readFileSync(path.join(clusterDir, 'ca', 'ca.crt')));
      const node = new crypto.X509Certificate(fs.readFileSync(tls.certFile));
      assert.ok(node.verify(ca.publicKey), 'node certificate signed by the cluster CA');
      assert.match(node.subjectAltName, /DNS:core\.example\.invalid/);
      assert.match(node.subjectAltName, /192\.0\.2\.10/);
      assert.match(res.output, /BACK UP .*cluster\/ca/);
      const check = checkConfig(configDir);
      assert.strictEqual(check.status, 0, check.output);
    });

    it('[INWPK] with subdomains, the URL the core derives for itself is the host the wizard announces and the first boot publishes', () => {
      const res = runWizard(configDir, [], DNS_ACTIVE_ANSWERS + 'cluster.mode: new\n');
      assert.strictEqual(res.status, 0, res.output);
      const config = readConfig(configDir);
      // What boot derives (the plugin reads the operator's layers: this file).
      const get = (key) => key.split(':').reduce((o, k) => (o == null ? undefined : o[k]), config);
      const { deriveCoreIdentity } = createRequire(import.meta.url)(path.join(REPO_ROOT, 'config/plugins/core-identity.js'));
      const { coreUrl } = deriveCoreIdentity(get);
      // master.js publishes `A core.<domain>` (and NS core.<domain>) on first boot.
      assert.strictEqual(coreUrl, 'https://core.example.invalid');
      assert.match(res.output, /curl https:\/\/core\.example\.invalid\/reg\/service\/info/);
      assert.strictEqual(checkConfig(configDir).status, 0);
    });

    it('[INWPC] --dry-run on a new platform creates no CA', () => {
      const res = runWizard(configDir, ['--dry-run'], DNS_ACTIVE_ANSWERS + 'cluster.mode: new\n');
      assert.strictEqual(res.status, 0, res.output);
      assert.match(res.output, /DRY-RUN would initialise the cluster CA/);
      assert.deepStrictEqual(fs.readdirSync(configDir), ['answers.yml']);
    });
  });

  describe('--inside-paas', () => {
    const PAAS_ANSWERS = 'publicurl: https://pryv.example.com\nportal.mode: none\n';

    it('[INWPD] forces dnsLess and TLS none, and leaves the PostgreSQL connection to DATABASE_URL', () => {
      const res = runWizard(configDir, ['--inside-paas'], PAAS_ANSWERS, { DATABASE_URL: 'postgres://u:p4ss-word@db.internal:5432/pryv' });
      assert.strictEqual(res.status, 0, res.output);
      const raw = fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8');
      const config = yaml.load(raw);
      assert.strictEqual(config.dnsLess.isActive, true);
      assert.strictEqual(config.http.port, 3000);
      assert.strictEqual(config.http.ssl, undefined);
      assert.strictEqual(config.letsEncrypt, undefined);
      assert.strictEqual(config.storages.base.engine, 'postgresql');
      assert.strictEqual(config.storages.engines.postgresql, undefined, 'no connection written');
      assert.ok(!raw.includes('p4ss-word') && !res.output.includes('p4ss-word'), 'the DATABASE_URL password is neither written nor printed');
      assert.match(res.output, /DATABASE_URL/);
    });

    it('[INWPE] an answer that contradicts --inside-paas is refused', () => {
      const res = runWizard(configDir, ['--inside-paas'], PAAS_ANSWERS + 'tls.strategy: letsEncrypt\n');
      assert.strictEqual(res.status, 2, res.output);
      assert.match(res.output, /--inside-paas forces TLS "none"/);
      assert.ok(!fs.existsSync(path.join(configDir, 'pryv-config.yml')));
    });

    it('[INWPF] an invalid DATABASE_URL is refused without printing it', () => {
      const res = runWizard(configDir, ['--inside-paas'], PAAS_ANSWERS, { DATABASE_URL: 'mysql://u:s3cret@h/d' });
      assert.strictEqual(res.status, 2, res.output);
      assert.match(res.output, /DATABASE_URL/);
      assert.ok(!res.output.includes('s3cret'));
    });
  });

  describe('administration portal entry', () => {
    it('[INWPG] dnsLess default: the published build of this release proxied under /admin/, with the core\'s CSP', () => {
      const res = runWizard(configDir);
      assert.strictEqual(res.status, 0, res.output);
      const config = readConfig(configDir);
      assert.deepStrictEqual(config.portal, { site: 'admin' });
      const { portalPagesUrl, PORTAL_VERSION } = createRequire(import.meta.url)('business/src/admin/portalDefaults.ts');
      assert.strictEqual(config.hostedSites.admin.proxy, `https://pryv.github.io/app-web-platform-portal/${PORTAL_VERSION}/`);
      assert.strictEqual(config.hostedSites.admin.proxy, portalPagesUrl());
      assert.strictEqual(config.hostedSites.admin.forwardQuery, false, 'the page query stays out of the Pages logs');
      const csp = config.hostedSites.admin.headers['content-security-policy'];
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /connect-src 'self';/);
      assert.match(res.output, /https:\/\/core\.example\.com\/admin\//);
      const check = checkConfig(configDir);
      assert.strictEqual(check.status, 0, check.output);
    });

    it('[INWPH] DNS topology: the same build on admin.<domain>, API calls allowed to the platform hosts', () => {
      const res = runWizard(configDir, [], DNS_ACTIVE_ANSWERS);
      assert.strictEqual(res.status, 0, res.output);
      const config = readConfig(configDir);
      const { portalPagesUrl } = createRequire(import.meta.url)('business/src/admin/portalDefaults.ts');
      assert.strictEqual(config.hostedSites.admin.proxy, portalPagesUrl());
      assert.match(config.hostedSites.admin.headers['content-security-policy'], /connect-src 'self' https:\/\/\*\.example\.invalid;/);
      assert.match(res.output, /https:\/\/admin\.example\.invalid\//);
    });

    it('[INWPI] static mode serves a folder, under a name the operator chooses', () => {
      const res = runWizard(configDir, [], ANSWERS + 'portal.mode: static\nportal.site: console\n');
      assert.strictEqual(res.status, 0, res.output);
      const config = readConfig(configDir);
      assert.deepStrictEqual(config.portal, { site: 'console' });
      assert.strictEqual(config.hostedSites.console.static, path.join(configDir, 'sites', 'console'));
      assert.strictEqual(config.hostedSites.console.forwardQuery, undefined, 'a proxy-only setting');
      assert.strictEqual(config.hostedSites.admin, undefined);
      assert.match(res.output, /No index\.html in/);
    });

    it('[INWPJ] none writes no hosted site; a name reserved for an API route is refused', () => {
      let res = runWizard(configDir, [], ANSWERS + 'portal.mode: none\n');
      assert.strictEqual(res.status, 0, res.output);
      assert.strictEqual(readConfig(configDir).hostedSites, undefined);
      assert.strictEqual(readConfig(configDir).portal, undefined);

      res = runWizard(configDir, ['--force'], ANSWERS + 'portal.site: system\n');
      assert.match(res.output, /Administration portal: hostedSites\.system/);
    });

    it('[INWPN] the portal\'s app id is trusted from the portal origin only, whatever the site name; none adds no entry', () => {
      const dirs = [];
      /** Runs the wizard in a fresh directory; answers its trusted app entries. */
      const trusted = (answers, check) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
        dirs.push(dir);
        const res = runWizard(dir, [], answers);
        assert.strictEqual(res.status, 0, res.output);
        check?.(dir, res);
        return readConfig(dir).auth.trustedApps.split(',').map((s) => s.trim());
      };
      try {
        // dnsLess: the portal is on the public URL's origin, under any site name.
        let entries = trusted(ANSWERS + 'portal.site: console\n', (dir, res) => {
          assert.strictEqual(readConfig(dir).hostedSites.console.proxy, createRequire(import.meta.url)('business/src/admin/portalDefaults.ts').portalPagesUrl());
          assert.doesNotMatch(res.output, /needs a custom build/, 'any site name works with the published build');
          assert.strictEqual(checkConfig(dir).status, 0);
        });
        assert.ok(entries.includes('pryv-platform-portal@https://core.example.com'), entries.join(', '));
        // DNS topology: the portal's own host.
        entries = trusted(DNS_ACTIVE_ANSWERS);
        assert.ok(entries.includes('pryv-platform-portal@https://admin.example.invalid'), entries.join(', '));
        // An operator's own list keeps its entries; the portal's is added once.
        entries = trusted(DNS_ACTIVE_ANSWERS + "auth.trustedapps: '*@https://app.example.com, pryv-platform-portal@https://admin.example.invalid'\n");
        assert.deepStrictEqual(entries, ['*@https://app.example.com', 'pryv-platform-portal@https://admin.example.invalid']);
        // No portal: no entry.
        entries = trusted(ANSWERS + 'portal.mode: none\n');
        assert.ok(!entries.some((e) => e.startsWith('pryv-platform-portal@')), entries.join(', '));
      } finally {
        for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('setup-code handoff', () => {
    it('[INWPL] Next steps name the setup page and where the code appears; no setup block is written by default', () => {
      const res = runWizard(configDir);
      assert.strictEqual(res.status, 0, res.output);
      assert.match(res.output, /Platform setup \(first administrator\)/);
      assert.match(res.output, /https:\/\/<this host's IP>\/system\/setup\//);
      assert.match(res.output, /https:\/\/core\.example\.com\/system\/setup\//);
      assert.match(res.output, /setup-code\.txt/);
      assert.match(res.output, /bin\/admin\.js setup-code --new/);
      assert.strictEqual(readConfig(configDir).setup, undefined);
      assert.match(fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8'), /# # setup:\n# # {3}codeTtlHours: 24/, 'the appendix mirrors the setup keys');
    });

    it('[INWPM] --setup-code-hash (or setup.codeHash) is written as setup.codeHash; a malformed one is refused', () => {
      const { generateCode, hashCode } = createRequire(import.meta.url)('business/src/admin/codes.ts');
      const hash = hashCode(generateCode());
      let res = runWizard(configDir, ['--setup-code-hash=' + hash.toUpperCase()]);
      assert.strictEqual(res.status, 0, res.output);
      assert.deepStrictEqual(readConfig(configDir).setup, { codeHash: hash });
      assert.match(res.output, /prints none/);
      const check = checkConfig(configDir);
      assert.strictEqual(check.status, 0, check.output);
      res = runWizard(configDir, ['--force'], ANSWERS + 'setup.codeHash: ' + hash + '\n');
      assert.strictEqual(res.status, 0, res.output);
      assert.deepStrictEqual(readConfig(configDir).setup, { codeHash: hash });
      res = runWizard(configDir, ['--force', '--setup-code-hash=abc']);
      assert.strictEqual(res.status, 2, res.output);
      assert.match(res.output, /setup\.codeHash/);
    });
  });
});

describe('[INWL] bin/init.js lockdown profile and admin key scope', function () {
  this.timeout(CLI_TEST_TIMEOUT_MS);
  let configDir;

  before(function () {
    if (process.platform === 'win32') this.skip();
  });

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
  });

  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  /** The `admin.lockdown` block a shipped profile holds (read now: profiles change). */
  function profileBlock (name) {
    return yaml.load(fs.readFileSync(path.join(REPO_ROOT, 'config/lockdown-profiles', name + '.yml'), 'utf8')).admin.lockdown;
  }

  /** The ANSWERS as PRYV_INIT_* variables, for an interactive run. */
  function answersAsEnv (answers) {
    const env = {};
    for (const line of answers.split('\n')) {
      const m = /^([a-z.]+): (.*)$/.exec(line.trim());
      if (m) env['PRYV_INIT_' + m[1].toUpperCase().replace(/[.]/g, '_')] = m[2];
    }
    return env;
  }

  describe('--lockdown-profile', () => {
    it('[INWL1] copies the profile\'s admin.lockdown block under a comment naming it; the result passes check-config', () => {
      const res = runWizard(configDir, ['--lockdown-profile=gitops']);
      assert.strictEqual(res.status, 0, res.output);
      assert.deepStrictEqual(readConfig(configDir).admin, { lockdown: profileBlock('gitops') });
      const raw = fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8');
      assert.match(raw, /^# ── Lockdown \(profile gitops\) ─+\n(#.*\n)*# Copied by the install wizard from config\/lockdown-profiles\/gitops\.yml\.\n(#.*\n)*admin:\n {2}lockdown:\n/m);
      assert.doesNotMatch(raw, /Copy the `admin\.lockdown` block/, 'the profile\'s copy instructions are left out');
      // The appendix no longer offers a second, commented lockdown block.
      assert.doesNotMatch(raw, /^# # {3}lockdown:/m);
      assert.match(res.output, /profile gitops: bootstrap hidden/);
      const check = checkConfig(configDir);
      assert.strictEqual(check.status, 0, check.output);
    });

    it('[INWL2] --inside-paas implies dokku, --lockdown-profile=none writes no block, the answer key lockdown.profile works and the flag wins over it', () => {
      const paas = 'publicurl: https://pryv.example.com\nportal.mode: none\n';
      let res = runWizard(configDir, ['--inside-paas'], paas);
      assert.strictEqual(res.status, 0, res.output);
      assert.deepStrictEqual(readConfig(configDir).admin, { lockdown: profileBlock('dokku') });
      assert.match(res.output, /profile dokku \(implied by --inside-paas/);

      res = runWizard(configDir, ['--inside-paas', '--force', '--lockdown-profile=none'], paas);
      assert.strictEqual(res.status, 0, res.output);
      assert.strictEqual(readConfig(configDir).admin, undefined);
      assert.doesNotMatch(fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8'), /Lockdown \(profile/);

      res = runWizard(configDir, ['--force'], ANSWERS + 'lockdown.profile: air-gap\n');
      assert.strictEqual(res.status, 0, res.output);
      assert.deepStrictEqual(readConfig(configDir).admin, { lockdown: profileBlock('air-gap') });
      assert.doesNotMatch(res.output, /keys no prompt asked for/);

      res = runWizard(configDir, ['--force', '--lockdown-profile=behind-cloudflare'], ANSWERS + 'lockdown.profile: air-gap\n');
      assert.strictEqual(res.status, 0, res.output);
      assert.deepStrictEqual(readConfig(configDir).admin, { lockdown: profileBlock('behind-cloudflare') });

      // No profile asked for: no block (the default flow is unchanged).
      res = runWizard(configDir, ['--force']);
      assert.strictEqual(res.status, 0, res.output);
      assert.strictEqual(readConfig(configDir).admin, undefined);
    });

    it('[INWL3] an unknown profile, from the flag or the answer key, is refused before any prompt and nothing is written', () => {
      let res = runWizard(configDir, ['--lockdown-profile=nope']);
      assert.strictEqual(res.status, 2, res.output);
      assert.match(res.output, /unknown lockdown profile "nope"/);
      assert.match(res.output, /Available: none, air-gap, behind-cloudflare, dokku, gitops/);
      assert.doesNotMatch(res.output, /DNS topology/, 'refused before the first prompt');
      assert.deepStrictEqual(fs.readdirSync(configDir), ['answers.yml']);

      res = runWizard(configDir, [], ANSWERS + 'lockdown.profile: ../dokku\n');
      assert.strictEqual(res.status, 2, res.output);
      assert.match(res.output, /unknown lockdown profile "\.\.\/dokku"/);
      assert.deepStrictEqual(fs.readdirSync(configDir), ['answers.yml']);

      res = runCli(configDir, ['--lockdown-profile']);
      assert.strictEqual(res.status, 2, res.output);
      assert.match(res.output, /--lockdown-profile needs a value/);
    });
  });

  describe('auth.adminAccessKeyScope', () => {
    it('[INWL4] scripted runs write full even with a portal entry; the answer key gives break-glass; another value is refused', () => {
      let res = runWizard(configDir);
      assert.strictEqual(res.status, 0, res.output);
      let config = readConfig(configDir);
      assert.ok(config.hostedSites.admin, 'a portal entry is written');
      assert.strictEqual(config.auth.adminAccessKeyScope, 'full');
      assert.doesNotMatch(res.output, /Restrict the admin key/, 'not asked');
      assert.match(res.output, /auth\.adminAccessKeyScope: full/);

      res = runCli(configDir, ['--profile=dev', '--non-interactive', '--force']);
      assert.strictEqual(res.status, 0, res.output);
      assert.strictEqual(readConfig(configDir).auth.adminAccessKeyScope, 'full');

      res = runWizard(configDir, ['--force'], ANSWERS + 'auth.adminAccessKeyScope: break-glass\n');
      assert.strictEqual(res.status, 0, res.output);
      config = readConfig(configDir);
      assert.strictEqual(config.auth.adminAccessKeyScope, 'break-glass');
      assert.match(res.output, /restricted to break-glass use/);
      const check = checkConfig(configDir);
      assert.strictEqual(check.status, 0, check.output);

      res = runWizard(configDir, ['--force'], ANSWERS, { PRYV_INIT_AUTH_ADMINACCESSKEYSCOPE: 'break-glass' });
      assert.strictEqual(res.status, 0, res.output);
      assert.strictEqual(readConfig(configDir).auth.adminAccessKeyScope, 'break-glass');

      res = runWizard(configDir, ['--force'], ANSWERS + 'auth.adminAccessKeyScope: yes\n');
      assert.strictEqual(res.status, 2, res.output);
      assert.match(res.output, /invalid value "yes" for "auth\.adminAccessKeyScope".*full or break-glass/);
    });

    it('[INWL5] an interactive run asks, break-glass by default with a portal entry and full without; --dry-run shows the prompt, its answer key and the value', () => {
      const env = answersAsEnv(ANSWERS);
      // Every other prompt takes its default on an empty line.
      const enter = '\n'.repeat(80);
      let res = runCli(configDir, ['--dry-run'], env, enter);
      assert.strictEqual(res.status, 0, res.output);
      assert.match(res.output, /Restrict the admin key to break-glass use\? \[Y\/n\] \(PRYV_INIT_AUTH_ADMINACCESSKEYSCOPE\): /);
      assert.match(res.output, /auth\.adminAccessKeyScope: break-glass/);
      assert.deepStrictEqual(fs.readdirSync(configDir), [], 'nothing written');

      res = runCli(configDir, ['--dry-run'], { ...env, PRYV_INIT_PORTAL_MODE: 'none' }, enter);
      assert.strictEqual(res.status, 0, res.output);
      assert.match(res.output, /Restrict the admin key to break-glass use\? \[y\/N\]/);
      assert.match(res.output, /auth\.adminAccessKeyScope: full/);
    });
  });
});

describe('[INWR] bin/init.js secrets output, appendix and published ports', function () {
  this.timeout(CLI_TEST_TIMEOUT_MS);
  let configDir;

  before(function () {
    if (process.platform === 'win32') this.skip();
  });

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
  });

  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  /** Every generated secret value of the written config. */
  function secretValues (config) {
    return [config.auth.adminAccessKey, config.auth.keyRoot, config.auth.filesReadTokenSecret, config.platform.piiHmacKey,
      config.letsEncrypt?.atRestKey, config.storages.engines.rqlite.auth.password, config.cluster.peerKey,
      config.accountErasure.ledger.hmacKey, config.oauth?.stateKey, config.sso?.stateKey, config.core?.secretsKey].filter((v) => typeof v === 'string' && v.length > 0);
  }

  /** The generated config text split into the written part and the appendix. */
  function splitAppendix (text) {
    const at = text.lastIndexOf('\n', text.indexOf('# Optional sections'));
    return { body: text.slice(0, at), appendix: text.slice(at) };
  }

  it('[INWR1] a scripted run without --non-interactive whose output is not a terminal names the secrets but never prints them', () => {
    const answersFile = path.join(configDir, 'answers.yml');
    fs.writeFileSync(answersFile, ANSWERS);
    // No --non-interactive: the prompts the file leaves out take their default on an empty line.
    let res = runCli(configDir, ['--config-from=' + answersFile], {}, '\n'.repeat(80));
    assert.strictEqual(res.status, 0, res.output);
    let secrets = secretValues(readConfig(configDir));
    assert.ok(secrets.length >= 7, 'every generated secret found: ' + secrets.length);
    for (const s of secrets) assert.ok(!res.output.includes(s), 'a secret value is printed');
    assert.match(res.output, /Generated secrets \(auth\.adminAccessKey, [^)]*\) were written to [^\n]*pryv-config\.yml/);
    // A new platform gets its own key root, apart from the admin key, and is told it was generated.
    const written = readConfig(configDir);
    assert.ok(typeof written.auth.keyRoot === 'string' && written.auth.keyRoot.length >= 32, 'auth.keyRoot generated');
    assert.notStrictEqual(written.auth.keyRoot, written.auth.adminAccessKey);
    assert.match(res.output, /Generated secrets \([^)]*auth\.keyRoot[^)]*\)/);

    res = runCli(configDir, ['--profile=ci', '--force'], {}, '\n'.repeat(80));
    assert.strictEqual(res.status, 0, res.output);
    secrets = secretValues(readConfig(configDir));
    assert.ok(secrets.length >= 5, 'every generated secret found: ' + secrets.length);
    for (const s of secrets) assert.ok(!res.output.includes(s), 'a secret value is printed');
    assert.match(res.output, /Generated secrets \([^)]*\) were written to/);
  });

  it('[INWR8] a scripted run under a pseudo-terminal (as `docker run -t` in CI) names the secrets but never prints them', () => {
    // Both streams report a terminal, as under a pty.
    const preload = path.join(configDir, 'fake-tty.cjs');
    fs.writeFileSync(preload, 'process.stdout.isTTY = true;\nprocess.stdin.isTTY = true;\n');
    const env = { NODE_OPTIONS: ((process.env.NODE_OPTIONS || '') + ' --require ' + JSON.stringify(preload)).trim() };
    const answersFile = path.join(configDir, 'answers.yml');
    fs.writeFileSync(answersFile, ANSWERS);
    let res = runCli(configDir, ['--config-from=' + answersFile], env, '\n'.repeat(80));
    assert.strictEqual(res.status, 0, res.output);
    let secrets = secretValues(readConfig(configDir));
    assert.ok(secrets.length >= 7, 'every generated secret found: ' + secrets.length);
    for (const s of secrets) assert.ok(!res.output.includes(s), 'a secret value is printed');
    assert.match(res.output, /Generated secrets \(auth\.adminAccessKey, [^)]*\) were written to [^\n]*pryv-config\.yml/);

    res = runCli(configDir, ['--profile=ci', '--force'], env, '\n'.repeat(80));
    assert.strictEqual(res.status, 0, res.output);
    secrets = secretValues(readConfig(configDir));
    for (const s of secrets) assert.ok(!res.output.includes(s), 'a secret value is printed');
    assert.match(res.output, /Generated secrets \([^)]*\) were written to/);
  });

  it('[INWR2] the appendix eventFiles keys are the ones default-config.yml has, with its defaults', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const defaults = yaml.load(fs.readFileSync(path.join(REPO_ROOT, 'config/default-config.yml'), 'utf8'));
    const text = fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8');
    const block = /^# # eventFiles:\n((?:# # {3}.*\n)+)/m.exec(text);
    assert.ok(block != null, 'the eventFiles block is listed');
    const listed = yaml.load(block[1].replace(/^# # {3}/gm, ''));
    assert.ok(Object.keys(listed).length >= 3);
    for (const [key, value] of Object.entries(listed)) {
      assert.ok(Object.hasOwn(defaults.eventFiles, key), 'eventFiles.' + key + ' in default-config.yml');
      assert.strictEqual(value, defaults.eventFiles[key], 'eventFiles.' + key + ' default');
    }
  });

  it('[INWR3] every appendix block starting at a key the generated config already holds says to merge it; with subdomains no core block is offered', () => {
    // YAML refuses a key twice in one mapping: such a block uncommented as written stops the core.
    assert.throws(() => yaml.load('auth:\n  a: 1\nauth:\n  b: 2\n'), /duplicated mapping key/);
    const cases = [['dnsless', ANSWERS, ['auth', 'storages', 'cluster', 'platform', 'accountErasure', 'http', 'logs', 'oauth', 'portal']],
      ['subdomains', DNS_ACTIVE_ANSWERS, ['auth', 'storages', 'cluster', 'platform', 'accountErasure', 'http', 'core']]];
    for (const [name, answers, expected] of cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
      try {
        const res = runWizard(dir, [], answers);
        assert.strictEqual(res.status, 0, name + ': ' + res.output);
        const { body, appendix } = splitAppendix(fs.readFileSync(path.join(dir, 'pryv-config.yml'), 'utf8'));
        const written = new Set(Object.keys(yaml.load(body)));
        for (const key of expected) assert.ok(written.has(key), name + ': ' + key + ' written');
        assert.match(appendix, /merge\n# the block into the existing one, key by key at every level/);
        const lines = appendix.split('\n');
        const checked = new Set();
        lines.forEach((line, i) => {
          const m = /^# (?:# )?([A-Za-z][A-Za-z0-9]*):\s*$/.exec(line);
          if (!m || !written.has(m[1])) return;
          const paragraph = [];
          for (let j = i - 1; j >= 0 && lines[j].startsWith('#'); j--) paragraph.push(lines[j]);
          assert.ok(paragraph.some((l) => new RegExp(`\\b${m[1]}: (block|section)`).test(l)),
            `${name}: the appendix block at line ${i} (${m[1]}:) has no merge note`);
          checked.add(m[1]);
        });
        for (const key of ['auth', 'storages', 'cluster', 'platform', 'accountErasure', 'http']) {
          assert.ok(checked.has(key), name + ': an appendix block for ' + key + ' checked');
        }
        if (name === 'subdomains') {
          assert.doesNotMatch(appendix, /^# # core:/m, 'no example that would change core.id');
        } else {
          assert.match(appendix, /^# # core:\n# # {3}id: /m);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('[INWR4] the appendix observability block is the local kill switch, as default-config.yml describes it', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const defaults = yaml.load(fs.readFileSync(path.join(REPO_ROOT, 'config/default-config.yml'), 'utf8'));
    assert.strictEqual(defaults.observability.enabled, undefined, 'unset by default: the platform store decides');
    const text = fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8');
    const block = /^# # observability:\n((?:# # {3}.*\n)+)/m.exec(text);
    assert.ok(block != null, 'the observability block is listed');
    assert.deepStrictEqual(yaml.load(block[1].replace(/^# # {3}/gm, '')), { enabled: false });
    assert.match(text, /enabled: false in this file is this core's emergency kill switch/);
    assert.doesNotMatch(text, /set 'enabled: true' here/);
  });

  it('[INWR5] the appendix custom.systemStreams example, uncommented, keeps the default email field', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const text = fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8');
    const m = /^# # (custom:\n(?:# # {2}.*\n)+)/m.exec(text);
    assert.ok(m != null, 'the custom block is listed');
    const block = m[1].replace(/^# # /gm, '');
    const defaults = yaml.load(fs.readFileSync(path.join(REPO_ROOT, 'config/default-config.yml'), 'utf8'));
    const listed = yaml.load(block).custom.systemStreams.account;
    assert.deepStrictEqual(listed[0], defaults.custom.systemStreams.account[0], 'the default email entry, unchanged');
    // Boot the configuration layers with the block: the list replaces the default one.
    const blockFile = path.join(configDir, 'custom.yml');
    fs.writeFileSync(blockFile, block);
    const script = path.join(configDir, 'boot.mjs');
    fs.writeFileSync(script, [
      `const { init, getConfig } = await import(${JSON.stringify(BOILER_SRC)});`,
      `init({ appName: 'inwr', baseConfigDir: ${JSON.stringify(path.join(REPO_ROOT, 'config'))}, skipOverrideConfig: true });`,
      'const config = await getConfig();',
      "console.log('ACCOUNT=' + JSON.stringify(config.get('custom:systemStreams:account').map((s) => s.id)));",
      'process.exit(0);'
    ].join('\n'));
    const env = { ...process.env };
    for (const k of ['LOGS', 'LOG_FORMAT', 'DEBUG', 'NODE_ENV']) delete env[k];
    const boot = spawnSync(process.execPath, [script, '--config', blockFile], {
      cwd: configDir, env, encoding: 'utf8', timeout: CLI_SPAWN_TIMEOUT_MS
    });
    assert.strictEqual(boot.status, 0, boot.stdout + boot.stderr);
    const ids = JSON.parse(/^ACCOUNT=(.*)$/m.exec(boot.stdout)[1]);
    assert.deepStrictEqual(ids, listed.map((s) => s.id));
    assert.ok(ids.includes('email') && ids.includes('phone'), ids.join(', '));
  });

  it('[INWR6] run-pryv.sh names the config file it sits next to', () => {
    const res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    const runScript = fs.readFileSync(path.join(configDir, 'run-pryv.sh'), 'utf8');
    assert.match(runScript, /^# Lives sibling to pryv-config\.yml\. /m);
    assert.doesNotMatch(runScript, /override-config\.yml/);
  });

  it('[INWR7] port 80 is published and checked only for the HTTP-01 challenge (dnsLess), not with subdomains (DNS-01)', async () => {
    // dnsLess + Let's Encrypt: HTTP-01, the core binds 80.
    let res = runWizard(configDir);
    assert.strictEqual(res.status, 0, res.output);
    assert.match(fs.readFileSync(path.join(configDir, 'run-pryv.sh'), 'utf8'), / -p 443:443 -p 80:80 /);
    // Subdomains + Let's Encrypt: DNS-01, nothing listens on 80.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
    try {
      res = runWizard(dir, [], DNS_ACTIVE_ANSWERS);
      assert.strictEqual(res.status, 0, res.output);
      const runScript = fs.readFileSync(path.join(dir, 'run-pryv.sh'), 'utf8');
      assert.match(runScript, / -p 443:443 -p 53:53\/udp -p 53:53\/tcp /);
      assert.doesNotMatch(runScript, /-p 80:80/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // --diagnose on an existing config probes 80 for the same cases only.
    const port80 = /(?<![0-9])80\/tcp/;
    const diagnose = async (config) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
      try {
        fs.writeFileSync(path.join(d, 'pryv-config.yml'), yaml.dump(config));
        return runCli(d, ['--diagnose']).output;
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    };
    const httpPort = await freeTcpPort();
    let out = await diagnose({
      dnsLess: { isActive: true, publicUrl: 'https://pryv.example.com' },
      http: { port: httpPort },
      letsEncrypt: { enabled: true }
    });
    assert.match(out, port80, out);
    const dnsPort = await freeTcpPort();
    out = await diagnose({
      dnsLess: { isActive: false },
      dns: { active: true, domain: 'example.invalid', port: dnsPort },
      http: { port: httpPort },
      letsEncrypt: { enabled: true }
    });
    assert.match(out, new RegExp(`${httpPort}/tcp`), out);
    assert.doesNotMatch(out, port80, out);
  });

  it('[INWR9] the appendix lists storages.engines.rqlite.bootstrapCluster as default-config.yml does; the wizard writes none, its cores bootstrap their own cluster', () => {
    const defaults = yaml.load(fs.readFileSync(path.join(REPO_ROOT, 'config/default-config.yml'), 'utf8'));
    assert.strictEqual(defaults.storages.engines.rqlite.bootstrapCluster, false);
    const { raftStartMode } = createRequire(import.meta.url)(path.join(REPO_ROOT, 'storages/engines/rqlite/src/rqliteProcess.ts'));
    const cases = [['dnsless', ANSWERS], ['new platform', DNS_ACTIVE_ANSWERS + 'cluster.mode: new\n']];
    for (const [name, answers] of cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
      try {
        const res = runWizard(dir, [], answers);
        assert.strictEqual(res.status, 0, name + ': ' + res.output);
        const text = fs.readFileSync(path.join(dir, 'pryv-config.yml'), 'utf8');
        const m = /((?:^# # .*\n)+?)# # storages:\n# # {3}engines:\n# # {5}rqlite:\n# # {7}bootstrapCluster: (.*)\n/m.exec(text);
        assert.ok(m != null, name + ': the bootstrapCluster block is listed');
        assert.strictEqual(yaml.load(m[2]), defaults.storages.engines.rqlite.bootstrapCluster, name + ': its default');
        const about = m[1].replace(/^# # /gm, '').replace(/\n/g, ' ');
        assert.match(about, /multi-core \(cluster\.discoveryEnabled\) only/);
        assert.match(about, /set it on the first core of a NEW multi-core platform for its first start only, then remove it/);
        // The written config: no bootstrapCluster, and its rqlite starts without
        // discovery, so an empty Raft data dir bootstraps a one-node cluster.
        const config = readConfig(dir);
        assert.strictEqual(config.storages.engines.rqlite.bootstrapCluster, undefined, name);
        assert.strictEqual(raftStartMode({
          dnsDomain: config.dns?.domain ?? null,
          discoveryEnabled: config.cluster?.discoveryEnabled === true,
          nonVoter: config.core?.nonVoter === true,
          hasRaftState: false,
          bootstrapCluster: config.storages.engines.rqlite.bootstrapCluster === true
        }), 'standalone', name);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

describe('[INWF] bin/init.js config file floor (--files)', function () {
  this.timeout(CLI_TEST_TIMEOUT_MS);
  let configDir;
  const dirs = [];

  before(function () {
    if (process.platform === 'win32') this.skip();
  });

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
  });

  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true });
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function freshDir () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-wizard-'));
    dirs.push(dir);
    return dir;
  }

  /** The dotted paths of every leaf of `obj` (arrays are leaves). */
  function leafPaths (obj, prefix = []) {
    if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) return [prefix.join('.')];
    return Object.entries(obj).flatMap(([k, v]) => leafPaths(v, [...prefix, k]));
  }

  // The settings of the platform store that the floor leaves to the portal (with
  // these answers: no mail, HFS not answered).
  const MOVED = ['access.defaultAuthUrl', 'oauth.consentUrl', 'service.account', 'service.assets.definitions',
    'http.trustedProxies', 'cluster.apiWorkers', 'cluster.hfsWorkers', 'cluster.previewsWorker'];
  const ANSWERS_NO_HFS = ANSWERS.replace(/^hfs\.enabled:.*\n/m, '').replace(/^email\.enabled:.*\n/m, '');
  const FLOOR = 'files: floor\n';

  it('[INWF1] with a portal and files: floor, the file holds the floor and the values the first boot requires; check-config passes and tells the store may hold the rest', () => {
    const res = runWizard(configDir, [], ANSWERS_NO_HFS + FLOOR);
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /files: floor/);
    const config = readConfig(configDir);
    const leaves = leafPaths(config);
    for (const key of MOVED) assert.ok(!leaves.includes(key), key + ' not written');
    assert.strictEqual(config.access, undefined);
    assert.strictEqual(config.services, undefined, 'no mail block');
    // What the first boot requires (the boot checks), and what reaches the portal.
    const { BOOT_REQUIRED_KEYS } = createRequire(import.meta.url)('business/src/platformConfig/schema.ts');
    for (const key of BOOT_REQUIRED_KEYS) assert.ok(leaves.includes(key), key + ' written');
    for (const key of ['service.serial', 'hostedSites.admin.proxy', 'portal.site', 'letsEncrypt.enabled', 'oauth.stateKey', 'sso.stateKey', 'cluster.peerKey', 'core.secretsKey']) {
      assert.ok(leaves.includes(key), key + ' written');
    }
    const text = fs.readFileSync(path.join(configDir, 'pryv-config.yml'), 'utf8');
    assert.match(text, /^# This file holds what this core needs before the platform store answers/m);
    assert.match(text, /^# ── OAuth consent-state key/m);
    // Next steps: the portal, with the values the answers suggest.
    assert.match(res.output, /Continue in the portal:\n {2}https:\/\/core\.example\.com\/admin\//);
    assert.match(res.output, /oauth\.consentUrl +https:\/\/account\.example\.com\/oauth2-authorize/);
    assert.match(res.output, /access\.defaultAuthUrl +https:\/\/account\.example\.com\/auth/);
    assert.match(res.output, /open Platform configuration, section Sign-in pages and apps\n {2}\(the setup check sign-in-pages tells what is missing; a portal with the after-setup checklist\n {2}lists it first, as Sign-in pages\):/);
    assert.match(res.output, /init --files=full writes these settings/);
    assert.doesNotMatch(res.output, /keys no prompt asked for/);
    const check = checkConfig(configDir);
    assert.strictEqual(check.status, 0, check.output);
    assert.doesNotMatch(check.output, /⚠ (access\.defaultAuthUrl|oauth\.consentUrl)/, 'no warning: the store may hold them');
    assert.match(check.output, /access\.defaultAuthUrl missing or unset .*Not set in the files: the platform store may hold it/);
    assert.match(check.output, /required at boot, a platform row replaces the line[^\n]*auth\.trustedApps/);
  });

  it('[INWF6] the floor of the first core of a new platform with subdomains passes check-config', () => {
    const res = runWizard(configDir, [], DNS_ACTIVE_ANSWERS.replace(/^hfs\.enabled:.*\n/m, '').replace(/^email\.enabled:.*\n/m, '') + 'cluster.mode: new\n' + FLOOR);
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /files: floor/);
    const leaves = leafPaths(readConfig(configDir));
    for (const key of MOVED) assert.ok(!leaves.includes(key), key + ' not written');
    for (const key of ['dns.active', 'dns.domain', 'core.id']) assert.ok(leaves.includes(key), key + ' written');
    const check = checkConfig(configDir);
    assert.strictEqual(check.status, 0, check.output);
    assert.doesNotMatch(check.output, /⚠ (access\.defaultAuthUrl|oauth\.consentUrl)/);
  });

  it('[INWF2] --files=full (or the answer key files) writes the previous file: the floor plus the settings left to the portal', () => {
    let res = runWizard(configDir, ['--files=floor'], ANSWERS_NO_HFS);
    assert.strictEqual(res.status, 0, res.output);
    const floorLeaves = leafPaths(readConfig(configDir));
    const fullDir = freshDir();
    res = runWizard(fullDir, ['--files=full'], ANSWERS_NO_HFS);
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /files: full/);
    assert.doesNotMatch(res.output, /Continue in the portal/);
    const fullLeaves = leafPaths(readConfig(fullDir));
    assert.deepStrictEqual(fullLeaves.filter((k) => !floorLeaves.includes(k)).sort(), [...MOVED].sort());
    assert.deepStrictEqual(floorLeaves.filter((k) => !fullLeaves.includes(k)), [], 'the floor is a part of the full file');
    const keyDir = freshDir();
    res = runWizard(keyDir, [], ANSWERS_NO_HFS + 'files: full\n');
    assert.strictEqual(res.status, 0, res.output);
    assert.deepStrictEqual(leafPaths(readConfig(keyDir)).sort(), [...fullLeaves].sort());
  });

  it('[INWF3] in floor mode, an answer given for a setting left to the portal is written', () => {
    const res = runWizard(configDir, [], ANSWERS + FLOOR + 'oauth.consenturl: https://consent.example.com/page\nservice.assets.definitions: https://assets.example.com/index.json\n');
    assert.strictEqual(res.status, 0, res.output);
    const config = readConfig(configDir);
    assert.strictEqual(config.oauth.consentUrl, 'https://consent.example.com/page');
    assert.strictEqual(config.service.assets.definitions, 'https://assets.example.com/index.json');
    // ANSWERS says hfs.enabled: false: the HFS worker count is written (0), not the others.
    assert.strictEqual(config.cluster.hfsWorkers, 0);
    assert.strictEqual(config.cluster.apiWorkers, undefined);
    assert.doesNotMatch(res.output, /oauth\.consentUrl +https:\/\/account/, 'not listed for the portal');
    assert.doesNotMatch(res.output, /keys no prompt asked for/);
    // An empty value is no answer: the setting stays left to the portal.
    const emptyDir = freshDir();
    const empty = runWizard(emptyDir, [], ANSWERS + FLOOR + "oauth.consenturl: ''\n");
    assert.strictEqual(empty.status, 0, empty.output);
    assert.strictEqual(readConfig(emptyDir).oauth.consentUrl, undefined);
    assert.match(empty.output, /oauth\.consentUrl +https:\/\/account\.example\.com\/oauth2-authorize/);
  });

  it('[INWF4] without a portal, or with a lockdown profile that refuses the portal a setting the floor leaves to it, the full file is imposed; floor and other values are refused', () => {
    let res = runWizard(configDir, [], ANSWERS + 'portal.mode: none\n');
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /files: full \(no administration portal is written/);
    assert.strictEqual(readConfig(configDir).access.defaultAuthUrl, 'https://account.example.com/auth');
    res = runWizard(freshDir(), ['--lockdown-profile=gitops'], ANSWERS);
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /files: full \(the lockdown profile gitops refuses the portal a write of access\.defaultAuthUrl, oauth\.consentUrl, service\.account, service\.assets\.definitions: the settings go to this file\)/);
    res = runWizard(freshDir(), ['--lockdown-profile=dokku'], ANSWERS + FLOOR);
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /files: floor/, 'a profile that locks none of these settings leaves the floor');
    // An answer key next to --files that says the same is used, not reported as unused.
    res = runWizard(freshDir(), ['--files=full'], ANSWERS + 'files: full\n');
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /files: full/);
    assert.doesNotMatch(res.output, /keys no prompt asked for/);
    for (const [args, answers, expected] of [
      [['--files=floor'], ANSWERS + 'portal.mode: none\n', /--files=floor, but no administration portal is written/],
      [['--files=floor', '--lockdown-profile=gitops'], ANSWERS, /--files=floor, but the lockdown profile gitops refuses the portal a write of access\.defaultAuthUrl/],
      [['--files=floor'], ANSWERS + 'files: full\n', /--files=floor, but "files" \(PRYV_INIT_FILES\) is "full"/],
      [[], ANSWERS + 'portal.mode: none\nfiles: floor\n', /"files" \(PRYV_INIT_FILES\) is "floor", but no administration portal/],
      [['--files=all'], ANSWERS, /invalid value "all" for --files; expected floor or full/],
      [[], ANSWERS + 'files: everything\n', /invalid value "everything" for "files"/],
      [['--files'], ANSWERS, /--files needs a value: --files=<floor\|full>/]
    ]) {
      const dir = freshDir();
      res = runWizard(dir, args, answers);
      assert.strictEqual(res.status, 2, res.output);
      assert.match(res.output, expected);
      assert.ok(!fs.existsSync(path.join(dir, 'pryv-config.yml')), 'nothing written');
    }
  });

  it('[INWF5] an interactive run asks what the file holds, floor by default; --dry-run shows the answer key', () => {
    const env = {};
    for (const line of ANSWERS.split('\n')) {
      const m = /^([a-z.]+): (.*)$/.exec(line.trim());
      if (m) env['PRYV_INIT_' + m[1].toUpperCase().replace(/[.]/g, '_')] = m[2];
    }
    const res = runCli(configDir, ['--dry-run'], env, '\n'.repeat(80));
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /What should the config file hold\?\n {2}1\) floor\n {2}2\) full/);
    assert.match(res.output, /\(PRYV_INIT_FILES\)/);
    assert.match(res.output, /files: floor/);
  });

  it('[INWF7] a non-interactive run with no files answer writes the full file; files: floor (answer, env or a production profile) writes the floor', () => {
    const moved = (dir) => MOVED.filter((key) => leafPaths(readConfig(dir)).includes(key)).sort();
    // No files answer: the complete file, as before the floor existed.
    let res = runWizard(configDir, [], ANSWERS_NO_HFS);
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /files: full\n/);
    assert.doesNotMatch(res.output, /Continue in the portal/);
    assert.deepStrictEqual(moved(configDir), [...MOVED].sort());
    assert.strictEqual(readConfig(configDir).access.defaultAuthUrl, 'https://account.example.com/auth');
    // An empty answer is no answer.
    let dir = freshDir();
    res = runWizard(dir, [], ANSWERS_NO_HFS + "files: ''\n");
    assert.strictEqual(res.status, 0, res.output);
    assert.deepStrictEqual(moved(dir), [...MOVED].sort());
    // An explicit floor, from the answers file or the environment.
    dir = freshDir();
    res = runWizard(dir, [], ANSWERS_NO_HFS + FLOOR);
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /files: floor/);
    assert.deepStrictEqual(moved(dir), []);
    dir = freshDir();
    res = runWizard(dir, [], ANSWERS_NO_HFS, { PRYV_INIT_FILES: 'floor' });
    assert.strictEqual(res.status, 0, res.output);
    assert.deepStrictEqual(moved(dir), []);
    // An answers file shaped like a marketplace image's first boot (no portal.mode, no files): full.
    dir = freshDir();
    res = runWizard(dir, [], [
      'dnsless: true', "publicurl: 'https://pryv.example.com'", 'db.engine: sqlite', "service.name: 'Example'",
      'secrets.autogenerate: true', "authui.url: 'https://account.example.com'", 'tls.strategy: letsEncrypt',
      "le.email: ''", 'le.staging: false', 'hfs.enabled: false', 'email.enabled: false', ''
    ].join('\n'));
    assert.strictEqual(res.status, 0, res.output);
    assert.match(res.output, /files: full\n/);
    assert.doesNotMatch(res.output, /keys no prompt asked for/);
    const image = readConfig(dir);
    assert.ok(image.hostedSites?.admin, 'the portal entry is written');
    assert.strictEqual(image.access.defaultAuthUrl, 'https://account.example.com/auth');
    assert.strictEqual(image.oauth.consentUrl, 'https://account.example.com/oauth2-authorize');
    assert.strictEqual(image.service.account, 'https://account.example.com');
    // The production profiles say files: floor; --files=full wins over the profile; without a
    // portal the full file is imposed over the profile's value, without a refusal.
    for (const [profile, env] of [
      ['production-dnsless', { PRYV_INIT_PUBLICURL: 'https://pryv.example.com' }],
      ['production-subdomains', { PRYV_INIT_DNSDOMAIN: 'example.invalid', PRYV_INIT_PUBLICIP: '192.0.2.10' }]
    ]) {
      dir = freshDir();
      res = runCli(dir, ['--profile=' + profile, '--non-interactive'], env);
      assert.strictEqual(res.status, 0, profile + ': ' + res.output);
      assert.match(res.output, /files: floor/, profile);
      assert.strictEqual(readConfig(dir).access, undefined, profile);
      dir = freshDir();
      res = runCli(dir, ['--profile=' + profile, '--non-interactive', '--files=full'], env);
      assert.strictEqual(res.status, 0, profile + ': ' + res.output);
      assert.match(res.output, /files: full\n/, profile);
      assert.ok(readConfig(dir).access.defaultAuthUrl, profile);
      dir = freshDir();
      res = runCli(dir, ['--profile=' + profile, '--non-interactive'], { ...env, PRYV_INIT_PORTAL_MODE: 'none' });
      assert.strictEqual(res.status, 0, profile + ': ' + res.output);
      assert.match(res.output, /files: full \(no administration portal is written/, profile);
    }
  });
});

/** A TCP port free at the time of the call. */
async function freeTcpPort () {
  const net = await import('node:net');
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '0.0.0.0', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}
