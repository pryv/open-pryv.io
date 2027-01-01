#!/usr/bin/env node
/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Interactive single-core install wizard.
//
// Usage:
//   docker run -it -v /host/pryv:/app/pryv \
//     pryvio/open-pryv.io init
//
// No argument. The wizard hardcodes `/app/pryv` as the in-container
// config directory and discovers the host path from
// /proc/self/mountinfo, so the generated `run-pryv.sh` carries the
// operator's REAL on-disk host path: no env-var override needed for
// the common case.
//
// `/app/pryv` is deliberate: mounting over /app/config would mask the
// image's bundled config plugins (systemStreams, paths-config, …) and
// master.js would die at boot with "Cannot find module
// '../config/plugins/…'". /app/pryv is the conventional, safe target.
//
// The wizard writes `pryv-config.yml` inside it, plus a sibling
// `run-pryv.sh` launcher. The user-data folder is auto-derived to
// `<host-dir>/data`: both ride a single host -v mount.
//
// Or locally during development (no docker):
//   PRYV_CONFIG_DIR=/tmp/test1 node bin/init.js
//
// Refuses to overwrite an existing pryv-config.yml unless --force is given
// (--dry-run previews over it and writes nothing).

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { DEFAULT_ASSETS_DEFINITIONS } = require('../config/plugins/public-url');

let yaml;
try {
  yaml = require('js-yaml');
} catch (err) {
  console.error('init: js-yaml is required but not installed.');
  console.error('Inside the docker image this should never happen — please file a bug.');
  process.exit(1);
}

// `readline.Interface#question` callback-style API misbehaves under piped
// stdin (callbacks after the first one never fire, observed on Node 22+).
// The async-iterator pattern is robust to both TTY and pipe inputs, so we
// drive prompts manually: write the prompt, await the next line.
const rl = readline.createInterface({ input: process.stdin, terminal: false });
const lineIter = rl[Symbol.asyncIterator]();

// Ctrl+C must abort the wizard. Inside `docker run` node is PID 1, where the
// kernel applies no default signal dispositions: without an explicit handler
// SIGINT is dropped and only Ctrl+D (EOF) ends the wizard. 130 = 128 + SIGINT.
process.on('SIGINT', () => {
  process.stdout.write('\n✗ Aborted (Ctrl+C).\n');
  process.exit(130);
});

// Runtime options parsed from argv. Interactive flow is the default (no
// flags). `dryRun` runs the full wizard but writes nothing: it previews
// every file it would produce. `force` overwrites an existing config +
// launcher scripts without prompting.
const OPTS = { dryRun: false, force: false, nonInteractive: false, configFrom: null, profile: null, diagnose: false, insidePaas: false, setupCodeHash: null, lockdownProfile: null, files: null };

// What the config file holds (`--files`, answer key `files`): `floor`, what a
// core needs before the platform store answers (the settings the store holds
// are set in the portal); `full`, every setting the wizard knows, as before.
const FILES_MODES = ['floor', 'full'];
let FILES_MODE = 'full';
// The platform settings a floor file leaves to the portal (Platform
// configuration): the portal must be able to write them on this core.
const PORTAL_PLATFORM_KEYS = ['access.defaultAuthUrl', 'oauth.consentUrl', 'service.account', 'service.assets.definitions'];

// Canned answer sets, one YAML file per profile (an implementer adds one by
// dropping a file there). Same format as a --config-from file.
const PROFILES_DIR = path.resolve(__dirname, 'init.profiles');

// Ready-made `admin.lockdown` blocks, one YAML file per profile.
const LOCKDOWN_PROFILES_DIR = path.resolve(__dirname, '../config/lockdown-profiles');

function ymlNames (dir) {
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.yml')).map(f => f.slice(0, -4)).sort();
  } catch (_) {
    return [];
  }
}

function profileNames () {
  return ymlNames(PROFILES_DIR);
}

function lockdownProfileNames () {
  return ymlNames(LOCKDOWN_PROFILES_DIR);
}

function printUsage () {
  process.stdout.write(`open-pryv.io init — single-core install wizard

Usage:
  docker run -it -v /host/pryv:/app/pryv pryvio/open-pryv.io init [options]
  PRYV_CONFIG_DIR=/tmp/test node bin/init.js [options]

Options:
  --dry-run             Run the wizard and print every file it would write,
                        without touching disk. Works even over an existing install.
  --force               Overwrite an existing config + launcher scripts without asking.
  --config-from=<file>  Read answers from a YAML/JSON file (answer keys → values,
                        dotted keys or nested mappings); anything not in the file
                        falls back to defaults, then prompts. With docker the path is
                        resolved inside the container, so mount the file.
  --non-interactive     Never prompt: every answer comes from --config-from and/or
                        PRYV_INIT_<KEY> env vars, else its default; a missing required
                        answer is a hard error. Implies a non-TTY run.
  --profile=<name>      Canned answers for a common install (${profileNames().join(', ') || 'none found'}),
                        read from bin/init.profiles/<name>.yml. A --config-from or
                        PRYV_INIT_<KEY> answer wins over the profile; what the
                        profile leaves out is prompted (or defaulted).
  --diagnose            Check this host only: environment, ports, DNS delegation and
                        UDP/53 (from the existing pryv-config.yml when there is one,
                        else from the answers). Never prompts, writes nothing; exits 1
                        when a problem is found.
  --inside-paas         For a platform that runs the container and terminates TLS
                        (Dokku, Heroku-style): forces dnsLess and TLS "none", skips the
                        port bind tests, and leaves the PostgreSQL connection to the
                        DATABASE_URL the platform sets (read at boot, never written).
  --setup-code-hash=<sha256>
                        The SHA-256 of a setup code you generated yourself (answer
                        key setup.codeHash; \`node bin/admin.js setup-code --hash\`
                        makes one): written as setup.codeHash, so the first boot
                        accepts that code and prints none.
  --lockdown-profile=<name>
                        Copy a ready-made admin.lockdown block (${lockdownProfileNames().join(', ') || 'none found'},
                        from config/lockdown-profiles/<name>.yml) into the config:
                        what this core keeps out of the API. Answer key
                        lockdown.profile. --inside-paas implies dokku; "none"
                        writes no block.
  --files=<floor|full>  What the config file holds (answer key files). floor: what
                        this core needs before the platform store answers, plus
                        the values its first boot requires; the other settings
                        (sign-in pages, OAuth consent page, account app, mail,
                        workers) are set in the portal after setup. full: every
                        setting the wizard knows, in this file. An interactive run
                        asks (floor by default when a portal is written); a
                        --non-interactive run with no files answer writes full;
                        the production-* profiles say floor. Without a portal, or
                        with a lockdown profile under which the portal cannot
                        write these settings (gitops), full.
  -h, --help            Show this help and exit.

The admin key scope (auth.adminAccessKeyScope): an interactive run asks
whether to restrict the admin key to break-glass use (default yes when a
portal entry is written, no without one). --non-interactive, --config-from
and --profile runs write "full" unless the answer key says break-glass.

Generated secrets: their values are printed only when the output is a
terminal and the run is neither --non-interactive nor --dry-run; otherwise
only their names are, with the config file that holds them.

Answer keys use the env form PRYV_INIT_<KEY> (dots → underscores), e.g.
PRYV_INIT_DNSLESS, PRYV_INIT_DB_ENGINE, PRYV_INIT_SERVICE_NAME. Run --dry-run
once interactively: every prompt then shows its env name. Precedence: file,
then env, then profile, then default, then prompt. Prefer the file for secrets
(container env is visible to \`docker inspect\`). Invalid values and unused
file keys are reported.
`);
}

function parseArgs (argv) {
  const opts = { help: false, dryRun: false, force: false, nonInteractive: false, configFrom: null, profile: null, diagnose: false, insidePaas: false, setupCodeHash: null, lockdownProfile: null, files: null };
  for (const a of argv) {
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('--files=')) opts.files = a.slice('--files='.length);
    else if (a.startsWith('--setup-code-hash=')) opts.setupCodeHash = a.slice('--setup-code-hash='.length);
    else if (a.startsWith('--lockdown-profile=')) opts.lockdownProfile = a.slice('--lockdown-profile='.length);
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--non-interactive') opts.nonInteractive = true;
    else if (a === '--diagnose') opts.diagnose = true;
    else if (a === '--inside-paas') opts.insidePaas = true;
    else if (a.startsWith('--config-from=')) opts.configFrom = a.slice('--config-from='.length);
    else if (a.startsWith('--profile=')) opts.profile = a.slice('--profile='.length);
    else if (a === '--config-from' || a === '--profile' || a === '--setup-code-hash' || a === '--lockdown-profile' || a === '--files') {
      const shape = a === '--profile' || a === '--lockdown-profile' ? 'name' : a === '--setup-code-hash' ? 'sha256' : a === '--files' ? 'floor|full' : 'file';
      process.stderr.write(`init: ${a} needs a value: ${a}=<${shape}>. Try --help.\n`);
      process.exit(2);
    } else if (a.startsWith('-')) {
      process.stderr.write(`init: unknown option "${a}". Try --help.\n`);
      process.exit(2);
    }
    // Non-flag positionals (e.g. a legacy `<config-path>`) are ignored:
    // the config directory is fixed to /app/pryv (or $PRYV_CONFIG_DIR).
  }
  return opts;
}

/**
 * Load a --config-from answers file (YAML or JSON) into a flat key→string
 * map. Values are stringified so the ask*() helpers treat them like typed
 * input. Exits 2 on unreadable / malformed / non-mapping files.
 */
function loadAnswersFile (file, label = '--config-from file') {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    process.stderr.write(`init: cannot read ${label} "${file}": ${err.message}\n`);
    process.exit(2);
  }
  let obj;
  try {
    obj = yaml.load(raw); // js-yaml parses JSON too
  } catch (err) {
    process.stderr.write(`init: ${label} "${file}" is not valid YAML/JSON: ${err.message}\n`);
    process.exit(2);
  }
  if (obj == null || typeof obj !== 'object' || Array.isArray(obj)) {
    process.stderr.write(`init: ${label} "${file}" must be a mapping of answer keys to values.\n`);
    process.exit(2);
  }
  // Flatten nested mappings into dotted keys (`db: { engine: x }` → `db.engine`);
  // keys are case-insensitive.
  const m = new Map();
  const walk = (prefix, o) => {
    for (const [k, v] of Object.entries(o)) {
      const key = (prefix ? prefix + '.' + k : k).toLowerCase();
      if (Array.isArray(v)) {
        process.stderr.write(`init: ${label} "${file}": "${key}" is a list; answers must be scalar values.\n`);
        process.exit(2);
      }
      if (v != null && typeof v === 'object') walk(key, v);
      else m.set(key, v == null ? '' : String(v));
    }
  };
  walk('', obj);
  return m;
}

/** Load the answers of --profile=<name>; exits 2 on an unknown name. */
function loadProfile (name) {
  const names = profileNames();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || !names.includes(name)) {
    process.stderr.write(`init: unknown profile "${name}". Available: ${names.join(', ') || 'none'} (files in ${PROFILES_DIR}).\n`);
    process.exit(2);
  }
  return loadAnswersFile(path.join(PROFILES_DIR, name + '.yml'), `profile "${name}"`);
}

/** An expected operator error (bad or missing answer): printed without a stack, exit 2. */
function usageError (message) {
  const err = new Error(message);
  err.code = 'EUSAGE';
  return err;
}

/**
 * Write a file, or (under --dry-run) print a preview line instead of
 * touching disk. Returns true if a file was actually written. Callers own
 * their own success/next-step logging so the messaging stays contextual.
 */
function emitFile (absPath, content, mode) {
  if (OPTS.dryRun) {
    const modeStr = mode !== undefined ? `, mode ${mode.toString(8)}` : '';
    const overwrite = fs.existsSync(absPath) ? ' (would overwrite the existing file)' : '';
    console.log(`  ○ DRY-RUN would write ${absPath} (${Buffer.byteLength(content)} bytes${modeStr})${overwrite}`);
    return false;
  }
  if (mode !== undefined) fs.writeFileSync(absPath, content, { mode });
  else fs.writeFileSync(absPath, content);
  return true;
}

// uid/gid of the image's `node` user, which the server runs as
const IMAGE_NODE_UID = 1000;

/**
 * The config holds the platform secrets: readable by its owner only (the mode
 * passed to writeFileSync applies to new files only, hence the chmod). When the
 * wizard runs as root inside the image (where this script is /app/bin/init.js),
 * the file goes to the `node` user so the server can read it; elsewhere the
 * owner is left as is. Some bind mounts refuse ownership changes: warn, the
 * file is written.
 */
function secureConfigFile (absPath) {
  fs.chmodSync(absPath, 0o600);
  const insideImage = __dirname === '/app/bin';
  if (!insideImage || typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  try {
    fs.chownSync(absPath, IMAGE_NODE_UID, IMAGE_NODE_UID);
  } catch (err) {
    console.warn(`  ⚠ could not hand ${absPath} to uid ${IMAGE_NODE_UID} (${err.code}): the server runs as that user, run \`chown ${IMAGE_NODE_UID}:${IMAGE_NODE_UID}\` on it from the host.`);
  }
}

// Programmatic answers (--config-from file → env → --profile → prompt). Every
// ask*() takes a stable `key`; the env var form is PRYV_INIT_<KEY> with dots
// uppercased to underscores (e.g. key 'db.engine' → PRYV_INIT_DB_ENGINE).
let ANSWERS = null; // Map<key,string> loaded from --config-from, or null
let PROFILE = null; // Map<key,string> loaded from --profile, or null
const CONSUMED = new Set(); // answer keys the wizard asked for (to report unused file keys)

function envVarFor (key) {
  return 'PRYV_INIT_' + key.toUpperCase().replace(/[.]/g, '_');
}

/** Resolve a programmatic answer for `key`: config-from file, then env, then profile. */
function autoAnswer (key) {
  if (key == null) return undefined;
  CONSUMED.add(key);
  if (ANSWERS && ANSWERS.has(key)) return ANSWERS.get(key);
  const env = process.env[envVarFor(key)];
  if (env !== undefined) return env;
  if (PROFILE && PROFILE.has(key)) return PROFILE.get(key);
  return undefined;
}

/**
 * A value a mode imposes (--inside-paas): no prompt, and a supplied answer
 * that says otherwise is refused rather than silently ignored. `same(raw)`
 * tells whether a supplied raw answer means the imposed value.
 */
function forcedAnswer (key, value, why, same) {
  const supplied = autoAnswer(key);
  if (supplied !== undefined && String(supplied).trim() !== '' && !same(String(supplied).trim().toLowerCase())) {
    throw usageError(`init: "${key}" (${envVarFor(key)}) is "${supplied}", but ${why}.`);
  }
  return value;
}

/** Answers-file keys no prompt asked for: typos or keys for another path. */
function unusedAnswerKeys () {
  if (!ANSWERS) return [];
  return [...ANSWERS.keys()].filter(k => !CONSUMED.has(k));
}

function invalidAnswer (key, raw, expected) {
  return usageError(`init: invalid value "${raw}" for "${key}" (${envVarFor(key)}); expected ${expected}.`);
}

/**
 * `setup.codeHash`: the SHA-256 (64 hex characters) of a setup code the
 * deployer generated, from --setup-code-hash or the answer key; null when
 * neither is given (the first boot mints the code). Never prompted. Throws
 * a usage error on a value that is not 64 hex characters.
 */
function resolveSetupCodeHash () {
  const raw = OPTS.setupCodeHash != null ? OPTS.setupCodeHash : autoAnswer('setup.codehash');
  if (raw == null || String(raw).trim() === '') return null;
  const value = String(raw).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw invalidAnswer('setup.codeHash', raw, 'the SHA-256 of a setup code, 64 hex characters (node bin/admin.js setup-code --hash)');
  }
  return value;
}

/**
 * The lockdown profile to copy into the config, from --lockdown-profile or
 * the answer key `lockdown.profile` (never prompted). --inside-paas implies
 * `dokku`; `none` (or no answer otherwise) gives null. Returns the profile's
 * name, whether --inside-paas implied it (`implied`), its `admin.lockdown`
 * block and the comment lines that explain it. Throws a usage error on an
 * unknown name or a file without that block.
 */
function resolveLockdownProfile () {
  const supplied = OPTS.lockdownProfile != null ? OPTS.lockdownProfile : autoAnswer('lockdown.profile');
  const raw = supplied == null ? '' : String(supplied).trim();
  const implied = raw === '' && OPTS.insidePaas;
  const name = raw === '' ? (OPTS.insidePaas ? 'dokku' : 'none') : raw.toLowerCase();
  if (name === 'none') return null;
  const names = lockdownProfileNames();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || !names.includes(name)) {
    throw usageError(`init: unknown lockdown profile "${raw}" (--lockdown-profile, answer key lockdown.profile, ${envVarFor('lockdown.profile')}). ` +
      `Available: none, ${names.join(', ') || '(no file)'} (files in ${LOCKDOWN_PROFILES_DIR}).`);
  }
  const file = path.join(LOCKDOWN_PROFILES_DIR, name + '.yml');
  const text = fs.readFileSync(file, 'utf8');
  const block = yaml.load(text)?.admin?.lockdown;
  if (block == null || typeof block !== 'object' || Array.isArray(block)) {
    throw usageError(`init: lockdown profile "${name}" (${file}) holds no admin.lockdown block.`);
  }
  // The profile's leading comment, without its "copy this block" paragraph
  // (the wizard does the copying).
  const paragraphs = [[]];
  for (const line of text.split('\n')) {
    if (!line.startsWith('#')) break;
    const l = line.replace(/^# ?/, '');
    if (l.trim() === '') paragraphs.push([]);
    else paragraphs[paragraphs.length - 1].push(l);
  }
  const about = paragraphs.filter(p => p.length > 0 && !p[0].startsWith('Copy the')).flat();
  return { name, implied, block, about };
}

const ADMIN_KEY_SCOPES = ['full', 'break-glass'];

/**
 * `auth.adminAccessKeyScope`. A programmatic answer (answer key, env) wins.
 * Scripted runs (--non-interactive, --config-from, --profile) write `full`:
 * scripts that provision with the admin key keep working. An interactive run
 * asks, with `break-glass` as the default when a portal entry is written.
 */
async function resolveAdminKeyScope (portalWritten) {
  const key = 'auth.adminaccesskeyscope';
  const scripted = OPTS.nonInteractive || OPTS.configFrom != null || OPTS.profile != null;
  const interactiveDefault = portalWritten ? 'break-glass' : 'full';
  const supplied = autoAnswer(key);
  if (supplied !== undefined) {
    const v = String(supplied).trim().toLowerCase();
    if (v === '') return scripted ? 'full' : interactiveDefault;
    if (!ADMIN_KEY_SCOPES.includes(v)) throw invalidAnswer('auth.adminAccessKeyScope', supplied, ADMIN_KEY_SCOPES.join(' or '));
    return v;
  }
  if (scripted) return 'full';
  console.log('  break-glass → the admin key keeps only the recovery and status routes (setup code, claim');
  console.log('                codes, role listing and revocation); creating or deleting accounts, DNS');
  console.log('                records and configuration need an administrator session');
  console.log('  full        → the admin key opens every route that takes it (scripts that provision');
  console.log('                with the key keep working)');
  console.log(`  (answer key auth.adminAccessKeyScope: ${ADMIN_KEY_SCOPES.join(' or ')})`);
  return (await askYesNo('Restrict the admin key to break-glass use?', portalWritten, key)) ? 'break-glass' : 'full';
}

/**
 * What the config file holds (`FILES_MODES`), from --files or the answer key
 * `files`, else asked (interactive, `floor` by default) or `full`
 * (--non-interactive: as before the floor existed). `full` is imposed, and a
 * `floor` answer refused, when no portal is written (nowhere to continue) or
 * when the lockdown profile refuses a platform row of a setting the floor
 * leaves to the portal (`PORTAL_PLATFORM_KEYS`, as the platform configuration
 * routes refuse it: the settings are then managed in the files, gitops).
 * An answer key (file, env) next to --files must say the same. A --profile
 * value is a default: --files and an imposed `full` win over it.
 */
async function resolveFilesMode (portalWritten, lockdownProfile) {
  const key = 'files';
  const { platformKeyLockedBy } = require('../components/business/src/admin/lockdown.ts');
  const locked = lockdownProfile == null ? [] : PORTAL_PLATFORM_KEYS.filter(k => platformKeyLockedBy(lockdownProfile.block, k));
  let why = null;
  if (!portalWritten) why = 'no administration portal is written (portal.mode none): the settings go to this file';
  else if (locked.length > 0) why = `the lockdown profile ${lockdownProfile.name} refuses the portal a write of ${locked.join(', ')}: the settings go to this file`;
  const flag = OPTS.files != null ? String(OPTS.files).trim().toLowerCase() : null;
  if (flag != null && !FILES_MODES.includes(flag)) throw usageError(`init: invalid value "${OPTS.files}" for --files; expected ${FILES_MODES.join(' or ')}.`);
  // Read before the flag decides, so an answer key next to it is never reported as unused.
  const supplied = autoAnswer(key);
  const answer = supplied === undefined || String(supplied).trim() === '' ? null : String(supplied).trim().toLowerCase();
  if (answer != null && !FILES_MODES.includes(answer)) throw invalidAnswer(key, supplied, FILES_MODES.join(' or '));
  const fromProfile = supplied !== undefined && !(ANSWERS && ANSWERS.has(key)) && process.env[envVarFor(key)] === undefined;
  if (flag != null && answer != null && answer !== flag && !fromProfile) {
    throw usageError(`init: --files=${flag}, but "${key}" (${envVarFor(key)}) is "${supplied}".`);
  }
  if (why != null) {
    if (flag === 'floor') throw usageError(`init: --files=floor, but ${why}.`);
    return { mode: fromProfile ? 'full' : forcedAnswer(key, 'full', why, raw => raw === 'full'), why };
  }
  if (flag != null) return { mode: flag, why: null };
  if (fromProfile && answer != null) return { mode: answer, why: null };
  // A non-interactive run with no answer keeps the complete file: a scripted
  // install gets the floor only when it asks for it.
  if (OPTS.nonInteractive && answer == null) return { mode: 'full', why: null };
  if (supplied === undefined) {
    console.log('  floor → this file holds what the core needs before the platform store answers; the sign-in');
    console.log('          pages, OAuth consent page, account app, mail and workers are set in the portal');
    console.log('  full  → every setting the wizard knows is written to this file');
  }
  return { mode: await askChoice('What should the config file hold?', FILES_MODES, 0, key), why: null };
}

/**
 * A prompt for a setting the platform store holds: in floor mode it is not
 * asked (the portal sets it) and the default is taken; an answer given (file,
 * env, profile) is still taken.
 */
async function askStored (question, defaultValue, key) {
  if (FILES_MODE === 'floor' && !answerGiven(key)) return defaultValue;
  return ask(question, defaultValue, key);
}

/**
 * Whether a programmatic answer was given for `key` (in floor mode, such a
 * setting is written). An empty value is no answer.
 */
function answerGiven (key) {
  const v = autoAnswer(key);
  return v !== undefined && String(v).trim() !== '';
}

/**
 * `opts.hideDefault` keeps the default out of the rendered prompt, for callers
 * that already show it (the [Y/n] hint of askYesNo).
 */
async function ask (question, defaultValue, key, opts = {}) {
  // Programmatic answer wins: an explicit empty value means "accept the
  // default" (same as pressing Enter interactively).
  const supplied = autoAnswer(key);
  if (supplied !== undefined) {
    const v = String(supplied).trim();
    return v === '' && defaultValue !== undefined ? defaultValue : v;
  }
  // No programmatic value. In non-interactive mode never prompt: take the
  // default if there is one, else fail with a pointer to how to supply it.
  if (OPTS.nonInteractive) {
    if (defaultValue !== undefined) return defaultValue;
    throw usageError(`init: --non-interactive but no answer for "${key || question}". Set ${key ? envVarFor(key) : 'the value'} or add "${key || question}" to the --config-from file.`);
  }

  // Under --dry-run each prompt names its env var, so one interactive dry run
  // lists every answer key.
  const keyHint = OPTS.dryRun && key ? ` (${envVarFor(key)})` : '';
  const prompt = !opts.hideDefault && defaultValue !== undefined && defaultValue !== ''
    ? `${question}${keyHint} [${defaultValue}]: `
    : `${question}${keyHint}: `;
  process.stdout.write(prompt);
  const next = await lineIter.next();
  if (next.done) {
    // Stdin closed mid-wizard. Don't loop silently: surface a clean error
    // so piped tests with too-few answers fail fast instead of OOM-ing
    // inside an askNonEmpty retry loop. Most common cause in practice:
    // `docker run` invoked without `-it` (no TTY → stdin closes on the
    // first read). The startup TTY check covers that case, so by the
    // time this fires we are either in piped-input testing or stdin
    // was closed by something else mid-run.
    process.stdout.write('\n');
    if (key && ANSWERS) {
      throw usageError(`init: input stream closed with no answer for "${key}" (EOF on stdin). Set ${envVarFor(key)}, add "${key}" to the --config-from file, or run with --non-interactive to take defaults.`);
    }
    throw new Error('init: input stream closed before all prompts were answered (EOF on stdin). If you piped answers in, you ran out of lines; if you launched with docker, ensure `-it` is set.');
  }
  const v = (next.value || '').trim();
  return v === '' && defaultValue !== undefined ? defaultValue : v;
}

async function askNonEmpty (question, defaultValue, key) {
  while (true) {
    const v = await ask(question, defaultValue, key);
    if (v !== '' && v != null) return v;
    // An empty required value from file/env (or with no prompt allowed) can't
    // be re-prompted; an empty one typed at the keyboard re-prompts as usual.
    if (OPTS.nonInteractive || autoAnswer(key) !== undefined) {
      throw usageError(`init: required value "${key || question}" resolved empty. Set ${key ? envVarFor(key) : 'it'} or add "${key || question}" to the --config-from file.`);
    }
    console.log('  (required — please enter a value)');
  }
}

async function askYesNo (question, defaultYes = true, key) {
  const hint = defaultYes ? 'Y/n' : 'y/N';
  // Pass the default as a y/n token so a missing programmatic answer falls
  // back to it (hidden: the hint already shows it). Accept
  // true/false/1/0/yes/no/y/n/on/off from files + env.
  const scripted = autoAnswer(key) !== undefined;
  const raw = (await ask(`${question} [${hint}]`, defaultYes ? 'y' : 'n', key, { hideDefault: true })).toString().trim().toLowerCase();
  if (raw === '') return defaultYes;
  if (['y', 'yes', 'true', '1', 'on'].includes(raw)) return true;
  if (['n', 'no', 'false', '0', 'off'].includes(raw)) return false;
  if (scripted) throw invalidAnswer(key, raw, 'yes/no (y, n, true, false, 1, 0, on, off)');
  return raw.startsWith('y');
}

async function askChoice (question, choices, defaultIdx = 0, key) {
  // Only render the menu when we'll actually prompt.
  const scripted = autoAnswer(key) !== undefined;
  if (!scripted && !OPTS.nonInteractive) {
    console.log(question);
    choices.forEach((c, i) => console.log(`  ${i + 1}) ${c}`));
  }
  const raw = (await ask(`Choice [1-${choices.length}]`, String(defaultIdx + 1), key)).toString().trim();
  // Accept either the choice value by name (case-insensitive) or a 1-based index.
  const byName = choices.findIndex(c => c.toLowerCase() === raw.toLowerCase());
  if (byName >= 0) return choices[byName];
  if (scripted && !(/^\d+$/.test(raw) && +raw >= 1 && +raw <= choices.length)) {
    throw invalidAnswer(key, raw, `one of ${choices.join(', ')} (or 1-${choices.length})`);
  }
  const idx = parseInt(raw, 10) - 1;
  return choices[Number.isFinite(idx) && idx >= 0 && idx < choices.length ? idx : defaultIdx];
}

function genSecret (bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64').replace(/=+$/, '');
}

/**
 * Best-effort detection of the host's public IPv4 via checkip.amazonaws.com.
 * Returns the trimmed string on success, null on timeout/error. Tight 2.5s
 * AbortSignal so a wizard run on a machine without public egress doesn't
 * hang; the operator can always type the IP in manually.
 */
async function detectPublicIp () {
  try {
    const res = await fetch('https://checkip.amazonaws.com/', {
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) return null;
    const txt = (await res.text()).trim();
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(txt)) return txt;
    return null;
  } catch (_) {
    return null;
  }
}

function dirWritable (dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch (_) {
    return false;
  }
}

// ── dns-active DNS-chain preflight helpers (best-effort, warnings only) ──
//
// We query a PUBLIC recursor (not the system resolver) so the checks reflect
// what Let's Encrypt's distributed validators will see, and shell nothing out
// to `dig` (not guaranteed present in the slim image): Node's dns module is
// enough. Every probe is time-boxed so a wizard run never hangs on them.

function publicResolver () {
  const dns = require('dns');
  const resolver = new dns.promises.Resolver({ timeout: 3000, tries: 1 });
  resolver.setServers(['8.8.8.8', '1.1.1.1']);
  return resolver;
}

/**
 * Send one NS query for <domain> straight to <serverIp> (no recursion) and
 * return the parsed packet. dns2's UDP client has no timeout of its own, so
 * race it against one: a silent server must not hang the wizard.
 */
function queryNsAt (serverIp, domain, timeoutMs = 3000) {
  const DNS = require('dns2');
  const resolve = DNS.UDPClient({ dns: serverIp });
  return Promise.race([
    resolve(domain, 'NS', DNS.Packet.CLASS.IN, { recursive: false }),
    new Promise((_resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      if (t.unref) t.unref();
    })
  ]);
}

/**
 * Delegation lookup that works BEFORE the embedded DNS server is up.
 *
 * A recursive NS query for <domain> needs the zone's own authoritative
 * server to answer; at wizard time that server is the not-yet-booted
 * embedded DNS, so recursion can only fail and would false-warn on every
 * correct first boot. Instead, read the delegation where it actually
 * lives: walk up the label chain to the nearest ancestor zone the public
 * recursor CAN resolve NS for, then ask one of that zone's nameservers
 * directly for `NS <domain>`. Parents answer delegation (referral)
 * queries from their own zone data: the child being down is irrelevant.
 * The referral returned is the closest-enclosing delegation, which is
 * exactly the chain a resolver (or an ACME validator) will follow.
 *
 * Returns:
 *   { ns: string[] }  delegation found (NS hostnames as the parent serves them)
 *   null              parent answered authoritatively: no delegation exists
 *   undefined         could not complete the lookup (offline / filtered DNS)
 */
async function lookupDelegationAtParent (domain) {
  const resolver = publicResolver();
  const labels = domain.split('.').filter(Boolean);
  for (let i = 1; i < labels.length; i++) {
    const ancestor = labels.slice(i).join('.');
    let parentNsHosts;
    try {
      parentNsHosts = await resolver.resolveNs(ancestor);
    } catch (_) {
      continue; // ancestor zone not resolvable (may itself sit behind this host): walk up
    }
    if (!Array.isArray(parentNsHosts) || parentNsHosts.length === 0) continue;
    for (const host of parentNsHosts) {
      const ips = await lookupA(host);
      if (ips.length === 0) continue;
      try {
        const response = await queryNsAt(ips[0], domain);
        const nsRecords = [...(response.answers || []), ...(response.authorities || [])]
          .filter(r => r.type === 2 && r.ns); // 2 = NS
        if (nsRecords.length > 0) return { ns: nsRecords.map(r => r.ns) };
        return null; // parent answered and serves no delegation: genuinely missing
      } catch (_) {
        // this parent NS didn't answer: try its siblings
      }
    }
    return undefined; // parent zone found but none of its NS answered
  }
  return undefined;
}

/** A records for <hostname> via the public recursor; [] on any failure. */
async function lookupA (hostname) {
  try {
    const a = await publicResolver().resolve4(hostname.replace(/\.$/, ''));
    return Array.isArray(a) ? a : [];
  } catch (_) {
    return [];
  }
}

/**
 * Send a minimal DNS SOA query over UDP/53 to <ip> and resolve true if ANY
 * datagram comes back within timeoutMs (the content is irrelevant: even a
 * SERVFAIL/REFUSED proves a listener is reachable at that address). Resolves
 * false on timeout or socket error.
 */
function probeUdp53 (ip, domain, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const dgram = require('dgram');
    const sock = dgram.createSocket('udp4');
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.close(); } catch (_) {}
      resolve(val);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.on('message', () => finish(true));
    sock.on('error', () => finish(false));

    // Header (12 bytes): ID, flags=RD, QDCOUNT=1, rest 0. Question: QNAME +
    // QTYPE=SOA(6) + QCLASS=IN(1).
    const labels = domain.split('.').filter(Boolean);
    const qnameLen = labels.reduce((n, l) => n + 1 + Buffer.byteLength(l), 0) + 1;
    const buf = Buffer.alloc(12 + qnameLen + 4);
    buf.writeUInt16BE(0x1234, 0);
    buf.writeUInt16BE(0x0100, 2);
    buf.writeUInt16BE(1, 4);
    let off = 12;
    for (const l of labels) {
      buf.writeUInt8(Buffer.byteLength(l), off++);
      off += buf.write(l, off);
    }
    buf.writeUInt8(0, off++);
    buf.writeUInt16BE(6, off); off += 2;
    buf.writeUInt16BE(1, off);

    sock.send(buf, 53, ip, (err) => { if (err) finish(false); });
  });
}

/**
 * Try to bind <port> on all interfaces (proto 'udp' or 'tcp') and release it
 * at once. Resolves 'free', 'in-use' (another process holds it), 'denied'
 * (a privileged port and no right to bind it) or the error code.
 */
function probeBind (port, proto) {
  return new Promise((resolve) => {
    const done = (result, close) => {
      try { close(); } catch (_) {}
      resolve(result);
    };
    const onError = (err, close) => {
      if (err.code === 'EADDRINUSE') return done('in-use', close);
      if (err.code === 'EACCES' || err.code === 'EPERM') return done('denied', close);
      return done(err.code || String(err), close);
    };
    if (proto === 'udp') {
      const sock = require('dgram').createSocket('udp4');
      const close = () => sock.close();
      sock.once('error', (err) => onError(err, close));
      sock.bind(port, '0.0.0.0', () => done('free', close));
    } else {
      const server = require('net').createServer();
      const close = () => server.close();
      server.once('error', (err) => onError(err, close));
      server.listen(port, '0.0.0.0', () => done('free', close));
    }
  });
}

/** systemd-resolved hint, printed when port 53 is already taken on the host. */
const SYSTEMD_RESOLVED_HINT = [
  'Modern Linux distributions (Ubuntu 24+, Fedora 40+, recent Debian) run systemd-resolved,',
  'which may hold port 53. To free it:',
  '    sudo systemctl disable --now systemd-resolved',
  '    sudo rm /etc/resolv.conf',
  '    echo "nameserver 1.1.1.1" | sudo tee /etc/resolv.conf',
  'Then check with: sudo ss -tulnp | grep \':53 \''
];

function bar (n = 50) { return '─'.repeat(n); }

/**
 * `core.id` written for the subdomain topology: the core's URL is derived as
 * https://<core.id>.<dns.domain>, and the first boot publishes core.<domain>.
 */
const SUBDOMAIN_CORE_ID = 'core';

/** `core.id` a dnsLess config leaves at its default (the wizard does not set it there). */
function defaultCoreId () {
  try {
    const defaults = yaml.load(fs.readFileSync(path.resolve(__dirname, '../config/default-config.yml'), 'utf8'));
    return (defaults && defaults.core && defaults.core.id) || 'single';
  } catch (_) {
    return 'single';
  }
}

/**
 * Default `pryvio/open-pryv.io:<tag>` image string used in the generated
 * run-pryv.sh + check-config.sh launchers. The Dockerfile bakes
 * `PRYV_IMAGE_TAG` from a build arg (CI sets it to the git ref name on
 * tag pushes) so a wizard run from inside the container always emits a
 * default that matches the running image: operators don't get pinned
 * to a stale literal across RC bumps. Local `docker build .` without
 * `--build-arg IMAGE_TAG=...` falls back to `dev`.
 */
function defaultImageRef () {
  const tag = process.env.PRYV_IMAGE_TAG || 'dev';
  return 'pryvio/open-pryv.io:' + tag;
}

/**
 * Emit a YAML section: header banner + per-line doc-comments + yaml.dump
 * of the data subtree. The header banner is sized to a stable width so
 * the file scans well in a text editor.
 *
 * Generated output:
 *   # ── Section title ─────────────────────────────────
 *   # one or more docstring lines
 *   key: value
 *   ...
 */
function section (yaml, title, doc, obj) {
  const HEADER_WIDTH = 60;
  const headerPad = Math.max(3, HEADER_WIDTH - title.length - 4);
  const header = '# ── ' + title + ' ' + '─'.repeat(headerPad);
  const docBlock = (Array.isArray(doc) ? doc : [doc]).map(l => '# ' + l).join('\n');
  const body = yaml.dump(obj, { lineWidth: 100, noRefs: true });
  return '\n' + header + '\n' + docBlock + '\n' + body;
}

/**
 * Returns a commented-out YAML appendix appended to every generated
 * pryv-config.yml. Surfaces the most-commonly-needed optional config
 * sections the wizard does NOT prompt for, so operators can uncomment
 * + tweak in place rather than hunting through default-config.yml.
 *
 * MAINTENANCE: keep in sync with `config/default-config.yml` and
 * `config/production-config.yml`. New top-level config sections that an
 * operator typically tunes (email, MFA, hostings, observability, custom
 * extensions, multi-core CLI paths, …) should land here as commented-out
 * blocks. Field-level changes to existing sections (added keys,
 * renamed keys, default-value flips) need a mirror edit here. The
 * appendix is exercised by the init wizard tests
 * (`components/api-server/test/init-wizard-cli.test.js`).
 * `writtenKeys`: the top-level keys of the generated config; a block starting
 * at one of them gets a merge note (see `markMergeTargets`).
 */
function buildOptionalAppendix ({ dnsLess, dataFolder, platformEngine = 'rqlite', fileEngine = 'filesystem', authUiUrl = 'https://account.example.com', hasHostedSites = false, hasLockdown = false, writtenKeys = [] }) {
  // Diskless platform storage: only meaningful for single-core dnsLess in
  // full PG mode; shown on every dnsLess install whose platform data stays
  // in rqlite, omitted when the wizard already enabled it.
  const PLATFORM_DISKLESS_BLOCK = (dnsLess && platformEngine === 'rqlite')
    ? `
# # storages.platform — single-core dnsLess deployments in full PG mode can
# # keep platform data (registrations index, DNS records, TLS certs, …) in
# # PostgreSQL instead of the embedded rqlite: no rqlite process and no
# # platform files on local disk (diskless shape — pair with off-disk
# # attachments, storages.file.engine: s3 or postgresql). Migrate existing
# # platform data FIRST (master stopped):
# #   node bin/migrate-platform.js --from rqlite --to postgresql
# # Moving to multi-core later requires migrating back to rqlite.
# # storages:
# #   platform:
# #     engine: postgresql
`
    : '';

  // Off-disk attachment storage: shown when the wizard left attachments on
  // the local filesystem.
  const ATTACHMENTS_BLOCK = fileEngine !== 'filesystem'
    ? ''
    : `
# # storages.file + storages.engines.s3 — store event attachments on an
# # S3-compatible object store (AWS S3, MinIO, Ceph RGW, …) instead of the
# # local filesystem (diskless shape).
# # storages:
# #   file:
# #     engine: s3
# #   engines:
# #     s3:
# #       endpoint: https://s3.example.com   # omit for AWS (region-derived)
# #       region: us-east-1
# #       bucket: pryv-attachments
# #       accessKeyId: null                  # null = AWS credential chain / IAM
# #       secretAccessKey: null
# #       forcePathStyle: true               # required by MinIO / most self-hosted
# #       keyPrefix: ''
# #
# # Alternative for LOW attachment volume only: keep attachments inside
# # PostgreSQL (no extra service; attachment bytes inflate the database,
# # its WAL and every backup):
# # storages:
# #   file:
# #     engine: postgresql
`;

  const HOSTINGS_BLOCK = dnsLess
    ? `# # hostings — single-core dnsLess deployments don't need this; the
# # auto-generated hostings hierarchy in /reg/hostings is sufficient.
# # For multi-core or multi-region setups, declare explicit hostings:
# # hostings:
# #   regions:
# #     europe:
# #       name: Europe
# #       zones:
# #         eu-west:
# #           name: Western Europe
# #           hostings:
# #             aws-eu-west-1:
# #               name: AWS Frankfurt
# #               url: ${dnsLess ? 'https://eu.example.com' : 'https://core.eu.example.com'}
# # A value written to the platform store (key hostings) replaces this whole block.`
    : `# # hostings — declares regions/zones surfaced via /reg/hostings so the SDK
# # picks the closest core per user. Auto-generated when unset; for multi-
# # region deployments, declare explicitly:
# # hostings:
# #   regions:
# #     america:
# #       name: America
# #       zones:
# #         usa-east:
# #           name: USA East
# #           hostings:
# #             aws-us-east-1:
# #               name: AWS Virginia
# #               url: https://core-use1.example.com
# #     europe:
# #       name: Europe
# #       zones:
# #         eu-central:
# #           name: Germany Stuttgart
# #           hostings:
# #             aws-eu-central-1:
# #               name: AWS Frankfurt
# #               url: https://core-euc1.example.com
# # A value written to the platform store (key hostings) replaces this whole block.`;

  const text = `
# ─────────────────────────────────────────────────────────────────────
# Optional sections — wizard did NOT prompt for these. Uncomment + edit
# the blocks you want to enable. See config/default-config.yml in the
# image for the complete field surface + defaults.
# Many keys can also be held in the platform store, for every core or as
# a row of one core (per-core rows: http.trustedProxies, caching, some
# limits and access request settings, the cluster workers...): the
# comments of default-config.yml say which; such a row replaces the line
# here.
# Each block starts at its top-level key. When that key is already in
# this file (written above, or in another block you uncommented), merge
# the block into the existing one, key by key at every level: a key
# written twice in one mapping stops the core at boot.
# ─────────────────────────────────────────────────────────────────────

# # http.trustedProxies: whose X-Forwarded-For is believed for the client
# # address recorded in the audit log. The default (loopback) is right for a
# # core exposed directly and for a proxy on the same host. A proxy reaching
# # the core over a Docker bridge (e.g. Dokku nginx) or from another host must
# # be listed, or every request is recorded with the proxy's address.
# http:
#   trustedProxies: ['loopback', '172.17.0.1']   # Docker bridge gateway

# # services.email — password-reset + welcome emails over in-process SMTP.
# # Skip the wizard's microservice path unless you run a separate service-mail
# # container. The 'in-process' method renders + sends from the api-server.
# services:
#   email:
#     # Whole-feature switch (a boolean): false sends no mail at all.
#     enabled: true
#     # One switch per mail, all on by default (config/default-config.yml
#     # describes each one).
#     sendWelcome: true
#     sendResetPassword: true
#     # Needs auth.emailVerificationPageURL (asked by the wizard) and a
#     # working mail setup; set false to turn it off.
#     sendVerifyEmail: true
#     # Notice to the account's address when its MFA is enrolled, replaced,
#     # turned off or recovered.
#     sendMfaChange: true
#     # Notice to the account when an administrator releases one of its
#     # external ids.
#     sendExternalIdReleased: true
#     # Account auto-deletion: confirmation of a schedule, reminders before
#     # the deletion, notice of a deletion that could not be done, notice of
#     # a suspension before the erasure (and its final notice).
#     sendAccountDeletionScheduled: true
#     sendAccountDeletionReminder: true
#     sendAccountDeletionBlocked: true
#     sendAccountSuspended: true
#     # Account transfer to a beneficiary: the named and claim mails are how
#     # a transfer reaches its beneficiary, keep them on where transfers are
#     # offered.
#     sendAccountTransferNamed: true
#     sendAccountTransferClaim: true
#     sendAccountTransferStarted: true
#     sendAccountTransferCancelled: true
#     sendAccountTransferLapsed: true
#     sendAccountTransferCompleted: true
#     # Notice to a developer's account when a reviewer decides about one of
#     # its OAuth applications or its publisher account.
#     sendOauthReviewDecision: true
#     method: in-process
#     from:
#       name: 'My Pryv'
#       address: 'no-reply@example.com'
#     # The SMTP host, port, TLS and credential (or url and key of a mail
#     # service) can also be rows of this core in the platform store (the
#     # portal's mail delivery section): the credential sealed under
#     # core.secretsKey and bound to the host, port and TLS; owner only.
#     smtp:
#       host: smtp.example.com
#       port: 587
#       secure: false
#       auth:
#         user: smtp-user
#         pass: smtp-password

# # services.mfa — two-factor for app + personal accesses.
# # Multi-method: an authenticator app (TOTP, RFC 6238) is the default method
# # and is ENABLED BY DEFAULT (works out of the box, no external service). SMS
# # stays off until configured. Set active: false to disable MFA entirely.
# # methods.totp.secretsKey is a base64 32-byte at-rest key for TOTP secrets;
# # leave empty to derive it from auth.keyRoot (else auth.adminAccessKey:
# # rotating that key then invalidates enrolments). Legacy single-valued mode
# # is still honoured. The SMS method's settings, limits and endpoints can be
# # set for every core in the platform store (owner, second factor); the
# # endpoints, which carry the provider's credentials, sealed under auth.keyRoot,
# # with a row of one core for a region with its own provider.
# # services:
# #   mfa:
# #     active: true
# #     defaultMethod: totp        # totp | sms
# #     methods:
# #       totp:
# #         active: true
# #         issuer: ''             # otpauth issuer label; '' => dns.domain
# #         digits: 6
# #         periodSeconds: 30
# #         driftSteps: 1
# #         secretsKey: ''         # base64 32-byte; '' => derive from auth.keyRoot
# #         secretsKeyPrevious: '' # the former key during bin/keys.js rekey-envelopes
# #       sms:
# #         active: false
# #         mode: single           # single | challenge-verify
# #         endpoints:
# #           single:
# #             url: https://sms-gateway.example.com/send
# #             method: POST
# #             headers: { Authorization: 'Bearer <api-token>' }
# #             body: '{"to": "{{ phone }}", "text": "code {{ code }}"}'
# #         contentKeys: []        # enrolment keys accepted besides phone (E.164)
# #         codeLength: 6          # single mode: digits of the code (4 to 10)
# #         codeTtlSeconds: 300    # single mode: how long a code is accepted
# #         sendLimits:            # 429 past a limit; 0 disables it
# #           minIntervalSeconds: 30    # between two sends on one MFA session
# #           perUserPerHour: 5
# #           perCorePerHour: 100       # this core, all users (the SMS cost cap)
# #           perDestinationPerDay: 10  # per phone number, across users and cores
# #         # challenge-verify mode: how the provider confirms a code; without
# #         # it only an empty 2xx answer (e.g. 204) is a success.
# #         # endpoints.verify.success: { jsonPath: status, equals: approved }
# #     sessions:
# #       maxPending: 10000        # pending MFA sessions this core holds (429 past it)
# #       maxPendingPerUser: 5     # pending MFA logins per account; a further one ends the oldest
# #     attempts:                  # failed second-factor limits
# #       perSession: 5            # wrong codes allowed in one pending MFA session
# #       perAccountWindowSeconds: 900  # a failure older than this starts the tally afresh
# #       backoff:                 # per-account delay, never a lockout (platform-wide)
# #         freeFailures: 3        # failures before any delay
# #         baseSeconds: 2         # first delay, doubling on each further failure
# #         maxSeconds: 300        # cap (0 disables the per-account backoff)

# # sso — third-party sign-in (Pryv as an OpenID Connect relying party).
# # Single-core / dnsLess only in this version. clientSecret is a per-core
# # secret: here, or sealed in a row of this core set from the administration
# # portal (owner, second factor; the rows apply at the next start of the
# # workers; stateKey stays here). At each IdP register the callback served by
# # THIS core's API host: <callbackBaseURL or public API URL>/auth/sso/<id>/
# # callback (NOT the landingPageURL host). Add these keys under the sso:
# # block above, which already holds the generated stateKey (the per-core
# # secret the sign-in state cookie is keyed on).
# #   enabled: true
# #   landingPageURL: ${authUiUrl}/sso-signin
# #   providers:
# #     google:
# #       issuer: https://accounts.google.com
# #       clientId: <from the IdP app registration>
# #       clientSecret: <per-core secret>
# #       label: Google

# # OpenID Connect for OAuth registry clients (id_token, discovery, JWK Set):
# # one set per platform, best generated in the platform store from the
# # administration portal (or node bin/platform-config.js signing-keys
# # generate): sealed, rotated by its wizard with the waits enforced, no
# # restart; the first key turns OpenID Connect on on every core. Keys listed
# # here instead (or on a core that pins oauth.signingKeys): add them under the
# # oauth: block above. RS256, RSA >= 2048 bits, unencrypted PEM (openssl
# # genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072). The FIRST key signs,
# # all are published (JWK Set cached 5 min). Rotate in 3 restarts: add the new
# # key SECOND and wait >= 5 min; move it FIRST; drop the old one once
# # idTokenTTL has passed. To move them into the store later: signing-keys adopt.
# #   signingKeys:
# #     - kid: '2026-10'
# #       privateKeyFile: /path/to/oidc-signing-key.pem
# #   idTokenTTL: 300

# # Token exchange (RFC 8693) for a resource server in front of this core (a
# # registry client registered with --can-exchange): advertise the grant under
# # the oauth: block above. The data API refuses the tokens issued for a
# # resource server (audienceBoundSessions: true, the default): that resource
# # server exchanges them. Only while a resource server does not exchange yet,
# # set it to false explicitly on this core.
# #   grantTypesSupported:
# #     - authorization_code
# #     - urn:ietf:params:oauth:grant-type:token-exchange
# #   audienceBoundSessions: false
${dnsLess
? ''
: `
# # Per-user issuer: an account's own host (https://<name>.<dns.domain>) is its
# # OAuth issuer (discovery, iss, id_token, pryvApi; tokens redeemed there only).
# # The same value on every core; the consent UI must accept pryvApi on every
# # account host first (app-web-user-account: trustedApiOrigins). Turning it
# # off later ends every refresh chain issued at a per-user issuer (the apps
# # authorize again). Under the oauth: block above.
# #   perUserIssuer: true
`}
# # Logos of OAuth clients on the consent screen: https only, from these hosts
# # (none shown while the list is empty). Under the oauth: block above.
# #   logoHosts:
# #     - logos.example.com

# # Client-secret checks (client_secret_basic / client_secret_post at the token,
# # introspection and revocation endpoints and the token exchange): each worker
# # remembers a SUCCESSFUL check for this many seconds, so a resource server
# # calling at its request rate does not pay a bcrypt comparison (~80 ms) each
# # time. Keyed by the stored secret hash: a rotation, a revoke or a suspension
# # is not delayed by it. No secret is kept, a wrong secret is always checked. Per
# # core, from 0 (off) to 3600. Under the oauth: block above.
# #   clientSecretCacheSeconds: 300    # seconds

# # Client metadata documents: a client names itself by the https URL of a JSON
# # document it publishes; the core serves it as a registry client with the reach
# # of the template below (never the document's). allowList (the cautious
# # setting) accepts the listed hosts only; any accepts any https host (the
# # consent screen must show the host next to the name). Off by default. Print
# # the template from an existing registry client with
# # bin/oauth-client.js template-from <clientId>. Under the oauth: block above;
# # identical on every core except client.allowedAudiences when it names this core's
# # resource URL (a per-user entry, https://{username}.<host>/..., is the same everywhere).
# #   clientMetadataDocuments:
# #     mode: allowList
# #     allowedHosts:
# #       - client.example
# #     deniedHosts: []   # any port, any depth under a wildcard, the apex included
# #     authMethods: [none, private_key_jwt]   # drop private_key_jwt to accept public clients only
# #     newClientsPerMinute: 10       # new client rows per core and minute, before any consent
# #     unconsentedRowSeconds: 3600   # a row no consent reached is deleted past this age
# #     client:
# #       scope: '<the maximum scope set, in the extension grammar>'
# #       allowedAudiences:
# #         - https://<this core host>/adapter/<name>
# #         - https://{username}.<dns.domain>/adapter/<name>   # each account's own address
# #       subjectType: pairwise

# # hostedSites: a reserved name that serves a static folder (e.g. an auth /
# # account UI bundle) or proxies a fixed upstream, instead of a user account.
# # ${dnsLess ? 'dnsLess: served under <publicUrl>/<name>/, same origin as the API (build the bundle with that base).' : 'Served on <name>.<dns.domain>, its own origin. Deploy the folder on every core listing it.'}
${hasHostedSites ? '# # The hostedSites: block above already holds the administration portal: add entries there.\n' : ''}# # The core refuses to boot when the folder has no index.html or a user holds the name.
# # Site answers refuse to be framed (clickjacking); frameAncestors lists who may frame it
# # (keywords quoted, 'none' only alone; x-frame-options cannot be set in headers).
# # hsts: auto (default) sends Strict-Transport-Security only when this core terminates
# # TLS; set always when a proxy in front terminates TLS and the site is HTTPS-only.
# # A platform-store row (owner only, applied at a restart of the workers) may add proxy
# # sites for every core: rows only add sites, https to a public host; static sites stay here.
# # hostedSites:
# #   account:
# #     static: /srv/pryv/sites/account
# #     hsts: auto
# #   docs:
# #     proxy: https://example.github.io/docs/
# #     frameAncestors: ["'self'", "https://app.example.com"]

# # Platform setup and administrators (docs/setup-and-administrators.md).
# # A fresh platform prints a one-time setup code at its first boot (also in
# # setup-code.txt next to this file); enter it on <this core>/system/setup/ or
# # in the portal. codeHash: the SHA-256 of a code you chose instead (nothing
# # is printed; node bin/admin.js setup-code --hash makes one).
# # portal:
# #   site: ${hasHostedSites ? '<the hosted site above>' : 'null'}   # the hosted site that is the portal
# #   url: null   # instead of site: the address of a portal hosted outside the platform
# #   cors:
# #     allowedOrigins: []   # a portal hosted outside the platform: https://host[:port]
# #   spaces: [admin, developer]   # the portal spaces offered (GET /system/portal/settings)
# #   modules:
# #     disabled: []   # portal module ids switched off
# #     order: []      # portal module ids listed first, in this order
# #   customCapabilities: []   # x-<name> capabilities offered to the platform's own portal modules
# # setup:
# #   codeTtlHours: 24
# #   codeHash: null
# #   printCode: true
# #   registrationWhilePending: closed   # closed | open
# # (auth.adminAccessKeyScope, full or break-glass, is written in the auth: block above.)
${hasLockdown ? '# # The admin: block above already holds this core\'s lockdown: merge these keys into it.\n' : ''}# # admin:
# #   session:   # PLATFORM-WIDE: a platform store value replaces these on every core, unless this core's value is stricter
# #     ttlMinutes: 60
# #     stepUpMinutes: 5
# #     requireMfa: true
# #   localPolicy:   # this core only: which administrator grants it accepts
# #     acceptReplicatedGrants: true   # false: only localGrants count here
# #     requireLocalScope: []          # permissions only localGrants give here
# #     localGrants: []                # [{ userId, role }]
# #   scriptTokens:  # this core only: script tokens (AdminToken), read-only credentials for scripts
# #     accept: false                  # true: this core takes them (set it on every core a script calls)
# #     maxTtlDays: 90                 # the longest lifetime this core takes (1 to 366)
${hasLockdown
  ? ''
  : `# #   lockdown:      # this core only: managed elsewhere, not editable through the API
# #     capabilities: {}               # <capability>: editable | readonly | hidden
# #     platformConfig:
# #       readonly: []                 # platform configuration keys
# #     permissions:
# #       refused: []                  # acts of these permissions refused (dns:zone, cores:availability)
# #   # ready-made blocks: config/lockdown-profiles/ (init --lockdown-profile=<name>)
`}
# # Applications registered by developers (oauth.clientRegistration.mode:
# # delegated): what one account may register, the audiences their
# # applications may list (exact entries, https or 'https://{username}.<host>/...';
# # empty: none, so no application can be registered), and the terms a
# # developer accepts first (url and version; null: no terms). Merge these
# # keys into the oauth: block.
# # oauth:
# #   clientRegistration:
# #     limits:
# #       appsPerAccount: 20
# #       creationsPerDay: 5
# #     audiences: []
# #   developerTerms:
# #     url: null
# #     version: null

# # adapterRoutes: expose a sidecar container (a resource server for this core's
# # accounts) under /adapter/<name>/ on every host. The core forwards every method,
# # header and body and authenticates nothing on those paths: the sidecar must.
# # The sidecar sees X-Forwarded-For / -Proto / -Host set by this core; it is the
# # upstream, not a proxy in front, so http.trustedProxies does not list it.
# # On <username>.<dns.domain> the core also sets X-Adapter-Name / X-Adapter-Base
# # and answers 421 for an account of another core (docs/adapter-routes.md).
# # A platform-store row (owner only, applied at a restart of the workers) may hold the
# # route names and paths for every core; upstream and the limits stay here.
# # adapterRoutes:
# #   calendar:
# #     upstream: http://172.17.0.1:7450   # Docker bridge gateway, or a container name
# #     paths: ['/adapter/calendar/', '/.well-known/oauth-protected-resource/adapter/calendar/']
# #     maxBodyBytes: 1048576
# #     idleTimeoutMs: 60000

${HOSTINGS_BLOCK}
${PLATFORM_DISKLESS_BLOCK}${ATTACHMENTS_BLOCK}
# # custom.systemStreams: extend the account schema (e.g. add 'phone',
# # 'address', 'organization'). This list REPLACES the one of
# # config/default-config.yml: keep its 'email' entry, copied first below, or
# # accounts lose their email field. Platform-wide: the same list on every core.
# # custom:
# #   systemStreams:
# #     account:
# #       - id: email
# #         isIndexed: true
# #         isUnique: true
# #         isShown: true
# #         isEditable: true
# #         type: email/string
# #         name: Email
# #         isRequiredInValidation: true
# #       - id: phone
# #         type: phone/number
# #         isIndexed: true
# #         isUnique: true
# #         isShown: true
# #         isEditable: true
# #       - id: organization
# #         type: string/string
# #         isIndexed: false
# #         isShown: true
# #         isEditable: true

# # observability: opt-in telemetry over OTLP/HTTP (any OTLP-ingesting
# # backend, including a collector you host yourself). What is sent is a
# # fixed allow-list: per-method call counts, durations, error counts and
# # sanitized stack traces. It is managed for the whole platform from the
# # administration portal or with bin/observability.js (enable / disable,
# # endpoint, auth headers stored encrypted in the platform database and
# # bound to the stored endpoint): nothing needs to be set here.
# # enabled: false in this file is this core's emergency kill switch: it
# # always wins over the platform setting (restart to apply). enabled: true
# # here counts only while the platform holds no setting, and sends nothing
# # without an OTLP endpoint. otlp.endpoint set here wins over the platform's.
# # observability:
# #   enabled: false   # this core only: telemetry off whatever the platform says

# # platform.piiMode — DEFAULT since 2.0.0-rc.3 is "hashed". The wizard
# # writes piiMode + a fresh piiHmacKey into the generated config above,
# # so this commented block is only useful when an operator wants to
# # opt OUT of hashed mode (legacy single-region deployments) by
# # uncommenting the piiMode: cleartext line below.
# # platform:
# #   piiMode: cleartext   # opt-out; default is hashed
# #   configPollSeconds: 15   # checks of the platform store for a configuration change
# #   configStore:            # this core only: its use of the platform store
# #     ignore: false         # true: load no value from the platform store (escape hatch, one warning at boot)
# #     localOnly: []         # keys, or key prefixes such as oauth.clientRegistration, always taken from this core's files
# #     cacheFile: /app/data/platform-config-cache.json   # the boot cache, an absolute path (default: beside the user data root; false: none)
# #     secrets: true         # false: no secret row of the platform store applied, written through or cached on this core
# #     startWithoutStore: true   # false: a restart while the platform store does not answer waits for it instead of starting on the boot cache
# # core.secretsKey (written above, generated): seals this core's own secrets in
# # the platform store (its SMTP credential, a region's SMS provider); only this
# # core holds it. Back it up with this file; without it those secrets are set
# # again. A secret of the whole platform is sealed under auth.keyRoot.

# # eventFiles: previews (the size of an attached file is bounded by
# # uploads.maxSizeMb).
# # previewsCacheMaxAge: how long (ms) a cached preview file unused is kept
# # (default 1 week).
# # previewsMaxInputPixels: an image declaring more pixels is not decoded
# # (its preview answers 413); previewsRenderConcurrency: previews rendered
# # at once by the previews worker, the others wait.
# # eventFiles:
# #   previewsCacheMaxAge: 604800000
# #   previewsMaxInputPixels: 100000000
# #   previewsRenderConcurrency: 2

# # limits.*: stored sizes and account quotas (files only, restart to apply;
# # set the same values on every core). 0 turns one off.
# # limits.account: quotas of one account (0 = none, the default): events held,
# # bytes of attached files, app and shared accesses. Past one, creating an
# # event, attaching a file or creating an access answers 403 quota-exceeded;
# # reads, updates, deletions, account settings and sign-ins keep working. They
# # are approximate, and no bound on storage (updates always pass, versions and
# # deletion records do not count).
# # limits.fields / accesses / events: size limits of new writes (UTF-8 bytes of
# # the JSON): clientData, description and content, permission entries of one
# # access, files attached to one event. Larger items already stored stay
# # readable; \`node bin/admin.js limits report\` lists them per account. Raise
# # maxContentBytes (up to uploads.maxSizeMb) when apps keep media in event
# # content.
# # limits:
# #   account:
# #     maxEvents: 0
# #     maxAttachmentBytes: 0
# #     maxAccesses: 0
# #   fields:
# #     maxClientDataBytes: 65536
# #     maxDescriptionBytes: 65536
# #   accesses:
# #     maxPermissions: 1000
# #   events:
# #     maxAttachments: 100
# #     maxContentBytes: 10485760

# # webhooks — global delivery tuning. Calls to loopback, private, link-local
# # and other reserved addresses are refused unless listed in
# # allowedPrivateHosts (host names, IPs or CIDR ranges).
# # webhooks:
# #   minIntervalMs: 5000
# #   maxRetries: 5
# #   allowedPrivateHosts: []
# #   requestTimeoutMs: 10000

# # cmc.allowedPrivateHosts — calls to a counterparty (consent, chat,
# # revocations, delegation and OAuth notices) are refused when its URL points
# # to a loopback, private, link-local or other reserved address, uses http, or
# # answers with a redirect; this platform's own host names are always allowed,
# # IP literals are not. List a private core.url literal and other peers on a
# # private network here (host names, IPs or CIDR ranges).
# # cmc.trustedPeers: a counterparty's claimed identity (user@host) is taken
# # only when the endpoint it uses is the one host's platform gives that user,
# # read from host's service information (https://host/reg/service/info, then
# # https://reg.host/service/info). Pin a platform that does not publish it
# # there (a path-prefixed reverse proxy, a closed network): { host, api },
# # host as the peer names itself, api its URL template with {username}.
# # cmc.allowedPeerHosts: null: no restriction; a list, even empty: consent, chat
# # and system exchanges only with this platform and the listed identity hosts
# # (the host of user@host, its port if any, exact match).
# # cmc:
# #   allowedPrivateHosts: []
# #   trustedPeers: []
# #   allowedPeerHosts: null

# # delegation.*: account delegation limits. Pending invites one account may
# # hold, received as a delegate and sent to delegates (past either: 429
# # delegation-too-many-pending-invites; 0 or below = the default, at most 500,
# # not an integer refuses the start). accountCreation: delegations.createAccount follows the
# # registration policy (an invitation token where registration needs one,
# # closed while the setup is pending) unless followRegistrationPolicy is
# # false, and one account creates at most maxPerDay accounts a day.
# # delegation:
# #   maxPendingInvitesReceived: 50
# #   maxPendingInvitesSent: 20
# #   accountCreation:
# #     followRegistrationPolicy: true
# #     maxPerDay: 20

# # access.trustedAuthUrls — let apps request their OWN auth page on
# # POST /reg/access (optional 'authUrl' body field). Only URLs matching an
# # entry below are honored (same protocol + host, path on a '/' boundary);
# # anything else is rejected with 400. Unset = client authUrl always refused.
# # access.returnOrigins: the origins each app's access requests may return
# # to (the 'returnURL' the auth page redirects to), same grammar as
# # auth.trustedApps: '<appId>@<origin>' entries, comma separated, '*' as the
# # app id binds every app, '<appId>@*' exempts one. A bound app's request
# # whose returnURL is on another origin is refused with 400; app ids not
# # listed stay unrestricted unless a '*@' entry exists. Only the origin of
# # an entry counts (a path in it is ignored); write a custom-scheme host
# # (myapp://callback) exactly as the app sends it. Unset = no app
# # bound. Set it identically on every core. Redirect hygiene only: binding
# # a client to its redirect is what the OAuth2 flow gives.
# # access.terminalRetentionMs: how long a decided access request (ACCEPTED,
# # REFUSED, ERROR) stays pollable after an app first reads it. Requests are
# # held in memory on the core that created them. 0 keeps them until the
# # request expires (1 h). Default 120000 (2 min).
# # access.handoffTtl: life (seconds) of the one-time credential hand-off
# # secret created when an app asks for shared-secret delivery
# # (credentialHandoff). Clamped to the request's remaining life and to
# # sharedSecrets.maxTtl. Default 600 (10 min).
# # access.maxLiveRequests: how many pending access requests this core holds
# # at once (429 over the ceiling), and access.maxRequestBytes: the size of
# # one request as created (413 over it; its decision may add up to 8 KiB
# # more, so a request created at the ceiling can be accepted). Creating a
# # request needs no credentials, so together they bound the memory a flood of POST
# # /reg/access can take. Put a rate limit in the reverse proxy as well.
# # 0 = no ceiling. Defaults 10000 and 16384 (a real request stays under 4 KB).
# # access.maxLiveRequestsPerIp: live requests one address (IPv4, or an IPv6
# # /64) may hold on this core (429 past it; default 50, 0 = off). It honours
# # http.trustedProxies only: behind a proxy, list the proxy there.
# # access.unopenedRequestTtl: seconds a request lives until a poll first reads
# # it (default 600; the first read gives it the full hour).
# # access.openedOnlyByAuthPage: only the auth page's read (?authPage=1, sent
# # by app-web-user-account) opens a request, not the app's polls (default
# # false; turn on once your auth page sends the flag).
# # access.requirePollChallenge: refuse access requests without a
# # pollChallenge (400 poll-challenge-required), so the granted token always
# # waits behind a verifier the app keeps (default false; turn it on once
# # every app sends one, same value on every core).
# # access.requireDecideProof: refuse a decision on an access request no
# # auth page claimed (400 decide-proof-required); a claimed request always
# # needs its page's proof (default false; turn it on once every auth page
# # sends Pryv-Decide-Challenge, same value on every core).
# # access.checkApiEndpoint: 'log' (default) logs an ACCEPTED decision whose
# # apiEndpoint is not the account's endpoint built from service.api and
# # stores it as posted; 'enforce' refuses it (400). Enforce once every auth
# # page posts the platform's endpoint (no alias, no core-specific address).
# # access.requesterDisplay: 'declared' (default) lets the auth page show the
# # name, logo and purpose line an app declares on its access request, marked
# # as self-declared next to the app id; 'off' ignores them.
# # access.logoHosts: hosts a declared logo may come from (host, or host:port
# # for another port than 443; an international name in its xn-- form); the
# # user's browser fetches it there. Empty (default): no declared logo.
# # access:
# #   trustedAuthUrls:
# #     - https://auth.example.com/my-auth/
# #   returnOrigins: 'my-app@https://app.example.com, dev-app@http://localhost:*'
# #   terminalRetentionMs: 120000
# #   handoffTtl: 600
# #   maxLiveRequests: 10000
# #   maxRequestBytes: 16384
# #   maxLiveRequestsPerIp: 50
# #   unopenedRequestTtl: 600
# #   openedOnlyByAuthPage: false
# #   requirePollChallenge: false
# #   requireDecideProof: false
# #   checkApiEndpoint: log
# #   requesterDisplay: declared
# #   logoHosts: []

# # accesses.deletionRecords.retentionDays — days a deleted access is kept as a
# # deletion record (with its earlier versions and its access-index row) before
# # the master removes it, once a day. Past it, audit pages and event authors
# # show that access by id only, and a breach cannot be scoped from its id.
# # 0 (default) = kept until the account is deleted.
# # accesses.maxAliasesPerAccount — most aliases one account may hold (the
# # r- names of accesses created with randomAlias, plus its former usernames,
# # default 1000). Past it, randomAlias is refused. An alias is held until its
# # access is deleted: an expired access keeps it.
# # accesses.childClip: 'off' (default) or 'enforce'. With 'enforce', a shared
# # access created by an app access reaches, at each call, no more than that
# # app access holds then, and stops working once it expired or was deleted.
# # Run node bin/access-scope-audit.js (read only) before turning it on.
# # accesses:
# #   deletionRecords:
# #     retentionDays: 0
# #   maxAliasesPerAccount: 1000
# #   childClip: 'off'

# # versioning.deletionRecords.retentionDays: days a deleted event is kept as
# # a deletion record (events.get with modifiedSince and includeDeletions) before
# # a pass removes it, with the event's earlier versions, once a day (at most
# # 36500). A client syncing with a modifiedSince older than that misses those
# # deletions and must read its data again in full. Whole days. A row of the
# # platform store only keeps the records at least as long as this value (it
# # may lengthen it or turn the purge off): turning it on is this line.
# # 0 (default) = kept until the account is deleted.
# # versioning:
# #   deletionRecords:
# #     retentionDays: 0

# # auth.usernameChangeLimit — how many times an account may change its
# # username (default 2; 0 disables it). Every former username stays held by
# # the account as an alias, so accesses issued under it keep working.
# # auth:
# #   usernameChangeLimit: 2

# # auth.passwordCheckConcurrency / auth.passwordCheckQueue — password hashes
# # and checks (account passwords, OAuth client secrets) one API worker runs at
# # once (default 2), and how many wait at most 10 s for a turn (default 50).
# # Beyond that: 429 too-many-requests on the API, 503 temporarily_unavailable
# # on the OAuth endpoints, both with Retry-After; not a failed attempt. Keep
# # the concurrency below UV_THREADPOOL_SIZE; 0 disables the limit.
# # auth:
# #   passwordCheckConcurrency: 2
# #   passwordCheckQueue: 50

# # auth.accessTokensKey — SECRET. Access tokens and session ids are stored as
# # a keyed hash plus an encrypted copy, with keys derived from this base64
# # 32-byte key, or from auth.keyRoot when empty (the default). A core finding
# # tokens under another key refuses to start: setting or changing this key
# # needs \`node bin/access-tokens.js rekey\` (core stopped). auth.keyRoot (written
# # above, generated) is the root of the derived keys, the same on every core,
# # changed only through \`node bin/keys.js change-root\` (INSTALL.md, "Changing
# # the key root"): auth.adminAccessKey rotates freely.
# # auth:
# #   accessTokensKey: ''

# # storages.engines.postgresql.statementTimeoutMs / idleInTransactionTimeoutMs
# # — time limits on the database work of API request handling (default 30000
# # and 60000 ms). A longer statement is stopped (503 api-unavailable); a
# # streamed response is limited per batch of rows; an idle transaction is
# # closed. Migrations, command-line tools, account deletion and background
# # jobs are not limited. 0 turns a limit off.
# # storages:
# #   engines:
# #     postgresql:
# #       statementTimeoutMs: 30000
# #       idleInTransactionTimeoutMs: 60000

# # account.storageUsed.intervalHours: the core recomputes each account's
# # storageUsed (account.get) every N hours (default 24, first pass ~15 min
# # after boot); 0 turns it off (then run components/api-server/bin/nightly).
# # account:
# #   storageUsed:
# #     intervalHours: 24

# # account.autoDeletion: users may schedule their account's deletion (or a
# # transfer to a beneficiary) at a date or after a period without use, with
# # reminder mails at 60, 30, 7 and 1 day(s). inactivity.defaultDays is an
# # operator preset for plain accounts with an email address (null = never,
# # the default; needs accessTracking.isActive, mail and service.account).
# # Per core: set the same values on every core for a platform-wide preset.
# # Use = sign-ins and personal tokens (a delegate's included); app accesses
# # count only with inactivity.countAppUse: true.
# # Try a preset with dryRun: true first (logs, sends and deletes nothing).
# # account:
# #   autoDeletion:
# #     enabled: true
# #     dryRun: false
# #     inactivity:
# #       defaultDays: null
# #       minDays: 90
# #       maxDays: 3650
# #       countAppUse: false
# #     userOverride: true
# #     allowUserOptOut: true
# #     date:
# #       minLeadDays: 14
# #     reminders:
# #       leadDays: [60, 30, 7, 1]
# #       minNoticeDays: 7
# #     sweepIntervalMs: 21600000
# #     maxDeletionsPerPass: 20
# #     transfer:
# #       claimWindowDays: 90
# #       identitySecretsKey: null
# #       identitySecretsKeyPrevious: null # the former key during bin/keys.js rekey-envelopes
# #     # Days a due account stays suspended (locked, its holder can
# #     # reactivate it) before its erasure; 0 = erased at the deadline. 30 is
# #     # a sensible value: say it in the privacy notice.
# #     suspension:
# #       graceDays: 0

# # accountErasure.ledger: a durable record of each erased account (keyed
# # hashes of its id and name, when, why, which core), kept retentionDays
# # (default 5 years, 0 = forever) in the platform database. Admin routes
# # GET /system/admin/erasures and POST /system/admin/erasures/lookup, tool
# # bin/erasures.js; bin/backup.js --restore refuses an account erased after
# # its backup unless --restore-erased. hmacKey: base64 of 32 bytes, the same
# # on every core (empty = derived from auth.keyRoot, else auth.adminAccessKey);
# # this wizard writes a generated one above (section
# # "Erasure ledger key"): keep it. Platform-wide: the same values on every core.
# # accountErasure:
# #   ledger:
# #     enabled: true
# #     retentionDays: 1825
# #     hmacKey: ''

# # managedStorage: per-account streams and events the platform controls
# # (usage records, budgets), reached as :_managed: streams through the
# # standard API (docs/managed-storage.md). active is read at boot: the same
# # value on every core. userAccess.permissions is what the account holder may
# # do there (stream permissions of :_managed: streams; [] = nothing); it is
# # platform-wide, also settable through /system/admin/platform-config.
# # onUserDelete keep (the data outlives an account erasure, for the platform)
# # or erase; retentionDays purges retained data that old (null = until purged).
# # storages.managed: where it lives, per core, never shared between cores
# # (PostgreSQL: the engine database, or postgresql: { database: ... } for a
# # database of its own; SQLite: sqlite.path, outside the users directory and
# # on a persistent volume).
# # managedStorage:
# #   active: false
# #   userAccess:
# #     permissions: []
# #   onUserDelete: keep
# #   retentionDays: null
# # storages:
# #   managed:
# #     engine: null
# #     postgresql: null
# #     sqlite:
# #       path: null

# # audit.platformTrail.filter: which calls without an account of this core
# # (GET /system/admin/audit, bin/admin.js audit tail) are stored, among those
# # audit.storage.filter selects. Default "admin-acts": the administration
# # acts only; public traffic (auth.register, oauth.*, sso.refused,
# # mfa.recover) stays in syslog unless named here (or include: ['all']);
# # an opted-in public record keeps the caller's IP address.
# # retentionDays: null keeps the trail (default); a whole number from 30 to
# # 36500 removes, once a day, its records older than that, after recording
# # the removal in the trail (export first: node bin/admin.js audit export).
# # Per core, in this file only. 2190 (six years) for HIPAA or when unsure,
# # 1095 otherwise; under 365 the boot warns. pruneOnlyExported: true removes
# # nothing a recorded export (node bin/admin.js audit export) does not cover;
# # with no export, nothing is removed. node bin/admin.js audit prune --before
# # removes by hand, under the same rules.
# # audit.accountTrails.retentionDays: null keeps the accounts' own audit
# # trails (default); a whole number from 30 to 36500 removes their records
# # older than that, oldest first, after recording the removal in each
# # account's trail (account.auditPruned), the kept trails of erased accounts
# # included. Per core, in this file only. 2190 (six years) for HIPAA or when
# # unsure; under 365 the boot warns. node bin/admin.js audit prune-users
# # removes a first backlog by hand, under the same rules.
# # audit.chain.active: true (the default) links each stored audit record to
# # the one before it by a SHA-256 hash (tamper evidence, verified offline:
# # docs/audit-chain.md). Platform-wide: the same on every core. Upgrade every
# # process of a core together.
# # checkpoint: with privateKeyFile set (an Ed25519 PEM readable by the core's
# # user only, off the database volume: node bin/audit-chain.js keygen --out
# # <file>), the head of each trail is signed every everyRows records or
# # everySeconds; keyId, when set, is the key id the file must have. Each
# # signed checkpoint can be copied outside the store: appended to anchorFile
# # and/or written to the standard input of anchorCommand (a list: program,
# # then arguments; credentials from its own environment, never its
# # arguments). everyRows / everySeconds: platform-wide; the key and anchor:
# # per core.
# # audit:
# #   chain:
# #     active: true
# #     checkpoint:
# #       everyRows: 1000
# #       everySeconds: 3600
# #       privateKeyFile: null
# #       keyId: null
# #       anchorFile: null
# #       anchorCommand: null
# #   platformTrail:
# #     filter:
# #       methods:
# #         include: ['admin-acts']
# #         exclude: []
# #     retentionDays: null
# #     pruneOnlyExported: false
# #   accountTrails:
# #     retentionDays: null

# # caching.accessMaxAgeSeconds — max age of cached accesses, streams and
# # username lookups (default 60). Bounds how long a worker that missed an
# # invalidation keeps using a deleted or changed access; a lower value costs
# # more storage reads (about one per user per worker per period).
# # caching:
# #   accessMaxAgeSeconds: 60

# # cmc.retryLoop.enabled — durable retry of failed cross-account deliveries
# # (one worker re-dispatches from each user's retry queue): consent revokes
# # whose counterparty was down, offboarding sweeps of group accounts, the
# # periodic ledger pass. On by default; off = nothing queued, a warning at
# # boot. cmc.memberAccess.* — the accesses a group's core mints on
# # patients' accounts for its members: default / min / max lifetime in
# # seconds (24 h, 60 s, 7 d), the budgets per membership for the whole core
# # (new member accesses: ratePerMinute sustained after a mintBurst from
# # idle; requests of any kind, re-asks of a live access included:
# # askRatePerMinute after an askBurst; chat replies of a member on patient
# # chat streams: chatRatePerMinute after a chatBurst; a spent budget
# # answers 429 with Retry-After), concurrent mints per (membership,
# # patient) per worker,
# # whether to mint on a patient core that refuses the member stamp (older
# # release; the access then names the member only), and the ledger pass
# # interval.
# # cmc:
# #   retryLoop:
# #     enabled: true
# #     startScheduler: true
# #     intervalMs: 60000
# #     perUserLimit: 100
# #   memberAccess:
# #     defaultTtl: 86400
# #     minTtl: 60
# #     maxTtl: 604800
# #     ratePerMinute: 1000
# #     mintBurst: 5000
# #     askRatePerMinute: 3000
# #     askBurst: 10000
# #     chatRatePerMinute: 60
# #     chatBurst: 120
# #     maxInFlightPerMembership: 1
# #     allowNameOnly: true
# #     sweepIntervalMs: 60000

# # logs.console.format.json — one JSON object per line ({timestamp, level,
# # name, pid, message, context}) for log collectors / log-based alerting.
# # Also switchable per-run with the LOG_FORMAT=json environment variable.
# # (Merge into the logs: section above.)
# # logs:
# #   console:
# #     format:
# #       json: true

# # logs.file.rotation.maxSize — size cap of one daily log file (e.g. "10m",
# # unit k / m / g): past it a new file starts the same day. Unset = no cap.
# # (Merge into the logs: section above.)
# # logs:
# #   file:
# #     rotation:
# #       maxSize: 10m

# # storages.contentIndexes: acceleration indexes for events.get content/
# # clientData query conditions (PLATFORM-WIDE: declare identically on every
# # core). Queries are correct without indexes; declaring paths only speeds
# # them up, per account: eq, in (up to 100 values), range and prefix
# # conditions on the path. A types scope serves reads naming exactly those
# # types (not type/*). Values too large for an index (strings over 512
# # characters) are still written, and found by eq / in by scan; the prefix
# # index holds the first 256 characters of every string. Declare paths whose
# # values are selective within an account (import keys, external ids): on a
# # path with few distinct values, a small page can read slower with the
# # declaration. Built at start, concurrently; the start waits for them.
# # Ignored by engines without index support (SQLite, scan-only).
# # storages:
# #   contentIndexes:
# #     - field: content              # or clientData
# #       path: drug.codes.atc        # dot-path, or $ for root scalar values
# #       types: ['medication/exposure-assertion-v1']   # optional scoping
# #     - field: clientData           # an import that de-duplicates on a source key
# #       path: sourceKey

# # cluster.discoveryEnabled — set true on multi-core deployments using
# # DNS-based rqlite joiners (-disco-mode dns). Leave OFF on single-core.
# # cluster:
# #   discoveryEnabled: false

# # storages.engines.rqlite.bootstrapCluster: multi-core
# # (cluster.discoveryEnabled) only. false (default) = a voting core whose
# # Raft data dir is empty joins the platform's cluster (-join, the other
# # cores listed in lsc.<domain>) and never bootstraps one of its own: it does
# # not start while none of them is reachable. true = it may bootstrap the
# # cluster: set it on the first core of a NEW multi-core platform for its
# # first start only, then remove it. A core holding Raft state (any restart)
# # or a non-voter is not affected. A core set up by this wizard needs none:
# # without cluster.discoveryEnabled it bootstraps its own one-node cluster on
# # its first start, and the cores added later join it (SINGLE-TO-MULTIPLE.md).
# # storages:
# #   engines:
# #     rqlite:
# #       bootstrapCluster: false

# # cluster.clockSkewSeconds: tolerance (seconds) when checking that the local
# # clock falls inside a TLS certificate's validity window; a certificate
# # outside it is not materialized nor hot-swapped. 0 disables. Keep the host
# # clock synchronized (chronyd / ntpd).
# # cluster:
# #   clockSkewSeconds: 30

# # letsEncrypt.atRestKeyPrevious: SECRET, set only while letsEncrypt.atRestKey
# # is changed: the former key (base64 of 32 bytes), the same on every core.
# # The certRenewer core rewrites the rows still sealed under it; remove it
# # once \`node bin/certificates.js status\` says so. Never an exposed key: see
# # "Rotating letsEncrypt.atRestKey" in SINGLE-TO-MULTIPLE.md.
# # letsEncrypt:
# #   atRestKeyPrevious: ''

# # storages.engines.rqlite.readyTimeoutMs — how long the master waits for
# # the embedded rqlited's HTTP API at boot (default 30000 ms). Raise it if
# # this node logs "rqlited did not become ready" and restarts on boot.
# # storages:
# #   engines:
# #     rqlite:
# #       readyTimeoutMs: 60000

# # storages.engines.rqlite.readWaitMs: how long a platform read that gets no
# # answer (a leader change, rqlited not reachable) is sent again before it
# # fails (default 3000 ms; 0 = one attempt). The API then answers 503
# # api-unavailable with Retry-After, the embedded DNS SERVFAIL.
# # storages:
# #   engines:
# #     rqlite:
# #       readWaitMs: 3000

# # storages.engines.rqlite.localReadFreshnessMs: reads that tolerate a short
# # delay (OAuth token introspection: client records, client revocations, the
# # token index) are answered by this core's own copy of the platform DB once it
# # was seen in sync with the leader and while it hears from the leader
# # within this time (default 1000 ms, at most 60000); otherwise by the leader.
# # In normal replication an operator's revoke or suspend reaches a core that is
# # not the leader after the replication delay; a copy catching up after an
# # outage this process did not notice (a few seconds at most) can answer from
# # older data until it has caught up. 0 = always ask the leader.
# # storages:
# #   engines:
# #     rqlite:
# #       localReadFreshnessMs: 1000

# # storages.engines.rqlite.logFile: by default the embedded rqlited writes
# # to the master's own output; set a path to have it append there instead.
# # storages.platform.integrityCheckIntervalMs: the master re-checks this
# # core's platform DB copy at this interval (default 3600000 = 1 h, 0 = off)
# # and logs an ERROR when the check fails.
# # storages:
# #   platform:
# #     integrityCheckIntervalMs: 3600000
# #   engines:
# #     rqlite:
# #       logFile: var-pryv/logs/rqlited.log

# # storages.engines.rqlite.httpBindAddr: the embedded rqlited's HTTP API
# # listens on loopback only (default null), also on multi-core: it is
# # plaintext and, without auth.password, unauthenticated; cores replicate
# # over the Raft port. Setting an address exposes it there (a boot warning
# # says so).
# # storages:
# #   engines:
# #     rqlite:
# #       httpBindAddr: null

# # storages.engines.rqlite.auth: credentials on the rqlite HTTP API. With a
# # password (SECRET, the same on every core, 32+ random characters) the core
# # sends HTTP basic credentials on every call to its platform database and
# # the rqlited it spawns requires them (/readyz stays open). A new install
# # gets a generated password. enforce: false = this core sends them but its
# # rqlited does not require them: the first step when turning them on for a
# # running multi-core platform (every core sends before any core requires).
# # The spawned rqlited reads them from <dataDir>.auth.json, beside dataDir:
# # its parent directory must be writable, and volume copies hold the password.
# # storages:
# #   engines:
# #     rqlite:
# #       auth:
# #         password: ''
# #         username: pryv
# #         enforce: true

# # cluster.peerKey / cluster.peerAuth: the core-to-core credential. With
# # peerKey (SECRET, the same on every core, distinct from the admin key) the
# # calls between cores are signed (bound to the destination, the route, the
# # body and the time; replayable for 60 s against the same core), and the
# # forwarded registration is signed with the same key over the sender, the
# # client address, the body and the time; the key itself never travels.
# # peerAuth: adminKey sends the admin key as earlier releases do, signed
# # sends signed calls and still accepts the admin key, signed-only also
# # refuses the admin key on the core-to-core routes (on a running platform:
# # signed on every core first, signed-only in a separate pass). A new
# # install gets a generated key and signed-only.
# # cluster:
# #   peerKey: ''
# #   peerAuth: adminKey
${dnsLess
  ? `
# # core.url: pin this core's externally-reachable URL when 'dns.active'
# # is false but you still want a stable identity (DNSless multi-core).
# # It must be an https origin (no path); core.id is 1-63 lowercase letters,
# # digits or '-'. cluster.allowInsecurePeerUrl: true accepts http: for a
# # development or test cluster only.
# # core:
# #   id: core-use1
# #   url: https://core-use1.example.com
`
  : ''}`;
  return markMergeTargets(text, writtenKeys);
}

/**
 * Adds a merge note before each appendix block that starts at a top-level
 * key the generated config already holds (`writtenKeys`), unless the block's
 * own comment already points at that block. YAML refuses a key twice in one
 * mapping, so such a block uncommented as written stops the core at boot.
 *
 * @param {string} text the appendix
 * @param {Array<string>} writtenKeys top-level keys of the generated config
 * @returns {string} the appendix with the notes
 */
function markMergeTargets (text, writtenKeys) {
  const written = new Set(writtenKeys);
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^(# (?:# )?)([A-Za-z][A-Za-z0-9]*):\s*$/.exec(line);
    if (m && written.has(m[2])) {
      // The block's comment paragraph: the comment lines above, up to a blank line.
      const paragraph = [];
      for (let i = out.length - 1; i >= 0 && out[i].startsWith('#'); i--) paragraph.push(out[i]);
      const pointer = new RegExp(`\\b${m[2]}: (block|section)`);
      if (!paragraph.some((l) => pointer.test(l))) {
        out.push(`${m[1]}(The ${m[2]}: block above is already in this file: merge these keys into it.)`);
      }
    }
    out.push(line);
  }
  return out.join('\n');
}

// Fixed in-container filename. The wizard ALWAYS writes
// `<configDir>/pryv-config.yml`; operators don't pick the name. This keeps
// the generated `run-pryv.sh` self-locating + the docker mount semantics
// trivially predictable.
const CONFIG_FILENAME = 'pryv-config.yml';
// Fixed in-container target the operator MUST mount to. Hardcoded so the
// wizard takes no argument: `docker run -v /host/dir:/app/pryv pryvio init`.
// /app/pryv avoids the /app/config collision (which would mask the image's
// bundled config plugins and crash master.js at boot).
const CONTAINER_CONFIG_DIR = '/app/pryv';

/**
 * Discover the host-side path bind-mounted at the given in-container
 * path by parsing /proc/self/mountinfo. Returns null when no matching
 * mount is found (e.g. running locally without docker, or the mount
 * target doesn't exist).
 *
 * mountinfo per-line format (kernel ABI):
 *   mountID parentID major:minor ROOT MOUNT_POINT mount_opts - fs source super_opts
 * For bind mounts of a regular host directory, ROOT carries the host
 * absolute path on the underlying device (modulo any sub-volume
 * rewriting on btrfs/zfs, which we don't try to invert).
 */
function discoverHostPath (containerPath) {
  let mi;
  try {
    mi = fs.readFileSync('/proc/self/mountinfo', 'utf8');
  } catch (_) {
    return null;
  }
  // Walk in reverse so the most recent (= operator-supplied) mount wins
  // over earlier overlay/system mounts at the same point.
  const lines = mi.split('\n').filter(Boolean).reverse();
  for (const line of lines) {
    const parts = line.split(' ');
    // ROOT is field 4 (1-indexed). MOUNT_POINT is field 5.
    const root = parts[3];
    const mountPoint = parts[4];
    if (mountPoint === containerPath) {
      // Unescape kernel-encoded space/tab/newline/backslash in the path.
      return root.replace(/\\(\d{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
    }
  }
  return null;
}

/**
 * --diagnose: check this host for the install described by the existing
 * config (or, without one, by the answers), without prompting or writing.
 * Returns the exit code: 0 when no problem was found, 1 otherwise.
 */
async function runDiagnose ({ absConfigDir, absConfigPath, dataFolder }) {
  OPTS.nonInteractive = true; // answers come from file / env / profile / defaults only
  const problems = [];
  const notes = [];
  const ok = [];

  console.log();
  console.log('open-pryv.io install diagnostics (no prompt, nothing written)');
  console.log(bar());

  // What to check: the existing config wins over the answers.
  let existing = null;
  if (fs.existsSync(absConfigPath)) {
    try {
      existing = yaml.load(fs.readFileSync(absConfigPath, 'utf8')) || {};
      console.log(`Reading ${absConfigPath}`);
    } catch (err) {
      problems.push(`${absConfigPath} cannot be read as YAML: ${err.message}`);
    }
  }
  let dnsActive, dnsDomain, publicIp, dnsPort, httpPort, acmeHttp;
  let topologyGiven = true;
  if (existing) {
    dnsActive = !!(existing.dns && existing.dns.active === true) && !(existing.dnsLess && existing.dnsLess.isActive === true);
    dnsDomain = existing.dns && existing.dns.domain;
    publicIp = existing.dns && existing.dns.publicIp;
    dnsPort = (existing.dns && existing.dns.port) || 53;
    httpPort = (existing.http && existing.http.port) || 3000;
    // Port 80 only for the HTTP-01 challenge, decided as master.js does.
    const { http01ListenerNeeded } = require('../components/business/src/acme/deriveHostnames.ts');
    const get = (key) => key.split(':').reduce((o, k) => (o == null ? undefined : o[k]), existing);
    acmeHttp = !!(existing.letsEncrypt && existing.letsEncrypt.enabled === true) && http01ListenerNeeded({ get });
  } else {
    console.log(`No ${CONFIG_FILENAME} in ${absConfigDir}: checking the answers (file, env, profile, defaults).`);
    topologyGiven = OPTS.insidePaas || autoAnswer('dnsless') !== undefined;
    const dnsLess = OPTS.insidePaas ? true : await askYesNo('dnsLess', false, 'dnsless');
    dnsActive = !dnsLess;
    dnsDomain = dnsActive ? await ask('dns domain', '', 'dnsdomain') : null;
    publicIp = dnsActive ? await ask('public IP', '', 'publicip') : null;
    dnsPort = 53;
    const tls = OPTS.insidePaas ? 'none' : await askChoice('tls', ['letsEncrypt', 'custom', 'none'], 0, 'tls.strategy');
    httpPort = tls === 'none' ? 3000 : 443;
    acmeHttp = tls === 'letsEncrypt' && dnsLess; // subdomains: DNS-01, port 80 unused
  }
  console.log();

  // Environment
  console.log('▸ Environment');
  if (!fs.existsSync(absConfigDir)) {
    problems.push(`Config directory ${absConfigDir} does not exist (mount a writable host directory there).`);
  } else if (!dirWritable(absConfigDir)) {
    problems.push(`Config directory ${absConfigDir} is not writable.`);
  } else {
    ok.push(`Config directory writable: ${absConfigDir}`);
  }
  if (fs.existsSync(dataFolder)) {
    if (dirWritable(dataFolder)) ok.push(`Data folder writable: ${dataFolder}`);
    else problems.push(`Data folder ${dataFolder} exists but is not writable.`);
  } else {
    notes.push(`Data folder ${dataFolder} does not exist yet (run-pryv.sh creates it).`);
  }
  ok.push(`Node.js ${process.version}`);
  ok.forEach(l => console.log(`  ✓ ${l}`));
  ok.length = 0;

  // Ports
  console.log('▸ Ports');
  if (OPTS.insidePaas) {
    console.log('  ℹ --inside-paas: the platform binds the ports, bind tests skipped.');
  } else {
    if (__dirname === '/app/bin') {
      console.log('  ℹ Inside a container the bind tests see the container\'s own ports; run it with');
      console.log('    `--network host` to test the host\'s.');
    }
    const probes = [];
    if (dnsActive) probes.push([dnsPort, 'udp'], [dnsPort, 'tcp']);
    probes.push([httpPort, 'tcp']);
    if (acmeHttp && httpPort !== 80) probes.push([80, 'tcp']);
    let dnsTaken = false;
    for (const [port, proto] of probes) {
      const result = await probeBind(port, proto);
      if (result === 'free') {
        console.log(`  ✓ ${port}/${proto} is free`);
      } else if (result === 'in-use') {
        problems.push(`Port ${port}/${proto} is already in use on this host: the core cannot bind it.`);
        if (port === dnsPort) dnsTaken = true;
      } else if (result === 'denied') {
        console.log(`  ℹ ${port}/${proto}: no right to bind a privileged port here; run --diagnose as root to test it.`);
      } else {
        console.log(`  ℹ ${port}/${proto}: could not be tested (${result}).`);
      }
    }
    if (dnsTaken) SYSTEMD_RESOLVED_HINT.forEach(l => notes.push(l));
  }

  // DNS chain
  console.log('▸ DNS');
  if (!dnsActive) {
    console.log('  ℹ dnsLess: no embedded DNS, nothing to check.');
  } else if (!dnsDomain && !topologyGiven) {
    console.log('  ℹ No config and no "dnsless" / "dnsdomain" answer: DNS not checked (pass --config-from,');
    console.log('    PRYV_INIT_DNSLESS / PRYV_INIT_DNSDOMAIN or --profile to check a dns-active install).');
  } else if (!dnsDomain) {
    problems.push('dns-active but no domain: set dns.domain in the config, or the "dnsdomain" answer.');
  } else {
    console.log(`  Checking the delegation of ${dnsDomain} (best-effort, a few seconds)…`);
    const delegation = await lookupDelegationAtParent(dnsDomain);
    if (delegation === null) {
      problems.push(`No NS delegation for ${dnsDomain} at its parent zone: Let's Encrypt DNS-01 cannot succeed until the parent delegates it to a nameserver resolving to this host${publicIp ? ` (${publicIp})` : ''}.`);
    } else if (delegation === undefined) {
      console.log(`  ℹ Could not verify the delegation of ${dnsDomain} (offline or filtered DNS).`);
    } else {
      console.log(`  ✓ NS delegation for ${dnsDomain}: ${delegation.ns.join(', ')}`);
      const nsIps = new Set();
      for (const h of delegation.ns) (await lookupA(h)).forEach(ip => nsIps.add(ip));
      if (publicIp && nsIps.size && !nsIps.has(publicIp)) {
        problems.push(`The delegation of ${dnsDomain} resolves to ${[...nsIps].join(', ')}, not to the public IP ${publicIp}.`);
      } else if (publicIp && nsIps.has(publicIp)) {
        console.log(`  ✓ The delegation resolves to the public IP (${publicIp})`);
      }
    }
    if (publicIp) {
      if (await probeUdp53(publicIp, dnsDomain)) {
        console.log(`  ✓ A DNS listener answers on ${publicIp}:53/udp.`);
      } else {
        console.log(`  ℹ No answer on ${publicIp}:53/udp (normal before the core runs; afterwards check the firewall and the -p 53:53/udp mapping).`);
      }
    } else {
      notes.push('No public IP known (dns.publicIp or the "publicip" answer): the UDP/53 reachability test was skipped.');
    }
  }

  console.log();
  if (notes.length) notes.forEach(n => console.log(`  ℹ ${n}`));
  if (problems.length) {
    console.log(`  ✗ ${problems.length} problem(s):`);
    problems.forEach(p => console.log(`    - ${p}`));
  } else {
    console.log('  No problem found.');
  }
  console.log();
  return problems.length ? 1 : 0;
}

/** Printed when this host joins an existing cluster: the wizard writes nothing then. */
function printJoinProcedure () {
  console.log('▸ Joining an existing cluster');
  console.log('  A joining core takes its configuration from a bootstrap bundle issued by the core');
  console.log('  that holds the cluster CA, not from this wizard: nothing is written here.');
  console.log();
  console.log('  1. On the core that holds the cluster CA, issue a bundle for this host:');
  console.log('       node bin/bootstrap.js new-core --id <new-core-id> --ip <this host\'s public IP>');
  console.log('     Move the bundle file and its passphrase to this host by two different channels.');
  console.log('  2. On this host, start the core from the bundle:');
  console.log('       node bin/master.js --bootstrap <bundle file> --bootstrap-passphrase-file <passphrase file>');
  console.log('     (add --bootstrap-ack-trust-system-ca when the first core\'s API has a public certificate).');
  console.log();
  console.log('  Details, voter / non-voter roles and Docker forms: SINGLE-TO-MULTIPLE.md.');
  console.log();
}

async function main () {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    printUsage();
    rl.close();
    return;
  }
  OPTS.dryRun = parsed.dryRun;
  OPTS.force = parsed.force;
  OPTS.nonInteractive = parsed.nonInteractive;
  OPTS.configFrom = parsed.configFrom;
  OPTS.profile = parsed.profile;
  OPTS.diagnose = parsed.diagnose;
  OPTS.insidePaas = parsed.insidePaas;
  OPTS.setupCodeHash = parsed.setupCodeHash;
  OPTS.lockdownProfile = parsed.lockdownProfile;
  OPTS.files = parsed.files;
  if (OPTS.configFrom) ANSWERS = loadAnswersFile(OPTS.configFrom);
  if (OPTS.profile) PROFILE = loadProfile(OPTS.profile);

  // Local-dev escape hatch: skip /app/pryv when PRYV_CONFIG_DIR is set so
  // contributors can run the wizard outside docker without juggling mounts.
  // Inside the image the env var is never set; operators get the
  // hardcoded path + auto-discovery flow.
  const localDevDir = process.env.PRYV_CONFIG_DIR;
  const absConfigDir = localDevDir ? path.resolve(localDevDir) : CONTAINER_CONFIG_DIR;
  const hostConfigDir = localDevDir ? absConfigDir : discoverHostPath(CONTAINER_CONFIG_DIR);

  // --diagnose: checks only. No prompt (so no TTY needed), no write, and an
  // existing config is what it reads rather than a reason to refuse.
  if (OPTS.diagnose) {
    const code = await runDiagnose({
      absConfigDir,
      absConfigPath: path.join(absConfigDir, CONFIG_FILENAME),
      dataFolder: path.join(absConfigDir, 'data')
    });
    rl.close();
    process.exitCode = code;
    return;
  }

  // Resolved before any prompt: an unknown profile name fails at once.
  const lockdownProfile = resolveLockdownProfile();

  // Refuse to run without an interactive TTY, UNLESS answers are being fed
  // programmatically (piped/scripted). Without `-it` on docker run, stdin is
  // closed and the very first prompt EOFs; surface that with the actual fix
  // (`docker run -it …`) rather than a stack trace. --dry-run (and the
  // scripted input modes) legitimately run non-TTY (CI, `answers | init`),
  // so the guard is skipped there; the EOF guard in ask() still fails fast
  // on under-fed input.
  const inputIsPiped = OPTS.dryRun || OPTS.nonInteractive || OPTS.configFrom != null || OPTS.profile != null;
  if (!process.stdin.isTTY && !inputIsPiped) {
    console.error('init: no interactive TTY attached to stdin.');
    console.error('  The wizard needs to prompt you — re-run docker with `-it`:');
    console.error('');
    console.error('    docker run -it --rm \\');
    console.error(`      -v /host/path:${CONTAINER_CONFIG_DIR} \\`);
    console.error('      pryvio/open-pryv.io init');
    console.error('');
    console.error('  (Substitute /host/path with the host directory where you want');
    console.error(`   ${CONFIG_FILENAME} + run-pryv.sh to land.)`);
    process.exit(2);
  }

  if (!fs.existsSync(absConfigDir)) {
    console.error(`init: ${absConfigDir} does not exist inside the container.`);
    console.error(`  Mount a writable host directory at ${absConfigDir}:`);
    console.error('');
    console.error('    docker run -it --rm \\');
    console.error(`      -v /host/path:${CONTAINER_CONFIG_DIR} \\`);
    console.error('      pryvio/open-pryv.io init');
    process.exit(2);
  }
  if (!dirWritable(absConfigDir)) {
    console.error(`init: ${absConfigDir} exists but is NOT writable.`);
    console.error('  Most likely the host directory you mounted is not writable by the');
    console.error('  container user. On the host:');
    console.error('');
    console.error('      sudo chown -R $(id -u):$(id -g) /host/path');
    console.error('      chmod 755 /host/path');
    process.exit(2);
  }
  // hostConfigDir is informational. The generated run-pryv.sh always
  // self-locates via `cd "$(dirname "$0")" && pwd`, so even if we can't
  // discover the host path here (unusual filesystem, non-docker run, etc.)
  // the launcher still works: operators just run it from its own dir.
  const absConfigPath = path.join(absConfigDir, CONFIG_FILENAME);
  if (fs.existsSync(absConfigPath)) {
    // --dry-run previews over an existing install (writes nothing anyway);
    // --force overwrites deliberately. Otherwise refuse: init never
    // clobbers a config silently.
    if (!OPTS.force && !OPTS.dryRun) {
      console.error(`init: ${absConfigPath} already exists.`);
      if (hostConfigDir) console.error(`  On the host: ${hostConfigDir}/${CONFIG_FILENAME}`);
      console.error('  Move it aside, pick a different mount, or pass --force to overwrite.');
      process.exit(1);
    }
    if (OPTS.force && !OPTS.dryRun) {
      console.log(`⚠ --force: ${absConfigPath} will be overwritten.`);
    }
  }

  // Data folder lives under the same operator-mounted tree, sibling to
  // the config file. Container-side: `<configDir>/data`. The run-pryv.sh
  // launcher mounts the host's `<host-config-dir>/data` to the same
  // in-container path, so config + data ride a single -v host mount and
  // every TLS / rqlite / sqlite / attachment path the operator sees in
  // the YAML is also a real on-disk host path.
  const dataFolder = path.join(absConfigDir, 'data');
  const hostDataFolder = hostConfigDir ? path.join(hostConfigDir, 'data') : null;

  console.log();
  console.log('open-pryv.io configuration wizard');
  console.log(bar());
  if (OPTS.dryRun) {
    console.log('DRY RUN — no files will be written; every output is previewed.');
    console.log();
  }
  console.log('Producing a single-core install:');
  if (hostConfigDir) {
    console.log(`  host:      ${hostConfigDir}/${CONFIG_FILENAME}  ← config`);
    console.log(`             ${hostDataFolder}/  ← user data (auto)`);
    console.log(`  container: ${absConfigPath}`);
    console.log(`             ${dataFolder}/`);
  } else {
    console.log(`  container: ${absConfigPath}  ← config`);
    console.log(`             ${dataFolder}/  ← user data (auto)`);
  }
  console.log();

  // 1. dnsLess mode, default OFF (matches canonical Pryv URL shape +
  // multi-core deployments). dnsLess ON is the lighter single-host mode.
  console.log('▸ DNS topology');
  let dnsLess;
  if (OPTS.insidePaas) {
    const yes = ['y', 'yes', 'true', '1', 'on'];
    dnsLess = forcedAnswer('dnsless', true, '--inside-paas forces dnsLess (the platform routes one host name to the container)', raw => yes.includes(raw));
    console.log('  dnsLess ON (--inside-paas): users share one FQDN: https://example.com/<username>/events');
  } else {
    console.log('  dnsLess OFF → each user gets a subdomain: https://alice.example.com/events');
    console.log('                (canonical Pryv shape; needs embedded DNS + delegated zone +');
    console.log('                 port 53 udp+tcp on the host + LE wildcard cert via DNS-01)');
    console.log('  dnsLess ON  → users share one FQDN: https://example.com/<username>/events');
    console.log('                (simpler single-host setup; no DNS server, HTTP-01 LE works)');
    dnsLess = await askYesNo('Enable dnsLess mode?', false, 'dnsless');
  }
  console.log();

  // 1b. Cluster gating. dnsLess is single-core by construction: no question.
  // With subdomains, a host either starts a new platform (and becomes the
  // holder of the cluster CA, so further cores can join later) or joins an
  // existing one, whose configuration comes from a bootstrap bundle.
  let clusterMode = 'single';
  if (!dnsLess) {
    console.log('▸ Cluster');
    console.log('  new  → start a new platform; this core becomes the cluster CA holder, so cores can join later');
    console.log('  join → add this host to an existing platform (configured from a bootstrap bundle)');
    clusterMode = await askChoice('Starting a new platform or joining an existing cluster?', ['new', 'join'], 0, 'cluster.mode');
    console.log();
    if (clusterMode === 'join') {
      printJoinProcedure();
      rl.close();
      return;
    }
  }

  // 2. Hostname / domain
  let publicUrl;
  let dnsDomain;
  let dnsPublicIp;
  if (dnsLess) {
    publicUrl = await askNonEmpty('Public URL (e.g. https://pryv.example.com)', undefined, 'publicurl');
    if (!/^https?:\/\//.test(publicUrl)) {
      console.log('  (prepending https://)');
      publicUrl = 'https://' + publicUrl;
    }
    publicUrl = publicUrl.replace(/\/+$/, '');
  } else {
    dnsDomain = await askNonEmpty('Root domain to serve (e.g. example.com — will serve *.example.com)', undefined, 'dnsdomain');
    publicUrl = `https://${SUBDOMAIN_CORE_ID}.${dnsDomain}`;

    // Public IPv4 address, fed into `dns.publicIp`: the `core.<domain>` A
    // record written on first boot and this core's address in the generated
    // apex NS set (the DNS server generates the SOA and NS).
    // Without this, the embedded DNS server has no authoritative answer
    // for the zone and ACME DNS-01 errors with
    // "No TXT records found for name: _acme-challenge.<domain>" before
    // the LE round-trip starts. Auto-detect via checkip.amazonaws.com
    // with a tight timeout so wizard runs on machines without public
    // egress don't hang.
    // Skip the network probe when the answer is supplied.
    const detectedIp = autoAnswer('publicip') !== undefined ? null : await detectPublicIp();
    if (detectedIp) {
      console.log(`  (detected public IPv4: ${detectedIp})`);
    } else if (autoAnswer('publicip') === undefined) {
      console.log('  (public IPv4 auto-detect failed — please enter manually)');
    }
    dnsPublicIp = await askNonEmpty(
      'Public IPv4 address of this host (NS delegation for ' + dnsDomain + ' should resolve here)',
      detectedIp || undefined,
      'publicip'
    );
  }
  console.log();

  // 3. DB engine, SQLite default: lighter footprint, no extra service to
  // run, cleaner GDPR Art.17 erasure semantics (per-user file unlink).
  // PostgreSQL is the choice when you want a single DB to back up + one
  // schema to manage across many users.
  console.log('▸ User-data storage engine');
  console.log('  sqlite     → one file per user; no extra service; cleaner GDPR Art.17 erasure');
  console.log('  postgresql → shared tables keyed by user_id; one DB to back up + administer');
  // --inside-paas with a DATABASE_URL (e.g. `dokku postgres:link`): the core
  // reads it at boot for every connection field the config leaves at its
  // default, so the wizard offers postgresql first and writes no connection.
  const paasDatabaseUrl = OPTS.insidePaas && process.env.DATABASE_URL ? process.env.DATABASE_URL : null;
  if (paasDatabaseUrl) console.log('  (DATABASE_URL is set: postgresql is the default)');
  const dbEngine = await askChoice('Choose:', ['sqlite', 'postgresql'], paasDatabaseUrl ? 1 : 0, 'db.engine');
  console.log();

  let pgConfig = null;
  let pgFromDatabaseUrl = false;
  if (dbEngine === 'postgresql' && paasDatabaseUrl) {
    // Validate only; never print or write the URL (it holds the password).
    const { parseDatabaseUrl } = require('../storages/engines/postgresql/src/databaseUrl.ts');
    try {
      parseDatabaseUrl(paasDatabaseUrl);
    } catch (err) {
      throw usageError('init: ' + err.message);
    }
    pgFromDatabaseUrl = true;
    console.log('▸ PostgreSQL connection');
    console.log('  Taken from DATABASE_URL at boot (not written to the config).');
    console.log();
  } else if (dbEngine === 'postgresql') {
    console.log('▸ PostgreSQL connection');
    pgConfig = {
      host: await ask('  Host', 'localhost', 'db.host'),
      port: parseInt(await ask('  Port', '5432', 'db.port'), 10),
      database: await ask('  Database name', 'pryv_db', 'db.database'),
      user: await ask('  User', 'pryv', 'db.user'),
      password: await askNonEmpty('  Password', undefined, 'db.password'),
      max: 20
    };
    console.log();
  }

  // 3b. Diskless options: single-core dnsLess deployments in full PG mode
  // can keep ALL durable state off the local filesystem: event attachments
  // on an S3-compatible object store (or, for low volumes, inside
  // PostgreSQL itself) + platform data in PostgreSQL (no rqlite process,
  // no Raft ports, no platform data dir). Attachments come first: with
  // filesystem attachments the files stay on disk anyway, so the platform
  // question is only offered once an off-disk attachments engine is chosen.
  let platformEngine = 'rqlite';
  let fileEngine = 'filesystem';
  let s3Config = null;
  if (dnsLess && dbEngine === 'postgresql') {
    console.log('▸ Event attachments storage');
    console.log('  filesystem → attachment files under the data folder (default)');
    console.log('  s3         → attachments on an S3-compatible object store (AWS S3, MinIO, …)');
    console.log('  postgresql → attachments inside the PostgreSQL database (low file volume only)');
    fileEngine = await askChoice('Choose:', ['filesystem', 's3', 'postgresql'], 0, 'file.engine');
    if (fileEngine === 's3') {
      const endpoint = await ask('  S3 endpoint URL (empty for AWS — derived from region)', '', 's3.endpoint');
      const accessKeyId = await ask('  Access key id (empty = AWS credential chain / IAM role)', '', 's3.accesskeyid');
      s3Config = {
        endpoint: endpoint || null,
        region: await ask('  Region', 'us-east-1', 's3.region'),
        bucket: await askNonEmpty('  Bucket', undefined, 's3.bucket'),
        accessKeyId: accessKeyId || null,
        secretAccessKey: accessKeyId ? await askNonEmpty('  Secret access key', undefined, 's3.secretaccesskey') : null,
        forcePathStyle: await askYesNo('  Path-style addressing (required for MinIO / most self-hosted)?', true, 's3.pathstyle'),
        keyPrefix: await ask('  Key prefix inside the bucket', '', 's3.keyprefix')
      };
    } else if (fileEngine === 'postgresql') {
      console.log('  ⚠ PostgreSQL attachment storage is intended for installations where LOW');
      console.log('    file volume is foreseen — attachment bytes inflate the database, its WAL');
      console.log('    and every backup. Pick s3 for anything attachment-heavy.');
    }
    console.log();

    if (fileEngine !== 'filesystem') {
      console.log('▸ Platform storage (diskless option)');
      console.log('  With attachments off the local disk, platform data (registrations index,');
      console.log('  DNS records, TLS certs, …) can live in PostgreSQL too instead of the');
      console.log('  embedded rqlite — one process and zero durable files on local disk.');
      console.log('  NOTE: moving to multi-core later requires a one-shot platform-data');
      console.log('  migration back to rqlite (node bin/migrate-platform.js).');
      const diskless = await askYesNo('Store platform data in PostgreSQL (diskless)?', false, 'platform.diskless');
      if (diskless) platformEngine = 'postgresql';
      console.log();
    }
  } else if (dnsLess && dbEngine === 'sqlite') {
    console.log('  ℹ Diskless option: with the postgresql engine, platform data can live in');
    console.log('    PostgreSQL and attachments on S3 (or in PostgreSQL for low volumes) —');
    console.log('    no durable local files at all. Re-run the wizard and pick postgresql');
    console.log('    to enable it.');
    console.log();
  }

  // 4. Service name
  console.log('▸ Service identity');
  const serviceName = await askNonEmpty('  Service display name', 'My Pryv Instance', 'service.name');
  console.log();

  // (data folder is no longer prompted: derived above as sibling to the
  // config file. Both ride a single -v mount in run-pryv.sh.)

  // 6. Secrets
  console.log('▸ Secrets');
  const genSecrets = await askYesNo('Generate random secrets automatically?', true, 'secrets.autogenerate');
  let adminAccessKey;
  let filesReadTokenSecret;
  if (genSecrets) {
    adminAccessKey = genSecret(32);
    filesReadTokenSecret = genSecret(32);
  } else {
    adminAccessKey = await askNonEmpty('  auth.adminAccessKey (32+ chars)', undefined, 'auth.adminaccesskey');
    filesReadTokenSecret = await askNonEmpty('  auth.filesReadTokenSecret (32+ chars)', undefined, 'auth.filesreadtokensecret');
  }
  // Cluster credentials, generated whatever the answer above: no human types
  // them anywhere else (a joining core receives them in its bootstrap bundle).
  // The rqlite HTTP API requires the password from the first boot (a new node
  // has no peer to wait for); calls between cores are signed with the peer key
  // and the admin key is refused on the core-to-core routes.
  const clusterPeerKey = genSecret(32);
  const rqlitePassword = platformEngine === 'rqlite' ? genSecret(32) : null;
  // The key root of a new platform, generated whatever the answer above: the
  // derived keys never depend on the admin key, which then rotates freely.
  const keyRoot = genSecret(32);
  console.log();

  // 7. app-web-user-account deployment URL.
  //
  // open-pryv.io does NOT embed the auth UI. `app-web-user-account` is a
  // separate React app (forked/rebranded per platform) that hosts the
  // access-consent / sign-in / register / reset-password pages. The public
  // Pryv-hosted build works out of the box; operators can fork + self-host.
  // (`app-web-auth3` is the deprecated predecessor.)
  //
  // The reset-password page URL is derived from this base
  // (auth.passwordResetPageURL = `${authUiUrl}/reset-password`): it is the
  // default of its own confirmation prompt below.
  console.log('▸ app-web-user-account (auth UI) deployment');
  console.log('  open-pryv.io does not embed the auth UI — it is a separate React app');
  console.log('  (consent / sign-in / register / password-reset pages). The default below is');
  console.log('  the canonical Pryv-hosted public build; fork app-web-user-account to rebrand.');
  console.log('  Sets `access.defaultAuthUrl` (auth URL emitted by /reg/access) +');
  console.log('  `auth.passwordResetPageURL` + `oauth.consentUrl` (OAuth consent page) +');
  console.log('  `service.account` (account pages) and adds the host to `auth.trustedApps`.');
  const authUiUrl = (await ask('  app-web-user-account base URL', 'https://account.pryv.me', 'authui.url')).replace(/\/+$/, '');
  console.log();

  // 8. TLS strategy
  console.log('▸ TLS strategy');
  let tlsStrategy;
  if (OPTS.insidePaas) {
    tlsStrategy = forcedAnswer('tls.strategy', 'none', '--inside-paas forces TLS "none" (the platform terminates TLS)', raw => raw === 'none' || raw === '3');
    console.log('  none (--inside-paas): plain HTTP on :3000, the platform terminates TLS in front');
  } else {
    console.log('  letsEncrypt → master serves HTTPS via embedded ACME (auto-renew, DNS-01 default)');
    console.log('  custom      → bring your own cert files (mount them into the container)');
    console.log('  none        → plain HTTP on :3000 (auth flows expect HTTPS — testing only)');
    tlsStrategy = await askChoice('Choose:', ['letsEncrypt', 'custom', 'none'], 0, 'tls.strategy');
  }
  console.log();

  let leConfig = null;
  let customSsl = null;
  if (tlsStrategy === 'letsEncrypt') {
    console.log('▸ Let\'s Encrypt');
    let leEmail = await ask('  Contact email for the ACME account (optional, enter to skip)', '', 'le.email');
    while (leEmail && !leEmail.includes('@')) {
      if (OPTS.nonInteractive || autoAnswer('le.email') !== undefined) {
        throw invalidAnswer('le.email', leEmail, 'an email address, or empty for none');
      }
      console.log('  (an email address, or enter to skip)');
      leEmail = await ask('  Contact email for the ACME account (optional, enter to skip)', '', 'le.email');
    }
    leConfig = {
      enabled: true,
      ...(leEmail ? { email: leEmail } : {}),
      atRestKey: genSecrets ? genSecret(32) : await askNonEmpty('  letsEncrypt.atRestKey (32 bytes b64 — encrypts cert at rest)', undefined, 'le.atrestkey'),
      certRenewer: true,
      staging: await askYesNo('  Use STAGING (recommended for first boot — avoids prod rate limits)?', true, 'le.staging')
    };
    console.log();
  } else if (tlsStrategy === 'custom') {
    console.log('▸ Custom TLS cert');
    customSsl = {
      keyFile: await ask('  Path to TLS key file (inside container)', `${absConfigDir}/tls/key.pem`, 'tls.keyfile'),
      certFile: await ask('  Path to TLS cert file (inside container)', `${absConfigDir}/tls/cert.pem`, 'tls.certfile')
    };
    console.log();
  }

  // 8b. Administration portal: a hosted site on a reserved platform name.
  // Written on new installs only (the name becomes a reserved username, so an
  // existing platform adds it by hand after checking no account holds it).
  // Asked before the settings the platform store holds: with a portal they
  // can be set there after setup (8c).
  const portalDefaults = require('../components/business/src/admin/portalDefaults.ts');
  console.log('▸ Administration portal');
  console.log('  pages  → expose the portal published on GitHub Pages (version matching this core)');
  console.log('           through this core; nothing to deploy, needs outbound HTTPS to pryv.github.io');
  console.log('  static → serve a portal build from a folder on this host (custom builds, air-gapped)');
  console.log('  none   → no portal (setup and administration by the API and the command line)');
  const portalMode = await askChoice('Expose the administration portal?', ['pages', 'static', 'none'], 0, 'portal.mode');
  let portalSite = null;
  let portalStatic = null;
  if (portalMode !== 'none') {
    portalSite = (await askNonEmpty('  Site name (a reserved name: no account may use it)', portalDefaults.PORTAL_DEFAULT_SITE, 'portal.site')).toLowerCase();
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(portalSite) || portalSite.length > 63) {
      throw invalidAnswer('portal.site', portalSite, 'a DNS label (1-63 lowercase letters, digits or inner hyphens)');
    }
    if (portalMode === 'static') {
      portalStatic = await askNonEmpty('  Folder holding the portal build (its index.html), inside the container', `${absConfigDir}/sites/${portalSite}`, 'portal.static');
    }
  }
  console.log();

  // 8c. What the config file holds: the floor (the settings the platform
  // store holds are set in the portal after setup), or every setting.
  console.log('▸ Configuration file');
  const filesMode = await resolveFilesMode(portalMode !== 'none', lockdownProfile);
  FILES_MODE = filesMode.mode;
  console.log(`  files: ${FILES_MODE}${filesMode.why != null ? ` (${filesMode.why})` : ''}`);
  console.log();
  const floor = FILES_MODE === 'floor';

  // 9-13. Defaulted fields with confirmation. In floor mode they are not
  // asked: the values the first boot requires are derived (an answer given is
  // taken), the others are set in the portal.
  console.log(floor
    ? '▸ Values the first boot requires (derived; changed later in the portal, Platform configuration)'
    : '▸ Defaulted fields (press enter to accept)');

  // passwordResetPageURL: derived from authUiUrl (the auth UI hosts the page).
  const defaultPasswordResetPageURL = `${authUiUrl}/reset-password`;
  const passwordResetPageURL = await askStored('  auth.passwordResetPageURL (derived from auth UI)', defaultPasswordResetPageURL, 'auth.passwordresetpageurl');

  // emailVerificationPageURL: sibling page under the same auth UI. Email
  // verification is on by default and this URL is what the mailed link opens;
  // without it the feature stays off with a boot warning.
  const defaultEmailVerificationPageURL = `${authUiUrl}/verify-email`;
  const emailVerificationPageURL = await askStored('  auth.emailVerificationPageURL (derived from auth UI)', defaultEmailVerificationPageURL, 'auth.emailverificationpageurl');

  // oauth.consentUrl: the auth UI's OAuth consent page. GET /oauth2/authorize
  // redirects there; without it the OAuth authorization flow answers 500.
  // Not required at boot: in floor mode written only when answered.
  const defaultConsentUrl = `${authUiUrl}/oauth2-authorize`;
  const consentUrlWritten = !floor || answerGiven('oauth.consenturl');
  const consentUrl = consentUrlWritten ? await ask('  oauth.consentUrl (derived from auth UI)', defaultConsentUrl, 'oauth.consenturl') : null;

  // trustedApps: must whitelist BOTH the operator's own publicUrl AND the
  // auth UI origin (otherwise the /reg/access flow loaded from the auth app,
  // whichever app-web-user-account host is configured, returns 403 because
  // its origin isn't trusted). Compose exact `*@<origin>` entries, deduplicated
  // (origins are matched on scheme, host and port; paths never matter).
  function originOf (u) {
    try { return new URL(u).origin; } catch (_) { return u; }
  }
  const trustedOrigins = new Set();
  trustedOrigins.add(originOf(publicUrl));
  trustedOrigins.add(originOf(authUiUrl));
  // dns-active: lib-js sends the service's register URL as Origin (Node has no
  // page origin), so a login from a script is refused without it; access.<domain>
  // is the distribution's other reserved host (exact hosts only, never *.<domain>).
  if (!dnsLess) {
    trustedOrigins.add(`https://reg.${dnsDomain}`);
    trustedOrigins.add(`https://access.${dnsDomain}`);
  }
  const defaultTrustedApps = [...trustedOrigins].map(o => `*@${o}`).join(', ');
  let trustedApps = await askStored(`  auth.trustedApps (auth UI + publicUrl origins${dnsLess ? '' : ' + reg/access hosts'})`, defaultTrustedApps, 'auth.trustedapps');
  // The portal signs in with its own app id from its own origin.
  if (portalMode !== 'none') {
    const portalEntry = `${portalDefaults.PORTAL_APP_ID}@${originOf(portalDefaults.portalUrl({ site: portalSite, dnsLess, publicUrl, dnsDomain }))}`;
    if (!trustedApps.split(',').map(s => s.trim()).includes(portalEntry)) {
      trustedApps = trustedApps.trim() === '' ? portalEntry : `${trustedApps}, ${portalEntry}`;
    }
  }

  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  // service.serial is not a key of the platform store: asked in both modes.
  const serviceSerial = await ask('  service.serial (build tag)', today, 'service.serial');
  const serviceHome = await askStored('  service.home URL', publicUrl, 'service.home');
  const serviceSupport = await askStored('  service.support URL', publicUrl, 'service.support');
  const serviceTerms = await askStored('  service.terms URL', publicUrl, 'service.terms');
  const serviceEventTypes = await askStored('  service.eventTypes URL', 'https://pryv.github.io/event-types/flat.json', 'service.eventtypes');
  // UI assets (login button, CSS, icons): the core serves none itself. Not
  // required at boot (the public Pryv set by default): in floor mode written
  // only when answered.
  const serviceAssetsDefinitions = !floor || answerGiven('service.assets.definitions')
    ? await ask('  service.assets.definitions URL (UI assets)', DEFAULT_ASSETS_DEFINITIONS, 'service.assets.definitions')
    : null;
  if (floor) {
    for (const [name, value] of [['auth.passwordResetPageURL', passwordResetPageURL], ['auth.emailVerificationPageURL', emailVerificationPageURL],
      ['auth.trustedApps', trustedApps], ['service.home', serviceHome], ['service.support', serviceSupport], ['service.terms', serviceTerms],
      ['service.eventTypes', serviceEventTypes]]) {
      console.log(`  ${name}: ${value}`);
    }
  }
  console.log();

  // 13. HFS workers (a setting of each core the platform store holds: in
  // floor mode not asked, the default applies unless answered).
  const hfsAsked = !floor || answerGiven('hfs.enabled');
  let hfsWorkers = null;
  if (hfsAsked) {
    console.log('▸ High-frequency series (HFS)');
    console.log('  Disable if you don\'t use series:* event types — saves ~250MB RAM per box.');
    const hfsEnabled = await askYesNo('Enable HFS (1 worker on :4000)?', true, 'hfs.enabled');
    hfsWorkers = hfsEnabled ? 1 : 0;
    console.log();
  }

  // 14. Email service (in floor mode not asked: mail delivery is set per core
  // in the portal, unless answered).
  if (!floor || answerGiven('email.enabled')) {
    console.log('▸ Email service');
    console.log('  Required for password-reset + welcome emails. Skip now → configure later.');
  }
  const emailEnabled = !floor || answerGiven('email.enabled') ? await askYesNo('Configure email service now?', false, 'email.enabled') : false;
  let emailConfig = null;
  if (emailEnabled) {
    emailConfig = {
      enabled: true,
      sendResetPassword: true,
      sendWelcome: true,
      sendVerifyEmail: true,
      method: 'microservice',
      url: await ask('  service-mail URL', 'http://service-mail:9000/sendmail/', 'email.url'),
      key: await askNonEmpty('  Shared secret with service-mail', undefined, 'email.key')
    };
    console.log();
  }

  // 15b. What the admin key opens. With named administrators (the setup's
  // first administrator, through the portal or the built-in setup page), the
  // shared key can be kept for recovery only.
  console.log('▸ Admin key');
  const adminKeyScope = await resolveAdminKeyScope(portalMode !== 'none');
  console.log(`  auth.adminAccessKeyScope: ${adminKeyScope}`);
  console.log();

  // 15c. Lockdown profile (resolved at start: --lockdown-profile, the answer
  // key lockdown.profile, or dokku implied by --inside-paas).
  if (lockdownProfile) {
    console.log('▸ Lockdown');
    const locked = Object.entries(lockdownProfile.block.capabilities || {}).map(([c, s]) => `${c} ${s}`);
    const readonlyKeys = lockdownProfile.block.platformConfig?.readonly || [];
    if (readonlyKeys.length > 0) locked.push(`${readonlyKeys.length} platform configuration key(s) readonly`);
    const refusedPermissions = lockdownProfile.block.permissions?.refused || [];
    if (refusedPermissions.length > 0) locked.push(`acts of ${refusedPermissions.join(', ')} refused`);
    console.log(`  profile ${lockdownProfile.name}${lockdownProfile.implied ? ' (implied by --inside-paas; --lockdown-profile=none for no lockdown)' : ''}: ${locked.join(', ') || 'nothing locked'}`);
    console.log();
  }

  // 16. Setup code: minted and printed at the first boot, unless the deployer
  // chose it and gives only its SHA-256 (no prompt: --setup-code-hash or the
  // answer key setup.codeHash).
  const setupCodeHash = resolveSetupCodeHash();

  // ── VALIDATION ────────────────────────────────────────────────
  console.log();
  console.log('Validating host environment');
  console.log(bar());

  const problems = [];
  const warnings = [];

  const configDir = path.dirname(absConfigPath);
  if (dirWritable(configDir)) {
    console.log(`  ✓ Config directory writable: ${configDir}`);
  } else {
    problems.push(`Config directory not writable: ${configDir}`);
  }

  if (fs.existsSync(dataFolder)) {
    if (dirWritable(dataFolder)) {
      console.log(`  ✓ Data folder writable: ${dataFolder}`);
    } else {
      problems.push(`Data folder exists but not writable: ${dataFolder}`);
    }
  } else {
    warnings.push(`Data folder does not exist yet: ${dataFolder} — create it (or mount it) before starting master.js`);
  }

  if (pgConfig && (!pgConfig.host || !pgConfig.user || !pgConfig.database || !pgConfig.password)) {
    problems.push('PostgreSQL credentials incomplete');
  }

  if (!publicUrl.startsWith('http')) {
    problems.push(`Public URL does not start with http: ${publicUrl}`);
  }

  if (portalMode === 'static' && !fs.existsSync(path.join(portalStatic, 'index.html'))) {
    warnings.push(`No index.html in ${portalStatic} yet: unpack the portal release there before starting, the core refuses to boot without it.`);
  }
  // The portal entry, checked by the same validator as boot and check-config.
  let portalHostedSites = null;
  if (portalMode !== 'none') {
    // The portal's page query (sections, list filters) stays out of the Pages logs.
    const entry = portalMode === 'pages'
      ? { proxy: portalDefaults.portalPagesUrl(), forwardQuery: false }
      : { static: portalStatic };
    entry.headers = { 'content-security-policy': portalDefaults.portalSiteCsp({ dnsLess, dnsDomain }) };
    portalHostedSites = { [portalSite]: entry };
    const { describeHostedSites } = require('../components/business/src/hostedSites.ts');
    const report = describeHostedSites({
      hostedSites: portalHostedSites,
      domain: dnsDomain || null,
      dnsLessActive: dnsLess,
      publicUrl,
      coreId: dnsLess ? defaultCoreId() : SUBDOMAIN_CORE_ID
    });
    report.problems.forEach(p => problems.push(`Administration portal: ${p}`));
    report.warnings.forEach(w => warnings.push(`Administration portal: ${w}`));
  }
  // The copied lockdown block, checked by the same validator as boot.
  if (lockdownProfile) {
    const { describeLockdown } = require('../components/business/src/admin/lockdown.ts');
    const report = describeLockdown({ get: (k) => (k === 'admin:lockdown' ? lockdownProfile.block : undefined) });
    report.problems.forEach(p => problems.push(`Lockdown profile ${lockdownProfile.name}: ${p.message}`));
    report.warnings.forEach(w => warnings.push(`Lockdown profile ${lockdownProfile.name}: ${w}`));
  }

  if (tlsStrategy === 'none' && !OPTS.insidePaas) {
    warnings.push('TLS disabled — auth flows expect HTTPS. Use this only for internal LAN / load-balancer-terminated deployments.');
  }
  if (!dnsLess) {
    warnings.push('dns-active mode requires port 53 published over UDP and TCP + (for non-docker hosts) `setcap cap_net_bind_service=+ep $(which node)`.');

    // ── dns-active DNS-chain preflight (best-effort, never blocks) ──
    // Catches the three most common reasons LE DNS-01 issuance fails on first
    // boot: (1) parent zone never delegated the domain, (2) the delegation
    // points at an IP other than this host, (3) UDP/53 isn't reachable. All
    // results are warnings/notes only: the wizard always continues.
    console.log();
    console.log('  Checking dns-active DNS chain (best-effort, a few seconds)…');

    const delegation = await lookupDelegationAtParent(dnsDomain);
    if (delegation === null) {
      warnings.push(`No NS delegation found for ${dnsDomain} at its parent zone. The parent zone ` +
        `must delegate ${dnsDomain} to a nameserver that resolves to ${dnsPublicIp} before Let's Encrypt ` +
        'DNS-01 issuance can succeed. (If you just set the delegation up, this may be propagation lag.)');
    } else if (delegation === undefined) {
      console.log(`    ℹ Could not verify the NS delegation for ${dnsDomain} (parent-zone lookup`);
      console.log('      did not answer — offline or filtered DNS). Skipping this check.');
    } else {
      console.log(`    ✓ NS delegation for ${dnsDomain} found at the parent zone: ${delegation.ns.join(', ')}`);
      const nsIps = new Set();
      for (const h of delegation.ns) (await lookupA(h)).forEach(ip => nsIps.add(ip));
      if (nsIps.size && !nsIps.has(dnsPublicIp)) {
        warnings.push(`NS delegation for ${dnsDomain} resolves to ${[...nsIps].join(', ')}, but you declared ` +
          `the public IP as ${dnsPublicIp} — ACME challenge lookups will reach the wrong server.`);
      } else if (nsIps.has(dnsPublicIp)) {
        console.log(`    ✓ NS delegation resolves to the declared public IP (${dnsPublicIp})`);
      }
    }

    // UDP/53 reachability is informational, not a warning: at init time
    // master.js isn't running yet, so "no answer" is the expected/normal
    // case pre-boot. An answer here means a DNS listener is already bound at
    // that address (your embedded server on a re-run, or, worth knowing, a
    // host systemd-resolved that would conflict with the container's :53).
    if (await probeUdp53(dnsPublicIp, dnsDomain)) {
      console.log(`    ✓ A DNS listener already answers on ${dnsPublicIp}:53/udp.`);
      console.log('      If that is the host\'s systemd-resolved, free :53 so the container can bind it.');
    } else {
      console.log(`    ℹ No answer yet on ${dnsPublicIp}:53/udp (normal before first boot). After starting`);
      console.log(`      master.js, verify externally:  dig @${dnsPublicIp} SOA ${dnsDomain}`);
      console.log('      If still silent, check the host firewall / AWS Security Group (53 udp+tcp) +');
      console.log('      the docker `-p 53:53/udp -p 53:53/tcp` mapping.');
    }
  }
  if (leConfig && leConfig.staging) {
    warnings.push('letsEncrypt.staging is ON — issued certs will NOT be trusted by browsers. Flip to false for production.');
  }

  console.log();
  if (warnings.length) {
    console.log(`  ⚠ ${warnings.length} warning(s):`);
    warnings.forEach(w => console.log(`    - ${w}`));
  }
  if (problems.length) {
    console.log(`  ✗ ${problems.length} problem(s):`);
    problems.forEach(p => console.log(`    - ${p}`));
  }
  if (warnings.length === 0 && problems.length === 0) {
    console.log('  All checks passed.');
  }

  // Host pre-flight notes for dns-active mode. The wizard runs inside the
  // container so it can't truly probe the host, but for dnsLess=false the
  // operator MUST free port 53 on the host before `-p 53:53/udp -p 53:53/tcp`
  // can bind.
  // Ubuntu 24+ / Fedora / most modern Linux distros ship systemd-resolved
  // listening on 127.0.0.53:53 by default: it doesn't conflict with
  // Docker's 0.0.0.0:53 directly but breaks recursive resolution on the
  // host once Docker takes 53. Same fix on every modern distro.
  if (!dnsLess) {
    console.log();
    console.log('  ── Host pre-flight (Linux) ────────────────────────────');
    console.log('  dns-active mode publishes UDP/53 and TCP/53 to the host. Modern Linux distros');
    console.log('  (Ubuntu 24/26, Fedora 40+, recent Debian) ship systemd-resolved');
    console.log('  listening on 127.0.0.53:53. Before `docker run … -p 53:53/udp -p 53:53/tcp`, disable');
    console.log('  the stub resolver and point /etc/resolv.conf at a public resolver:');
    console.log();
    console.log('      sudo systemctl disable --now systemd-resolved');
    console.log('      sudo rm /etc/resolv.conf');
    console.log('      echo "nameserver 1.1.1.1" | sudo tee /etc/resolv.conf');
    console.log();
    console.log('  Verify nothing else binds UDP/53 or TCP/53 on the host:');
    console.log('      sudo ss -tulnp | grep \':53 \'   # expect: no rows after the disable above');
    console.log();
  }

  // We surface problems but never refuse to write. An operator who hand-
  // edits the generated YAML afterwards can re-validate it with
  // `check-config <path>`: that's exactly what that subcommand is for.
  // Refusing the write would force the operator to restart the wizard
  // from scratch just to fix a typo in a single field.
  if (problems.length > 0) {
    console.log();
    console.log('Config will be written despite the problems above — edit the YAML to fix');
    console.log('them, then re-validate with `check-config`:');
    console.log(`    docker run --rm -v ${configDir}:${configDir} \\`);
    console.log(`      pryvio/open-pryv.io check-config ${absConfigPath}`);
  }

  // No "write the config?" prompt: that's the wizard's whole purpose.
  // Problems above are surfaced; operator can hand-edit afterwards or
  // re-run with the config moved aside.

  // ── BUILD YAML ────────────────────────────────────────────────
  const config = {
    auth: {
      adminAccessKey,
      adminAccessKeyScope: adminKeyScope,
      keyRoot,
      filesReadTokenSecret,
      passwordResetPageURL,
      emailVerificationPageURL,
      trustedApps
    },
    // Floor mode: set in the portal (Sign-in pages and apps).
    ...(floor
      ? {}
      : {
          access: {
            // The full auth-UI landing URL (open-pryv.io appends ?key=…&poll=… etc.)
            // The reset-password page is a sibling route under the same base.
            defaultAuthUrl: `${authUiUrl}/auth`
          }
        }),
    oauth: {
      ...(consentUrlWritten ? { consentUrl } : {}),
      // Consent-state signing secret, per core and used for nothing else.
      // Losing it only cancels the consent screens open at that moment, so it
      // is generated, never asked, and needs no backup.
      stateKey: genSecret(32)
    },
    sso: {
      // Sign-in state-cookie secret, per core and used for nothing else.
      // Generated now so it is already in place when sso.enabled is turned
      // on; like the consent-state key, losing it only cancels the sign-ins
      // in progress, so it needs no backup.
      stateKey: genSecret(32)
    },
    // Floor mode: the worker counts are the defaults (a row of this core in
    // the portal changes them), the HFS one written only when answered.
    cluster: {
      ...(floor ? {} : { apiWorkers: 2 }),
      ...(hfsWorkers != null ? { hfsWorkers } : {}),
      ...(floor ? {} : { previewsWorker: true }),
      peerKey: clusterPeerKey,
      peerAuth: 'signed-only'
    },
    http: {
      ip: '0.0.0.0',
      // When TLS is on, workers bind HTTPS on this port. With LE / custom
      // certs the public API + HFS + previews all route through the same
      // TLS port (in-process dispatchers per INSTALL.md Option C). With
      // tls=none we stay on the legacy :3000 plain-HTTP convention.
      port: tlsStrategy === 'none' ? 3000 : 443,
      // Only these peers' X-Forwarded-For is believed for the recorded client
      // address (audit). Loopback covers a same-host proxy and the core's own
      // HFS dispatcher; see the appendix for a proxy on a Docker bridge.
      // Floor mode: the default (loopback), a row of this core changes it.
      ...(floor ? {} : { trustedProxies: ['loopback'] })
    },
    service: {
      name: serviceName,
      serial: serviceSerial,
      eventTypes: serviceEventTypes,
      home: serviceHome,
      support: serviceSupport,
      terms: serviceTerms,
      ...(serviceAssetsDefinitions != null ? { assets: { definitions: serviceAssetsDefinitions } } : {}),
      // The account app (self-service account pages) is the auth UI itself.
      // Floor mode: set in the portal (Sign-in pages and apps).
      ...(floor ? {} : { account: authUiUrl })
    },
    storages: {
      base: { engine: dbEngine },
      platform: { engine: platformEngine },
      file: { engine: fileEngine },
      series: { engine: dbEngine === 'postgresql' ? 'postgresql' : 'sqlite' },
      audit: { engine: platformEngine === 'postgresql' ? 'postgresql' : 'sqlite' },
      engines: {
        ...(pgConfig ? { postgresql: pgConfig } : {}),
        filesystem: {
          // Attachments co-locate under the user local directory
          // (sqlite.path); only previews need their own directory.
          previewsDirPath: `${dataFolder}/previews`
        },
        ...(s3Config ? { s3: s3Config } : {}),
        sqlite: { path: `${dataFolder}/users` },
        // No rqlite process runs when platform data lives in PostgreSQL.
        ...(platformEngine === 'rqlite'
          ? {
              rqlite: {
                url: 'http://localhost:4001',
                raftPort: 4002,
                dataDir: `${dataFolder}/rqlite-data`,
                auth: { password: rqlitePassword }
              }
            }
          : {})
      }
    },
    // Same targets as config/production-config.yml: the console (kept by the
    // journal / `docker logs`) at info, and errors in a daily file on the
    // data volume so they survive container restarts.
    logs: {
      console: { active: true, level: 'info', format: { color: false } },
      file: { active: true, level: 'error', path: `${dataFolder}/logs/api-server.errors.log` }
    }
  };

  if (dnsLess) {
    config.dnsLess = { isActive: true, publicUrl };
  } else {
    // dnsLess.isActive defaults to TRUE in default-config.yml, and it gates
    // the express-side subdomain routing (username hoist + reg/access/mfa
    // path mapping). It MUST be flipped off here or the embedded DNS
    // resolves names whose requests the API then misroutes path-style.
    config.dnsLess = { isActive: false };
    // `publicIp` feeds the A record for `core.<domain>` and this core's
    // address in the generated apex NS / SOA; without it
    // the embedded DNS server can't answer authoritatively for the zone
    // and DNS-01 issuance fails before contacting Let's Encrypt.
    config.dns = { active: true, domain: dnsDomain, port: 53, publicIp: dnsPublicIp };
    // With a domain the core derives its own URL as https://<core.id>.<domain>
    // (config/plugins/core-identity.js), and master.js publishes the A record
    // and the primary NS as core.<domain>: the id must be `core` for the URL
    // the core advertises (OAuth issuer, certificates, peers) to resolve.
    config.core = { id: SUBDOMAIN_CORE_ID };
  }

  // platform.piiMode hashed (default since 2.0.0-rc.3): every install gets
  // a fresh cluster pepper. Multi-core operators sync it via the bootstrap
  // bundle (v3). Operators opting out for legacy single-region deployments
  // can hand-edit the generated pryv-config.yml after the wizard.
  config.platform = {
    piiMode: 'hashed',
    piiHmacKey: genSecrets ? genSecret(32) : await askNonEmpty('  platform.piiHmacKey (base64 of 32 random bytes — pepper for HMAC pseudonymisation of PlatformDB rows; identical on every core)', undefined, 'platform.piihmackey'),
    piiAlgorithm: 'hmac-sha256'
  };
  // The erasure ledger key, generated whatever the secrets answer (as the
  // cluster credentials): without it the key is derived from the admin key,
  // and a later rotation of that key would leave the ledger rows unmatched.
  // A core that joins later receives it in its bootstrap bundle (v5).
  config.accountErasure = { ledger: { hmacKey: genSecret(32) } };
  // This core's own key for its secrets in the platform store (SMTP
  // credentials, a region's SMS provider): generated whatever the secrets
  // answer, never shared (a core that joins later generates its own). Back
  // it up with this file: without it those secrets are set again.
  config.core = { ...(config.core || {}), secretsKey: genSecret(48) };

  if (tlsStrategy === 'letsEncrypt') {
    // master.js's selfSignedPlaceholder + ACME orchestrator both need
    // `http.ssl.keyFile` + `http.ssl.certFile` set so they know where to
    // write the first-boot placeholder cert + where ACME materialises the
    // real cert later (workers read these paths at boot). Without this,
    // master.js silently skips placeholder generation, workers never bind
    // :443, ACME's HTTP-01 server never starts, and the public URL stays
    // dark. Default to under the data folder so it persists across container
    // restarts.
    config.http.ssl = {
      keyFile: `${dataFolder}/tls/key.pem`,
      certFile: `${dataFolder}/tls/cert.pem`
    };
    // Pin tlsDir to a path on the same operator-mounted volume as
    // http.ssl.{keyFile,certFile}. The FileMaterializer writes the real
    // LE cert to `<tlsDir>/<hostnameDir>/{fullchain,privkey}.pem`; on
    // the next container restart, selfSignedPlaceholder.ensure() reads
    // those files and copies them over http.ssl.{certFile,keyFile} so
    // workers fork up serving the real LE cert immediately (no
    // self-signed placeholder window between restart and rotation IPC).
    // Without this override the materializer defaults to relative
    // `var-pryv/tls` which resolves inside container-ephemeral storage.
    config.letsEncrypt = {
      ...leConfig,
      tlsDir: `${dataFolder}/tls`
    };
  } else if (tlsStrategy === 'custom') {
    config.http.ssl = customSsl;
  }

  if (emailConfig) {
    config.services = { email: emailConfig };
  }

  if (portalHostedSites) {
    config.hostedSites = portalHostedSites;
    config.portal = { site: portalSite };
  }

  if (setupCodeHash != null) {
    config.setup = { codeHash: setupCodeHash };
  }

  if (lockdownProfile) {
    config.admin = { lockdown: lockdownProfile.block };
  }

  // New platform with subdomains: this core holds the cluster CA. The CA, the
  // join-token store and this core's Raft node certificate live on the data
  // volume (the defaults under /etc and /var/lib are not persisted in a
  // container); the certificate files are created after the config is written.
  let caHolder = null;
  if (clusterMode === 'new') {
    const clusterDir = `${dataFolder}/cluster`;
    caHolder = { caDir: `${clusterDir}/ca`, tlsDir: `${clusterDir}/tls`, tokensPath: `${clusterDir}/bootstrap-tokens.json` };
    config.cluster.ca = { path: caHolder.caDir };
    config.cluster.tokens = { path: caHolder.tokensPath };
    config.storages.engines.rqlite.tls = {
      caFile: `${caHolder.tlsDir}/ca.crt`,
      certFile: `${caHolder.tlsDir}/node.crt`,
      keyFile: `${caHolder.tlsDir}/node.key`,
      verifyClient: true
    };
  }

  if (!OPTS.dryRun) fs.mkdirSync(configDir, { recursive: true });
  // Emit YAML in logical sections with header dividers + per-section
  // docstrings instead of a flat alphabetised dump. The order below is
  // tuned for a top-down read: identity → topology → network/TLS →
  // secrets → auth-UI integration → cluster → storage → logs → (optional
  // services, portal, setup, lockdown) → commented appendix. Only the
  // serialisation is reshaped: the YAML holds the `config` object above.
  let yamlBody = '# Pryv.io configuration — generated by `pryvio/open-pryv.io init`\n';
  yamlBody += '# ' + new Date().toISOString().slice(0, 10) + '\n';
  yamlBody += '#\n# Edit freely. Re-validate any time with `./check-config.sh`.\n';
  yamlBody += '#\n# Prefer pure-ENV configuration (no config file mounted)? Convert this\n';
  yamlBody += '# file with `./config-to-env.sh` — it writes a sibling env file (one\n';
  yamlBody += '# KEY=VALUE per config key, nested paths joined with __) consumable by\n';
  yamlBody += '# `docker run --env-file <file>.env pryvio/open-pryv.io`.\n';
  if (floor) {
    yamlBody += '#\n# This file holds what this core needs before the platform store answers, and\n';
    yamlBody += '# the values its first boot requires. The other settings are held by the\n';
    yamlBody += '# platform store: set them in the portal (Platform configuration) after setup.\n';
    yamlBody += '# A row of the store replaces a line of this file; `node bin/platform-config.js\n';
    yamlBody += '# files-report` says which lines a row has made removable.\n';
  }

  yamlBody += section(yaml, 'Service identity',
    floor
      ? ['What the SDK + /reg/service/info expose to clients.',
          'Required at the first boot; the platform store holds them (portal: Platform configuration,',
          'Service identity), a row replaces these lines on every core. service.serial stays here.']
      : 'What the SDK + /reg/service/info expose to clients.',
    { service: config.service });

  if (dnsLess) {
    yamlBody += section(yaml, 'DNS topology — dnsLess (single FQDN)',
      ['All users share one host: https://<publicUrl>/<username>/<path>.',
        'HTTP-01 LE challenge works on this single host (no DNS server needed).'],
      { dnsLess: config.dnsLess });
  } else {
    yamlBody += section(yaml, 'DNS topology — dns.active (subdomain per user)',
      ['Each user gets a subdomain: https://<user>.<domain>/events.',
        'Requires embedded DNS server + delegated zone + port 53 (udp+tcp) on the host',
        'and DNS-01 (wildcard) LE challenge.',
        'publicIp is the address of A core.<domain> (written on first boot) and of this',
        'core in the apex NS set, generated with the SOA from the cores running a DNS server.',
        'The bare domain\'s records set in the platform store (@) or under dns.records.root win.',
        'dnsLess.isActive MUST stay false here — it switches the API to',
        'path-based routing and disables the per-user subdomain handling.',
        `core.id ${SUBDOMAIN_CORE_ID}: this core is https://${SUBDOMAIN_CORE_ID}.<domain>, the host the A record names.`,
        'Never change it on a running platform: accounts are mapped to their core by this id.'],
      { dns: config.dns, dnsLess: config.dnsLess, core: config.core });
  }
  if (dnsLess) {
    // (With a domain, core.secretsKey is in the core block above.)
    yamlBody += section(yaml, 'This core\'s secrets key',
      ['core.secretsKey seals this core\'s own secrets in the platform store (its SMTP credential, a',
        'region\'s SMS provider); no other core holds it. Back it up with this file.'],
      { core: config.core });
  }

  const httpDoc = ['Workers bind on `port`.',
    ...(floor
      ? ['trustedProxies (not written: the default, loopback): proxies whose X-Forwarded-For is believed',
          'for the audit client address; a row of this core changes it (portal, This core).']
      : ['trustedProxies: proxies whose X-Forwarded-For is believed for the audit client address',
          '(loopback = same-host proxy + the core\'s HFS dispatcher; list a remote or Docker-bridge proxy).'])];
  if (config.http.ssl) {
    httpDoc.push('http.ssl.{keyFile,certFile} are populated at first boot by master.js',
      '(selfSignedPlaceholder seeds them; ACME rotates them on issuance).');
  }
  yamlBody += section(yaml, 'HTTP + TLS', httpDoc, { http: config.http });

  if (config.letsEncrypt) {
    yamlBody += section(yaml, "Let's Encrypt",
      ['Embedded ACME client. tlsDir lives on the operator-mounted volume so',
        'materialised certs survive container restarts.',
        '`staging: true` issues from the LE staging CA (untrusted by browsers) — flip to false for production.'],
      { letsEncrypt: config.letsEncrypt });
  }

  yamlBody += section(yaml, 'PlatformDB PII hashing',
    ['piiMode hashed (default since 2.0.0-rc.3) stores PlatformDB rows (user-core,',
      'user-unique, user-indexed) as HMAC-SHA-256 tokens derived from piiHmacKey',
      '(dns-record rows, operator names, stay in clear). Multi-region clusters:',
      'replicated account rows carry opaque tokens.',
      'piiHmacKey MUST be IDENTICAL across every core (sync via bootstrap bundle v3+,',
      'or paste the same value into each override-config.yml). Losing the pepper',
      'strands every routing-index row.'],
    { platform: config.platform });

  yamlBody += section(yaml, 'Erasure ledger key',
    ['hmacKey keys the erasure ledger (the record of each erased account) and the',
      'account-name hashes of the administration trail. IDENTICAL on every core: a',
      'core that joins later receives it in its bootstrap bundle (v5). Set once:',
      'records written under an earlier key are no longer matched by id or name.'],
    { accountErasure: config.accountErasure });

  yamlBody += section(yaml, 'Auth secrets + trusted apps',
    ['adminAccessKey + filesReadTokenSecret MUST be backed up — losing them locks',
      'you out of audit + cert decryption. keyRoot is the root of the keys of stored',
      'tokens, TOTP secrets and the erasure ledger: IDENTICAL on every core (a core',
      'that joins later receives it in its bootstrap bundle, v6), never changed, backed up.',
      'trustedApps controls which origins',
      'can use /reg/access (the auth-UI popup flow).',
      ...(floor
        ? ['trustedApps and the two page URLs are required at the first boot; the platform store',
            'holds them (portal: Platform configuration, Sign-in pages and apps), a row replaces these lines.']
        : []),
      'adminAccessKeyScope: full (the admin key opens every route that takes it) or',
      'break-glass (recovery and status routes only; the rest needs an administrator session).'],
    { auth: config.auth });

  if (config.access) {
    yamlBody += section(yaml, 'app-web-user-account integration',
      ['URL of the React auth app that hosts consent + sign-in + password-reset pages.',
        'Defaults to the canonical Pryv-hosted public build; fork to rebrand.'],
      { access: config.access });
  }

  yamlBody += section(yaml, config.oauth.consentUrl != null ? 'OAuth consent page' : 'OAuth consent-state key',
    config.oauth.consentUrl != null
      ? ['Consent page of the auth UI: GET /oauth2/authorize redirects the user there',
          'to sign in and approve the client. Without it that flow answers 500.']
      : ['Signs the state of the OAuth consent flow. The consent page (oauth.consentUrl) is set',
          'in the portal (Sign-in pages and apps): the authorization flow stays off until then.'],
    { oauth: config.oauth });

  yamlBody += section(yaml, 'Third-party sign-in state key',
    ['Signs the state cookie of third-party sign-in (off until sso.enabled is',
      'true, see the sso block in the appendix: add its keys here).'],
    { sso: config.sso });

  const clusterDoc = [...(floor
    ? ['The worker counts not written here are the defaults (2 API workers, 1 HFS worker, the',
        'previews worker): a row of this core in the platform store changes them (portal, This core).']
    : ['apiWorkers + hfsWorkers + previewsWorker each fork a worker process.',
        'Tune for your CPU count; defaults are conservative.']),
  'peerKey (SECRET, identical on every core; a joining core receives it in its bootstrap',
  'bundle): calls between cores are signed with it, the admin key is never sent to',
  'another core; peerAuth signed-only also refuses the admin key on the core-to-core routes.'];
  if (caHolder) {
    clusterDoc.push('This core holds the cluster CA (ca.path: BACK IT UP, losing its private key',
      'prevents adding cores) and the join-token store (tokens.path), both on the data volume.',
      'storages.engines.rqlite.tls below is its Raft node certificate, issued by that CA.',
      'Add a core: node bin/bootstrap.js new-core --id <id> --ip <ip> (SINGLE-TO-MULTIPLE.md).');
  }
  yamlBody += section(yaml, 'Cluster sizing', clusterDoc, { cluster: config.cluster });

  const storageDoc = ['Per-area engine selection + per-engine connection params.',
    'Wizard picked: base + series = ' + dbEngine +
    '; platform = ' + platformEngine +
    '; audit = ' + config.storages.audit.engine +
    '; file = ' + config.storages.file.engine + '.'];
  if (rqlitePassword != null) {
    storageDoc.push('rqlite.auth.password (SECRET, identical on every core; a joining core receives it',
      'in its bootstrap bundle): the embedded rqlited requires it on its HTTP API.');
  }
  yamlBody += section(yaml, 'Storage engines', storageDoc, { storages: config.storages });

  yamlBody += section(yaml, 'Logs',
    ['console: every process (master + workers), kept by the journal or',
      '`docker logs`. file: errors only, rotated daily (14 days kept),',
      'on the data volume. Raise or lower `level` (debug, info, warn, error).',
      'format.color: false keeps ANSI colour codes out of the journal.',
      'With every target off, warnings and errors still go to stderr.'],
    { logs: config.logs });

  if (config.services) {
    yamlBody += section(yaml, 'External services',
      'Email / MFA gateway configuration. Wizard wrote the bits you opted into.',
      { services: config.services });
  }

  if (config.hostedSites) {
    const portalAddress = portalDefaults.portalUrl({ site: portalSite, dnsLess, publicUrl, dnsDomain });
    yamlBody += section(yaml, 'Administration portal',
      [`Served at ${portalAddress} (portal.site names the hosted site that is the portal).`,
        portalMode === 'pages'
          ? 'proxy: the portal build published on GitHub Pages for this core release; point it at'
          : 'static: a portal build unpacked on this host (index.html required at boot).',
        portalMode === 'pages'
          ? 'your own host for a custom build, or use static: <folder> for an air-gapped platform.'
          : 'Use proxy: <URL> instead to serve a published build.',
        'The site name is reserved: no account may use it, on any core.',
        'headers: the core adds this policy on top of the build\'s own (scripts from the site only,',
        'API calls to this platform only).'],
      { hostedSites: config.hostedSites, portal: config.portal });
  }

  if (config.setup) {
    yamlBody += section(yaml, 'Platform setup',
      ['SHA-256 of the setup code chosen at install: the first boot accepts that code and prints none.',
        'Remove it once setup is done (it is ignored then).'],
      { setup: config.setup });
  }

  if (config.admin) {
    yamlBody += section(yaml, `Lockdown (profile ${lockdownProfile.name})`,
      [...lockdownProfile.about,
        `Copied by the install wizard from config/lockdown-profiles/${lockdownProfile.name}.yml.`,
        'Per core, read at boot, never edited through the API: change it here and restart the core.',
        'Setup, administrator roles and claim codes stay reachable whatever the profile.'],
      { admin: config.admin });
  }

  const appendix = buildOptionalAppendix({
    dnsLess,
    dataFolder,
    platformEngine,
    fileEngine,
    authUiUrl,
    hasHostedSites: !!config.hostedSites,
    hasLockdown: !!config.admin,
    writtenKeys: Object.keys(yaml.load(yamlBody) || {})
  });
  console.log();
  // Overwriting (--force): close the file before the new secrets go in
  if (!OPTS.dryRun && fs.existsSync(absConfigPath)) fs.chmodSync(absConfigPath, 0o600);
  if (emitFile(absConfigPath, yamlBody + appendix, 0o600)) {
    secureConfigFile(absConfigPath);
    console.log(`✓ Wrote ${absConfigPath}`);
  }

  // New platform: initialise this core as the cluster CA holder (what
  // `bin/bootstrap.js init-ca-holder` does; its config merge is not needed,
  // the keys are already in the file written above).
  let caHolderResult = null;
  if (caHolder) {
    if (OPTS.dryRun) {
      console.log(`  ○ DRY-RUN would initialise the cluster CA in ${caHolder.caDir} and this core's node certificate in ${caHolder.tlsDir}`);
    } else {
      const { initCaHolder } = require('../components/business/src/bootstrap/cliOps.ts');
      try {
        caHolderResult = await initCaHolder({
          caDir: caHolder.caDir,
          tlsDir: caHolder.tlsDir,
          coreId: config.core.id,
          ip: dnsPublicIp || null,
          hostname: `${config.core.id}.${dnsDomain}`,
          writeConfig: false
        });
      } catch (err) {
        console.error(`✗ Could not initialise the cluster CA: ${err.message}`);
        console.error(`  The config names files under ${caHolder.tlsDir} that do not exist yet: fix the cause and run`);
        console.error('  the wizard again with --force, or issue them by hand with');
        console.error(`    node bin/bootstrap.js init-ca-holder --ca-dir ${caHolder.caDir} --tls-dir ${caHolder.tlsDir} --no-write-config`);
        throw err;
      }
      const expected = config.storages.engines.rqlite.tls;
      const got = caHolderResult.tlsPaths;
      if (got.caFile !== expected.caFile || got.certFile !== expected.certFile || got.keyFile !== expected.keyFile) {
        throw new Error(`init: the node certificate files (${got.caFile}, ${got.certFile}, ${got.keyFile}) differ from the ones written to the config`);
      }
      console.log(`✓ Cluster CA ${caHolderResult.caCreated ? 'created' : 'kept'} in ${caHolder.caDir}, node certificate ${caHolderResult.tlsCreated ? 'issued' : 'kept'} in ${caHolder.tlsDir}`);
    }
  }

  // ── OPTIONAL: run-pryv.sh launcher sibling to the config ──────
  // The launcher self-locates from $0 so operators can run it from
  // anywhere. CONFIG_DIR is the script's own dir; DATA_DIR defaults
  // to a sibling `data` dir but is overridable via $PRYV_DATA_DIR.
  // Image tag is overridable via $PRYV_IMAGE.
  // Public-port surface: clients only hit the api port (HFS + previews are
  // dispatched in-process per INSTALL.md Option C). Publish 80 only when
  // Let's Encrypt uses the HTTP-01 challenge (dnsLess): with subdomains it
  // uses DNS-01 and the core does not bind 80. Publish 53 (UDP and TCP:
  // RFC 7766 makes TCP mandatory) only when the embedded DNS is on.
  const dockerPorts = [];
  if (tlsStrategy === 'letsEncrypt' || tlsStrategy === 'custom') {
    dockerPorts.push('-p 443:443');
    if (tlsStrategy === 'letsEncrypt' && dnsLess) dockerPorts.push('-p 80:80');
  } else {
    dockerPorts.push('-p 3000:3000');
  }
  if (!dnsLess) dockerPorts.push('-p 53:53/udp', '-p 53:53/tcp');

  const configFileName = path.basename(absConfigPath);
  const runScriptPath = path.join(configDir, 'run-pryv.sh');
  let wroteRunScript = false;

  console.log();
  let shouldWriteRunScript = true;
  if (fs.existsSync(runScriptPath)) {
    // run-pryv.sh exists: only ASK in this case; default no so the
    // operator can keep their customised launcher. The fresh-install
    // path (no existing launcher) is unconditional. --force / --dry-run
    // skip the prompt (overwrite deliberately / preview only).
    if (OPTS.force || OPTS.dryRun) {
      shouldWriteRunScript = true;
    } else {
      shouldWriteRunScript = await askYesNo(`${runScriptPath} already exists — overwrite it?`, false);
      if (!shouldWriteRunScript) {
        console.log(`  ✓ Kept existing ${runScriptPath}`);
      }
    }
  }
  if (shouldWriteRunScript) {
    // The image bundles its own config tree at /app/config/ (including
    // config/plugins/systemStreams etc.) so mounting the operator's
    // config dir to /app/config would mask it and master.js dies with
    // "Cannot find module '../config/plugins/systemStreams'". Mount to
    // the wizard's own config directory (/app/pryv, or $PRYV_CONFIG_DIR) instead;
    // master.js's `--config` is absolute so anywhere outside /app/config
    // is fine.
    const containerConfigDir = configDir; // === absConfigDir
    const containerDataDir = dataFolder; // === absConfigDir + '/data'
    const runScript = [
      '#!/bin/sh',
      '# Auto-generated by `pryvio/open-pryv.io init`.',
      `# Lives sibling to ${configFileName}. Run it from anywhere.`,
      '#',
      '# Overrides:',
      `#   PRYV_DATA_DIR  host path mounted at ${dataFolder} (default: $CONFIG_DIR/data — sibling to ${configFileName})`,
      `#   PRYV_IMAGE     docker image tag (default: ${defaultImageRef()})`,
      '#   PRYV_NAME      container name (default: pryvio)',
      'set -e',
      '',
      'CONFIG_DIR="$(cd "$(dirname "$0")" && pwd)"',
      `CONFIG_FILE="$CONFIG_DIR/${configFileName}"`,
      // eslint-disable-next-line no-template-curly-in-string -- shell-variable expansions in the emitted script body
      'DATA_DIR="${PRYV_DATA_DIR:-$CONFIG_DIR/data}"',
      `IMAGE="\${PRYV_IMAGE:-${defaultImageRef()}}"`,
      // eslint-disable-next-line no-template-curly-in-string
      'NAME="${PRYV_NAME:-pryvio}"',
      '',
      'mkdir -p "$DATA_DIR"',
      '',
      '# Remove any prior container with the same name so the script is',
      '# idempotent. The data lives in the mounted $DATA_DIR; the container',
      '# is just a process wrapper, safe to drop and re-create.',
      // eslint-disable-next-line no-template-curly-in-string -- `${NAME}` is a shell expansion in the emitted script
      'if docker ps -a --format "{{.Names}}" | grep -q "^${NAME}$"; then',
      '  echo "Removing existing container $NAME …"',
      '  docker rm -f "$NAME" >/dev/null',
      'fi',
      '',
      '# --restart: Docker starts it again after a crash or a host reboot.',
      '# --stop-timeout: the server needs up to 30 s to stop its platform database.',
      'exec docker run -d --name "$NAME" --restart unless-stopped --stop-timeout 30 \\',
      `  -v "$CONFIG_DIR":${containerConfigDir} \\`,
      // Data dir is always mounted at the in-container path the YAML
      // refers to (sibling to the config). In the default case
      // ($DATA_DIR == $CONFIG_DIR/data) this overlaps the config mount;
      // Docker handles the nested mount fine. In the override case
      // (PRYV_DATA_DIR=/some/other/host/path) the in-container view
      // still resolves to the YAML's data paths.
      `  -v "$DATA_DIR":${containerDataDir} \\`,
      `  ${dockerPorts.join(' ')} \\`,
      '  "$IMAGE" \\',
      `  node bin/master.js --config ${absConfigPath}`,
      ''
    ].join('\n');
    wroteRunScript = emitFile(runScriptPath, runScript, 0o755);
    if (wroteRunScript) console.log(`✓ Wrote ${runScriptPath}`);
  }

  // ── check-config.sh launcher ─────────────────────────────────
  // Same overwrite policy as run-pryv.sh: unconditional create on a
  // fresh install, asks before overwriting an existing one.
  const checkScriptPath = path.join(configDir, 'check-config.sh');
  let wroteCheckScript = false;
  let shouldWriteCheckScript = true;
  if (fs.existsSync(checkScriptPath)) {
    if (OPTS.force || OPTS.dryRun) {
      shouldWriteCheckScript = true;
    } else {
      shouldWriteCheckScript = await askYesNo(`${checkScriptPath} already exists — overwrite it?`, false);
      if (!shouldWriteCheckScript) {
        console.log(`  ✓ Kept existing ${checkScriptPath}`);
      }
    }
  }
  if (shouldWriteCheckScript) {
    const checkScript = [
      '#!/bin/sh',
      '# Auto-generated by `pryvio/open-pryv.io init`.',
      '# Validates the sibling pryv-config.yml without booting the server.',
      '# Exit 0 = no problem found (warnings may be printed). Exit 1 = at',
      '# least one problem (printed): what the boot would refuse, and a few',
      '# stricter checks (a topology that cannot route, a missing database',
      '# setting, an oauth.issuer that can never work).',
      '#',
      '# Overrides:',

      `#   PRYV_IMAGE     docker image tag (default: ${defaultImageRef()})`,
      'set -e',
      '',
      'CONFIG_DIR="$(cd "$(dirname "$0")" && pwd)"',
      `CONFIG_FILE="$CONFIG_DIR/${configFileName}"`,
      `IMAGE="\${PRYV_IMAGE:-${defaultImageRef()}}"`,
      '',
      'exec docker run --rm \\',
      `  -v "$CONFIG_DIR":${configDir} \\`,
      '  "$IMAGE" \\',
      `  check-config ${absConfigPath}`,
      ''
    ].join('\n');
    wroteCheckScript = emitFile(checkScriptPath, checkScript, 0o755);
    if (wroteCheckScript) console.log(`✓ Wrote ${checkScriptPath}`);
  }

  // ── config-to-env.sh launcher ────────────────────────────────
  // Converts the sibling config into an env file for pure-ENV
  // deployments (`docker run --env-file …` with no config mount).
  // Same overwrite policy as the other launchers.
  const envScriptPath = path.join(configDir, 'config-to-env.sh');
  let shouldWriteEnvScript = true;
  if (fs.existsSync(envScriptPath)) {
    if (OPTS.force || OPTS.dryRun) {
      shouldWriteEnvScript = true;
    } else {
      shouldWriteEnvScript = await askYesNo(`${envScriptPath} already exists — overwrite it?`, false);
      if (!shouldWriteEnvScript) {
        console.log(`  ✓ Kept existing ${envScriptPath}`);
      }
    }
  }
  if (shouldWriteEnvScript) {
    const envScript = [
      '#!/bin/sh',
      '# Auto-generated by `pryvio/open-pryv.io init`.',
      '# Converts the sibling pryv-config.yml into pryv-config.env — one',
      '# KEY=VALUE per config key (nested paths joined with __) — so the',
      '# server can run with NO config file at all:',
      '#',
      '#   ./config-to-env.sh',
      '#   docker run --env-file pryv-config.env … ' + defaultImageRef(),
      '#',
      '# Overrides:',
      `#   PRYV_IMAGE     docker image tag (default: ${defaultImageRef()})`,
      'set -e',
      '',
      'CONFIG_DIR="$(cd "$(dirname "$0")" && pwd)"',
      `IMAGE="\${PRYV_IMAGE:-${defaultImageRef()}}"`,
      '',
      'exec docker run --rm \\',
      `  -v "$CONFIG_DIR":${configDir} \\`,
      '  "$IMAGE" \\',
      `  config-to-env ${absConfigPath}`,
      ''
    ].join('\n');
    if (emitFile(envScriptPath, envScript, 0o755)) console.log(`✓ Wrote ${envScriptPath}`);
  }

  // ── NEXT STEPS ────────────────────────────────────────────────
  console.log();
  console.log('Next steps');
  console.log(bar());
  const unused = unusedAnswerKeys();
  if (unused.length > 0) {
    console.log(`⚠ --config-from keys no prompt asked for (typo, or not needed on this path): ${unused.join(', ')}`);
    console.log();
  }
  // Never print secret values that are throwaway (--dry-run) or that may land
  // in a log; point at the file that holds them instead. They are printed only
  // in a fully interactive run: answers typed (no --config-from, no --profile,
  // no --non-interactive) on a terminal for both input and output. A scripted
  // run under a pseudo-terminal (`docker run -t` in CI, `script`) and
  // `init | tee` are not. The cluster credentials are generated whatever the
  // secrets answer.
  const generated = [];
  if (genSecrets) {
    generated.push(['auth.adminAccessKey', adminAccessKey], ['auth.filesReadTokenSecret', filesReadTokenSecret],
      ['platform.piiHmacKey', config.platform.piiHmacKey]);
    if (leConfig) generated.push(['letsEncrypt.atRestKey', leConfig.atRestKey]);
  }
  generated.push(['auth.keyRoot', keyRoot]);
  if (rqlitePassword != null) generated.push(['storages.engines.rqlite.auth.password', rqlitePassword]);
  generated.push(['cluster.peerKey', clusterPeerKey]);
  generated.push(['accountErasure.ledger.hmacKey', config.accountErasure.ledger.hmacKey]);
  generated.push(['core.secretsKey', config.core.secretsKey]);
  const fullyInteractive = !OPTS.dryRun && !OPTS.nonInteractive && OPTS.configFrom == null && OPTS.profile == null &&
    process.stdout.isTTY === true && process.stdin.isTTY === true;
  if (!fullyInteractive) {
    const names = generated.map(([name]) => name).join(', ');
    if (OPTS.dryRun) {
      console.log(`Secrets (${names}) are generated on the real run and written to ${absConfigPath}; back that file up.`);
    } else {
      console.log(`Generated secrets (${names}) were written to ${absConfigPath}; back that file up.`);
    }
    console.log();
  } else {
    console.log(genSecrets
      ? 'Generated secrets (BACK THESE UP: losing them locks you out of audit + cert decryption + the PlatformDB routing index):'
      : 'Generated secrets (BACK THESE UP: every core of the platform needs the same values):');
    const width = Math.max(...generated.map(([name]) => name.length));
    for (const [name, value] of generated) console.log(`  ${name.padEnd(width)} = ${value}`);
    console.log();
  }
  // The hint paths below quote the launcher RELATIVELY (./foo.sh): they
  // assume the operator runs the wizard from inside the install dir (the same dir
  // they bind-mounted to /app/pryv), so `./` resolves on their host the
  // same way `<configDir>/` resolves in-container.
  console.log('Verify the config with check-config:');
  if (wroteCheckScript) {
    console.log('  ./check-config.sh');
  } else {
    // Fallback when the operator declined to overwrite. Use `$(pwd)` on
    // the LHS so the snippet works as-pasted from any cwd on the host
    // (assuming they're in the install dir).
    console.log('  docker run --rm \\');
    console.log(`    -v "$(pwd)":${configDir} \\`);
    console.log('    pryvio/open-pryv.io \\');
    console.log(`    check-config ${absConfigPath}`);
  }
  console.log();
  console.log('Start the server:');
  if (wroteRunScript) {
    console.log('  ./run-pryv.sh');
    console.log('    (override host data dir with: PRYV_DATA_DIR=/host/path ./run-pryv.sh)');
  } else {
    console.log('  docker run -d --name pryvio --restart unless-stopped --stop-timeout 30 \\');
    console.log(`    -v "$(pwd)":${configDir} \\`);
    console.log(`    -v "$(pwd)/data":${dataFolder} \\`);
    console.log(`    ${dockerPorts.join(' ')} \\`);
    console.log(`    ${defaultImageRef()} \\`);
    console.log(`    node bin/master.js --config ${absConfigPath}`);
  }
  console.log();
  if (OPTS.insidePaas) {
    console.log('On the platform (--inside-paas): give the app this config, either by mounting');
    console.log(`  ${absConfigPath} or as environment variables (./config-to-env.sh writes them),`);
    console.log('  route its HTTP port 3000 behind the platform\'s TLS proxy, and persist the data folder.');
    if (pgFromDatabaseUrl) console.log('  The PostgreSQL connection comes from the DATABASE_URL the platform sets.');
    console.log();
  }
  console.log('Smoke test:');
  console.log(`  curl ${publicUrl}/reg/service/info`);
  console.log();
  if (portalHostedSites) {
    console.log('Administration portal:');
    console.log(`  ${portalDefaults.portalUrl({ site: portalSite, dnsLess, publicUrl, dnsDomain })}`);
    if (portalMode === 'pages') {
      console.log(`  (proxied from ${config.hostedSites[portalSite].proxy}; needs outbound HTTPS from the core)`);
    }
    console.log();
  }
  // The first administrator: the built-in setup page always works (bare IP,
  // no DNS, no outbound access); the portal does once it is reachable.
  console.log('Platform setup (first administrator):');
  console.log('  Open the built-in setup page of the core:');
  console.log((tlsStrategy === 'letsEncrypt' || tlsStrategy === 'custom')
    ? '    https://<this host\'s IP>/system/setup/   (the certificate does not name the IP: expect a warning)'
    : '    http://<this host\'s IP>:3000/system/setup/');
  if (publicUrl.startsWith('http')) console.log(`    ${publicUrl.replace(/\/+$/, '')}/system/setup/`);
  if (portalHostedSites) console.log(`  or the portal: ${portalDefaults.portalUrl({ site: portalSite, dnsLess, publicUrl, dnsDomain })}`);
  if (setupCodeHash != null) {
    console.log('  and enter the setup code you hashed into setup.codeHash: the core prints none.');
  } else {
    console.log('  and enter the one-time setup code the first boot prints, in its log');
    console.log('  (docker logs pryvio) and in setup-code.txt next to the config file (mode 0600).');
  }
  console.log('  Lost or expired: docker exec --user node pryvio node bin/admin.js setup-code --new');
  if (adminKeyScope === 'break-glass') {
    console.log('  The admin key is restricted to break-glass use (auth.adminAccessKeyScope): create accounts and');
    console.log('  administer with the first administrator\'s session. Set it to full (and restart) for scripts');
    console.log('  that provision with the key.');
  }
  console.log();
  if (floor) {
    // What this file leaves to the portal, with the values the answers suggest.
    const portalAddress = portalDefaults.portalUrl({ site: portalSite, dnsLess, publicUrl, dnsDomain });
    console.log('Continue in the portal:');
    console.log(`  ${portalAddress}`);
    console.log('  This file holds what the core needs before the platform store answers. After the setup');
    console.log('  (setup code, first administrator), open Platform configuration, section Sign-in pages and apps');
    console.log('  (the setup check sign-in-pages tells what is missing; a portal with the after-setup checklist');
    console.log('  lists it first, as Sign-in pages):');
    console.log('    Sign-in pages and apps:');
    if (!consentUrlWritten) console.log(`      oauth.consentUrl            ${defaultConsentUrl}   (the OAuth authorization flow is off until set)`);
    console.log(`      access.defaultAuthUrl       ${authUiUrl}/auth   (the sign-in popup of apps has no address until set)`);
    console.log(`      service.account             ${authUiUrl}   (the account app the portal and the mails link to)`);
    if (serviceAssetsDefinitions == null) console.log(`    Service identity: service.assets.definitions (default: ${DEFAULT_ASSETS_DEFINITIONS})`);
    if (!emailEnabled) console.log('    Mail: the mail server of each core (its SMTP credential is sealed for that core)');
    console.log('    This core: workers, trusted proxies, log levels (defaults apply until set)');
    console.log('  init --files=full writes these settings to this file instead.');
    console.log();
  }
  if (lockdownProfile) {
    console.log(`Lockdown (profile ${lockdownProfile.name}): admin.lockdown is in the config; it is per core,`);
    console.log('  so add the same block to every core managed the same way.');
    console.log();
  }
  if (caHolder) {
    console.log('Cluster CA (this core is the CA holder):');
    console.log(`  BACK UP ${caHolder.caDir}: losing its private key prevents adding any further cores.`);
    console.log('  To add a core later: node bin/bootstrap.js new-core --id <id> --ip <ip> (SINGLE-TO-MULTIPLE.md).');
    console.log();
  }

  if (OPTS.dryRun) {
    console.log(bar());
    console.log('DRY RUN — nothing was written. Re-run without --dry-run to apply');
    console.log('(secrets are regenerated on the real run).');
    console.log();
  }

  rl.close();
}

main().catch((err) => {
  console.error();
  if (err && err.code === 'EUSAGE') {
    console.error(err.message);
    rl.close();
    process.exit(2);
  }
  console.error('init: fatal error');
  console.error(err && err.stack ? err.stack : err);
  rl.close();
  process.exit(1);
});
