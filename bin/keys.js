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
//   node bin/keys.js pin --out <file> [--purposes <list>] [--from-previous-root]
//   node bin/keys.js change-root begin|status|finish|abort [--ignore-core <id>] [--force] [--json]
//
// A core started with `--config <file>` runs this tool with the same
// `--config <file>`.

const path = require('path');
const fs = require('fs');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

const USAGE = `Usage:
  node bin/keys.js status [--json] [--pin-file <file>]
  node bin/keys.js pin --out <file> [--purposes <list>] [--include-identity] [--unverified-root] [--from-previous-root]
  node bin/keys.js change-root begin [--ignore-core <id>]...
  node bin/keys.js change-root status [--json]
  node bin/keys.js change-root finish [--force --ignore-core <id>]...
  node bin/keys.js change-root abort [--force --ignore-core <id>]...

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
           mismatch (of the root, or of the pin file's root: once a change of
           root is declared or finished, the root the pinned data was written
           under, before the change).
  pin      Writes to <file> (created, mode 0600, never overwritten) the
           dedicated settings that freeze these purposes at the keys the root in
           effect derives today: services.mfa.methods.totp.secretsKey (TOTP
           secrets), account.autoDeletion.transfer.identitySecretsKey (transfer
           identities) and accountErasure.ledger.hmacKey (erasure ledger). The
           keys do not change: the same ledger key id, the same TOTP and
           identity envelopes. New transfer claim and decline links are made
           with a key derived from the pinned identity key; the links mailed
           before keep verifying once every core runs this release (apply an
           identity pin only then: a core of an earlier release refuses those
           links). The file names the check value of the root it
           was made from (not a key). Copy the settings into the configuration
           of every core, the same on every core, restart, then check \`status\`;
           back them up with the other secrets, then delete the file. A core
           joined later gets them from its bootstrap bundle (bundle version 7).
           A later change of the key root no longer moves them. A purpose that
           already has its dedicated key is left out. Refused unless the
           platform row records the root in effect (with --unverified-root:
           also when no row exists yet). Refused while auth.keyRootPrevious is
           set (the keys would come from the new root, under which none of
           this data was written), unless --from-previous-root: the keys
           auth.keyRootPrevious derives, which the platform row must record.
           Once a change is declared or finished, refused unless the keys come
           from the root the data was written under (the root before the
           change): the root in effect when it is that one, else
           auth.keyRootPrevious holding it with --from-previous-root, also
           after finish. The values are secrets: never printed.
  change-root
           A declared change of the key root (auth.keyRoot), core by core.
           The procedure is in INSTALL.md ("Changing the key root").
    begin  With a configuration holding the new root in auth.keyRoot and the
           current one in auth.keyRootPrevious (the cores keep running): records
           both in the platform row. Refused unless the row records exactly the
           previous root and no change; the new root is a strong secret,
           different from the admin key; the TOTP, transfer-identity and
           erasure-ledger keys are pinned in this configuration (\`pin\`, before);
           and every core reports the previous root on this release (its start
           wrote its progress row; --ignore-core for a core that is gone).
    status The row, the declared change, and per core the root it runs under
           (from its progress row: the root that passed the key-root check at
           its last start, which is not proof that the core serves) and its
           release; the platform secret rows and the telemetry headers still
           under the previous root; per core, the open account transfers
           still waiting for their beneficiary mail sent once more with links
           under the link key in effect (from its auto-deletion sweep, while a
           change is declared and after it while auth.keyRootPrevious is set
           there). A count is that of the core's last sweep pass (the first
           about 10 minutes after a start, then every
           account.autoDeletion.sweepIntervalMs) and counts only when made
           after the core's last start; a core with no such pass, in a dry run,
           unable to mail links again, with accounts not processed or a mail
           kind off is named as such and leaves the count not done. A count
           is also judged against the times begin and finish recorded, from
           the clock of the host where they ran: keep the clocks of the cores
           and of that host in sync (NTP).
    finish With the configuration of a core under the new root (auth.keyRoot
           the new root, auth.keyRootPrevious the former one): the row records
           the new root only. Refused unless every core runs under the new root
           (--force --ignore-core <id> to pass a named core) and no platform
           secret row nor the telemetry headers are left under the previous root
           (\`node bin/platform-config.js secrets rekey --from-key-root-previous\`).
           From then on the platform rows are no longer read under
           auth.keyRootPrevious; it only verifies the transfer links. Remove it
           once \`change-root status\` shows no transfer waiting for its links
           from a sweep pass of every core made after its last start (finish
           does not wait for them; it prints the same count).
    abort  With auth.keyRoot the previous root and auth.keyRootPrevious the new
           one: the row records the previous root only, under the same
           conditions mirrored (every core back under the previous root, no row
           left under the new one). When the new root's value is lost:
           --force without auth.keyRootPrevious, only while no core reports
           the new root (the platform rows are then not checked).
           Each of begin, finish and abort is recorded in this core's platform
           trail (admin.cli.keyRoot.change: the step and the check values, never
           a key). Exit code 2 when a step is refused (nothing written), 3 when
           the step is applied but its record could not be written, 4 when the
           step is applied and recorded but its row could not be read back.

Flags:
  --pin-file <file>    (status) a file written by pin, to check against this core
  --out <file>         (pin) the file to create
  --purposes <list>    (pin) comma-separated, among totp, transfer-identity,
                       erasure-ledger (default: all three)
  --include-identity   (pin) accepted for compatibility: the transfer-identity
                       key is pinned by default (with --purposes, adds it)
  --unverified-root    (pin) also when the platform has not recorded its key
                       root yet (no core of this release has started): the keys
                       are those of the root in effect, checked against nothing
  --from-previous-root (pin) the keys auth.keyRootPrevious derives
  --ignore-core <id>   (change-root) a core left out of the check (repeatable;
                       finish and abort: with --force only). At begin, for a
                       core that is gone: a live core left out on an earlier
                       release has no read under the previous root
  --force              (change-root finish, abort) with --ignore-core; (abort)
                       also without the new root's value
  --json               (status, change-root status) as JSON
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
      case 'change-root': await exitOnceWritten(await changeRootCommand(config, args)); break;
      default:
        process.stderr.write('Unknown command: ' + args.command + '\n' + USAGE);
        await exitOnceWritten(1);
    }
  } catch (err) {
    console.error('Error: ' + (err?.message ?? String(err)));
    if (process.env.DEBUG) console.error(err?.stack);
    await exitOnceWritten(err?.name === keyRootGuard.KEY_ROOT_CHANGE_ERROR_NAME ? 2 : 1);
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

/** The cores of the platform (their core-info rows), and this core. */
async function coreIdsOf (kv, config) {
  const own = String(config.get('core:id') || 'single');
  const ids = (await kv.getAllCoreInfos()).map((c) => c?.id).filter((id) => typeof id === 'string' && id !== '');
  return [...new Set([...ids, own])].sort();
}

/** The `by` of the platform-config writes of this tool (none: a dry run writes nothing). */
function cliBy (config) {
  return { kind: 'cli', coreId: String(config.get('core:id') || 'single') };
}

/**
 * The platform secret rows and the telemetry headers still sealed under
 * `otherRootIkm` (a dry run of `secrets rekey` from it): never writes.
 */
async function platformRowsUnder (kv, config, otherRootIkm) {
  const { rekeyPlatformSecretRows } = require('../components/business/src/platformConfig/rekey.ts');
  const res = await rekeyPlatformSecretRows(kv, config, otherRootIkm, { dryRun: true, by: cliBy(config) });
  return { resealable: res.resealed, unopened: res.unopened, telemetry: res.telemetry, failed: res.failed.length };
}

const PREVIOUS_MEANING = {
  recorded: 'a root this platform records',
  'not-recorded': 'NOT a root this platform records (the change is finished, or the value is wrong): the platform rows are no longer read under it; remove it once `change-root status` shows no account transfer waiting for its links'
};

async function statusCommand (config, args) {
  const status = keyStatus.describeKeys(config);
  let row = null;
  let rowError = null;
  let recorded = null;
  let verified = null;
  let change = null;
  let changeError = null;
  try {
    const kv = await platformStore(config);
    verified = await keyRootGuard.verifyKeyRoot(kv, config, { strong: true });
    row = verified.state;
    recorded = await keyRootGuard.recordedKeyRootChecks(kv);
    if (verified.change != null) {
      // The row was read: a failure of the change block (listing, dry run) is its own.
      try {
        change = await changeBlock(kv, config);
      } catch (err) {
        changeError = err?.message ?? String(err);
      }
    }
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
    // After a change of root: the file made before it names the root the pinned data is under (no longer recorded);
    // a file made from any other root, the recorded one included, holds keys the data is not under (a start refuses it).
    if (pinFile.check != null && verified?.pinsFrom != null) pinFile.pinnedDataRoot = verified.pinsFrom === pinFile.check;
  }
  const previous = verified?.previous ?? (status.previousRoot.set ? 'not-read' : null);
  if (args.json) {
    process.stdout.write(JSON.stringify({
      ...status,
      previousRoot: { ...status.previousRoot, ...(previous != null ? { platformRow: previous } : {}) },
      platformRow: row ?? 'not-read',
      ...(rowError != null ? { platformRowError: rowError } : {}),
      ...(change != null ? { change } : {}),
      ...(changeError != null ? { changeError } : {}),
      ...(pinFile != null ? { pinFile } : {})
    }, null, 2) + '\n');
  } else {
    const r = status.root;
    console.log('Key root: ' + (r.source == null
      ? 'none (neither auth.keyRoot nor auth.adminAccessKey is set)'
      : r.setting + (r.source === 'adminAccessKey' ? ' (legacy: auth.keyRoot is not set)' : '') + ', check value ' + r.check));
    if (status.previousRoot.set) {
      console.log('Previous key root: auth.keyRootPrevious, check value ' + status.previousRoot.check + ', ' +
        (PREVIOUS_MEANING[previous] ?? 'not compared with the platform row'));
    }
    console.log('Platform store row key-root/check: ' + (row != null ? row + ' (' + ROW_MEANING[row] + ')' : 'not read (' + rowError + ')'));
    if (change != null) printChange(change);
    if (changeError != null) console.log('Change of the key root: declared, not shown (' + changeError + ')');
    console.log('');
    console.log('Purposes:');
    for (const p of status.purposes) {
      let line = '  ' + p.id + ': ';
      if (p.source === 'dedicated') {
        line += 'dedicated key (' + p.from + ')';
        if (p.pinnedTo === 'previous-root') line += ', pinned from the previous root (equal to the key auth.keyRootPrevious derives)';
        else if (p.pinned === true) line += ', pinned (equal to the key the root in effect derives)';
        else if (p.pinned === false) line += ', independent of the root in effect';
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
          (pinFile.pinnedDataRoot === false
            ? 'NOT the root the pinned data was written under (this platform changed, or is changing, its key root since: those keys are not ' +
              'the ones its TOTP secrets, transfer identities and ledger rows are under, a start refuses them): use the pin file made before the change'
            : pinFile.platformRoot === true
              ? 'the root this platform recorded'
              : pinFile.pinnedDataRoot === true
                ? 'the root the pinned data was written under, before the change of root (the pins to keep)'
                : pinFile.platformRoot === false
                  ? 'NOT the root this platform recorded: do not apply it here (another platform, or another root)'
                  : 'not compared with the platform row (no readable row)') +
          (pinFile.rootInEffect
            ? ''
            : pinFile.previousRoot === true
              ? '; the previous root of this configuration (auth.keyRootPrevious): a pin made from it'
              : '; not the root in effect in this configuration')));
      for (const s of pinFile.settings) console.log('  ' + s.setting + ': ' + (s.applied ? 'in effect here' : 'not in effect here'));
    }
  }
  if (row === 'mismatch' || pinFile?.pinnedDataRoot === false || (pinFile?.platformRoot === false && pinFile?.pinnedDataRoot !== true)) return 2;
  return row == null ? 1 : 0;
}

async function pinCommand (config, args) {
  if (args.out == null) throw new Error('pin needs --out <file> (the settings are secrets: never printed)');
  const out = path.resolve(process.cwd(), args.out);
  if (fs.existsSync(out)) throw new Error('--out: ' + out + ' exists: give a new file (it is never overwritten)');
  const ids = [...new Set([...(args.purposes ?? keyStatus.DEFAULT_PIN_IDS), ...(args.includeIdentity ? ['transfer-identity'] : [])])];
  const previousSet = keyStatus.describeKeys(config).previousRoot.set;
  if (previousSet && !args.fromPreviousRoot) {
    throw new Error('auth.keyRootPrevious is set: a pin from the root in effect would hold keys of the new root, under which ' +
      'none of the TOTP secrets, transfer identities and ledger rows were written. Pass --from-previous-root (the keys ' +
      'auth.keyRootPrevious derives), or use the pin file made before the change.');
  }
  if (!previousSet && args.fromPreviousRoot) throw new Error('--from-previous-root: auth.keyRootPrevious is not set in this configuration');
  const { settings, skipped } = keyStatus.pinSettings(config, ids, { fromPrevious: args.fromPreviousRoot });
  // The pins are made here: a configuration under the new root of a change runs without them.
  const checked = await keyRootGuard.keyRootBeforeTool({ kv: await platformStore(config), config, tool: 'bin/keys.js pin', pinsRequired: false });
  const state = checked.state;
  // A change declared or finished: the pins must hold the keys of the root the data was written under (`pinsFrom`).
  const pinsFrom = checked.pinsFrom ?? null;
  if (args.fromPreviousRoot) {
    const previousCheck = keyStatus.describeKeys(config).previousRoot.check;
    if (pinsFrom != null ? previousCheck !== pinsFrom : checked.previous !== 'recorded') {
      throw new Error('--from-previous-root: auth.keyRootPrevious is not ' + (pinsFrom != null
        ? 'the root the pinned data was written under (the root before the change; after more than one change, the root before the first one): use the pin file made before the change'
        : 'a root the platform row records') + ': nothing written.');
    }
  } else if (pinsFrom != null && checked.check !== pinsFrom) {
    throw new Error('a change of the key root is declared or finished on this platform and the root in effect is not the one ' +
      'the TOTP secrets, transfer identities and ledger rows were written under: a pin from it would hold the wrong keys. ' +
      'Use the pin file made before the change, or set auth.keyRootPrevious to the root before the change and pass ' +
      '--from-previous-root: nothing written.');
  }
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
    keyStatus.pinFileCheckLine(args.fromPreviousRoot ? keyStatus.describeKeys(config).previousRoot.check : keyStatus.describeKeys(config).root.check) + '\n' +
    '# Dedicated keys equal to the keys the key root derives today: copy them into the configuration of every\n' +
    '# core (the same on every core), restart, back them up with the other\n' +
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
  console.log('Next: copy these settings into the configuration of every core, restart, run `node bin/keys.js status` ' +
    '(each shows "dedicated key ..., pinned"), back them up with the other secrets, then delete the file. A core joined later ' +
    'gets them from its bootstrap bundle.');
  return 0;
}

// ------------------------------------------------------------ change-root

/** The trail act of a step of a declared change (begin, finish, abort). */
const ACT_CHANGE = 'admin.cli.keyRoot.change';

function shellTrail () {
  return require('../components/api-server/src/methods/helpers/shellActTrail.ts');
}

/**
 * Where the record of a step goes; throws (nothing done) when it should go
 * to the trail and this process cannot write it there.
 */
function trailPlanOrRefuse (config) {
  const plan = shellTrail().shellTrailPlan(config, ACT_CHANGE);
  if (plan != null && plan.problem != null) {
    // A refusal like the others (exit 2): nothing done.
    const err = new Error('the record of this step cannot be written to the platform trail (' + plan.problem + '): nothing done');
    err.name = keyRootGuard.KEY_ROOT_CHANGE_ERROR_NAME;
    throw err;
  }
  return plan;
}

/** The exit code of a step applied (and recorded) whose row could not be read back. */
const EXIT_NOT_READ_BACK = 4;

/**
 * Says that the step is applied although its row was not read back, and
 * gives the exit code once the record is written: 4, or 3 when the record
 * failed too.
 */
function notReadBack (res, recordExit) {
  console.error('bin/keys.js: the platform row was written (this step is applied) but reading it back failed: ' +
    res.readBackProblem + '. ' + (recordExit === 0
    ? 'The step is recorded in the platform trail.'
    : 'Its record in the platform trail failed too (see above).') +
    ' Run `node bin/keys.js change-root status` before anything else.');
  return recordExit === 0 ? EXIT_NOT_READ_BACK : recordExit;
}

/** Writes the record of a step (check values only, never a key); a failure is reported, exit 3. */
async function recordStep (plan, record) {
  if (plan == null) return 0;
  try {
    await shellTrail().writeShellRecord(plan, 'keys-cli', record);
    return 0;
  } catch (err) {
    console.error('bin/keys.js: the platform-trail record of this step was not written: ' + ((err && err.message) || err));
    return 3;
  }
}

/** The change block of `status` and `change-root status`: the declared change, per core where it runs, the rows left. */
async function changeBlock (kv, config) {
  const coreIds = await coreIdsOf(kv, config);
  const state = await keyRootGuard.keyRootChangeState(kv, config, coreIds);
  const out = {
    declared: state.change != null,
    from: state.change?.from ?? null,
    to: state.change?.to ?? null,
    startedAt: state.change?.startedAt ?? null,
    changedFrom: state.changedFrom,
    thisCore: state.status.runsUnder === 'to' ? 'new-root' : state.status.runsUnder === 'from' ? 'previous-root' : state.status.state,
    cores: state.cores.map((c) => ({ id: c.id, runsUnder: c.runsUnder, release: c.release, ...(c.listed ? {} : { listed: false }) })),
    platformRowsUnderPrevious: null
  };
  const previous = require('../components/business/src/keys/keyRoot.ts').readKeyRootPrevious(config);
  if (previous != null && state.status.previous === 'recorded') {
    try {
      const left = await platformRowsUnder(kv, config, previous.ikm);
      out.platformRowsUnderPrevious = left.resealable;
      out.platformRowsUnopened = left.unopened.length;
      out.telemetryHeaders = left.telemetry;
    } catch (err) {
      out.platformRowsError = err?.message ?? String(err);
    }
  }
  Object.assign(out, await transferLinksBlock(kv, coreIds, state.change, state.changedFrom, state.changedAt));
  return out;
}

/**
 * The transfers waiting for their links mailed again, from each core's sweep (a report counts only when made after
 * the core's last start, and while a change is declared after its start; a `released` one only when made after the
 * end of the last change, `changedAt`): `{ transferLinks }`, `{ transferLinksError }`, or nothing (no change, or a
 * finished one every core has released with nothing left waiting).
 */
async function transferLinksBlock (kv, coreIds, change, changedFrom, changedAt) {
  if (change == null && changedFrom == null) return {};
  try {
    const links = await keyRootGuard.transferLinksState(kv, coreIds, change != null ? change.startedAt : 0, changedAt ?? 0);
    if (change == null && links.released && links.done) return {};
    return {
      transferLinks: {
        waiting: links.waiting,
        complete: links.complete,
        done: links.done,
        cores: links.cores.map((c) => {
          const listed = c.listed ? {} : { listed: false };
          if (c.report == null) {
            return { id: c.id, reported: false, reason: c.missing, ...(c.last != null ? { lastAt: c.last.at } : {}), startedAt: c.startedAt, ...listed };
          }
          const r = c.report;
          return {
            id: c.id,
            reported: true,
            waiting: r.waiting,
            renews: r.renews,
            ...(r.off === true ? { off: true } : {}),
            ...(r.dryRun === true ? { dryRun: true } : {}),
            ...(r.unprocessed > 0 ? { unprocessed: r.unprocessed } : {}),
            ...(r.mailOff > 0 ? { mailOff: r.mailOff } : {}),
            ...(r.released === true ? { released: true } : {}),
            ...(r.left > 0 ? { left: r.left } : {}),
            at: r.at,
            startedAt: c.startedAt,
            ...listed
          };
        })
      }
    };
  } catch (err) {
    return { transferLinksError: err?.message ?? String(err) };
  }
}

const iso = (ms) => new Date(ms).toISOString();

/** The cadence of the counts, said wherever they are. */
const TRANSFER_LINKS_CADENCE = 'Each count is that of the core\'s last auto-deletion sweep pass: the first pass comes about 10 minutes ' +
  'after the core starts, then one every account.autoDeletion.sweepIntervalMs (6 hours by default); only a pass made after the ' +
  'core\'s last start counts.';

function printTransferLinks (c) {
  if (c.transferLinksError != null) {
    console.log('Transfer links mailed again: not read (' + c.transferLinksError + ')');
    return;
  }
  const t = c.transferLinks;
  if (t == null) return;
  console.log('Open transfers waiting for their links mailed again under the link key in effect (from each core\'s auto-deletion sweep): ' +
    t.waiting + (t.complete ? '' : ', not every core counted'));
  let notCounted = 0;
  for (const core of t.cores) {
    let line = '  ' + core.id + ': ';
    if (core.reported === false) {
      if (core.listed !== false) notCounted++;
      if (core.reason === 'before-start') {
        line += 'no sweep pass since its last start at ' + iso(core.startedAt) + ' (its last report, at ' + iso(core.lastAt) + ', is not counted)';
      } else if (core.reason === 'before-change') {
        line += 'no report since the change (its last, at ' + iso(core.lastAt) + ', is the release of an earlier change: not counted)';
      } else {
        line += c.declared ? 'no sweep pass since the change was declared' : 'no report since the change (no sweep pass yet)';
      }
    } else if (core.released === true) {
      line += 'auth.keyRootPrevious no longer set there (nothing mailed again), since ' + iso(core.at);
      if (core.left > 0) {
        line += '; ' + core.left + ' transfer(s) were still waiting when it was removed: they are not mailed again, and a link ' +
          'made under the removed root no longer verifies (after an aborted change, one made under the root in effect still does)';
      }
    } else if (core.off === true) {
      line += 'auto-deletion off there (no transfer runs, and a claim is refused while it is off), last pass at ' + iso(core.at);
    } else if (core.renews === false) {
      line += 'CANNOT mail links again: its transfer link key comes from the key root (set ' +
        'account.autoDeletion.transfer.identitySecretsKey from the pin file); ' + core.waiting + ' transfer(s) holding live links ' +
        'that depend on that root, last pass at ' + iso(core.at);
    } else {
      line += core.waiting + ' waiting, last pass at ' + iso(core.at);
    }
    if (core.reported === true && core.dryRun === true && core.off !== true && core.released !== true) {
      line += ' (DRY RUN there, account.autoDeletion.dryRun: nothing is mailed, the transfers are only counted)';
    }
    if (core.reported === true && core.unprocessed > 0) {
      line += '; ' + core.unprocessed + ' account(s) not processed in ' + (core.released === true ? 'its last pass before' : 'that pass') +
        ' (an error, or a change meanwhile' + (core.released === true ? '' : ': retried at the next pass') + '), their transfers not counted';
    }
    if (core.reported === true && core.mailOff > 0) {
      line += '; ' + core.mailOff + ' transfer(s) cannot be mailed: the mail kind is off (services.email.sendAccountTransferClaim, sendAccountTransferNamed)';
    }
    if (core.listed === false) line += ' (no core-info row: a former core, not counted)';
    console.log(line);
  }
  if (notCounted > 0) {
    console.log('WARNING: ' + notCounted + ' core(s) have no sweep pass since their last start' + (c.declared ? ' or since the change was declared' : ' or since the change') +
      ': the count is not complete, do not remove auth.keyRootPrevious yet.');
  }
  console.log(TRANSFER_LINKS_CADENCE);
  console.log('auth.keyRootPrevious can be removed from every core ' + (c.declared ? 'after `change-root finish`, ' : '') +
    'once every core reports 0 waiting, all accounts processed and links mailed again (no link a beneficiary holds then depends on it): ' +
    (t.done ? 'the case now.' : 'not yet.'));
}

const RUNS_UNDER = {
  from: 'the previous root',
  to: 'the new root',
  recorded: 'the root the platform records',
  other: 'a root the platform does not record',
  'not-reported': 'not reported (no start on this release)'
};

function printChange (c) {
  console.log('');
  if (c.declared) {
    console.log('Change of the key root: declared, from check value ' + c.from + ' to ' + c.to + '; this configuration runs under ' +
      (c.thisCore === 'new-root' ? 'the new root' : c.thisCore === 'previous-root' ? 'the previous root' : 'neither (' + c.thisCore + ')'));
  } else {
    console.log('Change of the key root: none declared' + (c.changedFrom != null ? ' (the last one finished, from check value ' + c.changedFrom + ')' : ''));
  }
  console.log('Cores (from their last start):');
  for (const core of c.cores) {
    console.log('  ' + core.id + ': ' + RUNS_UNDER[core.runsUnder] + (core.release != null ? ', release ' + core.release : '') +
      (core.listed === false ? ' (no core-info row: a former core)' : ''));
  }
  if (c.platformRowsUnderPrevious != null) {
    console.log('Platform secret rows still under the previous root: ' + c.platformRowsUnderPrevious +
      (c.platformRowsUnopened > 0 ? ', ' + c.platformRowsUnopened + ' opening under neither root' : '') +
      '; telemetry headers: ' + c.telemetryHeaders +
      (c.platformRowsUnderPrevious > 0 || c.telemetryHeaders === 'resealed' ? ' (`node bin/platform-config.js secrets rekey --from-key-root-previous` seals them again)' : ''));
  } else if (c.platformRowsError != null) {
    console.log('Platform secret rows: not checked (' + c.platformRowsError + ')');
  } else if (c.declared) {
    console.log('Platform secret rows: not checked (set auth.keyRootPrevious to the other root of the change to check them)');
  }
  printTransferLinks(c);
}

async function changeRootCommand (config, args) {
  const kv = await platformStore(config);
  const coreIds = await coreIdsOf(kv, config);
  const coreId = String(config.get('core:id') || 'single');
  if (args.sub === 'status') {
    // Read-only, refused on nothing: it is what an operator runs to see where the change stands.
    const block = await changeBlock(kv, config);
    if (args.json) process.stdout.write(JSON.stringify(block, null, 2) + '\n');
    else printChange(block);
    return 0;
  }
  const plan = trailPlanOrRefuse(config);
  if (args.sub === 'begin') {
    const res = await keyRootGuard.declareKeyRootChange({ kv, config, coreIds, ignoreCores: args.ignoreCores, coreId });
    console.log('Declared a change of the key root, from check value ' + res.change.from + ' to ' + res.change.to + '.');
    console.log('Every core keeps running under the previous root until it is switched. Then, core by core, in any order:');
    console.log('  1. stop it; set auth.keyRoot to the new root and auth.keyRootPrevious to the previous one (with the pins);');
    console.log('  2. unless it has its own auth.accessTokensKey: node bin/access-tokens.js rekey --from-key-root-previous;');
    console.log('  3. start it, and check `node bin/keys.js change-root status`.');
    console.log('Platform secret and telemetry header writes are refused until `finish` (--force, or force: true, writes one');
    console.log('anyway: the cores under the other root cannot open it until switched). Once every core runs under the new root:');
    console.log('  4. node bin/platform-config.js secrets rekey --from-key-root-previous (a dry run first, --dry-run);');
    console.log('  5. node bin/keys.js change-root finish.');
    console.log('Meanwhile each core\'s auto-deletion sweep mails once more the beneficiary mail of every open account transfer');
    console.log('whose links were made under another link key (`change-root status` counts those waiting).');
    const recorded = await recordStep(plan, {
      target: {},
      step: 'begin',
      from: res.change.from,
      to: res.change.to,
      ignoredCores: args.ignoreCores,
      ...(res.readBack ? {} : { readBack: false })
    });
    return res.readBack ? recorded : notReadBack(res, recorded);
  }
  // finish / abort: the platform rows are checked from the other root of the change (a dry run of `secrets rekey`).
  const keep = args.sub === 'finish' ? 'to' : 'from';
  const previous = require('../components/business/src/keys/keyRoot.ts').readKeyRootPrevious(config);
  let platformRows = null;
  if (previous != null) {
    try {
      platformRows = await platformRowsUnder(kv, config, previous.ikm);
    } catch (err) {
      console.error('bin/keys.js: the platform rows could not be checked: ' + (err?.message ?? String(err)));
    }
  }
  const res = await keyRootGuard.settleKeyRootChange({ kv, config, keep, coreIds, ignoreCores: args.ignoreCores, force: args.force, platformRows, coreId });
  if (keep === 'to') {
    console.log('Finished the change of the key root: the platform records the new root (check value ' + res.change.to + ') only.');
    console.log('From now on no core reads a platform secret row, the telemetry headers nor its boot cache under');
    console.log('auth.keyRootPrevious (from its next load of the platform configuration, at the latest its next start: a start');
    console.log('reads its boot cache before the store, and drops one signed under auth.keyRootPrevious at its key-root check):');
    console.log('it only still verifies the account-transfer links made under it. Each core\'s auto-deletion sweep mails once');
    console.log('more, under the link key in effect, the beneficiary mail of every open transfer whose links were made under');
    console.log('another key, while auth.keyRootPrevious is set there. Next, on every core: remove auth.keyRootPrevious once');
    console.log('`node bin/keys.js change-root status` shows every core with 0 transfers waiting from a sweep pass made after its');
    console.log('last start (the first pass comes about 10 minutes after a start, then one every account.autoDeletion.sweepIntervalMs,');
    console.log('6 hours by default), and restart when convenient; rotate auth.adminAccessKey if it held the previous root; archive');
    console.log('the previous root offline with the backups made under it (a restore of the platform store from before the change');
    console.log('needs it). The pins stay: never remove them.');
    // The instruction and the state together (this does not refuse the step: it is done).
    const links = await transferLinksBlock(kv, coreIds, null, res.change.from, res.row.changed?.at ?? 0);
    if (links.transferLinks != null || links.transferLinksError != null) {
      console.log('');
      printTransferLinks({ declared: false, ...links });
    }
  } else {
    console.log('Aborted the change of the key root: the platform records the previous root (check value ' + res.change.from + ') only.');
    if (!res.rowsChecked) {
      console.log('Forced without the new root\'s value: the platform rows were not checked. A platform secret row sealed under');
      console.log('the new root meanwhile opens nowhere: `node bin/platform-config.js secrets status` lists it; set it again.');
    }
    console.log('Next, on every core: auth.keyRoot is the previous root; remove auth.keyRootPrevious (it held the abandoned root).');
  }
  const recorded = await recordStep(plan, {
    target: {},
    step: args.sub,
    from: res.change.from,
    to: res.change.to,
    ...(args.force ? { forced: true, ignoredCores: args.ignoreCores } : {}),
    ...(res.rowsChecked ? {} : { rowsChecked: false }),
    ...(res.readBack ? {} : { readBack: false })
  });
  return res.readBack ? recorded : notReadBack(res, recorded);
}

function parseArgs (list) {
  const out = {
    command: null,
    sub: null,
    json: false,
    out: null,
    purposes: null,
    includeIdentity: false,
    unverifiedRoot: false,
    pinFile: null,
    fromPreviousRoot: false,
    ignoreCores: [],
    force: false
  };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '--json') out.json = true;
    else if (a === '--include-identity') out.includeIdentity = true;
    else if (a === '--unverified-root') out.unverifiedRoot = true;
    else if (a === '--from-previous-root') out.fromPreviousRoot = true;
    else if (a === '--force') out.force = true;
    else if (a === '--ignore-core') {
      const v = list[++i];
      if (v == null || v.startsWith('--')) throw new Error('--ignore-core requires a core id');
      out.ignoreCores.push(v);
    } else if (a === '--config') i++; // read before boiler init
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
        if (!keyStatus.PINNABLE_IDS.includes(p)) throw new Error('--purposes: not a purpose that can be pinned: ' + p + ' (one of ' + keyStatus.PINNABLE_IDS.join(', ') + ')');
      }
    } else if (!a.startsWith('--') && out.command == null) out.command = a;
    else if (!a.startsWith('--') && out.command === 'change-root' && out.sub == null) out.sub = a;
    else throw new Error('Unknown argument: ' + a);
  }
  if (out.command === 'change-root' && !['begin', 'status', 'finish', 'abort'].includes(out.sub)) {
    throw new Error('change-root needs one of begin, status, finish, abort');
  }
  if (out.fromPreviousRoot && out.command !== 'pin') throw new Error('--from-previous-root goes with pin');
  if ((out.ignoreCores.length > 0 || out.force) && !(out.command === 'change-root' && out.sub !== 'status')) {
    throw new Error('--ignore-core and --force go with change-root begin, finish or abort');
  }
  if (out.force && out.sub === 'begin') throw new Error('--force goes with change-root finish or abort');
  return out;
}
