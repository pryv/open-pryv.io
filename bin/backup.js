#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Standalone CLI for backup and restore operations.
//
// Backup:
//   node bin/backup.js --output /path/to/backup
//   node bin/backup.js --output /path/to/backup --user userId123
//   node bin/backup.js --output /path/to/backup --no-compress
//   node bin/backup.js --output /path/to/backup --incremental
//   node bin/backup.js --output /path/to/backup --max-chunk-size 50
//   node bin/backup.js --output /path/to/backup --recipient-pubkey recipient.pub.pem
//   node bin/backup.js --output /path/to/backup --passphrase-file /root/backup-passphrase
//   node bin/backup.js --output /path/to/backup --recipient-pubkey recipient.pub.pem --signing-key backup-signing.key.pem
//
// Restore:
//   node bin/backup.js --restore /path/to/backup
//   node bin/backup.js --restore /path/to/backup --overwrite
//   node bin/backup.js --restore /path/to/backup --user userId123
//   node bin/backup.js --restore /path/to/backup --user userId123 --restore-erased
//   node bin/backup.js --restore /path/to/backup --skip-conflicts --move-on-success /path/to/done
//   node bin/backup.js --restore /path/to/backup --skip-conflicts --delete-on-success
//   node bin/backup.js --restore /path/to/backup --private-key recipient.key.pem
//   node bin/backup.js --restore /path/to/backup --passphrase-file /root/backup-passphrase
//   node bin/backup.js --restore /path/to/backup --require-encrypted --private-key recipient.key.pem
//   node bin/backup.js --restore /path/to/backup --through-run 20261013T142501Z-3f9a1c7e
//   node bin/backup.js --restore /path/to/backup --private-key recipient.key.pem --signing-pubkey backup-signing.pub.pem
//
// Inspect (no storage access):
//   node bin/backup.js --inspect /path/to/backup
//   node bin/backup.js --inspect /path/to/backup --verify-files --passphrase-file /root/backup-passphrase
//
// A full backup and the incremental runs written after it into the same
// directory form a chain: each incremental run has its own
// `incrementals/<runId>/` directory, `chain.json` lists the runs, and
// `--restore` applies them in order.

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');
const fs = require('fs');

// The usage of this tool, before boiler init: boiler parses the command line
// too and would answer --help with its own (empty) option list.
if (process.argv.slice(2).some((arg) => arg === '--help' || arg === '-h')) {
  printUsage();
  process.exit(0);
}

// Boiler also reads `--config <file>` and the environment's `config`: a
// missing file is refused instead of silently skipped.
require('../components/utils/src/configFileFlag.ts').checkConfigFileOrExit(process.argv.slice(2));

// Initialize boiler with the api-server's config plugins, except serviceInfo,
// public-url and config-validation: the configuration is not checked as the
// boot checks it.
require('@pryv/boiler').init({
  appName: 'backup',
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
    scope: 'default-audit-path',
    file: path.resolve(__dirname, '../config/plugins/default-path.js')
  }, {
    plugin: require('../config/plugins/core-identity')
  }]
});

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));

    // A mistyped option does nothing and must not read as a success (a cron
    // job would record a backup that was never written).
    if (args.unknown) {
      printUsage(console.error);
      await exitOnceWritten(1);
    }
    if (args.help) {
      printUsage();
      await exitOnceWritten(0);
    }

    // Inspect a backup directory: reads files only, no storage.
    if (args.inspect) {
      await exitOnceWritten(runInspect(args));
    }

    // Refuse an unexpected plaintext backup before touching any storage.
    if (args.restore) checkRestoreEncryption(args);
    if (args.output && !args.restore) {
      warnIfPlaintextBackup(args);
      warnIfUnsignedHybridBackup(args);
    }

    // Initialize storage subsystems
    await initStorage();

    let exitCode = 0;
    if (args.restore) {
      const anchorTrouble = auditAnchorTroubleNow();
      try {
        exitCode = await runRestore(args);
      } finally {
        // The `restore` checkpoints' anchor lines, queued, are written before
        // the process ends (never changes the exit code: the restore stands).
        await flushAuditAnchor(anchorTrouble);
      }
    } else if (args.output) {
      await runBackup(args);
    } else {
      console.error('Error: --output or --restore is required');
      printUsage();
      await exitOnceWritten(1);
    }

    await exitOnceWritten(exitCode);
  } catch (err) {
    console.error('Error:', err.message);
    if (process.env.DEBUG) console.error(err.stack);
    await exitOnceWritten(1);
  }
})();

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

async function initStorage () {
  const { getConfig } = require('@pryv/boiler');
  const config = await getConfig();

  const userLocalDirectory = require('storage').userLocalDirectory;
  await userLocalDirectory.init();

  await require('storages').init(config);
  // Refused when the key root is not the platform's (read-only: never writes the row).
  await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: require('storages').platformDB, config, tool: 'bin/backup.js' });

  // Init audit if active
  if (config.get('audit:active')) {
    const audit = require('audit').default;
    await audit.init();
  }

  console.log('Storage initialized');
}

/** The audit chain anchor lines that failed or were dropped in this process so far. */
function auditAnchorTroubleNow () {
  const { auditAnchorTrouble } = require('../components/audit/src/auditCheckpoints.ts');
  return auditAnchorTrouble.file + auditAnchorTrouble.command + auditAnchorTrouble.dropped;
}

/**
 * Waits for the anchor of the audit checkpoints signed by this process (the
 * `restore` checkpoints) and says how many lines failed since `before`.
 * Never throws.
 */
async function flushAuditAnchor (before) {
  try {
    const { getAuditCheckpointer } = require('../components/audit/src/auditCheckpoints.ts');
    const anchor = getAuditCheckpointer()?.anchor;
    if (anchor == null) return;
    await anchor.flush();
    const failed = auditAnchorTroubleNow() - before;
    if (failed > 0) {
      console.error(`WARNING: ${failed} audit checkpoint anchor line(s) could not be written (see the errors above): ` +
        'run node bin/audit-chain.js checkpoint --reanchor once the anchor is reachable.');
    }
  } catch (err) {
    console.error(`WARNING: the audit checkpoint anchor could not be flushed: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Backup
// ---------------------------------------------------------------------------

async function runBackup (args) {
  const { createFilesystemBackupWriter, planBackupRun } = require('storages/interfaces/backup/index.ts');
  const BackupOrchestrator = require('business/src/backup/BackupOrchestrator.ts').default;

  // What this run writes, and every refusal (backup already there, damaged
  // directory, another key model, wrong passphrase, other recipient key,
  // another signing key), decided before anything is written.
  const passphrase = args.encryptPassphrase || process.env.PRYV_BACKUP_PASSPHRASE || null;
  const signingKey = buildSigningKey(args);
  const plan = planBackupRun(args.output, {
    incremental: args.incremental,
    passphrase,
    recipientPubKeyPem: args.recipientPubkey ? fs.readFileSync(args.recipientPubkey, 'utf8') : null,
    privateKeyPem: args.privateKey ? fs.readFileSync(args.privateKey, 'utf8') : null,
    privateKeyPassphrase: args.privateKeyPassphrase || process.env.PRYV_BACKUP_PRIVATE_KEY_PASSPHRASE || null,
    signingKeyFingerprint: signingKey != null ? signingKeyFingerprintOf(signingKey) : null
  });
  if (plan.strays.length > 0) {
    console.warn(`WARNING: ignored, not listed by chain.json (an interrupted run?): ${plan.strays.join(', ')}`);
  }
  if (plan.isIncremental) {
    console.log(`Incremental backup: run ${plan.runId} of the chain at ${args.output} (after run ${plan.parentRunId})`);
  } else if (args.incremental) {
    console.log('No previous backup found — running full backup instead');
  }

  // A fresh data key (hybrid) or a fresh salt (symmetric) for every run.
  // Bound to this run: every file header names the run and its chain.
  const encryptor = buildEncryptor(args, { runId: plan.runId, chainId: plan.chainId });
  if (encryptor) {
    console.log(`Encryption: ${encryptor.envelope.mode} (${encryptor.envelope.alg}) — destination bytes are ciphertext only`);
  }

  const writer = createFilesystemBackupWriter(args.output, {
    maxChunkSize: (args.maxChunkSize || 50) * 1024 * 1024,
    compress: args.compress,
    encryptor,
    run: plan,
    signingKey
  });
  if (signingKey != null) console.log(`Signing: ${signingKeyFingerprintOf(signingKey)} (manifest.sig in every run)`);

  const orchestrator = new BackupOrchestrator();
  await orchestrator.init();

  const options = {
    chain: plan.baseChain
  };

  if (args.user) {
    console.log(`Backing up user: ${args.user}`);
    await orchestrator.backupUser(args.user, writer, options);
  } else {
    console.log('Backing up all users');
    await orchestrator.backupAllUsers(writer, options);
  }

  await writer.close();
  console.log(`Backup written to: ${args.output}`);
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

/**
 * A plaintext backup (no `encryption.json`) is not read as such when the operator
 * supplied a decryption secret, or asked for an encrypted backup: whoever can
 * write to the backup destination could otherwise replace an encrypted backup by
 * plaintext files and have them restored silently. `--allow-plaintext` lifts
 * the refusal explicitly.
 */
function checkRestoreEncryption (args) {
  if (args.allowPlaintext) return;
  if (fs.existsSync(path.join(args.restore, 'encryption.json'))) return;
  const secretSupplied = !!(args.decryptPassphrase || args.encryptPassphrase ||
    process.env.PRYV_BACKUP_PASSPHRASE || args.privateKey);
  if (!secretSupplied && !args.requireEncrypted) return;
  const reason = args.requireEncrypted ? '--require-encrypted was given' : 'a decryption secret was supplied';
  throw new Error(
    `${reason} but the backup at ${args.restore} is not encrypted (no encryption.json). ` +
    'Refusing to restore it as plaintext; pass --allow-plaintext to restore it anyway.'
  );
}

/**
 * A backup holds every account's data (events, accesses with their tokens,
 * webhooks, audit). Without a key model it is written as plaintext: say so on
 * every run, where cron mails and CI logs will show it.
 */
function warnIfPlaintextBackup (args) {
  if (args.recipientPubkey || args.encryptPassphrase || process.env.PRYV_BACKUP_PASSPHRASE) return;
  console.error('WARNING: this backup is NOT encrypted: it holds every account\'s data (events, accesses and their tokens, webhooks, audit) in plaintext. ' +
    'Pass --recipient-pubkey <pem> (recommended) or --passphrase-file <path> to encrypt it.');
}

/**
 * With a recipient public key the backup host holds no secret: whoever holds
 * that public key and can write to the destination could mint a run of their
 * own. Only a signing key the host holds tells such a run apart: say so when
 * there is none, where cron mails and CI logs will show it.
 */
function warnIfUnsignedHybridBackup (args) {
  if (!args.recipientPubkey || args.signingKey) return;
  console.error('WARNING: this backup is not signed: a holder of the recipient public key with write access to the destination could replace a run; ' +
    'pass --signing-key <ed25519 pem> and verify with --signing-pubkey at restore.');
}

async function runRestore (args) {
  const { createFilesystemBackupReader } = require('storages/interfaces/backup/index.ts');
  const RestoreOrchestrator = require('business/src/backup/RestoreOrchestrator.ts').default;

  // Encrypted backups carry a cleartext `encryption.json` envelope at the root
  // (and one per incremental run of a chain).
  const encryptionPath = path.join(args.restore, 'encryption.json');
  if (fs.existsSync(encryptionPath)) {
    // Not followed when it is a symbolic link, like every other file of the backup.
    let envelopeText;
    try {
      envelopeText = fs.readFileSync(encryptionPath, { encoding: 'utf8', flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) });
    } catch (err) {
      if (err.code === 'ELOOP') throw new Error(`Backup file ${encryptionPath} is a symbolic link: refused`);
      throw err;
    }
    const envelope = JSON.parse(envelopeText);
    console.log(`Encrypted backup detected: ${envelope.mode} (${envelope.alg})`);
  }

  // The reader resolves the chain (every run, each decrypted with its own
  // envelope and the secret) and presents one merged backup.
  const reader = createFilesystemBackupReader(args.restore, {
    secrets: buildDecryptSecrets(args),
    throughRun: args.throughRun,
    allowIncomplete: args.allowIncomplete,
    signingPubKey: args.signingPubkey ? fs.readFileSync(args.signingPubkey, 'utf8') : null,
    onWarning: (message) => console.warn('WARNING: ' + message)
  });

  const orchestrator = new RestoreOrchestrator();
  await orchestrator.init();

  const options = {
    overwrite: args.overwrite,
    skipConflicts: args.skipConflicts,
    deleteOnSuccess: args.deleteOnSuccess,
    moveOnSuccess: args.moveOnSuccess,
    restoreErased: args.restoreErased,
    skipManaged: args.skipManaged,
    // Marked restored below, once --verify-integrity (if asked) kept the account.
    deferRestoredStamp: true
  };

  let report;
  if (args.user) {
    console.log(`Restoring user: ${args.user}`);
    report = await orchestrator.restoreUser(args.user, reader, options);
  } else {
    console.log('Restoring all users');
    report = await orchestrator.restoreAllUsers(reader, options);
  }

  await reader.close();

  // Exit code from the verification step (0 = ok / not requested, 1 = an integrity
  // failure, rolled back or not, 2 = restored but could not be verified). Returned
  // to the caller.
  let verifyExitCode = 0;

  // Post-restore integrity verification
  if (args.verifyIntegrity && report.restored.length > 0) {
    console.log('\nVerifying integrity of restored data...');
    const IntegrityCheck = require('business/src/integrity/IntegrityCheck.ts').default;
    const checker = new IntegrityCheck();
    await checker.init();

    const failedUsers = [];
    const unverifiedUsers = [];
    for (const { userId, username } of report.restored) {
      const intReport = await checker.checkUser(userId);
      const managedErrors = intReport.managedEvents?.errors ?? [];
      const errorCount = intReport.events.errors.length + intReport.accesses.errors.length + managedErrors.length;
      if (!intReport.ok) {
        console.log(`  [FAIL] ${username}: ${errorCount} integrity error(s)`);
        for (const err of intReport.events.errors.slice(0, 3)) {
          console.log(`    Event ${err.eventId}: ${err.error}`);
        }
        for (const err of intReport.accesses.errors.slice(0, 3)) {
          console.log(`    Access ${err.accessId}: ${err.error}`);
        }
        for (const err of managedErrors.slice(0, 3)) {
          console.log(`    Managed event ${err.eventId}: ${err.error}`);
        }
        failedUsers.push({ userId, username, intReport });
      } else if (!intReport.verified) {
        // No errors, but at least one store was not actually checked (integrity
        // inactive or store unavailable). A restore that verified nothing must
        // NOT read as [OK].
        console.log(`  [NOT VERIFIED] ${username}: events=${storeCheckDetail(intReport.events)} accesses=${storeCheckDetail(intReport.accesses)}` +
          (intReport.managedEvents != null ? ` managed-events=${storeCheckDetail(intReport.managedEvents)}` : ''));
        unverifiedUsers.push({ userId, username, intReport });
      } else {
        console.log(`  [OK] ${username}: events=${intReport.events.checked} accesses=${intReport.accesses.checked}` +
          (intReport.managedEvents != null ? ` managed-events=${intReport.managedEvents.checked}` : ''));
      }
    }

    if (failedUsers.length > 0) {
      console.log(`\nIntegrity check failed for ${failedUsers.length} user(s). Rolling back...`);
      const emptied = [];
      const rollbackFailed = [];
      for (const { userId, username } of failedUsers) {
        try {
          if (await orchestrator.rollBackAccount(userId, username) === 'emptied') {
            emptied.push({ userId, username });
            console.error(`  WARNING: rolled back ${username} (${userId}): EMPTIED, NOT REMOVED. This account existed on this core before ` +
              'the restore (--overwrite): its data is cleared; its name, addresses, aliases and routing are kept. ' +
              'Restore it from a backup of its own that passes --verify-integrity (--restore <that backup> --user <id> --overwrite --verify-integrity).');
          } else {
            console.log(`  Rolled back: ${username} (${userId}), the account removed`);
          }
        } catch (e) {
          rollbackFailed.push({ userId, username, error: e.message });
          console.error(`  Rollback FAILED for ${username} (${userId}): ${e.message}. The account may be left partly restored or partly removed: ` +
            `remove it with DELETE /users/${username} (admin key) on this core, or restore it again; then run bin/reconcile-user-cores.js (routing rows) ` +
            'and bin/reconcile-user-cores.js --emails (email rows).');
        }
      }
      // A rolled-back account whose unfinished erasure the restore withdrew:
      // that erasure is put back, to be completed.
      const failedIds = new Set(failedUsers.map(f => f.userId));
      const withdrawn = report.erasuresWithdrawn ?? [];
      await orchestrator.rearmWithdrawnErasures(withdrawn.filter(r => failedIds.has(r.userId)), 'integrity check failed, rolled back');
      report.erasuresWithdrawn = withdrawn.filter(r => !failedIds.has(r.userId));
      report.emailsHeldElsewhere = (report.emailsHeldElsewhere ?? []).filter(u => !failedIds.has(u.userId));
      // Remove failed users from restored list and add to report
      const notRolledBack = new Set(rollbackFailed.map(f => f.userId));
      report.rolledBack = failedUsers.filter(f => !notRolledBack.has(f.userId)).map(f => ({ userId: f.userId, username: f.username }));
      report.emptied = emptied;
      report.rollbackFailed = rollbackFailed;
      report.restored = report.restored.filter(u =>
        !failedUsers.some(f => f.userId === u.userId)
      );
      if (rollbackFailed.length > 0) {
        console.error(`\nRollback INCOMPLETE: ${rollbackFailed.length} account(s) could not be rolled back (see above): ` +
          rollbackFailed.map(f => `${f.username} (${f.userId})`).join(', '));
      } else if (emptied.length > 0) {
        console.log(`\nRollback complete. ${emptied.length} account(s) that existed before the restore are left emptied, to restore from their own backup: ` +
          emptied.map(f => `${f.username} (${f.userId})`).join(', '));
      } else {
        console.log('\nRollback complete. Only users that passed integrity checks remain.');
      }
    }

    if (unverifiedUsers.length > 0) {
      // Loud, unmissable: this restore was NOT verified. Not rolled back
      // (rollback is for proven corruption, not for absence of proof).
      console.log(`\nWARNING: ${unverifiedUsers.length} user(s) were NOT verified — restored data could not be`);
      console.log('  confirmed (integrity inactive or store unavailable). This restore did NOT earn [OK]:');
      for (const { username, userId } of unverifiedUsers) {
        console.log(`    - ${username} (${userId})`);
      }
      report.unverified = unverifiedUsers.map(u => ({ userId: u.userId, username: u.username }));
    }

    // Precedence: any failure trumps; else any unverified user.
    if (failedUsers.length > 0) verifyExitCode = 1;
    else if (unverifiedUsers.length > 0) verifyExitCode = 2;
  }

  // The erasure records of the accounts restored with --restore-erased are
  // marked restored only for the accounts the restore kept: a rolled-back
  // account stays recorded as erased (a later restore is refused again, a
  // replay erases what is left of it).
  const keptIds = new Set(report.restored.map((u) => u.userId));
  report.erasedRestored = (report.erasedRestored ?? []).filter((u) => keptIds.has(u.userId));
  report.restoredStampFailed = await orchestrator.stampRestored(report.erasedRestored);
  // The record of the restore in each kept account's trail (never fails the restore).
  await orchestrator.recordRestored(report.restored);

  // Post-restore cleanup, on a fully successful restore only (restoreSourceKeptReason):
  // otherwise the source is kept, since for an account not restored, rolled
  // back or unverified, or a value a restored account did not get back, the
  // backup may be the only remaining copy, and a rerun (exit 4) needs it.
  const verifyIncomplete = args.verifyIntegrity && verifyExitCode !== 0;
  if (args.deleteOnSuccess || args.moveOnSuccess) {
    const { restoreSourceKeptReason } = require('business/src/backup/restoreCleanup.ts');
    const keptBecause = restoreSourceKeptReason(report, { verifyIncomplete });
    if (keptBecause != null) {
      console.log(`Backup kept: ${keptBecause}.`);
    } else if (args.deleteOnSuccess) {
      fs.rmSync(args.restore, { recursive: true, force: true });
      console.log(`Backup deleted: ${args.restore}`);
    } else {
      fs.mkdirSync(path.dirname(args.moveOnSuccess), { recursive: true });
      fs.renameSync(args.restore, args.moveOnSuccess);
      console.log(`Backup moved to: ${args.moveOnSuccess}`);
    }
  }

  // The running core's workers cache streams and accesses; they must drop what
  // they hold for every account this restore wrote (kept or rolled back).
  await bustRunningCoreCaches([
    ...report.restored, ...(report.rolledBack ?? []), ...(report.emptied ?? []), ...(report.rollbackFailed ?? [])
  ].map((u) => u.userId));

  // Print report
  console.log('\nRestore report:');
  console.log(`  Restored: ${report.restored.length} users`);
  for (const u of report.restored) {
    console.log(`    - ${u.username} (${u.userId})`);
  }
  if (report.erasuresWithdrawn && report.erasuresWithdrawn.length > 0) {
    console.log(`  Unfinished erasures withdrawn (the restored account is kept): ${report.erasuresWithdrawn.length}`);
    for (const r of report.erasuresWithdrawn) {
      console.log(`    - ${r.username} (${r.userId}): started ${new Date(r.startedAt).toISOString()}, trigger ${r.trigger ?? 'unknown'}, steps done: ${r.doneSteps.join(', ') || 'none'}`);
    }
  }
  if (report.erasedSince && report.erasedSince.length > 0) {
    console.log(`  Erased after this backup (not restored; --restore-erased restores them): ${report.erasedSince.length} users`);
    for (const u of report.erasedSince) {
      console.log(`    - ${u.username} (${u.userId}): erased on ${new Date(u.deletedAt).toISOString()}, trigger ${u.trigger}`);
    }
  }
  if (report.erasedRestored && report.erasedRestored.length > 0) {
    console.log(`  Restored although erased after this backup (--restore-erased; their erasure records are marked restored): ${report.erasedRestored.length} users`);
    for (const u of report.erasedRestored) {
      console.log(`    - ${u.username} (${u.userId}): erased on ${new Date(u.deletedAt).toISOString()}, trigger ${u.trigger}`);
    }
  }
  if (report.restoredStampFailed && report.restoredStampFailed.length > 0) {
    console.error(`  ERROR: restored, but their erasure records could NOT be marked restored: ${report.restoredStampFailed.length} users. ` +
      'bin/erasures.js --replay would erase them again: run this restore again with --restore-erased once the ledger is reachable.');
    for (const u of report.restoredStampFailed) {
      console.error(`    - ${u.username} (${u.userId})`);
    }
  }
  if (report.skipped.length > 0) {
    console.log(`  Skipped: ${report.skipped.length} users`);
    for (const u of report.skipped) {
      console.log(`    - ${u.username} (${u.userId})`);
    }
  }
  if (report.deleted && report.deleted.length > 0) {
    console.log(`  Deleted along the chain (not restored): ${report.deleted.length} users`);
    for (const u of report.deleted) {
      console.log(`    - ${u.userId}: deleted before run ${u.deletedBeforeRunId} (last in run ${u.lastRunId}; --through-run ${u.lastRunId} restores it as of then)`);
    }
  }
  if (report.conflicts.length > 0) {
    console.log(`  Conflicts: ${report.conflicts.length}`);
    for (const c of report.conflicts) {
      console.log(`    - ${c.username}: ${c.reason}`);
    }
  }
  if (report.uniqueValuesLost > 0) {
    console.log(`  Unique values of the platform rows: ${report.uniqueValuesLost} held by another account (not restored)`);
  }
  if (report.extIdNamespaceSaltMismatch && report.extIdNamespaceSaltMismatch.length > 0) {
    console.log(`  External-id namespaces kept with a salt that differs from the backup: ${report.extIdNamespaceSaltMismatch.join(', ')}`);
  }
  if (report.emailsHeldElsewhere && report.emailsHeldElsewhere.length > 0) {
    console.log(`  Email held by another account (password reset does not send to it until the account's email is changed): ${report.emailsHeldElsewhere.length} users`);
    for (const u of report.emailsHeldElsewhere) {
      console.log(`    - ${u.username} (${u.userId})`);
    }
  }
  const xid = report.externalIds;
  if (xid != null && xid.restored + xid.lost + xid.namespaceMissing + xid.invalid > 0) {
    console.log(`  External ids: ${xid.restored} restored, ${xid.lost} lost (held by another account or core), ` +
      `${xid.namespaceMissing + xid.invalid} skipped (${xid.namespaceMissing} of a namespace unknown here, ${xid.invalid} malformed)`);
  }
  const aliases = report.aliases;
  if (aliases != null && aliases.restored + aliases.refused.length > 0) {
    console.log(`  Aliases: ${aliases.restored} restored, ${aliases.refused.length} held by another account or core (not restored)`);
    for (const r of aliases.refused) {
      console.log(`    - ${r.alias} (of ${r.username})`);
    }
  }
  const dns = report.dnsRecords;
  if (dns != null && dns.written.length + dns.kept + dns.differing.length + dns.skipped.length > 0) {
    console.log(`  DNS records of the platform: ${dns.written.length} restored, ${dns.kept} already present, ` +
      `${dns.differing.length} present with another value (kept; bin/dns-records.js load replaces them), ${dns.skipped.length} skipped`);
    for (const name of dns.written) console.log(`    - restored: ${name}`);
    for (const name of dns.differing) console.log(`    - kept with its current value: ${name}`);
    for (const s of dns.skipped) console.log(`    - skipped: ${s.subdomain} (${s.reason})`);
  }
  const retained = report.managedRetained;
  if (retained != null && retained.restored.length + retained.skipped.length > 0) {
    console.log(`  Managed data retained for erased accounts: ${retained.restored.length} restored, ${retained.skipped.length} skipped`);
    for (const s of retained.skipped) {
      console.log(`    - ${s.userId}: ${s.reason}`);
    }
  }
  if (report.rolledBack && report.rolledBack.length > 0) {
    console.log(`  Rolled back (integrity failure): ${report.rolledBack.length} users`);
    for (const u of report.rolledBack) {
      console.log(`    - ${u.username} (${u.userId})`);
    }
  }
  if (report.unverified && report.unverified.length > 0) {
    console.log(`  Not verified (integrity inactive or store unavailable): ${report.unverified.length} users`);
    for (const u of report.unverified) {
      console.log(`    - ${u.username} (${u.userId})`);
    }
  }

  if (verifyExitCode !== 0) return verifyExitCode;
  // Restored, but a record not marked restored: a replay would erase it.
  if (report.restoredStampFailed.length > 0) return 4;
  // Nothing restored, and at least one account was not restored because it was
  // erased after the backup.
  if (report.restored.length === 0 && report.erasedSince && report.erasedSince.length > 0) return 3;
  return 0;
}

const CACHE_BUST_TIMEOUT_MS = 5000;

/**
 * Tells the API workers of a running core to drop what they cache for these
 * accounts (stream tree, access logic, names), the same invalidation the API
 * sends when an account is deleted. This process writes the storage directly:
 * without it, the workers would serve the pre-restore streams and accesses up
 * to `caching:accessMaxAgeSeconds`. When no broker relays it, says to restart
 * the workers instead.
 */
async function bustRunningCoreCaches (userIds) {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return;
  const { getConfig } = require('@pryv/boiler');
  const config = await getConfig();
  if (!config.get('caching:isActive')) return; // the workers of this configuration cache nothing
  const cache = require('cache').default;
  const { pubsub } = require('messages');
  for (const userId of ids) cache.unsetUserById(userId);
  const outcome = await pubsub.flushPublished(CACHE_BUST_TIMEOUT_MS);
  if (outcome === 'routed') {
    console.log(`Caches: the running core's workers were told to drop what they cache for the ${ids.length} account(s) written.`);
    return;
  }
  const port = config.has('tcpBroker:port') ? config.get('tcpBroker:port') : 4222;
  const maxAge = config.get('caching:accessMaxAgeSeconds') ?? 60;
  const why = outcome === 'alone'
    ? `no running core found on the pub/sub broker (port ${port})`
    : `the pub/sub broker (port ${port}) did not answer`;
  console.error(`WARNING: caches not invalidated: ${why}. If this core's API is running, restart it now: ` +
    `its workers may serve the pre-restore streams and accesses of the restored accounts for up to ${maxAge} s (caching:accessMaxAgeSeconds).`);
}

/**
 * Human-readable per-store detail for a verification report line: the checked
 * count when the store was actually verified, or why it was not.
 */
function storeCheckDetail (store) {
  if (store.status === 'checked') return String(store.checked);
  if (store.status === 'inactive') return 'not verified (integrity inactive)';
  return 'not verified (store unavailable)';
}

// ---------------------------------------------------------------------------
// Encryption key resolution
// ---------------------------------------------------------------------------

/**
 * Build an encryptor from the backup-side flags, or null when no encryption
 * option was given (preserving the default plaintext behaviour). The hybrid
 * model (--recipient-pubkey) is recommended: the backup host holds no secret
 * that can decrypt its own output. The passphrase may also come from the
 * PRYV_BACKUP_PASSPHRASE env var so it doesn't appear in the process list.
 */
function buildEncryptor (args, run) {
  const { createBackupEncryptor } = require('storages/interfaces/backup/index.ts');
  const passphrase = args.encryptPassphrase || process.env.PRYV_BACKUP_PASSPHRASE;
  if (args.recipientPubkey) {
    return createBackupEncryptor({ recipientPubKeyPem: fs.readFileSync(args.recipientPubkey, 'utf8'), run });
  }
  if (passphrase) {
    return createBackupEncryptor({ passphrase, run });
  }
  return null;
}

/**
 * The Ed25519 private key that signs each run (--signing-key), or null. A
 * protected key file takes its passphrase from --signing-key-passphrase or
 * PRYV_BACKUP_SIGNING_KEY_PASSPHRASE.
 */
function buildSigningKey (args) {
  if (!args.signingKey) return null;
  const { ed25519Key } = require('storages/interfaces/backup/index.ts');
  const passphrase = args.signingKeyPassphrase || process.env.PRYV_BACKUP_SIGNING_KEY_PASSPHRASE;
  const pem = fs.readFileSync(args.signingKey, 'utf8');
  return ed25519Key(passphrase ? { key: pem, passphrase } : pem, 'private');
}

function signingKeyFingerprintOf (key) {
  return require('storages/interfaces/backup/index.ts').signingKeyFingerprint(key);
}

/** Build the secrets needed to decrypt an encrypted backup (restore or inspect). */
function buildDecryptSecrets (args) {
  const passphrase = args.decryptPassphrase || args.encryptPassphrase || process.env.PRYV_BACKUP_PASSPHRASE;
  const secrets = { passphrase };
  if (args.privateKey) {
    secrets.privateKeyPem = fs.readFileSync(args.privateKey, 'utf8');
    secrets.privateKeyPassphrase = args.privateKeyPassphrase || process.env.PRYV_BACKUP_PRIVATE_KEY_PASSPHRASE;
  }
  return secrets;
}

// ---------------------------------------------------------------------------
// Inspect
// ---------------------------------------------------------------------------

/**
 * Print what a backup directory holds (the runs of its chain, or the one run
 * of a full backup written before chains) and one verdict. Exit code: 0 OK,
 * 1 DAMAGED / INCOMPLETE / INVALID / FAILED, 2 UNKNOWN (the secret is needed,
 * or the one given does not decrypt the manifest).
 */
function runInspect (args) {
  const { inspectBackup } = require('storages/interfaces/backup/index.ts');
  const { ed25519Key } = require('storages/interfaces/backup/index.ts');
  const report = inspectBackup(args.inspect, {
    secrets: buildDecryptSecrets(args),
    verifyFiles: args.verifyFiles,
    signingPubKey: args.signingPubkey ? ed25519Key(fs.readFileSync(args.signingPubkey, 'utf8'), 'public') : null
  });
  for (const line of report.lines) console.log(line);
  console.log(report.verdict);
  if (report.status === 'ok') return 0;
  if (report.status === 'unknown') return 2;
  return 1;
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs (argv) {
  const args = {
    output: null,
    restore: null,
    user: null,
    compress: true,
    maxChunkSize: 50,
    incremental: false,
    overwrite: false,
    skipConflicts: false,
    deleteOnSuccess: false,
    moveOnSuccess: null,
    verifyIntegrity: false,
    encryptPassphrase: null,
    recipientPubkey: null,
    decryptPassphrase: null,
    privateKey: null,
    privateKeyPassphrase: null,
    passphraseFile: null,
    allowPlaintext: false,
    requireEncrypted: false,
    throughRun: null,
    allowIncomplete: false,
    inspect: null,
    verifyFiles: false,
    signingKey: null,
    signingKeyPassphrase: null,
    signingPubkey: null,
    restoreErased: false,
    skipManaged: false,
    help: false,
    unknown: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--output':
      case '-o':
        args.output = argv[++i];
        break;
      case '--restore':
      case '-r':
        args.restore = argv[++i];
        break;
      case '--user':
      case '-u':
        // Without a value (given last, or followed by another option) the run
        // would cover every account: refused, nothing done.
        args.user = argv[++i] ?? '';
        if (args.user === '' || args.user.startsWith('-')) {
          console.error('Error: --user needs a user id');
          process.exit(1);
        }
        break;
      case '--no-compress':
        args.compress = false;
        break;
      case '--max-chunk-size':
      case '--target-file-size':
        args.maxChunkSize = parseInt(argv[++i], 10);
        break;
      case '--include-ephemeral':
        // Accepted for one release, ignored: sessions and password-reset
        // requests are never backed up.
        console.warn('Warning: --include-ephemeral is ignored (sessions and password-reset requests are never backed up); it will be refused in a later release.');
        break;
      case '--incremental':
        args.incremental = true;
        break;
      case '--overwrite':
        args.overwrite = true;
        break;
      case '--skip-conflicts':
        args.skipConflicts = true;
        break;
      case '--delete-on-success':
        args.deleteOnSuccess = true;
        break;
      case '--move-on-success':
        args.moveOnSuccess = argv[++i];
        break;
      case '--verify-integrity':
        args.verifyIntegrity = true;
        break;
      case '--encrypt-passphrase':
        args.encryptPassphrase = argv[++i];
        break;
      case '--recipient-pubkey':
        args.recipientPubkey = argv[++i];
        break;
      case '--decrypt-passphrase':
        args.decryptPassphrase = argv[++i];
        break;
      case '--private-key':
        args.privateKey = argv[++i];
        break;
      case '--private-key-passphrase':
        args.privateKeyPassphrase = argv[++i];
        break;
      case '--passphrase-file':
        args.passphraseFile = argv[++i];
        break;
      case '--allow-plaintext':
        args.allowPlaintext = true;
        break;
      case '--require-encrypted':
        args.requireEncrypted = true;
        break;
      case '--through-run':
        args.throughRun = argv[++i];
        break;
      case '--allow-incomplete':
        args.allowIncomplete = true;
        break;
      case '--inspect':
        args.inspect = argv[++i];
        break;
      case '--verify-files':
        args.verifyFiles = true;
        break;
      case '--signing-key':
        args.signingKey = argv[++i];
        break;
      case '--signing-key-passphrase':
        args.signingKeyPassphrase = argv[++i];
        break;
      case '--signing-pubkey':
        args.signingPubkey = argv[++i];
        break;
      case '--restore-erased':
        args.restoreErased = true;
        break;
      case '--skip-managed':
        args.skipManaged = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        console.error(`Unknown argument: ${arg}`);
        args.unknown = true;
    }
  }

  // Validate
  if (args.deleteOnSuccess && args.moveOnSuccess) {
    console.error('Error: --delete-on-success and --move-on-success are mutually exclusive');
    process.exit(1);
  }
  // --passphrase-file: the passphrase read from a file (first line), so it
  // appears neither in the process list nor in the shell history. It is the
  // encryption passphrase of a backup, the decryption one of a restore.
  if (args.passphraseFile != null) {
    if (args.encryptPassphrase || args.decryptPassphrase) {
      console.error('Error: --passphrase-file and --encrypt-passphrase / --decrypt-passphrase are mutually exclusive');
      process.exit(1);
    }
    let passphrase;
    try {
      passphrase = fs.readFileSync(args.passphraseFile, 'utf8').split(/\r?\n/)[0];
    } catch (err) {
      console.error(`Error: cannot read --passphrase-file ${args.passphraseFile}: ${err.message}`);
      process.exit(1);
    }
    if (!passphrase) {
      console.error(`Error: --passphrase-file ${args.passphraseFile} is empty`);
      process.exit(1);
    }
    if (args.restore || args.inspect) args.decryptPassphrase = passphrase; else args.encryptPassphrase = passphrase;
  }
  if (args.recipientPubkey && args.encryptPassphrase) {
    console.error('Error: --recipient-pubkey and --encrypt-passphrase are mutually exclusive (pick one key model)');
    process.exit(1);
  }
  if (args.allowPlaintext && args.requireEncrypted) {
    console.error('Error: --allow-plaintext and --require-encrypted are mutually exclusive');
    process.exit(1);
  }
  if (args.verifyFiles && !args.inspect) {
    console.error('Error: --verify-files goes with --inspect');
    process.exit(1);
  }
  if (args.signingKey && (args.restore || args.inspect)) {
    console.error('Error: --signing-key signs a backup (--output); restore and inspect verify with --signing-pubkey');
    process.exit(1);
  }
  if (args.signingPubkey && !args.restore && !args.inspect) {
    console.error('Error: --signing-pubkey goes with --restore or --inspect; a backup is signed with --signing-key');
    process.exit(1);
  }
  if (args.restoreErased && !args.restore) {
    console.error('Error: --restore-erased goes with --restore');
    process.exit(1);
  }
  if (args.skipManaged && !args.restore) {
    console.error('Error: --skip-managed goes with --restore');
    process.exit(1);
  }

  return args;
}

function printUsage (out = console.log) {
  out(`
Usage: node bin/backup.js [options]

Backup:
  --output, -o <path>       Output directory for backup
  --user, -u <userId>       Backup a single user (default: all users)
  --no-compress             Disable gzip compression (for debugging)
  --max-chunk-size <MB>     Target chunk size in MB of raw (pre-gzip) data (default: 50)
  --incremental             Into an existing backup directory: export only what
                            changed since the previous run (per user), as a new
                            run of the directory's chain: its own
                            incrementals/<runId>/ directory, listed by
                            chain.json. Earlier runs are never rewritten. Use the
                            same key model as the full backup (same passphrase,
                            or same recipient public key: the private key is not
                            needed, except once for a hybrid full backup written
                            before 2.0.0-rc.51).

Encryption (opt-in — without these flags output is plaintext, with a warning):
  --recipient-pubkey <pem>  Encrypt output with a recipient RSA public key
                            (recommended): the backup host holds no decrypt
                            secret — only the private-key holder can restore.
  --passphrase-file <path>  Encrypt output with the passphrase on the first line
                            of this file (scrypt-derived). Simpler than a key
                            pair, but this host can decrypt its own backup.
  --encrypt-passphrase <s>  Same, the passphrase given on the command line (it
                            then shows in the process list and the shell
                            history: prefer --passphrase-file).
                            Also read from PRYV_BACKUP_PASSPHRASE if omitted.

Signing (recommended with --recipient-pubkey):
  --signing-key <pem>       Sign each run with this Ed25519 private key: the
                            run's manifest.sig, verified at restore with
                            --signing-pubkey. With a recipient public key alone,
                            whoever holds that public key and can write to the
                            destination could replace a run (a warning says so).
                            A chain is signed from its full backup on, with
                            one key: to start signing, take a new full backup
                            into a new directory.
                            Generate the pair once:
                              openssl genpkey -algorithm ed25519 -out backup-signing.key.pem
                              openssl pkey -in backup-signing.key.pem -pubout -out backup-signing.pub.pem
  --signing-key-passphrase <s>  Passphrase of a protected signing key (also read
                            from PRYV_BACKUP_SIGNING_KEY_PASSPHRASE)

Restore:
  --restore, -r <path>      Restore from backup directory (a chain: the full
                            backup, then every incremental run in order; a newer
                            version of an item replaces the older one). An
                            account a later run of the whole core (no --user)
                            does not list was deleted: it is not restored
                            (listed in the report; --through-run <the run that
                            last held it> restores it as of then). Without
                            --user it also writes the platform's runtime DNS
                            records of the backup (bin/dns-records.js, the
                            bare domain's "@" included) absent here; a record
                            present here is kept (an older backup may hold
                            none: see bin/dns-records.js export / load)
  --through-run <runId>     Apply the chain up to this run only (the state as of
                            that run; see --inspect for the run ids)
  --allow-incomplete        Restore a directory damaged by an incremental run of
                            a version before 2.0.0-rc.51 anyway (it holds only
                            the last delta; refused by default)
  --user, -u <userId>       Restore a single user (default: all users)
  --overwrite               Clear existing data before import. On a core whose
                            API is running, the restore then tells its workers
                            to drop their cached streams and accesses of the
                            accounts written; when it cannot reach them it says
                            so: restart the API then
  --skip-conflicts          Skip users with username/email conflicts, and users
                            the platform routes to another core (multi-core)
  --delete-on-success       Delete backup data after a fully successful restore:
                            every account of it in scope restored with all its
                            unique values, aliases and external ids, every DNS
                            record and retained managed data of it restored,
                            verified when --verify-integrity is given, exit 0;
                            otherwise the backup is kept (and the output says why)
  --move-on-success <path>  Move backup data after a fully successful restore
                            (same rule)
  --verify-integrity        Verify integrity hashes after restore. On failure roll
                            back and exit 1: an account the restore created is
                            removed (data, index entry, platform rows, routing);
                            an account that existed before (--overwrite) is left
                            EMPTIED (its data was cleared before verifying; its
                            name, addresses and routing are kept): back it up
                            before restoring over it. Exit 2 if verification could not run
                            (integrity inactive or store unavailable). On a non-green
                            result the backup source is kept (never cleaned up).
  --private-key <pem>       Private key to decrypt a hybrid-encrypted backup
  --private-key-passphrase <s>  Passphrase protecting the private key (if any)
  --passphrase-file <path>  Passphrase to decrypt a symmetric-encrypted backup,
                            read from the first line of this file
  --decrypt-passphrase <s>  Same, given on the command line (prefer
                            --passphrase-file; also read from
                            PRYV_BACKUP_PASSPHRASE)
  --signing-pubkey <pem>    Every run must be signed by this Ed25519 public key
                            (its manifest.sig), or the restore is refused; also
                            with --inspect. Without it, signatures are not checked.
                            Every run's files are checked against its manifest
                            (a file added, removed, changed or cut short is
                            refused); runs written before 2.0.0-rc.86 list no
                            files and are restored without that check
  --require-encrypted       Refuse a backup that is not encrypted
  --allow-plaintext         Restore a plaintext backup even though a decryption
                            secret was supplied (refused by default)
  --restore-erased          Restore an account erased after this backup was
                            taken: the erasure ledger records it, or an erasure
                            of it started on this core since and stopped
                            unfinished. Without it such an account is not
                            restored (listed in the report; a restore that
                            restores nothing else exits 3, and a --user restore
                            of it fails); a restore that cannot read the ledger
                            (no key) is refused. With it, the account is
                            restored and its erasure record is kept, marked
                            restored once --verify-integrity (if given) kept the
                            account (with --user: that account only)
  --skip-managed            Restore a backup holding managed-store data
                            (managedStorage) into a core whose managed store is
                            not active, without that data (refused by default:
                            nothing restored). The managed data retained for
                            erased accounts is restored with the whole backup
                            only (no --user), never creating an account, and
                            never over managed data this core holds for the
                            same id (even with --overwrite: purge it through
                            the retained managed-storage route first)

Inspect (reads the directory only; no storage access):
  --inspect <path>          List the runs of a backup directory (id, type, scope,
                            snapshot time, users, encryption, stray directories,
                            accounts deleted along the chain)
                            and print one verdict: OK, DAMAGED (an incremental run
                            of a version before 2.0.0-rc.51 overwrote the full
                            backup), INCOMPLETE (a run is missing), or UNKNOWN
                            (an encrypted backup without chain.json: pass the
                            restore secret, --passphrase-file or --private-key).
                            With the secret of an encrypted backup (or for a
                            plaintext one), each run's line says how many files
                            its manifest lists
  --verify-files            With --inspect: read every file each run's manifest
                            lists and check its size and hash, and that no file
                            was added or removed (FAILED, naming the first
                            file that differs; needs the secret of an encrypted
                            backup)

General:
  --help, -h                Show this help

Restore exit codes:
  0   no error (with --verify-integrity: all restored users verified clean,
      or nothing to verify); the report lists any account not restored
      (skipped, in conflict, deleted along the chain)
  1   an error (an unknown option included: nothing done); with
      --verify-integrity also: an integrity failure was found and rolled
      back
  2   with --verify-integrity: restored, but one or more users could not be
      verified
  3   nothing restored, and at least one account of the backup was not
      restored because it was erased after it (see --restore-erased)
  4   restored with --restore-erased, but an erasure record could not be
      marked restored (listed): bin/erasures.js --replay would erase the
      account; run the restore again once the ledger is reachable

Inspect exit codes:
  0   OK
  1   DAMAGED, INCOMPLETE, INVALID or FAILED
  2   UNKNOWN (the secret is needed to read the manifest, or the one
      given does not decrypt it)
`);
}
