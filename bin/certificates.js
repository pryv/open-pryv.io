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
// account keys sealed the same way); after an exposure of these keys, the
// revocation of the former certificates and the deactivation of the ACME
// accounts at the CA. Never prints a key.
//
// Usage:
//   node bin/certificates.js status [--json]
//   node bin/certificates.js drop --yes [--account | --account-only | --hostname <name>]
//   node bin/certificates.js retire [--certificates <folder>] [--account [<url>]...] [--yes]

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

const USAGE = `Usage:
  node bin/certificates.js status [--json]
  node bin/certificates.js drop --yes [--account | --account-only | --hostname <name>]
  node bin/certificates.js retire [--certificates <folder>] [--account [<url>]...] [--yes]

Commands:
  status   Under which key each stored envelope opens: letsEncrypt.atRestKey
           (the key in effect), letsEncrypt.atRestKeyPrevious (the former key,
           during a rotation: the certRenewer core rewrites such a row under the
           key in effect when it reads it, at its start at the latest), neither
           (sealed under another key: no core reads it; set
           letsEncrypt.atRestKeyPrevious to that key, or drop the rows), or
           unreadable (not a row this release reads). Also the fingerprint of
           each at-rest key (computed on the decoded key, as each core
           publishes it) and the URL of each stored ACME account (the account
           URI a CAA record pins). Reads only. Exit code 2 when a row opens
           under neither key or is unreadable, 1 when the key of this
           configuration cannot be used.
  drop     Removes every certificate row and, with --account, the ACME account
           row, so that the certRenewer core issues afresh (a new private key;
           with --account a new ACME account too): after an exposure of the
           at-rest key (the private keys were readable with it), or when a row
           opens under neither key and that key is lost. --hostname <name>
           removes the one certificate row of that hostname (as status prints
           it, quoted in the shell: '*.example.com'). --account-only removes
           the ACME account row alone: the certificate rows are kept, the
           cores keep serving, and a new account is registered at the next
           issuance. Refused without --yes (exit code 2, nothing removed; the
           rows are listed). A core keeps
           serving the certificate already on its disk until the new one is
           issued. The removal is recorded in this core's platform trail
           (admin.cli.certificates.delete: the row keys and hostnames, never a
           key; what was removed when a removal stops part way, exit code 1);
           run the tool as the OS user the server runs as, or it is refused
           before anything is removed. Exit code 3 when the rows are removed
           but the record could not be written.
           After an exposure, removing the rows is not the whole response: the
           former ACME account stays active at the CA and the former
           certificates stay valid until they expire. Deactivate the account
           with \`retire --account\` first: --account removes the only stored
           copy of its key (a backup of the platform store taken before, with
           the former at-rest key, still holds it). Copy the former
           certificate files aside before the new issuance (fullchain.pem and
           privkey.pem under letsEncrypt.tlsDir: it replaces them), and revoke
           them with \`retire --certificates\` once every core serves the new
           certificate. Revoked before that, clients that check revocation
           refuse the platform until the new issuance succeeds, and there is
           no way back if it fails. See "After an exposure" in
           SINGLE-TO-MULTIPLE.md.
  retire   After an exposure of the keys, at the CA: --certificates <folder>
           revokes the former certificates set aside there (fullchain.pem and
           privkey.pem, in the folder or in one subfolder per hostname as
           under letsEncrypt.tlsDir), reason keyCompromise, each request
           signed with the certificate's own key, at the ACME directory in use
           (letsEncrypt.directoryUrl, else Let's Encrypt staging when
           letsEncrypt.staging is on, else production); --account <url>
           deactivates that ACME account of the account row, at its own
           directory (RFC 8555 7.3.6: the CA then refuses every request signed
           with its key, for good; the certificates it issued stay valid until
           revoked). Repeat --account <url> for each account; a bare --account
           lists the stored accounts and their URLs, and with --yes is refused:
           a deactivation is never aimed at every account blindly (the account
           registered after an exposure must stay active). Without --yes it
           prints what it would do (account URLs; serials, names and end of
           validity of the certificates) and does nothing (exit code 2).
           Refused, nothing done (exit code 2): a URL that is not an account of
           the row, a certificate that is the one stored as live for its
           hostname, one this core serves (any fullchain.pem under
           letsEncrypt.tlsDir, and http.ssl.certFile), one with a stored
           certificate whose served file is not found on this core, one whose
           names have no certificate row yet (the new one is not issued), a
           folder whose files cannot be used. An expired certificate is left
           out, and so is a subfolder without fullchain.pem (each said).
           Deactivate the account before \`drop --account\` removes its key,
           while the at-rest key in effect opens it (or with --config pointing
           to the configuration that holds the key it is sealed under); the
           certRenewer core cannot issue with it afterwards. Revoke the
           certificates last, once every core serves the new one. Each act is
           printed and recorded in this core's platform trail
           (admin.cli.certificates.revoke, admin.cli.certificates.deactivate:
           serials, names, account URLs, outcomes, the CA's text of an
           "already done" answer, never a key). Run again, it reports what is
           already revoked or deactivated. Exit code 1 when an act failed or
           an account cannot be opened (each is reported; run it again), 3
           when the record could not be written (3 wins over 1; stderr says
           both).

Flags:
  --yes                  (drop, retire) do it
  --account              (drop) also the ACME account row; (retire) list the
                         stored ACME accounts
  --account <url>        (retire) deactivate that account (repeatable)
  --account-only         (drop) the ACME account row only
  --hostname <name>      (drop) the certificate row of that hostname only
  --certificates <dir>   (retire) revoke the former certificates in <dir>
  --json                 (status) as JSON
  --config <file>        the configuration file the core is started with (as
                         for bin/master.js)
  -h, --help             print this help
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
const ACT_REVOKE = 'admin.cli.certificates.revoke';
const ACT_DEACTIVATE = 'admin.cli.certificates.deactivate';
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
      case 'retire': code = await retireCommand(config, db, args); break;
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

/** The fingerprint of an at-rest key as each core publishes it (on the decoded key), or null when none is published for it. */
function keyFingerprint (config, key) {
  const { secretFingerprint, fingerprintable } = require('../components/business/src/platformConfig/secretFingerprints.ts');
  const value = config.get(key.split('.').join(':'));
  return fingerprintable(value) ? secretFingerprint(value, key) : null;
}

async function statusCommand (config, db, args) {
  const { decodeAtRestKey, atRestKeyPreviousOf } = require('../components/business/src/acme/atRestKeys.ts');
  const atRestKey = decodeAtRestKey(config.get('letsEncrypt:atRestKey'));
  if (atRestKey == null) {
    console.error('letsEncrypt.atRestKey is not set to base64 of 32 bytes in this configuration: the rows cannot be checked.');
    return 1;
  }
  const atRestKeyPrevious = atRestKeyPreviousOf((key) => config.get(key), atRestKey);
  const fingerprints = { 'letsEncrypt.atRestKey': keyFingerprint(config, 'letsEncrypt.atRestKey') };
  if (atRestKeyPrevious != null) fingerprints['letsEncrypt.atRestKeyPrevious'] = keyFingerprint(config, 'letsEncrypt.atRestKeyPrevious');
  const { atRestRowsReport } = require('../components/business/src/acme/CertRenewer.ts');
  const rows = await atRestRowsReport(db, { atRestKey, atRestKeyPrevious });
  const count = (state) => rows.filter((r) => r.state === state).length;
  const bad = count('neither') + count('unreadable');
  if (args.json) {
    process.stdout.write(JSON.stringify({ atRestKeyPrevious: atRestKeyPrevious != null, fingerprints, rows }, null, 2) + '\n');
    return bad > 0 ? EXIT_REFUSED : 0;
  }
  const fingerprintText = (fp) => fp != null ? 'fingerprint ' + fp : 'no fingerprint (not a key strong enough to publish one)';
  console.log('letsEncrypt.atRestKey: ' + fingerprintText(fingerprints['letsEncrypt.atRestKey']));
  console.log('letsEncrypt.atRestKeyPrevious: ' + (atRestKeyPrevious != null ? 'set, ' + fingerprintText(fingerprints['letsEncrypt.atRestKeyPrevious']) : 'not set'));
  if (rows.length === 0) console.log('No certificate nor ACME account row in the platform store.');
  for (const r of rows) {
    console.log('  ' + r.row + ' (' + r.part + '): ' + STATE_LINE[r.state] + (r.detail != null ? ' (' + r.detail + ')' : '') +
      (r.accountUrl != null ? '; account ' + r.accountUrl : ''));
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
  const stored = (await db.listCertificates()).map((c) => c.hostname).sort();
  const { ACME_ACCOUNT_ROW, certificateRow, removeCertificateRows } = require('../components/business/src/acme/atRestKeys.ts');
  let hostnames = stored;
  if (args.accountOnly) hostnames = [];
  if (args.hostname != null) hostnames = stored.includes(args.hostname) ? [args.hostname] : [];
  const withAccount = args.account || args.accountOnly;
  const account = withAccount && (await db.getAcmeAccount()) != null;
  const rows = [...hostnames.map(certificateRow), ...(account ? [ACME_ACCOUNT_ROW] : [])];
  if (rows.length === 0) {
    if (args.hostname != null) {
      console.log('Nothing to remove: no certificate row ' + certificateRow(args.hostname) + ' in the platform store' +
        (stored.length > 0 ? ' (the certificate rows: ' + stored.map(certificateRow).join(', ') + ')' : '') + '.');
    } else if (args.accountOnly) {
      console.log('Nothing to remove: no ACME account row in the platform store.');
    } else {
      console.log('Nothing to remove: no certificate row' + (args.account ? ' nor ACME account row' : '') + ' in the platform store.');
    }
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
  if (removed.hostnames.length > 0) {
    console.log('The certRenewer core issues a new certificate' + (removed.account ? ' (with a new ACME account)' : '') + ' at its next renew check: within a ' +
      'minute when the removed row did not open there, else at its next daily check; at once with `POST /system/admin/certs/force-renew` ' +
      'or a restart of that core. Until then a core serves the certificate already on its disk (a core started without one serves ' +
      'its placeholder certificate).');
  } else if (removed.account) {
    console.log((stored.length > 0 ? 'The certificate rows are kept: every core keeps serving them. ' : '') +
      'The certRenewer core registers a new ACME account at its next issuance (a renewal, or at once with ' +
      '`POST /system/admin/certs/force-renew` on that core).');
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

function errorText (err) {
  // A CA's text reaches the terminal and the trail: no control character in it.
  return String((err && err.message) || err).replace(/\s+/g, ' ').replace(/[^\x20-\x7e]/g, '?').slice(0, 300);
}

async function retireCommand (config, db, args) {
  if (args.certificates == null && !args.account) {
    console.error('retire: give --certificates <folder>, --account, or both (see --help).');
    return 1;
  }
  const { directoryUrlFromConfig } = require('../components/business/src/acme/AcmeOrchestrator.ts');
  const directoryUrl = directoryUrlFromConfig(config);
  const iso = (ms) => new Date(ms).toISOString();
  const certLine = (c) => `${c.dir}: serial ${c.serial}, ${c.names.join(', ')}, not after ${iso(c.notAfter)}`;
  const toRevoke = [];
  const expired = [];
  const refused = [];
  const toDeactivate = [];
  const cannot = [];
  let leftOut = [];

  if (args.certificates != null) {
    const former = require('../components/business/src/acme/formerCertificates.ts');
    const read = former.readFormerCertificates(path.resolve(args.certificates));
    refused.push(...read.problems);
    leftOut = read.leftOut;
    const live = [];
    for (const { hostname } of await db.listCertificates()) {
      const cert = await db.getCertificate(hostname);
      if (typeof cert?.certPem === 'string') live.push({ hostname, certPem: cert.certPem });
    }
    // Relative paths as the server reads them: from its root (the app folder), whatever the cwd of this tool.
    const appRoot = path.resolve(__dirname, '..');
    const tlsDir = path.resolve(appRoot, String(config.get('letsEncrypt:tlsDir') || 'var-pryv/tls'));
    const certFile = config.get('http:ssl:certFile');
    const served = former.servedFiles(tlsDir, typeof certFile === 'string' && certFile !== '' ? path.resolve(appRoot, certFile) : null);
    refused.push(...served.problems);
    const servedFileOf = (hostname) => former.servedFileOf(tlsDir, hostname);
    for (const c of read.certificates) {
      const verdict = former.revocationVerdict(c, live, { served: served.files, servedFileOf });
      if (verdict.action === 'refuse') refused.push(certLine(c) + ': ' + verdict.reason);
      else if (verdict.action === 'expired') expired.push(c);
      else toRevoke.push(c);
    }
  }

  if (args.account) {
    const { decodeAtRestKey, atRestKeyPreviousOf } = require('../components/business/src/acme/atRestKeys.ts');
    const atRestKey = decodeAtRestKey(config.get('letsEncrypt:atRestKey'));
    if (atRestKey == null) {
      console.error('letsEncrypt.atRestKey is not set to base64 of 32 bytes in this configuration: the ACME account row cannot be opened.');
      return 1;
    }
    const atRestKeyPrevious = atRestKeyPreviousOf((key) => config.get(key), atRestKey);
    const { storedAcmeAccounts } = require('../components/business/src/acme/CertRenewer.ts');
    const stored = await storedAcmeAccounts(db, { atRestKey, atRestKeyPrevious, directoryUrl });
    for (const url of args.accountUrls) {
      if (!stored.some((a) => a.accountUrl === url)) {
        refused.push(`account ${url}: not an account of the ACME account row (tls-acme-account); stored: ` +
          (stored.length > 0 ? stored.map((a) => a.accountUrl).join(', ') : 'none'));
      }
    }
    const named = args.accountUrls.length > 0 ? stored.filter((a) => args.accountUrls.includes(a.accountUrl)) : stored;
    const seen = new Set();
    for (const a of named) {
      // one account URL, one deactivation (even when two entries of the row hold it)
      if (seen.has(a.accountUrl)) continue;
      seen.add(a.accountUrl);
      if (a.problem != null) cannot.push(a);
      else toDeactivate.push(a);
    }
  }

  if (leftOut.length > 0) {
    console.log('Left out (not a folder, or no fullchain.pem):');
    for (const l of leftOut) console.log('  ' + l);
  }
  if (refused.length > 0) {
    console.error('Refused, nothing done:');
    for (const r of refused) console.error('  ' + r);
    return EXIT_REFUSED;
  }
  if (toRevoke.length > 0) {
    console.log(`${args.yes ? 'Revoking' : 'Would revoke'} (reason keyCompromise, signed with each certificate's own key, at ${directoryUrl}):`);
    for (const c of toRevoke) console.log('  ' + certLine(c));
  }
  if (expired.length > 0) {
    console.log('Expired, left out (nothing to revoke):');
    for (const c of expired) console.log('  ' + certLine(c));
  }
  if (toDeactivate.length > 0) {
    console.log(`${args.yes ? 'Deactivating' : 'Would deactivate'} (the CA then refuses every request signed with its key; the certRenewer core cannot issue with it):`);
    for (const a of toDeactivate) console.log(`  account ${a.accountUrl} of ${a.directoryUrl} (tls-acme-account, ${a.part})`);
  }
  if (cannot.length > 0) {
    console.log('Cannot be deactivated by this tool:');
    for (const a of cannot) {
      console.log(`  account ${a.accountUrl} (tls-acme-account, ${a.part}): ${a.problem}` +
        (/opens neither/.test(a.problem) ? ' (run with --config pointing to the configuration that holds the key it is sealed under)' : ''));
    }
  }
  if (args.account && toDeactivate.length === 0 && cannot.length === 0) console.log('No ACME account in the platform store.');
  if (args.yes && args.account && args.accountUrls.length === 0 && (toDeactivate.length > 0 || cannot.length > 0)) {
    // A deactivation is for good: never aimed at whatever the row holds now (it may be the account registered since).
    console.error('Refused, nothing done: with --yes, name each account to deactivate with --account <url> (the URLs listed above).');
    return EXIT_REFUSED;
  }
  if (toRevoke.length === 0 && toDeactivate.length === 0) {
    if (args.certificates != null && expired.length === 0) console.log('No certificate to revoke.');
    return cannot.length > 0 ? 1 : 0;
  }
  if (!args.yes) {
    console.error('Nothing done: repeat with --yes' + (args.account && args.accountUrls.length === 0 && toDeactivate.length > 0
      ? ', naming each account to deactivate with --account <url>.'
      : '.'));
    return EXIT_REFUSED;
  }

  const shellTrail = require('../components/api-server/src/methods/helpers/shellActTrail.ts');
  const revokePlan = toRevoke.length > 0 ? shellTrail.shellTrailPlan(config, ACT_REVOKE) : null;
  const deactivatePlan = toDeactivate.length > 0 ? shellTrail.shellTrailPlan(config, ACT_DEACTIVATE) : null;
  const problem = revokePlan?.problem ?? deactivatePlan?.problem;
  if (problem != null) {
    console.error('Refused, nothing done: these acts are recorded in the platform trail of this core and this process cannot write it: ' +
      problem + '. Run this tool as the OS user the server runs as (with docker: docker exec --user <that user> ...).');
    return EXIT_REFUSED;
  }

  const AcmeClient = require('../components/business/src/acme/AcmeClient.ts');
  let failed = 0;
  const revoked = [];
  for (const c of toRevoke) {
    const entry = { serial: c.serial, names: c.names, notAfter: iso(c.notAfter) };
    try {
      const { already, detail } = await AcmeClient.revokeCertificate({ certPem: c.certPem, keyPem: c.keyPem, directoryUrl });
      revoked.push({ ...entry, outcome: already ? 'already-revoked' : 'revoked', ...(already ? { detail: errorText(detail) } : {}) });
      console.log(`${already ? 'Already revoked' : 'Revoked'}: ${c.dir} (serial ${c.serial})` + (already ? ` (CA: "${errorText(detail)}")` : '') + '.');
    } catch (err) {
      failed++;
      revoked.push({ ...entry, outcome: 'failed', error: errorText(err) });
      console.error(`Not revoked: ${c.dir} (serial ${c.serial}): ${errorText(err)}`);
    }
  }
  const deactivated = [];
  for (const a of toDeactivate) {
    const entry = { directoryUrl: a.directoryUrl, accountUrl: a.accountUrl };
    try {
      const { already, detail } = await AcmeClient.deactivateAccount({ account: a.account, directoryUrl: a.directoryUrl });
      deactivated.push({ ...entry, outcome: already ? 'already-deactivated' : 'deactivated', ...(already ? { detail: errorText(detail) } : {}) });
      console.log(`${already ? 'Already deactivated' : 'Deactivated'}: account ${a.accountUrl} of ${a.directoryUrl}` + (already ? ` (CA: "${errorText(detail)}")` : '') + '.');
    } catch (err) {
      failed++;
      deactivated.push({ ...entry, outcome: 'failed', error: errorText(err) });
      console.error(`Not deactivated: account ${a.accountUrl} of ${a.directoryUrl}: ${errorText(err)}`);
    }
  }
  if (deactivated.some((d) => d.outcome !== 'failed')) {
    console.log('The certRenewer core cannot issue with a deactivated account: remove the ACME account row (`drop --yes --account-only`, ' +
      'or `drop --yes --account` with the certificate rows) so that it registers a new one.');
  }
  if (failed > 0) console.error(`${failed} act(s) failed: run \`retire\` again (what is done is reported as such).`);

  let recordMissing = false;
  for (const [plan, target] of [[revokePlan, { reason: 'keyCompromise', directoryUrl, certificates: revoked }], [deactivatePlan, { accounts: deactivated }]]) {
    if (plan == null) continue;
    try {
      await shellTrail.writeShellRecord(plan, 'certificates-cli', { target });
    } catch (err) {
      recordMissing = true;
      console.error('certificates: the platform-trail record of ' + plan.methodId + ' was not written: ' + errorText(err));
    }
  }
  if (recordMissing) return EXIT_RECORD_MISSING;
  return failed > 0 || cannot.length > 0 ? 1 : 0;
}

function parseArgs (args) {
  const out = { command: null, yes: false, account: false, accountUrls: [], bareAccount: false, accountOnly: false, json: false, hostname: null, certificates: null };
  const positional = [];
  const isUrl = (v) => typeof v === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(v);
  const valueOf = (name, i) => {
    const v = args[i + 1];
    if (v == null || v.startsWith('-')) throw new Error(name + ' needs a value (see --help)');
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--yes') out.yes = true;
    else if (a === '--account') {
      out.account = true;
      if (isUrl(args[i + 1])) out.accountUrls.push(args[++i]);
      else out.bareAccount = true;
    } else if (a.startsWith('--account=')) {
      out.account = true;
      out.accountUrls.push(a.slice('--account='.length));
    } else if (a === '--account-only') out.accountOnly = true;
    else if (a === '--json') out.json = true;
    else if (a === '--hostname') out.hostname = valueOf(a, i++);
    else if (a.startsWith('--hostname=')) out.hostname = a.slice('--hostname='.length);
    else if (a === '--certificates') out.certificates = valueOf(a, i++);
    else if (a.startsWith('--certificates=')) out.certificates = a.slice('--certificates='.length);
    else if (a === '--config') i++;
    else if (a.startsWith('--config=')) continue;
    else if (a.startsWith('-')) throw new Error('unknown flag ' + a + ' (see --help)');
    else positional.push(a);
  }
  out.command = positional[0] ?? null;
  if (positional.length > 1) throw new Error('unexpected argument ' + positional[1] + ' (see --help)');
  // A flag the command does not use is refused, never ignored.
  const used = { status: ['json'], drop: ['yes', 'account', 'accountOnly', 'hostname'], retire: ['yes', 'account', 'certificates'] }[out.command] ?? [];
  const flagNames = { yes: '--yes', account: '--account', accountOnly: '--account-only', json: '--json', hostname: '--hostname', certificates: '--certificates' };
  const given = (k) => out[k] === true || (typeof out[k] === 'string');
  const unused = Object.keys(flagNames).filter((k) => given(k) && !used.includes(k)).map((k) => flagNames[k]);
  if (out.command != null && unused.length > 0) throw new Error(`${unused.join(', ')} does not go with '${out.command}' (see --help)`);
  if (out.command === 'drop') {
    const scopes = ['account', 'accountOnly', 'hostname'].filter(given).map((k) => flagNames[k]);
    if (scopes.length > 1) throw new Error(`${scopes.join(' and ')} do not go together (see --help)`);
    if (out.hostname === '') throw new Error('--hostname needs a value (see --help)');
    if (out.accountUrls.length > 0) throw new Error('--account takes no URL with \'drop\' (see --help)');
  }
  if (out.command === 'retire') {
    if (out.certificates === '') throw new Error('--certificates needs a value (see --help)');
    const bad = out.accountUrls.find((u) => !isUrl(u));
    if (bad != null) throw new Error(`--account ${bad || '(empty)'}: not an account URL (see --help)`);
    if (out.bareAccount && out.accountUrls.length > 0) throw new Error('a bare --account (list every account) does not go with --account <url> (see --help)');
  }
  return out;
}
