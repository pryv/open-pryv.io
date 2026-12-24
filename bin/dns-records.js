#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// CLI for managing persistent DNS records directly in PlatformDB (rqlite).
// Works whether the master process is running or not: the running DnsServer
// picks up changes on its next periodic refresh (default 30 s). Each write or
// removal leaves a record in this core's platform trail (`admin.cli.dnsRecords.*`);
// run it as the server's OS user, or a write is refused before it is done.
//
// Usage:
//   node bin/dns-records.js list
//   node bin/dns-records.js load records.yaml [--dry-run] [--replace [--replace-apex]] [--force]
//   node bin/dns-records.js delete <subdomain> [--dry-run]
//   node bin/dns-records.js export [file]
//
// YAML file format:
//   records:
//     - subdomain: _acme-challenge
//       records:
//         txt: ["validation-token"]
//     - subdomain: www
//       records:
//         a: ["1.2.3.4"]

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');
const fs = require('fs');
const yaml = require('js-yaml');
const { validateDnsRecord, APEX } = require('../components/dns-server/src/recordValidation.ts');

// Handle --help before boiler init (boiler's yargs swallows --help otherwise).
if (process.argv.slice(2).some(a => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

// Boiler also reads `--config <file>` and the environment's `config`: a
// missing file is refused instead of silently skipped.
require('../components/utils/src/configFileFlag.ts').checkConfigFileOrExit(process.argv.slice(2));

require('@pryv/boiler').init({
  appName: 'dns-records',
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
  }]
});

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.command == null) {
      printUsage(process.stderr);
      await exitOnceWritten(1);
    }

    const platform = await initPlatform();

    switch (args.command) {
      case 'list':
        await runList(platform);
        break;
      case 'load':
        await runLoad(platform, args);
        break;
      case 'delete':
        await runDelete(platform, args);
        break;
      case 'export':
        await runExport(platform, args);
        break;
      default:
        console.error('Unknown command: ' + args.command);
        printUsage(process.stderr);
        await exitOnceWritten(1);
    }

    if (recordsMissing > 0) {
      console.error(`dns-records: done, but ${recordsMissing} platform-trail record(s) could not be written (see above).`);
      await exitOnceWritten(EXIT_RECORD_MISSING);
    }
    await exitOnceWritten(0);
  } catch (err) {
    console.error('Error:', err.message);
    if (process.env.DEBUG) console.error(err.stack);
    await exitOnceWritten(1);
  }
})();

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

let config = null;

async function initPlatform () {
  const { getConfig } = require('@pryv/boiler');
  config = await getConfig();
  await require('storages').init(config);
  const { getPlatform } = require('platform');
  return await getPlatform();
}

// ---------------------------------------------------------------------------
// Platform trail
// ---------------------------------------------------------------------------

// Each write or removal of a row (the bare domain's "@" included) leaves one
// record in this core's platform trail, as the administration routes do
// (audit/src/apiMethods/adminOps.ts): subject `{ via: 'cli', osUser }`, the
// name, the record kinds (for "@" its values before and after, public DNS
// data), and `force` on a write done with --force. A write or removal whose
// record this process cannot write there is refused before anything is done.
const ACT_SET = 'admin.cli.dnsRecords.set';
const ACT_DELETE = 'admin.cli.dnsRecords.delete';

function shellTrail () {
  return require('../components/api-server/src/methods/helpers/shellActTrail.ts');
}

/** Throws (nothing done) when the record of one of `methodIds` should go to the trail and cannot. */
function refuseUnrecorded (methodIds) {
  for (const methodId of methodIds) {
    let plan;
    try {
      plan = shellTrail().shellTrailPlan(config, methodId);
    } catch (err) {
      plan = { problem: (err && err.message) || String(err) };
    }
    if (plan?.problem != null) {
      throw new Error('refused, nothing done: this act is recorded in the platform trail of this core and this process cannot write it: ' +
        plan.problem + '. Run this tool as the OS user the server runs as (with docker: docker exec --user <that user> ...).');
    }
  }
}

// Exit status when every act was done but the record of one or more could
// not be written to the trail (it became unwritable during the run).
const EXIT_RECORD_MISSING = 3;
let recordsMissing = 0;

/** The record of one act done: `diff` as the administration routes record it. */
async function recordAct (methodId, subdomain, diff) {
  try {
    const plan = shellTrail().shellTrailPlan(config, methodId);
    if (plan == null) return;
    if (plan.problem != null) throw new Error(plan.problem);
    const record = { target: { subdomain: subdomain.slice(0, 256) } };
    if (diff != null && Object.keys(diff).length > 0) record.diff = diff;
    await shellTrail().writeShellRecord(plan, 'dns-records-cli', record);
  } catch (err) {
    recordsMissing++;
    console.error(`dns-records: the platform-trail record of the act on '${subdomain}' was not written: ` + ((err && err.message) || err));
  }
}

/** The audit diff of a write: "@" with its values before and after, another name its record kinds (and `adopted` for a static entry moved to the store). */
function writeDiff (subdomain, records, before, force, adopted = false) {
  const { dnsWriteDiff } = require('../components/api-server/src/methods/helpers/dnsRecords.ts');
  const diff = dnsWriteDiff({ subdomain, records: withoutStamp(subdomain, records), before: before ?? null, acknowledged: [], adopted });
  if (force) diff.force = true;
  return diff;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runList (platform) {
  const rows = await platform.getAllDnsRecords();
  if (rows.length === 0) {
    console.log('(no persistent DNS records)');
    return;
  }
  const doc = { records: rows.map(({ subdomain, records }) => ({ subdomain, records })) };
  process.stdout.write(yaml.dump(doc, { lineWidth: 200 }));
}

async function runLoad (platform, args) {
  if (!args.file) throw new Error('load: file argument is required');
  if (!fs.existsSync(args.file)) throw new Error('File not found: ' + args.file);

  const raw = fs.readFileSync(args.file, 'utf8');
  const doc = yaml.load(raw);
  if (!doc || !Array.isArray(doc.records)) {
    throw new Error("File must contain a top-level 'records:' list");
  }

  const incoming = new Map();
  for (const [i, entry] of doc.records.entries()) {
    if (!entry || typeof entry.subdomain !== 'string') {
      throw new Error(`records[${i}]: 'subdomain' is required and must be a string`);
    }
    if (!entry.records || typeof entry.records !== 'object') {
      throw new Error(`records[${i}]: 'records' is required and must be an object`);
    }
    const problems = validateDnsRecord(entry.subdomain, entry.records);
    if (problems.length > 0) {
      throw new Error(`records[${i}] ('${entry.subdomain}'): ${problems[0]}`);
    }
    incoming.set(entry.subdomain, entry.records);
  }

  const existing = await platform.getAllDnsRecords();
  const existingBySubdomain = new Map(existing.map(r => [r.subdomain, r.records]));

  let added = 0;
  let updated = 0;
  let unchanged = 0;
  let removed = 0;
  const plan = [];

  // --replace keeps the bare domain's row when the file has none (a file
  // exported before the row existed would otherwise give every core's MX,
  // CAA... back to its files): --replace-apex removes it too.
  if (args.replaceApex && !args.replace) throw new Error('load: --replace-apex goes with --replace');
  let apexKept = false;
  if (args.replace) {
    for (const { subdomain } of existing) {
      if (incoming.has(subdomain)) continue;
      if (subdomain === APEX && !args.replaceApex) {
        apexKept = true;
        continue;
      }
      plan.push(['delete', subdomain, null]);
      removed++;
    }
  }

  for (const [subdomain, records] of incoming) {
    const prev = existingBySubdomain.get(subdomain);
    if (prev == null) {
      // a new name an account holds would take that account's host (no account holds `@`)
      if (subdomain !== APEX && await platform.isNameHeldByAccount(subdomain)) {
        throw new Error(`'${subdomain}': an account holds this name; a record under it would take that account's host`);
      }
      plan.push(['put', subdomain, records]);
      added++;
    } else if (JSON.stringify(withoutStamp(subdomain, prev)) === JSON.stringify(withoutStamp(subdomain, records))) {
      unchanged++;
    } else {
      plan.push(['put', subdomain, records]);
      updated++;
    }
  }

  console.log(`Plan: +${added} added, ~${updated} updated, =${unchanged} unchanged, -${removed} removed`);
  if (apexKept) console.log(`Kept "${APEX}" (the bare domain's records): not in the file; --replace-apex removes it too.`);
  // A dry run reports the refusal as a warning.
  await refuseWhileCoresNotReady(platform, plan.filter(([op]) => op === 'put').map(([, subdomain, records]) => [subdomain, records]),
    { force: args.force || args.dryRun });

  const acts = [...new Set(plan.map(([op]) => (op === 'put' ? ACT_SET : ACT_DELETE)))];
  if (args.dryRun) {
    for (const [op, subdomain] of plan) {
      console.log(`  ${op === 'put' ? 'PUT   ' : 'DELETE'} ${subdomain}`);
    }
    for (const [op, subdomain, records] of plan) if (subdomain === APEX) console.log(apexLine(op, existingBySubdomain.get(APEX), records, true));
    // The real run would be refused: said here as a warning.
    try {
      refuseUnrecorded(acts);
    } catch (err) {
      console.error('Warning: the real run would be ' + err.message);
    }
    console.log('(dry-run: no changes written)');
    return;
  }

  refuseUnrecorded(acts);
  // A new row under a static entry of a core's files moves it to the store: recorded as the routes record it.
  if (plan.some(([op, subdomain]) => op === 'put' && subdomain !== APEX && !existingBySubdomain.has(subdomain))) {
    await platform.refreshPlatformNames();
  }
  for (const [op, subdomain, records] of plan) {
    const before = existingBySubdomain.get(subdomain);
    if (op === 'put') {
      const adopted = before == null && subdomain !== APEX && platform.isStaticEntryName(subdomain);
      // The bare domain's row carries the time of its last write (the SOA serial); a file's own value is not kept.
      await platform.setDnsRecord(subdomain, subdomain === APEX ? { ...withoutStamp(APEX, records), updatedAt: Date.now() } : records);
      await recordAct(ACT_SET, subdomain, writeDiff(subdomain, records, before, args.force, adopted));
    } else {
      await platform.deleteDnsRecord(subdomain);
      await recordAct(ACT_DELETE, subdomain, subdomain === APEX ? { before: before ?? null, after: null } : null);
    }
    if (subdomain === APEX) console.log(apexLine(op, existingBySubdomain.get(APEX), records, false));
  }
  console.log('Done.');
}

/**
 * The line printed for a write or removal of the bare domain's row: the one
 * place where the mail and the certificate authorities of every name change,
 * so the act is named with its values before and after.
 */
function apexLine (op, before, after, dryRun) {
  const show = (r) => (r == null ? 'none' : JSON.stringify(withoutStamp(APEX, r)));
  const verb = op === 'put' ? (dryRun ? 'Would write' : 'Wrote') : (dryRun ? 'Would delete' : 'Deleted');
  const tail = op === 'put'
    ? 'it replaces dns.records.root type by type on every core'
    : 'every core serves its dns.records.root (and the generated NS / SOA) again';
  return `${verb} "${APEX}" (the bare domain): ${show(before)} -> ${op === 'put' ? show(after) : 'none'}; ${tail}, ` +
    'within the next refresh (30 s at most).';
}

/** The records without the server-set time of the bare domain's row, to compare them. */
function withoutStamp (subdomain, records) {
  if (subdomain !== APEX || records == null) return records;
  const rest = { ...records };
  delete rest.updatedAt;
  return rest;
}

/**
 * A core of an earlier release (its core-info row has no `release`) drops the
 * bare domain's row and any row holding `mx` or `caa`: the name would stop
 * resolving there. Refused unless --force.
 */
async function refuseWhileCoresNotReady (platform, puts, args) {
  const uses = puts.filter(([subdomain, records]) => subdomain === APEX || records.mx != null || records.caa != null);
  if (uses.length === 0) return;
  const notReady = (await platform.getAllCoreInfos())
    .filter((c) => c != null && typeof c.id === 'string' && (typeof c.release !== 'string' || c.release === ''))
    .map((c) => c.id)
    .sort();
  if (notReady.length === 0) return;
  const message = `these cores have not registered a release since the upgrade (a core of an earlier release drops the bare domain's record and any record holding mx or caa): ${notReady.join(', ')}`;
  if (!args.force) {
    throw new Error(message + ' (names: ' + uses.map(([s]) => s).join(', ') + '). Upgrade them or start them once on this release; ' +
      'for a core that never joined or no longer exists, repeat with --force.');
  }
  console.error('Warning: ' + message + '.');
}

async function runDelete (platform, args) {
  if (!args.subdomain) throw new Error('delete: subdomain argument is required');
  const existing = await platform.getDnsRecord(args.subdomain);
  if (existing == null) {
    console.error(`No record for subdomain '${args.subdomain}'`);
    await exitOnceWritten(2);
  }
  if (args.dryRun) {
    if (args.subdomain === APEX) console.log(apexLine('delete', existing, null, true));
    else console.log(`Would delete '${args.subdomain}': ${JSON.stringify(existing)}`);
    // The real run would be refused: said here as a warning.
    try {
      refuseUnrecorded([ACT_DELETE]);
    } catch (err) {
      console.error('Warning: the real run would be ' + err.message);
    }
    console.log('(dry-run: no changes written)');
    return;
  }
  refuseUnrecorded([ACT_DELETE]);
  await platform.deleteDnsRecord(args.subdomain);
  await recordAct(ACT_DELETE, args.subdomain, args.subdomain === APEX ? { before: existing, after: null } : null);
  if (args.subdomain === APEX) console.log(apexLine('delete', existing, null, false));
  else console.log(`Deleted '${args.subdomain}'.`);
}

async function runExport (platform, args) {
  const rows = await platform.getAllDnsRecords();
  const doc = { records: rows.map(({ subdomain, records }) => ({ subdomain, records })) };
  const out = yaml.dump(doc, { lineWidth: 200 });
  if (args.file) {
    fs.writeFileSync(args.file, out, 'utf8');
    console.log(`Exported ${rows.length} record(s) to ${args.file}`);
  } else {
    process.stdout.write(out);
  }
}

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

function parseArgs (argv) {
  const out = { command: null, dryRun: false, replace: false, replaceApex: false, force: false, help: false };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--replace') out.replace = true;
    else if (a === '--replace-apex') out.replaceApex = true;
    else if (a === '--force') out.force = true;
    else positional.push(a);
  }

  out.command = positional[0] || null;
  switch (out.command) {
    case 'load':
    case 'export':
      out.file = positional[1] || null;
      break;
    case 'delete':
      out.subdomain = positional[1] || null;
      break;
  }
  // A flag the command does not use is refused, never ignored (a "--dry-run" that wrote would be the worst case).
  const used = { load: ['dryRun', 'replace', 'replaceApex', 'force'], delete: ['dryRun'] }[out.command] ?? [];
  const flagNames = { dryRun: '--dry-run', replace: '--replace', replaceApex: '--replace-apex', force: '--force' };
  const unused = Object.keys(flagNames).filter((k) => out[k] && !used.includes(k)).map((k) => flagNames[k]);
  if (out.command != null && unused.length > 0) {
    throw new Error(`${unused.join(', ')} does not go with '${out.command}' (see --help)`);
  }
  return out;
}

function printUsage (stream = process.stderr) {
  stream.write(
`Usage:
  node bin/dns-records.js list
  node bin/dns-records.js load <file> [--dry-run] [--replace [--replace-apex]] [--force]
  node bin/dns-records.js delete <subdomain> [--dry-run]
  node bin/dns-records.js export [file]

Flags:
  --dry-run       (load, delete) show what would change, don't write
  --replace       (load) delete persisted records not present in the file,
                  except the bare domain's row "@" (kept when the file has
                  none: a file exported before it existed must not remove it)
  --replace-apex  (load, with --replace) delete "@" too when the file has none
  --force         (load) write the bare domain's row, mx or caa although a
                  core-info row without a release is listed (a core of an
                  earlier release drops them; a core that never started on
                  this release or no longer exists also has no release)
  -h, --help      print this help
  A flag given to a command that does not use it is refused.

The bare domain:
  The subdomain "@" holds the bare domain's records: a, aaaa, txt, mx, caa,
  ns (host names) and soa (admin, refresh, retry, expiration, minimum). A
  type it carries replaces dns.records.root of every core's files; NS and
  SOA are otherwise generated from the cores running a DNS server.
  A write or removal of "@" prints its values before and after.
  "delete @" gives the files (and the generated NS / SOA) back: each core's
  DNS server reads the change at its next refresh (30 s at most).
  "export" holds the whole zone the platform does not generate.

Audit:
  Each write or removal leaves a record in this core's platform trail
  (admin.cli.dnsRecords.set / .delete): the name, the record kinds, for "@"
  its values before and after, "adopted" when a new row takes a name of a
  core's dns.staticEntries, and --force when used. Run the tool as the OS
  user the server runs as: a write whose record cannot be written is
  refused before anything is done (a dry run warns that it would be).
  Exit status 3: every change was written but a record could not be (the
  trail became unwritable during the run; the messages name the acts).

Coexistence with master.js dns-active bootstrap:
  master.js writes "A core.<domain>" (via this same PlatformDB path) from
  dns.publicIp on boot when it is missing. Anything loaded via this CLI is
  left in place, including a custom "core" A entry.

YAML file format:
  records:
    - subdomain: "@"
      records:
        mx: [{ priority: 10, exchange: mail.example.net }]
        caa: [{ flags: 0, tag: issue, value: letsencrypt.org }]
    - subdomain: _acme-challenge
      records:
        txt: ["token"]
    - subdomain: www
      records:
        a: ["1.2.3.4"]
`);
}
