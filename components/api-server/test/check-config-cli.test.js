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
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('child_process');
const cuid = require('cuid');

const CLI = path.resolve(__dirname, '../../../bin/check-config.js');
const REPO_ROOT = path.resolve(__dirname, '../../../');
// Each check runs in a child process, killed after CLI_TIMEOUT_MS. A check
// takes a second or two, but well over 30 s on a loaded machine (seen at a load
// average of 40). The tests have no mocha timeout of their own: spawnSync
// blocks, so mocha could only flag a slow test afterwards, and a test running
// several checks would be flagged before any check timed out. Each child's
// timeout bounds the test.
const CLI_TIMEOUT_MS = 90000;

function spawnCli (args, env) {
  const res = spawnSync('node', args, { cwd: REPO_ROOT, encoding: 'utf8', env, timeout: CLI_TIMEOUT_MS });
  if (res.error?.code === 'ETIMEDOUT') {
    res.stderr = (res.stderr || '') + `\n[test] bin/check-config.js killed after ${CLI_TIMEOUT_MS / 1000} s\n`;
  }
  return res;
}

// The test runner itself sets `a__b` config variables: keep only the ones a
// test passes. No NODE_ENV by default: boot (and check-config) would otherwise
// merge the matching config/<NODE_ENV>-config.yml (test-config.yml under
// mocha) under an override file.
function runCli (files, nodeEnv = null, extraEnv = {}) {
  const env = Object.assign({}, process.env);
  for (const k of Object.keys(env)) if (/^[^_].*__/.test(k)) delete env[k];
  Object.assign(env, extraEnv);
  if (nodeEnv == null) delete env.NODE_ENV; else env.NODE_ENV = nodeEnv;
  const res = spawnCli([CLI, ...files], env);
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

// The body is checked as an override file (named override-config.yml, as in
// the Docker image), the single-file case.
function runCheck (yamlBody, nodeEnv = null, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-config-' + cuid.slug()));
  const file = path.join(dir, 'override-config.yml');
  fs.writeFileSync(file, yamlBody);
  try {
    return runCli([file], nodeEnv, extraEnv);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Everything the other checks demand, so the only variable under test is the
// email-verification block.
const BASE_WITHOUT_PII_KEY = `
service:
  name: Test
  serial: "2026091501"
  home: https://example.com
  support: https://example.com/
  terms: https://example.com/terms
  eventTypes: https://example.com/event-types.json
auth:
  adminAccessKey: an-admin-key
  filesReadTokenSecret: a-files-secret
  keyRoot: a-test-key-root-0123456789abcdef
  passwordResetPageURL: https://app.example.com/reset-password
  trustedApps: '*@https://app.example.com'
storages:
  base:
    engine: sqlite
  series:
    engine: sqlite
dnsLess:
  isActive: true
  publicUrl: https://core.example.com/
access:
  defaultAuthUrl: https://app.example.com/auth
`;
// PII is hashed by default, so a complete config carries the pepper.
const PII_KEY = `
platform:
  piiHmacKey: WLthDQK7GoYZINg7uIeWN9eANnj2BSh4zEZmRPyR5y0=
`;
const BASE = BASE_WITHOUT_PII_KEY + PII_KEY;

describe('[CKCF] bin/check-config.js email verification', function () {
  this.timeout(0);

  it('[CKCF1] a config that never mentions verifyEmail passes with a warning about the page URL', () => {
    const res = runCheck(BASE);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout,
      /emailVerificationPageURL missing or unset: email verification is on by default/);
  });

  it('[CKCF2] a config that turns verifyEmail on without a page URL: the platform store must give it (a note), a problem on a core that ignores the store', () => {
    const fromStore = runCheck(BASE + `
services:
  email:
    sendVerifyEmail: true
`);
    assert.strictEqual(fromStore.status, 0, fromStore.stdout + fromStore.stderr);
    assert.match(fromStore.stdout, /auth\.emailVerificationPageURL: not in the files: must come from this core's boot cache or the platform store at boot/);
    const res = runCheck(BASE_WITHOUT_PII_KEY + PII_KEY + `  configStore:
    ignore: true
services:
  email:
    sendVerifyEmail: true
`);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr,
      /required when services\.email\.sendVerifyEmail is true/);
  });

  it('[CKLH1] a wildcard link host on a hosting domain is a problem', () => {
    const res = runCheck(BASE + `
services:
  email:
    templateLinkHosts: ['pryv.github.io', '*.github.io']
`);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /services\.email\.templateLinkHosts: "\*\.github\.io" is a wildcard on a domain where others get names/);
    assert.ok(!/"pryv\.github\.io"/.test(res.stderr), res.stderr);
  });

  it('[EMFL9] the former object form of services.email.enabled is a problem, with the boot message; in the environment too', () => {
    const res = runCheck(BASE + `
services:
  email:
    enabled:
      welcome: false
      resetPassword: true
`);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /services\.email\.enabled must be true or false\. The per-mail switches moved out of it/);
    assert.match(res.stderr, /Found in override-file \(From file: .*check-config-.*\.yml\):/);
    assert.match(res.stderr, /services\.email\.enabled\.welcome: false {2}-> {2}services\.email\.sendWelcome: false/);
    assert.match(res.stderr, /services\.email\.enabled\.resetPassword: true {2}-> {2}services\.email\.sendResetPassword: true/);
    // A higher `enabled: true` does not hide the object in a lower layer.
    const env = runCheck(BASE + `
services:
  email:
    enabled: true
`, null, { services__email__enabled__welcome: 'false' });
    assert.strictEqual(env.status, 1, env.stdout + env.stderr);
    assert.match(env.stderr, /Found in env:\n {2}services__email__enabled__welcome=false {2}-> {2}services__email__sendWelcome=false/);
    // The flat shape is clean.
    const flat = runCheck(BASE + `
services:
  email:
    enabled: true
    sendWelcome: false
`);
    assert.strictEqual(flat.status, 0, flat.stdout + flat.stderr);
    assert.doesNotMatch(flat.stdout + flat.stderr, /services\.email\.enabled must be/);
  });

  it('[CKCF3] a config that supplies the page URL is clean', () => {
    const res = runCheck(BASE.replace(
      '  passwordResetPageURL: https://app.example.com/reset-password',
      '  passwordResetPageURL: https://app.example.com/reset-password\n' +
      '  emailVerificationPageURL: https://app.example.com/verify-email'));
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    // (The key is named only in the list of lines the platform store may replace.)
    assert.ok(!/emailVerificationPageURL missing/.test(res.stdout),
      'no email-verification warning is expected: ' + res.stdout);
  });

  it('[CKCF4] an auth UI without service.account is reported; setting it clears it', () => {
    const without = runCheck(BASE);
    assert.strictEqual(without.status, 0, without.stdout + without.stderr);
    assert.match(without.stdout, /service\.account is not set/);
    const withAccount = runCheck(BASE.replace('  terms: https://example.com/terms',
      '  terms: https://example.com/terms\n  account: https://app.example.com'));
    assert.ok(!/service\.account is not set/.test(withAccount.stdout), withAccount.stdout);
  });

  it('[CKSB1] the lines of keys the platform store holds are told as the running core treats them, by name only', () => {
    const res = runCheck(BASE
      .replace('  keyRoot: a-test-key-root-0123456789abcdef', '  keyRoot: a-test-key-root-0123456789abcdef\n  passwordComplexityMinLength: 12')
      .replace('  defaultAuthUrl: https://app.example.com/auth', '  defaultAuthUrl: https://app.example.com/auth\n  logoHosts: [logos.example.com]') + `
logs:
  console:
    level: warn
hostedSites:
  admin:
    proxy: https://pryv.github.io/app-web-platform-portal/0.18.0/
services:
  email:
    from:
      name: Sender Name
`);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    const out = res.stdout;
    assert.match(out, /\d+ key\(s\) set here that the platform store holds too \(what a row does to each line on a running core: node bin\/platform-config\.js files-report\)/);
    assert.match(out, /a platform row replaces the line on every core that applies it \(the line is the fallback\): access\.defaultAuthUrl, access\.logoHosts, services\.email\.from\.name \(a row of this core too\)\n/);
    assert.match(out, /required at boot, a platform row replaces the line: keep it on the first core of a new platform \(no row yet\); removable once the row exists: auth\.passwordResetPageURL, auth\.trustedApps, service\.eventTypes, service\.home, service\.name, service\.support, service\.terms\n/);
    assert.match(out, /per core, a row of this core replaces the line: logs\.console\.level\n/);
    assert.match(out, /merged by name with the rows, hostedSites: a row adds sites of other names; a site of this line stays as written here \(a row site of the same name is not applied on this core\)\n/);
    assert.doesNotMatch(out, /adapterRoutes:/, 'not set here');
    assert.match(out, /this core's minimum \(a row applies here only when stricter\): auth\.passwordComplexityMinLength\n/);
    assert.doesNotMatch(out, /logos\.example\.com|: 12\b|Sender Name/, 'no value printed');
    assert.doesNotMatch(out, /service\.serial/, 'not a key of the platform store');
  });

  it('[CKSB2] a core that ignores the store or pins a key: the lines apply as written; an unset store setting is a warning there, a note elsewhere', () => {
    const noAuthUrl = BASE.replace(/^access:\n {2}defaultAuthUrl: .*\n/m, '');
    const fromStore = runCheck(noAuthUrl);
    assert.strictEqual(fromStore.status, 0, fromStore.stdout + fromStore.stderr);
    assert.match(fromStore.stdout, /\n {2}access\.defaultAuthUrl missing or unset .*\(Not set in the files: the platform store may hold it, set in the portal, Platform configuration; not read here\.\)/);
    assert.doesNotMatch(fromStore.stdout, /⚠ access\.defaultAuthUrl/);
    const ignored = runCheck(noAuthUrl + `  configStore:
    ignore: true
`);
    assert.strictEqual(ignored.status, 0, ignored.stdout + ignored.stderr);
    assert.match(ignored.stdout, /platform\.configStore\.ignore is true: this core reads no value from the platform store; the line\(s\) of keys it can hold apply as written: auth\.passwordResetPageURL, /);
    assert.match(ignored.stdout, /⚠ access\.defaultAuthUrl missing or unset/);
    assert.doesNotMatch(ignored.stdout, /Not set in the files: the platform store may hold it/);
    const pinned = runCheck(noAuthUrl + `  configStore:
    localOnly: [access.defaultAuthUrl, service.name]
`);
    assert.strictEqual(pinned.status, 0, pinned.stdout + pinned.stderr);
    assert.match(pinned.stdout, /pinned to the files \(platform\.configStore\.localOnly\): no row applies on this core: service\.name\n/);
    assert.match(pinned.stdout, /⚠ access\.defaultAuthUrl missing or unset/);
  });

  it('[CKCF5] services.mfa gets the boot check, merged over the shipped defaults', () => {
    const bad = runCheck(BASE + `
services:
  mfa:
    defaultMethod: push
`);
    assert.strictEqual(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stderr, /services\.mfa\.defaultMethod: defaultMethod "push" is not an active MFA method/);
    // A partial block is judged with the defaults filled in: no false problem.
    const legacyKey = runCheck(BASE + `
services:
  mfa:
    attempts:
      lockoutSeconds: 900
`);
    assert.strictEqual(legacyKey.status, 0, legacyKey.stdout + legacyKey.stderr);
    assert.match(legacyKey.stdout, /lockoutSeconds is no longer read/);
  });

  it('[CKCF8] account.autoDeletion gets the boot check, merged over the shipped defaults', () => {
    const bad = runCheck(BASE + `
account:
  autoDeletion:
    reminders:
      leadDays: [7, 30]
`);
    assert.strictEqual(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stderr, /account\.autoDeletion\.reminders\.leadDays: must be a non-empty list/);
    const untracked = runCheck(BASE + `
accessTracking:
  isActive: false
account:
  autoDeletion:
    inactivity:
      defaultDays: 365
`);
    assert.strictEqual(untracked.status, 1, untracked.stdout + untracked.stderr);
    assert.match(untracked.stderr, /account\.autoDeletion\.inactivity\.defaultDays: is set while accessTracking\.isActive is false/);
    // A preset on a config without mail passes, with a warning.
    const noMail = runCheck(BASE + `
account:
  autoDeletion:
    inactivity:
      defaultDays: 365
`);
    assert.strictEqual(noMail.status, 0, noMail.stdout + noMail.stderr);
    assert.match(noMail.stdout, /defaultDays' is set but mail is not configured/);
  });

  it('[PTRC4] audit.platformTrail.retentionDays gets the boot check: 0 is a problem, under a year a warning', () => {
    const zero = runCheck(BASE + `
audit:
  platformTrail:
    retentionDays: 0
`);
    assert.strictEqual(zero.status, 1, zero.stdout + zero.stderr);
    assert.match(zero.stderr, /audit\.platformTrail\.retentionDays must be null \(the trail is kept\) or a whole number of days from 30 to 36500/);
    const short = runCheck(BASE + `
audit:
  platformTrail:
    retentionDays: 90
`);
    assert.strictEqual(short.status, 0, short.stdout + short.stderr);
    assert.match(short.stdout, /retentionDays is 90: shorter than a year/);
  });

  it('[ATRC5] audit.accountTrails.retentionDays gets the boot check: 0 is a problem, under a year or with the chain off a warning', () => {
    const zero = runCheck(BASE + `
audit:
  accountTrails:
    retentionDays: 0
`);
    assert.strictEqual(zero.status, 1, zero.stdout + zero.stderr);
    assert.match(zero.stderr, /audit\.accountTrails\.retentionDays must be null \(the account trails are kept\) or a whole number of days from 30 to 36500/);
    const short = runCheck(BASE + `
audit:
  accountTrails:
    retentionDays: 90
`);
    assert.strictEqual(short.status, 0, short.stdout + short.stderr);
    assert.match(short.stdout, /audit\.accountTrails\.retentionDays is 90: shorter than a year/);
    const chainOff = runCheck(BASE + `
audit:
  chain:
    active: false
  accountTrails:
    retentionDays: 2190
`);
    assert.strictEqual(chainOff.status, 0, chainOff.stdout + chainOff.stderr);
    assert.match(chainOff.stdout, /audit\.accountTrails\.retentionDays is 2190 and audit\.chain\.active is false: nothing is removed from a trail that has a chain/);
  });

  it('[PTRC9] audit.platformTrail.pruneOnlyExported gets the boot check: not a boolean is a problem, on with no retention a warning', () => {
    const text = runCheck(BASE + `
audit:
  platformTrail:
    pruneOnlyExported: 'yes'
`);
    assert.strictEqual(text.status, 1, text.stdout + text.stderr);
    assert.match(text.stderr, /audit\.platformTrail\.pruneOnlyExported must be true or false/);
    const noRetention = runCheck(BASE + `
audit:
  platformTrail:
    pruneOnlyExported: true
`);
    assert.strictEqual(noRetention.status, 0, noRetention.stdout + noRetention.stderr);
    assert.match(noRetention.stdout, /pruneOnlyExported is true and audit\.platformTrail\.retentionDays is null: the daily pass removes nothing/);
  });

  it('[CKCF7] a plain services.email.enabled: true inherits sendVerifyEmail: a missing page URL is a warning, as at boot', () => {
    const res = runCheck(BASE + `
services:
  email:
    enabled: true
`);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /emailVerificationPageURL missing or unset: email verification is on by default/);
    assert.doesNotMatch(res.stdout + res.stderr, /required when services\.email\.sendVerifyEmail is true/);
  });

  it('[CKCF6] letsEncrypt.email is optional, but a placeholder in it is a problem', () => {
    const le = `
letsEncrypt:
  enabled: true
  atRestKey: c2VjcmV0LWtleS1mb3ItdGVzdHMtMzItYnl0ZXMtbG9uZw==
`;
    const noEmail = runCheck(BASE + le);
    assert.strictEqual(noEmail.status, 0, noEmail.stdout + noEmail.stderr);
    assert.doesNotMatch(noEmail.stdout + noEmail.stderr, /letsEncrypt\.email/);
    const placeholder = runCheck(BASE + le + "  email: 'REPLACE ME'\n");
    assert.strictEqual(placeholder.status, 1, placeholder.stdout + placeholder.stderr);
    assert.match(placeholder.stdout + placeholder.stderr, /letsEncrypt\.email holds a placeholder/);
  });

  it('[CKCFB] letsEncrypt.atRestKey gets the rule of the boot while Let\'s Encrypt is on: a published or a short value', () => {
    const le = (key) => `\nletsEncrypt:\n  enabled: true\n  atRestKey: '${key}'\n`;
    const published = runCheck(BASE + le('changeme'));
    assert.match(published.stdout + published.stderr, /letsEncrypt\.atRestKey /);
    assert.doesNotMatch(published.stdout + published.stderr, /letsEncrypt\.atRestKey missing/);
    const short = runCheck(BASE + le('abcdEFGH1234'));
    assert.match(short.stdout, /letsEncrypt\.atRestKey .*a production core refuses to boot with it/);
    const off = runCheck(BASE + le('changeme').replace('enabled: true', 'enabled: false'));
    assert.doesNotMatch(off.stdout + off.stderr, /atRestKey/);
    const own = runCheck(BASE + le('k3J9vQx2Lm8Pz4Rt6Wy1Ab5Cd7Ef0Gh2Ij4Kl6Mn8='));
    assert.strictEqual(own.status, 0, own.stdout + own.stderr);
    assert.doesNotMatch(own.stdout + own.stderr, /atRestKey/);
  });

  it('[ARKCC] letsEncrypt.atRestKeyPrevious: the former key during a rotation, base64 of 32 bytes, not the key in effect, held to the secret rule; the rows are not read here', () => {
    const KEY = Buffer.alloc(32, 0x3c).toString('base64');
    const FORMER = Buffer.alloc(32, 0x5a).toString('base64');
    const le = (previous) => `\nletsEncrypt:\n  enabled: true\n  atRestKey: '${KEY}'\n  atRestKeyPrevious: '${previous}'\n`;
    const ok = runCheck(BASE + le(FORMER));
    assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /letsEncrypt\.atRestKeyPrevious is set .*the certificate rows are not checked here; `node bin\/certificates\.js status`/);
    for (const [previous, expected] of [
      ['c2hvcnQ=', /letsEncrypt\.atRestKeyPrevious does not decode \(base64\) to 32 bytes/],
      [KEY, /letsEncrypt\.atRestKeyPrevious equals letsEncrypt\.atRestKey/],
      ['REPLACE ME', /letsEncrypt\.atRestKeyPrevious is a placeholder value/]
    ]) {
      const res = runCheck(BASE + le(previous));
      assert.strictEqual(res.status, 1, previous + ': ' + res.stdout + res.stderr);
      assert.match(res.stdout + res.stderr, expected);
      assert.ok(!(res.stdout + res.stderr).includes(FORMER), 'no value printed');
    }
    const unset = runCheck(BASE + le(''));
    assert.strictEqual(unset.status, 0, unset.stdout + unset.stderr);
    assert.doesNotMatch(unset.stdout + unset.stderr, /atRestKeyPrevious/);
  });
});

describe('[CKBL] bin/check-config.js base layer and trusted apps', function () {
  this.timeout(0);

  it('[CKBL1] says which base layer boot adds under the file', () => {
    const prod = runCheck(BASE, 'production');
    assert.strictEqual(prod.status, 0, prod.stdout + prod.stderr);
    assert.match(prod.stdout, /Base layer: NODE_ENV=production, so boot without --config adds config\/production-config\.yml/);
    const none = runCheck(BASE, null);
    assert.strictEqual(none.status, 0, none.stdout + none.stderr);
    assert.match(none.stdout, /Base layer: none/);
  });

  it('[CKBL2] in production a missing auth.trustedApps must come from the platform store (a note); a problem on a core that ignores the store', () => {
    const withoutApps = BASE.replace("  trustedApps: '*@https://app.example.com'\n", '');
    const fromStore = runCheck(withoutApps, 'production');
    assert.strictEqual(fromStore.status, 0, fromStore.stdout + fromStore.stderr);
    assert.match(fromStore.stdout, /auth\.trustedApps: not in the files: must come from this core's boot cache or the platform store at boot/);
    const res = runCheck(withoutApps + '  configStore:\n    ignore: true\n', 'production');
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /auth\.trustedApps missing or empty/);
    assert.match(res.stderr, /Base layer: NODE_ENV=production/);
  });

  it('[CKBL3] an auth.trustedApps entry with a misplaced wildcard is a problem', () => {
    const res = runCheck(BASE.replace("'*@https://app.example.com'", "'*@https://app.*.example.com'"), 'production');
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /auth\.trustedApps: .*only allowed as the whole first label/);
  });
});

describe('[CKPS] bin/check-config.js portal next to other hosted sites', function () {
  this.timeout(0);
  const WARNING = /portal\.site 'admin' shares this platform's origin with the hosted site\(s\) 'docs'/;
  const sites = (names) => 'hostedSites:\n' + names.map((n) => `  ${n}:\n    proxy: https://example.github.io/${n}/\n`).join('') + 'portal:\n  site: admin\n';

  it('[CKPS1] dnsLess: a warning names the other sites served on the portal\'s origin; none with the portal alone', () => {
    const shared = runCheck(BASE + sites(['admin', 'docs']));
    assert.strictEqual(shared.status, 0, shared.stdout + shared.stderr);
    assert.match(shared.stdout + shared.stderr, WARNING);
    const alone = runCheck(BASE + sites(['admin']));
    assert.strictEqual(alone.status, 0, alone.stdout + alone.stderr);
    assert.doesNotMatch(alone.stdout + alone.stderr, /shares this platform's origin/);
  });

  it('[CKPS3] a portal.url or an allowed portal origin over http is a warning, except on a loopback address', () => {
    const CLEAR = /portal origin http:\/\/portal\.example\.com .*uses http/;
    const external = runCheck(BASE + 'portal:\n  url: http://portal.example.com/console/\n');
    assert.strictEqual(external.status, 0, external.stdout + external.stderr);
    assert.match(external.stdout + external.stderr, CLEAR);
    const origin = runCheck(BASE + 'portal:\n  cors:\n    allowedOrigins: [http://portal.example.com]\n');
    assert.match(origin.stdout + origin.stderr, CLEAR);
    for (const quiet of ['https://portal.example.com/', 'http://127.0.0.1:5173/', 'http://portal.localhost:5173/']) {
      const res = runCheck(BASE + `portal:\n  url: ${quiet}\n`);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.doesNotMatch(res.stdout + res.stderr, /uses http: administrator sessions/, quiet);
    }
  });

  it('[CKPS4] hosted sites: one line says their names are not checked against the accounts here, that boot refuses a name an account holds, and how to check one', () => {
    const ADVICE = /Hosted site name\(s\) 'admin', 'docs': not checked against the accounts here \(no database\)\. A site name must not be the username of an account of the platform nor a core id: the core refuses to boot otherwise\. Check a name on a running core with GET \/reg\/<name>\/check_username/;
    const res = runCheck(BASE + sites(['admin', 'docs']));
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout + res.stderr, ADVICE);
    assert.strictEqual((res.stdout + res.stderr).match(/Hosted site name\(s\)/g).length, 1, 'one line');
    const none = runCheck(BASE);
    assert.strictEqual(none.status, 0, none.stdout + none.stderr);
    assert.doesNotMatch(none.stdout + none.stderr, /Hosted site name\(s\)/);
  });

  it('[CKPS2] DNS topology: each site has its own origin, no warning', () => {
    const dns = BASE.replace('  isActive: true\n', '  isActive: false\n') + 'dns:\n  domain: example.org\n' + sites(['admin', 'docs']);
    const res = runCheck(dns);
    assert.doesNotMatch(res.stdout + res.stderr, /shares this platform's origin/);
  });
});

describe('[CKSE] bin/check-config.js series engine with a SQLite base', function () {
  this.timeout(0);

  const PROBLEM = /storages\.series\.engine=postgresql requires storages\.base\.engine: postgresql/;
  const withoutSeries = BASE.replace('  series:\n    engine: sqlite\n', '');

  it('[CKSE1] PostgreSQL series on a SQLite base is a problem, also when the series engine is left to its default', () => {
    for (const body of [BASE.replace('  series:\n    engine: sqlite\n', '  series:\n    engine: postgresql\n'), withoutSeries]) {
      const res = runCheck(body);
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stderr, PROBLEM);
    }
  });

  it('[CKSE2] SQLite or InfluxDB series on a SQLite base, and PostgreSQL series on a PostgreSQL base, pass', () => {
    for (const engine of ['sqlite', 'influxdb']) {
      const res = runCheck(BASE.replace('  series:\n    engine: sqlite\n', `  series:\n    engine: ${engine}\n`));
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    }
    const pg = runCheck(withoutSeries.replace('    engine: sqlite\n', '    engine: postgresql\n  engines:\n    postgresql:\n' +
      '      host: localhost\n      port: 5432\n      database: pryv\n      user: pryv\n      password: a-db-password\n'));
    assert.strictEqual(pg.status, 0, pg.stdout + pg.stderr);
    assert.doesNotMatch(pg.stdout + pg.stderr, /storages\.series\.engine/);
  });
});

describe('[CKPK] bin/check-config.js platform.piiHmacKey', function () {
  this.timeout(0);

  it('[CKPK1] hashed PII (the default) without a key is a problem', () => {
    for (const body of [
      BASE_WITHOUT_PII_KEY,
      BASE_WITHOUT_PII_KEY + "\nplatform:\n  piiMode: hashed\n  piiHmacKey: 'REPLACE ME'\n"
    ]) {
      const res = runCheck(body, null);
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stdout + res.stderr, /platform\.piiHmacKey missing or unset/);
    }
  });

  it('[CKPK2] cleartext PII needs no key', () => {
    const res = runCheck(BASE_WITHOUT_PII_KEY + '\nplatform:\n  piiMode: cleartext\n', null);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.doesNotMatch(res.stdout + res.stderr, /piiHmacKey/);
  });

  it('[CKPK4] the public development/test pepper is flagged: a production core refuses it', () => {
    const res = runCheck(BASE, null);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout + res.stderr,
      /platform\.piiHmacKey is the public development\/test value: a production core refuses to boot with it/);
    const own = runCheck(BASE_WITHOUT_PII_KEY + '\nplatform:\n  piiHmacKey: ' +
      require('node:crypto').randomBytes(32).toString('base64') + '\n', null);
    assert.strictEqual(own.status, 0, own.stdout + own.stderr);
    assert.doesNotMatch(own.stdout + own.stderr, /piiHmacKey/);
  });

  it('[CKPK5] the published development admin key and files-read secret are flagged: a production core refuses them', () => {
    const res = runCheck(BASE
      .replace('adminAccessKey: an-admin-key', 'adminAccessKey: dev-only-admin-access-key')
      .replace('filesReadTokenSecret: a-files-secret', 'filesReadTokenSecret: dev-only-files-read-token-secret'), null);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    for (const key of ['adminAccessKey', 'filesReadTokenSecret']) {
      assert.match(res.stdout + res.stderr,
        new RegExp(`auth\\.${key} is the public development/test value: a production core refuses to boot with it`));
    }
  });

  it('[CKML1] services.email.mergeLanguage: an unknown value is a problem; mandrill without it is a warning', () => {
    const mandrill = (extra) => BASE + `
services:
  email:
    method: mandrill
    url: https://mandrillapp.example.com/api/1.0/messages/send-template.json
    key: a-mandrill-key-0123456789
${extra}`;
    const bad = runCheck(mandrill('    mergeLanguage: mustache\n'), null);
    assert.strictEqual(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stderr, /services\.email\.mergeLanguage must be 'handlebars' or 'mailchimp'/);
    const unset = runCheck(mandrill(''), null);
    assert.strictEqual(unset.status, 0, unset.stdout + unset.stderr);
    assert.match(unset.stdout, /services\.email\.mergeLanguage is not set \(method mandrill\)/);
    const set = runCheck(mandrill('    mergeLanguage: handlebars\n'), null);
    assert.strictEqual(set.status, 0, set.stdout + set.stderr);
    assert.doesNotMatch(set.stdout + set.stderr, /mergeLanguage/);
  });

  it('[CKPK3] the development base layer supplies the key', () => {
    const res = runCheck(BASE_WITHOUT_PII_KEY, 'development');
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.doesNotMatch(res.stdout + res.stderr, /platform\.piiHmacKey missing/);
  });
});

describe('[CKRQ] bin/check-config.js rqlite url', function () {
  this.timeout(0);

  function withRqlite (block) {
    return BASE.replace('    engine: sqlite\n', '    engine: sqlite\n  engines:\n    rqlite:\n' + block);
  }
  const WARNING = /storages\.engines\.rqlite\.url="http:\/\/10\.0\.0\.5:4101" is not a loopback address.*Use http:\/\/127\.0\.0\.1:4101/;

  it('[CKRQ1] a non-loopback url warns and recommends 127.0.0.1 with the same port', () => {
    const res = runCheck(withRqlite('      url: http://10.0.0.5:4101\n'));
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, WARNING);
  });

  it('[CKRQ2] a loopback url, an explicit httpBindAddr or an external rqlite does not warn', () => {
    for (const block of [
      '      url: http://127.0.0.1:4101\n',
      '      url: http://localhost:4101\n',
      '      url: http://10.0.0.5:4101\n      httpBindAddr: 10.0.0.5\n',
      '      url: http://10.0.0.5:4101\n      external: true\n'
    ]) {
      const res = runCheck(withRqlite(block));
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.doesNotMatch(res.stdout, /rqlite\.url=/, block);
    }
  });
});

describe('[CKRF] bin/check-config.js Raft TLS on a multi-core node', function () {
  this.timeout(0);

  const MULTI_CORE = BASE + 'core:\n  ip: 203.0.113.7\n';
  function withRqlite (yamlBody, block) {
    return yamlBody.replace('    engine: sqlite\n', '    engine: sqlite\n  engines:\n    rqlite:\n' + block);
  }
  const REFUSAL = /multi-core node \(core\.ip is set\) without Raft TLS.*refuses to start.*init-ca-holder/;

  it('[CKRF1] core.ip without storages.engines.rqlite.tls is a problem (exit 1)', () => {
    const res = runCheck(MULTI_CORE);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /problem\(s\):/);
    assert.match(res.stderr, REFUSAL);
  });

  it('[CKRF2] single-core, tls set, an external rqlite or the PostgreSQL platform engine pass', () => {
    const tlsBlock = '      tls:\n        caFile: /tls/ca.crt\n        certFile: /tls/node.crt\n        keyFile: /tls/node.key\n';
    for (const body of [
      BASE,
      withRqlite(MULTI_CORE, tlsBlock),
      withRqlite(MULTI_CORE, '      external: true\n')
    ]) {
      const res = runCheck(body);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.doesNotMatch(res.stdout + res.stderr, /Raft TLS/);
    }
    // The PostgreSQL platform engine runs no rqlited (it has other requirements: full PG mode).
    const pgPlatform = MULTI_CORE.replace('  base:\n    engine: sqlite\n  series:\n    engine: sqlite\n',
      '  base:\n    engine: postgresql\n  series:\n    engine: postgresql\n  platform:\n    engine: postgresql\n');
    assert.notStrictEqual(pgPlatform, MULTI_CORE);
    const res = runCheck(pgPlatform);
    assert.doesNotMatch(res.stdout + res.stderr, /Raft TLS/);
  });
});

describe('[CKNC] bin/check-config.js the node certificate (Raft TLS)', function () {
  this.timeout(0);

  const { execFileSync } = require('node:child_process');
  const { ClusterCA, NodeKey } = require('business/src/bootstrap/index.ts');
  function withTls (dir, extra = '') {
    return BASE.replace('    engine: sqlite\n', '    engine: sqlite\n  engines:\n    rqlite:\n      tls:\n' +
      `        caFile: ${dir}/ca.crt\n        certFile: ${dir}/node.crt\n        keyFile: ${dir}/node.key\n${extra}`);
  }

  it('[CKNC1] a certificate under 7 days: a warning; an expired one, or a key that is not the certificate\'s (a cut renewal), a problem', function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cknc-'));
    try {
      const ca = new ClusterCA({ dir: path.join(dir, 'ca') });
      ca.ensure();
      const k = NodeKey.createKeyAndRequest({ coreId: 'core-b' });
      fs.writeFileSync(path.join(dir, 'ca.crt'), ca.getCACertPem());
      fs.writeFileSync(path.join(dir, 'node.key'), k.keyPem);
      fs.writeFileSync(path.join(dir, 'node.crt'), ca.signCsr({ csrPem: k.csrPem, coreId: 'core-b', days: 30 }).certPem);
      let res = runCheck(withTls(dir));
      assert.doesNotMatch(res.stdout + res.stderr, /node certificate/, 'fresh: nothing said');
      fs.writeFileSync(path.join(dir, 'node.crt'), ca.signCsr({ csrPem: k.csrPem, coreId: 'core-b', days: 1 }).certPem);
      res = runCheck(withTls(dir));
      assert.match(res.stdout, /storages\.engines\.rqlite\.tls: the node certificate \(Raft TLS\) expires on .* \(0 day\(s\) left\) and was not renewed/);
      // Expired (openssl 3.4 and later set the dates).
      fs.writeFileSync(path.join(dir, 'r.csr'), k.csrPem);
      fs.writeFileSync(path.join(dir, 'e.ext'), 'subjectAltName = DNS:core-b\n');
      let expired = true;
      try {
        execFileSync('openssl', ['x509', '-req', '-in', path.join(dir, 'r.csr'), '-CA', ca.caCertPath, '-CAkey', ca.caKeyPath, '-set_serial', '9',
          '-not_before', '20200101000000Z', '-not_after', '20200102000000Z', '-extfile', path.join(dir, 'e.ext'), '-out', path.join(dir, 'node.crt')], { stdio: 'ignore' });
      } catch { expired = false; }
      if (expired) {
        res = runCheck(withTls(dir));
        assert.equal(res.status, 1, res.stdout + res.stderr);
        assert.match(res.stderr, /the node certificate \(Raft TLS\) expired on 2020-01-02.*reissue-cert/);
      }
      // A key of another generation, the renewed certificate beside it.
      fs.writeFileSync(path.join(dir, 'node.crt'), ca.signCsr({ csrPem: k.csrPem, coreId: 'core-b', days: 30 }).certPem);
      fs.writeFileSync(path.join(dir, 'node.key'), NodeKey.createKeyAndRequest({ coreId: 'core-b' }).keyPem);
      fs.writeFileSync(path.join(dir, 'node.crt.next'), 'x');
      res = runCheck(withTls(dir));
      assert.equal(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stderr, /node\.key is not the key of .*node\.crt \(a renewal was cut while installing/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('[CKDS] bin/check-config.js service URLs without a public URL to derive them from', function () {
  this.timeout(0);

  const REFUSAL = /service\.api, service\.register and service\.access are not set and cannot be derived: this core has no public URL/;
  const NO_PUBLIC_URL = BASE.replace('  publicUrl: https://core.example.com/\n', '');

  it('[CKDS1] no public URL and no service URLs is a problem, as at boot; service URLs, serviceInfoUrl or a URL to derive from clear it', () => {
    assert.notStrictEqual(NO_PUBLIC_URL, BASE);
    let res = runCheck(NO_PUBLIC_URL);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, REFUSAL);
    // dns.domain with dnsLess active and no URL: nothing is derived either.
    res = runCheck(NO_PUBLIC_URL + 'dns:\n  domain: example.com\n');
    assert.match(res.stderr, REFUSAL);
    const withServiceUrls = NO_PUBLIC_URL.replace('  name: Test\n', '  name: Test\n  api: https://core.example.com/{username}/\n' +
      '  register: https://core.example.com/reg/\n  access: https://core.example.com/reg/access/\n');
    assert.notStrictEqual(withServiceUrls, NO_PUBLIC_URL);
    for (const body of [
      BASE,
      withServiceUrls,
      NO_PUBLIC_URL + 'serviceInfoUrl: https://reg.example.com/service/info\n',
      // A multi-core core with per-user subdomains: core.url derived from core.id and dns.domain.
      NO_PUBLIC_URL.replace('  isActive: true\n', '  isActive: false\n') + 'dns:\n  domain: example.com\n'
    ]) {
      res = runCheck(body);
      assert.doesNotMatch(res.stdout + res.stderr, REFUSAL, body);
    }
  });
});

describe('[CKJA] bin/check-config.js rqlite join addresses', function () {
  this.timeout(0);

  const TLS = '      tls:\n        caFile: /tls/ca.crt\n        certFile: /tls/node.crt\n        keyFile: /tls/node.key\n';
  const JOIN = '      joinAddresses:\n        - 10.0.0.5:4002\n';
  function withRqlite (yamlBody, block) {
    return yamlBody.replace('    engine: sqlite\n', '    engine: sqlite\n  engines:\n    rqlite:\n' + block);
  }
  const REFUSAL = /storages\.engines\.rqlite\.joinAddresses is set but core\.ip is not: a core that joins the platform's cluster needs core\.ip/;

  it('[CKJA1] join addresses without core.ip are a problem, as at rqlite\'s start; with core.ip, or an external rqlite, they are not', () => {
    let res = runCheck(withRqlite(BASE, JOIN));
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, REFUSAL);
    res = runCheck(withRqlite(BASE + 'core:\n  ip: 203.0.113.7\n', TLS + JOIN));
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.doesNotMatch(res.stdout + res.stderr, /joinAddresses/);
    res = runCheck(withRqlite(BASE, JOIN + '      external: true\n'));
    assert.doesNotMatch(res.stdout + res.stderr, REFUSAL);
  });

  it('[CKJA2] a malformed list is a problem with the words of rqlite\'s start; with an external rqlite it is not checked', () => {
    const CORE_IP = BASE + 'core:\n  ip: 203.0.113.7\n';
    let res = runCheck(withRqlite(CORE_IP, TLS + '      joinAddresses:\n        - http://10.0.0.5:4002\n'));
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /storages\.engines\.rqlite\.joinAddresses: "http:\/\/10\.0\.0\.5:4002" is not a Raft address \(host:port, an IPv6 host in brackets\)/);
    res = runCheck(withRqlite(CORE_IP, TLS + '      joinAddresses:\n        a: 1\n'));
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /storages\.engines\.rqlite\.joinAddresses must be a list of Raft addresses \(host:port\), or null/);
    res = runCheck(withRqlite(CORE_IP, TLS + '      joinAddresses:\n        - 10.0.0.5:99999\n      external: true\n'));
    assert.doesNotMatch(res.stdout + res.stderr, /is not a Raft address/);
  });
});

describe('[RQAUC] bin/check-config.js rqlite HTTP API credentials', function () {
  this.timeout(0);

  const TLS = '      tls:\n        caFile: /tls/ca.crt\n        certFile: /tls/node.crt\n        keyFile: /tls/node.key\n';
  const PASSWORD = 'a-long-random-rqlite-password-0123456789';
  function withRqlite (yamlBody, block) {
    return yamlBody.replace('    engine: sqlite\n', '    engine: sqlite\n  engines:\n    rqlite:\n' + block);
  }
  const ROLLOUT = /this multi-core core requires the rqlite credentials; during a rollout, every core must send them .*Nothing to do once the rollout is done\./;
  const FIRST_PHASE = /auth\.enforce is false: first phase of the rollout.*remove the line once every core of the platform has the password/;

  it('[RQAUC1] a multi-core node that requires the credentials is warned about the rollout order; a single core is not', () => {
    const multi = withRqlite(BASE + 'core:\n  ip: 203.0.113.7\n', TLS + `      auth:\n        password: ${PASSWORD}\n`);
    let res = runCheck(multi);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, ROLLOUT);
    assert.doesNotMatch(res.stdout + res.stderr, new RegExp(PASSWORD), 'the password is never printed');
    res = runCheck(withRqlite(BASE, `      auth:\n        password: ${PASSWORD}\n`));
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.doesNotMatch(res.stdout, ROLLOUT);
    assert.doesNotMatch(res.stdout, /rqlite\.auth/);
  });

  it('[RQNT1] the enforced-credentials reminder is a note, not a warning, and adds no warning', () => {
    const multi = withRqlite(BASE + 'core:\n  ip: 203.0.113.7\n', TLS + `      auth:\n        password: ${PASSWORD}\n`);
    const res = runCheck(multi);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, ROLLOUT);
    assert.doesNotMatch(res.stdout, /⚠ .*requires the rqlite credentials/);
    const counted = /(\d+) warning\(s\):/.exec(res.stdout);
    const others = (res.stdout.match(/⚠/g) || []).length;
    assert.strictEqual(counted == null ? 0 : Number(counted[1]), others);
    const off = runCheck(withRqlite(BASE + 'core:\n  ip: 203.0.113.7\n', TLS + `      auth:\n        password: ${PASSWORD}\n        enforce: false\n`));
    assert.match(off.stdout, /⚠ storages\.engines\.rqlite\.auth\.enforce is false/);
    assert.doesNotMatch(off.stdout, ROLLOUT);
  });

  it('[RQAUC2] enforce: false is the first phase of the rollout (warning)', () => {
    const res = runCheck(withRqlite(BASE + 'core:\n  ip: 203.0.113.7\n', TLS + `      auth:\n        password: ${PASSWORD}\n        enforce: false\n`));
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, FIRST_PHASE);
    assert.doesNotMatch(res.stdout, ROLLOUT);
  });

  it('[RQAUC3] a password with the PostgreSQL platform engine is not used (warning)', () => {
    const pgPlatform = BASE.replace('  base:\n    engine: sqlite\n  series:\n    engine: sqlite\n',
      '  base:\n    engine: postgresql\n  series:\n    engine: postgresql\n  platform:\n    engine: postgresql\n  engines:\n    rqlite:\n' +
      `      auth:\n        password: ${PASSWORD}\n`);
    assert.notStrictEqual(pgPlatform, BASE);
    const res = runCheck(pgPlatform);
    assert.match(res.stdout + res.stderr, /storages\.engines\.rqlite\.auth\.password is set but storages\.platform\.engine is "postgresql".*not used/);
  });

  it('[RQAUC4] a placeholder password, a bad username or enforce value is a problem (exit 1)', () => {
    for (const [block, expected] of [
      ['        password: REPLACE ME\n', /storages\.engines\.rqlite\.auth\.password is a placeholder value/],
      [`        password: ${PASSWORD}\n        username: "bad:name"\n`, /storages\.engines\.rqlite\.auth\.username must match/],
      [`        password: ${PASSWORD}\n        enforce: maybe\n`, /storages\.engines\.rqlite\.auth\.enforce must be true or false/]
    ]) {
      const res = runCheck(withRqlite(BASE, '      auth:\n' + block));
      assert.strictEqual(res.status, 1, block + res.stdout + res.stderr);
      assert.match(res.stderr, expected);
    }
  });

  it('[RQAUC5] a secret written in the wrong place is reported by its kind, never printed', () => {
    const misplaced = runCheck(withRqlite(BASE, `      auth: ${PASSWORD}\n`));
    assert.strictEqual(misplaced.status, 1, misplaced.stdout + misplaced.stderr);
    assert.match(misplaced.stderr, /storages\.engines\.rqlite\.auth must be an object with a password \(got a string\)/);
    assert.doesNotMatch(misplaced.stdout + misplaced.stderr, new RegExp(PASSWORD));
    const badUser = runCheck(withRqlite(BASE, `      auth:\n        password: ${PASSWORD}\n        username: "${PASSWORD}:x"\n`));
    assert.strictEqual(badUser.status, 1, badUser.stdout + badUser.stderr);
    assert.doesNotMatch(badUser.stdout + badUser.stderr, new RegExp(PASSWORD));
    const swapped = runCheck(BASE + `cluster:\n  peerAuth: ${PASSWORD}\n`);
    assert.strictEqual(swapped.status, 1, swapped.stdout + swapped.stderr);
    assert.match(swapped.stderr, /cluster\.peerAuth must be one of adminKey, signed, signed-only \(got a string\)/);
    assert.doesNotMatch(swapped.stdout + swapped.stderr, new RegExp(PASSWORD));
  });

  it('[RQAUC6] credentials sent over plain http to another host are warned; https, loopback or no password are not', () => {
    const CLEAR = /storages\.engines\.rqlite\.url \(10\.0\.0\.7:4001\) is plain http to a host that is not this machine/;
    for (const extra of ['', '      external: true\n']) {
      const res = runCheck(withRqlite(BASE, `      url: http://10.0.0.7:4001\n${extra}      auth:\n        password: ${PASSWORD}\n`));
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stdout, CLEAR, extra);
      assert.doesNotMatch(res.stdout + res.stderr, new RegExp(PASSWORD));
    }
    for (const block of [
      `      url: https://10.0.0.7:4001\n      auth:\n        password: ${PASSWORD}\n`,
      `      url: http://127.0.0.1:4001\n      auth:\n        password: ${PASSWORD}\n`,
      '      url: http://10.0.0.7:4001\n'
    ]) {
      const res = runCheck(withRqlite(BASE, block));
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.doesNotMatch(res.stdout, /plain http to a host/, block);
    }
  });

  it('[CKRC1] an rqlite platform database without a password is warned; a password or the PostgreSQL platform engine is not', () => {
    const MISSING = /storages\.engines\.rqlite\.auth\.password is not set: the HTTP API of the platform database \(rqlite\) takes calls without credentials/;
    for (const config of [BASE, withRqlite(BASE, '      external: true\n')]) {
      const res = runCheck(config);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stdout, MISSING);
    }
    const withPassword = runCheck(withRqlite(BASE, `      auth:\n        password: ${PASSWORD}\n`));
    assert.strictEqual(withPassword.status, 0, withPassword.stdout + withPassword.stderr);
    assert.doesNotMatch(withPassword.stdout, MISSING);
    const pgPlatform = runCheck(BASE.replace('  base:\n    engine: sqlite\n  series:\n    engine: sqlite\n',
      '  base:\n    engine: postgresql\n  series:\n    engine: postgresql\n  platform:\n    engine: postgresql\n'));
    assert.doesNotMatch(pgPlatform.stdout + pgPlatform.stderr, MISSING);
  });

  it('[CKRC2] a multi-core node still sending the admin key to other cores is warned; a single core or signed calls are not', () => {
    const ADMIN_KEY_SENT = /core-to-core calls authenticate with the admin key \(cluster\.peerAuth: adminKey, the default\)/;
    const multi = BASE.replace('dnsLess:\n  isActive: true\n  publicUrl: https://core.example.com/\n',
      'dnsLess:\n  isActive: false\ndns:\n  domain: example.com\ncore:\n  id: core-a\n  ip: 203.0.113.7\n');
    assert.notStrictEqual(multi, BASE);
    const sent = runCheck(withRqlite(multi, TLS));
    assert.match(sent.stdout + sent.stderr, ADMIN_KEY_SENT);
    const signed = runCheck(withRqlite(multi, TLS) + 'cluster:\n  peerKey: Zp8tQm3vR6wYk2Ls9dFh4Jn7Bc1Xe5Ga0Ui\n  peerAuth: signed-only\n');
    assert.doesNotMatch(signed.stdout + signed.stderr, ADMIN_KEY_SENT);
    const single = runCheck(BASE);
    assert.doesNotMatch(single.stdout + single.stderr, ADMIN_KEY_SENT);
  });
});

describe('[CCIA] bin/check-config.js integrity.algorithm', function () {
  this.timeout(0);

  it('[CKPA1] cluster.peerAuth: a signing mode without cluster.peerKey, a key equal to the admin key, an unknown mode or a placeholder key are problems; a key with signed-only passes', () => {
    const cluster = (lines) => BASE + 'cluster:\n' + lines.map((l) => '  ' + l + '\n').join('');
    const missing = runCheck(cluster(['peerAuth: signed']));
    assert.strictEqual(missing.status, 1, missing.stdout + missing.stderr);
    assert.match(missing.stdout + missing.stderr, /cluster.peerAuth is "signed" but cluster.peerKey is not set/);
    const same = runCheck(cluster(['peerKey: an-admin-key', 'peerAuth: signed']));
    assert.strictEqual(same.status, 1, same.stdout + same.stderr);
    assert.match(same.stdout + same.stderr, /cluster.peerKey must differ from auth.adminAccessKey/);
    const unknown = runCheck(cluster(['peerAuth: signedOnly']));
    assert.strictEqual(unknown.status, 1, unknown.stdout + unknown.stderr);
    assert.match(unknown.stdout + unknown.stderr, /cluster.peerAuth must be one of adminKey, signed, signed-only/);
    const placeholder = runCheck(cluster(['peerKey: REPLACE_ME']));
    assert.strictEqual(placeholder.status, 1, placeholder.stdout + placeholder.stderr);
    assert.match(placeholder.stdout + placeholder.stderr, /cluster.peerKey is a placeholder value/);
    const ok = runCheck(cluster(['peerKey: Zp8tQm3vR6wYk2Ls9dFh4Jn7Bc1Xe5Ga0Ui', 'peerAuth: signed-only']));
    assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
    assert.doesNotMatch(ok.stdout, /peerKey|peerAuth/);
  });

  it('[CCIA1] md5 and sha1 are problems; sha512 and the default pass', () => {
    for (const algorithm of ['md5', 'sha1']) {
      const res = runCheck(BASE + `
integrity:
  algorithm: ${algorithm}
`);
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stderr, new RegExp('integrity\\.algorithm \'' + algorithm + '\' is not supported'));
    }
    const strong = runCheck(BASE + '\nintegrity:\n  algorithm: sha512\n');
    assert.strictEqual(strong.status, 0, strong.stdout + strong.stderr);
    const absent = runCheck(BASE);
    assert.strictEqual(absent.status, 0, absent.stdout + absent.stderr);
  });
});

describe('[CKSS] bin/check-config.js custom system streams', function () {
  this.timeout(0);

  it('[ESOT3] an "other" custom system stream is a problem; account streams and an empty "other" list pass', () => {
    const other = runCheck(BASE + `
custom:
  systemStreams:
    other:
      - id: my-stream
        type: string/pryv
`);
    assert.strictEqual(other.status, 1, other.stdout + other.stderr);
    assert.match(other.stderr, /custom\.systemStreams\.other is not supported/);
    const account = runCheck(BASE + `
custom:
  systemStreams:
    account:
      - id: phone
        type: string/pryv
    other: []
`);
    assert.strictEqual(account.status, 0, account.stdout + account.stderr);
    const invalid = runCheck(BASE + `
custom:
  systemStreams:
    account:
      - id: bad-type
        type: hellow
`);
    assert.strictEqual(invalid.status, 1, invalid.stdout + invalid.stderr);
    assert.match(invalid.stderr, /invalid custom system stream/);
  });
});

describe('[CKEV] bin/check-config.js keys supplied by environment variables', function () {
  this.timeout(0);
  const OWN_KEY = 'k3J9vQx2Lm8Pz4Rt6Wy1Ab5Cd7Ef0Gh2Ij4Kl6Mn8=';

  it('[CKEV1] a required key set as `a__b` in the environment is not reported missing', () => {
    const fileOnly = runCheck(BASE_WITHOUT_PII_KEY, null);
    assert.strictEqual(fileOnly.status, 1, fileOnly.stdout + fileOnly.stderr);
    assert.match(fileOnly.stderr, /platform\.piiHmacKey missing or unset/);

    const res = runCheck(BASE_WITHOUT_PII_KEY.replace('  base:\n    engine: sqlite\n', ''), null,
      { platform__piiHmacKey: OWN_KEY, storages__base__engine: 'sqlite' });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Environment: 2 variable\(s\) merged under this file/);
    assert.match(res.stdout, /platform__piiHmacKey, storages__base__engine/);
    assert.doesNotMatch(res.stdout, new RegExp(OWN_KEY), 'values are never printed');
  });

  it('[CKEV2] the file wins over the environment, as at boot; parsed values (booleans) apply', () => {
    const res = runCheck(BASE, null, { platform__piiHmacKey: 'REPLACE ME' });
    assert.doesNotMatch(res.stdout + res.stderr, /piiHmacKey missing or unset/);

    const dnsOff = runCheck(BASE, null, { dnsLess__isActive: 'false' });
    assert.strictEqual(dnsOff.status, 0, 'the file sets dnsLess.isActive: true: ' + dnsOff.stdout + dnsOff.stderr);
    const noDns = runCheck(BASE.replace('  isActive: true\n', ''), null, { dnsLess__isActive: 'false' });
    assert.strictEqual(noDns.status, 1, noDns.stdout + noDns.stderr);
    assert.match(noDns.stderr, /Neither dnsLess\.isActive nor dns\.active is true/);
  });
});

describe('[CKBS] bin/check-config.js on a core joined with --bootstrap', function () {
  this.timeout(0);

  it('[CKBS1] keys in bootstrap-config.yml next to the file count, as at boot; the file still wins', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-config-bs-'));
    try {
      const file = path.join(dir, 'override-config.yml');
      fs.writeFileSync(file, BASE_WITHOUT_PII_KEY);
      const run = () => {
        const env = Object.assign({}, process.env);
        for (const k of Object.keys(env)) if (/^[^_].*__/.test(k)) delete env[k];
        delete env.NODE_ENV;
        return spawnCli([CLI, file], env);
      };
      assert.strictEqual(run().status, 1, 'no key anywhere');
      fs.writeFileSync(path.join(dir, 'bootstrap-config.yml'), 'platform:\n  piiHmacKey: k3J9vQx2Lm8Pz4Rt6Wy1Ab5Cd7Ef0Gh2Ij4Kl6Mn8=\n');
      const res = run();
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stdout, /Bootstrap layer: .*bootstrap-config\.yml/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('[CKOC] bin/check-config.js oauth.consentUrl', function () {
  this.timeout(0);

  it('[OPUC3] a per-user entry in the metadata-document template passes; one with the placeholder elsewhere is a problem', () => {
    const block = (audience) => BASE + `
oauth:
  clientMetadataDocuments:
    mode: allowList
    allowedHosts: [client.example]
    client:
      scope: read/a
      allowedAudiences: ['${audience}']
`;
    const ok = runCheck(block('https://{username}.example.com/adapter/calendar/api'));
    assert.doesNotMatch(ok.stdout + ok.stderr, /allowedAudiences/, ok.stdout + ok.stderr);
    const bad = runCheck(block('https://example.com/{username}/adapter/calendar/api'));
    assert.strictEqual(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stderr, /allowedAudiences: "https:\/\/example\.com\/\{username\}\/adapter\/calendar\/api" is not a valid per-user audience/);
  });

  it('[CKOC1] a config without oauth.consentUrl passes, the missing page reported; setting it clears the report', () => {
    const without = runCheck(BASE);
    assert.strictEqual(without.status, 0, without.stdout + without.stderr);
    assert.match(without.stdout, /oauth\.consentUrl is not set: GET \/oauth2\/authorize answers 500/);
    const empty = runCheck(BASE + `
oauth:
  consentUrl: ''
`);
    assert.strictEqual(empty.status, 0, empty.stdout + empty.stderr);
    assert.match(empty.stdout, /oauth\.consentUrl is not set/);
    const withUrl = runCheck(BASE + `
oauth:
  consentUrl: https://app.example.com/oauth2-authorize
  stateKey: k3yV4lue-a1B2c3D4e5a1B2c3D4e5a1B2c3D4e5
`);
    assert.strictEqual(withUrl.status, 0, withUrl.stdout + withUrl.stderr);
    assert.ok(!/oauth\.consentUrl is not set/.test(withUrl.stdout), withUrl.stdout);
  });

  it('[CKOC2] oauth.stateKey: unset or empty with a consent page is a problem, without one it is silent; a placeholder is a problem; a random value is clean', () => {
    const oauth = (stateKey, consentUrl = 'https://app.example.com/oauth2-authorize') => BASE + `
oauth:
  consentUrl: '${consentUrl}'
` + (stateKey == null ? '' : `  stateKey: '${stateKey}'\n`);
    for (const stateKey of [null, '']) {
      const unset = runCheck(oauth(stateKey));
      assert.strictEqual(unset.status, 1, unset.stdout + unset.stderr);
      assert.match(unset.stderr, /oauth\.stateKey is required/);
    }
    const noConsent = runCheck(oauth(null, ''));
    assert.strictEqual(noConsent.status, 0, noConsent.stdout + noConsent.stderr);
    assert.doesNotMatch(noConsent.stdout + noConsent.stderr, /oauth\.stateKey/);
    for (const placeholder of ['REPLACE_ME', '$' + '{OAUTH_STATE_KEY}', 'changeme']) {
      const res = runCheck(oauth(placeholder));
      assert.strictEqual(res.status, 1, placeholder + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /oauth\.stateKey/, placeholder);
    }
    const good = runCheck(oauth('k3yV4lue-' + 'a1B2c3D4e5'.repeat(4)));
    assert.strictEqual(good.status, 0, good.stdout + good.stderr);
    assert.doesNotMatch(good.stdout, /oauth\.stateKey/);
  });
});

describe('[CKOI] bin/check-config.js oauth.issuer host on a platform with the embedded DNS', function () {
  this.timeout(0);

  // A member of a DNS platform (dns.domain, dnsLess off): its only other note
  // is the "no DNS of its own" warning.
  const DNS_MEMBER = BASE.replace('dnsLess:\n  isActive: true\n  publicUrl: https://core.example.com/\n',
    'dnsLess:\n  isActive: false\ndns:\n  active: false\n  domain: example.org\ncore:\n  id: core-b\n');
  const withIssuer = (issuer, extra = '') => DNS_MEMBER + `
oauth:
  issuer: ${issuer}
` + extra;
  const OUTSIDE = /oauth\.issuer names auth\.other\.net, outside dns\.domain \(example\.org\), while this core terminates TLS itself/;
  const NO_RESOLVE = /oauth\.issuer names auth-eu\.example\.org under dns\.domain, but nothing in this configuration makes that name resolve/;

  it('[CKOI1] outside dns.domain on a core that terminates TLS is a warning; behind a proxy it is silent', () => {
    assert.notStrictEqual(DNS_MEMBER, BASE);
    const keyFile = runCheck(withIssuer('https://auth.other.net', 'http:\n  ssl:\n    keyFile: /etc/tls/key.pem\n    certFile: /etc/tls/cert.pem\n'));
    assert.strictEqual(keyFile.status, 0, keyFile.stdout + keyFile.stderr);
    assert.match(keyFile.stdout, OUTSIDE);
    const le = runCheck(withIssuer('https://auth.other.net', 'letsEncrypt:\n  enabled: true\n  atRestKey: WLthDQK7GoYZINg7uIeWN9eANnj2BSh4zEZmRPyR5y0=\n'));
    assert.match(le.stdout + le.stderr, OUTSIDE);
    const proxied = runCheck(withIssuer('https://auth.other.net'));
    assert.strictEqual(proxied.status, 0, proxied.stdout + proxied.stderr);
    assert.doesNotMatch(proxied.stdout + proxied.stderr, /oauth\.issuer names/);
  });

  it('[CKOI2] under dns.domain without a static entry is a warning', () => {
    const res = runCheck(withIssuer('https://auth-eu.example.org'));
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, NO_RESOLVE);
  });

  it('[CKOI3] under dns.domain with a static entry, or the core id as label, is clean', () => {
    for (const body of [
      withIssuer('https://auth-eu.example.org').replace('  domain: example.org\n',
        '  domain: example.org\n  staticEntries:\n    auth-eu:\n      a: ["203.0.113.7"]\n'),
      withIssuer('https://core-b.example.org')
    ]) {
      assert.match(body, /issuer: https/);
      const res = runCheck(body);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.doesNotMatch(res.stdout + res.stderr, /oauth\.issuer/);
    }
  });

  it('[CKOI4] a label the core routes elsewhere (reg, a hosted site), or not a URL, can never work: a problem (exit 1), stricter than the boot', () => {
    const reg = runCheck(withIssuer('https://reg.example.org'));
    assert.strictEqual(reg.status, 1, reg.stdout + reg.stderr);
    assert.match(reg.stderr, /oauth\.issuer names reg\.example\.org, whose label reg is served by the register host.*warns at every boot, but OAuth cannot work/);
    const site = runCheck(withIssuer('https://sitehome.example.org', 'hostedSites:\n  sitehome:\n    proxy: https://example.github.io/docs/\n'));
    assert.strictEqual(site.status, 1, site.stdout + site.stderr);
    assert.match(site.stderr, /whose label sitehome is served by the hosted site sitehome/);
    const notUrl = runCheck(withIssuer('auth.example.org'));
    assert.strictEqual(notUrl.status, 1, notUrl.stdout + notUrl.stderr);
    assert.match(notUrl.stderr, /oauth\.issuer \("auth\.example\.org"\) is not an absolute http\(s\) URL/);
  });
});

describe('[CKSO] bin/check-config.js sso.stateKey', function () {
  this.timeout(0);

  it('[CKSO1] sso.stateKey: unset with sign-in enabled is a problem, disabled is silent; a placeholder is a problem; a random value is clean', () => {
    const sso = (enabled, stateKey) => BASE + `
sso:
  enabled: ${enabled}
` + (stateKey == null ? '' : `  stateKey: '${stateKey}'\n`);
    const unset = runCheck(sso(true, null));
    assert.strictEqual(unset.status, 1, unset.stdout + unset.stderr);
    assert.match(unset.stderr, /sso\.stateKey is required: set it to a random value of at least 32 characters/);
    assert.match(unset.stderr, /or set sso\.enabled: false/);
    const disabled = runCheck(sso(false, null));
    assert.strictEqual(disabled.status, 0, disabled.stdout + disabled.stderr);
    assert.doesNotMatch(disabled.stdout, /sso\.stateKey/);
    for (const placeholder of ['REPLACE_ME', '$' + '{SSO_STATE_KEY}', 'changeme']) {
      const res = runCheck(sso(false, placeholder));
      assert.strictEqual(res.status, 1, placeholder + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /sso\.stateKey/, placeholder);
    }
    const good = runCheck(sso(true, 'k3yV4lue-' + 'a1B2c3D4e5'.repeat(4)));
    assert.strictEqual(good.status, 0, good.stdout + good.stderr);
    assert.doesNotMatch(good.stdout, /sso\.stateKey/);
  });
});

describe('[CKKR] bin/check-config.js auth.keyRoot', function () {
  this.timeout(0);

  // The base configuration without its key root.
  const NO_ROOT = BASE.replace('  keyRoot: a-test-key-root-0123456789abcdef\n', '');
  const withRoot = (root) => NO_ROOT.replace('  filesReadTokenSecret: a-files-secret\n', `  filesReadTokenSecret: a-files-secret\n  keyRoot: '${root}'\n`);

  it('[CKKR1] unset: an error naming the remedy; equal to the admin key: rotate it; a placeholder or the files secret: a problem; short: the production refusal warned; set apart: clean', () => {
    assert.notEqual(NO_ROOT, BASE);
    const unset = runCheck(NO_ROOT);
    assert.strictEqual(unset.status, 1, unset.stdout + unset.stderr);
    assert.match(unset.stderr, /auth\.keyRoot is not set: since 2\.0\.0-rc\.\d+ a core without it does not start/);
    assert.match(unset.stderr, /set auth\.keyRoot to the current value of auth\.adminAccessKey on every core and restart/);
    assert.doesNotMatch(unset.stdout, /accountErasure\.ledger\.hmacKey and auth\.keyRoot are not set/, 'the ledger hint is gone, the error covers it');
    assert.ok(!(unset.stdout + unset.stderr).includes('an-admin-key'), 'no value printed');
    const same = runCheck(withRoot('an-admin-key'));
    assert.strictEqual(same.status, 0, same.stdout + same.stderr);
    assert.match(same.stdout, /auth\.keyRoot equals auth\.adminAccessKey: rotate auth\.adminAccessKey/);
    for (const bad of ['changeme', 'a-files-secret']) {
      const res = runCheck(withRoot(bad));
      assert.strictEqual(res.status, 1, bad + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /auth\.keyRoot/, bad);
    }
    const short = runCheck(withRoot('short-root'));
    assert.strictEqual(short.status, 0, short.stdout + short.stderr);
    assert.match(short.stdout, /auth\.keyRoot is shorter than 16 characters: a production core refuses to boot with it/);
    const good = runCheck(withRoot('a-key-root-' + 'a1B2c3D4e5'.repeat(3)));
    assert.strictEqual(good.status, 0, good.stdout + good.stderr);
    assert.doesNotMatch(good.stdout + good.stderr, /auth\.keyRoot/);
  });

  it('[KRM2] unset: the error names the release from which a core without auth.keyRoot does not start, once', () => {
    const { KEY_ROOT_MANDATORY_FROM } = require('business/src/keys/keyRoot.ts');
    const unset = runCheck(NO_ROOT);
    assert.strictEqual(unset.status, 1, unset.stdout + unset.stderr);
    const named = (unset.stdout + unset.stderr).split('\n').filter((l) => l.includes('since ' + KEY_ROOT_MANDATORY_FROM + ' a core without it does not start'));
    assert.equal(named.length, 1, unset.stdout + unset.stderr);
  });

  it('[KRCC] auth.keyRootPrevious: without auth.keyRoot, equal to it or a placeholder: a problem; equal to the admin key: rotate it; a short legacy value: no length rule', () => {
    const ROOT = 'a-key-root-' + 'a1B2c3D4e5'.repeat(3);
    const withRoots = (root, previous) => NO_ROOT.replace('  filesReadTokenSecret: a-files-secret\n',
      `  filesReadTokenSecret: a-files-secret\n${root != null ? `  keyRoot: '${root}'\n` : ''}  keyRootPrevious: '${previous}'\n`);
    for (const [root, previous, re] of [
      [null, 'the-previous-root-0123456789', /auth\.keyRootPrevious is set while auth\.keyRoot is not/],
      [ROOT, ROOT, /auth\.keyRootPrevious must differ from auth\.keyRoot/],
      [ROOT, 'changeme', /auth\.keyRootPrevious is a placeholder value/]
    ]) {
      const res = runCheck(withRoots(root, previous));
      assert.strictEqual(res.status, 1, previous + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, re);
      assert.ok(!(res.stdout + res.stderr).includes(ROOT), 'no value printed');
    }
    const admin = runCheck(withRoots(ROOT, 'an-admin-key'));
    assert.strictEqual(admin.status, 0, admin.stdout + admin.stderr);
    assert.match(admin.stdout, /auth\.adminAccessKey equals auth\.keyRootPrevious/);
    const short = runCheck(withRoots(ROOT, 'legacy-key'));
    assert.strictEqual(short.status, 0, short.stdout + short.stderr);
    assert.doesNotMatch(short.stdout + short.stderr, /keyRootPrevious/);
  });
});

describe('[CCDL] bin/check-config.js reads the shipped defaults under the file', function () {
  this.timeout(0);

  const PG_DEFAULTS = BASE.replace('storages:\n  base:\n    engine: sqlite\n  series:\n    engine: sqlite\n', '');

  it('[CCDL1] storages left to the defaults (local PostgreSQL) are not reported missing; an empty password is a warning', () => {
    assert.notStrictEqual(PG_DEFAULTS, BASE);
    const res = runCheck(PG_DEFAULTS);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.doesNotMatch(res.stdout, /storages\.base\.engine/);
    assert.match(res.stdout, /storages\.engines\.postgresql\.password is empty/);
    const withPassword = runCheck(PG_DEFAULTS + 'storages:\n  engines:\n    postgresql:\n      password: a-db-password\n');
    assert.strictEqual(withPassword.status, 0, withPassword.stdout + withPassword.stderr);
    assert.doesNotMatch(withPassword.stdout, /postgresql\.password/);
    const placeholder = runCheck(PG_DEFAULTS + "storages:\n  engines:\n    postgresql:\n      password: 'REPLACE ME'\n");
    assert.strictEqual(placeholder.status, 1, placeholder.stdout + placeholder.stderr);
    assert.match(placeholder.stderr, /storages\.engines\.postgresql\.password holds a placeholder/);
  });

  it('[CCDL2] the PostgreSQL platform engine accepts dnsLess.isActive left to its default (true)', () => {
    const res = runCheck(PG_DEFAULTS.replace('  isActive: true\n', '') +
      'storages:\n  platform:\n    engine: postgresql\n  engines:\n    postgresql:\n      password: a-db-password\n');
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.doesNotMatch(res.stdout, /requires dnsLess\.isActive/);
  });

  it('[CCDL3] the registration email gate judges the default mail method (in-process) when the file names none', () => {
    const res = runCheck(BASE + 'account:\n  emailVerification:\n    requireAtRegistration: true\n');
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /services\.email\.smtp\.host missing or unset \(required by the registration email gate with method in-process\)/);
  });
});

describe('[CCMC] bin/check-config.js on a multi-core member without a DNS of its own', function () {
  this.timeout(0);

  const NEITHER = /Neither dnsLess\.isActive nor dns\.active is true/;
  const withTopology = (block) => BASE.replace('dnsLess:\n  isActive: true\n  publicUrl: https://core.example.com/\n', block);

  it('[CCMC1] a member served by a peer core\'s DNS passes with a warning (classified multi-core as at boot)', () => {
    for (const block of [
      // dns.domain set, dnsLess off: the core URL is derived from core.id
      'dnsLess:\n  isActive: false\ndns:\n  active: false\n  domain: example.org\ncore:\n  id: core-b\n',
      // an explicit core.url, dnsLess off
      'dnsLess:\n  isActive: false\ncore:\n  url: https://core-b.example.org\n'
    ]) {
      const body = withTopology(block);
      assert.notStrictEqual(body, BASE);
      const res = runCheck(body);
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stdout, NEITHER);
      assert.match(res.stdout, /multi-core member runs no DNS of its own.*peer core's embedded DNS/);
    }
  });

  it('[CCMC3] a DNSless member (core.url, no dnsLess key, as written by bootstrap) is classified on the operator\'s layers', () => {
    // dnsLess.isActive is left out, so boot's core identity (which runs before
    // the defaults load) makes this core a multi-core member: no public URL is needed.
    const https = runCheck(withTopology('core:\n  id: core-b\n  url: https://core-b.example.org\n'));
    assert.strictEqual(https.status, 0, https.stdout + https.stderr);
    assert.doesNotMatch(https.stdout, /dnsLess\.publicUrl/);
    // As a member its URL is a peer URL, refused over http: the classification
    // did not read the merged dnsLess.isActive (true by default).
    const http = runCheck(withTopology('core:\n  id: core-b\n  url: http://core-b.example.org\n'));
    assert.strictEqual(http.status, 1, http.stdout + http.stderr);
    assert.match(http.stderr, /uses http: \(core-to-core calls carry the core-to-core credential\)/);
  });

  it('[CCMC2] a single core with neither dnsLess nor the embedded DNS is still a problem', () => {
    const res = runCheck(withTopology('dnsLess:\n  isActive: false\n'));
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /Neither dnsLess\.isActive nor dns\.active is true — server cannot resolve user → core/);
  });
});

describe('[CCDU] bin/check-config.js on dns.domain with dnsLess.isActive left unset', function () {
  this.timeout(0);

  const PROBLEM = /'dns\.domain' is set \(example\.org\) but 'dnsLess\.isActive' is not: set it explicitly/;
  const withTopology = (block) => BASE.replace('dnsLess:\n  isActive: true\n  publicUrl: https://core.example.com/\n', block);

  it('[CCDU1] dns.domain without dnsLess.isActive is a problem, with or without core.url, as at boot', () => {
    for (const block of [
      'dns:\n  domain: example.org\n',
      'dns:\n  domain: example.org\ndnsLess:\n  publicUrl: https://core.example.com/\n',
      'dns:\n  domain: example.org\ncore:\n  url: https://core-b.example.org\n'
    ]) {
      const body = withTopology(block);
      assert.notStrictEqual(body, BASE);
      const res = runCheck(body);
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stderr, PROBLEM);
    }
  });

  it('[CCDU2] dnsLess.isActive set in the file or the environment, or a DNSless member without dns.domain, is not that problem', () => {
    for (const [block, env] of [
      ['dns:\n  domain: example.org\ndnsLess:\n  isActive: true\n  publicUrl: https://core.example.com/\n', {}],
      ['dns:\n  domain: example.org\ndnsLess:\n  isActive: false\n', {}],
      ['dns:\n  domain: example.org\n', { dnsLess__isActive: 'false' }],
      ['dns:\n  domain: example.org\ncore:\n  url: https://core-b.example.org\ndnsLess:\n  isActive: false\n', {}],
      ['core:\n  url: https://core-b.example.org\n', {}]
    ]) {
      const res = runCheck(withTopology(block), null, env);
      assert.doesNotMatch(res.stdout + res.stderr, /dnsLess\.isActive' is not/, block);
      assert.strictEqual(res.status, 0, block + res.stdout + res.stderr);
    }
  });
});

describe('[CKPU] bin/check-config.js oauth.perUserIssuer', function () {
  this.timeout(0);

  it('[CKPU1] on a dnsLess core the key is a problem; off it is not', () => {
    const on = runCheck(BASE + 'oauth:\n  perUserIssuer: true\n');
    assert.strictEqual(on.status, 1, on.stdout + on.stderr);
    assert.match(on.stderr, /oauth\.perUserIssuer is true on a dnsLess core/);
    const off = runCheck(BASE + 'oauth:\n  perUserIssuer: false\n');
    assert.strictEqual(off.status, 0, off.stdout + off.stderr);
    assert.doesNotMatch(off.stdout + off.stderr, /perUserIssuer/);
  });
});

describe('[CKSU] bin/check-config.js account.storageUsed.intervalHours', function () {
  this.timeout(0);

  it('[CKSU1] a number >= 0 passes (0 turns the job off); a string or a negative value is a problem', () => {
    for (const ok of ['0', '6', '24']) {
      const res = runCheck(BASE + `account:\n  storageUsed:\n    intervalHours: ${ok}\n`);
      assert.strictEqual(res.status, 0, ok + res.stdout + res.stderr);
    }
    for (const bad of ['"24"', '-1']) {
      const res = runCheck(BASE + `account:\n  storageUsed:\n    intervalHours: ${bad}\n`);
      assert.strictEqual(res.status, 1, bad + res.stdout + res.stderr);
      assert.match(res.stderr, /account\.storageUsed\.intervalHours must be a number of hours >= 0/);
    }
  });
});

describe('[CKPC] bin/check-config.js auth.passwordCheckConcurrency / passwordCheckQueue', function () {
  this.timeout(0);
  const withAuth = (lines) => BASE.replace('\nauth:\n', '\nauth:\n' + lines);

  it('[CKPC1] integers >= 0 pass; a negative, fractional or quoted value is a problem', () => {
    for (const ok of ['  passwordCheckConcurrency: 0\n  passwordCheckQueue: 0\n', '  passwordCheckConcurrency: 2\n  passwordCheckQueue: 50\n']) {
      const res = runCheck(withAuth(ok));
      assert.strictEqual(res.status, 0, ok + res.stdout + res.stderr);
    }
    for (const bad of ['-1', '1.5', '"2"']) {
      const res = runCheck(withAuth(`  passwordCheckConcurrency: ${bad}\n`));
      assert.strictEqual(res.status, 1, bad + res.stdout + res.stderr);
      assert.match(res.stderr, /auth\.passwordCheckConcurrency must be an integer >= 0/);
      const resQ = runCheck(withAuth(`  passwordCheckQueue: ${bad}\n`));
      assert.strictEqual(resQ.status, 1, bad + resQ.stdout + resQ.stderr);
      assert.match(resQ.stderr, /auth\.passwordCheckQueue must be an integer >= 0/);
    }
  });

  it('[CKPC2] warns when the concurrency is not below the thread pool size', () => {
    const res = runCheck(withAuth('  passwordCheckConcurrency: 8\n'), null, { UV_THREADPOOL_SIZE: '8' });
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout + res.stderr, /passwordCheckConcurrency \(8\) is not below the thread pool size \(8/);
    const below = runCheck(withAuth('  passwordCheckConcurrency: 8\n'), null, { UV_THREADPOOL_SIZE: '16' });
    assert.doesNotMatch(below.stdout + below.stderr, /thread pool size/);
  });
});

describe('[CKLY] bin/check-config.js on a --config file with config/override-config.yml', function () {
  this.timeout(0);

  // A two-file deployment: `--config host-config.yml`, the secrets in config/override-config.yml.
  const HOST = BASE_WITHOUT_PII_KEY
    .replace('  adminAccessKey: an-admin-key\n', '')
    .replace('  filesReadTokenSecret: a-files-secret\n', '');
  const randomSecret = () => require('node:crypto').randomBytes(32).toString('base64');
  const SECRETS = `auth:
  adminAccessKey: ${randomSecret()}
  filesReadTokenSecret: ${randomSecret()}
platform:
  piiHmacKey: ${randomSecret()}
`;
  const MISSING = /auth\.adminAccessKey missing or unset[\s\S]*auth\.filesReadTokenSecret missing or unset[\s\S]*platform\.piiHmacKey missing or unset/;
  const REPO_OVERRIDE = path.join(REPO_ROOT, 'config', 'override-config.yml');
  let dir;

  before(function () {
    // Never touch a developer's own config/override-config.yml.
    if (fs.existsSync(REPO_OVERRIDE)) this.skip();
  });
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-config-ly-')); });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(REPO_OVERRIDE, { force: true });
  });
  const write = (name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return file;
  };

  it('[CKLY1] the secrets in config/override-config.yml count, as at boot: 0 problems; without it they are missing', () => {
    assert.notStrictEqual(HOST, BASE_WITHOUT_PII_KEY);
    const host = write('host-config.yml', HOST);
    const alone = runCli([host]);
    assert.strictEqual(alone.status, 1, alone.stdout + alone.stderr);
    assert.match(alone.stderr, MISSING);
    assert.match(alone.stderr, /Override file: none \(.*config\/override-config\.yml does not exist/);

    fs.writeFileSync(REPO_OVERRIDE, SECRETS);
    const res = runCli([host]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.ok(res.stdout.includes(`Files read, lowest precedence first: config/default-config.yml, ${host}, ${REPO_OVERRIDE}.`), res.stdout);
    assert.match(res.stdout, /Checked as the --config file/);
    assert.match(res.stdout, /Override file: .*config\/override-config\.yml merged above the --config file/);

    // NODE_ENV=test: boot skips config/override-config.yml, so does check-config.
    const test = runCli([host], 'test');
    assert.strictEqual(test.status, 1, test.stdout + test.stderr);
    assert.match(test.stderr, MISSING);
    assert.match(test.stderr, /Override file: not read \(NODE_ENV=test/);
  });

  it('[CKLY2] the explicit form `check-config <config-file> <override-file>` reads both, in boot order', () => {
    const res = runCli([write('host-config.yml', HOST), write('secrets.yml', SECRETS)]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /Files read, lowest precedence first: config\/default-config\.yml, .*host-config\.yml, .*secrets\.yml\./);
  });

  it('[CKLY3] a key set in both files is taken from config/override-config.yml; the environment wins over the --config file', () => {
    const host = write('host-config.yml', HOST + 'integrity:\n  algorithm: md5\n');
    fs.writeFileSync(REPO_OVERRIDE, SECRETS + 'integrity:\n  algorithm: sha512\n');
    const overrideWins = runCli([host]);
    assert.strictEqual(overrideWins.status, 0, overrideWins.stdout + overrideWins.stderr);

    const goodHost = write('good-host-config.yml', HOST + 'integrity:\n  algorithm: sha512\n');
    fs.writeFileSync(REPO_OVERRIDE, SECRETS + 'integrity:\n  algorithm: md5\n');
    const overrideBad = runCli([goodHost]);
    assert.strictEqual(overrideBad.status, 1, overrideBad.stdout + overrideBad.stderr);
    assert.match(overrideBad.stderr, /integrity\.algorithm 'md5' is not supported/);

    // Unlike an override file ([CKEV2]), the --config file sits under the environment.
    fs.writeFileSync(REPO_OVERRIDE, SECRETS);
    const envWins = runCli([goodHost], null, { dnsLess__isActive: 'false' });
    assert.strictEqual(envWins.status, 1, envWins.stdout + envWins.stderr);
    assert.match(envWins.stderr, /Neither dnsLess\.isActive nor dns\.active is true/);
    assert.match(envWins.stderr, /Environment: 1 variable\(s\) merged above the --config file/);
  });

  it('[CKLY4] a single override-config.yml is checked alone, as before: config/override-config.yml is not added to it', () => {
    fs.writeFileSync(REPO_OVERRIDE, SECRETS + 'integrity:\n  algorithm: md5\n');
    const file = write('override-config.yml', BASE);
    const res = runCli([file]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.ok(res.stdout.includes(`Files read, lowest precedence first: config/default-config.yml, ${file}.`), res.stdout);
    assert.match(res.stdout, /Base layer: none/);
  });
});

describe('[CKPT] bin/check-config.js storages.engines.postgresql time limits', function () {
  this.timeout(0);
  const withPg = (lines) => BASE.replace('\nstorages:\n', '\nstorages:\n  engines:\n    postgresql:\n' + lines);

  it('[CKPT1] integers >= 0 pass; a negative, fractional or quoted value is a problem', () => {
    for (const ok of ['      statementTimeoutMs: 0\n      idleInTransactionTimeoutMs: 0\n', '      statementTimeoutMs: 30000\n      idleInTransactionTimeoutMs: 60000\n']) {
      const res = runCheck(withPg(ok));
      assert.strictEqual(res.status, 0, ok + res.stdout + res.stderr);
    }
    for (const key of ['statementTimeoutMs', 'idleInTransactionTimeoutMs']) {
      for (const bad of ['-1', '1.5', '"30000"']) {
        const res = runCheck(withPg(`      ${key}: ${bad}\n`));
        assert.strictEqual(res.status, 1, key + bad + res.stdout + res.stderr);
        assert.match(res.stderr, new RegExp(`storages\\.engines\\.postgresql\\.${key} must be an integer number of milliseconds >= 0`));
      }
    }
  });

  it('[CKPT2] warns on a value that looks like seconds', () => {
    const res = runCheck(withPg('      statementTimeoutMs: 30\n'));
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout + res.stderr, /statementTimeoutMs is 30 ms: a value in milliseconds is expected/);
  });

  it('[CKPT3] the boot validation refuses the same values', () => {
    const { checkPgTimeLimits } = require('../../../config/plugins/config-validation.js');
    const run = (pg) => {
      const problems = [];
      checkPgTimeLimits({ get: (key) => key === 'storages:engines:postgresql' ? pg : undefined }, problems);
      return problems;
    };
    assert.deepStrictEqual(run({ statementTimeoutMs: 0, idleInTransactionTimeoutMs: 60000 }), []);
    assert.deepStrictEqual(run(undefined), []);
    for (const bad of [-1, 1.5, '30000']) {
      const problems = run({ idleInTransactionTimeoutMs: bad });
      assert.strictEqual(problems.length, 1, String(bad));
      assert.deepStrictEqual(problems[0].path, ['storages', 'engines', 'postgresql', 'idleInTransactionTimeoutMs']);
    }
  });
});

describe('[CKLM] bin/check-config.js limits', function () {
  this.timeout(0);
  const { ACCOUNT_LIMIT_KEYS, OTHER_LIMIT_KEYS } = require('business/src/limits/accountLimits.ts');
  const keys = [...Object.values(ACCOUNT_LIMIT_KEYS), ...OTHER_LIMIT_KEYS];
  const boot = require('../../../config/plugins/config-validation.js');
  const asConfig = (values) => ({ get: (key) => values[key.split(':').join('.')] });
  /** The same values as YAML. */
  function yamlOf (values) {
    const tree = {};
    for (const [key, value] of Object.entries(values)) {
      const [group, name] = key.split('.').slice(1);
      (tree[group] ??= {})[name] = value;
    }
    return BASE + '\n' + require('js-yaml').dump({ limits: tree });
  }

  it('[CKLM1] every limits key is an integer >= 0: a negative, fractional or quoted value is a problem, at boot too', () => {
    for (const ok of [0, 1]) {
      const problems = [];
      boot.checkAccountLimits(asConfig(Object.fromEntries(keys.map((k) => [k, ok]))), problems);
      assert.deepStrictEqual(problems, []);
    }
    for (const bad of [-1, 1.5, '10']) {
      const values = Object.fromEntries(keys.map((k) => [k, bad]));
      const problems = [];
      boot.checkAccountLimits(asConfig(values), problems);
      assert.deepStrictEqual(problems.map((p) => p.path.join('.')).sort(), [...keys].sort(), String(bad));
      const res = runCheck(yamlOf(values));
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      for (const key of keys) assert.ok(res.stderr.includes(key + ' must be an integer >= 0'), key + ' ' + bad);
    }
    const res = runCheck(yamlOf(Object.fromEntries(keys.map((k) => [k, 1000]))));
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
  });

  it('[CKLM2] every limits key of default-config.yml is checked', () => {
    const defaults = require('js-yaml').load(fs.readFileSync(path.join(REPO_ROOT, 'config/default-config.yml'), 'utf8')).limits;
    const shipped = Object.entries(defaults).flatMap(([group, leaves]) => Object.keys(leaves).map((k) => `limits.${group}.${k}`));
    assert.deepStrictEqual(shipped.sort(), [...keys].sort());
  });

  it('[CKLM3] warns on a content limit above the request body, and on fewer attachments per event than per request', () => {
    const res = runCheck(yamlOf({ 'limits.events.maxContentBytes': 60 * 1024 * 1024, 'limits.events.maxAttachments': 5, 'limits.batch.maxTotalItems': 0 }));
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /limits\.events\.maxContentBytes \(62914560\) is above uploads\.maxSizeMb \(50 MB\)/);
    assert.match(res.stdout, /limits\.events\.maxAttachments \(5\) is below uploads\.maxFiles \(10\)/);
    assert.match(res.stdout, /limits\.batch\.maxTotalItems is 0/);
    const typo = runCheck(BASE + '\nlimits:\n  acount:\n    maxEvents: 5\n  events:\n    maxContentByte: 5\n');
    assert.strictEqual(typo.status, 0, typo.stdout + typo.stderr);
    assert.match(typo.stdout, /limits\.acount is not a setting/);
    assert.match(typo.stdout, /limits\.events\.maxContentByte is not a setting/);
    const quiet = runCheck(yamlOf({ 'limits.events.maxContentBytes': 0, 'limits.events.maxAttachments': 0 }));
    // (The keys are named only in the list of lines the platform store may replace.)
    assert.doesNotMatch(quiet.stdout.replace(/^ {4}a platform row replaces the line.*$/m, ''), /limits\./);
  });
});

describe('[CKCP] bin/check-config.js cmc.allowedPeerHosts', function () {
  this.timeout(0);

  it('[CAPHI] a value that is no list, or an entry with a scheme, is a problem (a start is refused); a list, an empty list and null pass', () => {
    const notAList = runCheck(BASE + '\ncmc:\n  allowedPeerHosts: partner.example\n');
    assert.strictEqual(notAList.status, 1, notAList.stdout + notAList.stderr);
    assert.match(notAList.stdout + notAList.stderr, /cmc\.allowedPeerHosts must be null/);
    const withScheme = runCheck(BASE + '\ncmc:\n  allowedPeerHosts: [partner.example, "https://lab.example"]\n');
    assert.strictEqual(withScheme.status, 1, withScheme.stdout + withScheme.stderr);
    assert.match(withScheme.stdout + withScheme.stderr, /cmc\.allowedPeerHosts\[1\]/);
    for (const fine of ['[partner.example, "lab.example:8443"]', '[]', 'null']) {
      const res = runCheck(BASE + '\ncmc:\n  allowedPeerHosts: ' + fine + '\n');
      assert.strictEqual(res.status, 0, fine + ': ' + res.stdout + res.stderr);
      assert.strictEqual(/empty list/.test(res.stdout), fine === '[]', fine + ': ' + res.stdout);
    }
  });
});

describe('[CKBV] bin/check-config.js refuses what the boot validation refuses', function () {
  this.timeout(0);
  const boot = require('../../../config/plugins/config-validation.js');
  const asConfig = (values) => ({ get: (key) => values[key.split(':').join('.')] });
  const bootProblems = (check, values) => {
    const problems = [];
    boot[check](asConfig(values), problems);
    return problems.map((p) => p.message);
  };

  it('[CKBV1] audit.onUserDelete: pseudonymise, or an unknown mode, is a problem, at boot too', () => {
    for (const mode of ['pseudonymise', 'forget']) {
      assert.strictEqual(bootProblems('checkAuditOnUserDeleteMode', { 'audit.onUserDelete': mode }).length, 1, mode);
      const res = runCheck(BASE + `\naudit:\n  onUserDelete: ${mode}\n`);
      assert.strictEqual(res.status, 1, mode + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /'audit:onUserDelete/, mode);
    }
    const keep = runCheck(BASE + '\naudit:\n  onUserDelete: keep\n');
    assert.strictEqual(keep.status, 0, keep.stdout + keep.stderr);
  });

  it('[CKBVC] audit.chain.active must be a boolean, at boot too', () => {
    assert.strictEqual(bootProblems('checkAuditChain', { 'audit.chain.active': 'yes' }).length, 1);
    assert.strictEqual(bootProblems('checkAuditChain', { 'audit.chain.active': 1 }).length, 1);
    assert.strictEqual(bootProblems('checkAuditChain', { 'audit.chain.active': true }).length, 0);
    assert.strictEqual(bootProblems('checkAuditChain', { 'audit.chain.active': false }).length, 0);
    assert.strictEqual(bootProblems('checkAuditChain', {}).length, 0);
    const bad = runCheck(BASE + '\naudit:\n  chain:\n    active: "yes"\n');
    assert.strictEqual(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stderr, /'audit:chain:active'/);
    const on = runCheck(BASE + '\naudit:\n  chain:\n    active: true\n');
    assert.strictEqual(on.status, 0, on.stdout + on.stderr);
  });

  it('[CKBVK] audit.chain.checkpoint: periods in range, the key file an Ed25519 private key matching keyId (never echoed), no anchor without a key', () => {
    const crypto = require('node:crypto');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckbvk-'));
    try {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
      const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
      const keyFile = path.join(dir, 'audit-chain.pem');
      fs.writeFileSync(keyFile, pem, { mode: 0o600 });
      const rsaFile = path.join(dir, 'rsa.pem');
      fs.writeFileSync(rsaFile, crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
      const garbage = path.join(dir, 'garbage.pem');
      fs.writeFileSync(garbage, 'not a key at all: s3cr3t-c0ntent', { mode: 0o600 });
      const keyId = 'sha256:' + crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
      const K = 'audit.chain.checkpoint.';
      const ok = (values) => assert.deepStrictEqual(bootProblems('checkAuditChain', values), [], JSON.stringify(values));
      const one = (values, re) => {
        const found = bootProblems('checkAuditChain', values);
        assert.strictEqual(found.length, 1, JSON.stringify(values) + ' ' + JSON.stringify(found));
        assert.match(found[0], re);
        assert.doesNotMatch(found[0], /s3cr3t|BEGIN/, 'the key file is never echoed');
      };
      ok({});
      ok({ [K + 'everyRows']: 1, [K + 'everySeconds']: 60 });
      for (const bad of [0, -1, 1.5, '1000']) one({ [K + 'everyRows']: bad }, /everyRows/);
      for (const bad of [0, 'x']) one({ [K + 'everySeconds']: bad }, /everySeconds/);
      ok({ [K + 'privateKeyFile']: keyFile });
      ok({ [K + 'privateKeyFile']: keyFile, [K + 'keyId']: keyId, [K + 'anchorFile']: path.join(dir, 'anchors.jsonl'), [K + 'anchorCommand']: ['/usr/bin/true'] });
      one({ [K + 'privateKeyFile']: keyFile, [K + 'keyId']: 'sha256:' + '0'.repeat(64) }, /keyId/);
      one({ [K + 'privateKeyFile']: path.join(dir, 'missing.pem') }, /cannot be read/);
      one({ [K + 'privateKeyFile']: rsaFile }, /not an Ed25519 private key/);
      one({ [K + 'privateKeyFile']: garbage }, /not an Ed25519 private key/);
      one({ [K + 'keyId']: keyId }, /privateKeyFile is not/);
      one({ [K + 'anchorFile']: path.join(dir, 'anchors.jsonl') }, /only signed checkpoints are anchored/);
      one({ [K + 'anchorCommand']: ['/usr/bin/true'] }, /only signed checkpoints are anchored/);
      one({ [K + 'privateKeyFile']: keyFile, [K + 'anchorCommand']: '/usr/bin/true --token x' }, /anchorCommand must be/);
      // The check-config twin: a problem exits 1; a key other users can read is a warning.
      const yaml = (cp) => BASE + '\naudit:\n  chain:\n    checkpoint:\n' + Object.entries(cp).map(([k, v]) => `      ${k}: ${JSON.stringify(v)}\n`).join('');
      let res = runCheck(yaml({ privateKeyFile: rsaFile }));
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stderr, /not an Ed25519 private key/);
      res = runCheck(yaml({ privateKeyFile: keyFile, keyId }));
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.doesNotMatch(res.stdout + res.stderr, /other users than its owner/);
      fs.chmodSync(keyFile, 0o644);
      res = runCheck(yaml({ privateKeyFile: keyFile }));
      assert.strictEqual(res.status, 0, res.stdout + res.stderr);
      assert.match(res.stdout + res.stderr, /can be read by other users than its owner \(mode 644\)/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[CKBV2] webhooks.requestTimeoutMs and webhooks.allowedPrivateHosts the boot refuses are problems', () => {
    assert.strictEqual(bootProblems('checkWebhooks', { webhooks: { requestTimeoutMs: -1 } }).length, 1);
    const timeout = runCheck(BASE + '\nwebhooks:\n  requestTimeoutMs: -1\n');
    assert.strictEqual(timeout.status, 1, timeout.stdout + timeout.stderr);
    assert.match(timeout.stderr, /webhooks\.requestTimeoutMs must be a positive integer/);
    const hosts = runCheck(BASE + '\nwebhooks:\n  allowedPrivateHosts: intranet.example\n');
    assert.strictEqual(hosts.status, 1, hosts.stdout + hosts.stderr);
    assert.match(hosts.stderr, /webhooks\.allowedPrivateHosts must be a list/);
    const fine = runCheck(BASE + '\nwebhooks:\n  requestTimeoutMs: 5000\n  allowedPrivateHosts: [10.0.0.0/8]\n');
    assert.strictEqual(fine.status, 0, fine.stdout + fine.stderr);
  });

  it('[CKBV3] managedStorage.onUserDelete and retentionDays the boot refuses are problems', () => {
    const values = { 'managedStorage.onUserDelete': 'purge', 'managedStorage.retentionDays': 0 };
    assert.strictEqual(bootProblems('checkManagedStorageRetention', values).length, 2);
    const res = runCheck(BASE + '\nmanagedStorage:\n  onUserDelete: purge\n  retentionDays: 0\n');
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stderr, /managedStorage\.onUserDelete must be one of/);
    assert.match(res.stderr, /managedStorage\.retentionDays must be a whole number of days >= 1/);
    const fine = runCheck(BASE + '\nmanagedStorage:\n  onUserDelete: keep\n  retentionDays: 30\n');
    assert.strictEqual(fine.status, 0, fine.stdout + fine.stderr);
  });

  it('[CKBV4] every optional secret of the boot is checked once set: auth.accessTokensKey, and the rqlite password with any platform engine', () => {
    assert.ok(boot.OPTIONAL_SECRET_PATHS.includes('auth:accessTokensKey'));
    for (const value of ['REPLACE_ME', 'changeme']) {
      assert.strictEqual(bootProblems('checkOptionalSecrets', { 'auth.accessTokensKey': value }).length, 1, value);
      const res = runCheck(BASE.replace('auth:\n', `auth:\n  accessTokensKey: ${value}\n`));
      assert.strictEqual(res.status, 1, value + ': ' + res.stdout + res.stderr);
      assert.match(res.stderr, /auth\.accessTokensKey/, value);
    }
    const good = runCheck(BASE.replace('auth:\n', 'auth:\n  accessTokensKey: k3yV4lue-a1B2c3D4e5a1B2c3D4e5a1B2c3D4e5\n'));
    assert.strictEqual(good.status, 0, good.stdout + good.stderr);
    const pg = runCheck(BASE.replace('storages:\n', 'storages:\n  platform:\n    engine: postgresql\n  engines:\n    rqlite:\n      auth:\n        password: REPLACE_ME\n'));
    assert.strictEqual(pg.status, 1, pg.stdout + pg.stderr);
    assert.match(pg.stderr, /storages\.engines\.rqlite\.auth\.password is a placeholder value/);
  });

  it('[CKBV5] a REPLACE or unexpanded env-variable placeholder left in a block that is not switched off is a problem, reported once; a block switched off, and an environment variable that is no key, are not scanned', () => {
    const smtp = runCheck(BASE + '\nservices:\n  email:\n    enabled: true\n    smtp:\n      host: REPLACE_ME\n');
    assert.strictEqual(smtp.status, 1, smtp.stdout + smtp.stderr);
    assert.match(smtp.stderr, /services\.email\.smtp\.host: field content should be replaced \(set in the override file \S*override-config\.yml\)/);
    const env = runCheck(BASE, null, { ckbv__value: '$' + '{CKBV_UNSET}' });
    assert.strictEqual(env.status, 1, env.stdout + env.stderr);
    assert.match(env.stderr, /ckbv\.value: unresolved env placeholder \$\{CKBV_UNSET\}.*\(set in the environment\)/);
    const admin = runCheck(BASE.replace('adminAccessKey: an-admin-key', 'adminAccessKey: REPLACE_ME'));
    assert.strictEqual(admin.status, 1, admin.stdout + admin.stderr);
    assert.strictEqual(admin.stderr.split('\n').filter((l) => l.startsWith('    - ') && /auth\.adminAccessKey/.test(l)).length, 1, admin.stderr);
    const off = runCheck(BASE + '\nservices:\n  email:\n    enabled: false\n    smtp:\n      host: REPLACE_ME\n', null, { CKBV_NOT_A_KEY: 'REPLACE ME' });
    assert.strictEqual(off.status, 0, off.stdout + off.stderr);
  });
});

describe('[CKDA] bin/check-config.js given config/default-config.yml as an argument', function () {
  this.timeout(0);

  // An override that sets one key of a block whose other key the defaults
  // ship as a 'REPLACE ME' path (replaced at boot by the default paths).
  const OVERRIDE = BASE + 'customExtensions:\n  oauthExtension: ./ckda-oauth-extension.js\n';
  const SHIPPED = path.join(REPO_ROOT, 'config', 'default-config.yml');
  const NOTE = /Not checked as a --config file: \S*default-config\.yml is the shipped config\/default-config\.yml/;
  const withoutNote = (out) => out.split('\n').filter((l) => !NOTE.test(l)).join('\n');
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-config-da-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const write = (name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return file;
  };

  it('[CKDA1] `check-config config/default-config.yml <override>` checks as `check-config <override>`, with a note: no defaultFolder placeholder', () => {
    const override = write('override-config.yml', OVERRIDE);
    const res = runCli(['config/default-config.yml', override]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.doesNotMatch(res.stdout + res.stderr, /customExtensions\.defaultFolder/);
    assert.match(res.stdout, NOTE);
    assert.match(res.stdout, /Boot reads default-config\.yml below the default paths/);
    assert.ok(res.stdout.includes(`Files read, lowest precedence first: config/default-config.yml, ${override}.`), res.stdout);
    const single = runCli([override]);
    assert.strictEqual(single.status, 0, single.stdout + single.stderr);
    assert.strictEqual(withoutNote(res.stdout), single.stdout);
  });

  it('[CKDA2] a byte-identical copy of default-config.yml is left out too; a modified one is checked as the --config file; defaults alone are refused', () => {
    const override = write('override-config.yml', OVERRIDE);
    const copy = write('default-config.yml', fs.readFileSync(SHIPPED, 'utf8'));
    const res = runCli([copy, override]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, NOTE);
    const edited = write('edited-default-config.yml', fs.readFileSync(SHIPPED, 'utf8') + '\n# edited\n');
    const asBase = runCli([edited, override]);
    assert.strictEqual(asBase.status, 1, asBase.stdout + asBase.stderr);
    assert.doesNotMatch(asBase.stderr, NOTE);
    assert.match(asBase.stderr, /Checked as the --config file/);
    assert.match(asBase.stderr, /customExtensions\.defaultFolder: field content should be replaced/);
    const alone = runCli(['config/default-config.yml']);
    assert.strictEqual(alone.status, 1, alone.stdout + alone.stderr);
    assert.match(alone.stderr, /is the shipped config\/default-config\.yml, which boot always reads below your files/);
  });

  it('[CKDA3] the single-argument form is unchanged: no note', () => {
    const override = write('override-config.yml', OVERRIDE);
    const res = runCli([override]);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    assert.doesNotMatch(res.stdout, NOTE);
    assert.ok(res.stdout.includes(`Files read, lowest precedence first: config/default-config.yml, ${override}.`), res.stdout);
    assert.match(res.stdout, /Base layer: none/);
  });

  it('[CKAT1] a placeholder is attributed to the layer it comes from (the --config file), not to an override setting another key of its block', () => {
    const host = write('host-config.yml', BASE + "customExtensions:\n  defaultFolder: 'REPLACE ME'\n");
    const override = write('secrets.yml', 'customExtensions:\n  oauthExtension: ./ckat-oauth-extension.js\n');
    const res = runCli([host, override]);
    assert.strictEqual(res.status, 1, res.stdout + res.stderr);
    const line = res.stderr.split('\n').find((l) => l.includes('customExtensions.defaultFolder'));
    assert.ok(line != null, res.stderr);
    assert.ok(line.endsWith(`field content should be replaced (set in the --config file ${host})`), line);
    assert.ok(res.stderr.includes(`Files read, lowest precedence first: config/default-config.yml, ${host}, ${override}.`), res.stderr);
  });
});

describe('[CKCA] bin/check-config.js cluster CA access', function () {
  this.timeout(0);

  it('[CKCA1] a cluster CA directory this user cannot read is a problem naming the fix; readable, nothing said', function () {
    if (process.getuid?.() === 0) this.skip(); // root reads every file
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-config-ca-'));
    const caDir = path.join(dir, 'ca');
    fs.mkdirSync(caDir, { mode: 0o700 });
    fs.writeFileSync(path.join(caDir, 'ca.key'), 'key', { mode: 0o600 });
    fs.writeFileSync(path.join(caDir, 'ca.crt'), 'cert', { mode: 0o644 });
    const body = BASE + `cluster:\n  ca:\n    path: ${caDir}\n  tokens:\n    path: ${path.join(dir, 'tokens.json')}\n`;
    try {
      const readable = runCheck(body);
      assert.strictEqual(readable.status, 0, readable.stdout + readable.stderr);
      assert.doesNotMatch(readable.stdout + readable.stderr, /cannot read the cluster CA/);
      fs.chmodSync(caDir, 0o000);
      const res = runCheck(body);
      assert.strictEqual(res.status, 1, res.stdout + res.stderr);
      const line = res.stderr.split('\n').find((l) => l.includes('cluster.ca.path: '));
      assert.ok(line != null, res.stderr);
      assert.match(line, /the server's user \(uid \d+, this process\) cannot read the cluster CA in .*ca \(.*ca\.key: EACCES\)/);
      assert.ok(line.includes(`chown -R ${process.getuid()}:${process.getgid()} ${caDir}`), line);
    } finally {
      fs.chmodSync(caDir, 0o700);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
