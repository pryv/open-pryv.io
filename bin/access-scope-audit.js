#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Operator tool: list the accesses an app access created that reach further
// than their creator. READ-ONLY: it never changes an access.
//
// What it targets. Before this release, an app access holding a broad grant
// with a narrower entry below it (e.g. `{A: read}, {A/B: none}`) could create
// a shared access `{A: read}` that did not carry the narrower entry, so the
// shared access could read `A/B`. New accesses now carry those entries;
// accesses created earlier keep their reach.
//
// What it reports. For each local user, each live access created by a
// non-personal access is checked against its creator's current permissions:
//   - "reaches a carve-out": a granted stream covers a stream where the
//     creator holds `none`, `create-only` or a lower level, and the access
//     does not carry that entry;
//   - "exceeds level": a granted stream is above the creator's level there
//     (for example after the creator was narrowed).
//   - "lacks forced streams": the creator holds forced streams (the
//     `forcedStreams` feature of accesses migrated from v1) the access does
//     not carry, so its event reads are not kept inside them; accesses created
//     before such streams were handed down to the accesses an app creates.
//   - "lacks restrictions": the creator holds `webhooks`, `secretSharing` or
//     `accessCreation` forbidden and the access does not;
//   - "outliving its creator": the access has no expiry or a later one than
//     its creator, or its creator has expired.
//   - "reaches relationships its creator does not anchor": the access holds
//     `relationshipReach: allowed` and a relationship scope (a stream under
//     `:_cmc:apps:` at `read` or above) that its creator does not hold itself
//     (nor a scope above it); created before such a child was refused. With
//     `accesses.childClip: off` it keeps that reach until it is re-created
//     within its creator's scopes; `enforce` drops it at use time.
// A shared access created through an OAuth session is checked against the
// consent grant the session holds.
// Output: counts, then one line per access found (username, access id,
// creator id, and the missing stream ids). Tokens are never printed. The
// closing lines say whether `accesses.childClip` is `enforce` on this core (a
// row of the platform configuration over the files, as the server reads it) and
// how many shared accesses it narrows (to their creator, at each call) or
// refuses: run this before setting it.
//
// It also lists the live accesses whose non-personal creator is gone ("no
// longer managed"): before this release a consent grant revoked through the
// consent helpers (not through accesses.delete) left the sub-accesses created
// from it in place, still usable until their own expiry. A creator that was
// personal is not reported: deleting a personal access keeps what it created.
//
// What to do with a finding is the account owner's or operator's decision:
// narrow the access with accesses.update (a personal token), or delete it.
// A no-longer-managed access is deleted the same way (accesses.delete with the
// owner's personal token); this tool never deletes anything.
//
// Usage:
//   node bin/access-scope-audit.js                      # all local users
//   node bin/access-scope-audit.js --user <username>    # one account only
//   node bin/access-scope-audit.js --config config/host-config.yml   # multi-core joiner
//
// Run once per core. Writes nothing; safe to re-run.

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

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
  appName: 'access-scope-audit',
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
  }, ...(configFileArg != null
    ? [{ scope: 'host-config', file: path.resolve(process.cwd(), configFileArg) }]
    : [])]
});

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();

    await require('storages').init(config);
    // Access tokens are sealed under the key root: refused when it is not the platform's (never writes the row).
    await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: require('storages').platformDB, config, tool: 'bin/access-scope-audit.js' });
    // As the API server does: with audit active the mall serves the audit
    // streams, which an access's permissions can name (`:_audit:...`), and
    // checking such an access reads them from the audit storage. This tool
    // writes no audit record.
    if (config.get('audit:active')) {
      const audit = require('audit').default;
      await audit.init();
      onlyExistingAuditStores(audit.storage);
    }
    const { getUsersLocalIndex, getStorageLayer } = require('storage');
    const { fromCallback } = require('utils');
    const { auditAccessScope } = require('business/src/accesses/scopeAudit.ts');

    const usersIndex = await getUsersLocalIndex();
    const storageLayer = await getStorageLayer();

    const byUsername = await usersIndex.getAllByUsername(); // { username: userId }
    let usernames = Object.keys(byUsername);
    if (args.user != null) {
      if (byUsername[args.user] == null) {
        console.error('access-scope-audit: no such user on this core: ' + args.user);
        await exitOnceWritten(1);
      }
      usernames = [args.user];
    }

    const counts = {
      users: usernames.length,
      usersConcerned: 0,
      checked: 0,
      carveOut: 0,
      exceedsLevel: 0,
      forcedStreams: 0,
      features: 0,
      expiry: 0,
      reach: 0,
      creatorGone: 0,
      clipNarrowed: 0,
      clipRefused: 0,
      clipSessions: 0
    };
    const lines = [];
    const forcedLines = [];
    const featureLines = [];
    const expiryLines = [];
    const orphanLines = [];
    const reachLines = [];
    const dateOf = (seconds) => new Date(seconds * 1000).toISOString();
    for (const username of usernames) {
      const userId = byUsername[username];
      const user = { id: userId, username };
      const live = await fromCallback((cb) => storageLayer.accesses.find(user, {}, null, cb));
      const deleted = await fromCallback((cb) => storageLayer.accesses.findDeletions(user, 0, null, cb));
      const res = await auditAccessScope(userId, live || [], deleted || []);
      counts.checked += res.checked;
      counts.creatorGone += res.creatorGone;
      counts.clipNarrowed += res.childClip.narrowed;
      counts.clipRefused += res.childClip.refused;
      counts.clipSessions += res.childClip.exchangeSessions;
      if (res.findings.length > 0 || res.forcedStreams.length > 0 || res.features.length > 0 || res.expiry.length > 0 || res.reach.length > 0) counts.usersConcerned++;
      for (const f of res.reach) {
        counts.reach++;
        reachLines.push('    ' + username + ' access ' + f.accessId + ' (' + f.type + ', created by ' + f.creatorId +
          '): reaches relationships its creator does not anchor (' + f.uncoveredAnchors.length + ' scope' + (f.uncoveredAnchors.length === 1 ? '' : 's') + ')');
      }
      for (const f of res.features) {
        counts.features++;
        featureLines.push('    ' + username + ' access ' + f.accessId + ' (' + f.type + ', created by ' + f.creatorId +
          '): lacks its creator\'s restrictions ' + f.missingFeatures.map((n) => n + ': forbidden').join(', '));
      }
      for (const f of res.expiry) {
        counts.expiry++;
        const own = f.expires == null ? 'no expiry' : 'expires ' + dateOf(f.expires);
        expiryLines.push('    ' + username + ' access ' + f.accessId + ' (' + f.type + ', created by ' + f.creatorId + '): ' +
          (f.creatorExpired ? 'its creator expired ' + dateOf(f.creatorExpires) + ' (' + own + ')' : own + ', after its creator (' + dateOf(f.creatorExpires) + ')'));
      }
      for (const f of res.forcedStreams) {
        counts.forcedStreams++;
        forcedLines.push('    ' + username + ' access ' + f.accessId + ' (' + f.type + ', created by ' + f.creatorId +
          '): lacks its creator\'s forced streams ' + f.missingStreams.join(', '));
      }
      for (const f of res.findings) {
        if (f.reason === 'reaches-carve-out') {
          counts.carveOut++;
          lines.push('    ' + username + ' access ' + f.accessId + ' (' + f.type + ', created by ' + f.creatorId +
            '): reaches a carve-out (' + f.missingEntries + ' missing entr' + (f.missingEntries === 1 ? 'y' : 'ies') + ')');
        } else {
          counts.exceedsLevel++;
          lines.push('    ' + username + ' access ' + f.accessId + ' (' + f.type + ', created by ' + f.creatorId +
            '): exceeds its creator\'s level');
        }
      }
      for (const o of res.orphans) {
        const expiry = o.expires == null
          ? 'no expiry'
          : (o.expires * 1000 < Date.now() ? 'expired ' : 'expires ') + new Date(o.expires * 1000).toISOString();
        orphanLines.push('    ' + username + ' access ' + o.accessId + ' (' + o.type + ', created by ' + o.creatorId +
          '): no longer managed (creator ' + o.creator + '; ' + expiry + ')');
      }
    }

    console.log('access-scope-audit: REPORT ONLY (no writes)');
    console.log('  users scanned               ' + counts.users);
    console.log('  accesses checked            ' + counts.checked);
    console.log('  reaching a carve-out        ' + counts.carveOut);
    console.log('  exceeding creator\'s level   ' + counts.exceedsLevel);
    console.log('  lacking forced streams      ' + counts.forcedStreams);
    console.log('  lacking restrictions        ' + counts.features);
    console.log('  outliving their creator     ' + counts.expiry);
    console.log('  reaching unanchored scopes  ' + counts.reach);
    console.log('  users concerned             ' + counts.usersConcerned);
    console.log('  no longer managed           ' + counts.creatorGone);
    for (const line of lines) console.log(line);
    if (lines.length > 0) {
      console.log('');
      console.log('  The accesses listed above reach data their creator cannot. Narrow them');
      console.log('  (accesses.update with a personal token) or delete them; this tool changes nothing.');
    }
    if (forcedLines.length > 0) {
      console.log('');
      console.log('  Lacking their creator\'s forced streams (created before such streams were handed down):');
      for (const line of forcedLines) console.log(line);
      console.log('');
      console.log('  Their event reads are not kept inside the streams their creator is held to. An');
      console.log('  accesses.update that sets the permissions of such an access (its own, sent back as');
      console.log('  read, will do) adds them; or review it with the account owner and delete it');
      console.log('  (accesses.delete with a personal token); this tool changes nothing.');
    }
    if (orphanLines.length > 0) {
      console.log('');
      console.log('  No longer managed (the access that created them is gone and not known to be personal):');
      for (const line of orphanLines) console.log(line);
      console.log('');
      console.log('  These are typically sub-accesses of a consent grant revoked through the consent');
      console.log('  helpers before the grant\'s revocation removed them too. Unless expired, they still');
      console.log('  open what they name. Review them with the account owner and delete the ones');
      console.log('  that should not survive (accesses.delete with a personal token); this tool changes nothing.');
    }
    if (featureLines.length > 0) {
      console.log('');
      console.log('  Lacking restrictions their creator holds (created before the restriction was set or handed down):');
      for (const line of featureLines) console.log(line);
    }
    if (expiryLines.length > 0) {
      console.log('');
      console.log('  Outliving their creator, or whose creator has expired:');
      for (const line of expiryLines) console.log(line);
    }
    if (reachLines.length > 0) {
      console.log('');
      console.log('  Holding relationshipReach on relationship scopes their creator does not anchor itself:');
      for (const line of reachLines) console.log(line);
      console.log('');
      console.log('  Such an access is no longer accepted at creation. With accesses.childClip off it keeps');
      console.log('  that reach until it is re-created within its creator\'s scopes (or narrowed with');
      console.log('  accesses.update with a personal token); enforce drops it at use time. This tool changes nothing.');
    }
    const { childClipEnforced } = require('business/src/accesses/childClipConfig.ts');
    // As the server reads it: a row of the platform configuration (of the
    // platform, or of this core) over this core's files.
    const { readerWith } = require('business/src/platformConfig/index.ts');
    const enforced = childClipEnforced(await readerWith(config, require('storages').platformDB));
    const fromRow = enforced !== childClipEnforced(config);
    console.log('');
    console.log('  accesses.childClip is ' + (enforced ? 'enforce' : 'off') + ' on this core' +
      (fromRow ? ' (set by the platform configuration; this core\'s files say ' + (enforced ? 'off' : 'enforce') + ').' : '.'));
    console.log('  ' + (enforced ? 'With it, ' : 'Set to enforce, it would limit ') +
      'the shared accesses listed above to their creator at each call: ' +
      counts.clipNarrowed + ' narrowed, ' + counts.clipRefused + ' refused' + (enforced ? ' now.' : '.'));
    console.log('  (A shared access whose creator left no trace, "creator absent", is not limited.)');
    console.log('  Live sessions exchanged from those shared accesses: ' + counts.clipSessions + '. They keep the');
    console.log('  reach they were minted with until they expire or are exchanged again.');
    console.log('  An accesses.update of a creating app access with its own permissions rewrites the stored');
    console.log('  permissions of the shared accesses it created to match.');
    await exitOnceWritten(0);
  } catch (err) {
    console.error('access-scope-audit: ' + ((err && err.stack) || err));
    await exitOnceWritten(1);
  }
})();

// A per-user SQLite audit store is a file, and opening it creates it. This
// tool only reads: an account without an audit store is answered as an empty
// one (no accesses, no actions, no events) instead of getting a file created.
// Storages that are not file-backed are left as they are.
function onlyExistingAuditStores (storage) {
  if (storage == null || typeof storage.existingPathForUser !== 'function') return;
  const fs = require('fs');
  const { Readable } = require('stream');
  const forUser = storage.forUser.bind(storage);
  const empty = {
    getAllAccesses: () => [],
    getAllActions: () => [],
    getEventsStreamed: () => Readable.from([])
  };
  storage.forUser = async (userId) => fs.existsSync(storage.existingPathForUser(userId)) ? await forUser(userId) : empty;
}

function parseArgs (argv) {
  const args = { user: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--user') { i++; args.user = argv[i] ?? ''; } else if (a === '--config') { i++; /* consumed by boiler at init */ } else if (a === '--dry-run') {
      // accepted for symmetry with the other operator tools: this one never writes
    } else {
      console.error('Unknown option: ' + a);
      process.exit(1);
    }
  }
  // A missing value (`--user` last) must not widen the run to every account.
  if (args.user != null && (args.user === '' || args.user.startsWith('-'))) {
    console.error('--user needs a username');
    process.exit(1);
  }
  return args;
}

function printUsage (stream) {
  stream.write([
    'List the accesses an app access created that reach further than their creator',
    '(a stream the creator is kept out of, or a level above the creator\'s), and the ones',
    'lacking forced streams or restrictions their creator holds, the ones outliving their',
    'creator, the ones holding relationshipReach on scopes their creator does not anchor,',
    'and what accesses.childClip: enforce changes on this core.',
    'Report only: nothing is written. Tokens are never printed.',
    '',
    'Usage:',
    '  node bin/access-scope-audit.js                      # all local users',
    '  node bin/access-scope-audit.js --user <username>    # one account only',
    '',
    'On a multi-core joiner that layers a host-config file on top, pass it through:',
    '  node bin/access-scope-audit.js --config config/host-config.yml',
    '',
    'Run once per core. Safe to re-run.',
    ''
  ].join('\n'));
}
