#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Access tokens and personal session ids at rest: the core stores a keyed hash
// (the lookup key) and an encrypted copy, never the clear value. The stored
// access `integrity`, the endpoint of pending deletion notices, the peer
// endpoints of consent relationships, the webhook signing secrets and the
// credentials kept by the account-delegation records are sealed under the
// same key. This tool reports the stored form and runs the operator passes.
// Run `unprotect` and `rekey` with the core stopped.
//
// Usage:
//   node bin/access-tokens.js status
//   node bin/access-tokens.js seal-records
//   node bin/access-tokens.js rekey --previous-key-file <path>
//   node bin/access-tokens.js rekey --from-key-root-previous
//   node bin/access-tokens.js unprotect --yes
//
// A core started with `--config <file>` runs this tool with the same
// `--config <file>`, so it reads and writes that core's own storage with its keys.

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');
const fs = require('fs');
const yaml = require('js-yaml');

const USAGE = `Usage:
  node bin/access-tokens.js status
  node bin/access-tokens.js seal-records
  node bin/access-tokens.js rekey --previous-key-file <path>
  node bin/access-tokens.js rekey --from-key-root-previous
  node bin/access-tokens.js unprotect --yes

Commands:
  status      Rows per stored form: in clear, protected under the configured key,
              protected under another key (by key id), for access tokens, sessions,
              access integrity values (accessIntegrity), the peer endpoints of
              consent relationships (accessPeerEndpoints; "clear": still in
              clientData, moved by the next start on PostgreSQL when
              migrations.autoRunOnStart is on, else by node bin/migrate.js up;
              at the next use of the account's database on SQLite; "notOpening":
              values under the configured key that do not open bound to their
              access, the first ones listed: copied, tampered, or not rebound yet),
              the webhook signing
              secrets (webhookSecrets), the endpoints of pending
              deletion notices (deletionNotices) and the credentials of the
              account-delegation records (delegationRecords: values per stored
              form, and historyClear, the records with a history version still
              holding a clear value). PostgreSQL also lists the
              access rows in clear (accessesInClear): after a start, the ones the
              conversion left because another live access of the same user holds
              the same token; delete one of the two, the next start converts the
              other. Writes nothing of its own (on SQLite the first use of a user
              database in this run converts it as a core would, the peer
              endpoints' rebind included while the v4 walk is pending). Reads
              every account's delegation records: slower on a large core.
  seal-records
              Seals the credentials of the account-delegation records still in
              clear (written by an earlier release; a record in use is sealed at
              its first read). Run once after the upgrade, then check status.
              Idempotent. May run with the core started.
  rekey       Re-hash and re-seal under the configured key the rows protected under
              the previous one (tokens, session ids, integrity values, peer
              endpoints, webhook secrets, notice endpoints, delegation records),
              after auth.accessTokensKey was set or changed (or an admin key
              changed before auth.keyRoot was set). The core refuses to start until
              this is done. The file holds the previous value of the setting that
              was in use (either form is recognised). Idempotent. Core stopped.
              After a declared change of the key root (bin/keys.js change-root
              begin, then auth.keyRoot set to the new root and auth.keyRootPrevious
              to the former one on this core), --from-key-root-previous takes the
              previous key from auth.keyRootPrevious instead of a file (on a core
              with its own auth.accessTokensKey the tokens are not under the root:
              it then finds nothing to re-key).
              A pending deletion notice under a key not given (or not re-keyed)
              is not refused at start: it is retired unsent. A delegation record
              under a key not given does not refuse the start: its credential
              reads absent (the delegation is made again).
  unprotect   Rollback aid, before starting an image that does not protect tokens
              at rest: writes the clear tokens, session ids, access integrity
              values, webhook secrets, notice endpoints and the credentials of
              the delegation records back, writes the peer
              endpoints of consent relationships back into clientData (their
              integrity re-hashed) and restores the clear-token index.
              Start the previous image right after, without
              starting this image again (its start protects the rows again; the
              tools of this image, status and backup included, leave them in
              clear). Core stopped.

The delegation records' passes never stop the other passes: an account whose
records cannot be processed is listed and the exit code is 2.

Flags:
  --previous-key-file <path>   (rekey) file holding the previous key value
  --from-key-root-previous     (rekey) the previous key is auth.keyRootPrevious
  --yes                        (unprotect) confirm
  --config <file>              the configuration file the core is started with
                               (as for bin/master.js)
  -h, --help                   print this help
`;

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}

// Boiler loads a `--config <file>` itself, above every other scope, as for
// `bin/master.js`; the extra scope below mirrors `bin/integrity-check.js`.
const configFileArg = (() => {
  const i = argv.indexOf('--config');
  return i !== -1 && argv[i + 1] != null ? argv[i + 1] : null;
})();
// Boiler silently skips a missing file: refuse instead of acting on the wrong storage or key.
if (argv.includes('--config') &&
    (configFileArg == null || configFileArg.startsWith('-') ||
     !fs.existsSync(path.resolve(process.cwd(), configFileArg)))) {
  console.error(`--config: file not found: ${configFileArg ?? '(missing <file>)'}`);
  process.exit(1);
}

require('@pryv/boiler').init({
  appName: 'access-tokens',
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
    const args = parseArgs(argv);
    if (args.command == null) {
      process.stderr.write(USAGE);
      await exitOnceWritten(1);
    }
    let candidates = null;
    if (args.command === 'rekey') {
      if ((args.previousKeyFile == null) === !args.fromKeyRootPrevious) {
        throw new Error('rekey needs --previous-key-file <path> or --from-key-root-previous (one of the two)');
      }
      if (args.previousKeyFile != null) {
        const { candidateProtectionsFromKeyText } = require('business/src/accesses/tokenProtection.ts');
        candidates = candidateProtectionsFromKeyText(fs.readFileSync(args.previousKeyFile, 'utf8'));
        if (candidates.length === 0) throw new Error('the previous key file is empty');
      }
    } else if (args.fromKeyRootPrevious) {
      throw new Error('--from-key-root-previous goes with rekey');
    }
    if (args.command === 'unprotect' && !args.yes) {
      throw new Error('unprotect writes the clear tokens back into the database: confirm with --yes');
    }

    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    if (args.fromKeyRootPrevious) {
      // The previous root as a key root string, used as is (never trimmed nor decoded, as auth.keyRoot).
      const previous = require('business/src/keys/keyRoot.ts').readKeyRootPrevious(config);
      if (previous == null) throw new Error('--from-key-root-previous: auth.keyRootPrevious is not set in this configuration');
      candidates = [require('business/src/accesses/tokenProtection.ts').createTokenProtection(previous.ikm)];
    }
    const storages = require('storages');
    await storages.init(config);
    // Refused when the key root is not the platform's (read-only: never writes the row).
    const keyRoot = await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: storages.platformDB, config, tool: 'bin/access-tokens.js' });
    if (args.fromKeyRootPrevious && keyRoot.previous !== 'recorded') {
      console.error('Note: auth.keyRootPrevious is not a root the platform row records (a change finished, or a wrong value): ' +
        'only rows under it are re-keyed, others are left as they are.');
    }
    const tokensAtRest = storages.getTokensAtRest();
    // The delegation records' passes never stop the storage passes: a failure
    // there (the mall, the users index, one account's records) is reported and
    // makes the exit code 2, the storage pass runs and reports all the same.
    let records = null;
    let recordsIncomplete = false;
    try {
      records = await delegationRecords(config);
    } catch (err) {
      console.error('Delegation records not processed: ' + err.message);
      recordsIncomplete = true;
    }
    async function recordPass (fn) {
      if (records == null) return null;
      try {
        const res = await fn(records);
        const failed = res?.failed ?? res?.failedAccounts ?? [];
        if (failed.length > 0) {
          recordsIncomplete = true;
          console.error('The delegation records of these accounts could not be processed (user id, error):');
          for (const f of failed.slice(0, 100)) console.error(`  ${f.userId} ${f.error}`);
          if (failed.length > 100) console.error(`  ... and ${failed.length - 100} more`);
        }
        return res;
      } catch (err) {
        console.error('Delegation records not processed: ' + err.message);
        recordsIncomplete = true;
        return null;
      }
    }

    switch (args.command) {
      case 'status': {
        const status = await tokensAtRest.tokensAtRestStatus();
        status.delegationRecords = (await recordPass((r) => r.walk.countRecords(r.mall, r.userIds, r.tp.kid, r.progress))) ?? 'not processed';
        process.stdout.write(yaml.dump(status, { lineWidth: 200 }));
        break;
      }
      case 'seal-records': {
        const res = await recordPass((r) => r.walk.sealRecords(r.mall, r.userIds, r.progress));
        if (res == null) await exitOnceWritten(2);
        console.log(`Sealed the credentials of ${res.records} delegation record(s).`);
        const left = await recordPass((r) => r.walk.countRecords(r.mall, r.userIds, r.tp.kid, r.progress));
        if (left == null || left.clear > 0) {
          if (left != null) console.error(`${left.clear} delegation record value(s) are still in clear (see the errors above), run again.`);
          await exitOnceWritten(2);
        }
        if (left.historyClear > 0) {
          console.log(`${left.historyClear} record(s) keep a history version with a clear value ` +
            '(versioning.forceKeepHistory): no supported write rewrites a version.');
        }
        break;
      }
      case 'rekey': {
        const res = await tokensAtRest.rekeyTokensAtRest(candidates);
        // After the storage pass: on SQLite a database with rows under another key cannot be opened before.
        const rec = await recordPass((r) => r.walk.rekeyRecords(r.mall, r.userIds, candidates, r.tp, r.progress));
        const recUnreadable = rec?.unreadable ?? [];
        if (rec != null) {
          console.log(`Re-keyed the credentials of ${rec.records} delegation record(s).`);
          printRecordsLeft('do not open under their previous key and were left as they are; each of these delegations ' +
            'is made again (detach and attach, or cancel and invite again)', recUnreadable);
          // Left under another key: reported like the storage rows (they read absent, the start is not refused).
          if (rec.skipped > 0 || recUnreadable.length > 0) res.remaining = true;
        }
        // SQLite counts an access row once, for its token and its integrity value.
        console.log(`Re-keyed ${res.accesses} access row(s), ${res.sessions} session(s), ` +
          (res.integrity != null ? `${res.integrity} access integrity value(s) ` : '') +
          (res.peerEndpoints != null ? `${res.peerEndpoints} access peer endpoint value(s) ` : '') +
          (res.webhookSecrets != null ? `${res.webhookSecrets} webhook secret(s) ` : '') +
          `and ${res.deletionNotices ?? 0} deletion notice(s).`);
        const secretsUnreadable = Array.isArray(res.webhookSecretsUnreadable) ? res.webhookSecretsUnreadable : [];
        if (secretsUnreadable.length > 0) {
          console.error('These webhook secrets do not open under their previous key and were left as they are ' +
            '(user id, webhook id); each webhook reads inactive until its secret is rotated (webhooks.rotateSecret):');
          for (const r of secretsUnreadable) console.error(`  ${r.userId} ${r.id}`);
        }
        const peerUnreadable = Array.isArray(res.peerEndpointsUnreadable) ? res.peerEndpointsUnreadable : [];
        if (peerUnreadable.length > 0) {
          console.error('These access peer endpoints do not open under their previous key and were left as they are ' +
            '(user id, access id):');
          for (const r of peerUnreadable) console.error(`  ${r.userId} ${r.id}`);
          console.error('Each of these relationships can no longer call its peer: revoke it and accept again.');
        }
        const unreadable = Array.isArray(res.integrityUnreadable) ? res.integrityUnreadable : [];
        if (unreadable.length > 0) {
          // Damaged under their own previous key: re-keying cannot open them.
          console.error('These access integrity values do not open under their previous key and were left as they are ' +
            '(user id, access id):');
          for (const r of unreadable) console.error(`  ${r.userId} ${r.id}`);
          console.error('Remedy: set the integrity of each of these rows to NULL (core stopped), then start; ' +
            '`node bin/integrity-check.js` then reports them as "missing integrity property".');
        }
        if (res.remaining) {
          const listed = unreadable.length + peerUnreadable.length + secretsUnreadable.length + recUnreadable.length;
          console.error('Rows or delegation record values remain under a key other than the configured one (see `status`)' +
            (listed > 0 ? ', the ones above included' : ': the given previous key is not theirs') + '.');
          await exitOnceWritten(2);
        }
        break;
      }
      case 'unprotect': {
        // Before the storage pass: the records are read while the database is in its protected form.
        const rec = await recordPass((r) => r.walk.openRecords(r.mall, r.userIds, r.progress));
        if (rec != null) {
          console.log(`Wrote back the credentials of ${rec.records} delegation record(s).`);
          printRecordsLeft('do not open and were left sealed: the previous image cannot use them, ' +
            'each of these delegations is made again after the rollback', rec.unreadable);
        }
        // Whatever the record pass did: the rollback of the storage runs and reports.
        const res = await tokensAtRest.unprotectTokensAtRest();
        // SQLite counts an access row once, for its token and its integrity value.
        console.log(`Wrote back the clear token of ${res.accesses} access row(s), the clear id of ${res.sessions} session(s), ` +
          (res.integrity != null ? `${res.integrity} access integrity value(s) ` : '') +
          (res.peerEndpoints != null ? `the peer endpoints of ${res.peerEndpoints} access row(s) ` : '') +
          (res.webhookSecrets != null ? `${res.webhookSecrets} webhook secret(s) ` : '') +
          `and ${res.deletionNotices ?? 0} deletion notice endpoint(s).`);
        const secretsLeft = Array.isArray(res.webhookSecretsUnreadable) ? res.webhookSecretsUnreadable : [];
        if (secretsLeft.length > 0) {
          console.error('These webhook secrets do not open and were left sealed (user id, webhook id): ' +
            'the previous image signs their calls with an unusable value; rotate them after the rollback.');
          for (const r of secretsLeft) console.error(`  ${r.userId} ${r.id}`);
        }
        const peerUnreadable = Array.isArray(res.peerEndpointsUnreadable) ? res.peerEndpointsUnreadable : [];
        if (peerUnreadable.length > 0) {
          console.error('These access peer endpoints do not open and were left sealed (user id, access id): ' +
            'the previous image cannot call these peers, and reads the sealed value as an extra property of ' +
            'these accesses (they also fail its integrity check). Their tokens were written back.');
          for (const r of peerUnreadable) console.error(`  ${r.userId} ${r.id}`);
        }
        if (recordsIncomplete) {
          console.error('Some delegation records were not written back (see above): the delegations they hold fail on ' +
            'the previous image until they are made again.');
        }
        console.log('Start the previous image now, without starting this one again.');
        break;
      }
      default:
        process.stderr.write('Unknown command: ' + args.command + '\n' + USAGE);
        await exitOnceWritten(1);
    }
    await exitOnceWritten(recordsIncomplete ? 2 : 0);
  } catch (err) {
    console.error('Error:', err.message);
    if (process.env.DEBUG) console.error(err.stack);
    await exitOnceWritten(1);
  }
})();

/**
 * The credentials of the account-delegation records: their seal (the core's
 * token protection, as a core sets it at start), the mall and every local
 * account, for the passes of `delegation.recordWalk`.
 */
async function delegationRecords (config) {
  const { resolveTokenProtection } = require('business/src/accesses/tokenProtection.ts');
  const delegation = require('delegation');
  const tp = resolveTokenProtection(config);
  delegation.configureRecordSeal({
    seal: (context, value) => tp.sealSecret(context, value),
    open: (context, stored) => tp.openSecret(context, stored)
  });
  const { getUsersLocalIndex } = require('storage');
  const { getMall } = require('mall');
  const mall = await getMall();
  const byUsername = await (await getUsersLocalIndex()).getAllByUsername();
  return {
    tp,
    mall,
    userIds: Object.values(byUsername),
    walk: delegation.recordWalk,
    progress: { onProgress: (n) => console.error(`  delegation records: ${n} accounts read`) }
  };
}

/** Lists record values left by a pass (user id, record id, field; never a value). */
function printRecordsLeft (what, list) {
  if (!Array.isArray(list) || list.length === 0) return;
  console.error('These delegation record values ' + what + ' (user id, record id, field):');
  for (const r of list.slice(0, 100)) console.error(`  ${r.userId} ${r.id} ${r.field}`);
  if (list.length > 100) console.error(`  ... and ${list.length - 100} more`);
}

function parseArgs (list) {
  const out = { command: null, previousKeyFile: null, fromKeyRootPrevious: false, yes: false };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '--yes') out.yes = true;
    else if (a === '--from-key-root-previous') out.fromKeyRootPrevious = true;
    else if (a === '--config') i++; // read before boiler init
    else if (a === '--previous-key-file') {
      out.previousKeyFile = list[++i];
      if (out.previousKeyFile == null) throw new Error('--previous-key-file requires a path');
    } else if (!a.startsWith('--') && out.command == null) out.command = a;
    else throw new Error('Unknown argument: ' + a);
  }
  return out;
}
