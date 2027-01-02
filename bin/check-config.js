#!/usr/bin/env node
/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Validates a configuration against the rules the boot validation
// (config/plugins/config-validation.js, run by master.js) enforces, without
// actually booting, reading the files boot reads in the order boot reads them.
// Not checked here: what needs the database, the site folders or the mounts
// of the running container (the user data root persistence check of the
// image). A few checks are stricter than the boot (a topology that cannot
// route, a missing database setting, an oauth.issuer that can never work):
// they are problems here. What else the boot only warns about (the Node
// version, an oauth.issuer host that may not resolve) is a warning here.
//
// Usage:
//   check-config <file>
//     A file named override-config.yml is checked as boot's override file (the
//     Docker image default, no --config): config/<NODE_ENV>-config.yml and
//     bootstrap-config.yml next to it are read under it.
//     Any other file is checked as the `--config <file>` boot runs with:
//     config/override-config.yml and config/bootstrap-config.yml are read
//     above it when present (boot skips both under NODE_ENV=test), and
//     config/<NODE_ENV>-config.yml is not read.
//   check-config <config-file> <override-file>
//     Both files in boot order: the second one wins, as config/override-config.yml
//     wins over the --config file; bootstrap-config.yml next to it is read too.
//   Do not pass config/default-config.yml: it is always read, as boot reads it,
//   below the default paths (config/plugins/paths-config.js) and your files.
//   Given anyway (the shipped file itself, or a byte-identical copy), it is
//   left out with a note, as if it had not been given, instead of being read
//   as the --config file (which would bring its 'REPLACE ME' paths back).
//
//   docker run --rm -v /host/override-config.yml:/app/config/override-config.yml:ro \
//     pryvio/open-pryv.io check-config /app/config/override-config.yml
//     (mount the file, never a directory over /app/config: that would mask
//     the image's default-config.yml and config plugins this tool reads)
//   node bin/check-config.js config/host-config.yml
//
// Exit 0 = no problem (warnings may be printed).  Exit 1 = at least one problem (printed).

'use strict';

const fs = require('fs');
const path = require('path');

let yaml;
try {
  yaml = require('js-yaml');
} catch (err) {
  console.error('check-config: js-yaml is required but not installed.');
  process.exit(1);
}

// Same secret rule and checks as the boot validation, so the two can never disagree.
const bootValidation = require('../config/plugins/config-validation.js');
const { weakSecretReason } = bootValidation;

const args = process.argv.slice(2);
if (args.length < 1 || args.length > 2) {
  console.error('Usage: check-config <config-path>  |  check-config <config-file> <override-file>');
  process.exit(1);
}
const givenPaths = args.map((p) => path.resolve(p));
for (const p of givenPaths) {
  if (!fs.existsSync(p)) {
    console.error(`check-config: file not found: ${p}`);
    process.exit(1);
  }
}
// The shipped config/default-config.yml given as an argument: the same file
// (same real path, whatever the working directory or symlinks) or a
// byte-identical copy of it. A file that differs is the operator's own and
// stays checked as given.
const SHIPPED_DEFAULTS_PATH = path.resolve(__dirname, '..', 'config', 'default-config.yml');
function isShippedDefaults (p) {
  try {
    if (fs.realpathSync(p) === fs.realpathSync(SHIPPED_DEFAULTS_PATH)) return true;
    return fs.readFileSync(p).equals(fs.readFileSync(SHIPPED_DEFAULTS_PATH));
  } catch (e) {
    return false;
  }
}
const givenDefaults = givenPaths.filter(isShippedDefaults);
const absPaths = givenPaths.filter((p) => !givenDefaults.includes(p));
if (absPaths.length === 0) {
  console.error(`check-config: ${givenDefaults[0]} is the shipped config/default-config.yml, which boot always reads ` +
    'below your files: pass your own file(s) instead, e.g. check-config config/override-config.yml');
  process.exit(1);
}

function loadYaml (filePath) {
  try {
    return yaml.load(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    console.error(`check-config: failed to parse ${filePath}: ${e.message}`);
    process.exit(1);
  }
}

// Boot (components/boiler/src/config.ts) reads, highest precedence first:
// config/override-config.yml and config/bootstrap-config.yml (both skipped
// under NODE_ENV=test), the environment, ONE base file (the `--config <file>`
// argument, else config/<NODE_ENV>-config.yml), then config/default-config.yml.
const CONFIG_DIR = path.resolve(__dirname, '..', 'config');
const nodeEnv = process.env.NODE_ENV;
// 'override': the checked file is the override file (Docker default);
// 'config': the first file is the --config file, in boot's base slot.
const mode = (absPaths.length === 1 && path.basename(absPaths[0]) === 'override-config.yml') ? 'override' : 'config';
let overridePath = null;
let overrideConfig = null;
let basePath = null;
let baseConfig = null;
let overrideSkippedForTests = false;
if (mode === 'override') {
  overridePath = absPaths[0];
  overrideConfig = loadYaml(overridePath);
} else {
  basePath = absPaths[0];
  baseConfig = loadYaml(basePath);
  if (absPaths.length === 2) {
    overridePath = absPaths[1];
  } else if (nodeEnv === 'test') {
    overrideSkippedForTests = true;
  } else if (fs.existsSync(path.join(CONFIG_DIR, 'override-config.yml'))) {
    overridePath = path.join(CONFIG_DIR, 'override-config.yml');
  }
  if (overridePath != null) overrideConfig = loadYaml(overridePath);
}

function merge (base, over) {
  if (over == null || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over;
  const out = Object.assign({}, (base != null && typeof base === 'object' && !Array.isArray(base)) ? base : {});
  for (const k of Object.keys(over)) out[k] = merge(out[k], over[k]);
  return out;
}

// Environment variables (`platform__piiHmacKey=...`) are read at boot with the
// same nconf options as here, below the override file and above the base layer.
// Docker deployments often supply secrets this way.
const envConfig = new (require('nconf').Provider)().env({ parseValues: true, separator: '__' }).get() || {};
const envKeys = Object.keys(process.env).filter((k) => /^[^_].*__/.test(k));
// A core joined to a cluster: `--bootstrap` wrote bootstrap-config.yml next to
// the operator's override-config.yml; boot loads it just below that file.
const bootstrapPath = overrideSkippedForTests
  ? null
  : path.join(overridePath != null ? path.dirname(overridePath) : CONFIG_DIR, 'bootstrap-config.yml');
let bootstrapConfig = null;
if (bootstrapPath != null && !absPaths.includes(bootstrapPath) && fs.existsSync(bootstrapPath)) {
  bootstrapConfig = loadYaml(bootstrapPath);
}
// The base layer boot adds under the override file when it runs without
// `--config` (Docker image default): config/<NODE_ENV>-config.yml. With
// `--config <file>` that file is the base layer instead.
const baseLayerName = nodeEnv ? `config/${nodeEnv}-config.yml` : null;
if (mode === 'override') {
  const baseLayerPath = baseLayerName ? path.resolve(__dirname, '..', baseLayerName) : null;
  if (baseLayerPath != null && fs.existsSync(baseLayerPath)) {
    try {
      baseConfig = yaml.load(fs.readFileSync(baseLayerPath, 'utf8'));
      basePath = baseLayerPath;
    } catch (e) {
      baseConfig = null;
    }
  }
}

// The shipped defaults, the lowest layer at boot.
let defaultConfig;
try {
  defaultConfig = yaml.load(fs.readFileSync(path.join(__dirname, '../config/default-config.yml'), 'utf8'));
} catch (e) {
  console.error(`check-config: failed to read config/default-config.yml: ${e.message}`);
  process.exit(1);
}

// The paths boot sets above default-config.yml (its 'default-paths' layer,
// config/plugins/paths-config.js): they replace the 'REPLACE ME' paths the
// defaults ship.
const pathsDefaults = require('../config/plugins/paths-config.js');

// The layers in boot's order, lowest first: default-config.yml, the default
// paths, the base layer (the --config file, else config/<NODE_ENV>-config.yml),
// the environment, bootstrap-config.yml, then the override file.
// `operatorConfig` is everything above the shipped defaults: the checks that
// depend on whether the operator set a key (rather than inheriting its
// default) read it, as boot does. Every other check reads `config`, the
// merged configuration boot runs with.
const operatorConfig = merge(merge(merge(baseConfig ?? undefined, envConfig), bootstrapConfig ?? undefined), overrideConfig ?? undefined);
const config = merge(merge(defaultConfig, pathsDefaults), operatorConfig);

function get (dottedPath, from = config) {
  return dottedPath.split('.').reduce((obj, key) => (obj == null ? obj : obj[key]), from);
}

// The boot-side helpers read keys through a config object (`a:b:c` keys).
const configReader = { get: (key) => get(key.split(':').join('.')) };
// Single or multi-core, decided as at boot: the core-identity plugin runs
// before boot loads default-config.yml, so it sees the operator's layers only.
const operatorGet = (key) => get(key.split(':').join('.'), operatorConfig);
const coreIdentityPlugin = require('../config/plugins/core-identity.js');
const coreIdentity = coreIdentityPlugin.deriveCoreIdentity(operatorGet);
const notes = [
  'Files read, lowest precedence first: ' + ['config/default-config.yml', basePath, bootstrapConfig != null ? bootstrapPath : null, overridePath]
    .filter((p) => p != null).join(', ') + '.'
];
for (const p of givenDefaults) {
  notes.push(`Not checked as a --config file: ${p} is the shipped config/default-config.yml, already read as the lowest layer. ` +
    'Boot reads default-config.yml below the default paths (config/plugins/paths-config.js) and your files, never as a base ' +
    'layer: it is left out, as if it had not been given (do not pass it).');
}
if (mode === 'override') {
  notes.push(basePath != null
    ? `Base layer: NODE_ENV=${nodeEnv}, so boot without --config adds ${baseLayerName} under this file (and default-config.yml under both).`
    : `Base layer: none (NODE_ENV=${nodeEnv || '<unset>'} has no config file); boot adds only default-config.yml under this file.`);
  notes.push(envKeys.length > 0
    ? `Environment: ${envKeys.length} variable(s) merged under this file, as at boot (${envKeys.sort().join(', ')}).`
    : 'Environment: no `a__b` variables set; keys can also come from the environment at boot.');
  if (bootstrapConfig != null) notes.push(`Bootstrap layer: ${bootstrapPath} (written by --bootstrap) merged under this file, as at boot.`);
} else {
  notes.push(`Checked as the --config file: boot reads it as its base layer${baseLayerName != null ? ` (${baseLayerName} is then not read)` : ''}, ` +
    'under the environment, bootstrap-config.yml and override-config.yml.');
  notes.push(envKeys.length > 0
    ? `Environment: ${envKeys.length} variable(s) merged above the --config file, as at boot (${envKeys.sort().join(', ')}).`
    : 'Environment: no `a__b` variables set; keys can also come from the environment at boot.');
  if (bootstrapConfig != null) notes.push(`Bootstrap layer: ${bootstrapPath} (written by --bootstrap) merged above the --config file, as at boot.`);
  if (overridePath != null) {
    notes.push(`Override file: ${overridePath} merged above the --config file, as at boot: a key set in both is taken from it.`);
  } else if (overrideSkippedForTests) {
    notes.push('Override file: not read (NODE_ENV=test: boot skips override-config.yml and bootstrap-config.yml).');
  } else {
    notes.push(`Override file: none (${path.join(CONFIG_DIR, 'override-config.yml')} does not exist; boot reads it above the --config file when present).`);
  }
}

function isMissingOrSentinel (v) {
  if (v == null) return true;
  if (typeof v !== 'string') return false;
  if (v === '') return true;
  if (v.includes('REPLACE')) return true;
  if (/\$\{[A-Z_][A-Z0-9_]*\}/.test(v)) return true;
  return false;
}

const problems = [];
const warnings = [];

// Node runtime floor (engines.node is advisory only): a warning, as at boot
// (master.js). The Node checked is the one running this script.
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 24 || (nodeMajor === 24 && nodeMinor < 24)) {
  warnings.push(`Node.js ${process.version} (the one running this check) is below 24.24.0 (security fixes of 2026-12-07): upgrade Node and run \`npm rebuild\`, see INSTALL.md "Node major bumps"; the core warns at every boot on such a Node`);
}

// A required value the platform store may hold (business/src/platformConfig/deferred.ts):
// with no value at all in the files, the boot waits for the store's load (or takes the
// value from this core's boot cache). This script does not read the store: a note says
// where the value must come from instead of a problem. Not on a core that ignores the
// store or pins the key to its files.
// (Modules without a logger only: this script runs without the boiler, so it reads neither the
// store nor the boot cache; `node bin/platform-config.js cache show` shows the cache.)
const storeMayGive = (() => {
  const { SCHEMA, BOOT_REQUIRED_KEYS } = require('../components/business/src/platformConfig/schema.ts');
  const { configStoreSettings, isPinnedLocal } = require('../components/business/src/platformConfig/localSwitch.ts');
  const settings = configStoreSettings(configReader);
  return (key, value) => {
    if (value != null && value !== '') return false;
    if (settings.ignore || !BOOT_REQUIRED_KEYS.includes(key) || !Object.prototype.hasOwnProperty.call(SCHEMA, key) || isPinnedLocal(settings, key)) return false;
    notes.push(`${key}: not in the files: must come from this core's boot cache or the platform store at boot (the core does not start ` +
      'without it; `node bin/platform-config.js cache show` lists the cache): not checked here');
    return true;
  };
})();

// A setting the platform store may hold that the boot does not require
// (access.defaultAuthUrl, oauth.consentUrl, service.account): with no value
// in the files, the running core takes the store's row, which this script
// does not read. Its message is then a note, saying so; a warning on a core
// that ignores the store or pins the key to its files.
function unsetStoreSetting (key, message) {
  const { SCHEMA } = require('../components/business/src/platformConfig/schema.ts');
  const { configStoreSettings, isPinnedLocal } = require('../components/business/src/platformConfig/localSwitch.ts');
  const settings = configStoreSettings(configReader);
  if (!settings.ignore && Object.prototype.hasOwnProperty.call(SCHEMA, key) && !isPinnedLocal(settings, key)) {
    notes.push(`${message} (Not set in the files: the platform store may hold it, set in the portal, Platform configuration; not read here.)`);
  } else {
    warnings.push(message);
  }
}

// service.* required (mirrors REQUIRED_SERVICE_FIELDS in config/plugins/config-validation.js)
const REQUIRED_SERVICE_FIELDS = ['name', 'serial', 'home', 'support', 'terms', 'eventTypes'];
for (const field of REQUIRED_SERVICE_FIELDS) {
  if (isMissingOrSentinel(get(`service.${field}`)) && !storeMayGive(`service.${field}`, get(`service.${field}`))) {
    problems.push(`service.${field} missing or unset`);
  }
}

// auth.* always-required secrets
for (const key of ['adminAccessKey', 'filesReadTokenSecret']) {
  const value = get(`auth.${key}`);
  if (isMissingOrSentinel(value)) {
    problems.push(`auth.${key} missing or unset`);
  } else if (weakSecretReason(value) != null) {
    problems.push(`auth.${key} ${weakSecretReason(value)}: set a long random value of your own`);
  } else if (weakSecretReason(value, { production: true }) != null) {
    warnings.push(`auth.${key} ${weakSecretReason(value, { production: true })}: a production core refuses to boot with it`);
  }
}

// auth.keyRoot: the root of the derived keys (mirrors checkKeyRoot and the
// warnings of config/plugins/config-validation.js).
{
  const { describeKeyRoot } = require('../components/business/src/keys/keyRoot.ts');
  const report = describeKeyRoot(configReader);
  problems.push(...report.problems);
  warnings.push(...report.warnings);
  for (const p of describeKeyRoot(configReader, { production: true }).problems) {
    if (!report.problems.includes(p)) warnings.push(`${p.split(':')[0]}: a production core refuses to boot with it`);
  }
  // The `...Previous` keys of a re-key of stored envelopes (`bin/keys.js rekey-envelopes`).
  const { envelopeKeyProblems } = require('../components/business/src/keys/envelopeKeys.ts');
  problems.push(...envelopeKeyProblems(configReader).map((p) => p.message));
}

// core.secretsKey: this core's key for its own secrets in the platform store
// (mirrors checkKeyRoot of config/plugins/config-validation.js). This script
// does not read the store: whether this core opens the secret rows is told by
// `node bin/platform-config.js secrets status`.
{
  const { describeCoreSecretsKey } = require('../components/business/src/platformConfig/secrets.ts');
  const report = describeCoreSecretsKey(configReader);
  problems.push(...report.problems);
  for (const p of describeCoreSecretsKey(configReader, { production: true }).problems) {
    if (!report.problems.includes(p)) warnings.push(`${p.split(':')[0]}: a production core refuses to boot with it`);
  }
  const value = get('core.secretsKey');
  if (value == null || value === '') {
    notes.push('core.secretsKey is not set: this core runs as before, but its own secrets (SMTP credential, a region\'s SMS provider) cannot be ' +
      'written to the platform store; add a random value of at least 32 characters to set them there');
  }
}

// oauth.stateKey, sso.stateKey: required while their feature is on
// (oauth.consentUrl set, sso.enabled true), optional otherwise; a set value is
// a secret held to the same rule either way (mirrors the REQUIRED_WHEN entries
// and checkOptionalSecrets in config/plugins/config-validation.js).
function checkStateKey (key, featureOn, featureHint) {
  const value = get(key);
  const orOff = featureOn ? `, or ${featureHint}` : ', or leave it empty';
  if (value == null || value === '') {
    if (featureOn) problems.push(`${key} is required: set it to a random value of at least 32 characters (e.g. openssl rand -base64 32)${orOff}`);
  } else if (typeof value !== 'string') {
    problems.push(`${key} must be a string`);
  } else if (isMissingOrSentinel(value)) {
    problems.push(`${key} is a placeholder value: set a long random value of your own${orOff}`);
  } else if (weakSecretReason(value) != null) {
    problems.push(`${key} ${weakSecretReason(value)}: set a long random value of your own${orOff}`);
  } else if (weakSecretReason(value, { production: true }) != null) {
    warnings.push(`${key} ${weakSecretReason(value, { production: true })}: a production core refuses to boot with it`);
  }
}
// Every optional secret of the boot (OPTIONAL_SECRET_PATHS: the state keys,
// auth.accessTokensKey, cluster.peerKey, the rqlite password): empty while
// its feature is off, held to the secret rule once set.
{
  const featureOf = {
    'oauth.stateKey': [typeof get('oauth.consentUrl') === 'string' && get('oauth.consentUrl') !== '',
      'leave oauth.consentUrl empty to turn the authorization flow off'],
    'sso.stateKey': [get('sso.enabled') === true, 'set sso.enabled: false']
  };
  for (const key of bootValidation.OPTIONAL_SECRET_PATHS.map((p) => p.split(':').join('.'))) {
    const [featureOn, featureHint] = featureOf[key] ?? [false, ''];
    checkStateKey(key, featureOn, featureHint);
  }
}

// cluster.peerAuth: the core-to-core credential. A signing mode needs
// cluster.peerKey, and it must not be the admin key (mirrors checkPeerAuth in
// config-validation.js). A multi-core node still sending the admin key gets
// the boot's warning (peerAuthWarnings).
{
  const { peerAuthConfigProblems, peerAuthAdminKeyWarning } = require('../components/business/src/auth/peerSignature.ts');
  for (const p of peerAuthConfigProblems((k) => get(k.replace(/:/g, '.')))) problems.push(p.message);
  const adminKeySent = peerAuthAdminKeyWarning({ get: (key) => key === 'core:isSingleCore' ? coreIdentity.isSingleCore : configReader.get(key) });
  if (adminKeySent != null) warnings.push(adminKeySent);
}

// auth.trustedApps: required at boot, every entry must parse (same parser as
// the server).
{
  const { parseTrustedApps } = require('../components/business/src/auth/trustedApps.ts');
  const value = get('auth.trustedApps');
  if (typeof value !== 'string' || value.trim() === '') {
    if (!storeMayGive('auth.trustedApps', value)) {
      problems.push("auth.trustedApps missing or empty (list your auth UI and app origins, e.g. '*@https://account.example.com')");
    }
  } else {
    for (const error of parseTrustedApps(value).errors) problems.push(`auth.trustedApps: ${error}`);
  }
}

// access.returnOrigins: optional; when set, a string whose every entry parses
// (same parser and rule as the server's boot check).
{
  const { parseTrustedApps } = require('../components/business/src/auth/trustedApps.ts');
  const value = get('access.returnOrigins');
  if (value != null) {
    if (typeof value !== 'string') problems.push('access.returnOrigins must be a string of comma-separated <appId>@<origin> entries');
    else for (const error of parseTrustedApps(value).errors) problems.push(`access.returnOrigins: ${error}`);
  }
}

// The layers highest first, named like boot's scopes.
const layers = [['override-file', overrideConfig], ['bootstrap-file', bootstrapConfig], ['env', envConfig],
  ['base', baseConfig], ['default-file', defaultConfig]];
// Every layer boot reads, highest first: the default paths sit between the
// base layer and default-config.yml.
const bootLayers = [...layers.slice(0, -1), ['default-paths', pathsDefaults], layers[layers.length - 1]];
// Each layer named as the notes printed with the result name it.
const layerLabels = {
  'override-file': `the override file ${overridePath}`,
  'bootstrap-file': `the bootstrap layer ${bootstrapPath}`,
  env: 'the environment',
  base: `the ${mode === 'config' ? '--config file' : 'base layer'} ${basePath}`,
  'default-paths': 'the default paths (config/plugins/paths-config.js)',
  'default-file': 'config/default-config.yml'
};
// The layer boot takes a value from: the highest one holding it.
function layerOf (keyPath) {
  for (const [scope, layer] of bootLayers) {
    if (layer == null) continue;
    const value = keyPath.reduce((obj, key) => (obj == null ? obj : obj[key]), layer);
    if (value !== undefined) return scope;
  }
  return null;
}

// services.email.enabled and services.email.send<Kind>: booleans, and the
// former object form of `enabled` refused in every layer (the same check as
// checkEmailSwitches in config/plugins/config-validation.js, one predicate).
{
  const { describeEmailSwitches } = require('../components/business/src/emails/mailCapability.ts');
  const layerInfo = { 'override-file': overridePath, 'bootstrap-file': bootstrapPath, base: basePath, 'default-file': 'config/default-config.yml' };
  const switchLayers = layers.filter(([, layer]) => layer != null).map(([scope, layer]) => ({
    scope,
    info: layerInfo[scope] != null ? 'From file: ' + layerInfo[scope] : '',
    email: get('services.email', layer)
  }));
  for (const p of describeEmailSwitches(switchLayers)) problems.push(p.message);
}

// auth.passwordResetPageURL: required while the password-reset mail is
// switched on (services.email.enabled and services.email.sendResetPassword)
{
  const { isMailKindSwitchedOnInConfig } = require('../components/business/src/emails/mailCapability.ts');
  if (isMailKindSwitchedOnInConfig(configReader, 'resetPassword') && isMissingOrSentinel(get('auth.passwordResetPageURL')) &&
    !storeMayGive('auth.passwordResetPageURL', get('auth.passwordResetPageURL'))) {
    problems.push('auth.passwordResetPageURL missing or unset (required unless services.email.sendResetPassword is false)');
  }
}

// auth.emailVerificationPageURL, with boot's own predicate
// (describeVerificationMail): a PROBLEM only when the operator set
// `services.email.sendVerifyEmail` themselves (mirrors REQUIRED_WHEN in
// config/plugins/config-validation.js). When the key is inherited from the
// shipped default (true), a missing page URL turns the feature off with a
// warning at every boot instead. Whether it is inherited is decided like
// boot's getScopeAndValue: the first layer, highest first, where the key
// resolves. A plain `services.email.enabled: true` holds no `sendVerifyEmail`,
// so the key resolves in the defaults and is inherited, as at boot.
{
  const { describeVerificationMail } = require('../components/business/src/emails/mailCapability.ts');
  const scopedReader = {
    get: configReader.get,
    getScopeAndValue: (key) => {
      for (const [scope, layer] of layers) {
        if (layer == null) continue;
        const value = get(key.split(':').join('.'), layer);
        if (value !== undefined) return { value, scope, info: '' };
      }
      return null;
    }
  };
  const status = describeVerificationMail(scopedReader);
  if (status.reason === 'missing-page-url') {
    if (status.explicit) {
      if (!storeMayGive('auth.emailVerificationPageURL', get('auth.emailVerificationPageURL'))) {
        problems.push('auth.emailVerificationPageURL missing or unset (required when services.email.sendVerifyEmail is true)');
      }
    } else {
      warnings.push('auth.emailVerificationPageURL missing or unset: email verification is on by default and stays off (with a warning at every boot) until this URL is set. Set it to the /verify-email page of your auth UI, or set services.email.sendVerifyEmail: false.');
    }
  }
}

// account.emailVerification.requireAtRegistration: the registration email
// gate mails a code on every sign-up, so it needs a complete mail config
// (mirrors checkEmailVerificationGate in config/plugins/config-validation.js,
// with the same predicate).
if (get('account.emailVerification.requireAtRegistration') === true) {
  const { describeMailCapability } = require('../components/business/src/emails/mailCapability.ts');
  const capability = describeMailCapability(configReader);
  for (const p of capability.problems) {
    problems.push(p.endsWith('missing or unset')
      ? `${p} (required by the registration email gate with method ${capability.method})`
      : `account.emailVerification.requireAtRegistration is true but ${p}`);
  }
}

// services.email.mergeLanguage: a known value, and a warning for Mandrill
// without it (the same predicate as checkMergeLanguage and collectWarnings in
// config/plugins/config-validation.js).
{
  const { describeMergeLanguage } = require('../components/business/src/emails/mailCapability.ts');
  const report = describeMergeLanguage(configReader);
  problems.push(...report.problems);
  warnings.push(...report.warnings);
}

// services.email.templateLinkHosts: the same predicate as
// checkTemplateLinkHosts in config/plugins/config-validation.js.
{
  const { templateLinkHostsProblems } = require('../components/business/src/emails/sensitiveTemplates.ts');
  problems.push(...templateLinkHostsProblems(configReader));
}

// platform.piiHmacKey: required when PlatformDB PII is hashed, the
// default-config value of platform.piiMode (mirrors REQUIRED_WHEN in
// config/plugins/config-validation.js)
{
  const piiMode = get('platform.piiMode');
  const key = get('platform.piiHmacKey');
  if (piiMode === 'hashed' && (typeof key !== 'string' || isMissingOrSentinel(key))) {
    problems.push('platform.piiHmacKey missing or unset (required when platform.piiMode is hashed, the default): ' +
      'base64 of 32 random bytes, the same value on every core');
  } else if (piiMode === 'hashed' && weakSecretReason(key) != null) {
    problems.push(`platform.piiHmacKey ${weakSecretReason(key)}: base64 of 32 random bytes of your own`);
  } else if (piiMode === 'hashed' && weakSecretReason(key, { production: true }) != null) {
    warnings.push(`platform.piiHmacKey ${weakSecretReason(key, { production: true })}: a production core refuses to boot with it`);
  }
}

// letsEncrypt.atRestKey: required when letsEncrypt.enabled is true
// (letsEncrypt.email is optional: the ACME account then has no contact)
if (get('letsEncrypt.enabled') === true) {
  const key = get('letsEncrypt.atRestKey');
  if (isMissingOrSentinel(key)) {
    problems.push('letsEncrypt.atRestKey missing or unset (required when letsEncrypt.enabled is true)');
  } else if (weakSecretReason(key) != null) {
    problems.push(`letsEncrypt.atRestKey ${weakSecretReason(key)}: base64 of 32 random bytes of your own`);
  } else if (weakSecretReason(key, { production: true }) != null) {
    warnings.push(`letsEncrypt.atRestKey ${weakSecretReason(key, { production: true })}: a production core refuses to boot with it`);
  }
}
// letsEncrypt.atRestKeyPrevious: the former key during a rotation (mirrors
// checkKeyRoot of config-validation.js; its secret rule is that of the
// optional secrets below). This script does not read the platform store:
// which rows open under which key is told by `node bin/certificates.js status`,
// and a core logs, at its start, a row that opens under neither key.
{
  const { atRestKeyPreviousProblems } = require('../components/business/src/acme/atRestKeys.ts');
  problems.push(...atRestKeyPreviousProblems((key) => configReader.get(key)));
  const previous = get('letsEncrypt.atRestKeyPrevious');
  if (typeof previous === 'string' && previous !== '') {
    notes.push('letsEncrypt.atRestKeyPrevious is set (a rotation of letsEncrypt.atRestKey): the certificate rows are not checked here; ' +
      '`node bin/certificates.js status` says under which key each opens. Remove it once every row is under letsEncrypt.atRestKey.');
  }
}
// ...but a placeholder left in it still stops the boot (REPLACE scan of enabled blocks)
const leEmail = get('letsEncrypt.email');
if (get('letsEncrypt.enabled') === true && typeof leEmail === 'string' && leEmail !== '' && isMissingOrSentinel(leEmail)) {
  problems.push('letsEncrypt.email holds a placeholder: set a real address or remove the key');
}

// sso.*: third-party sign-in (OIDC relying party): the checks of the boot
// (components/sso/src/configCheck.ts, with the sso.landingPageURL requirement;
// sso.stateKey is checked above with the other state keys).
{
  const { describeSsoConfig } = require('../components/sso/src/configCheck.ts');
  problems.push(...describeSsoConfig({ get: (p) => get(p.split(':').join('.')) }, { stateKey: false }));
}

// DNS topology consistency (mirrors checkDnsTopologyConsistency in
// config/plugins/config-validation.js). dnsLess.isActive DEFAULTS to true
// (default-config.yml), so a dns-active config must set it to false: absent
// is just as broken as true.
if (get('dns.active') === true && get('dnsLess.isActive') !== false) {
  problems.push('dns.active is true but dnsLess.isActive is not explicitly false — ' +
    'the API would route path-style and reserved subdomains (reg/access/mfa) plus ' +
    'per-user subdomains would misroute. Add `dnsLess:\n  isActive: false`');
}

// dns.domain set, dnsLess.isActive left out (mirrors
// checkDnsLessExplicit in config/plugins/config-validation.js): read in the
// operator's layers, as boot reads it.
{
  const message = coreIdentityPlugin.dnsLessUnsetProblem(operatorGet);
  if (message != null) problems.push(message);
}

// storages.base.engine + matching engine config block. The engine and the
// connection settings default to a local PostgreSQL (default-config.yml). An
// empty password is accepted at boot (a server with trust or peer
// authentication needs none), so it is only a warning here; a placeholder left
// in it stops the boot.
if (isMissingOrSentinel(get('storages.base.engine'))) {
  problems.push('storages.base.engine missing or unset');
} else if (get('storages.base.engine') === 'postgresql') {
  for (const key of ['host', 'port', 'database', 'user']) {
    if (isMissingOrSentinel(get(`storages.engines.postgresql.${key}`))) {
      problems.push(`storages.engines.postgresql.${key} missing or unset`);
    }
  }
  const password = get('storages.engines.postgresql.password');
  if (password == null || password === '') {
    warnings.push('storages.engines.postgresql.password is empty: the core connects without a password, which only works when the PostgreSQL server trusts it (trust or peer authentication).');
  } else if (isMissingOrSentinel(password)) {
    problems.push('storages.engines.postgresql.password holds a placeholder: set the real password');
  }
}

// storages.engines.postgresql.statementTimeoutMs / idleInTransactionTimeoutMs:
// the same check master.js runs at boot (integers >= 0; a warning below 1000 ms).
try {
  const { describePgTimeLimits } = require('../storages/engines/postgresql/src/timeLimits.ts');
  const report = describePgTimeLimits(get('storages.engines.postgresql'));
  for (const p of report.problems) problems.push(`${p.path.join('.')} ${p.message}.`);
  for (const w of report.warnings) warnings.push(w);
} catch (err) {
  warnings.push(`storages.engines.postgresql time limits could not be checked here (${err.message}); master.js still checks them at boot.`);
}

// limits.*: the same check master.js runs at boot.
try {
  const { describeLimits } = require('../components/business/src/limits/accountLimits.ts');
  const report = describeLimits(configReader.get);
  for (const p of report.problems) problems.push(`${p.path.join('.')} ${p.message}.`);
  for (const w of report.warnings) warnings.push(w);
} catch (err) {
  warnings.push(`limits could not be checked here (${err.message}); master.js still checks them at boot.`);
}

// storages.series.engine: postgresql needs a PostgreSQL base engine (mirrors
// checkSeriesEngineDependency in config/plugins/config-validation.js). The
// series engine defaults to postgresql, so a file that only switches the base
// engine to SQLite is refused too.
{
  const baseEngine = get('storages.base.engine');
  const seriesEngine = get('storages.series.engine');
  if (!isMissingOrSentinel(baseEngine) && baseEngine !== 'postgresql' && seriesEngine === 'postgresql') {
    problems.push(`storages.series.engine=postgresql requires storages.base.engine: postgresql (got "${baseEngine}"); with a SQLite base set storages.series.engine: sqlite or influxdb (the series engine defaults to postgresql)`);
  }
}

// storages.platform.engine: rqlite (default, multi-core capable) or
// postgresql (single-core dnsLess diskless shape; mirrors
// checkPlatformEngineTopology in config/plugins/config-validation.js)
{
  const platformEngine = get('storages.platform.engine');
  if (platformEngine && platformEngine !== 'rqlite' && platformEngine !== 'postgresql') {
    problems.push(`storages.platform.engine="${platformEngine}" but only "rqlite" or "postgresql" are supported`);
  }
  if (platformEngine === 'postgresql') {
    if (get('dnsLess.isActive') !== true) {
      problems.push('storages.platform.engine=postgresql requires dnsLess.isActive: true (single-core only; multi-core keeps rqlite)');
    }
    if (get('storages.base.engine') !== 'postgresql') {
      problems.push('storages.platform.engine=postgresql requires storages.base.engine: postgresql (full PG mode)');
    }
    if (get('dns.active') === true) {
      problems.push('storages.platform.engine=postgresql cannot run with dns.active: true (embedded DNS implies multi-core / per-user subdomains)');
    }
    if (get('cluster.discoveryEnabled') === true) {
      problems.push('storages.platform.engine=postgresql cannot run with cluster.discoveryEnabled: true (multi-core rqlite discovery)');
    }
  }
}

// dnsLess.isActive or dns.active: a single core cannot route without at
// least one. A multi-core member (classified as boot does, see
// config/plugins/core-identity.js) may run neither: its per-user names are
// resolved by the embedded DNS of a peer core, or by an external DNS. Boot
// accepts that topology, so it is a warning there.
{
  const dnsLessOn = get('dnsLess.isActive') === true;
  const dnsOn = get('dns.active') === true;
  if (!dnsLessOn && !dnsOn) {
    if (coreIdentity.isSingleCore === false) {
      warnings.push('Neither dnsLess.isActive nor dns.active is true: this multi-core member runs no DNS of its own, ' +
        `so user → core resolution (per-user names under ${get('dns.domain') || 'the platform domain'}) must be served by a peer core's ` +
        'embedded DNS (dns.active: true there) or by an external DNS.');
    } else {
      problems.push('Neither dnsLess.isActive nor dns.active is true — server cannot resolve user → core');
    }
  }
  // A DNSless multi-core member (core.url set, dnsLess left to its default, the
  // shape `bootstrap new-core --url` writes) routes path-style without a
  // public URL of its own: boot derives its service URLs from core.url.
  if (dnsLessOn && coreIdentity.isSingleCore !== false && isMissingOrSentinel(get('dnsLess.publicUrl'))) {
    problems.push('dnsLess.publicUrl missing or unset (required when dnsLess.isActive)');
  }
  if (dnsOn && isMissingOrSentinel(get('dns.domain'))) {
    problems.push('dns.domain missing or unset (required when dns.active)');
  }
}

// hostedSites: shape only (this script has no database and does not read the
// site folders; master.js checks the folders and the usernames at boot).
try {
  const { describeHostedSites, hostedSitesInputFromConfig } = require('../components/business/src/hostedSites.ts');
  const report = describeHostedSites(hostedSitesInputFromConfig(configReader));
  for (const p of report.problems) problems.push(p);
  for (const w of report.warnings) warnings.push(w);
  // What only boot can check: an account (or a core) holding a site's name.
  const { hostedSiteNames } = require('../components/business/src/hostedSites.ts');
  const siteNames = hostedSiteNames(configReader);
  if (siteNames.length > 0) {
    notes.push(`Hosted site name(s) ${siteNames.map((n) => `'${n}'`).join(', ')}: not checked against the accounts here (no database). A site name must not be the username of an account of the platform nor a core id: the core refuses to boot otherwise. Check a name on a running core with GET /reg/<name>/check_username (\`reserved: true\` when an account holds it or the name is otherwise reserved) before adding the site.`);
  }
} catch (err) {
  warnings.push(`hostedSites could not be checked here (${err.message}); master.js still checks it at boot.`);
}

// The hostings hierarchy: a row of the platform store (not read here) replaces the files' one whole.
if (configReader.get('hostings') != null) {
  notes.push('hostings is declared in the files: the platform store may hold a value that replaces this one on every core (bin/platform-config.js get hostings).');
}

// Setup and administration keys (portal.site names a configured hosted site,
// setup.*, auth.adminAccessKeyScope, admin.session.*, admin.localPolicy,
// admin.lockdown, admin.scriptTokens.*, portal.customCapabilities,
// platform.configStore): the boot-time rule.
try {
  const { describeAdminConfig } = require('../components/business/src/admin/config.ts');
  const report = describeAdminConfig(configReader);
  for (const p of report.problems) problems.push(p.message);
  for (const w of report.warnings) warnings.push(w);
  // A clear-text portal origin is accepted for administrator sessions:
  // fine on a loopback address (development), worth a word anywhere else.
  const isLoopback = (h) => h === 'localhost' || h.endsWith('.localhost') || h === '[::1]' || /^127\./.test(h);
  const clearText = [report.value.portal.url, ...report.value.portal.allowedOrigins]
    .filter((u) => u != null)
    .filter((u) => { const { protocol, hostname } = new URL(u); return protocol === 'http:' && !isLoopback(hostname); });
  for (const u of clearText) {
    warnings.push(`the portal origin ${new URL(u).origin} (portal.url or portal.cors.allowedOrigins) uses http: administrator sessions opened from it travel in clear. Serve that portal over https.`);
  }
  // dnsLess: every hosted site is served on the API's origin, the portal's
  // too, so a script of another site can read the administrator session the
  // portal keeps in that origin's sessionStorage.
  const portalSite = report.value.portal.site;
  if (portalSite != null && configReader.get('dnsLess:isActive') === true) {
    const { hostedSiteNames } = require('../components/business/src/hostedSites.ts');
    const others = hostedSiteNames(configReader).filter((n) => n !== portalSite);
    if (others.length > 0) {
      warnings.push(`portal.site '${portalSite}' shares this platform's origin with the hosted site(s) ${others.map((n) => `'${n}'`).join(', ')} (dnsLess): their pages can read the administrator session of the portal. Host there only sites you would trust with it, or use the DNS topology, where each site has its own origin.`);
    }
  }
} catch (err) {
  warnings.push(`the setup and administration keys could not be checked here (${err.message}); boot still checks them.`);
}

// audit.platformTrail.filter: the shape boot refuses, and names that select nothing.
try {
  const { checkPlatformTrailFilter } = require('../config/plugins/config-validation.js');
  const found = [];
  checkPlatformTrailFilter(configReader, found);
  for (const p of found) problems.push(p.message);
  const { unknownFilterMethods } = require('../components/audit/src/validation.ts');
  const unknown = unknownFilterMethods(configReader.get('audit:platformTrail:filter'));
  if (unknown.length > 0) warnings.push("'audit.platformTrail.filter' names methods that do not exist: " + unknown.map((m) => JSON.stringify(m)).join(', ') + '. They select nothing.');
} catch (err) {
  warnings.push(`audit.platformTrail.filter could not be checked here (${err.message}); boot still checks it.`);
}

// audit.platformTrail.retentionDays and pruneOnlyExported: the values boot
// refuses, and the advisories (under a year; public calls kept with no
// retention; a retention or an export watermark that cannot apply).
try {
  const { describePlatformTrailRetention } = require('../components/audit/src/platformTrailRetention.ts');
  const report = describePlatformTrailRetention(configReader);
  for (const p of report.problems) problems.push(p.message);
  for (const w of report.warnings) warnings.push(w);
} catch (err) {
  warnings.push(`audit.platformTrail.retentionDays could not be checked here (${err.message}); boot still checks it.`);
}

// audit.accountTrails.retentionDays: the values boot refuses, and the
// advisories (under a year; a record of a cut that would not be kept; the chain
// off; the kept trails of erased accounts cut too).
try {
  const { describeAccountTrailsRetention } = require('../components/audit/src/accountTrailsRetention.ts');
  const report = describeAccountTrailsRetention(configReader);
  for (const p of report.problems) problems.push(p.message);
  for (const w of report.warnings) warnings.push(w);
} catch (err) {
  warnings.push(`audit.accountTrails.retentionDays could not be checked here (${err.message}); boot still checks it.`);
}

// adapterRoutes: shape only (the `adapter` account check needs the database;
// master.js runs it at boot).
try {
  const { describeAdapterRoutes, adapterRoutesInputFromConfig } = require('../components/business/src/adapterRoutes.ts');
  const report = describeAdapterRoutes(adapterRoutesInputFromConfig(configReader));
  for (const p of report.problems) problems.push(p);
  for (const w of report.warnings) warnings.push(w);
} catch (err) {
  warnings.push(`adapterRoutes could not be checked here (${err.message}); master.js still checks it at boot.`);
}

// access.defaultAuthUrl: not required at boot (master.js starts fine
// without it) but the /reg/access flow silently returns `authUrl: null`,
// which leaves every SDK unable to open the auth popup. Surface as a
// warning so hand-written configs that forgot this key are caught here
// instead of at the implementer's first sign-in attempt.
if (isMissingOrSentinel(get('access.defaultAuthUrl'))) {
  unsetStoreSetting('access.defaultAuthUrl', 'access.defaultAuthUrl missing or unset — /reg/access responses will carry authUrl=null, breaking SDK sign-in flows. Set this to the URL of your app-web-user-account deployment (e.g. https://account.pryv.me/auth).');
}

// service.account: the account app root, served in service info. Without it
// the sign-in button's "Manage my account" link has to guess the address from
// the auth page URL.
if (!isMissingOrSentinel(get('access.defaultAuthUrl')) && isMissingOrSentinel(get('service.account'))) {
  unsetStoreSetting('service.account', 'service.account is not set — clients cannot link to the account pages. Set it to the root URL of your app-web-user-account deployment (the access.defaultAuthUrl without its trailing /auth).');
}

// oauth.consentUrl: not required at boot (OAuth has no enable flag and a core
// that does not use it runs fine without it), but GET /oauth2/authorize answers
// 500 while it is empty. Same rule as the boot warning: reported whenever the
// OAuth routes mount, i.e. an issuer can be derived (oauth.issuer,
// dnsLess.publicUrl, or service.api, which dns.domain provides).
{
  const { CONSENT_URL_WARNING, isConsentUrlSet } = require('../components/oauth2/src/consentUrlCheck.ts');
  const oauthMounted = ['oauth.issuer', 'dnsLess.publicUrl', 'service.api', 'dns.domain']
    .some((key) => !isMissingOrSentinel(get(key)));
  const consentUrl = get('oauth.consentUrl');
  if (oauthMounted && (!isConsentUrlSet(consentUrl) || isMissingOrSentinel(consentUrl))) {
    unsetStoreSetting('oauth.consentUrl', CONSENT_URL_WARNING);
  }
}

// oauth.issuer host: on a platform with the embedded DNS, a name this core
// answers and holds a certificate for. Same function as the boot warning. An
// issuer that can never work (not a URL, a label routed elsewhere) is a
// problem here, stricter than the boot (which starts and warns), so a gate on
// the exit code catches it; a host that may not resolve or be certified is a
// warning, as at boot.
{
  const { issuerHostReport } = require('../components/oauth2/src/issuerHostCheck.ts');
  const report = issuerHostReport(configReader);
  for (const p of report.problems) problems.push(`${p} (the core boots with it and warns at every boot, but OAuth cannot work)`);
  for (const w of report.warnings) warnings.push(w);
}

// oauth.audienceBoundSessions: a boolean, or the strings true / false (the boot
// refuses anything else).
{
  const { audienceBoundSessionsProblem } = require('../components/oauth2/src/audienceBinding.ts');
  const message = audienceBoundSessionsProblem(get('oauth.audienceBoundSessions'));
  if (message != null) problems.push(message);
}

// oauth.perUserIssuer: a boolean, on the DNS topology with dns.domain only (the
// boot refuses it elsewhere). That the consent UI accepts pryvApi on every
// account host cannot be checked here.
{
  const { perUserIssuerProblems } = require('../components/oauth2/src/perUserIssuer.ts');
  for (const p of perUserIssuerProblems(configReader)) problems.push(p);
}

// oauth.clientMetadataDocuments: the same shape check as the boot. The
// template's scope is checked against the OAuth extension's grammar when the
// core starts (this script does not load the extension).
{
  const { describeClientMetadataConfig } = require('../components/oauth2/src/clientMetadataConfig.ts');
  const report = describeClientMetadataConfig(get('oauth.clientMetadataDocuments'));
  for (const p of report.problems) problems.push(p);
  for (const w of report.warnings) warnings.push(w);
}

// oauth.clientRegistration: the same check as the boot (mode curated or
// delegated, `open` refused; the level policies). Whether an OAuth extension
// is installed is read from customExtensions.oauthExtension (this script does
// not load it, nor check the scope templates against its grammar).
{
  const { describeClientRegistrationConfig } = require('../components/oauth2/src/clientValidation.ts');
  const ext = get('customExtensions.oauthExtension');
  const report = describeClientRegistrationConfig(get('oauth.clientRegistration'),
    { extensionInstalled: typeof ext === 'string' && ext.trim() !== '' });
  for (const p of report.problems) problems.push(p);
  for (const w of report.warnings) warnings.push(w);
}

// The developer space settings (oauth.developerTerms,
// oauth.clientRegistration.limits / audiences): the same check as the boot.
{
  const { describeDeveloperConfig } = require('../components/oauth2/src/developer/config.ts');
  const report = describeDeveloperConfig(configReader);
  for (const p of report.problems) problems.push(p.message);
  for (const w of report.warnings) warnings.push(w);
}

// services.mfa: the same check master.js runs at boot, on the merged
// configuration: a partial block is judged by the configuration it produces.
try {
  const { describeMfaConfig } = require('../components/business/src/mfa/configCheck.ts');
  const mfa = describeMfaConfig(get('services.mfa'));
  for (const p of mfa.problems) problems.push(`${p.path.join('.')}: ${p.message}`);
  for (const w of mfa.warnings) warnings.push(w);
} catch (err) {
  warnings.push(`services.mfa could not be checked here (${err.message}); master.js still checks it at boot.`);
}

// cmc (allowedPrivateHosts, trustedPeers, allowedPeerHosts): the same check as
// the boot.
{
  const { describeCmcConfig } = require('../components/business/src/outbound/peerFetch.ts');
  const report = describeCmcConfig(get('cmc'), get('cluster.allowInsecurePeerUrl') === true);
  for (const p of report.problems) problems.push(p.message);
  for (const w of report.warnings) warnings.push(w);
}

// account.autoDeletion: the same check master.js runs at boot, judged on the
// configuration the file produces over the shipped defaults.
if (get('account.autoDeletion') != null) {
  try {
    const defaults = yaml.load(fs.readFileSync(path.join(__dirname, '../config/default-config.yml'), 'utf8'));
    const effective = merge(defaults, config);
    const reader = { get: (key) => get(key.replace(/:/g, '.'), effective) };
    const { describeAutoDeletionConfig } = require('../components/business/src/autoDeletion/config.ts');
    const { describeMailCapability } = require('../components/business/src/emails/mailCapability.ts');
    const report = describeAutoDeletionConfig(get('account.autoDeletion'), {
      accessTrackingActive: get('accessTracking.isActive', effective) !== false,
      mailOk: describeMailCapability(reader).ok,
      accountAppSet: !isMissingOrSentinel(get('service.account', effective))
    });
    for (const p of report.problems) problems.push(`${p.path.join('.')}: ${p.message}`);
    for (const w of report.warnings) warnings.push(w);
  } catch (err) {
    warnings.push(`account.autoDeletion could not be checked here (${err.message}); master.js still checks it at boot.`);
  }
}

// accountErasure.ledger: the same check master.js runs at boot (retention
// under a year warned).
if (get('accountErasure.ledger') != null) {
  try {
    const { describeErasureLedgerConfig } = require('../components/business/src/erasureLedger/config.ts');
    const report = describeErasureLedgerConfig(get('accountErasure.ledger'));
    for (const p of report.problems) problems.push(`${p.path.join('.')} ${p.message}`);
    for (const w of report.warnings) warnings.push(w);
    // Its key without accountErasure.ledger.hmacKey: from the key root, which a core must have (the auth.keyRoot error above).
  } catch (err) {
    warnings.push(`accountErasure.ledger could not be checked here (${err.message}); master.js still checks it at boot.`);
  }
}

// account.storageUsed.intervalHours: the same check master.js runs at boot.
{
  const v = get('account.storageUsed.intervalHours');
  if (v != null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
    problems.push('account.storageUsed.intervalHours must be a number of hours >= 0 (0 turns the storage-size job off).');
  }
}

// auth.passwordCheckConcurrency / passwordCheckQueue: the same check master.js
// runs at boot (integers >= 0; a warning when the concurrency is not below the
// thread pool size).
try {
  const { describePasswordCheckLimit } = require('../components/business/src/auth/passwordCheckLimit.ts');
  const report = describePasswordCheckLimit(get('auth'));
  for (const p of report.problems) problems.push(`${p.path.join('.')} ${p.message}.`);
  for (const w of report.warnings) warnings.push(w);
} catch (err) {
  warnings.push(`auth.passwordCheckConcurrency could not be checked here (${err.message}); master.js still checks it at boot.`);
}

// http.trustedProxies: the same check master.js runs at boot (every entry an
// IP, a CIDR or a proxy-addr name; loopback needed while HFS workers run).
try {
  const { checkTrustedProxiesConfig } = require('../components/middleware/src/clientIp.ts');
  const report = checkTrustedProxiesConfig(get('http.trustedProxies'), get('cluster.hfsWorkers'));
  for (const p of report.problems) problems.push(p.message);
  for (const w of report.warnings) warnings.push(w);
} catch (err) {
  warnings.push(`http.trustedProxies could not be checked here (${err.message}); master.js still checks it at boot.`);
}

// core.id grammar and, on a multi-core member, its core URL (explicit or
// derived) as a peer URL (mirrors checkCoreIdentity in
// config/plugins/config-validation.js).
// A multi-core node (core.ip set) that spawns its own rqlited without Raft TLS
// is a problem: the node refuses to start (same rule as the boot validation).
{
  const { coreIdProblem, peerUrlProblem, insecurePeerUrlAllowed } = require('../components/platform/src/coreIdentity.ts');
  if (get('core.id') != null) {
    const p = coreIdProblem(get('core.id'));
    if (p != null) problems.push(p);
  }
  if (coreIdentity.isSingleCore === false && coreIdentity.coreUrl) {
    const p = peerUrlProblem(coreIdentity.coreUrl, { allowInsecure: insecurePeerUrlAllowed(configReader) });
    if (p != null) problems.push(p);
  }
  const { raftTlsProblem } = require('../storages/engines/rqlite/src/rqliteProcess.ts');
  const raftProblem = raftTlsProblem({
    coreIp: get('core.ip'),
    tls: get('storages.engines.rqlite.tls'),
    external: get('storages.engines.rqlite.external'),
    platformEngine: get('storages.platform.engine')
  });
  if (raftProblem != null) problems.push(raftProblem);
  // storages.engines.rqlite.joinAddresses without core.ip (no DNS discovery):
  // the core's rqlited refuses to start (same rule as rqlite's start).
  const { joinWithoutCoreIpProblem } = require('../storages/engines/rqlite/src/rqliteProcess.ts');
  const joinProblem = joinWithoutCoreIpProblem({
    joinAddresses: get('storages.engines.rqlite.joinAddresses'),
    coreIp: get('core.ip'),
    dnsDomain: get('dns.domain') || null,
    discoveryEnabled: get('cluster.discoveryEnabled') === true,
    external: get('storages.engines.rqlite.external'),
    platformEngine: get('storages.platform.engine')
  });
  if (joinProblem != null) problems.push(joinProblem);
  // A malformed storages.engines.rqlite.joinAddresses: the start of the core's
  // own rqlited refuses it, with this message.
  const { joinAddressesProblem } = require('../storages/engines/rqlite/src/rqliteProcess.ts');
  if ((get('storages.platform.engine') || 'rqlite') === 'rqlite' && get('storages.engines.rqlite.external') !== true) {
    const malformed = joinAddressesProblem(get('storages.engines.rqlite.joinAddresses'));
    if (malformed != null) problems.push(malformed);
  }
}

// service.api / register / access neither set nor derivable from a public URL:
// the boot refuses it (checkDerivedServiceUrls in
// config/plugins/config-validation.js, given core.url as the core-identity
// plugin leaves it). Not judged with serviceInfoUrl: the boot fetches them there.
if (isMissingOrSentinel(get('serviceInfoUrl'))) {
  const found = [];
  bootValidation.checkDerivedServiceUrls({ get: (key) => key === 'core:url' ? coreIdentity.coreUrl : configReader.get(key) }, found);
  for (const p of found) problems.push(p.message);
}

// integrity.algorithm: the checksums of events and accesses (attachments: always sha256);
// md5 and sha1 are refused (mirrors checkIntegrityAlgorithm in
// config/plugins/config-validation.js).
{
  const algorithm = get('integrity.algorithm');
  const { integrityAlgorithmProblem } = require('../components/business/src/integrity/algorithms.ts');
  const p = integrityAlgorithmProblem(algorithm);
  if (p != null) problems.push(p);
}

// custom.systemStreams: the same loader boot runs (config/plugins/systemStreams),
// which refuses an invalid custom stream and any "other" stream.
{
  const value = get('custom.systemStreams');
  if (value != null) {
    const store = new (require('nconf').Provider)();
    store.use('memory');
    store.set('custom:systemStreams', value);
    try {
      require('../config/plugins/systemStreams').load(store);
    } catch (e) {
      problems.push(e.message);
    }
  }
}

// storages.engines.rqlite.url: the spawned rqlited's HTTP API listens on
// 127.0.0.1 unless httpBindAddr is set, so the core's own client must use loopback.
{
  const url = get('storages.engines.rqlite.url');
  const platformEngine = get('storages.platform.engine') || 'rqlite';
  if (platformEngine === 'rqlite' && url != null &&
      get('storages.engines.rqlite.external') !== true &&
      get('storages.engines.rqlite.httpBindAddr') == null) {
    let host = null;
    let port = '4001';
    try {
      const u = new URL(url);
      host = u.hostname;
      if (u.port) port = u.port;
    } catch (e) { /* reported below */ }
    if (host !== '127.0.0.1' && host !== 'localhost') {
      warnings.push(`storages.engines.rqlite.url="${url}" is not a loopback address, but rqlite's HTTP API listens on 127.0.0.1 ` +
        `unless storages.engines.rqlite.httpBindAddr is set: the core would not reach its platform database. Use http://127.0.0.1:${port}.`);
    }
  }
}

// storages.engines.rqlite.tls: the node certificate (Raft TLS). Same lines as
// the boot (business/src/bootstrap/nodeCertRenewer.ts): a third of its
// lifetime left or under 7 days, a warning (the master renews it); expired,
// or its key not the certificate's (a renewal cut while installing), a problem.
{
  const tls = get('storages.engines.rqlite.tls');
  if (tls != null && typeof tls === 'object' && typeof tls.certFile === 'string') {
    try {
      const fs = require('node:fs');
      const crypto = require('node:crypto');
      const { certStatus, bootstrapLayout, interruptedInstallProblem } = require('../components/business/src/bootstrap/nodeCertRenewer.ts');
      const status = certStatus(new crypto.X509Certificate(fs.readFileSync(tls.certFile)));
      if (status.timing.expired) problems.push('storages.engines.rqlite.tls: ' + status.message);
      else if (status.level !== 'info') warnings.push('storages.engines.rqlite.tls: ' + status.message);
      const files = bootstrapLayout(tls);
      const broken = files != null ? interruptedInstallProblem(files) : null;
      if (broken != null) problems.push('storages.engines.rqlite.tls: ' + broken);
      if (files == null) warnings.push('storages.engines.rqlite.tls does not name the files of the bootstrap layout (ca.crt, node.crt, node.key of one directory): the core does not renew its node certificate, that is the operator\'s');
    } catch (e) {
      warnings.push(`storages.engines.rqlite.tls: the node certificate ${tls.certFile} could not be read here (${e.message})`);
    }
  }
}

// cluster.ca.path, on the CA holder: its server signs the joins and every
// renewal with the cluster CA, so the server's user must read it (a
// bootstrap.js of an earlier release run as root left it to root). Same line
// as the boot (business/src/bootstrap/nodeCertRenewer.ts, caAccessProblemOf).
try {
  const { caAccessProblemOf } = require('../components/business/src/bootstrap/nodeCertRenewer.ts');
  const caAccess = caAccessProblemOf(configReader);
  if (caAccess != null) problems.push('cluster.ca.path: ' + caAccess);
} catch (e) {
  warnings.push(`cluster.ca.path: the cluster CA's access could not be checked here (${e.message})`);
}

// storages.engines.rqlite.auth: credentials on the rqlite HTTP API. A set
// password is a secret held to the optional-secret rule, the shape is read as
// the engine reads it (mirrors checkOptionalSecrets and checkRqliteAuth in
// config/plugins/config-validation.js); the rollout steps get a warning.
{
  const authRaw = get('storages.engines.rqlite.auth');
  const password = authRaw != null && typeof authRaw === 'object' ? authRaw.password : undefined;
  const passwordSet = password != null && password !== '';
  const platformEngine = get('storages.platform.engine') || 'rqlite';
  if (platformEngine !== 'rqlite') {
    if (passwordSet) {
      warnings.push(`storages.engines.rqlite.auth.password is set but storages.platform.engine is "${platformEngine}": ` +
        'no rqlited runs, the setting is not used');
    }
  } else {
    // (The password's strength is checked with the other optional secrets.)
    let auth = null;
    if (!passwordSet || typeof password === 'string') {
      const { readAuthConfig, cleartextCredentialsWarning, missingCredentialsWarning } = require('../storages/engines/rqlite/src/auth.ts');
      try {
        auth = readAuthConfig(authRaw);
        // Same warning as the boot (config-validation.js) and the setup checks.
        const missing = missingCredentialsWarning(platformEngine, auth);
        if (missing != null) warnings.push(missing);
      } catch (e) {
        problems.push(e.message);
      }
      // Same warning as the boot (bin/master.js).
      const cleartext = cleartextCredentialsWarning(get('storages.engines.rqlite.url') || 'http://localhost:4001', auth);
      if (cleartext != null) warnings.push(cleartext);
    }
    if (auth != null && get('storages.engines.rqlite.external') !== true) {
      if (!auth.enforce) {
        warnings.push('storages.engines.rqlite.auth.enforce is false: first phase of the rollout (this core sends the ' +
          'credentials, its rqlited does not require them); remove the line once every core of the platform has the password');
      } else if (get('core.ip')) {
        notes.push('storages.engines.rqlite.auth: this multi-core core requires the rqlite credentials; during a rollout, every ' +
          'core must send them (auth.enforce: false on all cores) before any core requires them. Nothing to do once the rollout is done.');
      }
    }
  }
}

// The boot's own checks, called as the boot calls them, through a reader of
// the merged configuration: audit.onUserDelete (pseudonymise refused), audit.chain.active,
// webhooks (allowedPrivateHosts, requestTimeoutMs), managedStorage.onUserDelete
// and retentionDays, cluster.ca.nodeCertDays.
const bootReader = {
  get: (key) => key == null ? config : configReader.get(key),
  getScopeAndValue: (key) => {
    for (const [scope, layer] of bootLayers) {
      if (layer == null) continue;
      const value = get(key.split(':').join('.'), layer);
      if (value !== undefined) return { value, scope };
    }
    return null;
  }
};
{
  const found = [];
  bootValidation.checkAuditOnUserDeleteMode(bootReader, found);
  bootValidation.checkAuditChain(bootReader, found);
  bootValidation.checkWebhooks(bootReader, found);
  bootValidation.checkManagedStorageRetention(bootReader, found);
  bootValidation.checkNodeCertDays(bootReader, found);
  for (const p of found) problems.push(p.message);
  // audit.chain.checkpoint: a key file other users can read, an anchor file whose directory is missing.
  try {
    const { describeAuditChainConfig } = require('../components/audit/src/auditCheckpoints.ts');
    for (const w of describeAuditChainConfig(bootReader).warnings) warnings.push(w);
  } catch (err) {
    warnings.push(`audit.chain.checkpoint could not be checked here (${err.message}); boot still checks it.`);
  }
}

// A `REPLACE` placeholder or an unexpanded `${VAR}` left in any value of a
// block that is not switched off (`active: false`, `enabled: false`): the
// boot's own scan (checkIncompleteFields). A value already reported above is
// not reported twice. An environment variable that is no configuration key
// (PATH, ...) is not scanned: this shell's environment is not the core's.
{
  const fileLayers = [defaultConfig, pathsDefaults, baseConfig, bootstrapConfig, overrideConfig];
  const scanned = {};
  for (const [k, v] of Object.entries(config)) {
    const inAFile = fileLayers.some((l) => l != null && typeof l === 'object' && Object.prototype.hasOwnProperty.call(l, k));
    if (!inAFile && (v == null || typeof v !== 'object')) continue;
    scanned[k] = v;
  }
  const found = [];
  bootValidation.checkIncompleteFields(scanned, false, [], null, found, bootReader);
  const named = (dotted) => {
    const escaped = [dotted, dotted.split('.').join(':')].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp('(^|[^\\w.:])(' + escaped.join('|') + ')(?![\\w])');
    return problems.some((m) => re.test(m));
  };
  for (const p of found) {
    const dotted = p.path.join('.');
    if (named(dotted)) continue;
    // Named from the value's own key: the boot's scan reports the layer of
    // the block holding it, which an override setting another key of that
    // block would claim.
    const scope = layerOf(p.path);
    const from = scope != null ? ` (set in ${layerLabels[scope]})` : '';
    problems.push(`${dotted}: ${p.message}${from}`);
  }
}

// The lines of this core's own layers (the files, the environment) for keys
// the platform store holds too (business/src/platformConfig/schema.ts), told
// as the running core treats them: a row replaces such a line, except where
// the line is this core's minimum, is pinned, or is merged with the rows.
// Names only, never values. This script does not read the store:
// `node bin/platform-config.js files-report` on the core compares each line
// with the rows (removable, movable, floor).
{
  const { SCHEMA, CORE_SCHEMA, BOOT_REQUIRED_KEYS } = require('../components/business/src/platformConfig/schema.ts');
  const { configStoreSettings, isPinnedLocal } = require('../components/business/src/platformConfig/localSwitch.ts');
  const settings = configStoreSettings(configReader);
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  // Object keys whose rows are merged with the files' entries by name.
  const MERGED = new Set(['hostedSites', 'adapterRoutes']);
  const found = [];
  const walk = (node, segments) => {
    const key = segments.join('.');
    if (segments.length > 0 && (has(SCHEMA, key) || has(CORE_SCHEMA, key))) {
      if (node !== undefined) found.push(key);
      return;
    }
    if (node != null && typeof node === 'object' && !Array.isArray(node) && segments.length < 12) {
      for (const k of Object.keys(node)) walk(node[k], [...segments, k]);
    }
  };
  walk(operatorConfig, []);
  found.sort();
  const list = (keys) => keys.join(', ');
  // What a row does to the entries of a merged key (platformConfig/siteRows.ts, schema.ts).
  const MERGED_NOTES = {
    hostedSites: 'hostedSites: a row adds sites of other names; a site of this line stays as written here (a row site of the same name is not applied on this core)',
    adapterRoutes: 'adapterRoutes: a row gives the names and paths of routes; their upstream and limits stay in this line'
  };
  if (found.length > 0 && settings.ignore) {
    notes.push(`platform.configStore.ignore is true: this core reads no value from the platform store; the line(s) of keys it can hold apply as written: ${list(found)}.`);
  } else if (found.length > 0) {
    const groups = { pinned: [], minimum: [], merged: [], core: [], required: [], platform: [] };
    for (const key of found) {
      const def = has(SCHEMA, key) ? SCHEMA[key] : CORE_SCHEMA[key];
      if (isPinnedLocal(settings, key)) groups.pinned.push(key);
      else if (def.floor != null || def.lengthenOnlyLocal === true || (key === 'letsEncrypt.enabled' && get(key, operatorConfig) === true)) groups.minimum.push(key);
      else if (MERGED.has(key)) groups.merged.push(key);
      else if (!has(SCHEMA, key)) groups.core.push(key);
      else if (BOOT_REQUIRED_KEYS.includes(key)) groups.required.push(key);
      else groups.platform.push(key);
    }
    notes.push(`${found.length} key(s) set here that the platform store holds too (what a row does to each line on a running core: node bin/platform-config.js files-report):`);
    if (groups.platform.length > 0) {
      const named = groups.platform.map((k) => SCHEMA[k].perCore === true ? `${k} (a row of this core too)` : k);
      notes.push(`  a platform row replaces the line on every core that applies it (the line is the fallback): ${list(named)}`);
    }
    if (groups.required.length > 0) {
      notes.push('  required at boot, a platform row replaces the line: keep it on the first core of a new platform (no row yet); ' +
        `removable once the row exists: ${list(groups.required)}`);
    }
    if (groups.core.length > 0) notes.push(`  per core, a row of this core replaces the line: ${list(groups.core)}`);
    for (const key of groups.merged) notes.push(`  merged by name with the rows, ${MERGED_NOTES[key]}`);
    if (groups.minimum.length > 0) notes.push(`  this core's minimum (a row applies here only when stricter): ${list(groups.minimum)}`);
    if (groups.pinned.length > 0) notes.push(`  pinned to the files (platform.configStore.localOnly): no row applies on this core: ${list(groups.pinned)}`);
  }
}

// summary
if (problems.length > 0) {
  console.error(`✗ ${absPaths.join(' + ')}`);
  notes.forEach(n => console.error(`  ${n}`));
  console.error(`  ${problems.length} problem(s):`);
  problems.forEach(p => console.error(`    - ${p}`));
  if (warnings.length > 0) {
    console.error(`  ${warnings.length} warning(s):`);
    warnings.forEach(w => console.error(`    ⚠ ${w}`));
  }
  process.exit(1);
}

console.log(`✓ ${absPaths.join(' + ')}`);
notes.forEach(n => console.log(`  ${n}`));
console.log('  No problem found: the boot validation this tool can run, and its own checks, passed.');
if (warnings.length > 0) {
  console.log(`  ${warnings.length} warning(s):`);
  warnings.forEach(w => console.log(`    ⚠ ${w}`));
}
console.log('  Note: this is a structural check, not a runtime check — it does not contact PostgreSQL, rqlite, or Let\'s Encrypt.');
process.exit(0);
