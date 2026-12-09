#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// One-shot operator tool: rehash existing PlatformDB rows from cleartext PII
// to HMAC tokens, so that subsequent runs in `platform.piiMode: hashed` find
// the same rows. Operator runs this once per cluster when switching modes.
//
// Pre-flight expectations:
//   - Operator config has `platform.piiMode: hashed` already set + a usable
//     `platform.piiHmacKey` distributed to every core. The script reads the
//     pepper from the config it boots against.
//   - The cluster is OFFLINE (or at least all writers are paused). Live
//     traffic during migration would write half-cleartext-half-hashed rows.
//   - A backup exists (`bin/backup.js` includes PlatformDB).
//
// Behaviour:
//   - Reads every cleartext row in PlatformDB by enumerating the engine's
//     prefix scans (`user-core/`, `user-unique/`, `user-indexed/`) plus the
//     breach-scope reverse-index (`access-index/`, whose value JSON carries
//     the owning username).
//   - For each row, computes the hashed equivalent (key + value, where the
//     value is itself a username on `user-unique/*` rows, and the in-VALUE
//     `username` on `access-index/*` rows). Writes the hashed row, then
//     deletes the cleartext row. Atomic enough at the row granularity that a
//     crash mid-loop leaves a half-migrated state that the next run finishes.
//   - Skips rows whose key already looks HMAC-shaped (64 lowercase hex
//     chars), and access-index rows already carrying a `usernameToken` (or a
//     tombstone carrying neither). Hence the script is idempotent + restartable.
//   - Touches `user-*` keys (user-core / user-unique / user-indexed),
//     `access-index/` rows, and the `consumedBy` of `invitation/` rows (the
//     consuming account's username, replaced by its token; rows already holding
//     a token or the deleted-account marker are skipped). DNS-record subdomains
//     are operator infrastructure names, NOT user PII, so they are stored
//     cleartext and left untouched.
//     Other PlatformDB namespaces (`core-info/`, `tls-cert/`,
//     `acme-account`, `observability/*`, `mail-template/*`,
//     `access-state/*`, `platform-secrets/*`) likewise stay untouched.
//   - External ids (`ext-id/` rows) are NOT migrated here: each home core holds
//     the blinded values in its local table, so each core moves its own ids
//     with `bin/reconcile-user-cores.js --ext-ids` after the switch.
//   - Alternatively/additionally, `bin/backfill-access-index.js --resync` on
//     every core rewrites all access-index rows from authoritative storage in
//     the CURRENT mode: a complete repair if this migration is ever skipped.
//
// Usage:
//   node bin/platform-pii-migrate.js status    # report what would change
//   node bin/platform-pii-migrate.js up         # apply
//   node bin/platform-pii-migrate.js up --dry-run
//   ... --config config/host-config.yml   # a core that layers a host-config file

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

// A core that layers a host-config file (storage, PlatformDB settings) on top,
// as `bin/master.js --config` does: load it here too. Boiler silently skips a
// missing file: refuse instead of acting on the wrong store.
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
  appName: 'platform-pii-migrate',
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

const HEX_64 = /^[0-9a-f]{64}$/;
const USERNAME_FIELD = 'username';
const { planInvitationConsumerRehash, applyInvitationConsumerRehash } = require('platform/src/invitationConsumers.ts');

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.command == null) {
      printUsage(process.stderr);
      await exitOnceWritten(1);
    }
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    const pepper = config.get('platform:piiHmacKey');
    const piiMode = config.get('platform:piiMode') || 'cleartext';
    if (piiMode !== 'hashed') {
      console.error('platform-pii-migrate: refusing to run while platform.piiMode is "' + piiMode + '"; flip the config to "hashed" before invoking this tool so the cluster post-migration writes match this script\'s output.');
      await exitOnceWritten(2);
    }
    if (typeof pepper !== 'string' || pepper === '' || pepper === 'REPLACE ME') {
      console.error('platform-pii-migrate: platform.piiHmacKey is unset or still the placeholder; cannot derive HMAC tokens.');
      await exitOnceWritten(2);
    }
    const { PiiHasher } = require('platform/src/PiiHasher.ts');
    const hasher = new PiiHasher(pepper);

    await require('storages').init(config);
    const platformDB = require('storages').platformDB;

    const plan = await buildPlan({ platformDB });
    console.log('platform-pii-migrate: scan summary');
    console.log('  user-core/      ' + plan.userCore.length.toString().padStart(6) + ' cleartext  ' + plan.alreadyHashed.userCore.toString().padStart(6) + ' already-hashed');
    console.log('  user-unique/    ' + plan.userUnique.length.toString().padStart(6) + ' cleartext  ' + plan.alreadyHashed.userUnique.toString().padStart(6) + ' already-hashed');
    console.log('  user-indexed/   ' + plan.userIndexed.length.toString().padStart(6) + ' cleartext  ' + plan.alreadyHashed.userIndexed.toString().padStart(6) + ' already-hashed');
    console.log('  access-index/   ' + plan.accessIndex.length.toString().padStart(6) + ' cleartext  ' + plan.alreadyHashed.accessIndex.toString().padStart(6) + ' already-hashed');
    console.log('  invitation/     ' + invitationRowCount(plan.invitations).toString().padStart(6) + ' cleartext  ' + plan.invitations.alreadyHashed.toString().padStart(6) + ' already-hashed (consumedBy)');
    // External ids are rebuilt by each home core from its local table (which
    // this tool, running on one core, cannot reach): not migrated here.
    const extIdRows = (await platformDB.getAllCoreRows('ext-id/')).length;
    console.log('  ext-id/         ' + extIdRows.toString().padStart(6) + ' rows, not migrated here');
    const extIdNote = extIdRows > 0
      ? 'External ids: after the switch, run `node bin/reconcile-user-cores.js --ext-ids` on EVERY core ' +
        '(it moves that core\'s ids to the hashed tokens); until then that core\'s ids do not resolve.'
      : null;
    if (extIdNote != null) console.log(extIdNote);

    if (args.command === 'status') {
      await exitOnceWritten(0);
    }
    if (args.command !== 'up') {
      printUsage(process.stderr);
      await exitOnceWritten(1);
    }
    if (args.dryRun) {
      console.log('--dry-run: not writing.');
      await exitOnceWritten(0);
    }

    const counts = await applyPlan({ platformDB, hasher, plan });
    console.log('platform-pii-migrate: rehashed');
    console.log('  user-core/      ' + counts.userCore);
    console.log('  user-unique/    ' + counts.userUnique);
    console.log('  user-indexed/   ' + counts.userIndexed);
    console.log('  access-index/   ' + counts.accessIndex);
    console.log('  invitation/     ' + counts.invitations + ' (consumedBy)');
    if (extIdNote != null) console.log(extIdNote);
    await exitOnceWritten(0);
  } catch (err) {
    console.error('platform-pii-migrate: ' + ((err && err.stack) || err));
    await exitOnceWritten(1);
  }
})();

/** Decide which rows need rehashing. Idempotent: rows whose key portion
 *  already looks like a 64-char lowercase hex digest are treated as
 *  already hashed and skipped. */
async function buildPlan ({ platformDB }) {
  const plan = {
    userCore: [],         // [{ username, coreId }]
    userUnique: [],       // [{ field, value, ownerUsername }]
    userIndexed: [],      // [{ username, field, value }]
    accessIndex: [],      // [{ key, entry }]: breach-scope reverse-index rows
    alreadyHashed: { userCore: 0, userUnique: 0, userIndexed: 0, accessIndex: 0 }
  };

  // --- user-core ---
  const userCores = await platformDB.getAllUserCores();
  for (const { username, coreId } of userCores) {
    if (HEX_64.test(username)) { plan.alreadyHashed.userCore++; continue; }
    plan.userCore.push({ username, coreId });
  }

  // --- user-unique + user-indexed (engine merges both under getAllWithPrefix('user-')) ---
  // getAllWithPrefix returns parsed entries with field + username + value + isUnique.
  // The cleartext-vs-hashed distinction is on the in-key portion: for
  // user-unique that's `value`, for user-indexed that's `username`.
  const userEntries = await platformDB.getAllWithPrefix('user-');
  for (const entry of userEntries) {
    if (entry.field == null) continue;
    if (entry.isUnique === true) {
      if (HEX_64.test(entry.value)) { plan.alreadyHashed.userUnique++; continue; }
      plan.userUnique.push({ field: entry.field, value: entry.value, ownerUsername: entry.username });
    } else if (entry.username != null) {
      if (HEX_64.test(entry.username)) { plan.alreadyHashed.userIndexed++; continue; }
      plan.userIndexed.push({ username: entry.username, field: entry.field, value: entry.value });
    }
  }

  // --- access-index/ (breach-scope reverse-index) ---
  // The value JSON carries the owning `username` in cleartext mode; hashed mode
  // stores `usernameToken` instead. Without migrating these, pre-flip rows keep
  // a plaintext username cluster-wide AND Art.17 erasure (which matches by
  // hashFor token after the flip) silently misses them. Rows already carrying a
  // token (or tombstoned, carrying neither) are skipped: idempotent.
  // One read for the whole prefix (a read per row is a leader round trip each on a follower).
  for (const { key, value } of await platformDB.listPlatformKvEntries('access-index/')) {
    let entry;
    try { entry = JSON.parse(value); } catch { continue; }
    if (entry == null || typeof entry !== 'object') continue;
    if (typeof entry.username !== 'string') { plan.alreadyHashed.accessIndex++; continue; }
    plan.accessIndex.push({ key, entry });
  }

  // --- invitation/ (consumedBy: the account that registered with the token) ---
  plan.invitations = await planInvitationConsumerRehash(platformDB);

  // DNS-record subdomains are operator infrastructure names, not user PII:
  // stored cleartext in all modes, so they are intentionally NOT migrated.

  return plan;
}

function invitationRowCount (invitations) {
  let rows = 0;
  for (const count of invitations.consumers.values()) rows += count;
  return rows;
}

/** Apply the plan: write hashed row, delete cleartext row. Row-level
 *  atomicity: a crash mid-loop leaves rows half-migrated which the next
 *  run completes. */
async function applyPlan ({ platformDB, hasher, plan }) {
  const counts = { userCore: 0, userUnique: 0, userIndexed: 0, accessIndex: 0 };

  for (const { username, coreId } of plan.userCore) {
    const usernameToken = hasher.hashFor(USERNAME_FIELD, username);
    await platformDB.setUserCore(usernameToken, coreId);
    await platformDB.deleteUserCore(username);
    counts.userCore++;
  }

  for (const { field, value, ownerUsername } of plan.userUnique) {
    const valueToken = hasher.hashFor(field, value);
    const usernameToken = hasher.hashFor(USERNAME_FIELD, ownerUsername);
    await platformDB.setUserUniqueField(usernameToken, field, valueToken);
    // Only delete the cleartext row if its in-key value isn't ALSO the
    // hashed value (collision with HMAC of itself: astronomically unlikely,
    // but the check is free).
    if (valueToken !== value) {
      await platformDB.deleteUserUniqueField(field, value);
    }
    counts.userUnique++;
  }

  for (const { username, field, value } of plan.userIndexed) {
    const usernameToken = hasher.hashFor(USERNAME_FIELD, username);
    await platformDB.setUserIndexedField(usernameToken, field, value);
    if (usernameToken !== username) {
      await platformDB.deleteUserIndexedField(username, field);
    }
    counts.userIndexed++;
  }

  for (const { key, entry } of plan.accessIndex) {
    // Replace the cleartext username in place with its token (same key).
    const usernameToken = hasher.hashFor(USERNAME_FIELD, entry.username);
    delete entry.username;
    entry.usernameToken = usernameToken;
    await platformDB.setPlatformKv(key, JSON.stringify(entry));
    counts.accessIndex++;
  }

  counts.invitations = await applyInvitationConsumerRehash(platformDB, hasher, plan.invitations);

  return counts;
}

function parseArgs (argv) {
  const args = { command: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--config') i++; // file consumed by boiler at init
    else if (a.startsWith('--')) {
      console.error('Unknown option: ' + a);
      process.exit(1);
    } else if (args.command == null) {
      args.command = a;
    }
  }
  return args;
}

function printUsage (stream) {
  stream.write([
    'Usage:',
    '  node bin/platform-pii-migrate.js status    # report counts; do not change anything',
    '  node bin/platform-pii-migrate.js up         # rehash cleartext PlatformDB rows',
    '  node bin/platform-pii-migrate.js up --dry-run',
    '',
    'Prerequisites:',
    '  - platform.piiMode: hashed in config',
    '  - platform.piiHmacKey: base64 of 32 random bytes (same value on every core)',
    '  - Cluster offline or writers paused',
    '  - Recent backup (bin/backup.js)',
    '',
    'On a core that layers a host-config file (storage, PlatformDB settings),',
    'add --config <file>.',
    ''
  ].join('\n'));
}
