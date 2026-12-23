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
//   node bin/keys.js rekey-envelopes prepare|status|run|forget [...]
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
  node bin/keys.js rekey-envelopes prepare --out <file> [--purposes <list>]
  node bin/keys.js rekey-envelopes status [--json] [--purposes <list>]
  node bin/keys.js rekey-envelopes run [--dry-run] [--accept-unopened] [--purposes <list>]
  node bin/keys.js rekey-envelopes forget --purpose <id> [--yes [--lose-previous]]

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
  rekey-envelopes
           Moves the stored envelopes of this core's accounts to a new key of
           their own, per purpose, without loss: the TOTP secrets (totp,
           services.mfa.methods.totp.secretsKey) and the account-transfer
           identities (transfer-identity,
           account.autoDeletion.transfer.identitySecretsKey). No root is
           involved: done before a change of the key root, these purposes need
           no pin. The procedure is in INSTALL.md ("Moving the TOTP secrets and
           transfer identities to keys of their own").
    prepare
           Writes to <file> (created, mode 0600, never overwritten, never
           printed), per purpose (default: both), its setting with a new random
           key and its ...Previous setting (secretsKeyPrevious,
           identitySecretsKeyPrevious) with the key in effect today (its
           dedicated value, or the key the root derives), and names their check
           values (not keys). Copy them into every core and restart: from then
           on a core reads the purpose under both keys and writes under the new
           one. Refused while a ...Previous setting of a purpose asked for is
           set (one re-key at a time) and unless the platform row records the
           root in effect.
    status This core's accounts, per purpose (default: both): envelopes under
           the key in effect, under the previous key, opening under neither
           (user ids on stderr, exit 2); then each core's row
           key-root/envelopes/<core>, and whether the ...Previous setting can
           be removed from every core (rows opening under neither key, once
           accepted, do not hold it; for the transfer identities, also not
           before every core reports no open transfer waiting for its
           beneficiary mail sent once more with links under the new link key).
    run    Seals again under the key in effect each envelope of this core found
           under the previous key, core running (default: the purposes whose
           ...Previous setting is set): the new envelope is opened again before
           it is written, and the write is conditional on the stored one (a
           re-enrolment, a new identity meanwhile is kept); then counts what is
           left and records the re-key done on this core when nothing is left
           (with --accept-unopened, also when rows open under neither key).
           Run again at any time: rows already moved are skipped. A sign-in in
           progress when its TOTP row moves (password given, code not yet) is
           started again; a code checked at that instant is refused once.
           --dry-run writes nothing; every other run is recorded, also one
           that moved nothing. Refused unless this core's start recorded a
           re-key from the ...Previous setting to the key in effect.
    forget For a key given without its former value: counts the rows of this
           core that do not open under the key in effect, and with --yes
           records the key in effect as the key of the purpose (those rows are
           lost: TOTP users sign in with a recovery code and enrol again, an
           identity reads as none and its holder gives it again).
           Rows that the ...Previous setting opens are named apart (run moves
           them without loss) and recorded as lost only with --lose-previous;
           accounts that cannot be read are listed and recorded as not read.
           The only way to start a core without the former key.
           run and forget are recorded in this core's platform trail
           (admin.cli.keys.envelopesRekeyed: check values and counts, never a
           key, an envelope nor an account id). Exit code 2 when refused or
           not done, 3 when done but its record could not be written.

Every command reads the platform store; the other commands fail when it does
not answer. For rekey-envelopes only, on a core that spawns its own rqlited
(storages.engines.rqlite.external not set) whose rqlited answers neither on
its HTTP API nor on its Raft port (the core is stopped, or refused at its
start), the tool starts that rqlited with the core's settings for the command
and stops it after, also on SIGINT, SIGTERM, SIGHUP or SIGQUIT (exit code
128 + the signal's number, once rqlited has stopped); its output is appended
to storages.engines.rqlite.logFile when set, else to <dataDir>.keys-tool.log
next to the data dir (the path is said on stderr). It is refused (exit code
2) on a core that never completed a start (no Raft state, or a join left
pending: start the core first) and when run as another user than the owner
of the data dir. On a multi-core node the
rqlited it starts takes part in the platform's cluster for the command. Stop
the unit or container that restarts a refused core first.

Flags:
  --pin-file <file>    (status) a file written by pin, to check against this core
  --out <file>         (pin, rekey-envelopes prepare) the file to create
  --purposes <list>    (pin) comma-separated, among totp, transfer-identity,
                       erasure-ledger (default: all three); (rekey-envelopes)
                       among totp, transfer-identity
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
  --dry-run            (rekey-envelopes run) count only, write nothing
  --accept-unopened    (rekey-envelopes run) record the re-key done with rows
                       opening under neither key (listed, counted)
  --purpose <id>       (rekey-envelopes forget) totp or transfer-identity
  --yes                (rekey-envelopes forget) record the loss
  --lose-previous      (rekey-envelopes forget, with --yes) also the rows that
                       the ...Previous setting opens
  --json               (status, change-root status, rekey-envelopes status) as JSON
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

// Declared before the main function runs (its catch reads them, also on a usage error).
/** Whether this command started the core's rqlited (set from its spawn on; stopped before the command exits). */
let ownRqlited = false;
/** The stop of that rqlited once begun: every caller awaits the same one. */
let ownRqlitedStop = null;
/** The exit code of the signal that stopped this command (128 + its number), or null. */
let signalExitCode = null;
const rqlitedLog = (msg) => console.error('[rqlited] ' + msg);

(async () => {
  try {
    const args = parseArgs(argv);
    if (args.command == null) {
      process.stderr.write(USAGE);
      await exitOnceWritten(1);
    }
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    let code;
    switch (args.command) {
      case 'status': code = await statusCommand(config, args); break;
      case 'pin': code = await pinCommand(config, args); break;
      case 'change-root': code = await changeRootCommand(config, args); break;
      case 'rekey-envelopes': code = await rekeyEnvelopesCommand(config, args); break;
      default:
        process.stderr.write('Unknown command: ' + args.command + '\n' + USAGE);
        code = 1;
    }
    await stopOwnRqlited();
    await exitOnceWritten(signalExitCode ?? code);
  } catch (err) {
    // A command cut by a signal fails on its store: the signal is what is reported.
    if (signalExitCode == null) {
      console.error('Error: ' + (err?.message ?? String(err)));
      if (process.env.DEBUG) console.error(err?.stack);
    }
    try { await stopOwnRqlited(); } catch { /* exit anyway */ }
    await exitOnceWritten(signalExitCode ?? (err?.name === keyRootGuard.KEY_ROOT_CHANGE_ERROR_NAME ? 2 : 1));
  }
})();

/**
 * The platform store of this core (opened as a core opens it). With
 * `startOwnRqlited` (the `rekey-envelopes` commands only), on a core that
 * spawns its own rqlited, has run, and whose rqlited answers neither on its
 * HTTP API nor on its Raft port (the core is stopped, or refused at its start:
 * its master stops rqlited as it exits), that rqlited is started with the
 * core's settings for this command; otherwise a store that does not answer is
 * an error saying why.
 */
async function platformStore (config, { startOwnRqlited = false } = {}) {
  await reachOwnRqlited(config, startOwnRqlited);
  const storages = require('storages');
  await storages.init(config);
  return storages.platformDB;
}

async function reachOwnRqlited (config, mayStart) {
  if (ownRqlited || (config.get('storages:platform:engine') || 'rqlite') !== 'rqlite') return;
  const rqliteConfig = config.get('storages:engines:rqlite') || {};
  // The master's own test: an rqlite this core does not run is reached as before, never started.
  if (rqliteConfig.external) return;
  const rqliteProcess = require('../storages/engines/rqlite/src/rqliteProcess.ts');
  const url = rqliteConfig.url || 'http://localhost:4001';
  if (await rqliteProcess.answersAt(url)) return;
  if (!mayStart) {
    throw new Error(`no platform store answers at ${url} (this core is stopped, starting, or refused at its start): ` +
      'start the core first; on a core refused at its start over its envelope keys, ' +
      '`node bin/keys.js rekey-envelopes status` works with the core stopped (it starts this core\'s rqlited for itself)');
  }
  const opts = rqliteProcess.startOptionsFromConfig(config, rqlitedLog, rqlitedLog);
  // Gathered again (HTTP included) just before deciding.
  const facts = await rqliteProcess.ownRqlitedFacts(opts, url);
  if (facts.httpAnswers) return;
  const why = rqliteProcess.ownRqlitedStartRefusal(facts);
  if (why != null) {
    throw refusal(`no platform store answers at ${url}, and this core's rqlited is not started for this command: ` +
      why + '. Nothing started.');
  }
  // Before the line below: a signal sent on seeing it finds the handlers in place.
  stopOwnRqlitedOnSignal();
  console.error(`bin/keys.js: no platform store answers at ${url} (this core is stopped, or refused at its start): ` +
    'starting its rqlited for this command (stopped after it).');
  // From the spawn on: a start that fails with its child alive (not ready in time) is stopped too.
  ownRqlited = true;
  try {
    await rqliteProcess.start({ ...opts, logFile: ownRqlitedLogFile(opts) });
  } catch (err) {
    await stopOwnRqlited();
    throw err;
  }
}

/**
 * Where the rqlited this command starts writes its output: the core's
 * `storages.engines.rqlite.logFile` when set, else `<dataDir>.keys-tool.log`
 * next to the data dir (as its credentials file). Never this tool's own
 * stderr: when that is a pipe whose reader goes away (`| head`, an ended
 * `docker exec`), rqlited's next line, during its snapshot-on-close, would
 * kill it with SIGPIPE (seen with rqlited 10.1).
 */
function ownRqlitedLogFile (opts) {
  if (opts.logFile != null && opts.logFile !== '') return opts.logFile;
  const dataDir = path.isAbsolute(opts.dataDir) ? opts.dataDir : path.resolve(process.cwd(), opts.dataDir);
  return dataDir + '.keys-tool.log';
}

/**
 * Stops the rqlited this command started, letting it take its snapshot. Every
 * caller (the command's end, its error path, a signal) awaits the same stop.
 */
async function stopOwnRqlited () {
  if (ownRqlited) {
    ownRqlited = false;
    const rqliteProcess = require('../storages/engines/rqlite/src/rqliteProcess.ts');
    ownRqlitedStop = rqliteProcess.stop(rqlitedLog, rqlitedLog);
  }
  if (ownRqlitedStop != null) await ownRqlitedStop;
}

/**
 * On SIGINT, SIGTERM, SIGHUP or SIGQUIT the rqlited this command started is
 * stopped, and the tool exits with 128 + the signal's number only once it has
 * exited (also when the command was already stopping it): without it rqlited
 * would outlive the tool, holding the core's ports and data dir.
 */
function stopOwnRqlitedOnSignal () {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGQUIT', 131]]) {
    process.on(signal, () => {
      if (signalExitCode != null) return;
      signalExitCode = code;
      console.error(`bin/keys.js: ${signal}: stopping the rqlited this command started`);
      // Exits at once after the stop: the command's own path must not go on to a start or a write.
      stopOwnRqlited().catch(() => {}).finally(() => process.exit(code));
    });
  }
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
  let envelopesRow = null;
  let envelopesError = null;
  try {
    const kv = await platformStore(config);
    verified = await keyRootGuard.verifyKeyRoot(kv, config, { strong: true });
    row = verified.state;
    recorded = await keyRootGuard.recordedKeyRootChecks(kv);
    try {
      envelopesRow = (await readEnvelopesRow(kv, String(config.get('core:id') || 'single'))).row;
    } catch (err) {
      envelopesError = err?.message ?? String(err);
    }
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
  const envelopes = envelopesStatus(config, envelopesRow, envelopesError ?? (rowError != null ? 'not read' : null));
  if (args.json) {
    process.stdout.write(JSON.stringify({
      ...status,
      previousRoot: { ...status.previousRoot, ...(previous != null ? { platformRow: previous } : {}) },
      platformRow: row ?? 'not-read',
      ...(rowError != null ? { platformRowError: rowError } : {}),
      ...(change != null ? { change } : {}),
      ...(changeError != null ? { changeError } : {}),
      envelopes,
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
    console.log('');
    console.log('Stored envelopes moved to a new key (`rekey-envelopes`), this core:');
    for (const [id, e] of Object.entries(envelopes)) {
      console.log('  ' + id + ': ' + (e.error != null
        ? 'not read (' + e.error + ')'
        : (e.rekey === 'open'
            ? 're-key OPEN since ' + iso(e.startedAt) + (e.left != null ? ' (left ' + e.left + ', unopened ' + e.unopened + ' at the last run)' : ' (no run yet)')
            : e.rekey === 'done' ? 're-key done at ' + iso(e.doneAt) + (e.lossAccepted != null ? ' (forgotten: ' + e.lossAccepted + ' row(s) accepted as lost)' : '') : 'no re-key recorded') +
          '; ' + e.previousSetting + (e.previousSet ? ' set' : ' not set') +
          (e.recorded === 'other-key' ? '; the key in effect is NOT the one this core\'s last start recorded (a start checks it)' : '')));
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
  writeSecretFile(out, body);
  console.log('Wrote ' + out + ' (mode 0600) with: ' + settings.map((s) => s.setting).join(', ') + '.');
  if (state === 'absent') console.log('Note: the platform has not recorded its key root yet (no core of this release has started): the keys are those of the root in effect here, checked against nothing.');
  console.log('Next: copy these settings into the configuration of every core, restart, run `node bin/keys.js status` ' +
    '(each shows "dedicated key ..., pinned"), back them up with the other secrets, then delete the file. A core joined later ' +
    'gets them from its bootstrap bundle.');
  return 0;
}

/** Creates `out` (mode 0600, never overwritten) with `body`; removes it when the write fails. */
function writeSecretFile (out, body) {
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
function trailPlanOrRefuse (config, act = ACT_CHANGE) {
  const plan = shellTrail().shellTrailPlan(config, act);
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
        line += 'no report since the change (its last, at ' + iso(core.lastAt) + ', is a release from before it, of an earlier change of the root ' +
          'or re-key of the identities: not counted)';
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

// ------------------------------------------------------------ rekey-envelopes

/** The trail act of a re-key of stored envelopes (run, forget). */
const ACT_ENVELOPES = 'admin.cli.keys.envelopesRekeyed';

function envelopeKeys () {
  return require('../components/business/src/keys/envelopeKeys.ts');
}

function refusal (message) {
  const err = new Error(message);
  err.name = keyRootGuard.KEY_ROOT_CHANGE_ERROR_NAME;
  return err;
}

/** Per purpose, this core's re-key state for `status` (check values and dates only). */
function envelopesStatus (config, row, error) {
  const ek = envelopeKeys();
  const out = {};
  for (const id of ek.ENVELOPE_PURPOSE_IDS) {
    const spec = ek.ENVELOPE_PURPOSES[id];
    try {
      const k = ek.envelopeKeysOf(config, id);
      const e = { previousSetting: spec.previousSetting, previousSet: k.previous != null };
      if (error != null) {
        out[id] = { ...e, error };
        continue;
      }
      const entry = row?.purposes?.[id];
      const cur = k.current == null ? null : ek.envelopeKeyCheck(k.current);
      e.recorded = entry == null ? 'none' : entry.key === cur ? 'key-in-effect' : 'other-key';
      const open = ek.openRekeyOf(entry);
      const r = entry?.rekey;
      if (open != null) Object.assign(e, { rekey: 'open', startedAt: open.startedAt, ...(open.left != null ? { left: open.left, unopened: open.unopened ?? 0 } : {}) });
      else if (r?.doneAt != null) Object.assign(e, { rekey: 'done', doneAt: r.doneAt, ...(r.lossAccepted != null ? { lossAccepted: r.lossAccepted } : {}) });
      else e.rekey = 'none';
      out[id] = e;
    } catch (err) {
      out[id] = { previousSetting: spec.previousSetting, error: err?.message ?? String(err) };
    }
  }
  return out;
}

/** This core's accounts, its profile storage and its account storage. */
async function localAccounts () {
  const { getUsersLocalIndex, getStorageLayer, getUserAccountStorage } = require('storage');
  const byUsername = await (await getUsersLocalIndex()).getAllByUsername();
  const users = Object.entries(byUsername).map(([username, id]) => ({ id, username }));
  return { users, profileStorage: (await getStorageLayer()).profile, accountStorage: await getUserAccountStorage() };
}

/** Walks the stored envelopes of a purpose on this core: TOTP secrets (profiles), transfer identities (account fields). */
async function walkPurpose (id, accounts, keys, mode, opts = {}) {
  const rekey = require('../components/business/src/keys/envelopeRekey.ts');
  const common = { users: accounts.users, keys, mode, onProgress: (n) => console.error(`  ${id}: ${n} accounts read`), ...opts };
  if (id === 'totp') return await rekey.walkTotpSecrets({ profileStorage: accounts.profileStorage, ...common });
  if (id === 'transfer-identity') return await rekey.walkTransferIdentities({ accountStorage: accounts.accountStorage, ...common });
  throw new Error('not a purpose this release re-keys: ' + id);
}

/** The row of this core, as read (`raw`) and parsed. */
async function readEnvelopesRow (kv, coreId) {
  const ek = envelopeKeys();
  const raw = await kv.getPlatformKv(ek.envelopesRowKey(coreId));
  const row = raw == null ? null : ek.parseEnvelopesRow(raw);
  if (raw != null && row == null) throw refusal('the row ' + ek.envelopesRowKey(coreId) + ' is not readable by this release: nothing done.');
  return { raw, row };
}

/**
 * Applies `change(entry)` to this core's entry of `id` with a compare-and-set
 * on the row (read again on a lost race, three times at most). `change`
 * returns null when the entry is no longer the one the command worked on
 * (nothing written). Returns 'written', 'moved' (change returned null) or
 * 'raced' (the row kept moving).
 */
async function updateEnvelopesEntry (kv, coreId, id, change) {
  const ek = envelopeKeys();
  for (let attempt = 0; attempt < 3; attempt++) {
    const { raw, row } = await readEnvelopesRow(kv, coreId);
    const purposes = { ...(row?.purposes ?? {}) };
    const changed = change(purposes[id] ?? null);
    if (changed == null) return 'moved';
    purposes[id] = changed;
    const next = { v: 1, at: Date.now(), release: row?.release ?? null, purposes };
    if (await ek.writeEnvelopesRow(kv, coreId, raw, next)) return 'written';
  }
  return 'raced';
}

/** Per listed core (and any core with a row), where the re-key of `id` stands against the key in effect here (`cur`). */
function coresEnvelopeState (rows, coreIds, id, cur) {
  const ek = envelopeKeys();
  const listed = new Set(coreIds);
  const ids = [...new Set([...coreIds, ...rows.keys()])].sort();
  return ids.map((coreId) => {
    const row = rows.get(coreId);
    const entry = row?.purposes?.[id];
    let state;
    if (entry == null) state = 'not-reported';
    else if (entry.key !== cur) state = 'other-key';
    else if (ek.openRekeyOf(entry) != null) state = 'open';
    else state = 'done';
    const r = entry?.rekey;
    return {
      id: coreId,
      state,
      ...(r != null ? { rekey: { startedAt: r.startedAt, ...(r.runAt != null ? { runAt: r.runAt } : {}), ...(r.left != null ? { left: r.left } : {}), ...(r.unopened != null ? { unopened: r.unopened } : {}), ...(r.doneAt != null ? { doneAt: r.doneAt } : {}) } } : {}),
      ...(row != null ? { at: row.at } : {}),
      ...(listed.has(coreId) ? {} : { listed: false })
    };
  });
}

/**
 * The open transfers waiting for their beneficiary mail sent once more with links under the link key in effect,
 * during a re-key of the identities, from each core's sweep (`key-root/links/<core>`): a report counts when made
 * after the core's last start; a `released` one (of a change of the key root) only when made after the latest start
 * of the re-key on a core (`rows`: the envelopes rows). `done` as `change-root status` judges it.
 */
async function identityLinksBlock (kv, coreIds, rows) {
  const starts = [...rows.values()].map((r) => r?.purposes?.['transfer-identity']?.rekey?.startedAt).filter((n) => typeof n === 'number');
  try {
    const links = await keyRootGuard.transferLinksState(kv, coreIds, 0, starts.length > 0 ? Math.max(...starts) : 0);
    return {
      waiting: links.waiting,
      complete: links.complete,
      done: links.done,
      cores: links.cores.map((c) => {
        const listed = c.listed ? {} : { listed: false };
        if (c.report == null) return { id: c.id, reported: false, ...listed };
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
          ...listed
        };
      })
    };
  } catch (err) {
    return { done: false, error: err?.message ?? String(err) };
  }
}

function printIdentityLinks (t) {
  if (t.error != null) {
    console.log('  transfer links mailed again: not read (' + t.error + ')');
    return;
  }
  console.log('  open transfers waiting for their beneficiary mail sent once more with links under the new link key (from each ' +
    'core\'s auto-deletion sweep): ' + t.waiting + (t.complete ? '' : ', not every core counted'));
  for (const core of t.cores) {
    let line = '    ' + core.id + ': ';
    if (core.reported === false) line += 'no sweep pass since its last start';
    else if (core.off === true) line += 'auto-deletion off there (no transfer runs), last pass at ' + iso(core.at);
    else if (core.released === true && core.left > 0) {
      line += core.left + ' transfer(s) were still waiting when account.autoDeletion.transfer.identitySecretsKeyPrevious was removed there ' +
        '(released, since ' + iso(core.at) + '): put it back on that core and restart (its sweep then mails them again), or their links ' +
        'made under the former key no longer verify';
    } else if (core.released === true) line += 'no link to mail again there (released), since ' + iso(core.at);
    else if (core.renews === false) line += 'CANNOT mail links again (its identity key is not dedicated), ' + core.waiting + ' waiting, last pass at ' + iso(core.at);
    else line += core.waiting + ' waiting, last pass at ' + iso(core.at);
    if (core.dryRun === true) line += ' (DRY RUN there: nothing is mailed)';
    if (core.unprocessed > 0) line += '; ' + core.unprocessed + ' account(s) not processed in that pass';
    if (core.mailOff > 0) line += '; ' + core.mailOff + ' transfer(s) cannot be mailed: the mail kind is off';
    if (core.listed === false) line += ' (no core-info row: a former core, not counted)';
    console.log(line);
  }
  console.log('  ' + TRANSFER_LINKS_CADENCE);
}

const CORE_ENVELOPE_STATE = {
  done: 'done (the key in effect here, no re-key open)',
  open: 're-key OPEN (run `node bin/keys.js rekey-envelopes run` on that core)',
  'other-key': 'NOT restarted with this key yet (its last start recorded another key)',
  'not-reported': 'not reported (no start of this release since)'
};

async function rekeyEnvelopesCommand (config, args) {
  const ek = envelopeKeys();
  const kv = await platformStore(config, { startOwnRqlited: true });
  const coreId = String(config.get('core:id') || 'single');
  // The keys of the envelopes are this command's to check and record: not compared with the row here.
  const checked = await keyRootGuard.keyRootBeforeTool({ kv, config, tool: 'bin/keys.js rekey-envelopes', envelopes: false, pinsRequired: args.sub === 'status' ? false : undefined });
  let ids = args.purposes ?? (args.purpose != null ? [args.purpose] : ek.ENVELOPE_PURPOSE_IDS);
  const keysOf = {};
  for (const id of ids) keysOf[id] = ek.envelopeKeysOf(config, id);
  // `run` without a list: the purposes whose former key this configuration holds (none: each one is refused below).
  if (args.sub === 'run' && args.purposes == null) {
    const held = ids.filter((id) => keysOf[id].previous != null);
    if (held.length > 0) ids = held;
  }
  const check = (key) => key == null ? null : ek.envelopeKeyCheck(key);
  const spec = (id) => ek.ENVELOPE_PURPOSES[id];

  if (args.sub === 'prepare') {
    if (args.out == null) throw new Error('rekey-envelopes prepare needs --out <file> (the keys are secrets: never printed)');
    const out = path.resolve(process.cwd(), args.out);
    if (fs.existsSync(out)) throw new Error('--out: ' + out + ' exists: give a new file (it is never overwritten)');
    if (checked.state !== 'match') {
      throw refusal('the platform row does not record the key root in effect (' + checked.state + '): the key in effect cannot be checked against ' +
        'the one the data is under. Start a core of this release first: nothing written.');
    }
    const settings = [];
    const lines = [];
    for (const id of ids) {
      const k = keysOf[id];
      if (k.previous != null) throw refusal(spec(id).previousSetting + ' is already set: one re-key at a time (finish it, `rekey-envelopes status`): nothing written.');
      if (k.current == null) throw refusal('no key is in effect for the ' + spec(id).title + ' (no dedicated key, no key root): nothing to re-key, nothing written.');
      const next = require('node:crypto').randomBytes(32);
      settings.push({ setting: spec(id).setting, value: next.toString('base64') });
      settings.push({ setting: spec(id).previousSetting, value: k.current.toString('base64') });
      lines.push('# ' + spec(id).title + ': the new key has the check value ' + check(next) + '; the previous one, the key in effect today (' +
        (k.source === 'dedicated' ? spec(id).setting : 'derived from ' + (k.source === 'keyRoot' ? 'auth.keyRoot' : 'auth.adminAccessKey')) + '), ' + check(k.current) + '.');
    }
    const body = '# Written by `node bin/keys.js rekey-envelopes prepare` on ' + new Date().toISOString() + '.\n' +
      lines.join('\n') + '\n' +
      '# Copy these settings into the configuration of every core (the same on every core) and restart them, then run\n' +
      '# `node bin/keys.js rekey-envelopes run` on every core. Back the keys up with the other secrets, then delete this file.\n' +
      require('js-yaml').dump(keyStatus.pinFragment(settings), { lineWidth: 200 });
    writeSecretFile(out, body);
    console.log('Wrote ' + out + ' (mode 0600) with: ' + settings.map((s) => s.setting).join(', ') + '.');
    for (const l of lines) console.log(l.slice(2));
    console.log('Next: copy these settings into the configuration of every core, the same on every core, and restart them in any order ' +
      '(from its restart a core reads the stored envelopes under both keys and writes under the new one); then on every core ' +
      '`node bin/keys.js rekey-envelopes run --dry-run` and `run`; once `rekey-envelopes status` shows every core done, remove the ' +
      'previous key from every core. Archive the previous key offline with the backups made under it.');
    if (ids.includes('transfer-identity')) {
      console.log('Note: the new identity key is also a new transfer link key: from the restart, each core mails the beneficiary of every ' +
        'open transfer once more with new links (`--purposes totp` moves the TOTP secrets only).');
    }
    return 0;
  }

  if (args.sub === 'status') {
    const accounts = await localAccounts();
    const coreIds = await coreIdsOf(kv, config);
    const rows = new Map();
    for (const { key, value } of await kv.listPlatformKvEntries(ek.ENVELOPES_ROW_PREFIX)) {
      const row = ek.parseEnvelopesRow(value);
      if (row != null) rows.set(key.slice(ek.ENVELOPES_ROW_PREFIX.length), row);
    }
    const out = { core: coreId, purposes: {} };
    let exit = 0;
    for (const id of ids) {
      const k = keysOf[id];
      const p = { title: spec(id).title, previousSet: k.previous != null, keyCheck: check(k.current), previousCheck: check(k.previous) };
      if (k.current == null) {
        p.noKey = true;
        out.purposes[id] = p;
        continue;
      }
      const walk = await walkPurpose(id, accounts, { current: k.current, previous: k.previous }, 'count');
      p.thisCore = { accounts: walk.accounts, underKeyInEffect: walk.current, underPrevious: walk.previous, unopened: walk.unopened.length, failed: walk.failed.length };
      if (walk.unopened.length > 0) {
        exit = 2;
        console.error(`${id}: these accounts of this core hold an envelope that opens under neither key (user id):`);
        for (const u of walk.unopened.slice(0, 100)) console.error('  ' + u);
        if (walk.unopened.length > 100) console.error(`  ... and ${walk.unopened.length - 100} more`);
      }
      if (walk.failed.length > 0) {
        exit = 2;
        for (const f of walk.failed.slice(0, 100)) console.error(`  ${id}: account ${f.userId} not read (${f.error})`);
      }
      p.cores = coresEnvelopeState(rows, coreIds, id, check(k.current));
      const counted = p.cores.filter((c) => c.listed !== false);
      // A row under neither key is not helped by the previous key: it does not hold its removal.
      p.removable = k.previous != null && counted.length > 0 && counted.every((c) => c.state === 'done') &&
        walk.previous === 0 && walk.failed.length === 0;
      // The transfer links are derived from the identity key: the links mailed under the former one verify while it
      // is set, and each core's sweep mails the beneficiary once more; the previous key waits for them.
      if (id === 'transfer-identity' && k.previous != null) {
        p.transferLinks = await identityLinksBlock(kv, coreIds, rows);
        if (p.transferLinks.done !== true) p.removable = false;
      }
      out.purposes[id] = p;
    }
    if (args.json) {
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return exit;
    }
    for (const id of ids) {
      const p = out.purposes[id];
      console.log(p.title + ' (' + id + '): key in effect, check value ' + (p.keyCheck ?? 'none') + '; ' + spec(id).previousSetting + ' ' +
        (p.previousSet ? 'set, check value ' + p.previousCheck : 'not set'));
      if (p.noKey) {
        console.log('  no key in effect (no dedicated key, no key root): nothing stored can be opened.');
        continue;
      }
      const t = p.thisCore;
      console.log(`  this core (${coreId}): ${t.accounts} account(s) read, ${t.underKeyInEffect} under the key in effect, ${t.underPrevious} under the previous key, ` +
        `${t.unopened} opening under neither key` + (t.failed > 0 ? `, ${t.failed} not read` : ''));
      console.log('  cores (from their row key-root/envelopes/<core>):');
      for (const c of p.cores) {
        console.log('    ' + c.id + ': ' + CORE_ENVELOPE_STATE[c.state] +
          (c.rekey?.runAt != null ? ', last run at ' + iso(c.rekey.runAt) + ' (left ' + (c.rekey.left ?? 0) + ', unopened ' + (c.rekey.unopened ?? 0) + ')' : '') +
          (c.rekey?.doneAt != null ? ', done at ' + iso(c.rekey.doneAt) : '') +
          (c.listed === false ? ' (no core-info row: a former core, not counted)' : ''));
      }
      if (p.transferLinks != null) printIdentityLinks(p.transferLinks);
      if (p.previousSet) {
        console.log('  ' + spec(id).previousSetting + ' can be removed from every core: ' +
          (p.removable
            ? 'the case now.'
            : 'not yet (every core done, and nothing left under the previous key on this core' +
              (p.transferLinks != null ? '; every core reports no transfer waiting for its links mailed again' : '') + ').') +
          (p.removable && t.unopened > 0 ? ` (${t.unopened} row(s) of this core opening under neither key are not helped by it.)` : ''));
      }
    }
    return exit;
  }

  if (args.sub === 'run') {
    const { raw, row } = await readEnvelopesRow(kv, coreId);
    for (const id of ids) {
      const k = keysOf[id];
      if (k.previous == null) throw refusal(spec(id).previousSetting + ' is not set in this configuration: nothing to re-key from (`rekey-envelopes prepare`): nothing done.');
      const entry = row?.purposes?.[id];
      const r = entry?.rekey;
      if (raw == null || entry == null || entry.key !== check(k.current) || r == null || r.to !== check(k.current) || r.from !== check(k.previous)) {
        throw refusal('no re-key of the ' + spec(id).title + ' from the key of ' + spec(id).previousSetting + ' to the key in effect is recorded for ' +
          'this core (row key-root/envelopes/' + coreId + '): start this core with this configuration first (its start records it), and check ' +
          'that this is the configuration the core runs with: nothing done.');
      }
    }
    const plan = args.dryRun ? null : trailPlanOrRefuse(config, ACT_ENVELOPES);
    const accounts = await localAccounts();
    const record = { target: {}, coreId, purposes: {} };
    let exit = 0;
    for (const id of ids) {
      const k = keysOf[id];
      const keys = { current: k.current, previous: k.previous };
      const res = await walkPurpose(id, accounts, keys, args.dryRun ? 'dry-run' : 'run');
      if (res.unopened.length > 0) {
        console.error(`${id}: these accounts hold an envelope that opens under neither key, left as they are (user id):`);
        for (const u of res.unopened.slice(0, 100)) console.error('  ' + u);
        if (res.unopened.length > 100) console.error(`  ... and ${res.unopened.length - 100} more`);
      }
      for (const f of res.failed.slice(0, 100)) console.error(`  ${id}: account ${f.userId} not processed (${f.error})`);
      if (args.dryRun) {
        console.log(`${spec(id).title}: dry run, nothing written: ${res.previous} would be sealed again, ${res.current} already under the key in effect, ` +
          `${res.unopened.length} opening under neither key, of ${res.accounts} account(s).`);
        if (res.unopened.length > 0 || res.failed.length > 0) exit = 2;
        continue;
      }
      // A second, read-only pass: what is left under the previous key.
      const verify = await walkPurpose(id, accounts, keys, 'count');
      const left = verify.previous;
      const unopened = verify.unopened.length;
      const failed = res.failed.length + verify.failed.length;
      const done = left === 0 && failed === 0 && (unopened === 0 || args.acceptUnopened);
      const now = Date.now();
      // Recorded only on the re-key this run walked (the core may have restarted with other keys meanwhile).
      const counts = { resealed: res.resealed, current: verify.current, left, unopened, done };
      const written = await updateEnvelopesEntry(kv, coreId, id,
        (entry) => ek.rekeyRunEntry(entry, check(k.previous), check(k.current), counts, now));
      console.log(`${spec(id).title}: sealed again ${res.resealed}, already under the key in effect ${verify.current}, left under the previous key ${left}, ` +
        `opening under neither key ${unopened}` + (res.changedMeanwhile > 0 ? `, changed meanwhile ${res.changedMeanwhile} (kept as written by the core)` : '') +
        `, of ${res.accounts} account(s).`);
      record.purposes[id] = {
        from: check(k.previous),
        to: check(k.current),
        resealed: res.resealed,
        current: verify.current,
        left,
        unopened,
        ...(done && unopened > 0 ? { acceptedUnopened: unopened } : {})
      };
      if (written === 'moved') {
        console.error('bin/keys.js: the row key-root/envelopes/' + coreId + ' no longer records the re-key this run walked (the core ' +
          'restarted with other keys meanwhile): nothing recorded; check the configuration and run again.');
        exit = 2;
      } else if (written !== 'written') {
        console.error('bin/keys.js: the row key-root/envelopes/' + coreId + ' could not be written (it moved meanwhile): run again.');
        exit = 2;
      } else if (done) {
        console.log(`The re-key of the ${spec(id).title} is recorded done on this core` + (unopened > 0 ? ` (${unopened} row(s) opening under neither key accepted)` : '') +
          '. Once `node bin/keys.js rekey-envelopes status` shows every core done, remove ' + spec(id).previousSetting + ' from every core.');
      } else {
        console.log(`The re-key of the ${spec(id).title} is not done on this core: ` +
          (left > 0 || failed > 0 ? 'rows are left under the previous key or were not processed: run again. ' : '') +
          (unopened > 0 && !args.acceptUnopened ? 'rows open under neither key (listed above): repair them, or pass --accept-unopened to record them as accepted.' : ''));
        exit = 2;
      }
    }
    if (args.dryRun) return exit;
    const recorded = await recordStep(plan, record);
    return exit !== 0 ? exit : recorded;
  }

  if (args.sub === 'forget') {
    if (ids.length !== 1) throw new Error('rekey-envelopes forget needs --purpose <id> (one of ' + ek.ENVELOPE_PURPOSE_IDS.join(', ') + ')');
    const id = ids[0];
    const k = keysOf[id];
    if (k.current == null) throw refusal('no key is in effect for the ' + spec(id).title + ': nothing to record: nothing done.');
    const cur = check(k.current);
    const { row } = await readEnvelopesRow(kv, coreId);
    const entry = row?.purposes?.[id] ?? null;
    const from = ek.forgetFromOf(entry, cur);
    if (from == null) {
      console.log('Nothing to forget for the ' + spec(id).title + ' on this core: no re-key is open and the key in effect is the one recorded (or none is recorded yet).');
      return 0;
    }
    const accounts = await localAccounts();
    // With a previous key in this configuration, the rows it opens are counted apart: `run` moves them without loss.
    const walk = await walkPurpose(id, accounts, { current: k.current, previous: k.previous }, 'count');
    const underPrevious = walk.previous;
    const lost = walk.unopened.length + underPrevious;
    const notRead = walk.failed.length;
    console.log(`${spec(id).title}: ${lost} row(s) of this core do not open under the key in effect (of ${walk.accounts} account(s)); ` +
      (id === 'totp'
        ? 'their users sign in with a recovery code and enrol again.'
        : 'they read as no identity: the mails name the beneficiary by address only until the holder gives the name again.'));
    if (underPrevious > 0) {
      console.log(`  ${underPrevious} of them open under ${spec(id).previousSetting}: with this configuration, \`node bin/keys.js rekey-envelopes run\` ` +
        '(once this core has started with it) moves them to the key in effect without loss. To record them as lost all the same, add --lose-previous.');
    }
    if (notRead > 0) {
      for (const f of walk.failed.slice(0, 100)) console.error(`  ${id}: account ${f.userId} not read (${f.error})`);
      if (walk.failed.length > 100) console.error(`  ... and ${walk.failed.length - 100} more`);
      console.log(`  ${notRead} account(s) could not be read (listed on stderr): not counted above; with --yes they are recorded as not read.`);
    }
    if (!args.yes) {
      console.log('Nothing recorded: confirm with --yes to record the key in effect as the key of the ' + spec(id).title + ' on this core (this loss is then accepted).');
      return 2;
    }
    if (underPrevious > 0 && !args.losePrevious) {
      throw refusal(underPrevious + ' row(s) open under ' + spec(id).previousSetting + ': nothing recorded. Run ' +
        '`node bin/keys.js rekey-envelopes run` to move them without loss (if this core does not start with this ' +
        'configuration, follow what its start says first), or add --lose-previous to record them as lost.');
    }
    const plan = trailPlanOrRefuse(config, ACT_ENVELOPES);
    const now = Date.now();
    // Written only if the entry is still the one counted on.
    const written = await updateEnvelopesEntry(kv, coreId, id,
      (e) => ek.forgetEntry(e, entry, cur, from, { lost, notRead }, now));
    if (written !== 'written') throw refusal('the row key-root/envelopes/' + coreId + ' moved meanwhile: nothing recorded, run again.');
    console.log(`Recorded on this core: the key in effect is the key of the ${spec(id).title}, ${lost} row(s) accepted as lost` +
      (notRead > 0 ? `, ${notRead} account(s) not read` : '') + '. The core now starts without ' + spec(id).previousSetting + '.');
    return await recordStep(plan, { target: {}, coreId, forgotten: true, purposes: { [id]: { from, to: cur, lossAccepted: lost, ...(notRead > 0 ? { notRead } : {}) } } });
  }
  throw new Error('rekey-envelopes needs one of prepare, status, run, forget');
}

function parseArgs (list) {
  const out = {
    command: null,
    sub: null,
    json: false,
    out: null,
    purposes: null,
    purpose: null,
    includeIdentity: false,
    unverifiedRoot: false,
    pinFile: null,
    fromPreviousRoot: false,
    ignoreCores: [],
    force: false,
    dryRun: false,
    acceptUnopened: false,
    yes: false,
    losePrevious: false
  };
  const envelopeIds = () => require('../components/business/src/keys/envelopeKeys.ts').ENVELOPE_PURPOSE_IDS;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '--json') out.json = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--accept-unopened') out.acceptUnopened = true;
    else if (a === '--yes') out.yes = true;
    else if (a === '--lose-previous') out.losePrevious = true;
    else if (a === '--purpose') {
      const v = list[++i];
      if (v == null || v.startsWith('--')) throw new Error('--purpose requires a purpose');
      if (!envelopeIds().includes(v)) throw new Error('--purpose: not a purpose whose envelopes are re-keyed: ' + v + ' (one of ' + envelopeIds().join(', ') + ')');
      out.purpose = v;
    } else if (a === '--include-identity') out.includeIdentity = true;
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
    } else if (!a.startsWith('--') && out.command == null) out.command = a;
    else if (!a.startsWith('--') && (out.command === 'change-root' || out.command === 'rekey-envelopes') && out.sub == null) out.sub = a;
    else throw new Error('Unknown argument: ' + a);
  }
  if (out.purposes != null) {
    const allowed = out.command === 'rekey-envelopes' ? envelopeIds() : keyStatus.PINNABLE_IDS;
    const what = out.command === 'rekey-envelopes' ? 'a purpose whose envelopes are re-keyed' : 'a purpose that can be pinned';
    for (const p of out.purposes) {
      if (!allowed.includes(p)) throw new Error('--purposes: not ' + what + ': ' + p + ' (one of ' + allowed.join(', ') + ')');
    }
  }
  if (out.command === 'change-root' && !['begin', 'status', 'finish', 'abort'].includes(out.sub)) {
    throw new Error('change-root needs one of begin, status, finish, abort');
  }
  if (out.command === 'rekey-envelopes' && !['prepare', 'status', 'run', 'forget'].includes(out.sub)) {
    throw new Error('rekey-envelopes needs one of prepare, status, run, forget');
  }
  if ((out.dryRun || out.acceptUnopened) && !(out.command === 'rekey-envelopes' && out.sub === 'run')) {
    throw new Error('--dry-run and --accept-unopened go with rekey-envelopes run');
  }
  if ((out.yes || out.losePrevious || out.purpose != null) && !(out.command === 'rekey-envelopes' && out.sub === 'forget')) {
    throw new Error('--yes, --lose-previous and --purpose go with rekey-envelopes forget');
  }
  if (out.losePrevious && !out.yes) throw new Error('--lose-previous goes with --yes');
  if (out.command === 'rekey-envelopes' && out.sub === 'forget' && out.purpose == null && (out.purposes == null || out.purposes.length !== 1)) {
    throw new Error('rekey-envelopes forget needs --purpose <id>');
  }
  if (out.fromPreviousRoot && out.command !== 'pin') throw new Error('--from-previous-root goes with pin');
  if ((out.ignoreCores.length > 0 || out.force) && !(out.command === 'change-root' && out.sub !== 'status')) {
    throw new Error('--ignore-core and --force go with change-root begin, finish or abort');
  }
  if (out.force && out.sub === 'begin') throw new Error('--force goes with change-root finish or abort');
  return out;
}
