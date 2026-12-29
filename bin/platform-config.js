#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Operator tool: the platform-wide configuration held in the platform store,
// from a core's shell. Talks to the platform store directly, so it works while
// the API is down. Running cores pick a change up within
// platform.configPollSeconds.
//
//   node bin/platform-config.js list
//   node bin/platform-config.js get <key>
//   node bin/platform-config.js set <key> <value>     # JSON, or a plain string
//   node bin/platform-config.js set --secret <key>    # a secret: the value from stdin or --value-file, sealed
//   node bin/platform-config.js secrets status        # every secret row: set, opens here, applied or why not
//   node bin/platform-config.js secrets rekey --old-root-file <file> [--dry-run] [--force]   # seal again under the current key root
//   node bin/platform-config.js secrets rekey --from-key-root-previous [--dry-run] [--force] # the same, from auth.keyRootPrevious
//   node bin/platform-config.js unset <key>           # the key reads the files again
//   node bin/platform-config.js seed [--keys a,b]     # copy this core's values where no row exists
//   node bin/platform-config.js export                # JSON of the rows
//   node bin/platform-config.js import <file>         # set every key of an export (or { key: value })
//   node bin/platform-config.js history               # the last changes, newest first
//   node bin/platform-config.js revert <rev>          # write back the values a change replaced
//   node bin/platform-config.js files-report          # what each line of this core's files does now
//   node bin/platform-config.js core list             # this core's own rows (per-core keys)
//   node bin/platform-config.js core get <key>
//   node bin/platform-config.js core set <key> <value>
//   node bin/platform-config.js core unset <key>      # the key reads the platform row, else the files, again
//   node bin/platform-config.js core history          # the last changes of this core's rows
//   node bin/platform-config.js core prune <coreId>   # the rows of a core that left the platform
//   node bin/platform-config.js core secrets rekey --old-key-file <file> [--dry-run]   # this core's rows, under core.secretsKey
//   node bin/platform-config.js signing-keys status    # the platform's OpenID Connect signing keys (kids, thumbprints, waits)
//   node bin/platform-config.js signing-keys generate | promote <kid> | retire <kid> [--force]
//   node bin/platform-config.js signing-keys adopt     # this core's file keys appended to the stored set
//
// `core ...` acts on the rows of THIS core only (the trust of its files), as
// the API does through each core; each write is recorded in this core's
// platform trail (admin.cli.coreConfig.*).
//
// A write recorded in this core's platform trail (a row of this core, a
// secret, a re-key, a signing-key act) is refused, nothing written, when this
// process cannot write that record (the tool run as another OS user than the
// server, e.g. root in the container): run it as the server's user. `--force`,
// where the command takes it, writes anyway and says the record is missing
// (exit 3); `core prune`, `seed --with-secrets` and `core secrets rekey` take none.
//
// A key with no row reads the configuration files and the environment, as
// before; a row replaces that value on every core. `set`, `import` and
// `revert` refuse a value the boot checks of its area refuse on this core
// (as the API does), unless `--force`. A key that only lengthens (the erasure
// ledger's retention) refuses a lower value or the removal of its row,
// `--force` or not, as the API does; `set` / `unset` of that key alone with
// `--shorten-ledger-retention` lower or remove it (from a core's shell only:
// the trust of its files), recorded in this core's platform trail. Removing
// the row of a key the boot checks require (`unset`, `core unset`, a
// `revert` that removes it) is refused unless `--force`, as the API does
// (409 `core-config-boot-required`); a removal done with `--force` says so
// (`force: true` in the platform-trail record of a row of this core, and
// `--force` in the tool's log line of each). A write of the `hostings` hierarchy (set, unset, seed, import, revert) that would
// leave a core's hosting or an active administrator grant's scope out of it
// is refused, as the API does, unless `--allow-orphans` (recorded in this
// core's platform trail). A `hostedSites` value (set, import, revert) naming a
// site whose name an account, a core or a DNS name holds already is refused,
// as the API does (409 `hosted-site-name-in-use`), unless `--force`. Every
// write made with `--force` carries it in the tool's log line.

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');
const fs = require('fs');

// --shorten-ledger-retention: the one way to lower or remove the store row of
// the erasure ledger's retention (the API refuses it). Each write it allows
// that shortens the retention leaves a record in this core's platform trail;
// when that record should go there and this process cannot write it, nothing
// is done.
const SHORTEN_KEY = 'accountErasure.ledger.retentionDays';
const ACT_SHORTENED = 'admin.cli.platformConfig.ledgerRetentionShortened';
const SHORTEN_HINT = '\n(--force does not lift it; --shorten-ledger-retention does, recorded in this core\'s platform trail.)';
// import and revert check the rule before their first write; only set / unset of the key take the option.
const SHORTEN_ELSEWHERE_HINT = '\n(--force does not lift it; `set` or `unset` of ' + SHORTEN_KEY +
  ' with --shorten-ledger-retention does, recorded in this core\'s platform trail.)';
// --allow-orphans: the one way to write a `hostings` hierarchy that leaves a
// core's hosting or an active administrator grant's scope out (the API
// refuses it); recorded in this core's platform trail like a shortening.
const ACT_ORPHANS = 'admin.cli.platformConfig.orphansAllowed';
const ORPHANS_HINT = '\n(--force does not lift it; --allow-orphans does, recorded in this core\'s platform trail.)';
// Exit status when the write was done but its platform-trail record could not be written.
const EXIT_RECORD_MISSING = 3;
let recordsMissing = 0;
// A write made with --force although its platform-trail record could not be written.
let writtenUntrailed = false;

const argv = process.argv.slice(2);

if (argv.length === 0 || argv.some((a) => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(argv.length === 0 ? 1 : 0);
}

let args;
try {
  args = parseArgs(argv);
} catch (err) {
  console.error('platform-config: ' + err.message);
  printUsage(process.stderr);
  process.exit(2);
}

// Boiler silently skips a missing file, and loads none from a repeated flag:
// refused (also as `--config=<file>` or the environment's `config`).
require('../components/utils/src/configFileFlag.ts').checkConfigFileOrExit(argv, 2);

require('@pryv/boiler').init({
  appName: 'platform-config',
  baseFilesDir: path.resolve(__dirname, '../'),
  baseConfigDir: path.resolve(__dirname, '../config/'),
  extraConfigs: [{
    // stdout carries the command's output: logs go to stderr.
    scope: 'cli-logs-stderr',
    data: { logs: { console: { stderr: true } } }
  }, {
    scope: 'serviceInfo',
    key: 'service',
    urlFromKey: 'serviceInfoUrl'
  }, {
    scope: 'default-paths',
    file: path.resolve(__dirname, '../config/plugins/paths-config.js')
  }, {
    plugin: require('../config/plugins/core-identity')
  }, ...(args.config != null
    ? [{ scope: 'host-config', file: path.resolve(process.cwd(), args.config) }]
    : [])]
});

(async () => {
  try {
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    // The boot cache is a file of this core: read or removed without the store (it may be down).
    if (args.command === 'cache') {
      await exitOnceWritten(args.sub === 'show' ? cacheShowCommand(config) : cacheClearCommand(config));
      return;
    }
    const storages = require('storages');
    await storages.init(config);
    // The secret rows are sealed under the key root: refused when it is not the platform's (never writes the row).
    await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: storages.platformDB, config, tool: 'bin/platform-config.js' });
    const ctx = { config, db: storages.platformDB, pc: require('../components/business/src/platformConfig/index.ts') };
    let status;
    switch (args.command) {
      case 'list': status = await listCommand(ctx); break;
      case 'get': status = await getCommand(ctx, args.key); break;
      case 'set':
        status = isSecretWrite(ctx, 'platform', args)
          ? await setSecretCommand(ctx, 'platform', args)
          : await setCommand(ctx, args.key, args.value, args.force, args.shortenLedgerRetention, args.allowOrphans);
        break;
      case 'unset': status = await unsetCommand(ctx, args.key, args.shortenLedgerRetention, args.allowOrphans, args.force); break;
      case 'seed': status = await seedCommand(ctx, args.keys, args.allowOrphans, args.withSecrets); break;
      case 'export': status = await exportCommand(ctx, args.noSecrets); break;
      case 'secrets': status = args.sub === 'rekey' ? await secretsRekeyCommand(ctx, 'platform', args) : await secretsStatusCommand(ctx); break;
      case 'import': status = await importCommand(ctx, args.file, args.force, args.allowOrphans, args.withCoreRows); break;
      case 'history': status = await historyCommand(ctx); break;
      case 'revert': status = await revertCommand(ctx, args.rev, args.force, args.allowOrphans); break;
      case 'files-report': status = await filesReportCommand(ctx); break;
      case 'core': status = await coreCommand(ctx, args); break;
      case 'signing-keys': status = await signingKeysCommand(ctx, args); break;
      default: throw new Error('unknown command');
    }
    await exitOnceWritten(status);
  } catch (err) {
    console.error('platform-config: ' + ((err && err.message) || err));
    await exitOnceWritten(1);
  }
})();

// ------------------------------------------------------------ commands

function bootCache () {
  return require('../components/business/src/platformConfig/bootCache.ts');
}

function cacheShowCommand (config) {
  const d = bootCache().describeCacheFile(config);
  if (d.path == null) {
    console.log('No boot cache on this core: ' + d.problem + '.');
    return 0;
  }
  if (!d.present) {
    console.log(`No boot cache file (${d.path}): the master writes it at its next load of the platform store.`);
    return 0;
  }
  if (d.problem != null && d.owner != null) {
    // Most likely this command runs as another user than the service (root on a raw install): it cannot judge the file.
    console.log(`${d.path}: not read by this command, ${d.problem}. Run it as the user the service runs as: ` +
      'the service\'s processes use the file when it is theirs. `cache clear` removes it; the master writes a new one at its next load.');
    return 0;
  }
  if (d.problem != null) {
    console.log(`${d.path}: not used, ${d.problem}. \`cache clear\` removes it; the master writes a new one at its next load.`);
    return 0;
  }
  const ageMin = Math.max(0, Math.round((Date.now() - d.writtenAt) / 60000));
  console.log(`${d.path}: revision ${d.rev}, written ${iso(d.writtenAt)} (${ageMin} minute(s) ago) by release ${d.release}.`);
  if (d.entries.length === 0) console.log('  (no value: the store held no row this core applies)');
  for (const e of d.entries) {
    const label = e.family === 'core' ? 'this core' : 'platform';
    if (e.secret != null) {
      console.log(`  [${label}] ${e.key} (secret, sealed` + (e.secret.fingerprint != null ? ', fingerprint ' + e.secret.fingerprint : '') + ')');
      continue;
    }
    console.log(`  [${label}] ${e.key}` + (e.known ? ' = ' + JSON.stringify(e.value) : ' (not a key of this release: not read, value not shown)'));
  }
  console.log('Each value is checked again against this core\'s files at each start; the store\'s values replace them as soon as it answers.');
  return 0;
}

function cacheClearCommand (config) {
  const bc = bootCache();
  const d = bc.describeCacheFile(config);
  if (!bc.removeBootCache(config)) {
    console.log(d.path == null ? 'No boot cache on this core: nothing to do.' : `No boot cache file (${d.path}): nothing to do.`);
    return 0;
  }
  log(config, 'cache clear');
  console.log(`${d.path} removed: the processes started next take their files' values until the platform store answers.`);
  const { BOOT_REQUIRED_KEYS, configPath } = require('../components/business/src/platformConfig/index.ts');
  const missing = BOOT_REQUIRED_KEYS.filter((key) => {
    const v = config.getLocal(configPath(key));
    return v == null || v === '';
  });
  if (missing.length > 0) {
    console.log('Not in this core\'s files, required by the boot checks when their feature is on: ' + missing.join(', ') +
      ': a start while the platform store does not answer fails until it does.');
  }
  return 0;
}

/** Removes `key` from this core's boot cache too (an `unset` on its shell): never read back at a start while the store is down. */
function uncache (config, family, key) {
  try {
    const done = bootCache().removeCachedKey(config, family, key);
    if (done.removed) console.log(key + ' removed from this core\'s boot cache too.');
    else if (done.problem != null) {
      console.error(`platform-config: this core's boot cache was not changed (${done.problem}): it may still hold ${key} ` +
        '(run this command as the user the service runs as, or `cache clear` removes the file; the master rewrites it at its next load).');
    }
  } catch (err) {
    console.error(`platform-config: ${key} is still in this core's boot cache (${err.message}): \`cache clear\` removes the file.`);
  }
}

/**
 * The guard of a key the boot checks require (`BOOT_REQUIRED_KEYS`): removing
 * its row is refused (1) unless `--force`, as the API does (409
 * `core-config-boot-required`): the cores whose files lack the line lose the
 * value at once.
 */
function bootRequiredRefused (pc, key, force) {
  if (!pc.BOOT_REQUIRED_KEYS.includes(key)) return false;
  if (force) {
    console.log(`Removed although the boot checks require ${key} (--force): the cores whose files lack the line lose the value at once.`);
    return false;
  }
  console.error(`platform-config: refused: ${key} is required at boot; the cores whose files lack the line lose the value at once, ` +
    'and their sign-ins or password resets may break.\n(--force removes it anyway)');
  return true;
}

function by (config) {
  return { kind: 'cli', coreId: String(config.get('core:id') || 'single') };
}

/** What a write records in the history for a sensitive key (its keyed fingerprint, as the API does). */
function writeOptions (config) {
  const { fingerprint, fingerprintKey } = require('../components/business/src/effectiveConfig/redact.ts');
  return {
    fingerprint: (key, value) => {
      const fpKey = fingerprintKey(config.get('auth:filesReadTokenSecret'));
      return fpKey != null ? fingerprint(fpKey, key, value) : null;
    }
  };
}

function whenApplied (pc, key) {
  const appliesAt = pc.keyDef(key)?.appliesAt;
  if (appliesAt === 'restart') return '; read at boot by the workers: restart them on each core (the portal, or POST /system/admin/core/restart-workers).';
  if (appliesAt === 'host-restart') return '; read at boot by the master process: restart the service on each host.';
  return '.';
}

/**
 * What this core reads for a key: the row's value when the schema accepts it
 * and this core applies it (platform.configStore, the key's checks on this
 * core: `rowsNotApplied`), else the local value.
 */
function describe ({ config, pc }, key, entry, rowsNotApplied) {
  const def = pc.keyDef(key);
  const local = config.getLocal(pc.configPath(key));
  const valid = entry != null && def != null && pc.rowLoadable(key, entry.value);
  const notApplied = valid ? rowsNotApplied.get(key) ?? null : null;
  const loadable = valid && notApplied == null;
  return { def, local, loadable, notApplied, effective: loadable ? entry.value : local };
}

async function listCommand (ctx) {
  const { config, db, pc } = ctx;
  const rows = new Map((await pc.listEntries(db)).map((e) => [e.key, e]));
  const rowsNotApplied = await pc.notAppliedRows(config, db);
  const keys = Object.keys(pc.schema()).sort();
  console.log('revision ' + await pc.currentRev(db));
  if (keys.length === 0) console.log('No key of this release can be held in the platform store.');
  for (const key of keys) {
    const entry = rows.get(key) ?? null;
    const d = describe(ctx, key, entry, rowsNotApplied);
    const flags = [d.def.appliesAt, d.def.sensitive ? 'sensitive' : null, pc.isPinnedLocal(pc.configStoreSettings(config), key) ? 'pinned to this core\'s files' : null]
      .filter(Boolean).join(', ');
    if (isSecretKey(pc, 'platform', key)) {
      // A secret: by fingerprint only.
      if (entry == null) console.log(key + ' (secret, no row; this core\'s files: ' + localSecretText(ctx, 'platform', key) + ')  [local, ' + flags + ']');
      else {
        console.log(key + ' ' + sealedText(pc, entry.value) + '  [' + (d.loadable ? 'platform store' : 'local') + ', ' + flags + '] opens here: ' +
          (opensHere(ctx, 'platform', entry.value) ? 'yes' : 'no') + (d.notApplied != null ? ', not applied on this core: ' + d.notApplied.detail : '') +
          '; this core\'s files: ' + localSecretText(ctx, 'platform', key, entry));
      }
      continue;
    }
    if (d.notApplied != null) {
      console.log(key + ' = ' + JSON.stringify(d.local) + '  [local, ' + flags + ']  (the store holds ' + JSON.stringify(entry.value) +
        ', not applied on this core: ' + d.notApplied.detail + ')');
      continue;
    }
    if (d.loadable) {
      console.log(key + ' = ' + JSON.stringify(entry.value) + '  [platform store, ' + flags + '] by ' + entry.updatedBy.kind +
        (entry.updatedBy.userId != null ? ' ' + entry.updatedBy.userId : '') + ' on ' + entry.updatedBy.coreId + ' at ' + iso(entry.updatedAt));
      if (d.local !== undefined && JSON.stringify(d.local) !== JSON.stringify(entry.value)) {
        console.log('  hides this core\'s local value ' + JSON.stringify(d.local));
      }
    } else {
      console.log(key + ' = ' + JSON.stringify(d.local) + '  [local, ' + flags + ']' + (entry != null ? '  (the store row is refused by the schema)' : ''));
    }
  }
  for (const [key, entry] of rows) {
    if (pc.keyDef(key) == null) {
      console.log(key + ' = ' + (pc.isSealed(entry.value) ? sealedText(pc, entry.value) : JSON.stringify(entry.value)) + '  [not a key of this release: ignored here, a newer core may use it]');
    }
  }
  return 0;
}

async function getCommand (ctx, key) {
  const { config, db, pc } = ctx;
  if (!pc.isValidKeyName(key)) throw new pc.UnknownKeyError(key);
  const entry = await pc.getEntry(db, key);
  if (pc.keyDef(key) == null && entry == null) throw new pc.UnknownKeyError(key);
  const d = describe(ctx, key, entry, await pc.notAppliedRows(config, db));
  if (isSecretKey(pc, 'platform', key) || (entry != null && pc.isSealed(entry.value))) {
    const local = pc.localSecretView('platform', config, key, pc.localSecretValue(config, key), pc.isSealed(entry?.value) ? entry.value.kc : undefined);
    console.log(JSON.stringify({
      key,
      secret: true,
      source: d.loadable ? 'platform-db' : 'local',
      set: entry != null,
      fingerprint: entry != null ? pc.secretView(entry.value).fingerprint ?? null : null,
      opensHere: entry != null ? opensHere(ctx, 'platform', entry.value) : undefined,
      notApplied: d.notApplied?.detail,
      local: local.set ? local : undefined,
      updatedAt: entry?.updatedAt,
      updatedBy: entry?.updatedBy
    }, null, 2));
    return 0;
  }
  console.log(JSON.stringify({
    key,
    source: d.loadable ? 'platform-db' : 'local',
    effective: d.effective,
    value: entry?.value,
    notApplied: d.notApplied?.detail,
    local: d.local,
    updatedAt: entry?.updatedAt,
    updatedBy: entry?.updatedBy
  }, null, 2));
  return 0;
}

/**
 * The problems the boot checks of the key's area find with `value` applied
 * on this core (as the API refuses them), for a key of the schema and a
 * value it accepts; [] otherwise (the write itself refuses those). Judged
 * over what this core reads (as the API's workers do): its files with the
 * store's rows applied, the secrets opened, and `changes` (the other keys
 * the same command writes; undefined: a row removed) applied too. The key's
 * own entry in `changes` is left out: it is the value judged.
 */
async function crossCheck ({ config, db, pc }, key, value, changes = new Map()) {
  if (!pc.isValidKeyName(key) || pc.keyDef(key) == null || pc.valueErrors(key, value) != null) return [];
  const def = pc.keyDef(key);
  // A key marked `lengthenOnlyLocal`: a value keeping less long than this core's own, as the API refuses it.
  const shorter = def.lengthenOnlyLocal === true && def.localCheck != null ? def.localCheck(config, value) : null;
  const local = shorter == null ? [] : [shorter + ' (it would not be loaded here)'];
  if (def.crossCheck == null) return local;
  const others = new Map([...changes].filter(([k]) => k !== key));
  const reader = await pc.readerWith(config, db, others);
  // `getLocal`: the files, as at a write through the API (an object value merges with them, not with the row in force).
  return [...local, ...await pc.crossCheckProblems({ get: (p) => reader.get(p), getLocal: (p) => config.getLocal(p) }, key, value)];
}

/**
 * Why writing `next` (undefined: removing the row) over the row `current`
 * (null: none) of a key that only lengthens is refused, as `key: reason`, or
 * null. Checked before the first write of a command that writes several keys,
 * so the refusal comes before any key is written (the store checks it again
 * at the write).
 */
function lengthenOnlyProblem (pc, key, current, next) {
  if (current == null) return null;
  const why = pc.lengthenOnlyRefusal(key, current.value, next);
  return why == null ? null : key + ': ' + why;
}

/** Refuses (1) when the boot checks find problems, unless --force; prints them either way. */
function crossCheckRefused (problems, force) {
  if (problems.length === 0) return false;
  if (force) {
    console.log('Written although the boot checks of this core refuse it (--force):\n  ' + problems.join('\n  '));
    return false;
  }
  console.error('platform-config: refused, the boot checks of this core\'s configuration would fail with it:\n  ' + problems.join('\n  ') +
    '\n(--force writes it anyway)');
  return true;
}

/**
 * The site names of a `hostedSites` value that something of the platform
 * holds already (an account, a core id, a name a core answers itself, a DNS
 * record): what the API refuses with 409 `hosted-site-name-in-use`. One
 * message, or none (another key, a value the schema refuses).
 */
async function siteNameProblems ({ db, pc }, key, value) {
  if (key !== 'hostedSites' || value == null || pc.valueErrors(key, value) != null) return [];
  const { heldSiteNames, heldSiteNamesMessage } = require('../components/api-server/src/methods/helpers/hostedSiteNames.ts');
  const usersLocalIndex = require('storages').usersLocalIndex;
  const held = await heldSiteNames(Object.keys(value), {
    // An account or an alias of this core, or a name a core holds (the name -> core row).
    usernameExistsOnPlatform: async (name) => (await usersLocalIndex.usernameExists(name)) || (await db.getUserCore(name)) != null,
    getAllCoreInfos: () => db.getAllCoreInfos(),
    getAllDnsRecords: () => db.getAllDnsRecords()
  });
  return held.length === 0 ? [] : [key + ': ' + heldSiteNamesMessage(held)];
}

/** Refuses (1) when a site name is held already, unless --force; prints it either way. */
function siteNamesRefused (problems, force) {
  if (problems.length === 0) return false;
  if (force) {
    console.log('Written although a site name is held already (--force; a core\'s boot leaves such a site out):\n  ' + problems.join('\n  '));
    return false;
  }
  console.error('platform-config: refused, as the API refuses it (hosted-site-name-in-use):\n  ' + problems.join('\n  ') + '\n(--force writes it anyway)');
  return true;
}

async function setCommand ({ config, db, pc }, key, raw, force, shorten, allowOrphans) {
  const value = parseValue(raw);
  if (crossCheckRefused((await crossCheck({ config, db, pc }, key, value)).map((p) => key + ': ' + p), force)) return 1;
  if (siteNamesRefused(await siteNameProblems({ db, pc }, key, value), force)) return 1;
  if (shorten) refuseUnrecordedShortening(config);
  const orphans = key === 'hostings' && pc.valueErrors(key, value) == null
    ? await orphansGate({ config, db, pc }, new Map([[key, value]]), allowOrphans)
    : { ok: true, change: null };
  if (!orphans.ok) return 1;
  try {
    const { before, rev } = await pc.setEntry(db, key, value, by(config), { ...writeOptions(config), allowShortening: shorten === true });
    if (shorten) await recordShortening(config, pc, key, before, value);
    await recordOrphans(config, orphans.change);
    log(config, 'set ' + key + (shorten ? ' --shorten-ledger-retention' : '') + (orphans.change != null ? ' --allow-orphans' : '') + (force ? ' --force' : ''));
    console.log(key + ' = ' + JSON.stringify(value) + ' in the platform store (revision ' + rev + '). Running cores read it within platform.configPollSeconds' +
      whenApplied(pc, key));
    return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
  } catch (err) {
    if (err instanceof pc.InvalidValueError) {
      console.error('platform-config: ' + err.message + ': ' + err.errors.map((e) => (e.path || '#') + ' ' + (e.message || e.code)).join('; '));
      return 1;
    }
    if (err instanceof pc.LengthenOnlyError) {
      console.error('platform-config: refused, ' + err.message + SHORTEN_HINT);
      return 1;
    }
    throw err;
  }
}

async function unsetCommand ({ config, db, pc }, key, shorten, allowOrphans, force) {
  if (shorten) refuseUnrecordedShortening(config);
  // Removing a row that does not exist changes nothing: no check.
  const row = pc.isValidKeyName(key) ? await pc.getEntry(db, key) : null;
  const hasRow = row != null;
  if (hasRow && bootRequiredRefused(pc, key, force)) return 1;
  // The removal of a secret row is recorded in this core's platform trail.
  if (hasRow && (pc.isSealed(row.value) || isSecretKey(pc, 'platform', key)) &&
    refusedUntrailed(config, 'admin.cli.platformConfig.unset', force)) return 1;
  const orphans = hasRow
    ? await orphansGate({ config, db, pc }, new Map([[key, undefined]]), allowOrphans)
    : { ok: true, change: null };
  if (!orphans.ok) return 1;
  let removed;
  try {
    removed = await pc.unsetEntry(db, key, by(config), { ...writeOptions(config), allowShortening: shorten === true });
  } catch (err) {
    if (err instanceof pc.LengthenOnlyError) {
      console.error('platform-config: refused, ' + err.message + SHORTEN_HINT);
      return 1;
    }
    throw err;
  }
  const { before, rev } = removed;
  uncache(config, 'platform', key);
  if (before == null) {
    console.log(key + ' has no row in the platform store: nothing to do.');
    return 0;
  }
  if (shorten) await recordShortening(config, pc, key, before, undefined);
  await recordOrphans(config, orphans.change);
  if (pc.isSealed(before.value) || isSecretKey(pc, 'platform', key)) {
    await recordPlatformSecretAct(config, 'admin.cli.platformConfig.unset', key, secretShown(pc, before.value), null, signingKeysRecordOf(config, key, before, undefined));
  }
  log(config, 'unset ' + key + (shorten ? ' --shorten-ledger-retention' : '') + (orphans.change != null ? ' --allow-orphans' : '') + (force ? ' --force' : ''));
  console.log(key + ' removed from the platform store (revision ' + rev + '): each core reads its configuration files again.');
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

async function seedCommand ({ config, db, pc }, keys, allowOrphans, withSecrets) {
  // The secrets seeded are recorded in this core's platform trail.
  if (withSecrets && refusedUntrailed(config, 'admin.cli.platformConfig.set', null)) return 1;
  // What the seed would write for the hostings hierarchy (where no row is): checked first.
  const seeded = new Map();
  if (keys == null || keys.includes('hostings')) {
    const candidate = pc.keyDef('hostings') != null ? pc.seedCandidate(config, 'hostings') : {};
    if ('value' in candidate && await pc.getEntry(db, 'hostings') == null) seeded.set('hostings', candidate.value);
  }
  const orphans = await orphansGate({ config, db, pc }, seeded, allowOrphans);
  if (!orphans.ok) return 1;
  const coreId = thisCoreId(config);
  // --with-secrets: this core's file secrets too, sealed (the platform keys under the key root; below, this core's own keys).
  let sealer = null;
  if (withSecrets) {
    if (!pc.configStoreSettings(config).secrets) throw new Error('--with-secrets: this core takes no secret from the platform store (platform.configStore.secrets: false)');
    const sealing = pc.sealingKey('platform', config);
    const guard = require('../components/business/src/keys/keyRootGuard.ts');
    if ('problem' in sealing) console.log('Platform secrets not seeded: ' + sealing.problem.message);
    else if (await guard.keyRootChangeDeclared(db)) {
      console.log('Platform secrets not seeded (' + guard.KEY_ROOT_CHANGE_WRITE_REFUSED_ID + '): ' +
        guard.keyRootChangeWriteMessage('each platform secret', 'use `set --secret <key> --force`'));
    } else {
      const reader = await pc.readerWith(config, db);
      sealer = pc.writeSealer('platform', coreId, config, (p) => reader.get(p));
    }
  }
  // With --with-secrets, --keys may name this core's own secret keys too (seeded below).
  const platformKeys = keys == null ? undefined : withSecrets ? keys.filter((k) => pc.keyDef(k) != null || !isSecretKey(pc, 'core', k)) : keys;
  const out = await pc.seed(config, db, by(config), platformKeys, { ...writeOptions(config), ...(sealer != null ? { seal: sealer } : {}) });
  for (const key of out.written) console.log('written  ' + key);
  for (const s of out.skipped) console.log('skipped  ' + s.key + ' (' + s.reason + ')');
  if (out.written.includes('hostings')) await recordOrphans(config, orphans.change);
  for (const e of out.entries) if (pc.isSealed(e.value)) await recordPlatformSecretAct(config, 'admin.cli.platformConfig.set', e.key, null, pc.secretView(e.value));
  if (out.written.length > 0) log(config, 'seed ' + out.written.join(',') + (withSecrets ? ' --with-secrets' : ''));
  console.log(out.written.length + ' key(s) written (revision ' + out.rev + ').');
  if (withSecrets && pc.isValidCoreId(coreId)) {
    const ownKeys = pc.coreRowKeys().filter((k) => isSecretKey(pc, 'core', k) && (keys == null || keys.includes(k)));
    const sealing = pc.sealingKey('core', config);
    if (ownKeys.length > 0 && 'problem' in sealing) {
      console.log('Secrets of this core not seeded: ' + sealing.problem.message);
    } else if (ownKeys.length > 0) {
      const reader = await pc.readerWith(config, db);
      const own = await coreRows().seedCore(config, db, coreId, by(config), ownKeys,
        { ...writeOptions(config), seal: pc.writeSealer('core', coreId, config, (p) => reader.get(p)) });
      for (const key of own.written) console.log('written  ' + key + ' (row of this core' + sealedForText(pc, 'core', key, reader) + ')');
      for (const s of own.skipped) console.log('skipped  ' + s.key + ' (row of this core: ' + s.reason + ')');
      for (const e of own.entries) await recordCoreAct(config, 'admin.cli.coreConfig.set', { coreId, key: e.key }, null, pc.secretView(e.value), { secret: true });
      if (own.written.length > 0) log(config, 'seed --with-secrets (rows of this core) ' + own.written.join(','));
    }
  }
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

/**
 * Rows of this release's keys under `entries`; rows of other keys apart, under
 * `otherKeys` (import leaves them out); the rows of each core under
 * `cores: { <coreId>: { key: value } }`.
 */
async function exportCommand ({ db, pc }, noSecrets) {
  const entries = {};
  const otherKeys = {};
  // A secret as its sealed object, exactly as the store holds it (no option asks for a clear value); --no-secrets leaves them out.
  const left = [];
  for (const e of await pc.listEntries(db)) {
    if (noSecrets && pc.isSealed(e.value)) { left.push(e.key); continue; }
    (pc.keyDef(e.key) != null ? entries : otherKeys)[e.key] = e.value;
  }
  const doc = { rev: await pc.currentRev(db), entries };
  if (Object.keys(otherKeys).length > 0) doc.otherKeys = otherKeys;
  const cores = {};
  for (const coreId of await coreRows().coresWithRows(db)) {
    const rows = (await pc.listCoreEntries(db, coreId)).filter((e) => {
      if (noSecrets && pc.isSealed(e.value)) { left.push(coreId + ':' + e.key); return false; }
      return true;
    });
    if (rows.length > 0) cores[coreId] = Object.fromEntries(rows.map((e) => [e.key, e.value]));
  }
  if (left.length > 0) console.error('Left out (--no-secrets): ' + left.join(', '));
  if (Object.keys(cores).length > 0) doc.cores = cores;
  console.log(JSON.stringify(doc, null, 2));
  return 0;
}

/**
 * Sets every key of `entries` (an export's `otherKeys` are not imported).
 * Every key and value is checked before the first write; the keys are then
 * written one by one: if the store fails part way, the keys already written
 * stay, and both lists are printed.
 */
async function importCommand ({ config, db, pc }, file, force, allowOrphans, withCoreRows) {
  const doc = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), file), 'utf8'));
  const exported = doc != null && typeof doc.entries === 'object' && doc.entries != null;
  const entries = exported ? doc.entries : doc;
  if (entries == null || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('the file must hold { "entries": { key: value } } or { key: value }');
  if (doc.otherKeys != null) console.log('Not imported (keys this release does not know): ' + Object.keys(doc.otherKeys).join(', '));
  // The rows of cores: this core's only, with --with-core-rows (a core writes its own rows).
  const thisCore = String(config.get('core:id') || 'single');
  const cores = exported && doc.cores != null && typeof doc.cores === 'object' ? doc.cores : {};
  const others = Object.keys(cores).filter((id) => !withCoreRows || id !== thisCore);
  if (others.length > 0) {
    console.log('Not imported (rows of cores' + (withCoreRows ? ' other than this one: import them on each core' : ': --with-core-rows imports this core\'s') + '): ' + others.join(', '));
  }
  const ownRows = withCoreRows && cores[thisCore] != null && typeof cores[thisCore] === 'object' ? cores[thisCore] : {};
  const problems = [];
  const checks = [];
  const ctx = { config, db, pc };
  // A secret: its sealed object only (a clear value is refused: `set --secret` is the way in); one this core cannot open needs --force.
  const sealedProblem = (family, key, value, label) => {
    if (!pc.isSealed(value)) return label + key + ': a secret written in clear in this file: refused (`' + (family === 'core' ? 'core ' : '') + 'set --secret` is the way in)';
    if (opensHere(ctx, family, value)) return null;
    const owner = family === 'core' ? 'this core\'s core.secretsKey' : 'this core\'s key root';
    if (force) {
      console.log('Imported although sealed under another key than ' + owner + ' (--force): ' + label + key + ' is not applied where that key is missing');
      return null;
    }
    return label + key + ': sealed under another key than ' + owner + ' (--force imports it; the cores that cannot open it keep their files\' value)';
  };
  for (const [key, value] of Object.entries(ownRows)) {
    if (pc.isValidKeyName(key) && isSecretKey(pc, 'core', key)) {
      const why = sealedProblem('core', key, value, 'row of this core ');
      if (why != null) problems.push(why);
      continue;
    }
    if (!pc.isValidKeyName(key) || pc.coreKeyDef(key) == null || pc.valueErrors(key, value, 'core') != null) {
      console.error('platform-config: nothing imported: the row of this core "' + key + '" is not a per-core key of this release or its value is refused by the schema');
      return 1;
    }
  }
  let shortens = false;
  for (const [key, value] of Object.entries(entries)) {
    if (!pc.isValidKeyName(key) || pc.keyDef(key) == null) { problems.push(key + ': not a key of this release (a row of an older or newer release)'); continue; }
    if (isSecretKey(pc, 'platform', key)) {
      const why = sealedProblem('platform', key, value, '');
      if (why != null) problems.push(why);
      continue;
    }
    if (pc.valueErrors(key, value) != null) { problems.push(key + ': value refused by the schema'); continue; }
    const shortening = lengthenOnlyProblem(pc, key, await pc.getEntry(db, key), value);
    if (shortening != null) { problems.push(shortening); shortens = true; }
  }
  if (problems.length > 0) {
    console.error('platform-config: nothing imported:\n  ' + problems.join('\n  ') + (shortens ? SHORTEN_ELSEWHERE_HINT : ''));
    return 1;
  }
  // A platform secret row is sealed under a key root: refused while a change of the key root is declared, unless --force (as set --secret).
  const platformSecrets = Object.keys(entries).filter((key) => isSecretKey(pc, 'platform', key));
  const guard = require('../components/business/src/keys/keyRootGuard.ts');
  const duringChange = platformSecrets.length > 0 && await guard.keyRootChangeDeclared(db);
  if (duringChange && !force) {
    console.error('platform-config: nothing imported: refused (' + guard.KEY_ROOT_CHANGE_WRITE_REFUSED_ID + '): ' +
      guard.keyRootChangeWriteMessage('the secret ' + platformSecrets.join(', '), 'repeat with --force', 'is sealed under the key root of the core that sealed it (written as it is)'));
    return 1;
  }
  // Each key judged with the other keys of the file applied, the sealed ones opened as a load opens them.
  const imported = new Map(Object.entries(entries));
  for (const [key, value] of imported) {
    if (isSecretKey(pc, 'platform', key)) continue;
    for (const p of await crossCheck(ctx, key, value, imported)) checks.push(key + ': ' + p);
  }
  // This core's rows: the checks of `core set` (cross-check, the hosting of
  // `core.hosting` in the hierarchy this core reads, with the imported
  // platform rows), refused without --force.
  for (const [key, value] of Object.entries(ownRows)) {
    if (isSecretKey(pc, 'core', key)) continue;
    for (const p of await coreProblems({ config, db, pc }, key, value, new Map(Object.entries(entries)))) checks.push('row of this core ' + key + ': ' + p);
  }
  if (crossCheckRefused(checks, force)) {
    console.error('platform-config: nothing imported.');
    return 1;
  }
  if (siteNamesRefused(await siteNameProblems({ db, pc }, 'hostedSites', entries.hostedSites), force)) {
    console.error('platform-config: nothing imported.');
    return 1;
  }
  const orphans = await orphansGate({ config, db, pc }, new Map(Object.keys(entries).includes('hostings') ? [['hostings', entries.hostings]] : []), allowOrphans);
  if (!orphans.ok) {
    console.error('platform-config: nothing imported.');
    return 1;
  }
  // The secrets and this core's rows are recorded in this core's platform trail.
  if ((platformSecrets.length > 0 && refusedUntrailed(config, 'admin.cli.platformConfig.set', force)) ||
    (Object.keys(ownRows).length > 0 && refusedUntrailed(config, 'admin.cli.coreConfig.set', force))) {
    console.error('platform-config: nothing imported.');
    return 1;
  }
  const keys = Object.keys(entries);
  const written = [];
  let rev = await pc.currentRev(db);
  try {
    for (const key of keys) {
      const secret = isSecretKey(pc, 'platform', key);
      const done = await pc.setEntry(db, key, entries[key], by(config), secret ? { ...writeOptions(config), asSealed: true } : writeOptions(config));
      rev = done.rev;
      written.push(key);
      if (key === 'hostings') await recordOrphans(config, orphans.change);
      if (secret) {
        await recordPlatformSecretAct(config, 'admin.cli.platformConfig.set', key, done.before == null ? null : pc.secretView(done.before.value), pc.secretView(done.after.value),
          duringChange ? { force: true, keyRootChangeDeclared: true } : {});
        // An older export puts an older credential back: its sealing time says so.
        console.log(key + ': ' + sealedText(pc, done.after.value) + ' sealed at ' + iso(done.after.value.at));
        if (duringChange) console.error('Warning: ' + key + ' ' + guard.KEY_ROOT_CHANGE_FORCED_WARNING);
      }
    }
  } catch (err) {
    if (written.length > 0) log(config, 'import (partial) ' + written.join(',') + (force ? ' --force' : ''));
    console.error('platform-config: the import stopped: ' + err.message);
    console.error('  written:     ' + (written.length > 0 ? written.join(', ') : 'none'));
    console.error('  not written: ' + keys.filter((k) => !written.includes(k)).join(', '));
    return 1;
  }
  log(config, 'import ' + keys.join(',') + (orphans.change != null ? ' --allow-orphans' : '') + (force ? ' --force' : ''));
  console.log(keys.length + ' key(s) imported (revision ' + rev + ').');
  for (const [key, value] of Object.entries(ownRows)) {
    const secret = isSecretKey(pc, 'core', key);
    const { before, rev: coreRev } = await coreRows().setCoreEntry(db, thisCore, key, value, by(config), secret ? { ...writeOptions(config), asSealed: true } : writeOptions(config));
    if (secret) {
      await recordCoreAct(config, 'admin.cli.coreConfig.set', { coreId: thisCore, key }, before == null ? null : pc.secretView(before.value), pc.secretView(value), { secret: true });
      console.log('row of this core: ' + key + ' ' + sealedText(pc, value) + ' sealed at ' + iso(value.at) + ' (revision ' + coreRev + ')');
    } else {
      await recordCoreAct(config, 'admin.cli.coreConfig.set', { coreId: thisCore, key }, before?.value ?? null, value);
      console.log('row of this core: ' + key + ' = ' + JSON.stringify(value) + ' (revision ' + coreRev + ')');
    }
  }
  if (Object.keys(ownRows).length > 0) log(config, 'import --with-core-rows ' + Object.keys(ownRows).join(',') + (force ? ' --force' : ''));
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

function shownHistoryValue (v) {
  if (v == null) return '(no row)';
  if ('value' in v) return JSON.stringify(v.value);
  return '(sensitive' + (v.fingerprint != null ? ', fingerprint ' + v.fingerprint : '') + ')';
}

async function historyCommand ({ db, pc }) {
  const entries = await pc.listHistory(db);
  if (entries.length === 0) console.log('No change recorded.');
  for (const h of entries) {
    console.log('revision ' + h.rev + ' at ' + iso(h.at) + ' by ' + h.updatedBy.kind + (h.updatedBy.userId != null ? ' ' + h.updatedBy.userId : '') + ' on ' + h.updatedBy.coreId);
    for (const c of h.changes) console.log('  ' + c.key + ': ' + shownHistoryValue(c.before) + ' -> ' + shownHistoryValue(c.after));
  }
  return 0;
}

/**
 * Writes back the values the change of revision `rev` replaced (removes the
 * row where there was none), once every change of it is checked: none is
 * reverted when one cannot be (a sensitive value, a key of another release,
 * a row changed since, the lowering or removal of the row of a key that only
 * lengthens, a value the boot checks of its area refuse unless --force). Each write is made only while the revision is the one the check
 * (or the previous write) saw: a change landing meanwhile stops the revert,
 * and the keys reverted so far and those not are printed.
 */
async function revertCommand ({ config, db, pc }, rawRev, force, allowOrphans) {
  const rev = Number(rawRev);
  const entry = /^\d{1,15}$/.test(String(rawRev)) ? await pc.getHistory(db, rev) : null;
  if (entry == null) {
    console.error('platform-config: no change recorded under revision ' + rawRev + ' (see `history`)');
    return 1;
  }
  let last = await pc.currentRev(db);
  const problems = [];
  const checks = [];
  let shortens = false;
  // What the revert writes (undefined: the row removed), each key judged with the others reverted.
  const revertedValues = new Map(entry.changes.map((c) => [c.key, c.before == null ? undefined : c.before.value]));
  for (const c of entry.changes) {
    const current = await pc.getEntry(db, c.key);
    const why = pc.revertProblem(c, current);
    if (why != null) { problems.push(c.key + ': ' + why); continue; }
    // Reverting a change that lengthened (or created) the row of a key that only lengthens shortens it (or removes it).
    const shortening = lengthenOnlyProblem(pc, c.key, current, c.before == null ? undefined : c.before.value);
    if (shortening != null) { problems.push(shortening); shortens = true; continue; }
    if (c.before != null) for (const p of await crossCheck({ config, db, pc }, c.key, c.before.value, revertedValues)) checks.push(c.key + ': ' + p);
    // Reverting the creation of the row of a key the boot checks require removes it (as `unset`, refused without --force).
    if (c.before == null && current != null && pc.BOOT_REQUIRED_KEYS.includes(c.key)) {
      checks.push(c.key + ': required at boot, the cores whose files lack the line would lose the value at once');
    }
  }
  if (problems.length > 0) {
    console.error('platform-config: nothing reverted:\n  ' + problems.join('\n  ') + (shortens ? SHORTEN_ELSEWHERE_HINT : ''));
    return 1;
  }
  if (crossCheckRefused(checks, force)) {
    console.error('platform-config: nothing reverted.');
    return 1;
  }
  // The value a revert writes back is a `set`: the site names it holds are checked as `set` checks them.
  const sitesChange = entry.changes.find((c) => c.key === 'hostedSites' && c.before != null);
  if (sitesChange != null && siteNamesRefused(await siteNameProblems({ db, pc }, 'hostedSites', sitesChange.before.value), force)) {
    console.error('platform-config: nothing reverted.');
    return 1;
  }
  const hostingsChange = entry.changes.find((c) => c.key === 'hostings');
  const orphans = await orphansGate({ config, db, pc },
    new Map(hostingsChange != null ? [['hostings', hostingsChange.before == null ? undefined : hostingsChange.before.value]] : []), allowOrphans);
  if (!orphans.ok) {
    console.error('platform-config: nothing reverted.');
    return 1;
  }
  const reverted = [];
  try {
    for (const c of entry.changes) {
      const opts = { ...writeOptions(config), ifRev: last };
      last = c.before == null
        ? (await pc.unsetEntry(db, c.key, by(config), opts)).rev
        : (await pc.setEntry(db, c.key, c.before.value, by(config), opts)).rev;
      reverted.push(c.key);
      if (c.key === 'hostings') await recordOrphans(config, orphans.change);
      console.log('reverted ' + c.key + ' to ' + shownHistoryValue(c.before) + whenApplied(pc, c.key));
    }
  } catch (err) {
    if (reverted.length > 0) log(config, 'revert (partial) ' + rev + ' ' + reverted.join(',') + (force ? ' --force' : ''));
    console.error('platform-config: the revert stopped: ' + (err instanceof pc.RevisionMovedError ? 'the platform configuration changed meanwhile (now revision ' + err.rev + ')' : err.message));
    console.error('  reverted:     ' + (reverted.length > 0 ? reverted.join(', ') : 'none'));
    console.error('  not reverted: ' + entry.changes.map((c) => c.key).filter((k) => !reverted.includes(k)).join(', '));
    return 1;
  }
  log(config, 'revert ' + rev + ' ' + entry.changes.map((c) => c.key).join(',') + (force ? ' --force' : ''));
  console.log('revision ' + rev + ' reverted (now revision ' + last + ').');
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

/** What each line of this core's own configuration (files, environment, command line) does now; no value printed. */
async function filesReportCommand ({ config, db, pc }) {
  const { filesReport } = require('../components/business/src/platformConfig/filesReport.ts');
  const { scopesFromStores } = require('../components/business/src/effectiveConfig/snapshot.ts');
  const rows = new Map((await pc.listEntries(db)).map((e) => [e.key, e]));
  const coreId = String(config.get('core:id') || 'single');
  // A core whose id cannot name rows in the store has none.
  const ownRows = pc.isValidCoreId(coreId);
  const coreRowsOf = new Map(ownRows ? (await pc.listCoreEntries(db, coreId)).map((e) => [e.key, e]) : []);
  const lines = filesReport({
    scopes: scopesFromStores(config.store.stores),
    rows,
    config,
    notApplied: await pc.notAppliedRows(config, db),
    coreRows: coreRowsOf,
    coreNotApplied: ownRows ? await pc.notAppliedCoreRows(config, db, coreId) : undefined
  });
  const count = { floor: 0, movable: 0, removable: 0 };
  for (const line of lines) {
    count[line.status]++;
    console.log(line.status.padEnd(10) + line.key + '  [' + line.layers.join(', ') + ']  ' + line.reason);
  }
  console.log(lines.length + ' key(s) set in this core\'s files, environment or command line: ' +
    count.removable + ' removable, ' + count.movable + ' movable to the platform store, ' + count.floor + ' staying.');
  return 0;
}

// ------------------------------------------------------------ rows of this core

function coreRows () {
  return require('../components/business/src/platformConfig/coreRows.ts');
}

function thisCoreId (config) {
  return String(config.get('core:id') || 'single');
}

/** `core list | get | set | unset | history | prune`: the rows of this core (prune: of a core that left). */
async function coreCommand (ctx, args) {
  if (args.sub !== 'prune') {
    const problem = ctx.pc.coreIdRowsProblem(thisCoreId(ctx.config));
    if (problem != null) throw new Error(problem);
  }
  switch (args.sub) {
    case 'list': return await coreListCommand(ctx);
    case 'get': return await coreGetCommand(ctx, args.key);
    case 'set': return isSecretWrite(ctx, 'core', args) ? await setSecretCommand(ctx, 'core', args) : await coreSetCommand(ctx, args.key, args.value, args.force);
    case 'unset': return await coreUnsetCommand(ctx, args.key, args.force);
    case 'history': return await coreHistoryCommand(ctx);
    case 'prune': return await corePruneCommand(ctx, args.coreId);
    case 'secrets-rekey': return await secretsRekeyCommand(ctx, 'core', args);
    default: throw new Error('unknown core command');
  }
}

/** What this core reads for a key that a row of a core may hold, and where it comes from. */
async function coreView ({ config, db, pc }, key, row, notApplied, platformRows, platformNotApplied) {
  const def = pc.coreKeyDef(key);
  const local = config.getLocal(pc.configPath(key));
  const valid = row != null && def != null && pc.rowLoadable(key, row.value, 'core');
  const why = valid ? notApplied.get(key) ?? null : null;
  const platform = !pc.isCoreKey(key) ? platformRows.get(key) ?? null : null;
  const platformApplied = platform != null && pc.rowLoadable(key, platform.value) && !platformNotApplied.has(key);
  const source = valid && why == null ? 'core-db' : platformApplied ? 'platform-db' : 'local';
  const effective = source === 'core-db' ? row.value : source === 'platform-db' ? platform.value : local;
  return { def, local, valid, notApplied: why, source, effective };
}

async function coreContext ({ config, db, pc }) {
  const coreId = thisCoreId(config);
  return {
    coreId,
    rows: new Map((await pc.listCoreEntries(db, coreId)).map((e) => [e.key, e])),
    notApplied: await pc.notAppliedCoreRows(config, db, coreId),
    platformRows: new Map((await pc.listEntries(db)).map((e) => [e.key, e])),
    platformNotApplied: await pc.notAppliedRows(config, db)
  };
}

async function coreListCommand (ctx) {
  const { pc } = ctx;
  const c = await coreContext(ctx);
  console.log('core ' + c.coreId + ', revision ' + await pc.currentRev(ctx.db));
  for (const key of pc.coreRowKeys()) {
    const row = c.rows.get(key) ?? null;
    const v = await coreView(ctx, key, row, c.notApplied, c.platformRows, c.platformNotApplied);
    const flags = [v.def.appliesAt, pc.isCoreKey(key) ? 'per-core key' : 'platform key, per-core row accepted'].join(', ');
    if (isSecretKey(pc, 'core', key)) {
      // A secret: by fingerprint only.
      let text = key + ' ' + (row != null ? sealedText(pc, row.value) + ', opens here: ' + (opensHere(ctx, 'core', row.value) ? 'yes' : 'no') : '(secret, no row of this core)') +
        '  [' + v.source + ', ' + flags + ']';
      if (v.notApplied != null) text += '  (not applied: ' + v.notApplied.detail + ')';
      console.log(text + '; this core\'s files: ' + localSecretText(ctx, 'core', key));
      continue;
    }
    let line = key + ' = ' + JSON.stringify(v.effective) + '  [' + v.source + ', ' + flags + ']';
    if (row != null && !v.valid) line += '  (the row of this core is refused by the schema)';
    if (v.notApplied != null) line += '  (the row of this core holds ' + JSON.stringify(row.value) + ', not applied: ' + v.notApplied.detail + ')';
    console.log(line);
  }
  for (const [key, row] of c.rows) {
    if (pc.coreKeyDef(key) == null) console.log(key + ' = ' + (pc.isSealed(row.value) ? sealedText(pc, row.value) : JSON.stringify(row.value)) + '  [not a per-core key of this release: ignored here]');
  }
  return 0;
}

async function coreGetCommand (ctx, key) {
  const { pc } = ctx;
  if (!pc.isValidKeyName(key)) throw new pc.UnknownKeyError(key);
  const c = await coreContext(ctx);
  const row = c.rows.get(key) ?? null;
  if (pc.coreKeyDef(key) == null && row == null) throw new pc.UnknownKeyError(key);
  const v = await coreView(ctx, key, row, c.notApplied, c.platformRows, c.platformNotApplied);
  if (isSecretKey(pc, 'core', key) || (row != null && pc.isSealed(row.value))) {
    const local = pc.localSecretView('core', ctx.config, key, pc.localSecretValue(ctx.config, key));
    console.log(JSON.stringify({
      coreId: c.coreId,
      key,
      secret: true,
      source: v.source,
      set: row != null,
      fingerprint: row != null ? pc.secretView(row.value).fingerprint ?? null : null,
      opensHere: row != null ? opensHere(ctx, 'core', row.value) : undefined,
      notApplied: v.notApplied?.detail,
      local: local.set ? local : undefined,
      updatedAt: row?.updatedAt,
      updatedBy: row?.updatedBy
    }, null, 2));
    return 0;
  }
  console.log(JSON.stringify({
    coreId: c.coreId,
    key,
    source: v.source,
    effective: v.effective,
    value: row?.value,
    notApplied: v.notApplied?.detail,
    local: v.local,
    updatedAt: row?.updatedAt,
    updatedBy: row?.updatedBy
  }, null, 2));
  return 0;
}

/**
 * The problems of a value of a row of this core (its cross-check on what this
 * core reads, the hostings of `core.hosting`, a value keeping less long than
 * this core's own for a key marked `lengthenOnlyLocal`), as the API checks it.
 * `platformChanges`: the platform rows written with it (an import), read as written.
 */
async function coreProblems ({ config, db, pc }, key, value, platformChanges = new Map()) {
  const def = pc.isValidKeyName(key) ? pc.coreKeyDef(key) : null;
  if (def == null || pc.valueErrors(key, value, 'core') != null) return [];
  const reader = await pc.readerWith(config, db, platformChanges);
  const problems = await pc.crossCheckProblems(reader, key, value, 'core');
  if (key === 'core.hosting') {
    const { hostingsOf, placeHosting } = require('../components/business/src/admin/scopes.ts');
    if (placeHosting(hostingsOf(reader), value) == null) problems.push('"' + value + '" is not a hosting of the hierarchy (hostings) this core reads');
  }
  if (def.lengthenOnlyLocal === true && def.localCheck != null) {
    const why = def.localCheck(config, value);
    if (why != null) problems.push(why + ' (it would not be loaded here)');
  }
  return problems;
}

async function coreSetCommand (ctx, key, raw, force) {
  const { config, db, pc } = ctx;
  const value = parseValue(raw);
  if (crossCheckRefused((await coreProblems(ctx, key, value)).map((p) => key + ': ' + p), force)) return 1;
  if (refusedUntrailed(config, 'admin.cli.coreConfig.set', force)) return 1;
  const coreId = thisCoreId(config);
  try {
    const { before, rev } = await coreRows().setCoreEntry(db, coreId, key, value, by(config), writeOptions(config));
    await recordCoreAct(config, 'admin.cli.coreConfig.set', { coreId, key }, before?.value ?? null, value);
    log(config, 'core set ' + key);
    console.log(key + ' = ' + JSON.stringify(value) + ' in the row of core ' + coreId + ' (revision ' + rev + '). This core reads it within platform.configPollSeconds' +
      whenAppliedCore(pc, key));
    return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
  } catch (err) {
    if (err instanceof pc.InvalidValueError) {
      console.error('platform-config: ' + err.message + ': ' + err.errors.map((e) => (e.path || '#') + ' ' + (e.message || e.code)).join('; '));
      return 1;
    }
    throw err;
  }
}

function whenAppliedCore (pc, key) {
  const appliesAt = pc.coreKeyDef(key)?.appliesAt;
  if (appliesAt === 'restart') return '; read at boot by the workers: restart them (the portal, or POST /system/admin/core/restart-workers).';
  if (appliesAt === 'host-restart') return '; read at boot by the master process: restart the service on this host.';
  return '.';
}

async function coreUnsetCommand ({ config, db, pc }, key, force) {
  const coreId = thisCoreId(config);
  const hasRow = pc.isValidKeyName(key) && await pc.getCoreEntry(db, coreId, key) != null;
  if (pc.BOOT_REQUIRED_KEYS.includes(key) && hasRow && bootRequiredRefused(pc, key, force)) return 1;
  // Removing a row that does not exist writes nothing: no record, no check.
  if (hasRow && refusedUntrailed(config, 'admin.cli.coreConfig.unset', force)) return 1;
  const { before, rev } = await coreRows().unsetCoreEntry(db, coreId, key, by(config), writeOptions(config));
  uncache(config, 'core', key);
  if (before == null) {
    console.log(key + ' has no row of core ' + coreId + ': nothing to do.');
    return 0;
  }
  // A removal asked with --force says so in its record and its log line (only then).
  // A secret: recorded by its fingerprint, never the sealed value; a secret
  // key whose row holds something else (planted in the store) by its presence only.
  const secret = pc.isSealed(before.value) || isSecretKey(pc, 'core', key);
  await recordCoreAct(config, 'admin.cli.coreConfig.unset', { coreId, key }, secret ? secretShown(pc, before.value) : before.value, null,
    { ...(force ? { force: true } : {}), ...(secret ? { secret: true } : {}) });
  log(config, 'core unset ' + key + (force ? ' --force' : ''));
  console.log(key + ' removed from the rows of core ' + coreId + ' (revision ' + rev + '): this core reads the platform row, else its files, again.');
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

async function coreHistoryCommand ({ config, db }) {
  const entries = await coreRows().listCoreHistory(db, thisCoreId(config));
  if (entries.length === 0) console.log('No change of the rows of this core recorded.');
  for (const h of entries) {
    console.log('revision ' + h.rev + ' at ' + iso(h.at) + ' by ' + h.updatedBy.kind + (h.updatedBy.userId != null ? ' ' + h.updatedBy.userId : '') + ' on ' + h.updatedBy.coreId);
    for (const c of h.changes) console.log('  ' + c.key + ': ' + shownHistoryValue(c.before) + ' -> ' + shownHistoryValue(c.after));
  }
  return 0;
}

/** Removes the rows, restart revision and history of a core that has no core-info row left (never this core). */
async function corePruneCommand ({ config, db, pc }, coreId) {
  if (!pc.isValidCoreId(coreId)) throw new Error('"' + coreId + '" is not a core id');
  if (coreId === thisCoreId(config)) {
    console.error('platform-config: refused: ' + coreId + ' is this core (remove its rows one by one with `core unset`).');
    return 1;
  }
  if (await db.getCoreInfo(coreId) != null) {
    console.error('platform-config: refused: core ' + coreId + ' is still registered in the platform (its core-info row): its rows are written through it.');
    return 1;
  }
  if (refusedUntrailed(config, 'admin.cli.coreConfig.prune', null)) return 1;
  const removed = await coreRows().pruneCore(db, coreId);
  if (removed > 0) {
    await recordCoreAct(config, 'admin.cli.coreConfig.prune', { coreId }, null, null, { removed });
    log(config, 'core prune ' + coreId);
  }
  console.log(removed + ' row(s) of core ' + coreId + ' removed.');
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

/**
 * Before a write whose record goes to this core's platform trail (`act`):
 * refused (true, nothing written) when this process cannot write that record,
 * typically the tool run as root while the server runs as another user, so
 * that no row is written without its record. `force` (the command's --force):
 * the write goes on, said here and again when the record fails; null: the
 * command takes no --force, no way around it.
 */
function refusedUntrailed (config, act, force) {
  let plan;
  try {
    plan = shellTrail().shellTrailPlan(config, act);
  } catch (err) {
    plan = { problem: (err && err.message) || String(err) };
  }
  if (plan?.problem == null) return false;
  if (force === true) {
    writtenUntrailed = true;
    console.error('platform-config: written without its platform-trail record (--force): ' + plan.problem + '.');
    return false;
  }
  console.error('platform-config: refused, nothing written: this write is recorded in the platform trail of this core and this process ' +
    'cannot write it: ' + plan.problem + '. Run this tool as the OS user the server runs as (with docker: docker exec --user <that user> ...)' +
    (force === false ? '; --force writes it without its record.' : '.'));
  return true;
}

/** The platform-trail record of a write of the rows of a core (best-effort: a failure is counted, exit 3). */
async function recordCoreAct (config, act, target, before, after, extra = {}) {
  try {
    const plan = shellTrail().shellTrailPlan(config, act);
    if (plan == null) return;
    if (plan.problem != null) throw new Error(plan.problem);
    await shellTrail().writeShellRecord(plan, 'platform-config-cli', { target, diff: { before, after }, ...extra });
  } catch (err) {
    recordsMissing++;
    console.error('platform-config: the platform-trail record of the write was not written' + untrailedNote() + ': ' + ((err && err.message) || err));
  }
}

/** Said with a record that failed after a write made with --force without it. */
function untrailedNote () {
  return writtenUntrailed ? ' (written anyway: --force)' : '';
}

// ------------------------------------------------------------ secrets

/** The definition of `key` in a family (null: not a key of it). */
function defIn (pc, family, key) {
  if (!pc.isValidKeyName(key)) return null;
  return family === 'core' ? pc.coreKeyDef(key) : pc.keyDef(key);
}

/** Whether `key` is a secret of the family (`KeyDef.secret`). */
function isSecretKey (pc, family, key) {
  return pc.secretOf(defIn(pc, family, key)) != null;
}

/** A `set` / `core set` that takes the secret path: `--secret`, or a secret key (refused there without it). */
function isSecretWrite ({ pc }, family, args) {
  return args.secret || isSecretKey(pc, family, args.key);
}

/** What a record shows of the row of a secret key: the fingerprint of a sealed value, the presence of anything else. */
function secretShown (pc, value) {
  return pc.isSealed(value) ? pc.secretView(value) : { set: true };
}

/** The destination a secret of `key` is sealed for, as this core reads it (not secret): '' when the key is bound to none. */
function sealedForText (pc, family, key, reader) {
  const bound = pc.secretOf(defIn(pc, family, key))?.boundTo ?? [];
  if (bound.length === 0) return '';
  const dest = pc.destinationOf(bound, (p) => reader.get(p));
  // A URL of the files may hold credentials (user-info, a key in its query): printed as its origin and path only.
  const shown = (v) => JSON.stringify(typeof v === 'string' ? urlShown(v) : v);
  return ', sealed for ' + bound.map((k) => k + '=' + shown(dest[k])).join(' ');
}

/** A destination text as printed: a URL as its origin and path (no user-info, query or fragment), anything else as it is. */
function urlShown (v) {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return v;
  try {
    const u = new URL(v);
    return u.origin !== 'null' ? u.origin + u.pathname : u.protocol + '//' + u.host + u.pathname;
  } catch (_e) {
    return v.replace(/\/\/[^/@?#]*@/, '//<credentials>@').replace(/[?#].*$/, '');
  }
}

/** How a sealed value prints (never a value). */
function sealedText (pc, value) {
  const v = pc.secretView(value);
  return '(secret, set' + (v.fingerprint != null ? ', fingerprint ' + v.fingerprint : '') + ')';
}

/** Whether this core holds the key that opens a sealed value of the family. */
function opensHere ({ config, pc }, family, value) {
  // Under the root in effect, or the previous one while a change of root is in progress.
  return pc.isSealed(value) && pc.openingKeys(family, config).some((m) => m.check === value.kc);
}

/** What this core's files give for a secret key, by fingerprint (under the key that sealed `row`, when this core holds it); none for a shipped or empty default. */
function localSecretText ({ config, pc }, family, key, row = null) {
  const local = pc.localSecretValue(config, key);
  const v = pc.localSecretView(family, config, key, local, pc.isSealed(row?.value) ? row.value.kc : undefined);
  if (!v.set) return 'none';
  return 'set' + (v.fingerprint != null ? ' (fingerprint ' + v.fingerprint + ')' : '');
}

/**
 * The value of a secret, from `--value-file` (a file only its owner may read)
 * or stdin (a prompt without echo on a terminal, else the piped text), never
 * an argument. For a key whose value is a text (`services.email.key`) the
 * text as it is, quotes included; for another key JSON when it parses and the
 * key's schema takes it (an object such as `{ "user": ..., "pass": ... }`),
 * else the text. One trailing line break dropped.
 */
async function readSecretValue (pc, family, key, valueFile) {
  let raw;
  if (valueFile != null) {
    const file = path.resolve(process.cwd(), valueFile);
    const st = fs.statSync(file);
    if ((st.mode & 0o044) !== 0) throw new Error('--value-file: ' + valueFile + ' is readable by other users: `chmod 600` it first');
    raw = fs.readFileSync(file, 'utf8');
  } else {
    raw = await readStdinSecret('Value of ' + key + ' (not shown): ');
  }
  raw = raw.replace(/\r?\n$/, '');
  if (raw === '') throw new Error('no value given for ' + key);
  if (defIn(pc, family, key)?.schema?.type === 'string') return raw;
  let parsed;
  try { parsed = JSON.parse(raw); } catch (_e) { parsed = undefined; }
  if (parsed !== undefined && pc.valueErrors(key, parsed, family) == null) return parsed;
  return raw;
}

/** Reads stdin whole (a pipe), or a line typed without echo (a terminal: the prompt on stderr). */
function readStdinSecret (prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      const chunks = [];
      stdin.on('data', (c) => chunks.push(Buffer.from(c)));
      stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      stdin.on('error', reject);
      return;
    }
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    let value = '';
    const done = (fn) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      fn();
    };
    function onData (chunk) {
      for (const c of chunk) {
        if (c === '\r' || c === '\n' || c === '\u0004') return done(() => resolve(value));
        if (c === '\u0003') return done(() => reject(new Error('cancelled')));
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1);
        else value += c;
      }
    }
    stdin.on('data', onData);
  });
}

/**
 * The platform-trail record of a secret write of the platform rows (`before` / `after` as fingerprints; best-effort, exit 3).
 * `extra`: more public fields (the signing keys: the kids and thumbprints before and after; a write forced during a
 * change of the key root).
 */
async function recordPlatformSecretAct (config, act, key, before, after, extra = {}) {
  try {
    const plan = shellTrail().shellTrailPlan(config, act);
    if (plan == null) return;
    if (plan.problem != null) throw new Error(plan.problem);
    await shellTrail().writeShellRecord(plan, 'platform-config-cli', { target: { key }, diff: { before, after }, secret: true, ...extra });
  } catch (err) {
    recordsMissing++;
    console.error('platform-config: the platform-trail record of the write was not written' + untrailedNote() + ': ' + ((err && err.message) || err));
  }
}

/**
 * `set --secret <key>` / `core set --secret <key>`: the value read from stdin
 * or `--value-file` (never an argument), checked (schema, the boot checks of
 * its area unless --force), sealed under this core's key of the family
 * (`auth.keyRoot` for the platform, `core.secretsKey` for this core) with the
 * destination this core reads, written, recorded in this core's platform
 * trail; nothing of the value printed.
 */
async function setSecretCommand (ctx, family, args) {
  const { config, db, pc } = ctx;
  const key = args.key;
  const def = defIn(pc, family, key);
  if (def == null) throw new pc.UnknownKeyError(key);
  const set = family === 'core' ? 'core set' : 'set';
  if (pc.secretOf(def) == null) {
    console.error('platform-config: --secret: ' + key + ' is not a secret key (`' + set + ' ' + key + ' <value>`)');
    return 1;
  }
  if (!args.secret) {
    console.error('platform-config: refused: ' + key + ' is a secret: its value is never given as an argument (the process list, the shell history). ' +
      'Use `' + set + ' --secret ' + key + '` (the value from stdin, or --value-file <file>).');
    return 1;
  }
  if (!pc.configStoreSettings(config).secrets) {
    console.error('platform-config: refused: this core takes no secret from the platform store (platform.configStore.secrets: false): write it through another core.');
    return 1;
  }
  const sealing = pc.sealingKey(family, config);
  if ('problem' in sealing) {
    console.error('platform-config: refused: ' + sealing.problem.message);
    return 1;
  }
  // A platform secret row is sealed under the key root: during a change, the cores still under the other root cannot open it
  // (a row of this core, under core.secretsKey, is not affected).
  const guard = require('../components/business/src/keys/keyRootGuard.ts');
  const duringChange = family === 'platform' && await guard.keyRootChangeDeclared(db);
  if (duringChange && !args.force) {
    console.error('platform-config: refused (' + guard.KEY_ROOT_CHANGE_WRITE_REFUSED_ID + '): ' + guard.keyRootChangeWriteMessage('the secret ' + key, 'repeat with --force'));
    return 1;
  }
  const value = await readSecretValue(pc, family, key, args.valueFile);
  const errors = pc.valueErrors(key, value, family);
  if (errors != null) {
    const paths = pc.secretErrorPaths(def, errors).join(', ');
    console.error('platform-config: refused: the value of ' + key + ' does not match its schema (at ' + paths + '; a secret: the value is not quoted)');
    return 1;
  }
  const problems = family === 'core' ? await coreProblems(ctx, key, value) : await crossCheck(ctx, key, value);
  if (crossCheckRefused(problems.map((p) => key + ': ' + p), args.force)) return 1;
  if (refusedUntrailed(config, family === 'core' ? 'admin.cli.coreConfig.set' : 'admin.cli.platformConfig.set', args.force)) return 1;
  const coreId = thisCoreId(config);
  const reader = await pc.readerWith(config, db);
  const opts = { ...writeOptions(config), seal: pc.writeSealer(family, coreId, config, (p) => reader.get(p)) };
  const done = family === 'core'
    ? await coreRows().setCoreEntry(db, coreId, key, value, by(config), opts)
    : await pc.setEntry(db, key, value, by(config), opts);
  const view = (e) => e == null ? null : pc.secretView(e.value);
  if (family === 'core') await recordCoreAct(config, 'admin.cli.coreConfig.set', { coreId, key }, view(done.before), view(done.after), { secret: true });
  else {
    await recordPlatformSecretAct(config, 'admin.cli.platformConfig.set', key, view(done.before), view(done.after),
      { ...signingKeysRecordOf(config, key, done.before, value), ...(duringChange ? { force: true, keyRootChangeDeclared: true } : {}) });
  }
  log(config, set + ' --secret ' + key + (args.force ? ' --force' : ''));
  if (duringChange) console.error('Warning: ' + key + ' ' + guard.KEY_ROOT_CHANGE_FORCED_WARNING);
  const where = family === 'core' ? 'the row of core ' + coreId : 'the platform store';
  console.log(key + ': set, sealed in ' + where + ' ' + sealedText(pc, done.after.value) + sealedForText(pc, family, key, reader) + ' (revision ' + done.rev + '). ' +
    (family === 'core' ? 'This core reads it' : 'Running cores read it') + ' within platform.configPollSeconds' +
    (family === 'core' ? whenAppliedCore(pc, key) : whenApplied(pc, key)));
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

/**
 * `secrets status`: every secret key of both families on this core: whether a
 * row exists, its fingerprint, whether this core opens it, applies it (or
 * why not: the key, the destination, the switch), and the line of this core's
 * files (by fingerprint). No value.
 */
async function secretsStatusCommand (ctx) {
  const { config, db, pc } = ctx;
  const coreId = thisCoreId(config);
  const ownRows = pc.isValidCoreId(coreId);
  const platformRows = new Map((await pc.listEntries(db)).map((e) => [e.key, e]));
  const platformNotApplied = await pc.notAppliedRows(config, db);
  const coreRowsOf = new Map(ownRows ? (await pc.listCoreEntries(db, coreId)).map((e) => [e.key, e]) : []);
  const coreNotApplied = ownRows ? await pc.notAppliedCoreRows(config, db, coreId) : new Map();
  const settings = pc.configStoreSettings(config);
  console.log('core ' + coreId + ': platform secrets ' + (pc.openingKey('platform', config) != null ? 'can be opened' : 'cannot be opened (no key root)') +
    ', its own secrets ' + (pc.openingKey('core', config) != null ? 'can be opened (core.secretsKey set)' : 'cannot be sealed nor opened (core.secretsKey not set, or shorter than 32 characters)') +
    (settings.secrets ? '' : '; platform.configStore.secrets: false (no secret row applied here)'));
  // Another core holding the same core.secretsKey (a copied configuration file) opens this core's secrets.
  const ownCheck = pc.openingKey('core', config)?.check;
  if (ownCheck != null) {
    const shared = pc.sharedSecretsKeyCores(await db.getAllCoreInfos(), coreId, ownCheck);
    console.log(shared.length === 0
      ? 'core.secretsKey: no other core publishes the same key'
      : 'WARNING core.secretsKey: core(s) ' + shared.join(', ') + ' hold the same key (each opens the other\'s secrets), or a former core whose core-info row is still listed ' +
        '(once that row is removed, `node bin/platform-config.js core prune <coreId>` removes its rows): set a new random value on one of them, restart it, then enter its secrets again');
  }
  const line = (family, key, row, notApplied) => {
    let text = '  ' + key + ': ';
    if (row == null) text += 'no row';
    else if (!pc.isSealed(row.value)) text += 'a row that is not sealed (never applied)';
    else {
      text += 'row ' + sealedText(pc, row.value) + ', opens here: ' + (opensHere(ctx, family, row.value) ? 'yes' : 'no');
      const why = notApplied.get(key);
      text += why == null ? ', applied' : ', not applied (' + why.reason + ': ' + why.detail + ')';
      text += ', updated ' + iso(row.updatedAt) + ' on ' + row.updatedBy.coreId;
    }
    text += '; this core\'s files: ' + localSecretText(ctx, family, key, row);
    return text;
  };
  console.log('platform rows:');
  for (const key of Object.keys(pc.schema()).filter((k) => isSecretKey(pc, 'platform', k)).sort()) {
    console.log(line('platform', key, platformRows.get(key) ?? null, platformNotApplied));
  }
  if (ownRows) {
    console.log('rows of this core (' + coreId + '):');
    for (const key of pc.coreRowKeys().filter((k) => isSecretKey(pc, 'core', k))) {
      console.log(line('core', key, coreRowsOf.get(key) ?? null, coreNotApplied));
    }
  }
  return 0;
}

/** Exit code of a re-key that left a row it could not open. */
const EXIT_REKEY_LEFT = 2;

/**
 * A former key from a file only its owner may read (one trailing line break
 * dropped), never an argument, never printed.
 */
function readKeyFile (option, file) {
  const resolved = path.resolve(process.cwd(), file);
  const st = fs.statSync(resolved);
  if ((st.mode & 0o044) !== 0) throw new Error(option + ': ' + file + ' is readable by other users: `chmod 600` it first');
  const key = fs.readFileSync(resolved, 'utf8').replace(/\r?\n$/, '');
  if (key === '') throw new Error(option + ': ' + file + ' is empty');
  return key;
}

/**
 * `secrets rekey --old-root-file <file>` (the platform rows and the stored
 * telemetry headers, from a former key root to `auth.keyRoot`) and `core
 * secrets rekey --old-key-file <file>` (this core's rows, from a former
 * `core.secretsKey`): each row that opens under the former key is sealed
 * again under the current one (same value, same destination); the rows that
 * already open are skipped; those that open under neither are listed and left
 * (exit 2). `--dry-run` writes nothing. One platform-trail record with the
 * keys and their fingerprints before and after (a fingerprint changes with
 * the key; `rekey: true`). Never a key or a value printed.
 */
async function secretsRekeyCommand (ctx, family, args) {
  const { config, db, pc } = ctx;
  const rekey = require('../components/business/src/platformConfig/rekey.ts');
  const former = family === 'core'
    ? readKeyFile('--old-key-file', args.oldKeyFile)
    : args.fromKeyRootPrevious ? previousRootOf(config) : readKeyFile('--old-root-file', args.oldRootFile);
  if (former == null) {
    console.error('platform-config: refused: --from-key-root-previous: auth.keyRootPrevious is not set in this configuration.');
    return 1;
  }
  // The rows move to the root in effect: a core still under the previous root stops applying them (either form, while a change is declared).
  let lagging = [];
  const form = args.fromKeyRootPrevious ? '--from-key-root-previous' : '--old-root-file';
  if (family === 'platform' && (args.fromKeyRootPrevious || await require('../components/business/src/keys/keyRootGuard.ts').keyRootChangeDeclared(db))) {
    lagging = await coresNotUnderThisRoot(ctx);
    const list = lagging.map((c) => c.id + ' (' + c.runsUnder + ')').join(', ');
    if (lagging.length > 0 && args.dryRun) {
      console.log('Note: core(s) not reporting the root in effect here: ' + list + '; the re-key is refused until they do (or --force).');
    } else if (lagging.length > 0 && !args.force) {
      console.error('platform-config: refused: ' + form + ': core(s) not reporting the root in effect here: ' + list +
        '. Each one would stop applying the platform secrets and the telemetry headers until switched. Switch them first ' +
        '(`node bin/keys.js change-root status`), or pass --force for a core that is gone.');
      return 1;
    } else if (lagging.length > 0) {
      console.error('platform-config: warning: --force: re-keying while core(s) do not report the root in effect here: ' + list + '.');
    }
  }
  // `core secrets rekey` takes no --force: no way around it there.
  if (!args.dryRun && refusedUntrailed(config, family === 'core' ? 'admin.cli.coreConfig.rekey' : 'admin.cli.platformConfig.rekey',
    family === 'core' ? null : args.force)) return 1;
  const opts = { dryRun: args.dryRun, by: by(config) };
  let done;
  try {
    done = family === 'core'
      ? await rekey.rekeyCoreSecretRows(db, config, thisCoreId(config), former, opts)
      : await rekey.rekeyPlatformSecretRows(db, config, former, opts);
  } catch (err) {
    if (err instanceof pc.SecretKeyError) {
      console.error('platform-config: refused: ' + err.problem.message);
      return 1;
    }
    throw err;
  }
  const what = family === 'core' ? 'rows of core ' + thisCoreId(config) : 'platform rows';
  const verb = args.dryRun ? 'would be sealed again' : 'sealed again';
  for (const c of done.changes) console.log('  ' + c.key + ': ' + verb + ' (fingerprint ' + c.before + (c.after != null ? ' -> ' + c.after : '') + ')');
  for (const key of done.unopened) console.log('  ' + key + ': opens under neither key: left as it is (set it again)');
  console.log(what + ': ' + done.resealed + ' ' + verb + ', ' + done.alreadyCurrent + ' already under the current key, ' + done.unopened.length + ' left.');
  if (family === 'platform') {
    const telemetry = {
      resealed: args.dryRun ? 'would be sealed again' : 'sealed again',
      current: 'already under the current key root',
      unopened: 'opens under neither key root: left (set the headers again)',
      none: 'none stored',
      'not-tried': 'not tried (the run stopped before them)',
      failed: 'not sealed again (the write failed)'
    }[done.telemetry];
    console.log('telemetry headers: ' + telemetry + '.');
  }
  // What was sealed again is recorded, also when a failure stopped the run midway.
  if (!args.dryRun && (done.resealed > 0 || done.telemetry === 'resealed')) {
    const record = { rekey: true, keys: done.changes.map((c) => ({ key: c.key, before: { set: true, fingerprint: c.before }, after: { set: true, fingerprint: c.after } })), left: done.unopened };
    if (family === 'platform') record.telemetry = done.telemetry;
    if (lagging.length > 0) {
      record.forced = true;
      record.coresNotUnderRoot = lagging.map((c) => c.id);
    }
    if (done.failed.length > 0) record.failed = done.failed;
    await recordRekey(config, family === 'core' ? 'admin.cli.coreConfig.rekey' : 'admin.cli.platformConfig.rekey', family === 'core' ? { coreId: thisCoreId(config) } : {}, record);
    log(config, (family === 'core' ? 'core secrets rekey' : 'secrets rekey') + ' ' + done.changes.map((c) => c.key).join(','));
    console.log('Restart nothing: the value of each row is the same, and the cores follow at their next poll (platform.configPollSeconds).');
  }
  if (done.failed.length > 0) {
    const failure = done.failure;
    for (const f of done.failed) console.error('platform-config: ' + f.key + ': not sealed again (' + f.error + '): the run stopped there; run it again to go on.');
    if (failure != null && failure.message) console.error('platform-config: ' + failure.message);
    return 1;
  }
  if (done.unopened.length > 0 || done.telemetry === 'unopened') return EXIT_REKEY_LEFT;
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

/**
 * The cores of the platform (their core-info rows, and this core) whose
 * progress row does not report the root this configuration runs under (a
 * change declared: its side; else the root the platform records).
 */
async function coresNotUnderThisRoot ({ config, db }) {
  const own = thisCoreId(config);
  const ids = [...new Set([...(await db.getAllCoreInfos()).map((c) => c?.id).filter((id) => typeof id === 'string' && id !== ''), own])].sort();
  const state = await require('../components/business/src/keys/keyRootGuard.ts').keyRootChangeState(db, config, ids);
  const want = state.status.runsUnder ?? (state.status.state === 'match' ? 'recorded' : null);
  return state.cores.filter((c) => c.listed && c.runsUnder !== want).map((c) => ({ id: c.id, runsUnder: c.runsUnder }));
}

/** `auth.keyRootPrevious` of this configuration (a declared change of root), or null when it is not set. */
function previousRootOf (config) {
  return require('../components/business/src/keys/keyRoot.ts').readKeyRootPrevious(config)?.ikm ?? null;
}

/** The platform-trail record of a re-key (best-effort: a failure is counted, exit 3). */
async function recordRekey (config, act, target, record) {
  try {
    const plan = shellTrail().shellTrailPlan(config, act);
    if (plan == null) return;
    if (plan.problem != null) throw new Error(plan.problem);
    await shellTrail().writeShellRecord(plan, 'platform-config-cli', { target, secret: true, ...record });
  } catch (err) {
    recordsMissing++;
    console.error('platform-config: the platform-trail record of the re-key was not written' + untrailedNote() + ': ' + ((err && err.message) || err));
  }
}

// ------------------------------------------------------------ OpenID Connect signing keys

function signingKeysRow () {
  return require('../components/business/src/platformConfig/signingKeysRow.ts');
}

/**
 * The trail fields of a whole write or a removal of the signing keys' row
 * (`set --secret`, `unset`): the kids and thumbprints before (as this core
 * opens the row) and after (the clear value written, `undefined`: removed).
 * Any other key: none.
 */
function signingKeysRecordOf (config, key, beforeEntry, afterValue) {
  const row = signingKeysRow();
  if (key !== row.SIGNING_KEYS_KEY) return {};
  return { keys: { before: row.rowKeysRecord(config, thisCoreId(config), beforeEntry ?? null), after: afterValue === undefined ? null : row.keysRecord(afterValue) } };
}

/** One stored key as a line: kid, thumbprint, state (never the key). */
function signingKeyLine (k, waits) {
  let state = k.signing ? 'signs' : 'published';
  if (!k.signing && typeof k.signedUntil === 'number') state += ', signed until ' + iso(k.signedUntil) + ' (retirable from ' + iso(k.signedUntil + waits.retireSeconds * 1000) + ')';
  else if (!k.signing && typeof k.createdAt === 'number') state += ' (promotable from ' + iso(k.createdAt + waits.publishSeconds * 1000) + ')';
  return '  ' + k.kid + '  thumbprint ' + (k.thumbprint ?? '?') + '  ' + state;
}

/**
 * `signing-keys status | generate | promote <kid> | retire <kid> | adopt`:
 * the OpenID Connect signing keys of the platform (one sealed row), as the
 * administration API acts on them, from this core's shell (works while the
 * API is down). `adopt` appends this core's file keys (inline, or read from
 * their `privateKeyFile`) to the row; the API never takes a private key.
 * Each act is recorded in this core's platform trail
 * (admin.cli.oauthSigningKeys.<act>); kids and thumbprints only are printed.
 */
async function signingKeysCommand (ctx, args) {
  const { config, db, pc } = ctx;
  const row = signingKeysRow();
  const key = row.SIGNING_KEYS_KEY;
  const coreId = thisCoreId(config);
  const waits = row.signingKeysWaits(config);
  if (args.sub === 'status') return await signingKeysStatusCommand(ctx);
  const settings = pc.configStoreSettings(config);
  if (!settings.secrets) {
    console.error('platform-config: refused: this core takes no secret from the platform store (platform.configStore.secrets: false): act through another core.');
    return 1;
  }
  if (pc.isPinnedLocal(settings, key)) {
    console.error('platform-config: refused: this core takes ' + key + ' from its own files (platform.configStore.localOnly): act through another core.');
    return 1;
  }
  const sealing = pc.sealingKey('platform', config);
  if ('problem' in sealing) {
    console.error('platform-config: refused: ' + sealing.problem.message);
    return 1;
  }
  let files;
  if (args.sub === 'adopt') {
    files = fileSigningKeys(config);
    if (files.length === 0) {
      console.log('nothing to adopt: this core\'s files hold no signing key (oauth.signingKeys).');
      return 0;
    }
  }
  if (refusedUntrailed(config, 'admin.cli.oauthSigningKeys.' + args.sub, args.force)) return 1;
  let done;
  try {
    done = await row.signingKeysAct(db, config, coreId, args.sub, by(config), {
      kid: args.key ?? undefined,
      force: args.force,
      coreInfos: await db.getAllCoreInfos(),
      fingerprint: writeOptions(config).fingerprint,
      files,
      filesCount: row.fileKeysCount(config.getLocal('oauth:signingKeys'))
    });
  } catch (err) {
    if (err instanceof row.SigningKeysNothingToAdoptError) {
      for (const s of err.outcome.skipped) console.log('  ' + s.kid + ': skipped (' + { kid: 'a stored key has this kid', thumbprint: 'stored already under another kid', full: 'the row is full' }[s.why] + ')');
      console.log(err.message + '.');
      return adoptSkippedFull(row, err.outcome) ? EXIT_ADOPT_SKIPPED_FULL : 0;
    }
    if (err instanceof row.SigningKeysKeyRootChangeError) {
      const guard = require('../components/business/src/keys/keyRootGuard.ts');
      console.error('platform-config: refused (' + guard.KEY_ROOT_CHANGE_WRITE_REFUSED_ID + '): ' +
        guard.keyRootChangeWriteMessage('the OpenID Connect signing keys', 'repeat with --force'));
      return 1;
    }
    const known = [row.SigningKeysFullError, row.SigningKeyUnknownError, row.SigningKeyStateError, row.SigningKeyNotPublishedError, row.SigningKeyInUseError,
      row.SigningKeysCoresBehindError, row.SigningKeysFilesNotAdoptedError, pc.SecretKeyError, pc.InvalidValueError];
    const sealed = require('../components/business/src/platformConfig/sealedUpdate.ts');
    if (known.some((c) => err instanceof c) || err instanceof sealed.SealedRowUnreadableError) {
      const force = err instanceof row.SigningKeyNotPublishedError || err instanceof row.SigningKeyInUseError || err instanceof row.SigningKeysCoresBehindError ||
        err instanceof row.SigningKeysFilesNotAdoptedError;
      console.error('platform-config: refused: ' + (err.problem?.message ?? err.message) + (force ? '\n(--force does it anyway, recorded in this core\'s platform trail)' : ''));
      return 1;
    }
    throw err;
  }
  await recordSigningKeysAct(config, 'admin.cli.oauthSigningKeys.' + args.sub, done);
  log(config, 'signing-keys ' + args.sub + (done.kid != null ? ' ' + done.kid : '') + (args.force ? ' --force' : ''));
  if (done.adopt != null) {
    for (const kid of done.adopt.added) console.log('  ' + kid + ': adopted');
    for (const s of done.adopt.skipped) console.log('  ' + s.kid + ': skipped (' + s.why + ')');
  }
  console.log(key + ' (revision ' + done.rev + '), signing key first:');
  for (const k of done.keysAfter) console.log(signingKeyLine(k, waits));
  if (done.keysAfter.length === 0) console.log('  (none: each core uses the keys of its own files again; OpenID Connect is off on a core without any)');
  if (done.forced && done.overridden.length > 0) console.log('forced past: ' + done.overridden.join(', '));
  if (done.keyRootChangeDeclared) console.error('Warning: ' + key + ' ' + require('../components/business/src/keys/keyRootGuard.ts').KEY_ROOT_CHANGE_FORCED_WARNING);
  if (done.keysBefore.length === 0 && done.keysAfter.length > 0) {
    console.log('The first stored signing key turns OpenID Connect on on every core that applies the row (within platform.configPollSeconds).');
  }
  if (args.sub === 'adopt') {
    console.log('Run `signing-keys adopt` on the shell of every core whose files hold signing keys, within ' + row.idTokenTtlOf(config) + ' s (oauth.idTokenTTL) ' +
      'of the first: until its turn, a core signs with the stored first key while the id_tokens it signed itself are no longer published ' +
      '(or pin oauth.signingKeys on it until then). Then rotate (generate, promote, retire the adopted keys) and remove the file lines one release later.');
  }
  if (recordsMissing > 0) return EXIT_RECORD_MISSING;
  return done.adopt != null && adoptSkippedFull(row, done.adopt) ? EXIT_ADOPT_SKIPPED_FULL : 0;
}

/** Exit code of an adopt that left a file key out because the row is full. */
const EXIT_ADOPT_SKIPPED_FULL = 2;

/** Warns for each file key `adopt` left out because the row is full (its id_tokens stop verifying on the other cores once the row applies). */
function adoptSkippedFull (row, outcome) {
  const full = outcome.skipped.filter((s) => s.why === 'full').map((s) => s.kid);
  if (full.length === 0) return false;
  console.error('platform-config: WARNING: the row holds ' + row.SIGNING_KEYS_MAX + ' keys: ' + full.join(', ') + ' of this core\'s files not adopted. ' +
    'Once the row applies, the other cores no longer publish ' + (full.length > 1 ? 'these keys' : 'this key') + ': the id_tokens this core signed with ' +
    (full.length > 1 ? 'them' : 'it') + ' stop verifying there. Retire a stored key that no longer signs, then run `signing-keys adopt` again (exit ' +
    EXIT_ADOPT_SKIPPED_FULL + ').');
  return true;
}

/** This core's file keys (`oauth.signingKeys` of its files), each with its PEM (read from `privateKeyFile` by this shell). */
function fileSigningKeys (config) {
  const local = config.getLocal('oauth:signingKeys');
  if (!Array.isArray(local)) return [];
  return local.map((e, i) => {
    if (e == null || typeof e !== 'object' || typeof e.kid !== 'string') throw new Error('oauth:signingKeys[' + i + '] of this core\'s files has no kid');
    if (typeof e.privateKeyPem === 'string' && e.privateKeyPem !== '') return { kid: e.kid, privateKeyPem: e.privateKeyPem };
    if (typeof e.privateKeyFile === 'string' && e.privateKeyFile !== '') {
      try {
        return { kid: e.kid, privateKeyPem: fs.readFileSync(e.privateKeyFile, 'utf8') };
      } catch (err) {
        throw new Error('oauth:signingKeys[' + i + ']: cannot read privateKeyFile (' + (err.code ?? 'error') + ')');
      }
    }
    throw new Error('oauth:signingKeys[' + i + '] of this core\'s files holds no key');
  });
}

/** `signing-keys status`: the stored keys, this core's use of them, the waits, each core's readiness. No key printed. */
async function signingKeysStatusCommand ({ config, db, pc }) {
  const row = signingKeysRow();
  const key = row.SIGNING_KEYS_KEY;
  const coreId = thisCoreId(config);
  const waits = row.signingKeysWaits(config);
  const stored = await row.storedSigningKeys(db, config, coreId);
  if (stored.row == null) console.log(key + ': no row (each core uses the keys of its own files; OpenID Connect is off on a core without any)');
  else if (stored.keys == null) console.log(key + ': row ' + sealedText(pc, stored.row.value) + ', does not open here (' + stored.notOpened.reason + ': ' + stored.notOpened.detail + ')');
  else {
    console.log(key + ': row ' + sealedText(pc, stored.row.value) + ', updated ' + iso(stored.row.updatedAt) + ' on ' + stored.row.updatedBy.coreId + ', signing key first:');
    for (const k of stored.keys) console.log(signingKeyLine(k, waits));
  }
  if (stored.row != null) {
    const why = (await pc.notAppliedRows(config, db)).get(key);
    console.log('this core (' + coreId + '): ' + (why == null ? 'applies the row' : 'does not apply the row (' + why.reason + ': ' + why.detail + ')'));
  }
  console.log('this core\'s files: ' + row.fileKeysCount(config.getLocal('oauth:signingKeys')) + ' signing key(s)');
  console.log('waits: promote ' + waits.publishSeconds + ' s after generate (the clients\' cache of the JWK Set and two polls), retire ' +
    waits.retireSeconds + ' s after a key stopped signing (oauth.idTokenTTL ' + row.idTokenTtlOf(config) + ' s, two polls and a minute)');
  for (const c of await row.coresReadiness(db, await db.getAllCoreInfos())) {
    console.log('  core ' + c.coreId + ': release ' + (c.release ?? '?') + ', ' + (c.readsRow ? 'reads the row' : 'does NOT read the row (an earlier release)') +
      ', ' + (c.behind ? 'has not loaded the current revision' : 'current'));
  }
  return 0;
}

/** The platform-trail record of a signing-key act: kids, thumbprints, fingerprints of the row (best-effort, exit 3). */
async function recordSigningKeysAct (config, act, done) {
  const side = (entry, keys) => entry == null ? null : { set: true, fingerprint: entry.value?.fp, kids: keys.map((k) => k.kid) };
  try {
    const plan = shellTrail().shellTrailPlan(config, act);
    if (plan == null) return;
    if (plan.problem != null) throw new Error(plan.problem);
    await shellTrail().writeShellRecord(plan, 'platform-config-cli', {
      target: { key: signingKeysRow().SIGNING_KEYS_KEY },
      secret: true,
      action: done.action,
      kid: done.kid,
      thumbprint: done.thumbprint,
      ...(done.forced ? { force: true, overridden: done.overridden } : {}),
      ...(done.keyRootChangeDeclared ? { keyRootChangeDeclared: true } : {}),
      ...(done.adopt != null ? { adopt: done.adopt } : {}),
      rev: done.rev,
      diff: { before: side(done.before, done.keysBefore), after: side(done.after, done.keysAfter) }
    });
  } catch (err) {
    recordsMissing++;
    console.error('platform-config: the platform-trail record of the act was not written' + untrailedNote() + ': ' + ((err && err.message) || err));
  }
}

// ------------------------------------------------------------ helpers

/** JSON when it parses, else the text as a string. */
function parseValue (raw) {
  try {
    return JSON.parse(raw);
  } catch (_e) {
    return raw;
  }
}

function iso (ms) {
  return new Date(ms).toISOString();
}

function shellTrail () {
  return require('../components/api-server/src/methods/helpers/shellActTrail.ts');
}

/** Throws (nothing done) when the record of a shortening should go to the trail and this process cannot write it. */
function refuseUnrecordedShortening (config) {
  let plan;
  try {
    plan = shellTrail().shellTrailPlan(config, ACT_SHORTENED);
  } catch (err) {
    plan = { problem: (err && err.message) || String(err) };
  }
  if (plan?.problem != null) {
    throw new Error('refused, nothing done: a shortening of the erasure ledger\'s retention is recorded in the platform trail of this core and this process cannot write it: ' +
      plan.problem + '. Run this tool as the OS user the server runs as (with docker: docker exec --user <that user> ...).');
  }
}

/** The record of a write that lowered or removed the row (`after` undefined: removed); nothing when it did not shorten. */
async function recordShortening (config, pc, key, before, after) {
  const current = before?.value;
  if (before == null || pc.lengthenOnlyRefusal(key, current, after) == null) return;
  try {
    const plan = shellTrail().shellTrailPlan(config, ACT_SHORTENED);
    if (plan == null) return;
    if (plan.problem != null) throw new Error(plan.problem);
    await shellTrail().writeShellRecord(plan, 'platform-config-cli', {
      target: { key },
      diff: { before: current, after: after === undefined ? null : after },
      shortening: true
    });
  } catch (err) {
    recordsMissing++;
    console.error('platform-config: the platform-trail record of the shortening was not written: ' + ((err && err.message) || err));
  }
}

/**
 * The in-use check of a change of the `hostings` row (`changes`: key to value,
 * undefined: the row removed; nothing to check without `hostings`), as the
 * API runs it: prints its warnings; refused (`{ ok: false }`, the reason
 * printed) when it would leave a core's hosting or an active grant's scope out
 * of the hierarchy, unless `allow` (--allow-orphans), which then needs the
 * platform trail to take its record (throws, nothing done, otherwise).
 * `change`: what to record after the write (null: nothing left out).
 */
async function orphansGate ({ config, db }, changes, allow) {
  if (!changes.has('hostings')) return { ok: true, change: null };
  const { hostingsChange } = require('../components/api-server/src/methods/helpers/hostingsChange.ts');
  const change = await hostingsChange(config, db, changes, String(config.get('core:id') || 'single'));
  for (const w of change.warnings) console.log('Warning: ' + w);
  if (change.message == null) return { ok: true, change: null };
  if (allow !== true) {
    console.error('platform-config: refused, ' + change.message + ORPHANS_HINT);
    return { ok: false, change: null };
  }
  let plan;
  try {
    plan = shellTrail().shellTrailPlan(config, ACT_ORPHANS);
  } catch (err) {
    plan = { problem: (err && err.message) || String(err) };
  }
  if (plan?.problem != null) {
    throw new Error('refused, nothing done: a hierarchy written with --allow-orphans is recorded in the platform trail of this core and this process cannot write it: ' +
      plan.problem + '. Run this tool as the OS user the server runs as (with docker: docker exec --user <that user> ...).');
  }
  console.log('Written with --allow-orphans, although: ' + change.message);
  return { ok: true, change };
}

/** The platform-trail record of a write made with --allow-orphans that left cores or grants out (nothing when none). */
async function recordOrphans (config, change) {
  if (change == null) return;
  try {
    const plan = shellTrail().shellTrailPlan(config, ACT_ORPHANS);
    if (plan == null) return;
    if (plan.problem != null) throw new Error(plan.problem);
    const { inUseData } = require('../components/api-server/src/methods/helpers/hostingsChange.ts');
    const data = inUseData(change.inUse);
    await shellTrail().writeShellRecord(plan, 'platform-config-cli', {
      target: { key: 'hostings' },
      orphans: { cores: data.cores, coresTotal: data.coresTotal, grants: data.grants, grantsTotal: data.grantsTotal }
    });
  } catch (err) {
    recordsMissing++;
    console.error('platform-config: the platform-trail record of --allow-orphans was not written: ' + ((err && err.message) || err));
  }
}

/** One line per write in the tool's log (the row records `updatedBy: cli` too). */
function log (config, act) {
  let osUser = 'unknown';
  try { osUser = require('os').userInfo().username; } catch (_e) { /* no passwd entry in some containers */ }
  require('@pryv/boiler').getLogger('platform-config-cli').info('platform-config-cli ' + act + ' osUser:' + osUser + ' core:' + String(config.get('core:id') || 'single'));
}

function parseArgs (list) {
  const out = {
    command: null,
    sub: null,
    key: null,
    value: null,
    file: null,
    keys: null,
    config: null,
    rev: null,
    coreId: null,
    force: false,
    shortenLedgerRetention: false,
    allowOrphans: false,
    withCoreRows: false,
    secret: false,
    valueFile: null,
    noSecrets: false,
    withSecrets: false,
    oldRootFile: null,
    oldKeyFile: null,
    dryRun: false
  };
  const rest = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const value = () => {
      const v = list[++i];
      if (v == null || v.startsWith('--')) throw new Error(a + ' needs a value');
      return v;
    };
    if (a === '--keys') out.keys = value().split(',').map((s) => s.trim()).filter((s) => s !== '');
    else if (a === '--config') out.config = value();
    else if (a.startsWith('--config=')) out.config = a.slice('--config='.length);
    else if (a === '--force') out.force = true;
    else if (a === '--shorten-ledger-retention') out.shortenLedgerRetention = true;
    else if (a === '--allow-orphans') out.allowOrphans = true;
    else if (a === '--with-core-rows') out.withCoreRows = true;
    else if (a === '--secret') out.secret = true;
    else if (a === '--value-file') out.valueFile = value();
    else if (a === '--no-secrets') out.noSecrets = true;
    else if (a === '--with-secrets') out.withSecrets = true;
    else if (a === '--old-root-file') out.oldRootFile = value();
    else if (a === '--from-key-root-previous') out.fromKeyRootPrevious = true;
    else if (a === '--old-key-file') out.oldKeyFile = value();
    else if (a === '--dry-run') out.dryRun = true;
    else if (a.startsWith('--')) throw new Error('unknown option ' + a);
    else rest.push(a);
  }
  out.command = rest.shift() ?? null;
  const exactly = (n, usage) => { if (rest.length !== n) throw new Error(usage); };
  switch (out.command) {
    case 'list': case 'export': case 'history': case 'files-report': exactly(0, out.command + ' takes no argument'); break;
    case 'revert': exactly(1, 'revert <rev>'); out.rev = rest[0]; break;
    case 'get': case 'unset': exactly(1, out.command + ' <key>'); out.key = rest[0]; break;
    case 'set':
      // A secret is never an argument (the process list, the shell history): read from stdin or --value-file.
      if (out.secret) { exactly(1, 'set --secret <key> (the value from stdin, or --value-file <file>)'); out.key = rest[0]; } else { exactly(2, 'set <key> <value>'); out.key = rest[0]; out.value = rest[1]; }
      break;
    case 'import': exactly(1, 'import <file>'); out.file = rest[0]; break;
    case 'seed': exactly(0, 'seed [--keys a,b] [--with-secrets]'); break;
    case 'secrets': {
      out.sub = rest.shift() ?? null;
      if (out.sub !== 'status' && out.sub !== 'rekey') throw new Error('unknown secrets command ' + JSON.stringify(out.sub) + ' (status, rekey)');
      exactly(0, 'secrets ' + out.sub + ' takes no argument');
      if (out.sub === 'rekey' && (out.oldRootFile == null) === (out.fromKeyRootPrevious !== true)) {
        throw new Error('secrets rekey --old-root-file <file> | --from-key-root-previous [--dry-run] [--force] (one of the two)');
      }
      break;
    }
    case 'cache': {
      out.sub = rest.shift() ?? null;
      if (out.sub !== 'show' && out.sub !== 'clear') throw new Error('unknown cache command ' + JSON.stringify(out.sub) + ' (show, clear)');
      exactly(0, 'cache ' + out.sub + ' takes no argument');
      break;
    }
    case 'core': {
      out.sub = rest.shift() ?? null;
      switch (out.sub) {
        case 'list': case 'history': exactly(0, 'core ' + out.sub + ' takes no argument'); break;
        case 'get': case 'unset': exactly(1, 'core ' + out.sub + ' <key>'); out.key = rest[0]; break;
        case 'set':
          if (out.secret) { exactly(1, 'core set --secret <key> (the value from stdin, or --value-file <file>)'); out.key = rest[0]; } else { exactly(2, 'core set <key> <value>'); out.key = rest[0]; out.value = rest[1]; }
          break;
        case 'prune': exactly(1, 'core prune <coreId>'); out.coreId = rest[0]; break;
        case 'secrets':
          if (rest.shift() !== 'rekey') throw new Error('unknown core secrets command (rekey)');
          exactly(0, 'core secrets rekey --old-key-file <file> [--dry-run]');
          if (out.oldKeyFile == null) throw new Error('core secrets rekey --old-key-file <file> [--dry-run]');
          out.sub = 'secrets-rekey';
          break;
        default: throw new Error('unknown core command ' + JSON.stringify(out.sub) + ' (list, get, set, unset, history, prune, secrets rekey)');
      }
      break;
    }
    case 'signing-keys': {
      out.sub = rest.shift() ?? null;
      switch (out.sub) {
        case 'status': case 'generate': case 'adopt': exactly(0, 'signing-keys ' + out.sub + ' takes no argument'); break;
        case 'promote': case 'retire': exactly(1, 'signing-keys ' + out.sub + ' <kid> [--force]'); out.key = rest[0]; break;
        default: throw new Error('unknown signing-keys command ' + JSON.stringify(out.sub) + ' (status, generate, promote, retire, adopt)');
      }
      break;
    }
    default: throw new Error('unknown command ' + JSON.stringify(out.command));
  }
  const signingKeysAct = out.command === 'signing-keys' && ['generate', 'promote', 'retire', 'adopt'].includes(out.sub);
  if (out.withCoreRows && out.command !== 'import') throw new Error('--with-core-rows goes with import');
  if (out.keys != null && out.command !== 'seed') throw new Error('--keys goes with seed');
  if (out.force && !['set', 'unset', 'import', 'revert'].includes(out.command) && !(out.command === 'core' && (out.sub === 'set' || out.sub === 'unset')) &&
    !(out.command === 'secrets' && out.sub === 'rekey') && !signingKeysAct) {
    throw new Error('--force goes with set, unset, import, revert, core set, core unset, secrets rekey or signing-keys generate / promote / retire / adopt');
  }
  if (out.shortenLedgerRetention && (!['set', 'unset'].includes(out.command) || out.key !== SHORTEN_KEY)) {
    throw new Error('--shorten-ledger-retention goes with set or unset of ' + SHORTEN_KEY + ' only');
  }
  if (out.allowOrphans && !['set', 'unset', 'seed', 'import', 'revert'].includes(out.command)) {
    throw new Error('--allow-orphans goes with set, unset, seed, import or revert');
  }
  const isSet = out.command === 'set' || (out.command === 'core' && out.sub === 'set');
  if (out.secret && !isSet) throw new Error('--secret goes with set or core set');
  if (out.valueFile != null && !out.secret) throw new Error('--value-file goes with set --secret or core set --secret');
  if (out.noSecrets && out.command !== 'export') throw new Error('--no-secrets goes with export');
  if (out.withSecrets && out.command !== 'seed') throw new Error('--with-secrets goes with seed');
  const rekey = (out.command === 'secrets' && out.sub === 'rekey') || (out.command === 'core' && out.sub === 'secrets-rekey');
  if (out.oldRootFile != null && !(out.command === 'secrets' && out.sub === 'rekey')) throw new Error('--old-root-file goes with secrets rekey');
  if (out.fromKeyRootPrevious && !(out.command === 'secrets' && out.sub === 'rekey')) throw new Error('--from-key-root-previous goes with secrets rekey');
  if (out.oldKeyFile != null && !(out.command === 'core' && out.sub === 'secrets-rekey')) throw new Error('--old-key-file goes with core secrets rekey');
  if (out.dryRun && !rekey) throw new Error('--dry-run goes with secrets rekey or core secrets rekey');
  return out;
}

function printUsage (stream) {
  stream.write([
    'Platform-wide configuration held in the platform store, from a core\'s shell (works while the API is down).',
    'A key with no row reads the configuration files and the environment; a row replaces that value on every core.',
    '',
    'Usage:',
    '  node bin/platform-config.js list                every key the store may hold, its value and where it comes from',
    '  node bin/platform-config.js get <key>',
    '  node bin/platform-config.js set <key> <value>   the value as JSON, or a plain string',
    '  node bin/platform-config.js set --secret <key>  a secret (SMS endpoints): the value from stdin (a prompt',
    '                                                without echo, or a pipe) or --value-file <file> (mode 600),',
    '                                                never an argument; sealed under auth.keyRoot (which must be',
    '                                                set), never printed back (a fingerprint instead); refused while',
    '                                                a change of the key root is declared, unless --force',
    '  node bin/platform-config.js secrets status      every secret of the store: set, fingerprint, whether this core',
    '                                                opens and applies it (or why not), this core\'s file line',
    '  node bin/platform-config.js secrets rekey --old-root-file <file> [--dry-run] [--force]',
    '  node bin/platform-config.js secrets rekey --from-key-root-previous [--dry-run] [--force]',
    '                                                after a change of auth.keyRoot: seal again under it the platform',
    '                                                secret rows (and the stored telemetry headers) that open under',
    '                                                the former root read from <file> (mode 600, never an argument),',
    '                                                or from auth.keyRootPrevious; with either, while a change of',
    '                                                root is declared: refused while a core does not report the root',
    '                                                in effect here, --force for a core that is gone, recorded;',
    '                                                rows under neither key are listed and left (exit 2); restart',
    '                                                nothing: the cores follow at their next poll',
    '  node bin/platform-config.js unset <key>         remove the row: the key reads the files again',
    '  node bin/platform-config.js seed [--keys a,b]   copy this core\'s current values where no row exists',
    '  node bin/platform-config.js export              the rows as JSON (rows of keys this release does not',
    '                                                know apart, under otherKeys)',
    '  node bin/platform-config.js import <file>       set every key of an export\'s entries (or of { key: value });',
    '                                                all are checked first, then written one by one: a store',
    '                                                failure part way leaves the keys written so far (both',
    '                                                lists are printed); a platform secret is refused while a',
    '                                                change of the key root is declared, unless --force',
    '  node bin/platform-config.js history             the last changes (100 kept), newest first',
    '  node bin/platform-config.js revert <rev>        write back the values the change of <rev> replaced (refused',
    '                                                when a row changed since, for a sensitive value, so never for',
    '                                                a secret, or when it would lower or remove the erasure',
    '                                                ledger\'s retention)',
    '  node bin/platform-config.js files-report        each key set in this core\'s files, environment or command',
    '                                                line: removable (equal to the default or to the store row',
    '                                                applied here), movable (the store can hold it), or floor',
    '                                                (stays, with the reason); no value printed',
    '  node bin/platform-config.js core list           this core\'s own rows (per-core keys, and the platform keys',
    '                                                that accept a row of a core): value and where it comes from',
    '  node bin/platform-config.js core get <key>',
    '  node bin/platform-config.js core set <key> <value>',
    '                                                a row of this core, over the platform row and the files',
    '  node bin/platform-config.js core set --secret <key>',
    '                                                a secret of this core (SMTP credential, mail service key,',
    '                                                SMS endpoints): as set --secret, sealed under core.secretsKey',
    '  node bin/platform-config.js core unset <key>    remove it: the platform row, else the files, again',
    '  node bin/platform-config.js core history        the last changes of this core\'s rows (100 kept)',
    '  node bin/platform-config.js core prune <coreId> remove the rows, restart revision and history of a core that',
    '                                                left the platform (no core-info row left; never this core)',
    '  node bin/platform-config.js core secrets rekey --old-key-file <file> [--dry-run]',
    '                                                after a change of this core\'s core.secretsKey: seal again',
    '                                                under it this core\'s secret rows that open under the former',
    '                                                key read from <file>; as secrets rekey',
    '  node bin/platform-config.js signing-keys status the OpenID Connect signing keys of the platform (one sealed',
    '                                                row): kid, thumbprint, which signs, the waits, whether each core',
    '                                                reads the row and loaded the current revision; never a key',
    '  node bin/platform-config.js signing-keys generate [--force]',
    '                                                a new RSA-3072 key generated here, published (not signing);',
    '                                                the first key of an empty platform signs at once and turns',
    '                                                OpenID Connect on on every core that applies the row',
    '  node bin/platform-config.js signing-keys promote <kid> [--force]',
    '                                                the key signs (refused until it is published everywhere:',
    '                                                the clients\' cache of the JWK Set, every core current)',
    '  node bin/platform-config.js signing-keys retire <kid> [--force]',
    '                                                remove a key that no longer signs (refused until the',
    '                                                id_tokens it signed expired); the last key only with --force',
    '  node bin/platform-config.js signing-keys adopt [--force]',
    '                                                append this core\'s file keys (inline, or read from their',
    '                                                privateKeyFile) to the stored set, skipping known ones; run',
    '                                                it on every core with file keys within oauth.idTokenTTL',
    '  node bin/platform-config.js cache show          this core\'s boot cache (the store values it applied at its',
    '                                                last load, read by its processes when they start): file,',
    '                                                revision, age, keys and values (works while the store is down;',
    '                                                not checked against the key root: with a root that is not the',
    '                                                platform\'s, the cache reads as not matching its mac; a file',
    '                                                signed under auth.keyRootPrevious, while it is set, is used:',
    '                                                this command does not read the platform row)',
    '  node bin/platform-config.js cache clear         remove it: the processes started next take their files\'',
    '                                                values until the store answers (says which values the boot',
    '                                                checks require that the files do not hold)',
    '',
    'Options:',
    '  --config <file>   a host-config file layered on top (multi-core joiner), as for bin/master.js',
    '  --with-core-rows  import: also write the rows of this core of an export (`cores.<this core>`); the',
    '                    rows of the other cores are written on each of them',
    '  --force           set, import, revert, core set: write a value although the boot checks of its area on this',
    '                    core refuse it (as the API does, they refuse it without this option); unset, core unset,',
    '                    revert: remove the row of a key the boot checks require (service.*, auth.trustedApps,',
    '                    the password-reset and verification pages), refused without it: the cores whose files',
    '                    lack the line lose the value at once; set --secret, import: write a platform secret',
    '                    while a change of the key root is declared (warned, recorded in the platform trail);',
    '                    signing-keys generate, promote, retire: act before the waits (a compromised key);',
    '                    signing-keys generate, promote, retire, adopt: act while a change of the key root is',
    '                    declared; recorded in this core\'s platform trail;',
    '                    a write recorded in this core\'s platform trail (a row of this core, a secret, a',
    '                    re-key, a signing-key act) when this process cannot write that record (another OS',
    '                    user than the server\'s, e.g. root in the container), refused without it: written',
    '                    without its record, exit 3 (run the tool as the server\'s user instead)',
    '  --shorten-ledger-retention',
    '                    set, unset of accountErasure.ledger.retentionDays only: lower or remove its store',
    '                    row, which the store otherwise only lengthens (the API, the portal and --force',
    '                    refuse it). From a core\'s shell only; recorded in this core\'s platform trail',
    '                    (admin.cli.platformConfig.ledgerRetentionShortened); the next pass of the sweep',
    '                    then purges the erasure records past the shorter retention',
    '  --secret          set, core set: the key is a secret, its value read from stdin or --value-file',
    '  --value-file <f>  with --secret: read the value from this file (JSON or text; refused when other users',
    '                    may read it)',
    '  --with-secrets    seed: also seal and copy this core\'s file secrets where no row exists (the platform',
    '                    ones, and this core\'s own; --keys may name them); the API never copies them',
    '  --no-secrets      export: leave the secret rows out (they are exported sealed otherwise, never in clear;',
    '                    import writes a sealed value as it is, refuses a clear one, and needs --force for one',
    '                    this core cannot open)',
    '  --allow-orphans   set, unset, seed, import, revert: write a hostings hierarchy that leaves a core\'s',
    '                    hosting or an active administrator grant\'s scope out of it (the API, the portal',
    '                    and --force refuse it). Recorded in this core\'s platform trail',
    '                    (admin.cli.platformConfig.orphansAllowed)',
    ''
  ].join('\n'));
}
