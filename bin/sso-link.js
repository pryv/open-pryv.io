#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Third-party sign-in link management CLI (operator seam).
//
// A first sign-in through a configured OIDC provider persists a
// `(provider, subject) -> account` binding as a platform unique-field
// row (`sso-<provider>` field, value = the IdP `sub`). This CLI is the
// only management surface for those bindings in the beta: there is no
// user-facing list/unlink endpoint yet. It exists because the first
// binding wins (a later sign-in with the same subject rides the existing
// link), so an account linked to the wrong subject can only be corrected
// by an operator removing the row.
//
// Usage:
//   node bin/sso-link.js list <username>
//   node bin/sso-link.js show <provider> <subject>
//   node bin/sso-link.js unlink <username> <provider> <subject> --yes
//   node bin/sso-link.js unlink-stale <provider> <subject> --yes
//   ... --config config/host-config.yml   # a core that layers a host-config file
//
// Notes:
//   - `list` enumerates the CONFIGURED providers only (a binding for a
//     provider since removed from config is not discoverable this way).
//   - In `platform.piiMode: hashed`, stored subjects are one-way HMAC
//     tokens: `list` cannot show the cleartext subject, but `unlink`
//     still works when the operator supplies the ORIGINAL cleartext
//     subject (from the IdP / support context): it is hashed internally
//     to match, exactly like every other unique-field write.
//   - `show` names the account when this core hosts it, the core when
//     another core does, and says STALE when no account holds it: such a
//     binding is removed with `unlink-stale` (the owner's former name is not
//     needed, and cannot be shown in hashed mode).
//   - `unlink` and `unlink-stale` require --yes (operator footgun protection).

const path = require('path');

if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

// A core that layers a host-config file (storage, PlatformDB settings) on top,
// as `bin/master.js --config` does: load it here too. Boiler silently skips a
// missing file: refuse instead of reading the wrong store.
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
  appName: 'sso-link',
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

const bindingField = (provider) => `sso-${provider}`;

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.command == null) {
      printUsage(process.stderr);
      process.exit(1);
    }

    const { config, platform } = await initPlatform();

    switch (args.command) {
      case 'list':
        await runList(config, platform, args);
        break;
      case 'show':
        await runShow(platform, args);
        break;
      case 'unlink':
        await runUnlink(platform, args);
        break;
      case 'unlink-stale':
        await runUnlinkStale(platform, args);
        break;
      default:
        console.error('Unknown command: ' + args.command);
        printUsage(process.stderr);
        process.exit(1);
    }

    process.exit(0);
  } catch (err) {
    console.error('Error: ' + (err.message ?? err));
    if (process.env.DEBUG === '1') console.error(err.stack);
    process.exit(1);
  }
})();

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runList (config, platform, args) {
  const username = args.positional[0];
  if (!username) throw new Error('list: <username> required');
  if (!(await usernameExists(username))) {
    throw new Error('list: user "' + username + '" not found');
  }

  const hashed = (config.get('platform:piiMode') || 'cleartext') === 'hashed';
  const providers = Object.keys(config.get('sso:providers') || {});
  if (providers.length === 0) {
    console.log('No SSO providers are configured (sso:providers is empty).');
    return;
  }

  let total = 0;
  for (const provider of providers) {
    const subjects = await platform.listUserUniqueValues(username, bindingField(provider));
    if (subjects.length === 0) continue;
    total += subjects.length;
    console.log(provider + ':');
    for (const sub of subjects) {
      console.log('  - ' + (hashed ? '(hashed subject; ' + sub.slice(0, 12) + '…)' : sub));
    }
  }
  if (total === 0) {
    console.log('No SSO bindings for "' + username + '" across ' + providers.length + ' configured provider(s).');
  } else if (hashed) {
    console.log();
    console.log('NOTE: piiMode=hashed — subjects shown are HMAC tokens, not the');
    console.log('      cleartext IdP subject. Unlink with the original cleartext');
    console.log('      subject (from the IdP / support context), not the token above.');
  }
}

async function runShow (platform, args) {
  const provider = args.positional[0];
  const subject = args.positional[1];
  if (!provider || !subject) throw new Error('show: <provider> <subject> required');

  const stored = await platform.getUsersUniqueField(bindingField(provider), subject);
  if (stored == null) {
    console.log('NOT BOUND: no account is linked to provider "' + provider + '" subject "' + subject + '"');
    process.exit(2);
  }
  const holder = await holderOf(platform, stored);
  if (holder.username != null) {
    console.log('BOUND: provider "' + provider + '" subject "' + subject + '" -> ' + holder.username);
  } else if (holder.coreId != null) {
    // Hashed mode: the name of an account hosted on another core cannot be
    // shown here (this core resolves its own names only).
    console.log('BOUND: provider "' + provider + '" subject "' + subject + '" -> an account hosted on core "' + holder.coreId + '"');
  } else {
    console.log('STALE: provider "' + provider + '" subject "' + subject +
      '" is bound, but to no account of the platform (delete-sweep residue).');
    console.log('       Remove it with: unlink-stale ' + provider + ' ' + subject + ' --yes');
  }
}

/**
 * Releases a binding whose account no longer exists: its owner is known in
 * storage form only (in hashed mode the former name cannot be recovered, so
 * `unlink <username>` cannot be used). Refuses a binding of a live account.
 */
async function runUnlinkStale (platform, args) {
  const provider = args.positional[0];
  const subject = args.positional[1];
  if (!provider || !subject) throw new Error('unlink-stale: <provider> <subject> required');
  if (args.flagsScalar.yes !== true) {
    throw new Error('unlink-stale: refusing without --yes (this removes a sign-in binding)');
  }
  const stored = await platform.getUsersUniqueField(bindingField(provider), subject);
  if (stored == null) {
    console.log('NO-OP: no account is linked to provider "' + provider + '" subject "' + subject + '"');
    process.exit(2);
  }
  const holder = await holderOf(platform, stored);
  if (holder.username != null || holder.coreId != null) {
    throw new Error('unlink-stale: the binding is held by a live account' +
      (holder.username != null ? ' ("' + holder.username + '"): use unlink' : ' (on core "' + holder.coreId + '")'));
  }
  // Compare-and-delete on the owner read above: a binding taken over meanwhile stays.
  if (await platform.releaseUniqueValueOfStoredOwner(stored, bindingField(provider), subject)) {
    console.log('OK   removed the stale "' + provider + '" binding.');
  } else {
    console.log('NO-OP: the "' + provider + '" binding changed meanwhile; nothing removed.');
    process.exit(2);
  }
}

/**
 * Who holds a binding row (owner in storage form): `username` for a live
 * account of this core; `coreId` for an account another core hosts (hashed
 * mode cannot name it here); neither when no account holds the name (stale).
 */
async function holderOf (platform, stored) {
  const local = await platform.resolveLocalUsernameFromToken(stored);
  if (local != null && await usernameExists(local)) return { username: local, coreId: null };
  const coreId = await platform.getUserCoreByPreHashedUsername(stored);
  if (coreId != null && coreId !== platform.coreId) {
    // Cleartext mode: the stored owner is the name itself.
    return { username: platform.piiModeIsHashed ? null : stored, coreId };
  }
  return { username: null, coreId: null };
}

async function runUnlink (platform, args) {
  const username = args.positional[0];
  const provider = args.positional[1];
  const subject = args.positional[2];
  if (!username || !provider || !subject) {
    throw new Error('unlink: <username> <provider> <subject> required');
  }
  if (args.flagsScalar.yes !== true) {
    throw new Error('unlink: refusing without --yes (this removes a sign-in binding)');
  }

  const removed = await platform.releaseUserUniqueValue(username, bindingField(provider), subject);
  if (removed) {
    console.log('OK   removed the "' + provider + '" binding for "' + username + '".');
    console.log('     The next sign-in with that subject re-links per the account rules');
    console.log('     (a proved-owned matching email re-creates the binding).');
  } else {
    console.log('NO-OP: no "' + provider + '" binding owned by "' + username +
      '" matched subject "' + subject + '" (already gone, or owned by another account).');
    process.exit(2);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function initPlatform () {
  const { getConfig } = require('@pryv/boiler');
  const config = await getConfig();
  const storages = require('storages');
  await storages.init(config);
  const { getPlatform } = require('platform');
  const platform = await getPlatform();
  return { config, platform };
}

async function usernameExists (username) {
  const { getUsersLocalIndex } = require('storage');
  const usersIndex = await getUsersLocalIndex();
  return await usersIndex.usernameExists(username);
}

function parseArgs (argv) {
  const result = { command: null, positional: [], flags: {}, flagsScalar: {} };
  let i = 0;
  result.command = argv[i++] ?? null;
  while (i < argv.length) {
    const arg = argv[i++];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const val = (i < argv.length && !argv[i].startsWith('--')) ? argv[i++] : true;
      if (val === true) {
        result.flagsScalar[key] = true;
      } else {
        result.flagsScalar[key] = val;
      }
    } else {
      result.positional.push(arg);
    }
  }
  return result;
}

function printUsage (stream) {
  stream.write(
    'Third-party sign-in (SSO) link management CLI\n\n' +
    'Usage:\n' +
    '  node bin/sso-link.js list <username>\n' +
    '  node bin/sso-link.js show <provider> <subject>\n' +
    '  node bin/sso-link.js unlink <username> <provider> <subject> --yes\n' +
    '  node bin/sso-link.js unlink-stale <provider> <subject> --yes\n\n' +
    'Notes:\n' +
    '  - list enumerates configured providers only.\n' +
    '  - show names the account (this core), its core (another core), or says\n' +
    '    STALE when no account holds the binding: remove it with unlink-stale.\n' +
    '  - unlink and unlink-stale require --yes (operator footgun protection).\n' +
    '  - piiMode=hashed hides cleartext subjects in list; unlink still works\n' +
    '    with the original cleartext subject.\n' +
    '  - On a core that layers a host-config file, add --config <file>.\n'
  );
}
