#!/usr/bin/env node

// NOTE: run `new-core` as the SAME user that runs bin/master.js, not as
// root. The token store defaults to `/var/lib/pryv/bootstrap-tokens.json`
// and the CA dir to `/etc/pryv/ca`: the server reads both when a new core
// joins (its join route uses the token and signs the node certificate). Run
// as root, `new-core` and `init-ca-holder` hand the CA directory to the owner
// of the token store's directory, as the token store does with its file; a
// CA the server cannot read answers the joining core "HTTP 503
// ca-unavailable". If the default paths aren't writable by the master user,
// set `cluster.ca.path` and `cluster.tokens.path` in override-config.yml to
// locations under its $HOME.

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// CLI for the cluster: bootstrap bundles for new cores joining a Pryv.io
// cluster, node certificates, removal of a core. Runs on the core that holds
// the cluster CA private key (the CA holder), except `request-cert` and
// `applied-index`, run on the core they are for.
//
// Usage:
//   node bin/bootstrap.js new-core --id <coreId> --ip <ip>
//                                  [--url <url>] [--hosting <h>]
//                                  [--out <path>] [--token-ttl <ms>]
//                                  [--ca-dir <path>] [--tokens-path <path>]
//                                  [--replace] [--keep-accounts]
//                                  [--allow-unseeded-store]
//   node bin/bootstrap.js init-ca-holder [--ca-dir <path>] [--tls-dir <path>]
//                                        [--no-write-config]
//   node bin/bootstrap.js reissue-cert <coreId> [--out <path>]
//                                               [--ca-dir <path>] [--tokens-path <path>]
//   node bin/bootstrap.js request-cert --token-file <path> [--trust-system-ca]
//   node bin/bootstrap.js list-tokens [--tokens-path <path>]
//   node bin/bootstrap.js revoke-token <coreId> [--ip <ip>]
//                                               [--tokens-path <path>]
//   node bin/bootstrap.js remove-core <coreId> [--ip <ip>] [--force]
//                                              [--ca-dir <path>] [--tokens-path <path>]
//   node bin/bootstrap.js promote-core <coreId> [--target-applied-index <n>]
//                                               [--force]
//   node bin/bootstrap.js applied-index
//
// Every command takes the core's configuration file as bin/master.js does:
// --config <file> (or --config=<file>).
//
// All orchestration lives in business/src/bootstrap/cliOps.ts: this file
// only handles argv parsing, config loading and operator-facing output.

const path = require('node:path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

if (process.argv.slice(2).some(a => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

// Boiler also reads `--config <file>` and the environment's `config`: a
// missing file is refused instead of silently skipped.
require('../components/utils/src/configFileFlag.ts').checkConfigFileOrExit(process.argv.slice(2));

require('@pryv/boiler').init({
  appName: 'bootstrap',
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

    switch (args.command) {
      case 'new-core': await runNewCore(args); break;
      case 'reissue-cert': await runReissueCert(args); break;
      case 'request-cert': await runRequestCert(args); break;
      case 'init-ca-holder': await runInitCaHolder(args); break;
      case 'list-tokens': await runListTokens(args); break;
      case 'revoke-token': await runRevokeToken(args); break;
      case 'remove-core': await runRemoveCore(args); break;
      case 'promote-core': await runPromoteCore(args); break;
      case 'applied-index': await runAppliedIndex(); break;
      default:
        console.error('Unknown command: ' + args.command);
        printUsage(process.stderr);
        await exitOnceWritten(1);
    }
    // Written out before the exit: the bundle passphrase must never be cut on a pipe.
    await exitOnceWritten(0);
  } catch (err) {
    console.error('Error:', err.message);
    if (process.env.DEBUG) console.error(err.stack);
    await exitOnceWritten(1);
  }
})();

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const { DEFAULT_CA_DIR, DEFAULT_TOKENS_PATH } = require('business/src/bootstrap/resolveContext.ts');
const { nodeCertDaysFromConfig } = require('business/src/bootstrap/ClusterCA.ts');
const DEFAULT_TLS_DIR = '/etc/pryv/tls';

async function runNewCore (args) {
  if (!args.id) throw new Error('new-core: --id is required');
  if (!args.ip) throw new Error('new-core: --ip is required');

  const { cliOps, resolveContext } = require('business/src/bootstrap/index.ts');
  const config = await getConfig();
  const ctx = resolveContext.resolveContext(config, args);
  const platformDB = await initPlatformDB(config);
  const outPath = args.out || path.resolve(process.cwd(), `bootstrap-${args.id}.json.age`);
  const ttlMs = parseTtl(args['token-ttl']);

  const result = await cliOps.newCore({
    platformDB,
    caDir: ctx.caDir,
    tokensPath: ctx.tokensPath,
    dnsDomain: ctx.dnsDomain,
    ackUrlBase: ctx.ackUrlBase,
    secrets: ctx.secrets,
    rqlite: ctx.rqlite,
    coreId: args.id,
    ip: args.ip,
    url: args.url || null,
    hosting: args.hosting || null,
    outPath,
    ttlMs,
    allowInsecurePeerUrl: config.get('cluster:allowInsecurePeerUrl') === true,
    replace: args.replace === true,
    keepAccounts: args['keep-accounts'] === true,
    isNameHeldByAccount: async (name) => (await require('platform').getPlatform()).isNameHeldByAccount(name),
    trustedCaFile: ctx.trustedCaFile,
    unseededBootKeys: () => require('business/src/platformConfig/joinRequirements.ts').unseededBootKeys(config, platformDB),
    allowUnseededStore: args['allow-unseeded-store'] === true
  });

  if (result.unseededWarning != null) {
    console.error('WARNING (--allow-unseeded-store): ' + result.unseededWarning);
  }

  console.log('');
  console.log('Bundle written:');
  console.log('  file       : ' + result.outPath);
  console.log('  passphrase : ' + result.passphrase);
  console.log('  expires    : ' + new Date(result.expiresAt).toISOString());
  console.log('  join URL   : ' + result.joinUrl);
  if (result.caHandedTo != null) {
    console.log('  CA dir     : ' + ctx.caDir + ' handed to uid ' + result.caHandedTo + ' (the server signs with it when the core joins)');
  }
  if (result.removedAt != null) {
    console.log('  NOTE       : core ' + args.id + ' was removed with remove-core on ' + new Date(result.removedAt).toISOString() +
      '; its join with this bundle adds it again (its renewals allowed again; the join route logs and records it).');
  }
  console.log('');
  console.log('The bundle carries no platform secret and no node key: the new core');
  console.log('generates its own key and receives its node certificate and the platform');
  console.log('secrets from this core when it joins (this core must be running and');
  console.log('reachable at the join URL). Until its single-use join token is used,');
  console.log('revoked or expired, the bundle and its passphrase together let one host');
  console.log('join the platform: keep them on separate channels and delete both once');
  console.log('the new core has joined. To back out before then: revoke-token ' + args.id + '.');
  console.log('');
  console.log('Next steps:');
  console.log('  1. Transfer the bundle file AND passphrase to the new core');
  console.log('     out-of-band (different channel from the file itself).');
  console.log('  2. On the new core: bin/master.js --bootstrap <file>');
}

async function runReissueCert (args) {
  if (!args.coreId) throw new Error('reissue-cert: <coreId> is required');
  const { cliOps, resolveContext } = require('business/src/bootstrap/index.ts');
  const config = await getConfig();
  const ctx = resolveContext.resolveContext(config, args);
  const platformDB = await initPlatformDB(config);
  const outPath = args.out || path.resolve(process.cwd(), `reissue-${args.coreId}.json`);
  const result = await cliOps.reissueCert({
    platformDB,
    caDir: ctx.caDir,
    tokensPath: ctx.tokensPath,
    dnsDomain: ctx.dnsDomain,
    ackUrlBase: ctx.ackUrlBase,
    coreId: args.coreId,
    outPath,
    trustedCaFile: ctx.trustedCaFile
  });
  console.log('');
  console.log('Reissue token written:');
  console.log('  file     : ' + result.outPath + ' (holds a one-time token: keep it private)');
  console.log('  expires  : ' + new Date(result.expiresAt).toISOString());
  console.log('  join URL : ' + result.joinUrl);
  console.log('');
  console.log('The file is not encrypted: alone, it obtains a node certificate for core ' + args.coreId + ' until it is');
  console.log('used or expires. Move it on a private channel. To cancel it: node bin/bootstrap.js revoke-token ' + args.coreId);
  console.log('');
  console.log('Copy the file to core ' + args.coreId + ' and run there, as the server\'s user:');
  console.log('  node bin/bootstrap.js request-cert --token-file <file>');
  console.log('It gets a new node certificate (no platform secret) for a key generated there.');
}

async function runRequestCert (args) {
  if (!args['token-file']) throw new Error('request-cert: --token-file is required');
  const fs = require('node:fs');
  const { nodeCertRenewer } = require('business/src/bootstrap/index.ts');
  const config = await getConfig();
  const files = nodeCertRenewer.bootstrapLayout(config.get('storages:engines:rqlite:tls'));
  if (files == null) {
    throw new Error('request-cert: storages.engines.rqlite.tls does not name the files of the bootstrap layout (ca.crt, node.crt, node.key of one directory)');
  }
  const coreId = config.get('core:id');
  const ticket = nodeCertRenewer.parseReissueTicket(fs.readFileSync(args['token-file'], 'utf8'));
  const result = await nodeCertRenewer.requestCert({
    ticket,
    files,
    coreId,
    trustSystemCa: args['trust-system-ca'] === true,
    log: (m) => console.error('[request-cert] ' + m)
  });
  try {
    fs.unlinkSync(args['token-file']);
  } catch (err) {
    console.error(`Warning: could not delete ${args['token-file']} (${err.message}): its token is used, delete it anyway.`);
  }
  console.log('Node certificate installed: ' + result.fingerprint + ', valid until ' + new Date(result.notAfter).toISOString() + '.');
  console.log('rqlited loads it at its next connection (no restart); a stopped core uses it when it starts.');
}

async function runInitCaHolder (args) {
  const { cliOps } = require('business/src/bootstrap/index.ts');
  const config = await getConfig();

  const coreId = config.get('core:id');
  if (!coreId || coreId === 'REPLACE ME') {
    throw new Error('init-ca-holder: core.id is not set in config; set it before promoting to multi-core.');
  }

  const caDir = args['ca-dir'] || config.get('cluster:ca:path') || DEFAULT_CA_DIR;
  const tlsDir = args['tls-dir'] || config.get('http:ssl:tlsDir') || DEFAULT_TLS_DIR;
  const writeConfig = args['no-write-config'] !== true;

  const dnsDomain = config.get('dns:domain') || null;
  const hostname = dnsDomain ? `${coreId}.${dnsDomain}` : null;
  const ip = config.get('core:ip') || null;

  // Override-config path mirrors the @pryv/boiler convention (baseConfigDir
  // + 'override-config.yml'). When run on the canonical Pryv.io install,
  // this lands next to the operator's existing override.
  const overridePath = path.resolve(__dirname, '../config/override-config.yml');

  const result = await cliOps.initCaHolder({
    caDir,
    nodeCertDays: nodeCertDaysFromConfig(config.get('cluster:ca:nodeCertDays')),
    tokensPath: config.get('cluster:tokens:path') || DEFAULT_TOKENS_PATH,
    tlsDir,
    coreId,
    ip,
    hostname,
    writeConfig,
    overridePath: writeConfig ? overridePath : null
  });

  console.log('init-ca-holder:');
  console.log('  core.id        : ' + coreId);
  console.log('  CA dir         : ' + caDir + (result.caCreated ? '  (created)' : '  (existing)') +
    (result.caHandedTo != null ? '  (handed to uid ' + result.caHandedTo + ', the server signs with it)' : ''));
  console.log('  TLS dir        : ' + tlsDir + (result.tlsCreated ? '  (cert+key issued)' : '  (existing)'));
  console.log('  ca cert        : ' + result.tlsPaths.caFile);
  console.log('  node cert      : ' + result.tlsPaths.certFile);
  console.log('  node key       : ' + result.tlsPaths.keyFile);
  if (writeConfig) {
    console.log('  override-config: ' + overridePath +
      (result.configUpdated ? '  (rqlite.tls.* merged)' : '  (already up-to-date)'));
  } else {
    console.log('  override-config: skipped (--no-write-config)');
  }
  if (result.ledgerKept != null) {
    console.log('');
    console.log('NOTE: a new cluster CA was created and the node certificate ledger ' + result.ledgerKept + ' is kept:');
    console.log('its removals (remove-core) still apply, and this core\'s new certificate is recorded there. Every');
    console.log('other core joins again with a bundle of new-core (its join starts its new line in the ledger).');
  }
  if (result.caCreated) {
    console.log('');
    console.log('BACK UP ' + caDir + ' on this host, with the node certificate ledger and the join-token');
    console.log('store beside ' + (config.get('cluster:tokens:path') || DEFAULT_TOKENS_PATH) + ' (node-certs.json, the tokens file):');
    console.log('losing the CA private key prevents adding any further cores; a CA restored without its ledger');
    console.log('has forgotten every removal (remove-core) and which certificate of each core is the live one.');
  }
}

async function runListTokens (args) {
  const { cliOps } = require('business/src/bootstrap/index.ts');
  const config = await getConfig();
  const tokensPath = args['tokens-path'] || config.get('cluster:tokens:path') || DEFAULT_TOKENS_PATH;

  const rows = cliOps.listTokens({ tokensPath });
  if (rows.length === 0) {
    console.log('(no active join tokens)');
    return;
  }
  console.log('coreId           expiresAt                  issuedAt');
  for (const r of rows) {
    console.log(
      r.coreId.padEnd(16) + ' ' +
      new Date(r.expiresAt).toISOString() + '  ' +
      new Date(r.issuedAt).toISOString()
    );
  }
}

async function runRevokeToken (args) {
  if (!args.coreId) throw new Error('revoke-token: <coreId> is required');
  const { cliOps } = require('business/src/bootstrap/index.ts');
  const config = await getConfig();
  const tokensPath = args['tokens-path'] || config.get('cluster:tokens:path') || DEFAULT_TOKENS_PATH;

  const platformDB = args.ip ? await initPlatformDB(config) : null;
  const result = await cliOps.revokeToken({
    tokensPath,
    coreId: args.coreId,
    platformDB,
    ip: args.ip || null
  });

  console.log(`Revoked ${result.tokensRevoked} unused token(s) for ${args.coreId}.`);
  if (result.unregister) {
    const u = result.unregister;
    console.log(
      `Cleaned up DNS/PlatformDB: coreInfoDeleted=${u.coreInfoDeleted}, ` +
      `perCoreDeleted=${u.perCoreDeleted}, lscIpsAfter=[${u.lscIpsAfter.join(',')}]`
    );
  } else {
    console.log('(skip DNS/PlatformDB cleanup: pass --ip <ip> to remove pre-registration)');
  }
  console.log('');
  console.log(result.warning);
}

// Exit statuses of remove-core besides 0 and 1: a step not done (run it
// again), the platform-trail record not written (every step done).
const EXIT_STEPS_LEFT = 2;
const EXIT_RECORD_MISSING = 3;

async function runRemoveCore (args) {
  if (!args.coreId) throw new Error('remove-core: <coreId> is required');
  const { cliOps } = require('business/src/bootstrap/index.ts');
  const shellTrail = require('../components/api-server/src/methods/helpers/shellActTrail.ts');
  const config = await getConfig();
  const tokensPath = args['tokens-path'] || config.get('cluster:tokens:path') || DEFAULT_TOKENS_PATH;
  const caDir = args['ca-dir'] || config.get('cluster:ca:path') || DEFAULT_CA_DIR;
  const tls = config.get('storages:engines:rqlite:tls');
  const trustedCaFile = tls != null && typeof tls === 'object' && typeof tls.caFile === 'string' && tls.caFile.length > 0 ? tls.caFile : null;
  const platformDB = await initPlatformDB(config);

  // Recorded in the platform trail, as the other administration acts: refused before anything is done when it cannot be.
  let plan;
  try {
    plan = shellTrail.shellTrailPlan(config, cliOps.REMOVE_CORE_ACT);
  } catch (err) {
    plan = { problem: (err && err.message) || String(err) };
  }
  if (plan?.problem != null) {
    throw new Error('remove-core: refused, nothing done: this act is recorded in the platform trail of this core and this process cannot write it: ' +
      plan.problem + '. Run this tool as the OS user the server runs as (with docker: docker exec --user <that user> ...).');
  }

  const result = await cliOps.removeCore({
    platformDB,
    caDir,
    tokensPath,
    coreId: args.coreId,
    ip: args.ip || null,
    ownCoreId: config.get('core:id') || null,
    trustedCaFile,
    rqliteBaseUrl: config.get('storages:engines:rqlite:url') || 'http://localhost:4001',
    authHeader: rqliteAuthHeader(config),
    force: args.force === true
  });

  console.log(`remove-core ${args.coreId}:`);
  for (const line of cliOps.removeCoreReport(result)) console.log(line);

  let recorded = true;
  if (plan != null) {
    try {
      await shellTrail.writeShellRecord(plan, 'bootstrap-cli', cliOps.removeCoreRecord(result));
    } catch (err) {
      recorded = false;
      console.error('remove-core: the platform-trail record of this act was not written: ' + ((err && err.message) || err));
    }
  } else {
    console.log('  (not recorded: this core keeps no platform trail)');
  }
  if (!result.complete) await exitOnceWritten(EXIT_STEPS_LEFT);
  if (!recorded) await exitOnceWritten(EXIT_RECORD_MISSING);
}

async function runPromoteCore (args) {
  if (!args.coreId) throw new Error('promote-core: <coreId> is required');
  const { cliOps } = require('business/src/bootstrap/index.ts');
  const config = await getConfig();
  const rqliteBaseUrl = config.get('storages:engines:rqlite:url') || 'http://localhost:4001';

  let targetAppliedIndex = null;
  const rawIndex = args['target-applied-index'];
  if (rawIndex != null) {
    if (typeof rawIndex !== 'string' || !/^[0-9]+$/.test(rawIndex)) {
      throw new Error('promote-core: --target-applied-index takes a non-negative integer');
    }
    targetAppliedIndex = parseInt(rawIndex, 10);
  }

  console.log(`Promoting "${args.coreId}" to voter via leader ${rqliteBaseUrl} ...`);
  const result = await cliOps.promoteCore({
    rqliteBaseUrl,
    coreId: args.coreId,
    force: args.force === true,
    targetAppliedIndex,
    authHeader: rqliteAuthHeader(config)
  });

  console.log(
    `Removed "${result.coreId}" from the Raft configuration ` +
    `(voters ${result.voterCountBefore} -> ${result.voterCountAfter} once it rejoins).`
  );
  console.log('');
  console.log(`Now, ON ${result.coreId} itself, finish the promotion:`);
  console.log('  1. Unset core.nonVoter (remove the key or set false) in its override-config.yml / host-config.yml.');
  console.log('  2. Clear its stale rqlite Raft data dir so it rejoins cleanly (the platform DB re-replicates from the leader; user data is untouched).');
  console.log('  3. Restart the core — it rejoins as a voter via the cluster\'s DNS discovery.');
  console.log('');
  console.log('Verify on the leader once it has rejoined: GET /nodes?nonvoters on its rqlite HTTP API lists it');
  console.log('with voter: true (see SINGLE-TO-MULTIPLE.md).');
}

async function runAppliedIndex () {
  const { cliOps } = require('business/src/bootstrap/index.ts');
  const config = await getConfig();
  const rqliteBaseUrl = config.get('storages:engines:rqlite:url') || 'http://localhost:4001';
  const applied = await cliOps.readAppliedIndex(rqliteBaseUrl, fetch, rqliteAuthHeader(config));
  if (applied == null) throw new Error(`applied-index: could not read the Raft status of the local rqlite at ${rqliteBaseUrl}`);
  console.log(String(applied));
}

/** The `Authorization` header for the local rqlite HTTP API (storages.engines.rqlite.auth), or null. */
function rqliteAuthHeader (config) {
  const { readAuthConfig, basicAuthHeader } = require('../storages/engines/rqlite/src/auth.ts');
  const auth = readAuthConfig(config.get('storages:engines:rqlite:auth'));
  return auth != null ? basicAuthHeader(auth) : null;
}

// ---------------------------------------------------------------------------
// Init helpers
// ---------------------------------------------------------------------------

async function getConfig () {
  const { getConfig } = require('@pryv/boiler');
  return await getConfig();
}

async function initPlatformDB (config) {
  const storages = require('storages');
  await storages.init(config);
  // cliOps.newCore + DnsRegistration talk to the PlatformDB directly
  // (setCoreInfo / setDnsRecord / …), not through the Platform wrapper
  // which exposes a higher-level API. Use the raw instance.
  if (storages.platformDB == null) {
    throw new Error('storages.platformDB unavailable after storages.init — check rqlite engine config');
  }
  return storages.platformDB;
}

function parseTtl (raw) {
  if (raw == null) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error('--token-ttl must be a positive integer (ms)');
  }
  return n;
}

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

function parseArgs (argv) {
  // Declared here: parseArgs runs before the module's later constants are initialized.
  // The flags that take no value (a word after one is a positional argument).
  const BOOLEAN_FLAGS = ['replace', 'force', 'no-write-config', 'trust-system-ca', 'keep-accounts', 'allow-unseeded-store'];
  // The flags each command reads: any other is refused, never ignored.
  const COMMAND_FLAGS = {
    'new-core': ['id', 'ip', 'url', 'hosting', 'out', 'token-ttl', 'ca-dir', 'tokens-path', 'replace', 'keep-accounts', 'allow-unseeded-store'],
    'reissue-cert': ['out', 'ca-dir', 'tokens-path'],
    'request-cert': ['token-file', 'trust-system-ca'],
    'init-ca-holder': ['ca-dir', 'tls-dir', 'no-write-config'],
    'list-tokens': ['tokens-path'],
    'revoke-token': ['ip', 'tokens-path'],
    'remove-core': ['ip', 'ca-dir', 'tokens-path', 'force'],
    'promote-core': ['target-applied-index', 'force'],
    'applied-index': []
  };
  // The commands whose first argument is a core id.
  const TAKES_CORE_ID = ['revoke-token', 'remove-core', 'promote-core', 'reissue-cert'];
  const out = { command: null };
  const positional = [];
  const flags = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') continue;
    // The configuration file, of every command: read by boiler, checked before it starts.
    if (a === '--config') { i++; continue; }
    if (a.startsWith('--config=')) continue;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      flags.push(key);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.includes(key)) {
        out[key] = true;
      } else if (next == null || next.startsWith('--')) {
        throw new Error('--' + key + ' needs a value');
      } else {
        out[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  out.command = positional[0] || null;
  const accepted = COMMAND_FLAGS[out.command];
  if (accepted != null) {
    const refused = flags.filter((f) => !accepted.includes(f));
    if (refused.length > 0) {
      throw new Error(refused.map((f) => '--' + f).join(', ') + ': not an option of ' + out.command + ' (see --help)');
    }
    if (positional.length > (TAKES_CORE_ID.includes(out.command) ? 2 : 1)) {
      throw new Error(out.command + ': unexpected argument ' + JSON.stringify(positional[TAKES_CORE_ID.includes(out.command) ? 2 : 1]));
    }
  }
  if (TAKES_CORE_ID.includes(out.command)) out.coreId = positional[1] || null;
  return out;
}

function printUsage (stream = process.stderr) {
  stream.write(
`Usage:
  node bin/bootstrap.js new-core --id <coreId> --ip <ip>
                                 [--url <url>] [--hosting <h>]
                                 [--out <path>] [--token-ttl <ms>]
                                 [--ca-dir <path>] [--tokens-path <path>]
                                 [--replace] [--keep-accounts]
                                 [--allow-unseeded-store]
  node bin/bootstrap.js init-ca-holder [--ca-dir <path>] [--tls-dir <path>]
                                       [--no-write-config]
  node bin/bootstrap.js reissue-cert <coreId> [--out <path>]
                                              [--ca-dir <path>] [--tokens-path <path>]
  node bin/bootstrap.js request-cert --token-file <path> [--trust-system-ca]
  node bin/bootstrap.js list-tokens [--tokens-path <path>]
  node bin/bootstrap.js revoke-token <coreId> [--ip <ip>]
                                              [--tokens-path <path>]
  node bin/bootstrap.js remove-core <coreId> [--ip <ip>] [--force]
                                             [--ca-dir <path>] [--tokens-path <path>]
  node bin/bootstrap.js promote-core <coreId> [--target-applied-index <n>]
                                              [--force]
  node bin/bootstrap.js applied-index

Flags:
  --config <file>   every command: the core's configuration file, as given to bin/master.js
                     (also --config=<file>); a missing file is refused
  --id              new core's identifier (required for new-core)
  --ip              new core's public IP   (required for new-core; optional for revoke-token;
                     for remove-core, an IP to take out of lsc besides its row's)
  --url             explicit core.url for the new core (DNSless multi-core)
  --hosting         hosting region label, surfaced in /reg/hostings
  --out             bundle output path (default: ./bootstrap-<id>.json.age); for
                     reissue-cert, the token file (default: ./reissue-<id>.json)
  --token-file      request-cert: the file reissue-cert wrote (deleted once used)
  --trust-system-ca request-cert: verify the CA holder's TLS against the system CA
                     store instead of the cluster CA (an API origin with a public
                     certificate)
  --token-ttl       join-token lifetime in ms (default: 24h): the time the new
                     core has to join
  --replace         new-core: re-issue for an id that is already registered
                     (revokes its earlier join tokens, not given back if
                     issuing fails; a previous IP leaves lsc unless another
                     core has it)
  --keep-accounts   new-core: add a core id that has no core-info row while
                     accounts are still assigned to it (left by remove-core
                     --force): they are routed to the new core, so only for
                     a host that holds their data
  --allow-unseeded-store
                    new-core: issue the bundle although the platform store
                     holds no value for one the new core requires at its first
                     boot, or cannot be read (a warning instead of the
                     refusal): only when the new core's own override-config.yml
                     sets those values
  --ca-dir          CA directory (default: /etc/pryv/ca or cluster.ca.path)
  --tls-dir         TLS material dir for init-ca-holder (default: /etc/pryv/tls
                     or http.ssl.tlsDir)
  --target-applied-index
                    promote-core: the target's applied Raft index, printed by
                     \`applied-index\` run on the target
  --force           promote-core: override the reachability / caught-up / 2-voter guards;
                     remove-core: remove a core to which accounts are still assigned
                     (their routing rows and unique fields stay)
  --no-write-config init-ca-holder: do not merge rqlite.tls.* into override-config
  --tokens-path     token-store JSON file (default: /var/lib/pryv/bootstrap-tokens.json
                     or cluster.tokens.path)
  -h, --help        print this help
  A flag the command does not take is refused.

new-core:
  Run on the CA holder. Pre-registers the new core and writes a bundle
  (version 8) with a single-use join token: no platform secret, no node key.
  On the new core, bin/master.js --bootstrap <file> generates the node key
  and asks this core (POST /system/admin/cores/join, which must be reachable)
  for its node certificate and the platform secrets. The new core runs this
  release or a later one, with the openssl command. Refused for a name the platform's DNS answers
  itself (lsc, reg, access, mfa), for a core id with no core-info row
  to which accounts are still assigned unless --keep-accounts, and, unless
  --allow-unseeded-store, when the platform store holds no value for one
  the new core's first boot requires (service.name, home, support, terms,
  eventTypes, auth.trustedApps, and the pages of the mails that are on:
  auth.passwordResetPageURL, auth.emailVerificationPageURL) or cannot be
  read: the bundle carries none of them, and the new core's boot would fail
  once its join token is spent. Seed them first from this core's files: the
  portal's "Take over from the files" (Platform configuration), or
  node bin/platform-config.js seed on this core (see SINGLE-TO-MULTIPLE.md,
  Prerequisites). Not checked on a core that ignores the platform store
  (platform.configStore.ignore).

init-ca-holder:
  Run once on the existing (CA-holder) core before issuing the first
  bootstrap bundle to a peer. Generates the cluster CA if absent, mints
  this core's own cluster-CA-signed node cert, writes ca.crt/node.crt/
  node.key into --tls-dir, and merges storages.engines.rqlite.tls.*
  (caFile/certFile/keyFile/verifyClient:true) into override-config.yml.
  The node certificate is recorded in the node certificate ledger
  (node-certs.json beside the token store) as this core's live one, also
  after a CA rotation or with a lost TLS directory; back up that ledger and
  the token store with the CA directory. Run as root, hands the CA
  directory to the server's user (the owner of the token store's
  directory): the server signs node certificates when a core joins.
  Idempotent: safe to re-run.

reissue-cert / request-cert:
  Each core renews its node certificate (Raft TLS) by itself, through the
  CA holder, once a third of its lifetime (cluster.ca.nodeCertDays) has
  passed. A core whose certificate expired (down past its end, or the CA
  holder unreachable that long) or whose renewal is refused gets a new one
  this way: on the CA holder, reissue-cert <coreId> writes a file with a
  one-hour token; on that core, request-cert --token-file <file> generates
  a new key and asks the CA holder for its certificate (POST
  /system/admin/cores/join, certificate only, no platform secret). No new
  bundle, nothing else changes on the core; rqlited loads the new files
  without a restart (a renewal too). The file is not encrypted:
  alone, it obtains a node certificate for that core id until it is used
  or expires. Move it on a private channel; revoke-token <coreId> cancels
  it.

promote-core:
  Promote a non-voting core to a voter. Run on the leader. Validates the
  target is a reachable, caught-up non-voter and refuses to create a 2-voter
  cluster (the 2-of-2 quorum trap), then removes it from the Raft config.
  The caught-up check needs the target's applied index: run
  \`applied-index\` on the target first and pass the value with
  --target-applied-index (rqlite's HTTP API only listens on loopback, so the
  leader cannot read it). Finish by unsetting core.nonVoter on the target
  and restarting it so it rejoins as a voter. Promote only when going to
  >=3 voters. See SINGLE-TO-MULTIPLE.md.

applied-index:
  Print the applied Raft index of this core's own rqlite.

revoke-token:
  Revokes the unused join tokens of a core id and, with --ip, removes the
  pre-registration. For a bundle of version 8 whose token was not used, that
  is the whole back-out: the bundle carries no secret and no key. It does
  not undo a join (a token already used: see remove-core), nor invalidate
  the secrets or the node certificate a bundle of the earlier form (version
  7 or below, issued by an earlier release) carries; it says which case
  applies. See "If a bundle may have been exposed" in SINGLE-TO-MULTIPLE.md.

remove-core:
  Run on the CA holder to take a core out of the cluster, joined or not:
  its node certificate is no longer renewed nor reissued, its join tokens
  are revoked (unused) or closed (used: never answered again), its Raft node
  is removed through this core's rqlite (on a follower, rqlite passes it to
  the leader; when that fails, the output names the leader and the removal
  to ask of its rqlite), and its core-info row, its DNS name and
  its IP in lsc are removed: only for a core the platform knows (its row,
  a certificate, a token or a Raft node of that id), never the DNS record
  of a name that is no core's. Recorded in the platform trail
  (admin.cli.cores.removed). Refused for this core itself, for a name the
  platform's DNS answers itself (lsc, reg, access, mfa), and for a core to
  which accounts are still assigned unless --force (their rows stay; a
  later new-core for that id then needs --keep-accounts). Idempotent: run
  it again when a step was not done (exit status 2, e.g. the Raft leader
  could not be reached); exit status 3: every step done, the trail record
  not written. It does not undo what the removed host holds: the platform
  secrets (rotate them unless it is wiped under your control) and its node
  certificate until its end (at most cluster.ca.nodeCertDays). A later
  new-core for the same id adds it again (its join lifts the removal,
  logged; a join with a token minted before the removal is refused). The
  removal is known to this CA holder only: run it on any other core that
  holds the CA too (the output names them).
`);
}
