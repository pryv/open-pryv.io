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
//   node bin/platform-config.js unset <key>           # the key reads the files again
//   node bin/platform-config.js seed [--keys a,b]     # copy this core's values where no row exists
//   node bin/platform-config.js export                # JSON of the rows
//   node bin/platform-config.js import <file>         # set every key of an export (or { key: value })
//   node bin/platform-config.js history               # the last changes, newest first
//   node bin/platform-config.js revert <rev>          # write back the values a change replaced
//   node bin/platform-config.js files-report          # what each line of this core's files does now
//
// A key with no row reads the configuration files and the environment, as
// before; a row replaces that value on every core. `set`, `import` and
// `revert` refuse a value the boot checks of its area refuse on this core
// (as the API does), unless `--force`. A key that only lengthens (the erasure
// ledger's retention) refuses a lower value or the removal of its row,
// `--force` or not, as the API does; `set` / `unset` of that key alone with
// `--shorten-ledger-retention` lower or remove it (from a core's shell only:
// the trust of its files), recorded in this core's platform trail. A write of
// the `hostings` hierarchy (set, unset, seed, import, revert) that would
// leave a core's hosting or an active administrator grant's scope out of it
// is refused, as the API does, unless `--allow-orphans` (recorded in this
// core's platform trail).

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

if (args.config != null && !fs.existsSync(path.resolve(process.cwd(), args.config))) {
  console.error(`--config: file not found: ${args.config}`);
  process.exit(2);
}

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
    const storages = require('storages');
    await storages.init(config);
    const ctx = { config, db: storages.platformDB, pc: require('../components/business/src/platformConfig/index.ts') };
    let status;
    switch (args.command) {
      case 'list': status = await listCommand(ctx); break;
      case 'get': status = await getCommand(ctx, args.key); break;
      case 'set': status = await setCommand(ctx, args.key, args.value, args.force, args.shortenLedgerRetention, args.allowOrphans); break;
      case 'unset': status = await unsetCommand(ctx, args.key, args.shortenLedgerRetention, args.allowOrphans); break;
      case 'seed': status = await seedCommand(ctx, args.keys, args.allowOrphans); break;
      case 'export': status = await exportCommand(ctx); break;
      case 'import': status = await importCommand(ctx, args.file, args.force, args.allowOrphans); break;
      case 'history': status = await historyCommand(ctx); break;
      case 'revert': status = await revertCommand(ctx, args.rev, args.force, args.allowOrphans); break;
      case 'files-report': status = await filesReportCommand(ctx); break;
      default: throw new Error('unknown command');
    }
    await exitOnceWritten(status);
  } catch (err) {
    console.error('platform-config: ' + ((err && err.message) || err));
    await exitOnceWritten(1);
  }
})();

// ------------------------------------------------------------ commands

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
  const valid = entry != null && def != null && pc.valueErrors(key, entry.value) == null;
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
    if (pc.keyDef(key) == null) console.log(key + ' = ' + JSON.stringify(entry.value) + '  [not a key of this release: ignored here, a newer core may use it]');
  }
  return 0;
}

async function getCommand (ctx, key) {
  const { config, db, pc } = ctx;
  if (!pc.isValidKeyName(key)) throw new pc.UnknownKeyError(key);
  const entry = await pc.getEntry(db, key);
  if (pc.keyDef(key) == null && entry == null) throw new pc.UnknownKeyError(key);
  const d = describe(ctx, key, entry, await pc.notAppliedRows(config, db));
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
 * value it accepts; [] otherwise (the write itself refuses those).
 */
async function crossCheck (config, pc, key, value) {
  if (!pc.isValidKeyName(key) || pc.keyDef(key) == null || pc.valueErrors(key, value) != null) return [];
  return await pc.crossCheckProblems(config, key, value);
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

async function setCommand ({ config, db, pc }, key, raw, force, shorten, allowOrphans) {
  const value = parseValue(raw);
  if (crossCheckRefused((await crossCheck(config, pc, key, value)).map((p) => key + ': ' + p), force)) return 1;
  if (shorten) refuseUnrecordedShortening(config);
  const orphans = key === 'hostings' && pc.valueErrors(key, value) == null
    ? await orphansGate({ config, db, pc }, new Map([[key, value]]), allowOrphans)
    : { ok: true, change: null };
  if (!orphans.ok) return 1;
  try {
    const { before, rev } = await pc.setEntry(db, key, value, by(config), { ...writeOptions(config), allowShortening: shorten === true });
    if (shorten) await recordShortening(config, pc, key, before, value);
    await recordOrphans(config, orphans.change);
    log(config, 'set ' + key + (shorten ? ' --shorten-ledger-retention' : '') + (orphans.change != null ? ' --allow-orphans' : ''));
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

async function unsetCommand ({ config, db, pc }, key, shorten, allowOrphans) {
  if (shorten) refuseUnrecordedShortening(config);
  // Removing a row that does not exist changes nothing: no check.
  const orphans = pc.isValidKeyName(key) && await pc.getEntry(db, key) != null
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
  if (before == null) {
    console.log(key + ' has no row in the platform store: nothing to do.');
    return 0;
  }
  if (shorten) await recordShortening(config, pc, key, before, undefined);
  await recordOrphans(config, orphans.change);
  log(config, 'unset ' + key + (shorten ? ' --shorten-ledger-retention' : '') + (orphans.change != null ? ' --allow-orphans' : ''));
  console.log(key + ' removed from the platform store (revision ' + rev + '): each core reads its configuration files again.');
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

async function seedCommand ({ config, db, pc }, keys, allowOrphans) {
  // What the seed would write for the hostings hierarchy (where no row is): checked first.
  const seeded = new Map();
  if (keys == null || keys.includes('hostings')) {
    const candidate = pc.keyDef('hostings') != null ? pc.seedCandidate(config, 'hostings') : {};
    if ('value' in candidate && await pc.getEntry(db, 'hostings') == null) seeded.set('hostings', candidate.value);
  }
  const orphans = await orphansGate({ config, db, pc }, seeded, allowOrphans);
  if (!orphans.ok) return 1;
  const out = await pc.seed(config, db, by(config), keys ?? undefined, writeOptions(config));
  for (const key of out.written) console.log('written  ' + key);
  for (const s of out.skipped) console.log('skipped  ' + s.key + ' (' + s.reason + ')');
  if (out.written.includes('hostings')) await recordOrphans(config, orphans.change);
  if (out.written.length > 0) log(config, 'seed ' + out.written.join(','));
  console.log(out.written.length + ' key(s) written (revision ' + out.rev + ').');
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

/** Rows of this release's keys under `entries`; rows of other keys apart, under `otherKeys` (import leaves them out). */
async function exportCommand ({ db, pc }) {
  const entries = {};
  const otherKeys = {};
  for (const e of await pc.listEntries(db)) (pc.keyDef(e.key) != null ? entries : otherKeys)[e.key] = e.value;
  const doc = { rev: await pc.currentRev(db), entries };
  if (Object.keys(otherKeys).length > 0) doc.otherKeys = otherKeys;
  console.log(JSON.stringify(doc, null, 2));
  return 0;
}

/**
 * Sets every key of `entries` (an export's `otherKeys` are not imported).
 * Every key and value is checked before the first write; the keys are then
 * written one by one: if the store fails part way, the keys already written
 * stay, and both lists are printed.
 */
async function importCommand ({ config, db, pc }, file, force, allowOrphans) {
  const doc = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), file), 'utf8'));
  const entries = doc != null && typeof doc.entries === 'object' && doc.entries != null ? doc.entries : doc;
  if (entries == null || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('the file must hold { "entries": { key: value } } or { key: value }');
  if (doc.otherKeys != null) console.log('Not imported (keys this release does not know): ' + Object.keys(doc.otherKeys).join(', '));
  const problems = [];
  const checks = [];
  let shortens = false;
  for (const [key, value] of Object.entries(entries)) {
    if (!pc.isValidKeyName(key) || pc.keyDef(key) == null) { problems.push(key + ': not a key of this release (a row of an older or newer release)'); continue; }
    if (pc.valueErrors(key, value) != null) { problems.push(key + ': value refused by the schema'); continue; }
    const shortening = lengthenOnlyProblem(pc, key, await pc.getEntry(db, key), value);
    if (shortening != null) { problems.push(shortening); shortens = true; continue; }
    for (const p of await crossCheck(config, pc, key, value)) checks.push(key + ': ' + p);
  }
  if (problems.length > 0) {
    console.error('platform-config: nothing imported:\n  ' + problems.join('\n  ') + (shortens ? SHORTEN_ELSEWHERE_HINT : ''));
    return 1;
  }
  if (crossCheckRefused(checks, force)) {
    console.error('platform-config: nothing imported.');
    return 1;
  }
  const orphans = await orphansGate({ config, db, pc }, new Map(Object.keys(entries).includes('hostings') ? [['hostings', entries.hostings]] : []), allowOrphans);
  if (!orphans.ok) {
    console.error('platform-config: nothing imported.');
    return 1;
  }
  const keys = Object.keys(entries);
  const written = [];
  let rev = await pc.currentRev(db);
  try {
    for (const key of keys) {
      rev = (await pc.setEntry(db, key, entries[key], by(config), writeOptions(config))).rev;
      written.push(key);
      if (key === 'hostings') await recordOrphans(config, orphans.change);
    }
  } catch (err) {
    if (written.length > 0) log(config, 'import (partial) ' + written.join(','));
    console.error('platform-config: the import stopped: ' + err.message);
    console.error('  written:     ' + (written.length > 0 ? written.join(', ') : 'none'));
    console.error('  not written: ' + keys.filter((k) => !written.includes(k)).join(', '));
    return 1;
  }
  log(config, 'import ' + keys.join(',') + (orphans.change != null ? ' --allow-orphans' : ''));
  console.log(keys.length + ' key(s) imported (revision ' + rev + ').');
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
  for (const c of entry.changes) {
    const current = await pc.getEntry(db, c.key);
    const why = pc.revertProblem(c, current);
    if (why != null) { problems.push(c.key + ': ' + why); continue; }
    // Reverting a change that lengthened (or created) the row of a key that only lengthens shortens it (or removes it).
    const shortening = lengthenOnlyProblem(pc, c.key, current, c.before == null ? undefined : c.before.value);
    if (shortening != null) { problems.push(shortening); shortens = true; continue; }
    if (c.before != null) for (const p of await crossCheck(config, pc, c.key, c.before.value)) checks.push(c.key + ': ' + p);
  }
  if (problems.length > 0) {
    console.error('platform-config: nothing reverted:\n  ' + problems.join('\n  ') + (shortens ? SHORTEN_ELSEWHERE_HINT : ''));
    return 1;
  }
  if (crossCheckRefused(checks, force)) {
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
    if (reverted.length > 0) log(config, 'revert (partial) ' + rev + ' ' + reverted.join(','));
    console.error('platform-config: the revert stopped: ' + (err instanceof pc.RevisionMovedError ? 'the platform configuration changed meanwhile (now revision ' + err.rev + ')' : err.message));
    console.error('  reverted:     ' + (reverted.length > 0 ? reverted.join(', ') : 'none'));
    console.error('  not reverted: ' + entry.changes.map((c) => c.key).filter((k) => !reverted.includes(k)).join(', '));
    return 1;
  }
  log(config, 'revert ' + rev + ' ' + entry.changes.map((c) => c.key).join(','));
  console.log('revision ' + rev + ' reverted (now revision ' + last + ').');
  return recordsMissing > 0 ? EXIT_RECORD_MISSING : 0;
}

/** What each line of this core's own configuration (files, environment, command line) does now; no value printed. */
async function filesReportCommand ({ config, db, pc }) {
  const { filesReport } = require('../components/business/src/platformConfig/filesReport.ts');
  const { scopesFromStores } = require('../components/business/src/effectiveConfig/snapshot.ts');
  const rows = new Map((await pc.listEntries(db)).map((e) => [e.key, e]));
  const lines = filesReport({ scopes: scopesFromStores(config.store.stores), rows, config, notApplied: await pc.notAppliedRows(config, db) });
  const count = { floor: 0, movable: 0, removable: 0 };
  for (const line of lines) {
    count[line.status]++;
    console.log(line.status.padEnd(10) + line.key + '  [' + line.layers.join(', ') + ']  ' + line.reason);
  }
  console.log(lines.length + ' key(s) set in this core\'s files, environment or command line: ' +
    count.removable + ' removable, ' + count.movable + ' movable to the platform store, ' + count.floor + ' staying.');
  return 0;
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
  const out = { command: null, key: null, value: null, file: null, keys: null, config: null, rev: null, force: false, shortenLedgerRetention: false, allowOrphans: false };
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
    else if (a === '--force') out.force = true;
    else if (a === '--shorten-ledger-retention') out.shortenLedgerRetention = true;
    else if (a === '--allow-orphans') out.allowOrphans = true;
    else if (a.startsWith('--')) throw new Error('unknown option ' + a);
    else rest.push(a);
  }
  out.command = rest.shift() ?? null;
  const exactly = (n, usage) => { if (rest.length !== n) throw new Error(usage); };
  switch (out.command) {
    case 'list': case 'export': case 'history': case 'files-report': exactly(0, out.command + ' takes no argument'); break;
    case 'revert': exactly(1, 'revert <rev>'); out.rev = rest[0]; break;
    case 'get': case 'unset': exactly(1, out.command + ' <key>'); out.key = rest[0]; break;
    case 'set': exactly(2, 'set <key> <value>'); out.key = rest[0]; out.value = rest[1]; break;
    case 'import': exactly(1, 'import <file>'); out.file = rest[0]; break;
    case 'seed': exactly(0, 'seed [--keys a,b]'); break;
    default: throw new Error('unknown command ' + JSON.stringify(out.command));
  }
  if (out.keys != null && out.command !== 'seed') throw new Error('--keys goes with seed');
  if (out.force && !['set', 'import', 'revert'].includes(out.command)) throw new Error('--force goes with set, import or revert');
  if (out.shortenLedgerRetention && (!['set', 'unset'].includes(out.command) || out.key !== SHORTEN_KEY)) {
    throw new Error('--shorten-ledger-retention goes with set or unset of ' + SHORTEN_KEY + ' only');
  }
  if (out.allowOrphans && !['set', 'unset', 'seed', 'import', 'revert'].includes(out.command)) {
    throw new Error('--allow-orphans goes with set, unset, seed, import or revert');
  }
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
    '  node bin/platform-config.js unset <key>         remove the row: the key reads the files again',
    '  node bin/platform-config.js seed [--keys a,b]   copy this core\'s current values where no row exists',
    '  node bin/platform-config.js export              the rows as JSON (rows of keys this release does not',
    '                                                know apart, under otherKeys)',
    '  node bin/platform-config.js import <file>       set every key of an export\'s entries (or of { key: value });',
    '                                                all are checked first, then written one by one: a store',
    '                                                failure part way leaves the keys written so far (both',
    '                                                lists are printed)',
    '  node bin/platform-config.js history             the last changes (100 kept), newest first',
    '  node bin/platform-config.js revert <rev>        write back the values the change of <rev> replaced (refused',
    '                                                when a row changed since, for a sensitive value, or when it',
    '                                                would lower or remove the erasure ledger\'s retention)',
    '  node bin/platform-config.js files-report        each key set in this core\'s files, environment or command',
    '                                                line: removable (equal to the default or to the store row',
    '                                                applied here), movable (the store can hold it), or floor',
    '                                                (stays, with the reason); no value printed',
    '',
    'Options:',
    '  --config <file>   a host-config file layered on top (multi-core joiner), as for bin/master.js',
    '  --force           set, import, revert: write a value although the boot checks of its area on this',
    '                    core refuse it (as the API does, they refuse it without this option)',
    '  --shorten-ledger-retention',
    '                    set, unset of accountErasure.ledger.retentionDays only: lower or remove its store',
    '                    row, which the store otherwise only lengthens (the API, the portal and --force',
    '                    refuse it). From a core\'s shell only; recorded in this core\'s platform trail',
    '                    (admin.cli.platformConfig.ledgerRetentionShortened); the next pass of the sweep',
    '                    then purges the erasure records past the shorter retention',
    '  --allow-orphans   set, unset, seed, import, revert: write a hostings hierarchy that leaves a core\'s',
    '                    hosting or an active administrator grant\'s scope out of it (the API, the portal',
    '                    and --force refuse it). Recorded in this core\'s platform trail',
    '                    (admin.cli.platformConfig.orphansAllowed)',
    ''
  ].join('\n'));
}
