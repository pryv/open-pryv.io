#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Rotate the platform.piiHmacKey on a single core.
//
// Background: PlatformDB rows in `platform.piiMode: hashed` deployments key
// off HMAC-SHA-256(pepper, field || NUL || value). Rotating the pepper
// changes every HMAC, so existing rows must be re-derived from cleartext
// + rewritten under the new HMAC. The cleartext is NOT in PlatformDB:
// it's on each home core's per-user account storage (system-stream
// events). The tool therefore walks the local usersRepository and
// rebuilds the rows for users this core hosts.
//
// Multi-core rotation: run this script on EVERY core in turn after
// distributing the new pepper. Each core handles only the rows that
// reference its own users. Run sequence:
//   1. Distribute the new pepper to every core (bundle reissue or
//      operator-sync of override-config.yml).
//   2. Set platform.piiHmacKey to the new value on every core but do NOT
//      restart yet: the tool needs to read the old rows. Keep the API of
//      every core stopped (or its writers paused) until step 4: the tool
//      overwrites rows without checking for a concurrent write.
//   3. Run `node bin/platform-pii-rotate.js up --old-pepper <BASE64>`
//      on each core. The --old-pepper is the OUTGOING pepper; the new
//      one is read from config.
//   4. After every core has finished, restart the cluster so the
//      api-server picks up the new pepper as its primary.
//
// What is re-keyed, for each account this core hosts (see
// components/platform/src/piiRotation.ts): every platform row the account owns
// under its old username token. Unique rows are re-derived from the values the
// core holds in clear: the username, the account's unique fields, every
// address of its emails container, its aliases (former usernames and minted
// aliases). Indexed rows, the name -> core rows of the username and of each
// alias move to the new tokens. Third-party sign-in bindings (`sso-<provider>`)
// cannot be re-derived (the subject is not held in clear): they are deleted.
// The user links again at the next sign-in when the provider's address is a
// proved address of the account (else that sign-in is refused until it is);
// rotating back does not bring them back.
//
// A wrong --old-pepper finds no row for the accounts: the tool then refuses
// (exit 3) before any write, in `status` and `--dry-run` too.
// Other unique rows with no value in clear move to the new username token as
// they are (`reconcile-user-cores.js --fields` lists them as stale).
//
// Also re-keyed for the accounts this core hosts: the breach-scope index rows
// (`access-index/*`, owner named by username token) and the `consumedBy` of
// invitation/* rows (the consuming account's username token).
//
// DNS records: dns-record/* rows are keyed by their name in clear (operator
// infrastructure names, not account data), in hashed mode too: the pepper
// plays no part in them, so a rotation leaves them as they are.
//
// Usage:
//   node bin/platform-pii-rotate.js status --old-pepper <BASE64>
//   node bin/platform-pii-rotate.js up     --old-pepper <BASE64>
//   node bin/platform-pii-rotate.js up     --old-pepper <BASE64> --dry-run
//   ... --config config/host-config.yml   # multi-core joiner

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

// A multi-core joiner carries its storage and PlatformDB settings in a
// host-config file layered on top, as `bin/master.js` does: load it here too.
// Boiler silently skips a missing file: refuse instead of acting on the wrong store.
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
  appName: 'platform-pii-rotate',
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

const USERNAME_FIELD = 'username';

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.command == null || args.oldPepper == null || (args.command !== 'status' && args.command !== 'up')) {
      printUsage(process.stderr);
      await exitOnceWritten(1);
    }
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    const piiMode = config.get('platform:piiMode') || 'cleartext';
    if (piiMode !== 'hashed') {
      console.error('platform-pii-rotate: refusing to run when platform.piiMode is "' + piiMode + '" — pepper rotation only applies to hashed-mode deployments.');
      await exitOnceWritten(2);
    }
    const newPepper = config.get('platform:piiHmacKey');
    if (typeof newPepper !== 'string' || newPepper === '' || newPepper === 'REPLACE ME') {
      console.error('platform-pii-rotate: platform.piiHmacKey (new pepper) is unset or still the placeholder.');
      await exitOnceWritten(2);
    }
    if (newPepper === args.oldPepper) {
      console.error('platform-pii-rotate: --old-pepper is identical to platform.piiHmacKey — nothing to rotate.');
      await exitOnceWritten(2);
    }
    const { PiiHasher } = require('platform/src/PiiHasher.ts');
    const oldHasher = new PiiHasher(args.oldPepper);
    const newHasher = new PiiHasher(newPepper);

    await require('storages').init(config);
    const platformDB = require('storages').platformDB;

    const { getUsersRepository } = require('business/src/users/index.ts');
    const usersRepository = await getUsersRepository();
    const accountStreams = require('business/src/system-streams/index.ts');
    const uniqueFields = accountStreams.uniqueFieldNames;
    const thisCoreId = config.get('core:id') || 'single';
    const isSingleCore = config.get('core:isSingleCore') !== false;

    const allUsers = await usersRepository.getAll();
    const ownedHere = isSingleCore
      ? allUsers
      : await filterUsersOwnedByCore(platformDB, allUsers, thisCoreId, oldHasher, newHasher);

    console.log('platform-pii-rotate: scope');
    console.log('  this core: ' + thisCoreId + ' (' + (isSingleCore ? 'single-core' : 'multi-core') + ')');
    console.log('  users on this core: ' + ownedHere.length + ' (of ' + allUsers.length + ' total in repository)');

    // A wrong --old-pepper finds no row: refused before any write (and
    // reported by `status` / `--dry-run`), else the run would end in "done."
    // with nothing re-keyed and every lookup gone after the restart.
    const { rotateAccountRows, addRotations, emptyRotation, accountRowsFound } = require('platform/src/piiRotation.ts');
    const unfound = [];
    for (const user of allUsers) {
      if (!(await accountRowsFound(platformDB, { oldHasher, newHasher }, user.username))) unfound.push(user.username);
    }
    if (unfound.length > 0) {
      console.error('platform-pii-rotate: no platform row found under --old-pepper nor under the new pepper for ' +
        unfound.length + ' of ' + allUsers.length + ' account(s): ' + unfound.slice(0, 10).join(', ') + (unfound.length > 10 ? ', ...' : ''));
      console.error('  Check the --old-pepper value: it must be the pepper these rows were written with.');
      console.error('  If it is right, these accounts hold no platform row under either pepper (a partial deletion or');
      console.error('  restore): find out why before rotating. Nothing written.');
      await exitOnceWritten(3);
    }

    // External ids of this core: re-derived from the local table's blinded
    // values (the platform derives with the new pepper from config).
    const refreshExtIds = async (dryRun) => {
      const { refreshExternalIdTokens } = require('business/src/external-ids/refresh.ts');
      const { getExternalIdsLocal } = require('business/src/external-ids/localIndex.ts');
      const { getPlatform } = require('platform');
      return await refreshExternalIdTokens({ platform: await getPlatform(), db: await getExternalIdsLocal(), oldHasher, dryRun });
    };

    // Username token under the old pepper -> under the new one, for the users
    // this core hosts: the owner named by invitation/* consumedBy and by
    // access-index/* rows.
    const { rotateInvitationConsumers } = require('platform/src/invitationConsumers.ts');
    const { rotateAccessIndexOwners } = require('platform/src/accessIndex.ts');
    const emailsContainer = require('business/src/emails/container.ts');
    const { UNIQUE_FIELD: EMAIL_FIELD } = require('business/src/emails/constants.ts');
    const ownerRekeys = new Map();
    for (const user of ownedHere) {
      ownerRekeys.set(oldHasher.hashFor(USERNAME_FIELD, user.username), newHasher.hashFor(USERNAME_FIELD, user.username));
    }

    const dryRun = args.command === 'status' || args.dryRun;

    // The values each account holds in clear on this core: its unique account
    // fields, the addresses of its emails container (pending ones hold no
    // row: listed anyway, harmless), its aliases.
    const rows = emptyRotation();
    for (const user of ownedHere) {
      const uniqueValues = [];
      for (const field of uniqueFields) {
        if (field === USERNAME_FIELD || user[field] == null) continue;
        uniqueValues.push({ field, value: String(user[field]) });
      }
      for (const event of await emailsContainer.getRawEvents(user.id)) {
        if (typeof event?.content?.value === 'string') uniqueValues.push({ field: EMAIL_FIELD, value: event.content.value });
      }
      const aliases = await usersRepository.getAliasesForUserId(user.id);
      addRotations(rows, await rotateAccountRows(platformDB, { oldHasher, newHasher }, { username: user.username, uniqueValues, aliases }, thisCoreId, dryRun));
    }
    const accessIndex = await rotateAccessIndexOwners(platformDB, ownerRekeys, dryRun);
    const invitations = await rotateInvitationConsumers(platformDB, ownerRekeys, dryRun);
    const ext = await refreshExtIds(dryRun);

    const verb = dryRun ? 'to re-key' : 're-keyed';
    console.log('platform-pii-rotate: ' + (dryRun ? 'DRY-RUN (no writes)' : 'done.'));
    console.log('  user-core rows ' + verb + ':       ' + rows.userCore + ' (usernames), ' + rows.aliasUserCore + ' (aliases)');
    console.log('  user-unique rows ' + verb + ':     ' + rows.unique + ' (account fields, addresses), ' + rows.aliases + ' (aliases)');
    console.log('  user-indexed rows ' + verb + ':    ' + rows.indexed);
    console.log('  access-index rows ' + verb + ':    ' + accessIndex.rows + ' (of ' + accessIndex.accounts + ' user(s))');
    console.log('  invitation rows ' + verb + ':      ' + invitations.rows + ' (consumedBy, of ' + invitations.accounts + ' user(s))');
    console.log('  external ids ' + (dryRun ? 'to refresh' : 'refreshed') + ':       ' + ext.refreshed + ' (' + ext.fresh + ' already on the new pepper)');
    if (rows.signInBindings > 0) {
      console.log('  sign-in bindings ' + (dryRun ? 'to delete' : 'deleted') + ':     ' + rows.signInBindings +
        ' (sso-*: the subject is not held in clear, so they cannot be re-derived;');
      console.log('    a user links again at the next sign-in when the provider\'s address is a proved address of the');
      console.log('    account, else that sign-in is refused until the address is added and proved; rotating back');
      console.log('    to the old pepper does not bring them back: the backup taken before the rotation holds them)');
    }
    if (rows.userCoreMissing > 0) {
      console.log('  ! ' + rows.userCoreMissing + ' account(s) with no name -> core row under either pepper: none written;');
      console.log('    run `node bin/reconcile-user-cores.js` after the restart (it recreates them)');
    }
    if (rows.keptAsIs > 0) {
      console.log('  ! ' + rows.keptAsIs + ' unique row(s) with no value in clear on this core, moved to the new username token');
      console.log('    as they are: `node bin/reconcile-user-cores.js --fields` lists them as stale');
    }
    if (rows.conflicts > 0) {
      console.log('  ! ' + rows.conflicts + ' value(s) already held by another account under the new pepper: old row kept;');
      console.log('    run `node bin/reconcile-user-cores.js --fields` after the restart and read its report');
    }
    if (ext.namespaceMissing > 0 || ext.lostToOtherCore > 0 || ext.corrupt > 0) {
      console.log('  ! external ids: ' + ext.namespaceMissing + ' matching no namespace, ' + ext.lostToOtherCore +
        ' held by another core, ' + ext.corrupt + ' corrupt; run `node bin/reconcile-user-cores.js --ext-ids` and read its report');
    }
    console.log('  dns-record rows: stored in clear, unchanged (nothing to do).');
    await exitOnceWritten(0);
  } catch (err) {
    console.error('platform-pii-rotate: ' + ((err && err.stack) || err));
    await exitOnceWritten(1);
  }
})();

/** Multi-core only: keep users whose user-core row maps to this core, under
 *  the OLD pepper, or under the new one (a run that stopped after moving it).
 *  Filters out users that another core owns. */
async function filterUsersOwnedByCore (platformDB, users, thisCoreId, oldHasher, newHasher) {
  const kept = [];
  for (const user of users) {
    const homeCore = await platformDB.getUserCore(oldHasher.hashFor(USERNAME_FIELD, user.username)) ??
      await platformDB.getUserCore(newHasher.hashFor(USERNAME_FIELD, user.username));
    if (homeCore === thisCoreId) kept.push(user);
  }
  return kept;
}

function parseArgs (argv) {
  const args = { command: null, oldPepper: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--old-pepper') {
      args.oldPepper = argv[++i] || null;
    } else if (a === '--config') {
      i++; // file consumed by boiler at init
    } else if (a.startsWith('--')) {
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
    '  node bin/platform-pii-rotate.js status --old-pepper <BASE64>',
    '  node bin/platform-pii-rotate.js up     --old-pepper <BASE64>',
    '  node bin/platform-pii-rotate.js up     --old-pepper <BASE64> --dry-run',
    '',
    'Prerequisites:',
    '  - platform.piiMode: hashed',
    '  - platform.piiHmacKey already updated to the NEW pepper in config',
    '  - --old-pepper supplied via CLI (the outgoing pepper, base64 32 bytes)',
    '  - Cluster offline or writers paused; backup taken (bin/backup.js)',
    '',
    'Multi-core: run this on EVERY core in turn. Each core rotates the',
    'rows that reference users it hosts. After every core finishes,',
    'restart the cluster. On a joiner that layers a host-config file on top,',
    'pass it through: --config config/host-config.yml',
    '',
    'Re-keyed per account: name -> core rows (username and aliases), unique rows',
    '(account fields, every address of the emails container, aliases), indexed',
    'rows, breach-scope index rows, invitation consumers; and this core\'s external',
    'ids. Third-party sign-in bindings (sso-*) cannot be re-derived: they are',
    'deleted. A user links again at the next sign-in when the provider\'s address',
    'is a proved address of the account; otherwise that sign-in is refused until',
    'the address is added and proved on the account. Rotating back to the old',
    'pepper does not bring deleted bindings back (restore them from the backup',
    'taken before). A backup taken before the rotation holds platform rows (and',
    'a single account\'s sign-in bindings) under the old pepper: take a new one after.',
    '',
    'DNS records are stored in clear: a rotation leaves them as they are.',
    '',
    'Exit codes: 0 done (or nothing to do), 1 usage or error, 2 configuration',
    'refused, 3 no platform row found under --old-pepper nor under the new pepper',
    'for some account (a wrong --old-pepper): nothing written.',
    ''
  ].join('\n'));
}
