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
// endpoints of consent relationships and the webhook signing secrets are
// sealed under the same key. This tool
// reports the stored form and runs the two operator passes. Run `unprotect`
// and `rekey` with the core stopped.
//
// Usage:
//   node bin/access-tokens.js status
//   node bin/access-tokens.js rekey --previous-key-file <path>
//   node bin/access-tokens.js unprotect --yes
//
// A core started with `--config <file>` runs this tool with the same
// `--config <file>`, so it reads and writes that core's own storage with its keys.

const path = require('path');
const fs = require('fs');
const yaml = require('js-yaml');

const USAGE = `Usage:
  node bin/access-tokens.js status
  node bin/access-tokens.js rekey --previous-key-file <path>
  node bin/access-tokens.js unprotect --yes

Commands:
  status      Rows per stored form: in clear, protected under the configured key,
              protected under another key (by key id), for access tokens, sessions,
              access integrity values (accessIntegrity), the peer endpoints of
              consent relationships (accessPeerEndpoints; "clear": still in
              clientData, moved by the next start on PostgreSQL when
              migrations.autoRunOnStart is on, else by node bin/migrate.js up;
              at the next use of the account's database on SQLite), the webhook signing
              secrets (webhookSecrets) and the endpoints of pending
              deletion notices (deletionNotices). PostgreSQL also lists the
              access rows in clear (accessesInClear): after a start, the ones the
              conversion left because another live access of the same user holds
              the same token; delete one of the two, the next start converts the
              other. Read-only.
  rekey       Re-hash and re-seal under the configured key the rows protected under
              the previous one (tokens, session ids, integrity values, peer
              endpoints, webhook secrets, notice endpoints), after a change of
              auth.accessTokensKey or, when that
              is not set, of auth.adminAccessKey. The core refuses to start until
              this is done. The file holds the previous value of the setting that
              was in use (either form is recognised). Idempotent. Core stopped.
              A pending deletion notice under a key not given (or not re-keyed)
              is not refused at start: it is retired unsent.
  unprotect   Rollback aid, before starting an image that does not protect tokens
              at rest: writes the clear tokens, session ids, access integrity
              values, webhook secrets and notice endpoints back, writes the peer
              endpoints of consent relationships back into clientData (their
              integrity re-hashed) and restores the clear-token index.
              Start the previous image right after, without
              starting this image again (its start protects the rows again; the
              tools of this image, status and backup included, leave them in
              clear). Core stopped.

Flags:
  --previous-key-file <path>   (rekey) file holding the previous key value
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
      process.exit(1);
    }
    let candidates = null;
    if (args.command === 'rekey') {
      if (args.previousKeyFile == null) throw new Error('rekey needs --previous-key-file <path>');
      const { candidateProtectionsFromKeyText } = require('business/src/accesses/tokenProtection.ts');
      candidates = candidateProtectionsFromKeyText(fs.readFileSync(args.previousKeyFile, 'utf8'));
      if (candidates.length === 0) throw new Error('the previous key file is empty');
    }
    if (args.command === 'unprotect' && !args.yes) {
      throw new Error('unprotect writes the clear tokens back into the database: confirm with --yes');
    }

    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    const storages = require('storages');
    await storages.init(config);
    const tokensAtRest = storages.getTokensAtRest();

    switch (args.command) {
      case 'status':
        process.stdout.write(yaml.dump(await tokensAtRest.tokensAtRestStatus(), { lineWidth: 200 }));
        break;
      case 'rekey': {
        const res = await tokensAtRest.rekeyTokensAtRest(candidates);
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
          console.error('Rows remain under a key other than the configured one (see `status`)' +
            (unreadable.length + peerUnreadable.length + secretsUnreadable.length > 0 ? ', the ones above included' : ': the given previous key is not theirs') + '.');
          process.exit(2);
        }
        break;
      }
      case 'unprotect': {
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
        console.log('Start the previous image now, without starting this one again.');
        break;
      }
      default:
        process.stderr.write('Unknown command: ' + args.command + '\n' + USAGE);
        process.exit(1);
    }
    process.exit(0);
  } catch (err) {
    console.error('Error:', err.message);
    if (process.env.DEBUG) console.error(err.stack);
    process.exit(1);
  }
})();

function parseArgs (list) {
  const out = { command: null, previousKeyFile: null, yes: false };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '--yes') out.yes = true;
    else if (a === '--config') i++; // read before boiler init
    else if (a === '--previous-key-file') {
      out.previousKeyFile = list[++i];
      if (out.previousKeyFile == null) throw new Error('--previous-key-file requires a path');
    } else if (!a.startsWith('--') && out.command == null) out.command = a;
    else throw new Error('Unknown argument: ' + a);
  }
  return out;
}
