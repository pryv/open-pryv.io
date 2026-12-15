#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// The audit chain, offline.
//
//   node bin/audit-chain.js verify [--user <id>]... [--chain-since <ISO time>] [--json] [--config <file>]
//
// `verify` opens the audit store of this core's configuration READ-ONLY (it
// creates and changes nothing: no table, no migration, no scrub; on
// PostgreSQL a role holding SELECT on the audit tables suffices; on SQLite
// each file is opened read-only) and checks, per trail, every record of the
// audit chain against its hash, every link, the head, and lists the records
// outside the chain. No server needs to run: a copy of the store and a
// configuration pointing at it suffice.
//
// Exit: 0 nothing found; 1 a failure was found; 2 the run could not complete
// (configuration, a trail that cannot be opened read-only).

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

const USAGE = `Usage: node bin/audit-chain.js verify [options]

Verify the audit chain of this core's audit store, opened read-only.

Options:
  --user <id>             verify this trail only (repeatable; the platform trail is "platform-trail")
  --chain-since <time>    ISO time with its zone (e.g. 2026-12-01T00:00:00Z) from which every process
                          of the core chained its records: any record outside the chain with a
                          later time, or with none, is a failure
  --json                  the report as JSON on stdout
  --config <file>         the configuration file of the core (as for bin/master.js)
  -h, --help              this help

Exit codes: 0 nothing found, 1 a failure was found, 2 the run could not complete.
`;

function parseArgs (argv) {
  const out = { command: null, users: [], chainSince: null, json: false, help: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v == null || v.startsWith('--')) { out.error = `${a}: a value is required`; return null; }
      return v;
    };
    if (a === '-h' || a === '--help') {
      out.help = true;
    } else if (a === '--json') {
      out.json = true;
    } else if (a === '--user') {
      const v = value();
      if (v != null) out.users.push(v);
    } else if (a === '--chain-since') {
      out.chainSince = value();
    } else if (a === '--config') {
      value(); // read by the configuration loader below
    } else if (!a.startsWith('-') && out.command == null) {
      out.command = a;
    } else {
      out.error = out.error ?? `unknown argument: ${a}`;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (args.error != null || args.command !== 'verify') {
  process.stderr.write((args.error ?? (args.command == null ? 'a command is required' : `unknown command: ${args.command}`)) + '\n\n' + USAGE);
  process.exit(2);
}
let chainSinceMs = null;
if (args.chainSince != null) {
  // A time without its zone is read as local time on one host and UTC on another: refused.
  if (!/T.*(Z|[+-]\d{2}(:?\d{2})?)$/i.test(args.chainSince)) {
    process.stderr.write(`--chain-since: give a date and time with its zone (Z or an offset), e.g. 2026-12-01T00:00:00Z: ${args.chainSince}\n`);
    process.exit(2);
  }
  chainSinceMs = Date.parse(args.chainSince);
  if (!Number.isFinite(chainSinceMs)) {
    process.stderr.write(`--chain-since: not a time: ${args.chainSince}\n`);
    process.exit(2);
  }
}

const configFileArg = (() => {
  const i = process.argv.indexOf('--config');
  return i !== -1 && process.argv[i + 1] != null ? process.argv[i + 1] : null;
})();
if (process.argv.includes('--config') &&
    (configFileArg == null || configFileArg.startsWith('-') || !require('fs').existsSync(path.resolve(process.cwd(), configFileArg)))) {
  process.stderr.write(`--config: file not found: ${configFileArg ?? '(missing <file>)'}\n`);
  process.exit(2);
}

require('@pryv/boiler').init({
  appName: 'audit-chain',
  baseFilesDir: path.resolve(__dirname, '../'),
  baseConfigDir: path.resolve(__dirname, '../config/'),
  extraConfigs: [{
    // stdout carries the report: logs go to stderr.
    scope: 'cli-logs-stderr',
    data: { logs: { console: { stderr: true } } }
  }, {
    scope: 'default-paths',
    file: path.resolve(__dirname, '../config/plugins/paths-config.js')
  }, ...(configFileArg != null
    ? [{ scope: 'host-config', file: path.resolve(process.cwd(), configFileArg) }]
    : [])]
});

(async () => {
  let store = null;
  try {
    const { getConfig, getLogger } = require('@pryv/boiler');
    const config = await getConfig();
    // Only the plugin loader: the storages barrel would open the base and
    // platform stores and initialise the audit storage (which writes).
    const pluginLoader = require('../storages/pluginLoader.ts');
    await pluginLoader.init(config);
    const engine = pluginLoader.getEngineFor('auditStorage');
    if (engine == null) throw usageError('no audit storage is configured (storages.audit.engine)');
    if (engine === 'postgresql') require('../storages/engines/postgresql/src/databaseUrl.ts').applyDatabaseUrl(config);
    const mod = pluginLoader.getEngineModule(engine);
    if (typeof mod.openAuditReadOnly !== 'function') throw usageError(`the audit engine "${engine}" cannot open its store read-only: nothing verified`);
    const engineConfig = config.get('storages:engines:' + engine) || {};
    store = mod.openAuditReadOnly({ ...engineConfig, getLogger });

    const { verifyAuditStore, verifyExitCode, formatAuditChainReport } = require('../storages/interfaces/auditStorage/auditChainVerify.ts');
    let userIds = null;
    if (args.users.length > 0) {
      userIds = [...new Set(args.users)];
      const known = new Set(await store.trails());
      const missing = userIds.filter((u) => !known.has(u));
      if (missing.length > 0) throw usageError(`no audit trail in this store for: ${missing.join(', ')}`);
    }
    const report = await verifyAuditStore(store, { userIds, chainSinceMs });
    process.stdout.write(args.json ? JSON.stringify(report, null, 2) + '\n' : formatAuditChainReport(report));
    await closeQuietly(store);
    await exitOnceWritten(verifyExitCode(report));
  } catch (err) {
    await closeQuietly(store);
    // The store (not one trail) could not be opened read-only: a message, not a stack.
    const unreadable = err?.code === 'AUDIT_STORE_UNREADABLE';
    const text = err.isUsage || unreadable ? err.message + (unreadable && err.remedy ? ` (${err.remedy})` : '') : (err.stack || err.message || String(err));
    process.stderr.write('audit-chain: ' + text + '\n');
    await exitOnceWritten(2);
  }
})();

function usageError (message) {
  return Object.assign(new Error(message), { isUsage: true });
}

async function closeQuietly (store) {
  try { if (store != null) await store.close(); } catch (_e) { /* exiting */ }
}
