#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Operator tool: reconcile THIS core's slice of the shared name->core
// (`user-core/`) map with its local user index. Heals the two drift states
// the platform-wide username availability check and the routing (the
// embedded DNS included) are sensitive to:
//
//   - STALE self-row: a `user-core/` row points at THIS core but no local
//     user or alias owns the name (every user ever deleted before the routing
//     map was cleaned left one, and single-core-era rows can too). Left alone,
//     the name reports "taken" platform-wide forever. This tool deletes them.
//   - MISSING self-row: a live local user or alias has no routing row (data
//     that predates the map, a partial restore). Left alone, another core can
//     claim the name and hijack routing, and the user is unreachable via the
//     cross-core lookup. This tool recreates them (atomic claim, so a name a
//     DIFFERENT core legitimately holds is never clobbered).
//
// Rows pointing at OTHER cores are NEVER touched: each core owns only its own
// slice, so run this once PER CORE. It applies on a single core too, where the
// embedded DNS (`dns.active`) answers every name through this map: aliases
// (`randomAlias` accesses) and usernames taken by a username change on a single
// core got no row before the release that writes them, so they answered
// NXDOMAIN; run it once after upgrading such a core. Idempotent and safe to
// re-run. A registration claims its row before it indexes the user, so a row
// found stale is deleted only if it is still stale after a settle delay
// (--settle, default 10 s): a registration in flight keeps its row, and the
// tool can run with the API up. An empty local index facing
// rows of this core is refused (exit 3, nothing written, dry run included)
// unless --force-empty-local: it usually means a lost index or a wrong
// --config, and deleting would unroute every name of the core.
//
// Usage:
//   node bin/reconcile-user-cores.js            # delete stale + heal missing
//   node bin/reconcile-user-cores.js --dry-run  # report counts; do not write
//   node bin/reconcile-user-cores.js --config config/host-config.yml
//
// With --ext-ids it reconciles this core's external ids instead (the `ext-id/`
// rows that point here against the core's local table): stale rows deleted,
// missing rows re-claimed, ids of deleted accounts released, ids another core
// holds dropped locally, ids of a deleted namespace reported. Run it after a
// restore, after a crash during a claim, before moving a core, and on EVERY
// core after a switch between cleartext and hashed mode (it first brings the
// local rows to the current tokens; add `--old-pepper <BASE64>` for the
// hashed-to-cleartext direction). It also applies on a single core. Unlike the
// username pass, run it with this core's API STOPPED: an id is a credential
// with competing claimants, and a claim or release in flight during the run
// can be undone by it (a second run with the API stopped repairs that). An
// empty local table facing rows of this core is refused (exit 3) unless
// --force-empty-local: it usually means the table was lost, and deleting the
// rows would free every id of the core.
//
// With --emails it checks the email row of each of this core's accounts: a
// missing row (an account restored with `--user` by a release that wrote
// none) is claimed for the account, never over another holder; an account
// whose email another account holds is listed (no password reset or notice is
// mailed to it until its email is changed). --dry-run lists without claiming.
//
// With --address-alias-shape it writes nothing and lists this core's current
// usernames and aliases of the address-alias shape (`a-` + 8 letters or
// digits). Run it before upgrading to the release that mints address aliases:
// an alias of that shape is then a former username, which that release reads
// as an address alias of its account. Zero is the expected result.
//
// With --registrations it looks for what a registration that died midway
// left: account-store rows under an id the users index does not hold (on
// PostgreSQL), and indexed accounts with no password. It REPORTS by default
// (--dry-run is accepted and changes nothing). --apply clears the
// account-store rows that hold nothing else and are older than the grace
// (--grace <hours>, default 24), and erases an indexed account with no
// password only when named with --user-id <id> (repeatable) and still
// passing every check after the settle delay (--settle, default 60 s here).
// Anything else is listed, to resolve by hand. The stale routing rows of
// such a registration are the username pass's (above), which also releases
// the unique and indexed values their names held.
//
// With --cmc-retries it lists the CMC retry rows (`cmc-internal/retry-cmc`
// events) left under ids the users index does not hold: written after an
// account's erasure by releases that did not refuse such writes yet, each
// holds a counterparty's invite URL with its token (stored sealed by later
// releases while the row is pending). PostgreSQL only (on SQLite
// they stay in the erased account's directory). It REPORTS by default; --apply
// deletes the rows of an id that holds nothing else and has no erasure record,
// re-checking both in the delete itself. Never part of an upgrade: an empty
// users index facing such rows is refused (exit 3) unless --force-empty-local.
//
// With --fields it checks the unique and indexed platform rows of this core's
// accounts (`user-unique/`, `user-indexed/`) against their account stores:
// after a platform store lost or partly restored, the rows nothing else
// rebuilds. It REPORTS by default (--dry-run is accepted and changes nothing);
// --apply claims each missing unique row (account unique fields, the primary
// email and every extra email that is not pending, the aliases), never over
// another holder (a conflict, listed with its holders), and writes each
// missing or different indexed row, once a second read after the settle
// delay (--settle, default 10 s) still finds it so. --user-id <id>
// (repeatable) limits the pass to those accounts, report included. Nothing is
// deleted: rows an account owns but does not hold are listed only.
// Third-party sign-in bindings (`sso-*`) are platform-only and never written.
// An account whose store cannot be read is listed and never healed from; when
// most are, nothing is written. Exit 0 when clean or applied, 2 when
// conflicts remain, 3 on the empty-index refusal, 1 on a failure (an account
// that could not be read or reconciled).

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

// The settle delay an erasure of a named account (--apply --user-id) needs
// at least: below it the second look comes too soon to see a registration or
// restore in flight.
const MIN_ERASE_SETTLE_SECONDS = 10;

if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

// Multi-core joiners carry their PG / storage-path config in a host-config file
// layered on top via `--config`, exactly as `bin/master.js` does. Load it here
// too so the tool reads the same authoritative storage the running core uses.
const configFileArg = (() => {
  const i = process.argv.indexOf('--config');
  return i !== -1 && process.argv[i + 1] != null ? process.argv[i + 1] : null;
})();
// Boiler silently skips a missing file: refuse instead of reconciling the wrong storage.
if (process.argv.includes('--config') &&
    (configFileArg == null || configFileArg.startsWith('-') ||
     !require('fs').existsSync(path.resolve(process.cwd(), configFileArg)))) {
  console.error(`--config: file not found: ${configFileArg ?? '(missing <file>)'}`);
  process.exit(1);
}

require('@pryv/boiler').init({
  appName: 'reconcile-user-cores',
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
    // The registrations pass inits the audit (syslog socket path).
    scope: 'default-audit-path',
    file: path.resolve(__dirname, '../config/plugins/default-path.js')
  }, {
    plugin: require('../config/plugins/core-identity')
  }, ...(configFileArg != null
    ? [{ scope: 'host-config', file: path.resolve(process.cwd(), configFileArg) }]
    : [])]
});

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();

    // The registrations pass can erase an account: the same initialisation
    // as bin/backup.js (the user directories, then the storages, then the
    // audit when active).
    if (args.registrations) await require('storage').userLocalDirectory.init();
    await require('storages').init(config);
    // An erasure records the account in the erasure ledger under a key derived
    // from the key root: refused when it is not the platform's (never writes the row).
    await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: require('storages').platformDB, config, tool: 'bin/reconcile-user-cores.js' });
    if (args.registrations && config.get('audit:active')) await require('audit').default.init();
    const { getPlatform } = require('platform');
    const platform = await getPlatform();
    const { getUsersRepository } = require('business/src/users/index.ts');
    const usersRepository = await getUsersRepository();

    if (args.registrations) {
      const s = await usersRepository.reconcileUnfinishedRegistrations({
        apply: args.apply,
        userIds: args.userIds,
        graceSeconds: args.graceHours == null ? undefined : args.graceHours * 3600,
        settleMs: args.settleSeconds == null ? undefined : args.settleSeconds * 1000,
        forceEmptyLocal: args.forceEmptyLocal
      });
      printRegistrationsSummary(s, platform.coreId);
      if (s.refusedEmptyLocal === true) await exitOnceWritten(3);
      await exitOnceWritten(s.noPassword.some((c) => c.status === 'failed') ? 1 : 0);
    }

    if (args.fields) {
      const s = await usersRepository.reconcileFieldRows({
        apply: args.apply,
        userIds: args.userIds,
        settleMs: args.settleSeconds == null ? undefined : args.settleSeconds * 1000,
        forceEmptyLocal: args.forceEmptyLocal
      });
      printFieldsSummary(s, platform.coreId);
      await exitOnceWritten(fieldsExitCode(s));
    }

    if (args.cmcRetries) {
      const s = await usersRepository.reconcileCmcRetryOrphans({ apply: args.apply, forceEmptyLocal: args.forceEmptyLocal });
      printCmcRetriesSummary(s, platform.coreId);
      await exitOnceWritten(s.refusedEmptyLocal === true ? 3 : 0);
    }

    if (args.extIds) {
      const { getExternalIdsService } = require('business/src/external-ids/service.ts');
      const { getUsersLocalIndex } = require('storage');
      const usersIndex = await getUsersLocalIndex();
      const service = await getExternalIdsService();
      let oldHasher = null;
      if (args.oldPepper != null) {
        const { PiiHasher } = require('platform/src/PiiHasher.ts');
        oldHasher = new PiiHasher(args.oldPepper, config.get('platform:piiAlgorithm') || undefined);
      }
      const s = await service.reconcile({
        dryRun: args.dryRun,
        forceEmptyLocal: args.forceEmptyLocal,
        oldHasher,
        userExists: async (userId) => (await usersIndex.getNameForId(userId)) != null
      });
      console.log('reconcile-user-cores --ext-ids: ' + (args.dryRun ? 'DRY-RUN (no writes)' : 'applied') +
        ' on core "' + platform.coreId + '"');
      console.log('  local ids                 ' + s.localRows);
      console.log('  tokens refreshed          ' + s.refreshed);
      if (s.corruptTokens > 0) {
        console.log('  ! corrupt tokens          ' + s.corruptTokens + ' (a value token that does not match its blinded value)');
      }
      console.log('  stale rows deleted        ' + s.staleDeleted);
      console.log('  ids of deleted accounts   ' + s.orphanUsersReleased);
      console.log('  missing rows re-claimed   ' + s.missingHealed);
      console.log('  lost to another core      ' + s.lostToOtherCore);
      console.log('  namespace missing (kept)  ' + s.namespaceMissing);
      if (s.refusedEmptyLocal === true) {
        console.log('    ! REFUSED: this core\'s external-ids table is empty while the platform holds ids for ' +
          'this core. That is more likely a lost table (a partial restore, a wrong --config) than ids ' +
          'nobody holds, and deleting the rows would free every id of this core. Nothing was deleted. ' +
          'Check the core\'s storage; if the table is really meant to be empty, run again with --force-empty-local.');
        await exitOnceWritten(3);
      }
      if (s.namespaceMissing > 0) {
        console.log('    ! some local ids match no namespace: after a pepper rotation or a switch from ' +
          'hashed to cleartext mode, run again with --old-pepper <retired pepper>; otherwise restore the ' +
          'namespace row (with its salt) from a backup, or release those ids');
      }
      await exitOnceWritten(0);
    }

    if (args.addressAliasShape) {
      const s = await usersRepository.scanAddressAliasShape();
      console.log('reconcile-user-cores --address-alias-shape: read only, on core "' + platform.coreId + '"');
      console.log('  usernames of that shape ' + s.usernames.length + (s.usernames.length > 0 ? ': ' + s.usernames.join(', ') : ''));
      console.log('  aliases of that shape   ' + s.aliases.length +
        (s.aliases.length > 0 ? ': ' + s.aliases.map((a) => a.alias + ' (account ' + a.username + ')').join(', ') : ''));
      if (s.aliases.length > 0) {
        console.log('    ! before the upgrade these are former usernames: from the release that mints address ' +
          'aliases on, each is read as an address alias of its account (listed, counted in its budget, ' +
          'deletable by the owner, adoptable by an OAuth consent)');
      }
      await exitOnceWritten(0);
    }

    if (args.emails) {
      const s = await usersRepository.reconcileEmailRows(args.dryRun);
      console.log('reconcile-user-cores --emails: ' + (args.dryRun ? 'DRY-RUN (no writes)' : 'applied') +
        ' on core "' + platform.coreId + '"');
      console.log('  accounts with an email  ' + s.scanned);
      console.log('  email row missing       ' + s.missing.length + (s.missing.length > 0 ? ': ' + s.missing.join(', ') : ''));
      console.log('  email row claimed       ' + s.claimed.length);
      console.log('  held by another account ' + s.heldElsewhere.length + (s.heldElsewhere.length > 0 ? ': ' + s.heldElsewhere.join(', ') : ''));
      for (const [name, holders] of Object.entries(s.heldBy ?? {})) {
        if (holders.length === 0) continue;
        console.log('    - ' + name + ': also held by ' + holders.map((h) => h.holder + ' as "' + h.spelling + '"').join(', '));
      }
      if (s.heldElsewhere.length > 0) {
        console.log('    ! no password reset or notice is mailed to these accounts until their email is changed' +
          ' (two accounts listed against each other share one address in two cases: change the email of one of them)');
      }
      if (s.failed.length > 0) {
        console.log('  could not be read        ' + s.failed.length + ': ' + s.failed.join(', ') + ' (see the log; run again)');
        await exitOnceWritten(1);
      }
      await exitOnceWritten(0);
    }

    const summary = await usersRepository.reconcileUserCoreMap(args.dryRun,
      { forceEmptyLocal: args.forceEmptyLocal, settleMs: args.settleSeconds == null ? undefined : args.settleSeconds * 1000 });

    console.log('reconcile-user-cores: ' + (args.dryRun ? 'DRY-RUN (no writes)' : 'applied') +
      ' on core "' + platform.coreId + '"');
    console.log('  map rows scanned        ' + summary.scanned);
    console.log('  other-core rows skipped ' + summary.skippedOtherCore);
    console.log('  self-rows (this core)   ' + (summary.scanned - summary.skippedOtherCore));
    console.log((args.dryRun ? '  stale rows to delete    ' : '  stale rows deleted      ') + summary.deleted.length);
    console.log('  kept (registered while  ' + summary.inFlight.length);
    console.log('        the run settled)');
    console.log((args.dryRun ? '  platform rows to release ' : '  platform rows released  ') + summary.platformRowsReleased +
      ' (unique and indexed values the stale names held)');
    console.log('  missing rows healed     ' + summary.healed.length);
    console.log('  conflicts (unhealable)  ' + summary.conflicts.length);
    for (const c of summary.conflicts) {
      console.log('    ! "' + c.username + '" is owned locally but routed to ' + c.coreId +
        ' — resolve by hand (this tool never overwrites another core\'s claim)');
    }
    if (summary.refusedEmptyLocal === true) {
      console.log('    ! REFUSED: this core\'s users index is empty while the platform routes names to ' +
        'this core. That is more likely a lost index (a partial restore, a wrong --config) than a core ' +
        'with no account left, and deleting the rows would unroute every name of this core. Nothing was ' +
        'deleted. Check the core\'s storage; if the index is really meant to be empty, run again with ' +
        '--force-empty-local.');
      await exitOnceWritten(3);
    }
    await exitOnceWritten(0);
  } catch (err) {
    console.error('reconcile-user-cores: ' + ((err && err.stack) || err));
    await exitOnceWritten(1);
  }
})();

const ORPHAN_REASONS = {
  'has-password': 'has a password: a completed account whose index row is missing, resolve by hand',
  'has-store-key-values': 'has store key-values: resolve by hand',
  'holds-data': 'holds events, streams, accesses, profile or webhooks: resolve by hand',
  'erasure-record': 'an erasure of this id is unfinished: its resume completes it',
  recent: 'newest account field younger than the grace: run again later',
  indexed: 'indexed, or its rows gone, meanwhile: left alone'
};
const NO_PASSWORD_STATUS = {
  repairable: 'erased with --apply',
  repaired: 'erased',
  'not-named': 'erased only when named: --apply --user-id <id>, once checked by hand',
  'holds-data': 'holds data (a restore in flight or an account in use): restore it again with --overwrite, set a password, or delete it',
  'erasure-record': 'an erasure of this account is unfinished: a running core completes it (its account auto-deletion ' +
    'sweep, active even with auto-deletion off, resumes unfinished erasures 15 min after they stop)',
  recent: 'newest account field younger than the grace: run again later',
  'no-age-signal': 'no account field, so no age: needs --settle 60 or more',
  'in-flight': 'got a password while the run settled (a registration or restore in flight): kept',
  gone: 'no longer indexed under this name (deleted or renamed meanwhile): left alone',
  failed: 'erasure failed midway (see the log): its record of the erasure in progress stays and a running core completes ' +
    'it (its account auto-deletion sweep, 15 min after the erasure stopped)'
};

function formatAge (seconds) {
  if (seconds == null) return 'none';
  if (seconds < 3600) return Math.round(seconds / 60) + ' min';
  if (seconds < 2 * 86400) return (seconds / 3600).toFixed(1) + ' h';
  return Math.round(seconds / 86400) + ' d';
}

function printRegistrationsSummary (s, coreId) {
  console.log('reconcile-user-cores --registrations: ' + (s.applied ? 'applied' : 'DRY-RUN (no writes)') +
    ' on core "' + coreId + '"');
  console.log('  grace                   ' + (s.graceSeconds / 3600) + ' h (newest account field)');
  console.log('  settle                  ' + (s.settleMs / 1000) + ' s' +
    (s.settleMs < 60000 ? ' (below 60 s: an account with no account field is not erased, the settle is its only guard)' : ''));
  if (s.accountStoreChecked) {
    console.log('  account-store rows with no index row: ' + s.accountStoreOrphans.length + ' id(s)');
    for (const o of s.accountStoreOrphans) {
      const what = o.cleared === true
        ? 'cleared'
        : (o.repairable ? 'cleared with --apply' : (ORPHAN_REASONS[o.reason] ?? o.reason));
      console.log('    - ' + o.userId + ': ' + o.accountFields + ' account fields, ' + o.passwords + ' passwords, ' +
        o.storeKeyValues + ' store key-values, newest field ' + formatAge(o.newestFieldAgeSeconds) + ': ' + what);
    }
  } else {
    console.log('  account-store rows with no index row: not listed on this engine (its account files go with the user directory)');
  }
  if (s.refusedEmptyLocal === true) {
    console.log('    ! REFUSED: this core\'s users index is empty while the account store holds rows. That is more ' +
      'likely a lost index (a partial restore, a wrong --config) than rows nobody holds. Nothing was deleted. Check ' +
      'the core\'s storage; if the index is really meant to be empty, run again with --force-empty-local.');
    return;
  }
  console.log('  indexed accounts with no password: ' + s.noPassword.length + ' of ' + s.indexedAccounts);
  if (s.mostIndexWithoutPassword) {
    console.log('    ! MOST OF THE INDEX HAS NO PASSWORD: that is more likely account storage this run cannot read ' +
      '(a wrong storage path, an unmounted user directory, a wrong --config) than failed registrations. Check the ' +
      'core\'s storage before naming any of these accounts with --user-id: an erasure would delete real accounts.');
  }
  for (const c of s.noPassword) {
    console.log('    - ' + c.userId + ' "' + c.username + '": ' + c.accountFields + ' account fields, newest field ' +
      formatAge(c.newestFieldAgeSeconds) + ': ' + (NO_PASSWORD_STATUS[c.status] ?? c.status));
  }
  if (s.namedNotCandidates.length > 0) {
    console.log('  named, not an indexed account with no password (left alone): ' + s.namedNotCandidates.join(', '));
  }
  if (s.noPassword.some((c) => c.status === 'repaired')) {
    console.log('    ! if this core\'s API is running, restart it: its workers may keep the erased names cached as taken ' +
      'until the entries age out (this tool\'s cache invalidation may not reach them)');
  }
}

const CMC_RETRY_REASONS = {
  'has-account-store': 'has account fields or a password: an account whose index row is missing, resolve by hand',
  'holds-data': 'holds other data (events, streams, accesses, profile or webhooks): not an erased account, resolve by hand',
  'erasure-record': 'an erasure of this id is unfinished: its resume completes it',
  indexed: 'indexed, or its rows gone, meanwhile: left alone'
};

function printCmcRetriesSummary (s, coreId) {
  console.log('reconcile-user-cores --cmc-retries: ' + (s.applied ? 'applied' : 'DRY-RUN (no writes)') + ' on core "' + coreId + '"');
  if (!s.checked) {
    console.log('  not listed on this engine (on SQLite the rows stay in the erased account\'s directory)');
    return;
  }
  console.log('  ids with CMC retry rows and no index row: ' + s.orphans.length);
  for (const o of s.orphans) {
    const what = o.deleted != null
      ? o.deleted + ' deleted'
      : (o.repairable ? 'deleted with --apply' : (CMC_RETRY_REASONS[o.reason] ?? o.reason ?? 'left alone'));
    console.log('    - ' + o.userId + ': ' + o.events + ' retry rows, ' + o.otherEvents + ' other events: ' + what);
  }
  if (s.refusedEmptyLocal === true) {
    console.log('    ! REFUSED: this core\'s users index is empty while the events table holds CMC retry rows. That is more ' +
      'likely a lost index (a partial restore, a wrong --config) than erased accounts. Nothing was deleted. Check the ' +
      'core\'s storage; if the index is really meant to be empty, run again with --force-empty-local.');
  }
}

const FIELD_ROW_STATUS = {
  'to-heal': 'to heal with --apply',
  healed: 'healed',
  changed: 'changed meanwhile (no longer missing or different, or the account changed): not written',
  conflict: 'claimed by another account meanwhile: not written',
  released: 'written, then taken back: the account was deleted or renamed meanwhile'
};
const FIELD_SKIP_REASONS = {
  gone: 'no longer indexed under this name (deleted or renamed meanwhile)',
  'erasure-record': 'an erasure of this account is unfinished: its rows belong to the erasure',
  'other-core': 'its name is routed to another core: that core\'s account'
};

function printFieldsSummary (s, coreId) {
  console.log('reconcile-user-cores --fields: ' + (s.applied ? 'applied' : 'DRY-RUN (no writes)') + ' on core "' + coreId + '"');
  if (s.refusedEmptyLocal === true) {
    console.log('    ! REFUSED: this core\'s users index is empty while the platform routes names to this core. That is ' +
      'more likely a lost index (a partial restore, a wrong --config) than a core with no account left. Nothing was ' +
      'written. Check the core\'s storage; if the index is really meant to be empty, run again with --force-empty-local.');
    return;
  }
  if (s.applied) console.log('  settle                  ' + (s.settleMs / 1000) + ' s');
  console.log('  accounts read           ' + s.accounts);
  console.log('  rows to heal            ' + s.rows.length +
    ' (' + s.rows.filter((r) => r.issue === 'missing').length + ' missing, ' +
    s.rows.filter((r) => r.issue === 'different').length + ' indexed rows holding another value)');
  if (s.applied) {
    const count = (status) => s.rows.filter((r) => r.status === status).length;
    console.log('  rows healed             ' + count('healed') + ' (changed meanwhile ' + count('changed') +
      ', claimed by another account meanwhile ' + count('conflict') + ', taken back ' + count('released') +
      ', not written ' + count('to-heal') + ')');
  }
  for (const r of s.rows) {
    console.log('    - ' + r.username + ' (' + r.userId + '): ' + r.field + ' (' + r.kind + ', ' + r.issue + '): ' +
      (FIELD_ROW_STATUS[r.status] ?? r.status));
  }
  console.log('  conflicts               ' + s.conflicts.length);
  for (const c of s.conflicts) {
    console.log('    ! ' + c.username + ' (' + c.userId + '): its ' + c.field + ' (' + c.kind + ') is held by ' + c.heldBy.join(', ') +
      ': resolve by hand (this tool never writes over another holder)');
  }
  console.log('  rows owned, not held    ' + s.stale.length + ' (listed only, never deleted)');
  for (const st of s.stale) console.log('    - ' + st.username + ' (' + st.userId + '): ' + st.field + ' (' + st.kind + ')');
  if (s.skipped.length > 0) {
    console.log('  accounts left alone     ' + s.skipped.length);
    for (const k of s.skipped) console.log('    - ' + k.username + ' (' + k.userId + '): ' + (FIELD_SKIP_REASONS[k.reason] ?? k.reason));
  }
  if (s.unknownUserIds.length > 0) console.log('  named, not indexed      ' + s.unknownUserIds.join(', '));
  if (s.unreadable.length > 0) {
    console.log('  unreadable accounts     ' + s.unreadable.length + ' (never healed from)');
    for (const u of s.unreadable) console.log('    - ' + u.username + ' (' + u.userId + '): ' + u.reason);
  }
  if (s.mostUnreadable) {
    console.log('    ! MOST ACCOUNTS CANNOT BE READ: that is more likely account storage this run cannot reach (a wrong ' +
      'storage path, an unmounted user directory, a wrong --config) than damaged accounts. Nothing was written. Check ' +
      'the core\'s storage first.');
  }
  if (s.failed.length > 0) {
    console.log('  could not be reconciled ' + s.failed.length + ': ' + s.failed.map((f) => f.username).join(', ') + ' (see the log; run again)');
  }
}

function fieldsExitCode (s) {
  if (s.refusedEmptyLocal === true) return 3;
  if (s.failed.length > 0 || s.unreadable.length > 0 || s.mostUnreadable) return 1;
  if (s.conflicts.length > 0) return 2;
  return 0;
}

function parseArgs (argv) {
  const args = { dryRun: false, extIds: false, emails: false, addressAliasShape: false, oldPepper: null, forceEmptyLocal: false, settleSeconds: null, registrations: false, cmcRetries: false, fields: false, apply: false, userIds: [], graceHours: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--registrations') args.registrations = true;
    else if (a === '--fields') args.fields = true;
    else if (a === '--cmc-retries') args.cmcRetries = true;
    else if (a === '--apply') args.apply = true;
    else if (a === '--user-id') {
      const value = argv[++i];
      if (value == null || value.startsWith('-') || value === '') {
        console.error('--user-id: missing <id>');
        process.exit(1);
      }
      args.userIds.push(value);
    } else if (a === '--grace') {
      const value = argv[++i];
      if (value == null || !/^\d+(\.\d+)?$/.test(value)) {
        console.error('--grace: expects a number of hours');
        process.exit(1);
      }
      args.graceHours = Number(value);
    } else if (a === '--ext-ids') args.extIds = true;
    else if (a === '--emails') args.emails = true;
    else if (a === '--address-alias-shape') args.addressAliasShape = true;
    else if (a === '--force-empty-local') args.forceEmptyLocal = true;
    else if (a === '--settle') {
      const value = argv[++i];
      args.settleSeconds = Number(value);
      if (value == null || !/^\d+$/.test(value)) {
        console.error('--settle: expects a whole number of seconds');
        process.exit(1);
      }
    } else if (a === '--old-pepper') {
      args.oldPepper = argv[++i];
      if (args.oldPepper == null || args.oldPepper.startsWith('-')) {
        console.error('--old-pepper: missing <BASE64>');
        process.exit(1);
      }
    } else if (a === '--config') { i++; /* file consumed by boiler at init */ } else {
      console.error('Unknown option: ' + a);
      process.exit(1);
    }
  }
  if (args.emails && args.extIds) {
    console.error('--emails and --ext-ids are separate passes: run the tool once with each');
    process.exit(1);
  }
  if (args.addressAliasShape && (args.emails || args.extIds)) {
    console.error('--address-alias-shape is a separate, read-only pass: run it alone');
    process.exit(1);
  }
  if (args.registrations && (args.emails || args.extIds || args.addressAliasShape)) {
    console.error('--registrations is a separate pass: run it alone');
    process.exit(1);
  }
  if (args.cmcRetries && (args.registrations || args.emails || args.extIds || args.addressAliasShape)) {
    console.error('--cmc-retries is a separate pass: run it alone');
    process.exit(1);
  }
  if (args.cmcRetries && (args.userIds.length > 0 || args.graceHours != null || args.settleSeconds != null || args.oldPepper != null)) {
    console.error('--user-id, --grace, --settle and --old-pepper belong to other passes, not to --cmc-retries');
    process.exit(1);
  }
  if (args.fields && (args.registrations || args.cmcRetries || args.emails || args.extIds || args.addressAliasShape)) {
    console.error('--fields is a separate pass: run it alone');
    process.exit(1);
  }
  if (args.fields && (args.graceHours != null || args.oldPepper != null)) {
    console.error('--grace and --old-pepper belong to other passes, not to --fields');
    process.exit(1);
  }
  // A flag the pass run does not read is refused, never ignored.
  if (args.settleSeconds != null && (args.emails || args.extIds || args.addressAliasShape)) {
    console.error('--settle belongs to the username pass, --registrations and --fields, not to --emails, --ext-ids or --address-alias-shape');
    process.exit(1);
  }
  if (args.oldPepper != null && !args.extIds) {
    console.error('--old-pepper belongs to the --ext-ids pass');
    process.exit(1);
  }
  if (args.forceEmptyLocal && (args.emails || args.addressAliasShape)) {
    console.error('--force-empty-local does not go with --emails or --address-alias-shape (they never delete a row)');
    process.exit(1);
  }
  if (!args.registrations && !args.cmcRetries && !args.fields && args.apply) {
    console.error('--apply belongs to the --registrations and --cmc-retries passes (and to --fields)');
    process.exit(1);
  }
  if (!args.registrations && ((args.userIds.length > 0 && !args.fields) || args.graceHours != null)) {
    console.error('--user-id and --grace belong to the --registrations pass (--user-id also to --fields)');
    process.exit(1);
  }
  if (args.apply && args.dryRun) {
    console.error('--apply and --dry-run contradict each other');
    process.exit(1);
  }
  // --fields: --user-id alone limits the report to those accounts.
  if (args.userIds.length > 0 && !args.apply && !args.fields) {
    console.error('--user-id names the accounts --apply may erase: without --apply nothing is erased, the report lists every account');
    process.exit(1);
  }
  if (args.registrations && args.userIds.length > 0 && args.settleSeconds != null && args.settleSeconds < MIN_ERASE_SETTLE_SECONDS) {
    console.error('--settle: erasing a named account (--apply --user-id) needs ' + MIN_ERASE_SETTLE_SECONDS +
      ' s or more, so that a registration or restore in flight is seen before the erasure');
    process.exit(1);
  }
  return args;
}

function printUsage (stream) {
  stream.write([
    'Usage:',
    '  node bin/reconcile-user-cores.js            # delete stale + heal missing self-rows',
    '  node bin/reconcile-user-cores.js --dry-run  # report counts; do not write',
    '  node bin/reconcile-user-cores.js --force-empty-local',
    '                                              # allow deleting this core\'s rows when its',
    '                                              # users index is empty (refused, exit 3, otherwise)',
    '  node bin/reconcile-user-cores.js --settle <seconds>',
    '                                              # how long a row must stay stale before it',
    '                                              # is deleted (default 10; 0 = one snapshot)',
    '  node bin/reconcile-user-cores.js --ext-ids [--old-pepper <BASE64>] [--dry-run]',
    '                                              # reconcile this core\'s external ids',
    '                                              # (--old-pepper: the retired pepper, after',
    '                                              # a rotation or a hashed-to-cleartext switch;',
    '                                              # run with this core\'s API stopped;',
    '                                              # --force-empty-local: allow deleting this',
    '                                              # core\'s rows when its local table is empty)',
    '  node bin/reconcile-user-cores.js --emails [--dry-run]',
    '                                              # claim the missing email rows of this core\'s',
    '                                              # accounts (never over another holder); list',
    '                                              # the accounts whose email another account holds',
    '                                              # (safe with this core\'s API running: it never',
    '                                              # deletes nor overwrites a row)',
    '  node bin/reconcile-user-cores.js --address-alias-shape',
    '                                              # list this core\'s usernames and aliases of the',
    '                                              # address-alias shape (a- + 8 letters or digits);',
    '                                              # read only, safe with the API running; run it',
    '                                              # before upgrading to the release that mints',
    '                                              # address aliases',
    '  node bin/reconcile-user-cores.js --registrations [--grace <hours>] [--settle <seconds>]',
    '                                              # report what unfinished registrations left:',
    '                                              # account-store rows with no index row',
    '                                              # (PostgreSQL) and indexed accounts with no',
    '                                              # password; writes nothing (--dry-run is a',
    '                                              # no-op here); --grace default 24, --settle',
    '                                              # default 60',
    '  node bin/reconcile-user-cores.js --registrations --apply [--user-id <id>]...',
    '                                              # clear the account-store rows that hold',
    '                                              # nothing else and are older than the grace;',
    '                                              # erase the indexed accounts with no password',
    '                                              # named with --user-id (repeatable) that still',
    '                                              # pass every check; list the others (with',
    '                                              # --user-id, --settle must be 10 or more)',
    '  node bin/reconcile-user-cores.js --cmc-retries [--apply]',
    '                                              # list the CMC retry rows left under ids the',
    '                                              # users index lacks (erased accounts; each',
    '                                              # holds a counterparty\'s invite URL); --apply',
    '                                              # deletes those of ids holding nothing else and',
    '                                              # with no erasure record (PostgreSQL only)',
    '  node bin/reconcile-user-cores.js --fields [--apply] [--user-id <id>]... [--settle <seconds>]',
    '                                              # check the unique and indexed platform rows',
    '                                              # of this core\'s accounts against their',
    '                                              # account stores (after a platform store lost',
    '                                              # or partly restored); reports by default',
    '                                              # (--dry-run is a no-op here); --apply claims',
    '                                              # the missing unique rows (never over another',
    '                                              # holder: conflicts listed) and writes the',
    '                                              # missing or different indexed rows still so',
    '                                              # after the settle (default 10); deletes',
    '                                              # nothing (rows not held are listed); exit 2',
    '                                              # when conflicts remain; best run with this',
    '                                              # core\'s API stopped',
    '',
    'A flag the pass run does not read (--settle, --old-pepper, --force-empty-local,',
    '--apply, --user-id, --grace) is refused.',
    '',
    'On a multi-core joiner that layers a host-config file (PG host, storage',
    'paths) on top, pass it through so the tool reads the same storage:',
    '  node bin/reconcile-user-cores.js --config config/host-config.yml',
    '',
    'Run once PER CORE (touches only rows that point at the core it runs on).',
    'Applies on a single core too. Safe to re-run and to run with the API up: a',
    'stale row is deleted only if it is still stale after the settle delay, so a',
    'registration in flight keeps its row.',
    ''
  ].join('\n'));
}
