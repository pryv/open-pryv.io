#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Standalone CLI for schema migrations. Opens the storages barrel directly —
// no HTTP dependency, works with or without master.js running.
//
// Usage:
//   node bin/migrate.js status
//   node bin/migrate.js up
//   node bin/migrate.js up --dry-run
//   node bin/migrate.js up --target 3
//   ... --config config/host-config.yml   # a core that layers a host-config file
//
// See storages/interfaces/migrations/README.md for the model (timestamp
// filenames, integer version counter +1 per migration, forward-only).

const path = require('path');
const yaml = require('js-yaml');

if (process.argv.slice(2).some(a => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

// A core that layers a host-config file (storage settings) on top, as
// `bin/master.js --config` does: load it here too. Boiler silently skips a
// missing file: refuse instead of migrating the wrong storage.
const configFileArg = (() => {
  const i = process.argv.indexOf('--config');
  return i !== -1 && process.argv[i + 1] != null ? process.argv[i + 1] : null;
})();
if (process.argv.includes('--config') &&
    (configFileArg == null || configFileArg.startsWith('-') ||
     !require('fs').existsSync(path.resolve(process.cwd(), configFileArg)))) {
  console.error(`--config: file not found: ${configFileArg ?? '(missing <file>)'}`);
  process.exit(1);
}

require('@pryv/boiler').init({
  appName: 'migrate',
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

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.command == null) {
      printUsage(process.stderr);
      process.exit(1);
    }

    const { getConfig, getLogger } = require('@pryv/boiler');
    const config = await getConfig();
    await require('storages').init(config);
    // Some migrations seal or hash rows with keys derived from the key root:
    // refused when it is not the platform's (read-only: never writes the row).
    await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: require('storages').platformDB, config, tool: 'bin/migrate.js' });
    const { createMigrationRunner } = require('storages/interfaces/migrations/index.ts');
    const runner = await createMigrationRunner({ logger: getLogger('migrate') });

    switch (args.command) {
      case 'status':
        await runStatus(runner);
        break;
      case 'up':
        await runUp(runner, args);
        break;
      default:
        console.error('Unknown command: ' + args.command);
        printUsage(process.stderr);
        process.exit(1);
    }

    process.exit(0);
  } catch (err) {
    console.error('Error:', err.message);
    if (process.env.DEBUG) console.error(err.stack);
    process.exit(1);
  }
})();

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runStatus (runner) {
  const st = await runner.status();
  const out = {
    engines: st.map(s => ({
      id: s.engineId,
      version: s.currentVersion,
      pending: s.pending.map(p => ({ filename: p.filename, targetVersion: p.targetVersion }))
    }))
  };
  process.stdout.write(yaml.dump(out, { lineWidth: 200 }));
}

async function runUp (runner, args) {
  const opts = {};
  if (args.target != null) opts.targetVersion = args.target;
  if (args.dryRun) opts.dryRun = true;

  const applied = await runner.runAll(opts);
  if (applied.length === 0) {
    console.log('No pending migrations.');
  } else {
    const prefix = args.dryRun ? '[dry-run]' : '';
    for (const a of applied) {
      console.log(`${prefix} ${a.engineId}: ${a.filename}  ${a.fromVersion} → ${a.toVersion}${args.dryRun ? '' : `  (${a.durationMs}ms)`}`);
    }
    console.log(`${args.dryRun ? 'Would apply' : 'Applied'} ${applied.length} migration(s).`);
  }
  // The pass the core runs at every start with autoRunOnStart (see bin/master.js).
  if (args.dryRun || args.target != null) return;
  // PostgreSQL audit storage: fill the index of audit records by access, as
  // the start does (also with a SQLite base storage, where no migration does).
  const auditStorage = require('storages').auditStorage;
  if (auditStorage != null && typeof auditStorage.ensureStreamIndex === 'function') {
    const filled = await auditStorage.ensureStreamIndex({ logger: { info: (m) => console.log(m), warn: (m) => console.warn(m) } });
    if (!filled.alreadyComplete) console.log(`Audit stream index: ${filled.rows} audit records read in ${filled.durationMs} ms`);
  }
  const tokensAtRest = require('storages').getTokensAtRest();
  const res = await tokensAtRest.protectTokensAtRest();
  const changed = Object.entries(res).filter(([k, n]) => n > 0 && k !== 'accessesSkipped');
  if (changed.length > 0) console.log(`Access tokens at rest: ${changed.map(([k, n]) => `${k}: ${n}`).join(', ')}`);
  if (res.accessesSkipped > 0) {
    const { unconvertedAccessesMessage } = require('storages/interfaces/_shared/tokenProtection.ts');
    console.warn('WARNING: ' + unconvertedAccessesMessage(res.accessesSkipped));
  }
}

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

function parseArgs (argv) {
  const out = { command: null, dryRun: false, target: null };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--config') i++; // file consumed by boiler at init
    else if (a === '--target') {
      const next = argv[++i];
      if (next == null || !/^\d+$/.test(next)) {
        throw new Error('--target requires a positive integer');
      }
      out.target = parseInt(next, 10);
    } else if (!a.startsWith('--')) {
      positional.push(a);
    } else {
      throw new Error('Unknown flag: ' + a);
    }
  }

  out.command = positional[0] || null;
  return out;
}

function printUsage (stream = process.stderr) {
  stream.write(
`Usage:
  node bin/migrate.js status
  node bin/migrate.js up [--target N] [--dry-run]

Commands:
  status    Print per-engine current version and pending migrations (YAML)
  up        Apply pending migrations across all engines

Flags:
  --target N   (up) stop per-engine when version reaches N
  --dry-run    (up) compute plan without executing
  --config <file>  a host-config file the core layers on top (as
               bin/master.js --config); a missing file is refused
  -h, --help   print this help

See storages/interfaces/migrations/README.md for conventions.
`);
}
