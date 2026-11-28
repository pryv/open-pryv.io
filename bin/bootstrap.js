#!/usr/bin/env node

// NOTE: run `new-core` as the SAME user that runs bin/master.js — not as
// root. The token store defaults to `/var/lib/pryv/bootstrap-tokens.json`
// and the CA dir to `/etc/pryv/ca`; if those are created under sudo, the
// master process fails to consume the token at ack time with an EACCES
// error that surfaces on the joining core as "HTTP 500 unexpected-error".
// If the default paths aren't writable by the master user, set
// `cluster.ca.path` and `cluster.tokens.path` in override-config.yml to
// locations under its $HOME.

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// CLI for issuing bootstrap bundles to new cores joining a Pryv.io cluster.
// Runs on an existing core that holds the cluster CA private key.
//
// Usage:
//   node bin/bootstrap.js new-core --id <coreId> --ip <ip>
//                                  [--url <url>] [--hosting <h>]
//                                  [--out <path>] [--token-ttl <ms>]
//                                  [--ca-dir <path>] [--tokens-path <path>]
//                                  [--replace]
//   node bin/bootstrap.js init-ca-holder [--ca-dir <path>] [--tls-dir <path>]
//                                        [--no-write-config]
//   node bin/bootstrap.js list-tokens [--tokens-path <path>]
//   node bin/bootstrap.js revoke-token <coreId> [--ip <ip>]
//                                               [--tokens-path <path>]
//   node bin/bootstrap.js promote-core <coreId> [--target-applied-index <n>]
//                                               [--force]
//   node bin/bootstrap.js applied-index
//
// All orchestration lives in business/src/bootstrap/cliOps.js — this file
// only handles argv parsing, config loading and operator-facing output.

const path = require('node:path');

if (process.argv.slice(2).some(a => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

require('@pryv/boiler').init({
  appName: 'bootstrap',
  baseFilesDir: path.resolve(__dirname, '../'),
  baseConfigDir: path.resolve(__dirname, '../config/'),
  extraConfigs: [{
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
      process.exit(1);
    }

    switch (args.command) {
      case 'new-core': await runNewCore(args); break;
      case 'init-ca-holder': await runInitCaHolder(args); break;
      case 'list-tokens': await runListTokens(args); break;
      case 'revoke-token': await runRevokeToken(args); break;
      case 'promote-core': await runPromoteCore(args); break;
      case 'applied-index': await runAppliedIndex(); break;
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

const DEFAULT_CA_DIR = '/etc/pryv/ca';
const DEFAULT_TOKENS_PATH = '/var/lib/pryv/bootstrap-tokens.json';
const DEFAULT_TLS_DIR = '/etc/pryv/tls';

async function runNewCore (args) {
  if (!args.id) throw new Error('new-core: --id is required');
  if (!args.ip) throw new Error('new-core: --ip is required');

  const { cliOps } = require('business/src/bootstrap/index.ts');
  const config = await getConfig();
  const ctx = resolveContext(config, args);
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
    isNameHeldByAccount: async (name) => (await require('platform').getPlatform()).isNameHeldByAccount(name)
  });

  console.log('');
  console.log('Bundle written:');
  console.log('  file       : ' + result.outPath);
  console.log('  passphrase : ' + result.passphrase);
  console.log('  expires    : ' + new Date(result.expiresAt).toISOString());
  console.log('  ack URL    : ' + result.ackUrl);
  console.log('');
  console.log('The bundle and its passphrase together are equivalent to the platform');
  console.log('admin key plus a cluster node identity: keep them on separate channels');
  console.log('and delete both once the new core has joined.');
  console.log('');
  console.log('Next steps:');
  console.log('  1. Transfer the bundle file AND passphrase to the new core');
  console.log('     out-of-band (different channel from the file itself).');
  console.log('  2. On the new core: bin/master.js --bootstrap <file>');
  if (result.caCreated) {
    console.log('  3. BACK UP ' + ctx.caDir + ' on this host — losing the CA');
    console.log('     private key prevents adding any further cores.');
  }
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
    tlsDir,
    coreId,
    ip,
    hostname,
    writeConfig,
    overridePath: writeConfig ? overridePath : null
  });

  console.log('init-ca-holder:');
  console.log('  core.id        : ' + coreId);
  console.log('  CA dir         : ' + caDir + (result.caCreated ? '  (created)' : '  (existing)'));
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
  if (result.caCreated) {
    console.log('');
    console.log('BACK UP ' + caDir + ' on this host — losing the CA private');
    console.log('key prevents adding any further cores.');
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

  console.log(`Revoked ${result.tokensRevoked} active token(s) for ${args.coreId}.`);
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
  console.log('Verify with: node bin/bootstrap.js list-tokens  (and the leader\'s /nodes endpoint).');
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

/**
 * Pull everything new-core needs out of config + flags into a single object.
 * Fails loudly when a required platform secret is still on its placeholder.
 */
function resolveContext (config, args) {
  const caDir = args['ca-dir'] || config.get('cluster:ca:path') || DEFAULT_CA_DIR;
  const tokensPath = args['tokens-path'] || config.get('cluster:tokens:path') || DEFAULT_TOKENS_PATH;

  const dnsDomain = config.get('dns:domain') || null;
  const ackUrlBase =
    config.get('core:url') ||
    config.get('dnsLess:publicUrl') ||
    null;
  if (!ackUrlBase) {
    throw new Error('Cannot derive ack URL: set core.url or dnsLess.publicUrl in config');
  }

  const adminAccessKey = config.get('auth:adminAccessKey');
  const filesReadTokenSecret = config.get('auth:filesReadTokenSecret');
  if (!isUsableSecret(adminAccessKey)) {
    throw new Error('auth.adminAccessKey is not set (still on placeholder); cannot ship a bundle.');
  }
  if (!isUsableSecret(filesReadTokenSecret)) {
    throw new Error('auth.filesReadTokenSecret is not set (still on placeholder); cannot ship a bundle.');
  }

  // Propagate letsEncrypt.atRestKey when set on the issuing core, so joiners
  // share the same AES-GCM key used to encrypt cert + ACME account keys at
  // rest in rqlite. Placeholder ('REPLACE ME') and unset both omit it —
  // operator can keep syncing by hand if they prefer.
  const letsEncryptAtRestKey = isUsableSecret(config.get('letsEncrypt:atRestKey'))
    ? config.get('letsEncrypt:atRestKey')
    : null;

  // Propagate platform.piiHmacKey when set on the issuing core, so joiners
  // share the same HMAC pepper used by PiiHasher to derive hashed PlatformDB
  // tokens. Same omit-if-placeholder rule as letsEncryptAtRestKey.
  const piiHmacKey = isUsableSecret(config.get('platform:piiHmacKey'))
    ? config.get('platform:piiHmacKey')
    : null;

  // Bundle v4: the core-to-core signing key and mode, and the platform
  // database credentials, when set on the issuing core. A joiner then signs
  // and accepts the same core-to-core calls, and its rqlited presents the
  // credentials when it joins a cluster that requires them.
  const peerKey = config.get('cluster:peerKey');
  const peer = isUsableSecret(peerKey)
    ? { peerKey, peerAuth: require('business/src/auth/peerSignature.ts').readPeerAuth(config).mode }
    : null;
  const { readAuthConfig } = require('../storages/engines/rqlite/src/auth.ts');
  const auth = readAuthConfig(config.get('storages:engines:rqlite:auth'));
  const rqliteAuth = auth != null && isUsableSecret(auth.password) ? auth : null;

  const raftPort = config.get('storages:engines:rqlite:raftPort') ?? 4002;
  const httpPort = httpPortFromUrl(config.get('storages:engines:rqlite:url')) ?? 4001;

  return {
    caDir,
    tokensPath,
    dnsDomain,
    ackUrlBase,
    secrets: { adminAccessKey, filesReadTokenSecret, letsEncryptAtRestKey, piiHmacKey, peer, rqliteAuth },
    rqlite: { raftPort, httpPort }
  };
}

function isUsableSecret (v) {
  const { weakSecretReason } = require('../config/plugins/config-validation.js');
  return typeof v === 'string' && v.length > 0 && !v.includes('REPLACE') && weakSecretReason(v) == null;
}

function httpPortFromUrl (url) {
  if (typeof url !== 'string' || url.length === 0) return null;
  try {
    const u = new URL(url);
    if (u.port) return Number(u.port);
    if (u.protocol === 'https:') return 443;
    if (u.protocol === 'http:') return 80;
    return null;
  } catch {
    return null;
  }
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
  const out = { command: null };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') continue;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  out.command = positional[0] || null;
  if (out.command === 'revoke-token' || out.command === 'promote-core') out.coreId = positional[1] || null;
  return out;
}

function printUsage (stream = process.stderr) {
  stream.write(
`Usage:
  node bin/bootstrap.js new-core --id <coreId> --ip <ip>
                                 [--url <url>] [--hosting <h>]
                                 [--out <path>] [--token-ttl <ms>]
                                 [--ca-dir <path>] [--tokens-path <path>]
                                 [--replace]
  node bin/bootstrap.js init-ca-holder [--ca-dir <path>] [--tls-dir <path>]
                                       [--no-write-config]
  node bin/bootstrap.js list-tokens [--tokens-path <path>]
  node bin/bootstrap.js revoke-token <coreId> [--ip <ip>]
                                              [--tokens-path <path>]
  node bin/bootstrap.js promote-core <coreId> [--target-applied-index <n>]
                                              [--force]
  node bin/bootstrap.js applied-index

Flags:
  --id              new core's identifier (required for new-core)
  --ip              new core's public IP   (required for new-core; optional for revoke-token)
  --url             explicit core.url for the new core (DNSless multi-core)
  --hosting         hosting region label, surfaced in /reg/hostings
  --out             bundle output path (default: ./bootstrap-<id>.json.age)
  --token-ttl       join-token lifetime in ms (default: 24h)
  --replace         new-core: re-issue for an id that is already registered
                     (revokes its earlier join tokens)
  --ca-dir          CA directory (default: /etc/pryv/ca or cluster.ca.path)
  --tls-dir         TLS material dir for init-ca-holder (default: /etc/pryv/tls
                     or http.ssl.tlsDir)
  --target-applied-index
                    promote-core: the target's applied Raft index, printed by
                     \`applied-index\` run on the target
  --force           promote-core: override the reachability / caught-up / 2-voter guards
  --no-write-config init-ca-holder: do not merge rqlite.tls.* into override-config
  --tokens-path     token-store JSON file (default: /var/lib/pryv/bootstrap-tokens.json
                     or cluster.tokens.path)
  -h, --help        print this help

init-ca-holder:
  Run once on the existing (CA-holder) core before issuing the first
  bootstrap bundle to a peer. Generates the cluster CA if absent, mints
  this core's own cluster-CA-signed node cert, writes ca.crt/node.crt/
  node.key into --tls-dir, and merges storages.engines.rqlite.tls.*
  (caFile/certFile/keyFile/verifyClient:true) into override-config.yml.
  Idempotent — safe to re-run.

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
  Stops the ack and, with --ip, removes the pre-registration. It does not
  invalidate the secrets or the node certificate a delivered bundle carries;
  see "If a bundle may have been exposed" in SINGLE-TO-MULTIPLE.md.
`);
}
