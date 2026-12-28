#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// The Let's Encrypt rows of the platform store: the certificate rows
// (`tls-cert/<hostname>`, each with its private key sealed under
// letsEncrypt.atRestKey) and the ACME account row (`tls-acme-account`, the
// account keys sealed the same way). Never prints a key.
//
// Usage:
//   node bin/certificates.js status [--json]
//   node bin/certificates.js drop --yes [--account]

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

const USAGE = `Usage:
  node bin/certificates.js status [--json]
  node bin/certificates.js drop --yes [--account]

Commands:
  status   Under which key each stored envelope opens: letsEncrypt.atRestKey
           (the key in effect), letsEncrypt.atRestKeyPrevious (the former key,
           during a rotation: the certRenewer core rewrites such a row under the
           key in effect when it reads it, at its start at the latest), neither
           (sealed under another key: no core reads it; set
           letsEncrypt.atRestKeyPrevious to that key, or drop the rows), or
           unreadable (not a row this release reads). Reads only. Exit code 2
           when a row opens under neither key or is unreadable, 1 when the key
           of this configuration cannot be used.
  drop     Removes every certificate row and, with --account, the ACME account
           row, so that the certRenewer core issues afresh (a new private key;
           with --account a new ACME account too): after an exposure of the
           at-rest key (the private keys were readable with it), or when a row
           opens under neither key and that key is lost. Refused without --yes
           (exit code 2, nothing removed; the rows are listed). A core keeps
           serving the certificate already on its disk until the new one is
           issued. The removal is recorded in this core's platform trail
           (admin.cli.certificates.delete: the row keys and hostnames, never a
           key; what was removed when a removal stops part way, exit code 1);
           run the tool as the OS user the server runs as, or it is refused
           before anything is removed. Exit code 3 when the rows are removed
           but the record could not be written.
           After an exposure, removing the rows is not the whole response: the
           former ACME account stays active at the CA and the former
           certificates stay valid until they expire. This tool neither
           deactivates the account nor revokes a certificate. Copy the former
           certificate files aside first (fullchain.pem and privkey.pem under
           letsEncrypt.tlsDir: the new issuance replaces them), then revoke
           them with an ACME client of your own once every core serves the
           new certificate. Revoked before that, clients that check
           revocation refuse the platform until the new issuance succeeds,
           and there is no way back if it fails. --account removes the only stored copy of
           the account key (a backup of the platform store taken before, with
           the former at-rest key, still holds it). No command of this release
           exports that key or deactivates the account, before or after the
           removal: the former account stays usable by whoever holds its key
           for as long as the CA keeps its authorizations valid. See "After an
           exposure" in SINGLE-TO-MULTIPLE.md.

Flags:
  --yes             (drop) remove the rows
  --account         (drop) also the ACME account row
  --json            (status) as JSON
  --config <file>   the configuration file the core is started with (as for
                    bin/master.js)
  -h, --help        print this help
  A flag given to a command that does not use it is refused.
`;

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}

// Boiler silently skips a missing file: refuse instead of reading the wrong store.
require('../components/utils/src/configFileFlag.ts').checkConfigFileOrExit(argv);

require('@pryv/boiler').init({
  appName: 'certificates',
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

const ACT_DELETE = 'admin.cli.certificates.delete';
const EXIT_REFUSED = 2;
const EXIT_RECORD_MISSING = 3;

(async () => {
  try {
    const args = parseArgs(argv);
    if (args.command == null) {
      process.stderr.write(USAGE);
      await exitOnceWritten(1);
    }
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    const storages = require('storages');
    await storages.init(config);
    const db = storages.platformDB;
    let code;
    switch (args.command) {
      case 'status': code = await statusCommand(config, db, args); break;
      case 'drop': code = await dropCommand(config, db, args); break;
      default:
        process.stderr.write('Unknown command: ' + args.command + '\n' + USAGE);
        code = 1;
    }
    await exitOnceWritten(code);
  } catch (err) {
    console.error('Error: ' + (err?.message ?? String(err)));
    if (process.env.DEBUG) console.error(err?.stack);
    await exitOnceWritten(1);
  }
})();

const STATE_LINE = {
  current: 'under letsEncrypt.atRestKey',
  previous: 'under letsEncrypt.atRestKeyPrevious (the certRenewer core rewrites it under letsEncrypt.atRestKey when it reads it, at its start at the latest)',
  neither: 'under NEITHER key: no core reads it (set letsEncrypt.atRestKeyPrevious to the key it was sealed under, or `drop` the rows)',
  unreadable: 'unreadable'
};

async function statusCommand (config, db, args) {
  const { decodeAtRestKey, atRestKeyPreviousOf } = require('../components/business/src/acme/atRestKeys.ts');
  const atRestKey = decodeAtRestKey(config.get('letsEncrypt:atRestKey'));
  if (atRestKey == null) {
    console.error('letsEncrypt.atRestKey is not set to base64 of 32 bytes in this configuration: the rows cannot be checked.');
    return 1;
  }
  const atRestKeyPrevious = atRestKeyPreviousOf((key) => config.get(key), atRestKey);
  const { atRestRowsReport } = require('../components/business/src/acme/CertRenewer.ts');
  const rows = await atRestRowsReport(db, { atRestKey, atRestKeyPrevious });
  const count = (state) => rows.filter((r) => r.state === state).length;
  const bad = count('neither') + count('unreadable');
  if (args.json) {
    process.stdout.write(JSON.stringify({ atRestKeyPrevious: atRestKeyPrevious != null, rows }, null, 2) + '\n');
    return bad > 0 ? EXIT_REFUSED : 0;
  }
  console.log('letsEncrypt.atRestKeyPrevious: ' + (atRestKeyPrevious != null ? 'set' : 'not set'));
  if (rows.length === 0) console.log('No certificate nor ACME account row in the platform store.');
  for (const r of rows) {
    console.log('  ' + r.row + ' (' + r.part + '): ' + STATE_LINE[r.state] + (r.detail != null ? ' (' + r.detail + ')' : ''));
  }
  if (rows.length > 0) {
    console.log(`${count('current')} under the key in effect, ${count('previous')} under the previous key, ${count('neither')} under neither, ${count('unreadable')} unreadable.`);
  }
  if (atRestKeyPrevious != null && count('previous') === 0 && bad === 0) {
    console.log('Nothing is left under letsEncrypt.atRestKeyPrevious: it can be removed from every core (run this on each to check its keys).');
  }
  return bad > 0 ? EXIT_REFUSED : 0;
}

async function dropCommand (config, db, args) {
  const hostnames = (await db.listCertificates()).map((c) => c.hostname).sort();
  const { ACME_ACCOUNT_ROW, certificateRow, removeCertificateRows } = require('../components/business/src/acme/atRestKeys.ts');
  const account = args.account && (await db.getAcmeAccount()) != null;
  const rows = [...hostnames.map(certificateRow), ...(account ? [ACME_ACCOUNT_ROW] : [])];
  if (rows.length === 0) {
    console.log('Nothing to remove: no certificate row' + (args.account ? ' nor ACME account row' : '') + ' in the platform store.');
    return 0;
  }
  if (!args.yes) {
    console.error('Refused, nothing removed: `drop` removes these rows of the platform store (repeat with --yes):');
    for (const row of rows) console.error('  ' + row);
    return EXIT_REFUSED;
  }
  const shellTrail = require('../components/api-server/src/methods/helpers/shellActTrail.ts');
  const plan = shellTrail.shellTrailPlan(config, ACT_DELETE);
  if (plan?.problem != null) {
    console.error('Refused, nothing removed: this act is recorded in the platform trail of this core and this process cannot write it: ' +
      plan.problem + '. Run this tool as the OS user the server runs as (with docker: docker exec --user <that user> ...).');
    return EXIT_REFUSED;
  }
  const removed = await removeCertificateRows(db, hostnames, account);
  if (removed.error != null) {
    console.error('The removal stopped: ' + (removed.error.message || removed.error) + '. ' +
      (removed.rows.length > 0 ? 'Removed before it stopped: ' + removed.rows.join(', ') + '.' : 'Nothing was removed.') + ' Run `drop` again for the rest.');
  } else {
    console.log('Removed: ' + rows.join(', ') + '.');
  }
  if (removed.rows.length > 0) {
    console.log('The certRenewer core issues a new certificate' + (removed.account ? ' (with a new ACME account)' : '') + ' at its next renew check: within a ' +
      'minute when the removed row did not open there, else at its next daily check; at once with `POST /system/admin/certs/force-renew` ' +
      'or a restart of that core. Until then a core serves the certificate already on its disk (a core started without one serves ' +
      'its placeholder certificate).');
  }
  const failed = removed.error != null ? 1 : 0;
  if (plan == null || removed.rows.length === 0) return failed;
  try {
    // What was removed, also when the removal stopped part way.
    await shellTrail.writeShellRecord(plan, 'certificates-cli', { target: { rows: removed.rows, hostnames: removed.hostnames, account: removed.account } });
    return failed;
  } catch (err) {
    console.error('certificates: the platform-trail record of the removal was not written: ' + ((err && err.message) || err));
    return EXIT_RECORD_MISSING;
  }
}

function parseArgs (args) {
  const out = { command: null, yes: false, account: false, json: false };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--yes') out.yes = true;
    else if (a === '--account') out.account = true;
    else if (a === '--json') out.json = true;
    else if (a === '--config') i++;
    else if (a.startsWith('--config=')) continue;
    else if (a.startsWith('-')) throw new Error('unknown flag ' + a + ' (see --help)');
    else positional.push(a);
  }
  out.command = positional[0] ?? null;
  if (positional.length > 1) throw new Error('unexpected argument ' + positional[1] + ' (see --help)');
  // A flag the command does not use is refused, never ignored.
  const used = { status: ['json'], drop: ['yes', 'account'] }[out.command] ?? [];
  const flagNames = { yes: '--yes', account: '--account', json: '--json' };
  const unused = Object.keys(flagNames).filter((k) => out[k] && !used.includes(k)).map((k) => flagNames[k]);
  if (out.command != null && unused.length > 0) throw new Error(`${unused.join(', ')} does not go with '${out.command}' (see --help)`);
  return out;
}
