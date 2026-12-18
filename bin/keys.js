#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// The derived keys of this core: where each one comes from (its dedicated
// setting, the key root `auth.keyRoot`, or the admin key), and the pin of
// the purposes whose stored data cannot be re-keyed. Never prints a key.
//
// Usage:
//   node bin/keys.js status [--json]
//   node bin/keys.js pin --out <file> [--purposes <list>]
//
// A core started with `--config <file>` runs this tool with the same
// `--config <file>`.

const path = require('path');
const fs = require('fs');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

const USAGE = `Usage:
  node bin/keys.js status [--json] [--pin-file <file>]
  node bin/keys.js pin --out <file> [--purposes <list>] [--include-identity] [--unverified-root]

Commands:
  status   Per purpose, where its key comes from: its dedicated setting, the key
           root (auth.keyRoot), or the admin key (auth.adminAccessKey, while
           auth.keyRoot is not set); whether a dedicated key is pinned (equal to
           the key the root in effect derives for it) or independent of the root
           in effect (set by hand, or pinned from another root: after a change of
           root that is expected; otherwise a pin from another platform or
           root breaks TOTP codes, transfer identities and ledger matches); the
           key ids stored with the rows (tokens, erasure ledger). Then the check
           value of the root in effect and the state of the platform store row
           key-root/check: match, mismatch (this core's root is not the one the
           platform's data was written under: the core refuses to start), absent
           (recorded by the next core start), unreadable. With --pin-file, also
           whether that pin file was made from the platform's root and whether
           its settings are the ones in effect. Prints no key. Exit code 2 on a
           mismatch (of the root, or of the pin file's root).
  pin      Writes to <file> (created, mode 0600, never overwritten) the
           dedicated settings that freeze these purposes at the keys the root in
           effect derives today: services.mfa.methods.totp.secretsKey (TOTP
           secrets) and accountErasure.ledger.hmacKey (erasure ledger); with
           --include-identity also account.autoDeletion.transfer.identitySecretsKey
           (transfer identities). The keys do not change: the same ledger key id,
           the same TOTP and identity envelopes. The file names the check value
           of the root it was made from (not a key). Copy the settings into the
           configuration of every core, the same on every core, a core joined
           later included (its bootstrap bundle does not carry the TOTP and
           identity keys), restart, then check \`status\`; back them up with the
           other secrets, then delete the file. A later change of the key root no
           longer moves them. A purpose that already has its dedicated key is
           left out. Pinning the identity key changes the key of the transfer
           claim and decline links: a link mailed before stops verifying until
           the next reminder mail. Refused unless the platform row records the
           root in effect (with --unverified-root: also when no row exists yet).
           The values are secrets: never printed.

Flags:
  --json               (status) the status as JSON
  --pin-file <file>    (status) a file written by pin, to check against this core
  --out <file>         (pin) the file to create
  --purposes <list>    (pin) comma-separated, among totp, erasure-ledger
                       (default: both)
  --include-identity   (pin) also the transfer-identity key (see above)
  --unverified-root    (pin) also when the platform has not recorded its key
                       root yet (no core of this release has started): the keys
                       are those of the root in effect, checked against nothing
  --config <file>      the configuration file the core is started with
                       (as for bin/master.js)
  -h, --help           print this help
`;

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const configFileArg = (() => {
  const i = argv.indexOf('--config');
  return i !== -1 && argv[i + 1] != null ? argv[i + 1] : null;
})();
// Boiler silently skips a missing file: refuse instead of reading the wrong keys.
if (argv.includes('--config') &&
    (configFileArg == null || configFileArg.startsWith('-') ||
     !fs.existsSync(path.resolve(process.cwd(), configFileArg)))) {
  console.error(`--config: file not found: ${configFileArg ?? '(missing <file>)'}`);
  process.exit(1);
}

require('@pryv/boiler').init({
  appName: 'keys',
  baseFilesDir: path.resolve(__dirname, '../'),
  baseConfigDir: path.resolve(__dirname, '../config/'),
  extraConfigs: [{
    // stdout carries the command's output: logs go to stderr.
    scope: 'cli-logs-stderr',
    data: { logs: { console: { stderr: true } } }
  }, {
    scope: 'default-paths',
    file: path.resolve(__dirname, '../config/plugins/paths-config.js')
  }, {
    pluginAsync: require('../config/plugins/systemStreams')
  }, {
    plugin: require('../config/plugins/core-identity')
  }, ...(configFileArg != null
    ? [{ scope: 'host-config', file: path.resolve(process.cwd(), configFileArg) }]
    : [])]
});

const keyStatus = require('../components/business/src/keys/keyStatus.ts');
const keyRootGuard = require('../components/business/src/keys/keyRootGuard.ts');

(async () => {
  try {
    const args = parseArgs(argv);
    if (args.command == null) {
      process.stderr.write(USAGE);
      await exitOnceWritten(1);
    }
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    switch (args.command) {
      case 'status': await exitOnceWritten(await statusCommand(config, args)); break;
      case 'pin': await exitOnceWritten(await pinCommand(config, args)); break;
      default:
        process.stderr.write('Unknown command: ' + args.command + '\n' + USAGE);
        await exitOnceWritten(1);
    }
  } catch (err) {
    console.error('Error: ' + (err?.message ?? String(err)));
    if (process.env.DEBUG) console.error(err?.stack);
    await exitOnceWritten(1);
  }
})();

/** The platform store of this core (opened as a core opens it). */
async function platformStore (config) {
  const storages = require('storages');
  await storages.init(config);
  return storages.platformDB;
}

const ROW_MEANING = {
  match: 'the root in effect is the one this platform\'s data was written under',
  mismatch: 'the root in effect is NOT the one this platform\'s data was written under: the core refuses to start, the tools refuse to run',
  absent: 'no row yet: the next core start records the root in effect',
  unreadable: 'the row is not one this release reads (written by a later release, or damaged): the root is not checked',
  'no-root': 'no key root is set: nothing is checked'
};

async function statusCommand (config, args) {
  const status = keyStatus.describeKeys(config);
  let row = null;
  let rowError = null;
  let recorded = null;
  try {
    const kv = await platformStore(config);
    row = (await keyRootGuard.verifyKeyRoot(kv, config, { strong: true })).state;
    recorded = await keyRootGuard.recordedKeyRootChecks(kv);
  } catch (err) {
    rowError = err?.message ?? String(err);
  }
  let pinFile = null;
  if (args.pinFile != null) {
    const text = fs.readFileSync(path.resolve(process.cwd(), args.pinFile), 'utf8');
    let parsed;
    try {
      parsed = require('js-yaml').load(text);
    } catch (err) {
      // A YAML error message quotes the lines around the fault, keys included:
      // only the position is reported.
      const line = err?.mark?.line;
      throw new Error('--pin-file is not valid YAML' + (Number.isInteger(line) ? ' (line ' + (line + 1) + ')' : '') +
        ': its content is not shown, as it holds keys');
    }
    pinFile = keyStatus.pinFileReport(config, text, parsed, recorded);
  }
  if (args.json) {
    process.stdout.write(JSON.stringify({
      ...status,
      platformRow: row ?? 'not-read',
      ...(rowError != null ? { platformRowError: rowError } : {}),
      ...(pinFile != null ? { pinFile } : {})
    }, null, 2) + '\n');
  } else {
    const r = status.root;
    console.log('Key root: ' + (r.source == null
      ? 'none (neither auth.keyRoot nor auth.adminAccessKey is set)'
      : r.setting + (r.source === 'adminAccessKey' ? ' (legacy: auth.keyRoot is not set)' : '') + ', check value ' + r.check));
    console.log('Platform store row key-root/check: ' + (row != null ? row + ' (' + ROW_MEANING[row] + ')' : 'not read (' + rowError + ')'));
    console.log('');
    console.log('Purposes:');
    for (const p of status.purposes) {
      let line = '  ' + p.id + ': ';
      if (p.source === 'dedicated') {
        line += 'dedicated key (' + p.from + ')';
        if (p.pinned === true) line += ', pinned (equal to the key the root in effect derives)';
        if (p.pinned === false) line += ', independent of the root in effect';
      } else if (p.source === 'none') {
        line += 'no key (no root set)';
      } else {
        line += (p.source === 'keyRoot' ? 'key root' : 'admin key') + ' (' + p.from + ')';
      }
      if (p.keyId != null) line += ', key id ' + p.keyId;
      console.log(line);
      console.log('      ' + p.title + (p.note != null ? '; ' + p.note : ''));
    }
    if (pinFile != null) {
      console.log('');
      console.log('Pin file ' + args.pinFile + ': ' + (pinFile.check == null
        ? 'names no key root (not written by `bin/keys.js pin` of this release)'
        : 'made from the root with check value ' + pinFile.check + ', ' +
          (pinFile.platformRoot === true
            ? 'the root this platform recorded'
            : pinFile.platformRoot === false
              ? 'NOT the root this platform recorded: do not apply it here (another platform, or another root)'
              : 'not compared with the platform row (no readable row)') +
          (pinFile.rootInEffect ? '' : '; not the root in effect in this configuration')));
      for (const s of pinFile.settings) console.log('  ' + s.setting + ': ' + (s.applied ? 'in effect here' : 'not in effect here'));
    }
  }
  if (row === 'mismatch' || pinFile?.platformRoot === false) return 2;
  return row == null ? 1 : 0;
}

async function pinCommand (config, args) {
  if (args.out == null) throw new Error('pin needs --out <file> (the settings are secrets: never printed)');
  const out = path.resolve(process.cwd(), args.out);
  if (fs.existsSync(out)) throw new Error('--out: ' + out + ' exists: give a new file (it is never overwritten)');
  const ids = [...(args.purposes ?? keyStatus.DEFAULT_PIN_IDS), ...(args.includeIdentity ? ['transfer-identity'] : [])];
  const { settings, skipped } = keyStatus.pinSettings(config, ids);
  const state = (await keyRootGuard.keyRootBeforeTool({ kv: await platformStore(config), config, tool: 'bin/keys.js pin' })).state;
  if (state === 'absent' && !args.unverifiedRoot) {
    throw new Error('the platform has not recorded its key root yet: a pin is only worth its equality with the keys the data ' +
      'was written under. Start a core of this release first, or pass --unverified-root on a platform you know runs on this root.');
  }
  if (state !== 'match' && state !== 'absent') {
    throw new Error('the key root of this configuration cannot be checked against the platform row (' + state + '): nothing written.');
  }
  for (const s of skipped) console.log(`${s.id}: ${s.setting} is already set, left as it is.`);
  if (settings.length === 0) {
    console.log('Nothing to pin: no file written.');
    return 0;
  }
  const yaml = require('js-yaml');
  const body = '# Written by `node bin/keys.js pin` on ' + new Date().toISOString() + '.\n' +
    keyStatus.pinFileCheckLine(keyStatus.describeKeys(config).root.check) + '\n' +
    '# Dedicated keys equal to the keys the key root derives today: copy them into the configuration of every\n' +
    '# core (the same on every core, a core joined later included), restart, back them up with the other\n' +
    '# secrets, then delete this file. `node bin/keys.js status --pin-file <this file>` checks it against a core.\n' +
    yaml.dump(keyStatus.pinFragment(settings), { lineWidth: 200 });
  let fd = fs.openSync(out, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, body);
    fs.closeSync(fd);
    fd = null;
  } catch (err) {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* already reported */ } }
    try { fs.unlinkSync(out); } catch { /* nothing left to remove */ }
    throw err;
  }
  console.log('Wrote ' + out + ' (mode 0600) with: ' + settings.map((s) => s.setting).join(', ') + '.');
  if (state === 'absent') console.log('Note: the platform has not recorded its key root yet (no core of this release has started): the keys are those of the root in effect here, checked against nothing.');
  if (settings.some((s) => s.id === 'transfer-identity')) {
    console.log('Pinning the identity key changes the key of the transfer claim and decline links: links mailed before stop verifying until the next reminder mail.');
  }
  console.log('Next: copy these settings into the configuration of every core (a core joined later too: its bootstrap bundle does not carry them), ' +
    'restart, run `node bin/keys.js status` (each shows "dedicated key ..., pinned"), back them up with the other secrets, then delete the file.');
  return 0;
}

function parseArgs (list) {
  const out = { command: null, json: false, out: null, purposes: null, includeIdentity: false, unverifiedRoot: false, pinFile: null };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '--json') out.json = true;
    else if (a === '--include-identity') out.includeIdentity = true;
    else if (a === '--unverified-root') out.unverifiedRoot = true;
    else if (a === '--config') i++; // read before boiler init
    else if (a === '--out' || a === '--pin-file') {
      const v = list[++i];
      if (v == null || v.startsWith('--')) throw new Error(a + ' requires a file path');
      if (a === '--out') out.out = v;
      else out.pinFile = v;
    } else if (a === '--purposes') {
      const v = list[++i];
      if (v == null || v.startsWith('--')) throw new Error('--purposes requires a list');
      out.purposes = v.split(',').map((s) => s.trim()).filter((s) => s !== '');
      for (const p of out.purposes) {
        if (p === 'transfer-identity') throw new Error('--purposes: the transfer-identity key is pinned with --include-identity only (it changes the key of the transfer links)');
        if (!keyStatus.DEFAULT_PIN_IDS.includes(p)) throw new Error('--purposes: not a purpose that can be pinned: ' + p + ' (one of ' + keyStatus.DEFAULT_PIN_IDS.join(', ') + ')');
      }
    } else if (!a.startsWith('--') && out.command == null) out.command = a;
    else throw new Error('Unknown argument: ' + a);
  }
  return out;
}
