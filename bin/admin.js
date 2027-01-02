#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Operator tool: platform setup and administrators, from a core's shell.
// Talks to the platform store directly, so it works while the API is down.
// Shell access to a core is the proof of being the operator.
//
//   node bin/admin.js setup-code                 # setup state, pending code times
//   node bin/admin.js setup-code --new           # replace the setup code (printed once)
//   node bin/admin.js setup-code --hash [<code>] # SHA-256 for setup.codeHash (no store access)
//   node bin/admin.js setup finish               # setup done without a first administrator
//   node bin/admin.js claim-code [--role owner] [--scope platform] [--ttl 15m]
//   node bin/admin.js roles list
//   node bin/admin.js roles grant <userId | username> --role <r> --scope <s> [--expires 30d] [--force]
//   node bin/admin.js roles revoke <userId | username> [--role <r>] [--scope <s>] [--force]
//   node bin/admin.js sessions revoke <userId | username>   # its script tokens too
//   node bin/admin.js tokens list [--json]                  # the script tokens (AdminToken), usable here or not, never a secret
//   node bin/admin.js tokens revoke <tokenId>
//   node bin/admin.js accesses revoke <username> <accessId> [--unused-since <when>] [--dry-run]
//                                                # one access deleted as accesses.delete does, without the owner's token
//   node bin/admin.js audit tail [--method <id>] [--account <userId> | --username <name|->] [--since 1h] [--limit 50]
//   node bin/admin.js audit export --out <file> [--since <when>] [--until <when>]
//   node bin/admin.js audit prune --before <when> --dry-run | --yes
//   node bin/admin.js audit prune-users (--before <when> | --days <n>) [--user <id>]... [--max-minutes <n>] [--json] --dry-run | --yes
//   node bin/admin.js cmc audit-peers [--username <name>] [--offline] [--json] [--max-hosts <n>]
//   node bin/admin.js delegation audit-delegates [--username <name>] [--apply] [--offline] [--json]
//   node bin/admin.js managed-storage status <username> [--json]
//   node bin/admin.js managed-storage root create <username> [--json]   # the root access (its token printed)
//   node bin/admin.js managed-storage root delete <username>   # the root and its children; the data stays
//   node bin/admin.js limits report [--account <userId | username>] [--assume <limit>=<value>]... [--json]
//                                                # what the accounts hold against the account limits (read-only)
//   node bin/admin.js users list [--fields <name>,...] [--json | --csv]
//                                                # the accounts of this core, as GET /system/admin/users lists them
//
// A multi-core joiner that layers a host-config file passes it with
// `--config <file>`, as for bin/master.js. A code is printed once and never
// stored (only its SHA-256 is): keep the output out of shared logs. Each act
// leaves one line (never a code) in the tool's log and, when it is on, the
// audit syslog channel; and, when the audit filters keep it, one record in
// this core's platform trail (ids `admin.cli.*`; `audit prune` writes
// `admin.platformTrail.pruned`, as the daily pass does; `audit prune-users`
// `admin.accountTrails.pruned`, and each account's trail the record of its
// own cut). An act whose record
// this process cannot write there is refused before it is done.

const path = require('path');
const fs = require('fs');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

const argv = process.argv.slice(2);

if (argv.length === 0 || argv.some((a) => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(argv.length === 0 ? 1 : 0);
}

let args;
try {
  args = parseArgs(argv);
} catch (err) {
  console.error('admin: ' + err.message);
  printUsage(process.stderr);
  process.exit(2);
}

// `setup-code --hash` needs no configuration nor store.
if (args.command === 'setup-code' && args.hash) {
  process.exit(hashCommand(args));
}

// Boiler silently skips a missing file, and loads none from a repeated flag:
// refused (also as `--config=<file>` or the environment's `config`).
require('../components/utils/src/configFileFlag.ts').checkConfigFileOrExit(argv, 2);

// `service.api`, read by these commands as the api-server has it.
const readsServiceApi = args.command === 'managed-storage' || args.command === 'cmc' || args.command === 'delegation';

require('@pryv/boiler').init({
  appName: 'admin',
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
  }, ...(readsServiceApi
    // `service.api` (the apiEndpoint of a root access, this platform's
    // identity host), as the api-server gets it: from `serviceInfoUrl`, else derived (below)
    ? [{ scope: 'serviceInfo', key: 'service', urlFromKey: 'serviceInfoUrl' }]
    : []), ...(args.config != null
    ? [{ scope: 'host-config', file: path.resolve(process.cwd(), args.config) }]
    : []), ...(readsServiceApi
    // `service.api` derived from `dnsLess.publicUrl` (or `core.url` and
    // `dns.domain`), as the api-server does; last, so that it reads the
    // `--config` file too
    ? [{ plugin: require('../config/plugins/public-url') }]
    : [])]
});

(async () => {
  try {
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();
    const storages = require('storages');
    await storages.init(config);
    const db = storages.platformDB;
    // Refused when the key root is not the platform's (read-only: never writes the row).
    await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: db, config, tool: 'bin/admin.js' });
    const ctx = { config, db, storages };
    let status;
    switch (args.command) {
      case 'setup-code': status = await setupCodeCommand(ctx, args); break;
      case 'setup': status = await setupFinishCommand(ctx); break;
      case 'claim-code': status = await claimCodeCommand(ctx, args); break;
      case 'roles': status = await rolesCommand(ctx, args); break;
      case 'sessions': status = await sessionsCommand(ctx, args); break;
      case 'accesses': status = await accessesRevokeCommand(ctx, args); break;
      case 'audit': status = args.sub === 'export'
        ? await auditExportCommand(ctx, args)
        : args.sub === 'prune' ? await auditPruneCommand(ctx, args) : args.sub === 'prune-users' ? await auditPruneUsersCommand(ctx, args) : await auditTailCommand(ctx, args); break;
      case 'cmc': status = await auditPeersCommand(ctx, args); break;
      case 'delegation': status = await auditDelegatesCommand(ctx, args); break;
      case 'managed-storage': status = await managedStorageCommand(ctx, args); break;
      case 'limits': status = await limitsReportCommand(ctx, args); break;
      case 'users': status = await usersListCommand(ctx, args); break;
      case 'tokens': status = args.sub === 'revoke' ? await tokensRevokeCommand(ctx, args) : await tokensListCommand(ctx, args); break;
      default: throw new Error('unknown command');
    }
    await exitOnceWritten(status);
  } catch (err) {
    console.error('admin: ' + ((err && err.message) || err));
    await exitOnceWritten(1);
  }
})();

// ------------------------------------------------------------ commands

function hashCommand (a) {
  const { generateCode, formatCode, hashCode, normalizeCode } = require('../components/business/src/admin/codes.ts');
  if (a.positional.length > 1) {
    console.error('admin: setup-code --hash takes one code at most');
    return 2;
  }
  if (a.positional.length === 1) {
    const canonical = normalizeCode(a.positional[0]);
    if (canonical == null) {
      console.error('admin: not a setup code: 26 characters of Crockford base32 (0-9, A-Z without I, L, O, U), dashes and spaces ignored');
      return 2;
    }
    console.log(hashCode(canonical));
    return 0;
  }
  const code = generateCode();
  console.log('A new setup code and its SHA-256 for `setup.codeHash` (env pryv_setup__codeHash).');
  console.log('Give the code to the person doing the setup; only the hash goes in the configuration.');
  console.log('');
  console.log('  code   ' + formatCode(code));
  console.log('  hash   ' + hashCode(code));
  return 0;
}

async function setupCodeCommand ({ config, db }, a) {
  const setup = require('../components/business/src/admin/setupState.ts');
  const { readAdminConfig } = require('../components/business/src/admin/config.ts');
  const { setupBlock } = require('../components/business/src/admin/setupBoot.ts');
  const state = await setup.readSetupState(db);
  if (state == null) {
    console.error('admin: no setup state yet: start a core of this platform once (its first boot decides it).');
    return 1;
  }
  if (!a.new) {
    console.log('setup state   ' + state.state + (state.readyAt != null ? ' (since ' + iso(state.readyAt) + ', by ' + state.readyBy + ')' : ''));
    if (state.state === 'pending') {
      const code = await setup.pendingSetupCode(db);
      if (code == null) {
        console.log('setup code    none valid (expired, used or replaced): mint one with --new');
      } else {
        console.log('setup code    issued ' + iso(code.createdAt) + ', valid until ' + iso(code.expiresAt) +
          (code.supplied ? ' (operator-supplied, setup.codeHash)' : '') + '; it cannot be shown again, --new replaces it');
      }
    }
    return 0;
  }
  if (state.state !== 'pending') {
    console.error('admin: setup is ' + state.state + ': there is no setup code to replace. An administrator role is given with `claim-code`.');
    return 1;
  }
  if (refusedUnrecorded(config, 'setup-code.replaced')) return 1;
  const coreId = String(config.get('core:id') ?? 'single');
  const minted = await setup.mintSetupCode(db, { coreId, ttlMs: readAdminConfig(config).setup.codeTtlMs, now: Date.now() });
  if (minted == null) {
    console.error('admin: setup is no longer pending.');
    return 1;
  }
  // The file of the previous code holds an invalid code now.
  removeSetupCodeFile();
  process.stdout.write(setupBlock(minted, config, null));
  await recordAct(config, 'setup-code.replaced', {});
  return 0;
}

async function setupFinishCommand ({ config, db }) {
  const setup = require('../components/business/src/admin/setupState.ts');
  const state = await setup.readSetupState(db);
  if (state == null) {
    console.error('admin: no setup state yet: start a core of this platform once (its first boot decides it).');
    return 1;
  }
  if (state.state !== 'pending') {
    console.log('Setup is already ' + state.state + '.');
    return 0;
  }
  if (refusedUnrecorded(config, 'setup.finished')) return 1;
  await setup.markReady(db, { by: 'cli', now: Date.now() });
  removeSetupCodeFile();
  await recordAct(config, 'setup.finished', {});
  console.log('Setup finished: the platform is ready (registration opens, the setup code no longer works).');
  console.log('The first administrator gets the role with a claim code: node bin/admin.js claim-code --role owner');
  return 0;
}

async function claimCodeCommand ({ config, db }, a) {
  const roles = require('../components/business/src/admin/roles.ts');
  const role = a.role ?? roles.ROLE_OWNER;
  const scope = a.scope ?? roles.SCOPE_PLATFORM;
  if (!roles.isRole(role)) throw new Error('--role must be one of: ' + roles.ROLES.join(', '));
  if (!roles.isScope(scope)) throw new Error('--scope must be ' + SCOPE_GRAMMAR);
  const ttlMs = a.ttl != null ? parseTtl(a.ttl, roles.CLAIM_TTL_MAX_MS) : undefined;
  if (refusedUnrecorded(config, 'claim-code.created')) return 1;
  const minted = await roles.mintClaimCode(db, { role, scope, mintedBy: 'cli', now: Date.now(), ttlMs });
  const rule = '='.repeat(72);
  process.stdout.write([
    '',
    rule,
    '  ADMINISTRATOR CLAIM CODE: one-time, role ' + role + ' at scope ' + scope + ', valid until ' + iso(minted.expiresAt),
    '',
    '      ' + minted.display,
    '',
    '  Whoever holds it and signs in gets the role: hand it over directly.',
    '  It is claimed with POST /system/admin/roles/claim (or in the portal),',
    '  signed in on the account\'s home core.',
    rule,
    ''
  ].join('\n') + '\n');
  await recordAct(config, 'claim-code.created', { role, scope, expiresAt: iso(minted.expiresAt) });
  return 0;
}

async function rolesCommand (ctx, a) {
  const roles = require('../components/business/src/admin/roles.ts');
  if (a.sub === 'list') {
    const rows = await roles.listRoleRows(ctx.db);
    if (rows.length === 0) {
      console.log('No administrator role on this platform.');
      return 0;
    }
    const now = Date.now();
    const { scopeState } = require('../components/business/src/admin/scopes.ts');
    const hostings = await storeHostings(ctx);
    const coreIds = await knownCoreIds(ctx);
    for (const { userId, row } of rows) {
      const username = await localUsername(userId);
      console.log(userId + (username != null ? ' (' + username + ')' : ' (not an account of this core)'));
      for (const g of row.grants) {
        const active = roles.activeGrants({ grants: [g] }, now).length === 1;
        // An orphan scope names no region, zone, hosting or core the platform knows: it gives nothing.
        const orphan = active && scopeState(g.scope, hostings, coreIds) === 'orphan';
        console.log('  ' + g.role + ' @ ' + g.scope + '  via ' + g.via + ' by ' + g.grantedBy + ' at ' + iso(g.grantedAt) +
          (g.expiresAt != null ? ', expires ' + iso(g.expiresAt) : '') + (active ? '' : '  [inactive]') + (orphan ? '  [orphan scope]' : ''));
      }
      if (row.sessionsRevokedAt != null) console.log('  sessions revoked at ' + iso(row.sessionsRevokedAt));
    }
    return 0;
  }
  if (a.sub === 'grant') return await grantCommand(ctx, a, roles);
  // revoke
  const userId = await resolveUserId(a.target);
  if (refusedUnrecorded(ctx.config, 'role.deleted')) return 1;
  let revoked;
  try {
    revoked = await roles.revokeRole(ctx.db, userId, { role: a.role, scope: a.scope, now: Date.now(), force: a.force });
  } catch (err) {
    if (err instanceof roles.LastOwnerError) {
      console.error('admin: ' + err.message + ' (--force removes it anyway; the platform is then administered with the admin key and a claim code)');
      return 1;
    }
    throw err;
  }
  if (!revoked) {
    console.error('admin: no matching grant for ' + userId);
    return 1;
  }
  await recordAct(ctx.config, 'role.deleted', { target: userId, role: a.role, scope: a.scope, force: a.force ? 'yes' : null });
  console.log('Revoked: ' + (a.role != null ? a.role + (a.scope != null ? ' @ ' + a.scope : '') : 'every grant') + ' of ' + userId +
    '. Its administrator sessions stop at their next request.');
  return 0;
}

/** `roles grant <userId | username> --role <r> --scope <s> [--expires <when>] [--force]`. */
async function grantCommand (ctx, a, roles) {
  if (a.role == null || !roles.isRole(a.role)) throw new Error('--role must be one of: ' + roles.ROLES.join(', '));
  if (a.scope == null || !roles.isScope(a.scope)) throw new Error('--scope must be ' + SCOPE_GRAMMAR);
  const now = Date.now();
  const expiresAt = a.expires != null ? parseExpiry(a.expires, now) : null;
  const userId = await resolveAccountId(a.target);
  if (refusedUnrecorded(ctx.config, 'role.granted')) return 1;
  try {
    await roles.grantRole(ctx.db, userId, { role: a.role, scope: a.scope, grantedBy: 'cli', via: 'grant', now, expiresAt, force: a.force });
  } catch (err) {
    if (err instanceof roles.LastOwnerError) {
      console.error('admin: ' + err.message + ' (--force replaces it anyway; the platform is then administered with the admin key and a claim code)');
      return 1;
    }
    throw err;
  }
  await recordAct(ctx.config, 'role.granted', { target: userId, role: a.role, scope: a.scope, expiresAt: expiresAt != null ? iso(expiresAt) : null, force: a.force ? 'yes' : null });
  const { scopeState } = require('../components/business/src/admin/scopes.ts');
  const orphan = scopeState(a.scope, await storeHostings(ctx), await knownCoreIds(ctx)) === 'orphan';
  console.log('Granted: ' + a.role + ' @ ' + a.scope + ' to ' + userId + (expiresAt != null ? ', until ' + iso(expiresAt) : '') + '.');
  if (orphan) console.log('Note: ' + a.scope + ' names no region, zone, hosting or core this platform knows: the grant gives nothing until it does.');
  if (a.scope !== roles.SCOPE_PLATFORM) console.log('Role management, claim codes and the other platform-wide writes need a grant at scope platform.');
  return 0;
}

/**
 * `audit tail [--method <id>] [--account <userId> | --username <name|->] [--since <when>] [--limit <n>]`:
 * the last records of this core's platform trail (the administration acts),
 * read from the audit storage as GET /system/admin/audit reads it, oldest
 * first. With a storage of one file per account, a trail never written is not
 * created, and a trail file of another OS user is not opened.
 */
async function auditTailCommand ({ config, storages }, a) {
  const trail = require('../components/api-server/src/methods/systemAdminAudit.ts');
  const limit = a.limit != null ? Number(a.limit) : 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > trail.AUDIT_READ_MAX_LIMIT) throw new Error('--limit must be a whole number from 1 to ' + trail.AUDIT_READ_MAX_LIMIT);
  if (a.method != null && !/^[A-Za-z0-9._-]{1,128}$/.test(a.method)) throw new Error('--method must be a method id (letters, digits, ., _, -)');
  // `--username -`: the name is read from the standard input (kept out of the shell history).
  if (a.username === '-') a.username = fs.readFileSync(0, 'utf8').split(/\r?\n/)[0].trim();
  if (a.username != null && (a.username.length === 0 || a.username.length > 256)) throw new Error('--username must be a text of 1 to 256 characters');
  if (a.account != null && !/^[A-Za-z0-9._-]{1,128}$/.test(a.account)) throw new Error('--account must be an account id (letters, digits, ., _, -)');
  const fromTime = a.since != null ? parseSince(a.since, Date.now()) / 1000 : null;
  if (config.get('audit:active') !== true || !trail.keepsPlatformTrail(storages.auditStorage)) {
    console.error('admin: this core keeps no platform trail: audit is off, or its audit storage does not keep the trail.');
    return 1;
  }
  const noRecord = () => console.log('No record' + (a.method != null ? ' of ' + a.method : '') + (a.username != null || a.account != null ? ' on that account' : '') +
    (a.since != null ? ' since ' + iso(fromTime * 1000) : '') + ' in the platform trail of this core.');
  // Never create the trail's file (nor its journal) as another user than the server's.
  const fileProblem = trail.trailFileProblem(storages.auditStorage);
  if (fileProblem?.absent === true) {
    noRecord();
    return 0;
  }
  if (fileProblem?.otherOwner != null) {
    console.error('admin: the platform trail ' + fileProblem.path + ' belongs to the OS user with uid ' + fileProblem.otherOwner +
      ': run this command as that user (reading it as another one could leave files the server cannot write).');
    return 1;
  }
  if (a.username != null) {
    const { accountNameHash } = require('../components/business/src/admin/accountNames.ts');
    if (accountNameHash(a.username, config) == null) {
      console.error('admin: this core has no key to hash account names (accountErasure.ledger.hmacKey, auth.keyRoot or auth.adminAccessKey): the trail cannot be searched by username.');
      return 1;
    }
  }
  const page = await trail.readPlatformTrail(storages.auditStorage, { fromTime, methodId: a.method ?? undefined, target: a.account ?? undefined, targetUsername: a.username ?? undefined, limit, skip: 0 });
  const events = page.events;
  if (events.length === 0) noRecord();
  for (const e of events.reverse()) console.log(trailLine(e));
  if (page.scanLimitReached === true) {
    console.log('(the search read the ' + trail.AUDIT_READ_SCAN_MAX + ' most recent records only' +
      (page.scannedToTime != null ? '; GET /system/admin/audit with toTime=' + page.scannedToTime + ' reads further' : '') + ')');
  }
  return 0;
}

/** One line of a platform-trail record: when, what, done or refused, who, on what (no secret is ever recorded). */
function trailLine (e) {
  const action = (e.streamIds ?? []).map((s) => String(s)).find((s) => s.startsWith('action-'));
  const methodId = action != null ? action.slice('action-'.length) : '?';
  const record = e.content?.record ?? {};
  const s = record.subject ?? {};
  const who = [s.via ?? '?', s.userId, s.role != null ? s.role + '@' + s.scope + (s.localGrant ? ' (local)' : '') : null].filter((x) => x != null).join(' ');
  const outcome = String(e.type ?? '').includes('error') ? 'refused' + (e.content?.id != null ? ' (' + e.content.id + ')' : '') : 'done';
  const target = record.target != null ? '  on ' + JSON.stringify(record.target) : '';
  return iso(Math.round(e.time * 1000)) + '  ' + methodId + '  ' + outcome + '  by ' + who + target;
}

/**
 * `audit export --out <file> [--since <when>] [--until <when>]`: this core's
 * platform trail as JSON Lines, oldest first, read from the audit storage
 * (the whole trail, with none of the route's paging limits), with a manifest
 * holding its SHA-256 (`<file>.manifest.json`); both files mode 0600, never
 * overwritten. `--since` inclusive, `--until` exclusive (default: a minute
 * ago: a record takes its time before its write commits, so the last minute
 * is left to the next export, and a later `--until` is refused), so that
 * consecutive exports tile. The export is recorded in the trail
 * (`admin.cli.trail.exported`: range, count, digest, never the path); one
 * whose record this process cannot write is refused before it starts, and
 * one whose record fails once the files are written exits with status 1.
 */
async function auditExportCommand ({ config, storages }, a) {
  const trail = require('../components/api-server/src/methods/systemAdminAudit.ts');
  const { writeTrailExport, exportTargetProblem, removeStalePartials, MANIFEST_SUFFIX, EXPORT_SETTLE_MS } = require('../components/audit/src/platformTrailExport.ts');
  const now = Date.now();
  const settled = now - EXPORT_SETTLE_MS;
  const fromTime = a.since != null ? parseSince(a.since, now, '--since') / 1000 : null;
  let toTime = settled / 1000;
  if (a.until != null) {
    const until = parseSince(a.until, now, '--until');
    if (until > settled) {
      throw new Error('--until must be at least ' + (EXPORT_SETTLE_MS / 1000) + ' s ago (' + iso(settled) + '): a record of the last ' +
        (EXPORT_SETTLE_MS / 1000) + ' s may not be written yet, and the next export, starting at --until, would never hold it');
    }
    toTime = until / 1000;
  }
  if (fromTime != null && fromTime >= toTime) throw new Error('--since must be before --until');
  for (const name of removeStalePartials(a.out)) console.log('Removed ' + name + ', left by an export that was stopped.');
  const targetProblem = exportTargetProblem(a.out);
  if (targetProblem != null) {
    console.error('admin: ' + targetProblem + '.');
    return 1;
  }
  if (config.get('audit:active') !== true || !trail.keepsPlatformTrail(storages.auditStorage)) {
    console.error('admin: this core keeps no platform trail: audit is off, or its audit storage does not keep the trail.');
    return 1;
  }
  // Never create the trail's file (nor its journal) as another user than the server's.
  const fileProblem = trail.trailFileProblem(storages.auditStorage);
  if (fileProblem?.absent === true) {
    console.log('No record in the platform trail of this core: nothing exported.');
    return 0;
  }
  if (fileProblem?.otherOwner != null) {
    console.error('admin: the platform trail ' + fileProblem.path + ' belongs to the OS user with uid ' + fileProblem.otherOwner +
      ': run this command as that user (reading it as another one could leave files the server cannot write).');
    return 1;
  }
  if (refusedUnrecorded(config, 'trail.exported')) return 1;
  const recorded = trailRecordPlan(config, 'trail.exported') != null;
  const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
  const store = await storages.auditStorage.forUser(PLATFORM_TRAIL_USER_ID);
  const query = [{ type: 'lowerOrEqual', content: { field: 'time', value: toTime } }];
  if (fromTime != null) query.push({ type: 'greaterOrEqual', content: { field: 'time', value: fromTime } });
  let serverVersion = null;
  try { serverVersion = String(await require('middleware/src/project_version.ts').getAPIVersion()); } catch (_e) { /* unknown */ }
  const manifest = await writeTrailExport(store.getEventsStreamed({ query, options: { sort: { time: 1 } } }), {
    out: a.out,
    fromTime,
    toTime,
    coreId: String(config.get('core:id') ?? 'single'),
    serverVersion,
    createdAt: now / 1000
  });
  const stored = await recordAct(config, 'trail.exported', {}, {
    fromTime: manifest.fromTime, toTime: manifest.toTime, count: manifest.count, first: manifest.first, last: manifest.last, sha256: manifest.sha256
  });
  console.log('Exported ' + manifest.count + ' record(s) of the platform trail of this core' +
    (fromTime != null ? ' from ' + iso(fromTime * 1000) : '') + ' until ' + iso(toTime * 1000) + ' (excluded).');
  console.log('  file       ' + path.resolve(a.out));
  console.log('  manifest   ' + path.resolve(a.out) + MANIFEST_SUFFIX);
  console.log('  sha256     ' + manifest.sha256);
  console.log('The export holds personal data (account ids, keyed name hashes, IP addresses of opted-in public calls): keep it under the same retention policy as the trail.');
  if (!recorded) {
    console.log('Not recorded in the trail: the audit filters (audit.storage.filter, audit.platformTrail.filter) do not keep admin.cli.trail.exported.');
    return 0;
  }
  if (!stored) {
    console.error('admin: the files are complete, but the record of this export in the trail was not written (see above).');
    return 1;
  }
  return 0;
}

/**
 * `audit prune --before <when> --dry-run | --yes`: removes by hand the records
 * of this core's platform trail older than <when>, under the rules of the
 * daily pass of audit.platformTrail.retentionDays: an oldest prefix, at most
 * 50 000 records a run, the record of the removal (`admin.platformTrail.pruned`,
 * `trigger: 'cli'`, subject cli with the OS user) written in the trail and
 * read back before anything goes, never at the same time as the daily pass
 * of the core, never past what the retention allows (with no retention: 30
 * days ago), nor, with audit.platformTrail.pruneOnlyExported, past what the
 * recorded exports cover. `--dry-run` prints what would go and writes nothing;
 * `--yes` removes.
 */
async function auditPruneCommand ({ config, storages }, a) {
  const trail = require('../components/api-server/src/methods/systemAdminAudit.ts');
  const retention = require('../components/audit/src/platformTrailRetention.ts');
  const now = Date.now();
  const before = parseSince(a.before, now, '--before') / 1000;
  if (config.get('audit:active') !== true || !trail.keepsPlatformTrail(storages.auditStorage)) {
    console.error('admin: this core keeps no platform trail: audit is off, or its audit storage does not keep the trail.');
    return 1;
  }
  const problems = retention.describePlatformTrailRetention(config).problems;
  if (problems.length > 0) {
    console.error('admin: refused, nothing done: ' + problems.map((p) => p.message).join(' '));
    return 1;
  }
  const retentionDays = retention.platformTrailRetentionDays(config);
  const pruneOnlyExported = retention.platformTrailPruneOnlyExported(config);
  const allowed = retention.latestCutAllowed(retentionDays, now);
  if (before > allowed) {
    console.error('admin: refused, nothing done: --before must be ' + iso(allowed * 1000) + ' or earlier: ' + (retentionDays != null
      ? 'audit.platformTrail.retentionDays is ' + retentionDays + ' on this core, and a removal by hand never goes past the retention'
      : 'this core has no retention (audit.platformTrail.retentionDays: null), and a removal by hand keeps the last ' + retention.RETENTION_MIN_DAYS + ' days') + '.');
    return 1;
  }
  // Never create the trail's file (nor its journal) as another user than the server's.
  const fileProblem = trail.trailFileProblem(storages.auditStorage);
  if (fileProblem?.absent === true) {
    console.log('No record in the platform trail of this core: nothing to remove.');
    return 0;
  }
  if (fileProblem?.otherOwner != null) {
    console.error('admin: the platform trail ' + fileProblem.path + ' belongs to the OS user with uid ' + fileProblem.otherOwner +
      ': run this command as that user (reading it as another one could leave files the server cannot write).');
    return 1;
  }
  const platformDB = storages.platformDB;
  if (!a.dryRun) {
    // No removal without its record: refused before the trail is opened.
    if (refusedUnrecorded(config, 'trail.pruned')) return 1;
    if (trailRecordPlan(config, 'trail.pruned') == null || !retention.platformTrailKeeps(config, retention.PRUNED_METHOD_ID)) {
      console.error('admin: refused, nothing done: the audit filters (audit.storage.filter, audit.platformTrail.filter) do not keep ' +
        retention.PRUNED_METHOD_ID + ', the record a removal writes first.');
      return 1;
    }
    if (typeof platformDB?.setAccessStateIfAbsent !== 'function' || typeof platformDB.deleteAccessState !== 'function') {
      console.error('admin: refused, nothing done: the platform store keeps no expiring state, so this removal could run at the same time as the daily pass.');
      return 1;
    }
  }
  const { PLATFORM_TRAIL_USER_ID } = require('storages/interfaces/auditStorage/AuditStorage.ts');
  const handle = await storages.auditStorage.forUser(PLATFORM_TRAIL_USER_ID);
  if (typeof handle.pruneRange !== 'function' || typeof handle.pruneThrough !== 'function' || typeof handle.getEvents !== 'function') {
    console.error('admin: the audit storage of this core cannot remove records of the platform trail.');
    return 1;
  }
  const cap = retention.PRUNE_BATCH * retention.PRUNE_MAX_BATCHES;
  const limitLine = 'the latest cut allowed is ' + iso(allowed * 1000) + ' (' +
    (retentionDays != null ? 'retention ' + retentionDays + ' days' : 'no retention: ' + retention.RETENTION_MIN_DAYS + ' days kept') + ')';
  if (a.dryRun) {
    const plan = await retention.planPrune(handle, { allowedCutoff: before, pruneOnlyExported, cap });
    console.log('Dry run: nothing removed, nothing recorded.');
    console.log('  cut         ' + iso(plan.cutoffTime * 1000) + ' (the records older than this would be removed)');
    console.log('  asked       --before ' + iso(before * 1000) + '; ' + limitLine);
    console.log('  watermark   ' + (!pruneOnlyExported
      ? 'off (audit.platformTrail.pruneOnlyExported: false)'
      : plan.exportedUntil != null
        ? 'on: the recorded exports cover the trail until ' + iso(plan.exportedUntil * 1000)
        : 'on: no recorded export covers the oldest record'));
    // At most: a record chained above the audit chain's cut waits (the run says what went).
    console.log('  records     at most ' + plan.range.count + (plan.range.first != null && plan.range.last != null
      ? ', from ' + iso(plan.range.first.time * 1000) + ' to ' + iso(plan.range.last.time * 1000)
      : '') + (plan.capped ? ' (one run removes at most ' + cap + ': run it again after)' : ''));
    if (pruneOnlyExported) console.log('  held back   ' + plan.heldBack + ' (older than --before, no recorded export covers them)');
    return 0;
  }
  // The anchor at the cut is signed with this core's checkpoint key, when it has one.
  let checkpointer;
  try {
    checkpointer = require('../components/audit/src/auditCheckpoints.ts').createAuditCheckpointer(config, require('@pryv/boiler').getLogger('audit-chain'));
  } catch (err) {
    console.error('admin: refused, nothing done: the audit chain checkpoint key: ' + err.message);
    return 1;
  }
  let written = null;
  const outcome = await retention.prunePlatformTrail({
    checkpointer,
    retentionDays,
    before,
    pruneOnlyExported,
    trigger: 'cli',
    trail: handle,
    state: platformDB,
    // The same window as the daily pass of this core (named as the pass names it).
    coreId: String(config.get('core:id') ?? 'single'),
    record: async (record) => {
      const plan = trailRecordPlan(config, 'trail.pruned');
      if (plan == null || plan.problem != null) return false;
      await require('../components/api-server/src/methods/helpers/shellActTrail.ts').writeShellRecord(plan, 'admin-cli', record);
      written = record;
      // Before the read-back: if that then fails, the log and syslog hold a line
      // for a removal that was not done (overstating is the accepted direction).
      await announceAct(config, 'trail.pruned', {}, { cutoffTime: record.result.cutoffTime, removed: record.result.removed, trigger: 'cli' });
      return true;
    },
    logger: require('@pryv/boiler').getLogger('platform-trail-retention')
  });
  const heldBack = outcome.heldBack ?? 0;
  const heldLine = (out = console.log) => out(heldBack + ' record(s) older than ' + iso(before * 1000) + ' are left: no recorded export covers them ' +
    '(audit.platformTrail.pruneOnlyExported). Export them first (node bin/admin.js audit export), then run this again.');
  // Records older than the cut chained above the audit chain's cut: they wait (or, after a row whose record is gone, stay).
  const waiting = outcome.waiting;
  const waitingLine = () => {
    if (waiting == null || waiting.count === 0) return;
    console.log(waiting.count + ' record(s) older than ' + iso(before * 1000) + ' wait: they are chained in the audit chain above the cut, ' +
      (waiting.gone
        ? 'after the chain row at seq ' + waiting.stopSeq + ', whose record is gone: no cut passes it. Verify the trail: node bin/audit-chain.js verify --user platform-trail.'
        : 'after a record not old enough yet' + (waiting.stopSeq != null ? ' (seq ' + waiting.stopSeq + ')' : '') + ': they go once it is.'));
  };
  switch (outcome.status) {
    case 'pruned': {
      const result = written?.result ?? {};
      console.log('Removed ' + outcome.removed + ' record(s) of the platform trail of this core older than ' + iso(result.cutoffTime * 1000) + '.');
      console.log('  recorded    ' + retention.PRUNED_METHOD_ID + ' (first ' + iso(result.first.time * 1000) + ', last ' + iso(result.last.time * 1000) + ')');
      console.log('  export      ' + (result.exportRef != null
        ? 'sha256 ' + result.exportRef.sha256 + ' holds them'
        : result.exportedUntil != null
          ? 'the recorded exports hold them (they cover the trail until ' + iso(result.exportedUntil * 1000) + ')'
          : 'no single recorded export holds them all'));
      if (outcome.capped) console.log('More are due (one run removes at most ' + cap + '): run the same command again.');
      if (heldBack > 0) heldLine();
      waitingLine();
      return 0;
    }
    case 'nothing':
      if (waiting != null && waiting.count > 0) {
        console.log('Nothing removed from the platform trail of this core.');
        waitingLine();
      } else {
        console.log('No record older than ' + iso(before * 1000) + ' in the platform trail of this core: nothing removed.');
      }
      return 0;
    case 'chain-failed': {
      const failure = outcome.chainFailure ?? { reason: 'unknown', seq: null };
      console.error('admin: refused, nothing written nor removed: the audit chain of the platform trail fails the check a removal makes first ' +
        (failure.reason === 'chain-unreadable'
          ? '(the audit storage cannot read the chain)'
          : '(first failure: ' + failure.reason + (failure.seq != null ? ' at seq ' + failure.seq : '') + ')') +
        '. Verify the trail and deal with the finding before removing anything: node bin/audit-chain.js verify --user platform-trail');
      return 1;
    }
    case 'unexported':
      console.error('admin: nothing removed.');
      heldLine(console.error);
      return 1;
    case 'busy':
      console.error('admin: refused, nothing done: a removal of this core\'s platform trail is running (the daily pass, or another audit prune), ' +
        'or one was stopped before its end: its window expires at most one hour after it started. Try again later.');
      return 1;
    case 'unrecorded':
      console.error('admin: nothing removed: the record of the removal could not be written in the trail, or was not found there once written (see above).');
      return 1;
    case 'unanchored':
      console.error('admin: nothing removed: the anchor of the audit chain at the cut could not be stored in the trail (see above); its record is in the trail; run it again.');
      return 1;
    case 'refused':
      console.error('admin: refused, nothing done: ' + limitLine + '.');
      return 1;
    default:
      console.error(written != null
        ? 'admin: the removal failed after ' + outcome.removed + ' record(s) (see above); its record is in the trail; run it again.'
        : 'admin: the removal failed before anything was recorded (see above): nothing was removed nor recorded.');
      return 1;
  }
}

/**
 * `audit prune-users (--before <when> | --days <n>) [--user <id>]... [--max-minutes <n>] [--json] --dry-run | --yes`:
 * the retention of the accounts' audit trails run by hand (a first backlog,
 * one account), under the rules of the daily pass of
 * audit.accountTrails.retentionDays (logic:
 * api-server/src/methods/helpers/accountTrailsPruneCommand.ts). Exit 0: done,
 * nothing due, or stopped on its time; 1: a trail refused, failed or not
 * opened (the others were handled); 2: the run could not start.
 */
async function auditPruneUsersCommand ({ config }, a) {
  const now = Date.now();
  let before;
  try {
    before = (a.days != null ? now - a.days * 86400000 : parseSince(a.before, now, '--before')) / 1000;
  } catch (err) {
    console.error('admin: ' + err.message);
    return 2;
  }
  if (a.yes) {
    // Each cut is recorded in the account's own trail, through the audit of this process.
    try {
      await require('audit').default.init();
    } catch (err) {
      console.error('admin: refused, nothing done: the audit cannot be opened: ' + ((err && err.message) || String(err)));
      return 2;
    }
  }
  const { pruneUsersCommand, PRUNE_USERS_MAX_MINUTES } = require('../components/api-server/src/methods/helpers/accountTrailsPruneCommand.ts');
  return await pruneUsersCommand(config, {
    before,
    users: a.users,
    maxMinutes: a.maxMinutes ?? PRUNE_USERS_MAX_MINUTES,
    json: a.json,
    dryRun: a.dryRun,
    now
  }, {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    announce: (result) => announceAct(config, 'trail.accounts-pruned', {}, result)
  });
}

/**
 * `90m`, `12h`, `30d` ago, a date (`2025-01-01`: 00:00 UTC) or an ISO 8601
 * date-time with its zone (`2025-01-01T12:00:00Z`, `...+01:00`): milliseconds
 * since the epoch, not in the future. Anything else is refused, never guessed
 * (a date-time without a zone, trailing text, a day the month does not have).
 */
function parseSince (raw, now, option = '--since') {
  const s = String(raw).trim();
  const m = /^(\d+)\s*([mhd])$/i.exec(s);
  const at = m != null
    ? now - Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()]
    : parseIsoInstant(s);
  if (!Number.isFinite(at)) {
    throw new Error(option + ' must be a duration (90m, 12h, 30d), a date (2025-01-01, read as 00:00 UTC) or an ISO 8601 date-time ' +
      'with its zone (2025-01-01T00:00:00Z, 2025-01-01T01:00:00+01:00)');
  }
  if (at > now) throw new Error(option + ' must not be in the future');
  return at;
}

/** A strict ISO 8601 date (UTC midnight) or date-time with an explicit zone: milliseconds since the epoch, else NaN. */
function parseIsoInstant (s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-](\d{2}):(\d{2})))?$/.exec(s);
  if (m == null) return NaN;
  const [, y, mo, d, h, mi, sec, , zh, zm] = m;
  const day = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (day.getUTCFullYear() !== Number(y) || day.getUTCMonth() !== Number(mo) - 1 || day.getUTCDate() !== Number(d)) return NaN;
  if (h != null && (Number(h) > 23 || Number(mi) > 59 || Number(sec ?? 0) > 59)) return NaN;
  if (zh != null && (Number(zh) > 23 || Number(zm) > 59)) return NaN;
  return Date.parse(h == null ? s + 'T00:00:00Z' : s);
}

async function sessionsCommand (ctx, a) {
  const roles = require('../components/business/src/admin/roles.ts');
  const userId = await resolveUserId(a.target);
  if (refusedUnrecorded(ctx.config, 'sessions.revoked')) return 1;
  if (!await roles.revokeSessionsOf(ctx.db, userId, Date.now())) {
    console.error('admin: ' + userId + ' holds no administrator role (no session to revoke)');
    return 1;
  }
  await recordAct(ctx.config, 'sessions.revoked', { target: userId });
  console.log('Every administrator session of ' + userId + ' opened until now is refused from its next request, and every script token it holds minted until now.');
  return 0;
}

/**
 * `tokens list [--json]`: every script token of the platform (the rows are
 * platform-wide): the row's state (active, expired, revoked,
 * holder-without-role) and whether this core takes it now (`here`: usable,
 * or why not: core-policy, revoked, expired, holder, ttl-cap, no-permission);
 * ids, names, holders, never a secret. Reads only (deletes nothing), not
 * recorded (as the route's list).
 */
async function tokensListCommand ({ config, db }, a) {
  const { listTokens, tokenHereContext } = require('../components/business/src/admin/tokens.ts');
  const list = await listTokens(db, Date.now(), tokenHereContext(config));
  if (a.json) {
    process.stdout.write(JSON.stringify({ tokens: list }) + '\n');
    return 0;
  }
  if (list.length === 0) {
    console.log('No script token.');
    return 0;
  }
  for (const t of list) {
    console.log([t.id, t.state, JSON.stringify(t.name), 'holder ' + t.holder, t.permissions.join(','), 'expires ' + iso(t.expiresAt),
      t.here.usable ? 'usable here (' + t.here.permissions.join(',') + ')' : 'not usable here: ' + t.here.reason,
      ...(t.revokedAt != null ? ['revoked ' + iso(t.revokedAt) + ' by ' + t.revokedBy] : [])].join('\t'));
  }
  return 0;
}

/**
 * `tokens revoke <tokenId>`: a script token refused from its next request on
 * every core (its row kept, marked revoked by `cli`); recorded in the
 * platform trail (`admin.cli.token.revoked`: the id and the holder). A
 * revoked token answers as such, unchanged.
 */
async function tokensRevokeCommand ({ config, db }, a) {
  const { revokeToken, isTokenIdInput } = require('../components/business/src/admin/tokens.ts');
  const id = String(a.target).toLowerCase();
  if (!isTokenIdInput(id)) {
    console.error('admin: a token id is 16 to 64 hex characters (the id of tokens list)');
    return 2;
  }
  if (refusedUnrecorded(config, 'token.revoked')) return 1;
  const done = await revokeToken(db, id, { now: Date.now(), by: 'cli' });
  if (done.outcome === 'unknown') {
    console.error('admin: no script token has the id ' + id);
    return 1;
  }
  if (done.outcome === 'ambiguous') {
    console.error('admin: ' + done.count + ' script tokens start with ' + id + ': give a longer prefix of the hash (17 to 64 hex characters)');
    return 1;
  }
  const view = done.view;
  await recordAct(config, 'token.revoked', { target: view.holder, tokenId: view.id, alreadyRevoked: done.outcome === 'already-revoked' ? 'true' : 'false' });
  console.log(done.outcome === 'revoked'
    ? 'Revoked: the script token ' + view.id + ' (' + JSON.stringify(view.name) + ', holder ' + view.holder + ') is refused from its next request on every core.'
    : 'Already revoked at ' + iso(view.revokedAt) + ' by ' + view.revokedBy + ': the script token ' + view.id + ' is unchanged.');
  return 0;
}

/**
 * `accesses revoke <username> <accessId> [--unused-since <when>] [--dry-run]`:
 * one access of an account of this core deleted without the owner's token,
 * as `accesses.delete` deletes it (methods/helpers/operatorAccessRevoke.ts):
 * the accesses it created go with it, recorded in the account's audit trail
 * (`accesses.deleted`, source `operator-cli`, cause `operator-revoked`) and in
 * the platform trail (`admin.cli.access.revoked`: account id, access ids and
 * type, never a token nor a name). Personal, platform, account-delegation and
 * consent relationship accesses are refused. `--unused-since`: refused when
 * the access, or one that would go with it, was used after <when> or was
 * never used and created after it, and when this platform does not record
 * the use of accesses (`accessTracking.isActive`).
 * `--dry-run`: what would be revoked, nothing written.
 */
async function accessesRevokeCommand ({ config, db }, a) {
  const unusedSince = a.unusedSince != null ? parseSince(a.unusedSince, Date.now(), '--unused-since') / 1000 : null;
  const { localAccount } = require('../components/api-server/src/methods/helpers/managedStorageAccounts.ts');
  const { planRevoke, revokeAccess, accessUseRecorded } = require('../components/api-server/src/methods/helpers/operatorAccessRevoke.ts');
  const { kindOf } = require('../components/api-server/src/methods/helpers/accessWriteAudit.ts');
  const account = await localAccount(a.target);
  if (account == null) {
    console.error('admin: not an account of this core: ' + a.target + ' (run this on the account\'s core).');
    return 1;
  }
  // Without access tracking no `lastUsed` is written: "never used" would pass every access.
  if (unusedSince != null && !await accessUseRecorded(config, db)) {
    console.error('admin: refused, nothing done: --unused-since cannot be checked: accessTracking.isActive is not true on this platform, ' +
      'so the use of an access is not recorded.');
    return 1;
  }
  const plan = await planRevoke(account, a.accessId, unusedSince);
  const typeOf = (x) => (x.type ?? '?') + (kindOf(x).kind != null ? ' (' + kindOf(x).kind + ')' : '');
  const line = (x) => x.id + '  ' + typeOf(x) + '  ' + JSON.stringify(x.name ?? '') +
    '  created ' + (typeof x.created === 'number' ? iso(x.created * 1000) : '?') +
    '  last used ' + (typeof x.lastUsed === 'number' ? iso(x.lastUsed * 1000) : 'never') +
    (typeof x.expires === 'number' && x.expires * 1000 < Date.now() ? '  expired ' + iso(x.expires * 1000) : '');
  switch (plan.refused) {
    case null: break;
    case 'unknown-access':
      console.error('admin: ' + account.username + ' holds no access ' + plan.accessId + '.');
      return 1;
    case 'already-deleted':
      console.error('admin: the access ' + plan.accessId + ' of ' + account.username + ' is already deleted' +
        (typeof plan.deleted === 'number' ? ' (at ' + iso(plan.deleted * 1000) + ')' : '') + '.');
      return 1;
    case 'stale-serial':
      console.error('admin: refused, nothing done: ' + a.accessId + ' is not the current version of the access ' + plan.access.id +
        ' (' + (plan.current == null ? 'never updated: give its id alone' : 'now ' + plan.access.id + ':' + plan.current) + ').');
      return 1;
    case 'personal':
      console.error('admin: refused, nothing done: ' + plan.access.id + ' is a personal access, a sign-in session of the account: ' +
        'it ends when its holder signs out or changes the password (its deletion would leave no record in the account\'s audit trail).');
      return 1;
    case 'platform':
      console.error('admin: refused, nothing done: ' + plan.access.id + ' is a platform access of the managed store: ' +
        'its root goes, with every access it created, with `managed-storage root delete ' + account.username + '`.');
      return 1;
    case 'delegation':
      console.error('admin: refused, nothing done: ' + (plan.holder.id === plan.access.id ? 'this access' : 'the access ' + plan.holder.id + ', which would go with it,') +
        ' is managed by the account-delegation plugin (accesses.delete refuses it too): it ends with the delegation.');
      return 1;
    case 'consent':
      console.error('admin: refused, nothing done: ' + (plan.holder.id === plan.access.id ? 'this access' : 'the access ' + plan.holder.id + ', which would go with it,') +
        ' is a consent relationship access: accesses.delete tells the counterparty, which this tool cannot do; withdraw it through the consent.');
      return 1;
    case 'used-since':
      console.error('admin: refused, nothing done: not unused since ' + iso(plan.since * 1000) + ' (--unused-since):');
      for (const x of plan.usedAfter) console.error('  used after it:              ' + line(x));
      for (const x of plan.createdAfter) console.error('  created after it, unused:   ' + line(x));
      return 1;
    default:
      throw new Error('unexpected plan');
  }
  const { access, cascade } = plan;
  // Checked before anything is written, by the dry run too: the platform
  // trail (`refusedUnrecorded`) and the account's audit trail, which takes
  // the record of the deletion (as the route's call row).
  let trailProblem = null;
  try {
    trailProblem = trailRecordPlan(config, 'access.revoked')?.problem ?? null;
  } catch (err) {
    trailProblem = (err && err.message) || String(err);
  }
  let accountTrail = 'audit-inactive';
  let auditError = null;
  if (config.get('audit:active') === true) {
    try {
      const audit = require('audit').default;
      await audit.init();
      const destinations = audit.filter.isAudited('accesses.deleted');
      accountTrail = destinations && destinations.storage === true ? 'kept' : 'not-audited';
    } catch (err) {
      auditError = (err && err.message) || String(err);
    }
  }
  const accountTrailNote = {
    kept: 'recorded in the account\'s audit trail (accesses.deleted, cause operator-revoked)',
    'audit-inactive': 'NOT recorded in the account\'s audit trail: audit.active is not true on this core',
    'not-audited': 'NOT recorded in the account\'s audit trail: audit.storage.filter does not keep accesses.deleted'
  };
  if (a.dryRun) {
    console.log('Dry run: nothing revoked, nothing recorded.');
    console.log('  account   ' + account.id + ' (' + account.username + ')');
    console.log('  access    ' + line(access));
    console.log('  with it   ' + (cascade.length === 0 ? 'none (it created no live access)' : cascade.length + ' access(es) it created:'));
    for (const x of cascade) console.log('    ' + line(x));
    if (trailProblem == null && auditError == null) {
      console.log('  record    ' + accountTrailNote[accountTrail]);
      return 0;
    }
    console.error('admin: the revocation would be refused: ' + (trailProblem != null
      ? 'its record goes to the platform trail of this core and this process cannot write it: ' + trailProblem
      : 'the audit cannot be opened: ' + auditError));
    return 1;
  }
  if (refusedUnrecorded(config, 'access.revoked')) return 1;
  if (auditError != null) {
    console.error('admin: refused, nothing done: the audit cannot be opened, the revocation would leave no record in the account\'s audit trail: ' + auditError);
    return 1;
  }
  const outcome = await revokeAccess(account, plan);
  switch (outcome.status) {
    case 'gone':
      console.error('admin: the access ' + access.id + ' of ' + account.username + ' was deleted meanwhile: nothing done.');
      return 1;
    case 'not-deleted':
      console.error('admin: nothing deleted, the access ' + access.id + ' of ' + account.username + ' is still live: ' + outcome.error);
      return 1;
    case 'unknown':
      console.error('admin: the revocation failed, and whether the access ' + access.id + ' is deleted could not be read: ' + outcome.error +
        '. Run it again with --dry-run to see.');
      return 1;
    default: break;
  }
  const unfinished = outcome.status === 'unfinished';
  const recorded = await recordAct(config, 'access.revoked', {
    target: account.id,
    accessId: access.id,
    accessType: access.type ?? null,
    cascaded: String(outcome.related.length),
    unusedSince: unusedSince != null ? iso(unusedSince * 1000) : null,
    partial: unfinished ? 'true' : null,
    accountTrail: outcome.record === 'written' || outcome.record == null ? null : outcome.record
  }, outcome.related.length > 0
    ? { related: outcome.related, ...(outcome.unplanned.length > 0 ? { unplanned: outcome.unplanned } : {}) }
    : undefined);
  const told = await runningCoreTold(config);
  if (unfinished) {
    console.error('admin: the access ' + access.id + ' of ' + account.username + ' IS deleted' +
      (outcome.related.length > 0 ? ', with ' + outcome.related.join(', ') : '') +
      ', but the deletion did not finish: ' + outcome.error + '. What comes after the deletion (an access created meanwhile, ' +
      'OAuth refresh chains, the release of its alias, the change notifications) may be left undone: check the account\'s accesses and aliases.');
  } else {
    console.log('Revoked: the access ' + access.id + ' (' + typeOf(access) + ') of ' + account.username +
      (outcome.related.length > 0 ? ' and ' + outcome.related.length + ' access(es) it created: ' + outcome.related.join(', ') : '') + '.');
  }
  if (outcome.unplanned.length > 0) {
    console.log('Also deleted, not in the plan (created or come into the chain since it was read): ' + outcome.unplanned.join(', ') + '.');
  }
  const recordOk = outcome.record !== 'failed';
  if (outcome.record === 'failed') {
    console.error('admin: the access is deleted, but its record in the account\'s audit trail was NOT written (see the log above).');
  } else {
    console.log('Record: ' + (outcome.record === 'written' ? accountTrailNote.kept : accountTrailNote[outcome.record ?? accountTrail]) + '.');
  }
  console.log(told);
  for (const f of outcome.indexFailures) console.error('admin: the access ' + f.id + ' is deleted, but its breach-scope index row was not marked deleted: ' + f.error);
  return !unfinished && recorded && recordOk && outcome.indexFailures.length === 0 ? 0 : 1;
}

/**
 * After a revocation: waits until the pub/sub broker routed what this
 * process published (the access cache bust, the webhooks stop, the change
 * notifications) and says what a running core of this host got.
 */
async function runningCoreTold (config) {
  let outcome;
  try {
    outcome = await require('messages').pubsub.flushPublished(5000);
  } catch (_err) {
    outcome = 'unreachable';
  }
  if (outcome === 'routed') return 'Running core: told (its workers drop the access from their cache and stop its webhooks): the token is refused from now on.';
  const port = config.has('tcpBroker:port') ? config.get('tcpBroker:port') : 4222;
  const why = outcome === 'alone' ? 'no running core found on the pub/sub broker (port ' + port + ')' : 'the pub/sub broker (port ' + port + ') did not answer';
  const maxAge = Math.min(Number(config.get('caching:accessMaxAgeSeconds') ?? 60) || 60, 300);
  const cached = config.get('caching:isActive')
    ? ' it may accept the deleted token for up to ' + maxAge + ' s (caching.accessMaxAgeSeconds), and'
    : '';
  return 'Running core: not told (' + why + '). If this core\'s API is running,' + cached +
    ' it keeps the access\'s webhooks running until it restarts: restart it to apply the revocation at once.';
}

/**
 * `managed-storage status <username>`, `managed-storage root create|delete <username>`:
 * an account's managed store (platform-controlled streams and events), as the
 * `/system/admin/managed-storage/accounts/*` routes do it. Accounts of this
 * core only. The root's token is printed (also for a root that existed, the
 * print recorded in the platform trail with `created: false`): keep the output
 * out of shared logs. `--json` (status, root create): stdout carries one JSON
 * object and its newline, nothing else (logs and errors go to stderr); the
 * exit codes and the record are the text form's.
 */
async function managedStorageCommand ({ config }, a) {
  const accounts = require('../components/api-server/src/methods/helpers/managedStorageAccounts.ts');
  if (!accounts.managedStoreMounted()) {
    console.error('admin: this core does not mount the managed store (managedStorage.active is not true in its configuration).');
    return 1;
  }
  const account = await accounts.localAccount(a.target);
  if (account == null) {
    console.error('admin: not an account of this core: ' + a.target + ' (run this on the account\'s core).');
    return 1;
  }
  if (a.sub === 'status') {
    const s = await accounts.accountStatus(account);
    if (a.json) {
      const reserved = await accounts.reservedNameHolders(account);
      process.stdout.write(JSON.stringify({
        username: account.username,
        accountId: s.userId,
        enabled: s.enabled === true,
        streams: s.streams,
        events: s.events,
        reserved: reserved.map((b) => ({ id: b.id, name: b.name, blocksRoot: b.blocksRoot === true }))
      }) + '\n');
      return 0;
    }
    console.log('account   ' + s.userId + ' (' + account.username + ')');
    console.log('enabled   ' + (s.enabled ? 'yes (it holds a root access)' : 'no (no root access)'));
    console.log('streams   ' + s.streams);
    console.log('events    ' + s.events);
    const blockers = await accounts.reservedNameHolders(account);
    if (blockers.length > 0) {
      console.log('reserved  ' + blockers.length + ' access(es) named platform:... that are not platform accesses (created before the name was reserved): ' +
        blockers.map((b) => b.id + ' "' + b.name + '"').join(', ') + (blockers.some((b) => b.blocksRoot) ? '; one holds the root\'s name and blocks its creation' : ''));
    }
    return 0;
  }
  if (a.action === 'create') {
    if (refusedUnrecorded(config, 'managed-storage.root.created')) return 1;
    let minted;
    try {
      minted = await accounts.createOrGetRoot(account);
    } catch (err) {
      if (err instanceof accounts.RootNameTakenError || err instanceof accounts.ServiceApiMissingError) {
        console.error('admin: ' + err.message);
        return 1;
      }
      // Whether the root was written before the failure is unknown here.
      console.error('admin: ' + ((err && err.message) || err));
      console.error('admin: the root access may have been created: `managed-storage status ' + account.username +
        '` tells; if it says enabled, `managed-storage root create ' + account.username + '` prints it.');
      return 1;
    }
    const { created, access } = minted;
    // Recorded whenever a token is printed, an existing root's too: every
    // disclosure of a root token is in the platform trail.
    const recorded = await recordAct(config, 'managed-storage.root.created', { target: account.id, accessId: access.id, created: created ? 'true' : 'false' });
    if (a.json) {
      // One JSON object on stdout, nothing else (logs and errors go to stderr); `recorded: false` when the
      // platform-trail record failed after the mint (the warning is on stderr, as in the text form).
      process.stdout.write(JSON.stringify({ username: account.username, accountId: account.id, accessId: access.id, apiEndpoint: access.apiEndpoint, existing: !created, ...(recorded ? {} : { recorded: false }) }) + '\n');
      return 0;
    }
    const rule = '='.repeat(72);
    process.stdout.write([
      '',
      rule,
      '  MANAGED STORE ROOT ACCESS of ' + account.username + ' (account ' + account.id + ')' + (created ? '' : ', existing'),
      '',
      '  access id     ' + access.id,
      '  apiEndpoint   ' + access.apiEndpoint,
      '',
      '  It holds `manage` on :_managed: of this account and creates the service',
      '  accesses with POST /accesses. Hand it to the platform service directly.',
      rule,
      ''
    ].join('\n') + '\n');
    return 0;
  }
  if (refusedUnrecorded(config, 'managed-storage.root.deleted')) return 1;
  const deleted = await accounts.deleteRoot(account);
  if (deleted == null) {
    console.error('admin: ' + account.username + ' holds no root access.');
    return 1;
  }
  await recordAct(config, 'managed-storage.root.deleted', { target: account.id, accessId: deleted.accessDeletion.id, children: String(deleted.relatedDeletions.length) });
  console.log('Deleted: the root access ' + deleted.accessDeletion.id + ' of ' + account.username + ' and ' + deleted.relatedDeletions.length +
    ' access(es) it created. The managed data stays. A running core may still accept a deleted token until its access cache expires (one minute by default).');
  return 0;
}

/**
 * `limits report`: per account of this core, the figures of the account quotas
 * and the stored items larger than each size limit, under the configured
 * limits or the ones given with `--assume`. Reads only, prints usernames and
 * counts only.
 */
async function limitsReportCommand ({ config }, a) {
  const { buildLimitsReport, assumedLimits, reportLines } = require('../components/api-server/src/methods/helpers/limitsReport.ts');
  const limits = assumedLimits((key) => config.get(key), a.assume);
  let accounts = null;
  if (a.account != null) {
    const id = await resolveAccountId(a.account);
    const { getUsersRepository } = require('business/src/users/index.ts');
    accounts = [{ id, username: await (await getUsersRepository()).getUsernameForUserId(id) }];
  }
  const report = await buildLimitsReport(accounts, limits);
  if (a.json) console.log(JSON.stringify(report, null, 2));
  else for (const line of reportLines(report)) console.log(line);
  return report.failed.length > 0 ? 1 : 0;
}

/** The fields of `users list` without `--fields`, in the text and CSV forms (JSON: every field). */
const USERS_LIST_DEFAULT_FIELDS = Object.freeze(['username', 'id', 'email', 'language']);

/**
 * `users list [--fields <name>,...] [--json | --csv]`: the accounts of this
 * core, by username, with the fields `GET /system/admin/users` answers (the
 * same function, helpers/usersList.ts): for the operator's scripts where the
 * admin key does not reach that route (`auth.adminAccessKeyScope:
 * break-glass`). Reads only; the run is recorded in the platform trail (the
 * fields, the format and the count, never a name nor an email) before
 * anything is printed, as the route's call is.
 */
async function usersListCommand ({ config }, a) {
  const { listUsers, listedFieldNames, usersListDeps } = require('../components/api-server/src/methods/helpers/usersList.ts');
  const deps = await usersListDeps();
  let fields = null;
  if (a.fields != null) {
    const known = listedFieldNames(deps.platform.isSingleCore);
    fields = [...new Set(a.fields.split(',').map((f) => f.trim()))];
    const unknown = fields.filter((f) => !known.includes(f));
    if (unknown.length > 0) {
      console.error('admin: --fields: not a field of the list: ' + unknown.map((f) => JSON.stringify(f)).join(', ') + ' (the fields: ' + known.join(', ') + ')');
      return 2;
    }
  }
  if (refusedUnrecorded(config, 'users.listed')) return 1;
  const format = a.json ? 'json' : a.csv ? 'csv' : 'text';
  const { total, users } = await listUsers(deps, { sorted: true, search: null, skip: 0, limit: null });
  const recorded = await recordAct(config, 'users.listed', { fields: fields != null ? fields.join(',') : 'default', format }, { accounts: users.length });
  if (!recorded) return 1;
  if (format === 'json') {
    const pick = (u) => fields == null ? u : Object.fromEntries(fields.map((f) => [f, u[f] ?? null]));
    console.log(JSON.stringify({ total, users: users.map(pick) }, null, 2));
    return 0;
  }
  const shown = fields ?? USERS_LIST_DEFAULT_FIELDS;
  if (format === 'csv') {
    console.log(shown.map(csvCell).join(','));
    for (const u of users) console.log(shown.map((f) => csvCell(u[f])).join(','));
    return 0;
  }
  // One line per account, the fields separated by a tab.
  for (const u of users) console.log(shown.map((f) => listedText(u[f]).replace(UNSHOWN_ON_A_LINE, '?')).join('\t'));
  return 0;
}

/**
 * What a terminal or a reader of lines must not get from a value set by an
 * account holder: the C0 and C1 control characters (escape sequences), the
 * line and paragraph separators and the bidirectional overrides and isolates
 * (which reorder what the operator reads). Shown as `?`.
 */
const UNSHOWN_ON_A_LINE = unshownClass([[0x00, 0x1f], [0x7f, 0x9f], [0x2028, 0x202e], [0x2066, 0x2069]]);
/** The same in a CSV cell, but for the tab, CR and LF a quoted cell holds. */
const UNSHOWN_IN_A_CELL = unshownClass([[0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x9f], [0x2028, 0x202e], [0x2066, 0x2069]]);

/** A global character class of the code point ranges `[from, to]`, written as escapes. */
function unshownClass (ranges) {
  const esc = (cp) => '\\u' + cp.toString(16).padStart(4, '0');
  return new RegExp('[' + ranges.map(([from, to]) => esc(from) + '-' + esc(to)).join('') + ']', 'g');
}

/** A listed value as text: empty when absent, JSON when not a string (`storageUsed`). */
function listedText (v) {
  return v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
}

/**
 * A CSV cell (RFC 4180 quoting) of a value set by an account holder: masked as
 * UNSHOWN_IN_A_CELL, and a value a spreadsheet would read as a formula (its
 * first character `=`, `+`, `-`, `@`, a tab or a CR) prefixed with `'`
 * (OWASP's CSV injection advice). `--json` gives the values as stored.
 */
function csvCell (v) {
  let s = listedText(v).replace(UNSHOWN_IN_A_CELL, '?');
  if (/^[=+\-@\t\r]/.test(s)) s = '\'' + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/**
 * The consent relationships of this core's accounts whose counterparty does
 * not verify against the host it names, or is outside cmc.allowedPeerHosts
 * (methods/helpers/cmcPeersAudit.ts). Read-only; the run is recorded in the
 * platform trail, counts only.
 */
async function auditPeersCommand ({ config }, a) {
  const { auditPeers, storedAccounts, isFinding, isNeverVerified, rowLine, trailResultOf, exitCodeOf } = require('../components/api-server/src/methods/helpers/cmcPeersAudit.ts');
  const { cmcCounterpartyVerifier, cmcPeerPolicy, cmcVerifierSettings } = require('../components/api-server/src/methods/helpers/cmcCounterpartyVerifier.ts');
  const { getUsersLocalIndex, getStorageLayer } = require('storage');
  let users = await (await getUsersLocalIndex()).getAllByUsername(); // { username: userId }
  if (a.username != null) {
    const name = a.username.toLowerCase();
    if (users[name] == null) {
      console.error('admin: not an account of this core: ' + a.username + ' (run this on the account\'s core).');
      return 1;
    }
    users = { [name]: users[name] };
  }
  if (refusedUnrecorded(config, 'cmc.peers-audited')) return 1;
  const policy = cmcPeerPolicy();
  const settings = cmcVerifierSettings();
  const { rows, failures, summary } = await auditPeers({
    accounts: storedAccounts((await getStorageLayer()).accesses, users),
    verify: cmcCounterpartyVerifier(),
    policy,
    settings,
    offline: a.offline,
    maxHosts: a.maxHosts
  });
  if (a.json) {
    for (const row of rows) console.log(JSON.stringify(row));
    console.log(JSON.stringify({ summary }));
  } else {
    const list = config.get('cmc:allowedPeerHosts');
    console.log('core                  ' + String(config.get('core:id') ?? 'single'));
    console.log('identity host         ' + settings.localHost);
    console.log('cmc.allowedPeerHosts  ' + (policy.active ? (Array.isArray(list) ? list.length : 0) + ' host(s), and this platform' : 'off'));
    console.log('');
    const findings = rows.filter(isFinding);
    for (const row of findings) console.log(rowLine(row));
    if (findings.length > 0) console.log('');
    const neverVerified = rows.filter(isNeverVerified);
    if (neverVerified.length > 0) {
      console.log('never verified, no endpoint to check (to review, not findings):');
      for (const row of neverVerified) console.log(rowLine(row));
      console.log('');
    }
    console.log('peer hosts:');
    for (const h of summary.hosts) console.log('  ' + h.host + '  ' + h.relationships + '  ' + Object.entries(h.verdicts).map(([v, n]) => v + ' ' + n).join(', '));
    console.log('');
    console.log('accounts ' + summary.accounts + ', relationships ' + summary.relationships + ': verified ' + summary.verified + ', unpaired ' + summary.unpaired +
      ', not allowed ' + summary.notAllowed + ', unverified ' + summary.unverified + ', unreachable ' + summary.unreachable + ', not checked ' + summary.notChecked +
      '; hosts looked up ' + summary.hostsLookedUp);
    if (summary.unreachable > 0 || summary.notChecked > 0) console.log('Incomplete: some hosts were not checked; run it again' + (a.offline ? ' without --offline' : '') + '.');
  }
  for (const f of failures) console.error('admin: the accesses of ' + f.username + ' could not be read: ' + f.error);
  const recorded = await recordAct(config, 'cmc.peers-audited', {
    target: a.username != null ? Object.values(users)[0] : null,
    offline: a.offline ? 'true' : null
  }, trailResultOf(summary));
  return recorded ? exitCodeOf(summary) : 1;
}

/**
 * The active delegation relationships of this core's accounts whose delegate
 * account no longer holds them (methods/helpers/delegationAudit.ts). Report
 * only; --apply retires those found gone and records the confirmed ones.
 * The run is recorded in the platform trail, counts only.
 */
async function auditDelegatesCommand ({ config }, a) {
  const { auditDelegates, rowLine, exitCodeOf, trailResultOf } = require('../components/api-server/src/methods/helpers/delegationAudit.ts');
  const { createDelegationVerifier } = require('../components/api-server/src/methods/helpers/delegationVerify.ts');
  const { getUsersLocalIndex, getStorageLayer } = require('storage');
  let users = await (await getUsersLocalIndex()).getAllByUsername(); // { username: userId }
  if (a.username != null) {
    const name = a.username.toLowerCase();
    if (users[name] == null) {
      console.error('admin: not an account of this core: ' + a.username + ' (run this on the account\'s core).');
      return 1;
    }
    users = { [name]: users[name] };
  }
  if (refusedUnrecorded(config, 'delegation.delegates-audited')) return 1;
  // The records' credentials open under the core's token protection, as the server sets it.
  const tp = require('business/src/accesses/tokenProtection.ts').resolveTokenProtection(config);
  const delegation = require('delegation');
  delegation.configureRecordSeal({ seal: (context, value) => tp.sealSecret(context, value), open: (context, stored) => tp.openSecret(context, stored) });
  const mall = await require('../components/api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
  const sessions = (await getStorageLayer()).sessions;
  const verifier = createDelegationVerifier({
    mall,
    platform: await require('platform').getPlatform(),
    usersRepository: await require('business/src/users/index.ts').getUsersRepository(),
    thisCoreId: config.get('core:id') ?? null,
    fetch: require('business/src/outbound/peerFetch.ts').peerFetch,
    destroySession: (token) => new Promise((resolve, reject) => sessions.destroy(token, (err) => err != null ? reject(err) : resolve())),
    logger: require('@pryv/boiler').getLogger('admin-cli:delegation')
  });
  const { rows, failures, summary } = await auditDelegates({ mall, accounts: users, verifier, apply: a.apply, offline: a.offline });
  // Retired credentials: the running core's workers drop them from their
  // cache and stop their webhooks once told, as after `accesses revoke`.
  const told = summary.retired > 0 ? await runningCoreTold(config) : null;
  if (a.json) {
    for (const row of rows) console.log(JSON.stringify(row));
    console.log(JSON.stringify({ summary, ...(told != null ? { runningCore: told } : {}) }));
  } else {
    for (const row of rows.filter((r) => r.verdict !== 'ok')) console.log(rowLine(row));
    console.log('accounts ' + summary.accounts + ', active relationships ' + summary.relationships + ': delegate holds it ' + summary.ok +
      ', delegate gone ' + summary.gone + ', undecided ' + summary.unknown + (a.apply ? '; retired ' + summary.retired + ', account ids recorded ' + summary.backfilled : '; nothing changed (--apply to act)'));
    if (told != null) console.log(told);
  }
  for (const f of failures) console.error('admin: the delegation records of ' + f.username + ' could not be read: ' + f.error);
  const recorded = await recordAct(config, 'delegation.delegates-audited', {
    target: a.username != null ? Object.values(users)[0] : null,
    apply: a.apply ? 'true' : null,
    offline: a.offline ? 'true' : null
  }, trailResultOf(summary));
  return recorded ? exitCodeOf(summary) : 1;
}

// ------------------------------------------------------------ helpers

/** A user id given as is, or the id of a username of this core. */
async function resolveUserId (target) {
  const roles = require('../components/business/src/admin/roles.ts');
  if ((await roles.readRoleRow(require('storages').platformDB, target).catch(() => null)) != null) return target;
  const { getUsersRepository } = require('business/src/users/index.ts');
  const repository = await getUsersRepository();
  const id = await repository.getUserIdForUsername(target.toLowerCase()).catch(() => null);
  if (id != null) return id;
  if (/^[A-Za-z0-9._-]{1,128}$/.test(target)) return target;
  throw new Error('not a user id, nor a username of this core: ' + target);
}

/**
 * The id of an account of this core, given as its username or its id: a
 * grant names an existing account (as `PUT /system/admin/roles/:userId`
 * does); an account of another core is granted on its home core.
 */
async function resolveAccountId (target) {
  const { getUsersRepository } = require('business/src/users/index.ts');
  const repository = await getUsersRepository();
  const id = await repository.getUserIdForUsername(target.toLowerCase()).catch(() => null);
  if (id != null) return id;
  if (/^[A-Za-z0-9._-]{1,128}$/.test(target) && (await repository.getUsernameForUserId(target)) != null) return target;
  throw new Error('not an account of this core (give its username or its id; an account of another core is granted on its home core): ' + target);
}

async function localUsername (userId) {
  try {
    const { getUsersRepository } = require('business/src/users/index.ts');
    return (await (await getUsersRepository()).getUsernameForUserId(userId)) ?? null;
  } catch (_e) {
    return null;
  }
}

const SCOPE_GRAMMAR = 'platform, region:<id>, zone:<id>, hosting:<id> or core:<id> (an id is 1 to 128 of A-Z a-z 0-9 . _ -)';

/**
 * The `hostings` hierarchy as a running core reads it: the platform store's
 * row where this core applies one (it replaces the files' value), else the
 * files'. This process does not load the store's scope.
 */
async function storeHostings ({ config, db }) {
  const { hostingsOf } = require('../components/business/src/admin/scopes.ts');
  const { readerWith } = require('../components/business/src/platformConfig/index.ts');
  return hostingsOf(await readerWith(config, db));
}

/** The core ids the platform store lists, this core's included. */
async function knownCoreIds ({ config, db }) {
  const ids = new Set([String(config.get('core:id') ?? 'single')]);
  try {
    for (const core of await db.getAllCoreInfos()) if (typeof core?.id === 'string') ids.add(core.id);
  } catch (_e) { /* the core list is not readable: this core alone */ }
  return [...ids];
}

/**
 * `30d`, `12h`, `90m` from now, a date (00:00 UTC) or an ISO 8601 date-time
 * with its zone: milliseconds since the epoch, in the future. A date-time
 * without a zone is refused, as for `--since` (it would be read in this
 * host's time zone).
 */
function parseExpiry (raw, now) {
  const s = String(raw).trim();
  const m = /^(\d+)\s*([mhd])$/i.exec(s);
  const at = m != null
    ? now + Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()]
    : parseIsoInstant(s);
  if (!Number.isFinite(at)) {
    throw new Error('--expires must be a duration (90m, 12h, 30d), a date (2027-01-01, read as 00:00 UTC) or an ISO 8601 date-time ' +
      'with its zone (2027-01-01T00:00:00Z, 2027-01-01T01:00:00+01:00)');
  }
  if (at <= now) throw new Error('--expires must be in the future');
  return at;
}

/** `15m`, `2h`, `30` (minutes): milliseconds, more than 0 and at most `maxMs`. */
function parseTtl (raw, maxMs) {
  const m = /^(\d+)\s*([mh]?)$/i.exec(String(raw).trim());
  if (m == null) throw new Error('--ttl must be minutes (15, 15m) or hours (2h)');
  const ms = Number(m[1]) * (m[2].toLowerCase() === 'h' ? 3600000 : 60000);
  if (!(ms > 0) || ms > maxMs) throw new Error('--ttl must be more than 0 and at most 24h');
  return ms;
}

function iso (ms) {
  return new Date(ms).toISOString();
}

/** Delete this core's setup code file (it holds an invalid code now). Best-effort. */
function removeSetupCodeFile () {
  const { setupCodeFileOf } = require('../components/business/src/admin/setupBoot.ts');
  const codeFile = setupCodeFileOf(process.argv.slice(2), path.resolve(__dirname, '../config/'));
  try {
    if (fs.existsSync(codeFile)) fs.unlinkSync(codeFile);
  } catch (err) {
    console.error('admin: could not delete the stale ' + codeFile + ': ' + err.message);
  }
}

/** The audit method id of each act of this tool (declared in audit/src/apiMethods/adminRoles.ts, managedStorage.ts, adminAudit.ts, adminOps.ts and adminTokens.ts). */
const ACT_METHOD_IDS = Object.freeze({
  'setup-code.replaced': 'admin.cli.setupCode.replaced',
  'setup.finished': 'admin.cli.setup.finished',
  'claim-code.created': 'admin.cli.claimCode.created',
  'role.granted': 'admin.cli.role.granted',
  'role.deleted': 'admin.cli.role.deleted',
  'sessions.revoked': 'admin.cli.sessions.revoked',
  'managed-storage.root.created': 'admin.cli.managedStorage.rootCreated',
  'managed-storage.root.deleted': 'admin.cli.managedStorage.rootDeleted',
  'trail.exported': 'admin.cli.trail.exported',
  'cmc.peers-audited': 'admin.cli.cmc.peersAudited',
  'delegation.delegates-audited': 'admin.cli.delegation.delegatesAudited',
  'access.revoked': 'admin.cli.access.revoked',
  'users.listed': 'admin.cli.users.listed',
  'token.revoked': 'admin.cli.token.revoked',
  // The same id as the daily pass's removals (`trigger: 'cli'` in its result).
  'trail.pruned': 'admin.platformTrail.pruned',
  'trail.accounts-pruned': 'admin.accountTrails.pruned'
});

/**
 * One line per act of this tool (never a code): in the tool's log and, when
 * `audit.syslog.active`, through the audit syslog channel (notice level); and
 * one record in this core's platform trail (`storeAct`), so a later
 * investigation finds the acts done from a shell. `result`: what the act
 * produced, kept as is in the record (never a secret). Resolves false when
 * the record should be in the trail and was not written.
 */
async function recordAct (config, act, fields, result) {
  const stored = await storeAct(config, act, fields, result);
  await announceAct(config, act, fields, result);
  return stored;
}

/** The line of an act (never a code): the tool's log and, when `audit.syslog.active`, the audit syslog channel. */
async function announceAct (config, act, fields, result) {
  let osUser = 'unknown';
  try { osUser = require('os').userInfo().username; } catch (_e) { /* no passwd entry in some containers */ }
  const parts = ['admin-cli', act];
  for (const [k, v] of Object.entries(fields)) if (v != null) parts.push(k + ':' + v);
  for (const [k, v] of Object.entries(result ?? {})) if (v != null && typeof v !== 'object') parts.push(k + ':' + v);
  parts.push('osUser:' + osUser, 'core:' + String(config.get('core:id') ?? 'single'));
  const line = parts.join(' ');
  require('@pryv/boiler').getLogger('admin-cli').info(line);
  if (config.get('audit:syslog:active') !== true) return;
  try {
    const winston = require('winston');
    require('winston-syslog');
    const transport = new winston.transports.Syslog(config.get('audit:syslog:options'));
    transport.on('error', (err) => console.error('admin: the syslog line was not sent: ' + err.message));
    const logger = winston.createLogger({ levels: winston.config.syslog.levels, format: winston.format.printf((i) => i.message), transports: [transport] });
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000);
      logger.on('finish', () => { clearTimeout(timer); resolve(); });
      logger.log({ level: 'notice', message: line });
      logger.end();
    });
  } catch (err) {
    console.error('admin: the syslog line was not sent: ' + err.message);
  }
}

/**
 * Where the record of `act` goes: `{ storage, methodId }` when audit is on,
 * the audit storage keeps the trail and both `audit.storage.filter` and
 * `audit.platformTrail.filter` keep the act's id (`admin-acts` selects it in
 * the latter); `{ problem }` when it should go there but
 * this process cannot write it (never create the trail's file, nor its
 * journal, as another user than the server's); null when no record is kept.
 */
function trailRecordPlan (config, act) {
  const methodId = ACT_METHOD_IDS[act];
  if (methodId == null) return null;
  return require('../components/api-server/src/methods/helpers/shellActTrail.ts').shellTrailPlan(config, methodId);
}

/**
 * Before an act: refuse it (true) when its record should go to the platform
 * trail and this process cannot write it there, so that no act is done
 * without its record (typically the tool run as root, e.g. `docker exec`
 * without `--user`, while the server runs as another user).
 */
function refusedUnrecorded (config, act) {
  let plan;
  try {
    plan = trailRecordPlan(config, act);
  } catch (err) {
    plan = { problem: (err && err.message) || String(err) };
  }
  if (plan?.problem == null) return false;
  console.error('admin: refused, nothing done: this act is recorded in the platform trail of this core and this process cannot write it: ' +
    plan.problem + '. Run this tool as the OS user the server runs as (with docker: docker exec --user <that user> ...).');
  return true;
}

/**
 * The record of an act of this tool in the platform trail (`trailRecordPlan`):
 * `{ subject: { via: 'cli', osUser }, target?: { userId }, diff?, result? }`,
 * never a code. The act was refused beforehand when the record could not be
 * written (`refusedUnrecorded`); a record that still fails is reported, and
 * resolves false (true when written, or when none is kept).
 */
async function storeAct (config, act, fields, result) {
  try {
    const plan = trailRecordPlan(config, act);
    if (plan == null) return true;
    if (plan.problem != null) {
      console.error('admin: the platform-trail record of this act was not written: ' + plan.problem +
        ' (run this tool as the server\'s user); the act is in the log line.');
      return false;
    }
    const record = {};
    const diff = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v == null) continue;
      if (k === 'target') record.target = { userId: v };
      else diff[k] = v;
    }
    if (Object.keys(diff).length > 0) record.diff = diff;
    if (result != null) record.result = result;
    await require('../components/api-server/src/methods/helpers/shellActTrail.ts').writeShellRecord(plan, 'admin-cli', record);
    return true;
  } catch (err) {
    console.error('admin: the platform-trail record of this act was not written: ' + ((err && err.message) || err));
    return false;
  }
}

function parseArgs (list) {
  const out = { command: null, sub: null, action: null, target: null, accessId: null, unusedSince: null, positional: [], new: false, hash: false, force: false, role: null, scope: null, ttl: null, expires: null, method: null, since: null, until: null, before: null, dryRun: false, yes: false, out: null, limit: null, username: null, account: null, offline: false, json: false, maxHosts: null, config: null, assume: [], apply: false, users: [], days: null, maxMinutes: null, fields: null, csv: false };
  const rest = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const value = () => {
      const v = list[++i];
      if (v == null || v.startsWith('--')) throw new Error(a + ' needs a value');
      return v;
    };
    if (a === '--new') out.new = true;
    else if (a === '--hash') out.hash = true;
    else if (a === '--force') out.force = true;
    else if (a === '--role') out.role = value();
    else if (a === '--scope') out.scope = value();
    else if (a === '--ttl') out.ttl = value();
    else if (a === '--expires') out.expires = value();
    else if (a === '--method') out.method = value();
    else if (a === '--since') out.since = value();
    else if (a === '--until') out.until = value();
    else if (a === '--before') out.before = value();
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--yes') out.yes = true;
    else if (a === '--out') out.out = value();
    else if (a === '--limit') out.limit = value();
    else if (a === '--username') out.username = value();
    else if (a === '--account') out.account = value();
    else if (a === '--offline') out.offline = true;
    else if (a === '--apply') out.apply = true;
    else if (a === '--json') out.json = true;
    else if (a === '--max-hosts') out.maxHosts = maxHostsOf(value());
    else if (a === '--config') out.config = value();
    else if (a.startsWith('--config=')) out.config = a.slice('--config='.length);
    else if (a === '--assume') out.assume.push(value());
    else if (a === '--unused-since') out.unusedSince = value();
    else if (a === '--user') out.users.push(value());
    else if (a === '--days') out.days = daysOf(value());
    else if (a === '--max-minutes') out.maxMinutes = maxMinutesOf(value());
    else if (a === '--fields') out.fields = fieldsOf(value());
    else if (a === '--csv') out.csv = true;
    else if (a.startsWith('--')) throw new Error('unknown option ' + a);
    else rest.push(a);
  }
  out.command = rest.shift() ?? null;
  if (out.command !== 'limits' && out.assume.length > 0) throw new Error('--assume is an option of limits report');
  if (out.command !== 'cmc' && out.maxHosts != null) throw new Error('--max-hosts is an option of cmc audit-peers');
  if (out.command !== 'cmc' && out.command !== 'delegation' && out.offline) throw new Error('--offline is an option of cmc audit-peers and delegation audit-delegates');
  if (out.command !== 'delegation' && out.apply) throw new Error('--apply is an option of delegation audit-delegates');
  if (out.json && !['limits', 'cmc', 'delegation', 'audit', 'users', 'managed-storage', 'tokens'].includes(out.command)) {
    throw new Error('--json is an option of limits report, cmc audit-peers, delegation audit-delegates, audit prune-users, users list, managed-storage status, managed-storage root create and tokens list');
  }
  if (out.command !== 'users' && (out.fields != null || out.csv)) throw new Error('--fields and --csv are options of users list');
  if (out.command !== 'audit' && (out.users.length > 0 || out.days != null || out.maxMinutes != null)) throw new Error('--user, --days and --max-minutes are options of audit prune-users');
  if (out.command !== 'accesses' && out.unusedSince != null) throw new Error('--unused-since is an option of accesses revoke');
  switch (out.command) {
    case 'accesses': {
      out.sub = rest.shift() ?? null;
      // Options of other commands are refused, not ignored (a stray `--since 90d` meant as `--unused-since`).
      const stray = { '--new': out.new, '--hash': out.hash, '--force': out.force, '--yes': out.yes, '--role': out.role, '--scope': out.scope, '--ttl': out.ttl, '--expires': out.expires, '--method': out.method, '--since': out.since, '--until': out.until, '--before': out.before, '--out': out.out, '--limit': out.limit, '--username': out.username, '--account': out.account };
      const given = Object.keys(stray).filter((k) => stray[k] != null && stray[k] !== false);
      if (given.length > 0) throw new Error(given.join(', ') + ': not an option of accesses revoke (accesses revoke <username> <accessId> [--unused-since <when>] [--dry-run])');
      if (out.sub === 'revoke' && rest.length === 2) { [out.target, out.accessId] = rest; break; }
      throw new Error('accesses revoke <username> <accessId> [--unused-since <when>] [--dry-run]');
    }
    case 'limits':
      out.sub = rest.shift() ?? null;
      if (out.sub === 'report' && rest.length === 0) break;
      throw new Error('limits report [--account <userId | username>] [--assume <limit>=<value>]... [--json]');
    case 'users': {
      out.sub = rest.shift() ?? null;
      const usage = 'users list [--fields <name>,...] [--json | --csv]';
      // Options of other commands are refused, not ignored (a `--username` meant as a filter).
      const stray = { '--new': out.new, '--hash': out.hash, '--force': out.force, '--yes': out.yes, '--dry-run': out.dryRun, '--role': out.role, '--scope': out.scope, '--ttl': out.ttl, '--expires': out.expires, '--method': out.method, '--since': out.since, '--until': out.until, '--before': out.before, '--out': out.out, '--limit': out.limit, '--username': out.username, '--account': out.account };
      const given = Object.keys(stray).filter((k) => stray[k] != null && stray[k] !== false);
      if (given.length > 0) throw new Error(given.join(', ') + ': not an option of ' + usage);
      if (out.json && out.csv) throw new Error('--json and --csv are exclusive');
      if (out.sub === 'list' && rest.length === 0) break;
      throw new Error(usage);
    }
    case 'setup-code':
      if (out.new && out.hash) throw new Error('--new and --hash are exclusive');
      if (!out.hash && rest.length > 0) throw new Error('setup-code takes no argument (a code is hashed with --hash <code>)');
      out.positional = rest;
      break;
    case 'setup':
      out.sub = rest.shift() ?? null;
      if (out.sub === 'finish' && rest.length === 0) break;
      throw new Error('setup finish');
    case 'claim-code':
      if (rest.length > 0) throw new Error('claim-code takes options only');
      break;
    case 'roles':
      out.sub = rest.shift() ?? null;
      if (out.sub === 'list' && rest.length === 0) break;
      if ((out.sub === 'revoke' || out.sub === 'grant') && rest.length === 1) { out.target = rest[0]; break; }
      throw new Error('roles list | roles grant <userId | username> --role <r> --scope <s> | roles revoke <userId | username>');
    case 'sessions':
      out.sub = rest.shift() ?? null;
      if (out.sub === 'revoke' && rest.length === 1) { out.target = rest[0]; break; }
      throw new Error('sessions revoke <userId | username>');
    case 'audit':
      out.sub = rest.shift() ?? null;
      if (out.sub !== 'prune-users' && (out.users.length > 0 || out.days != null || out.maxMinutes != null || out.json)) {
        throw new Error('--user, --days, --max-minutes and --json are options of audit prune-users');
      }
      if (out.sub === 'prune-users') {
        if (rest.length > 0 || out.out != null || out.since != null || out.until != null || out.method != null || out.limit != null || out.username != null || out.account != null) {
          throw new Error('audit prune-users (--before <when> | --days <n>) [--user <id>]... [--max-minutes <n>] [--json] --dry-run | --yes');
        }
        if ((out.before != null) === (out.days != null)) throw new Error('audit prune-users needs the cut: --before <when> or --days <n>, one of the two');
        if (out.dryRun === out.yes) throw new Error('audit prune-users removes records for good: give --dry-run (see what would go) or --yes (remove them), one of the two');
        break;
      }
      if (rest.length === 0 && (out.sub === 'tail' || out.sub === 'export') && (out.before != null || out.dryRun || out.yes)) {
        throw new Error('--before, --dry-run and --yes are options of audit prune');
      }
      if (out.sub === 'tail' && rest.length === 0 && out.out == null && out.until == null) break;
      if (out.sub === 'export' && rest.length === 0 && out.out != null && out.method == null && out.limit == null && out.username == null && out.account == null) break;
      if (out.sub === 'prune' && rest.length === 0 && out.before != null && out.dryRun !== out.yes && out.out == null && out.since == null && out.until == null &&
        out.method == null && out.limit == null && out.username == null && out.account == null) break;
      if (out.sub === 'prune' && out.dryRun === out.yes) throw new Error('audit prune removes records for good: give --dry-run (see what would go) or --yes (remove them), one of the two');
      throw new Error('audit tail [--method <id>] [--account <userId> | --username <name|->] [--since <when>] [--limit <n>] | audit export --out <file> [--since <when>] [--until <when>] | audit prune --before <when> --dry-run | --yes | ' +
        'audit prune-users (--before <when> | --days <n>) [--user <id>]... [--max-minutes <n>] [--json] --dry-run | --yes');
    case 'cmc':
      out.sub = rest.shift() ?? null;
      if (out.sub === 'audit-peers' && rest.length === 0) break;
      throw new Error('cmc audit-peers [--username <name>] [--offline] [--json] [--max-hosts <n>]');
    case 'delegation':
      out.sub = rest.shift() ?? null;
      if (out.sub === 'audit-delegates' && rest.length === 0) break;
      throw new Error('delegation audit-delegates [--username <name>] [--apply] [--offline] [--json]');
    case 'managed-storage':
      out.sub = rest.shift() ?? null;
      if (out.sub === 'status' && rest.length === 1) { out.target = rest[0]; break; }
      if (out.sub === 'root') {
        out.action = rest.shift() ?? null;
        if (out.action === 'delete' && out.json) throw new Error('--json is an option of managed-storage status and managed-storage root create');
        if ((out.action === 'create' || out.action === 'delete') && rest.length === 1) { out.target = rest[0]; break; }
      }
      throw new Error('managed-storage status <username> [--json] | managed-storage root create <username> [--json] | managed-storage root delete <username>');
    case 'tokens':
      out.sub = rest.shift() ?? null;
      if (out.sub === 'list' && rest.length === 0) break;
      if (out.sub === 'revoke' && rest.length === 1 && !out.json) { out.target = rest[0]; break; }
      throw new Error('tokens list [--json] | tokens revoke <tokenId>');
    default:
      throw new Error('unknown command ' + JSON.stringify(out.command));
  }
  return out;
}

/** `--days`: a whole number of days, 1 to 36500 (the cut `n` days ago). */
function daysOf (raw) {
  if (!/^[1-9][0-9]{0,4}$/.test(raw) || Number(raw) > 36500) throw new Error('--days is a whole number of days from 1 to 36500');
  return Number(raw);
}

/** `--max-minutes`: more than 0 and at most 50 (under the run window of the core, 60 minutes); decimals allowed. */
function maxMinutesOf (raw) {
  const n = /^[0-9]+(\.[0-9]+)?$/.test(raw) ? Number(raw) : NaN;
  if (!(n > 0) || n > 50) throw new Error('--max-minutes is a number of minutes, more than 0 and at most 50');
  return n;
}

/**
 * `--fields`: names separated by commas, each 1 to 128 characters without a
 * space nor a control character (a custom account field's id may hold any
 * other character); checked against the list's fields once the configuration
 * is read.
 */
function fieldsOf (raw) {
  // eslint-disable-next-line no-control-regex
  if (!/^[^,\s\u0000-\u001f\u007f-\u009f]{1,128}(,[^,\s\u0000-\u001f\u007f-\u009f]{1,128})*$/.test(raw)) throw new Error('--fields is a list of field names separated by commas (username,email,...)');
  return raw;
}

function maxHostsOf (raw) {
  if (!/^[1-9][0-9]{0,3}$/.test(raw) || Number(raw) > 1000) throw new Error('--max-hosts is a number from 1 to 1000');
  return Number(raw);
}

function printUsage (stream) {
  stream.write([
    'Platform setup and administrators, from a core\'s shell (works while the API is down).',
    '',
    'Usage:',
    '  node bin/admin.js setup-code                  setup state and the pending code\'s times',
    '  node bin/admin.js setup-code --new            replace the setup code; the new one is printed once',
    '  node bin/admin.js setup-code --hash           generate a code and its SHA-256 for setup.codeHash',
    '  node bin/admin.js setup-code --hash <code>    the SHA-256 of a code you chose (26 Crockford base32',
    '                                                characters; it lands in your shell history)',
    '  node bin/admin.js setup finish                mark setup done without a first administrator (automated',
    '                                                installs: the first administrator then claims a claim code)',
    '  node bin/admin.js claim-code [--role owner] [--scope platform] [--ttl 15m]',
    '                                                a one-time administrator code (default 15 min, at most 24h)',
    '  node bin/admin.js roles list                  every administrator and its grants',
    '  node bin/admin.js roles grant <userId|username> --role <r> --scope <s> [--expires <when>] [--force]',
    '                                                give a role at a scope (or replace that grant); <when>:',
    '                                                90m, 12h, 30d from now, a date (read as 00:00 UTC) or an',
    '                                                ISO 8601 date-time with its zone; replacing the last',
    '                                                lasting owner grant by an expiring one needs --force;',
    '                                                an account of this core (an account of another core is',
    '                                                granted on its home core)',
    '  node bin/admin.js roles revoke <userId|username> [--role <r>] [--scope <s>] [--force]',
    '                                                remove grants; the last owner grant needs --force',
    '  node bin/admin.js sessions revoke <userId|username>',
    '                                                refuse every administrator session opened until now,',
    '                                                and every script token the account holds minted until now',
    '  node bin/admin.js tokens list [--json]        every script token (AdminToken) of the platform: id, name,',
    '                                                holder, permissions, expiry, the row\'s state (the same on',
    '                                                every core) and whether this core takes it now (usable here,',
    '                                                or why not); never a secret (none is stored); --json: one object',
    '  node bin/admin.js tokens revoke <tokenId>     refuse a script token from its next request on every core',
    '                                                (the id of tokens list); recorded in the platform trail',
    '  node bin/admin.js accesses revoke <username> <accessId> [--unused-since <when>] [--dry-run]',
    '                                                delete one access of an account of this core without its',
    '                                                owner\'s token, as accesses.delete does: the accesses it',
    '                                                created go with it (listed); recorded in the account\'s',
    '                                                audit trail and the platform trail; personal, platform,',
    '                                                account-delegation and consent relationship accesses are',
    '                                                refused; --unused-since: refused when it, or one going with',
    '                                                it, was used after <when> (as for audit tail) or was never',
    '                                                used and created after it, and refused on a platform where',
    '                                                accessTracking.isActive is not true; last use counts API',
    '                                                calls made while access tracking is on: high-frequency',
    '                                                series reads and writes and image previews are not counted;',
    '                                                --dry-run: what would be revoked and whether it would be',
    '                                                recorded, nothing written',
    '  node bin/admin.js audit tail [--method <id>] [--account <userId> | --username <name|->] [--since <when>] [--limit <n>]',
    '                                                the last records of this core\'s platform trail (default',
    '                                                20, at most 1000); <when> (here, for audit export, audit',
    '                                                prune and prune-users): 90m, 12h, 30d ago, a date (2025-01-01,',
    '                                                read as 00:00 UTC) or an ISO 8601 date-time with its zone',
    '                                                (2025-01-01T08:00:00Z, ...+01:00); anything else refused;',
    '                                                --account: the acts on that account, by its id;',
    '                                                --username: the same by its name (matched by the keyed',
    '                                                hash of its name: the trail never holds the name); a name',
    '                                                given here lands in your shell history: prefer --account,',
    '                                                or --username - to read the name from the standard input',
    '  node bin/admin.js audit export --out <file> [--since <when>] [--until <when>]',
    '                                                this core\'s platform trail as JSON Lines, oldest first,',
    '                                                with <file>.manifest.json (its SHA-256); --since included,',
    '                                                --until excluded, at least 60 s ago (default: 60 s ago:',
    '                                                records still being written are left to the next export',
    '                                                starting there, so exports tile); files mode 0600, never',
    '                                                overwritten; the export is recorded in the trail. Export',
    '                                                before audit.platformTrail.retentionDays removes records',
    '                                                you must keep',
    '  node bin/admin.js audit prune --before <when> --dry-run | --yes',
    '                                                remove the records of this core\'s platform trail older',
    '                                                than <when>, as the daily retention pass does: oldest',
    '                                                first, at most 50000 a run, after recording the removal',
    '                                                in the trail; never past the retention (none set: 30 days',
    '                                                ago at the latest), nor, with audit.platformTrail.',
    '                                                pruneOnlyExported, past what recorded exports cover;',
    '                                                --dry-run shows what would go, --yes removes it',
    '  node bin/admin.js audit prune-users (--before <when> | --days <n>) [--user <id>]... [--max-minutes <n>] [--json] --dry-run | --yes',
    '                                                remove the records of the accounts\' audit trails older',
    '                                                than <when> (--days n: n days ago), as the daily pass of',
    '                                                audit.accountTrails.retentionDays does, for a first',
    '                                                backlog or one account: each cut recorded in the',
    '                                                account\'s trail first, never past the retention (none',
    '                                                set: 30 days ago at the latest), never while the daily',
    '                                                pass runs; every due trail in id order, or the --user',
    '                                                ones (account ids, repeatable); cuts of at most 100000',
    '                                                records, repeated until nothing more is due; stops',
    '                                                between cuts after --max-minutes (default and at most',
    '                                                50): run it again to go on; an audit file of another OS',
    '                                                user is never opened (run it as the server\'s user);',
    '                                                --dry-run counts what would go by time (at most: a record',
    '                                                chained after a younger one waits), writes nothing;',
    '                                                --json: one object. Exit 0: done or nothing due, 1: a',
    '                                                trail refused, failed or not opened, 2: not started',
    '  node bin/admin.js cmc audit-peers [--username <name>] [--offline] [--json] [--max-hosts <n>]',
    '                                                the consent relationships of this core\'s accounts whose',
    '                                                counterparty does not verify against the host it names',
    '                                                (those recorded before that check was made), or is outside',
    '                                                cmc.allowedPeerHosts; changes nothing, reads no token; a',
    '                                                relationship recorded before the check with no endpoint',
    '                                                (unpaired) was never verified and cannot be: listed for',
    '                                                review, not counted as a finding; the',
    '                                                service information of the peers\' platforms is read (at',
    '                                                most --max-hosts of them, default 100, 8 s each; none that',
    '                                                the list excludes; --offline: none); --json: every row as',
    '                                                JSON Lines, then the summary. The output names accounts and',
    '                                                whom they relate to: keep it out of shared logs. Exit 0:',
    '                                                nothing found, 3: findings (not-allowed, unverified), 4: no',
    '                                                finding but incomplete (unreachable, not-checked), 1: failed',
    '  node bin/admin.js delegation audit-delegates [--username <name>] [--apply] [--offline] [--json]',
    '                                                the active delegation relationships of this core\'s accounts',
    '                                                whose delegate account no longer holds them (deleted, its',
    '                                                name taken by another account); its core is asked through',
    '                                                the relationship\'s own credential (--offline: not asked,',
    '                                                undecided); --apply: the credentials of a relationship whose',
    '                                                delegate is gone are retired (the relationship stays, stale,',
    '                                                for its owner to detach) and a confirmed one is recorded;',
    '                                                without it nothing changes. Run it on every core once every',
    '                                                core is upgraded. The output names accounts: keep it out of',
    '                                                shared logs. Exit 0: none gone, 3: a delegate gone, 4: none',
    '                                                gone but some undecided, 1: failed',
    '  node bin/admin.js managed-storage status <username> [--json]',
    '                                                the account\'s managed store: enabled (root access), counts;',
    '                                                --json: one object { username, accountId, enabled, streams,',
    '                                                events, reserved: [{ id, name, blocksRoot }] }',
    '  node bin/admin.js managed-storage root create <username> [--json]',
    '                                                the account\'s root access (created, or the existing one);',
    '                                                its token is printed: keep the output out of shared logs;',
    '                                                --json: one object on stdout and nothing else { username,',
    '                                                accountId, accessId, apiEndpoint, existing }, with',
    '                                                recorded: false when the platform-trail record failed (logs',
    '                                                and errors on stderr, the same exit codes)',
    '  node bin/admin.js managed-storage root delete <username>',
    '                                                delete the root access and the accesses it created; the',
    '                                                managed data stays',
    '',
    '  node bin/admin.js limits report [--account <userId|username>] [--assume <limit>=<value>]... [--json]',
    '                                                what each account of this core holds against its quotas',
    '                                                (limits.account), and the stored items larger than each',
    '                                                size limit (limits.fields, accesses, events); --assume',
    '                                                evaluates another value (repeatable), for example',
    '                                                --assume events.maxContentBytes=1000000; read-only,',
    '                                                usernames and counts only; run it on every core, as the',
    '                                                OS user the server runs as',
    '',
    '  node bin/admin.js users list [--fields <name>,...] [--json | --csv]',
    '                                                the accounts this core holds (not those of the other',
    '                                                cores: run it on each core), by username, with the',
    '                                                fields GET /system/admin/users answers, for scripts where',
    '                                                the admin key does not reach that route (break-glass);',
    '                                                text: one line per account, the fields separated by a',
    '                                                tab (default username,id,email,language; control and',
    '                                                bidirectional characters show as ?); --csv: a header',
    '                                                line, then one line per account, a value that a',
    '                                                spreadsheet would read as a formula (starting with =, +,',
    '                                                -, @, a tab or a CR) prefixed with \' (so a phone number',
    '                                                +41... reads \'+41...); --json: the route\'s answer',
    '                                                { total, users }, values as stored (every field, or those',
    '                                                of --fields): the form for scripts. The values are the',
    '                                                account holders\' own text. Fields: username, id, email,',
    '                                                language, the account fields the platform shows, and',
    '                                                core on a multi-core platform. Read-only; where the',
    '                                                platform trail is kept, each run is recorded there',
    '                                                (fields and count, never a name) before anything is',
    '                                                printed, so run it as the OS user the server runs as.',
    '                                                The output holds emails: keep it out of shared logs',
    '',
    'Roles: owner, operator, support, auditor, app-reviewer, viewer.',
    'Scopes: platform, region:<id>, zone:<id>, hosting:<id>, core:<id>.',
    '',
    'Options:',
    '  --config <file>   a host-config file layered on top (multi-core joiner), as for bin/master.js',
    '',
    'A username is looked up on this core. roles revoke and sessions revoke also take the user id of an account',
    'of another core; roles grant, accesses revoke and limits report --account take an account of this core only.',
    ''
  ].join('\n'));
}
