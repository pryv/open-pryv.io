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
//   node bin/admin.js sessions revoke <userId | username>
//   node bin/admin.js audit tail [--method <id>] [--account <userId> | --username <name|->] [--since 1h] [--limit 50]
//   node bin/admin.js audit export --out <file> [--since <when>] [--until <when>]
//   node bin/admin.js managed-storage status <username>
//   node bin/admin.js managed-storage root create <username>   # the root access (its token printed)
//   node bin/admin.js managed-storage root delete <username>   # the root and its children; the data stays
//
// A multi-core joiner that layers a host-config file passes it with
// `--config <file>`, as for bin/master.js. A code is printed once and never
// stored (only its SHA-256 is): keep the output out of shared logs. Each act
// leaves one line (never a code) in the audit syslog channel when it is on,
// and one record in this core's platform trail (ids `admin.cli.*`); an act
// whose record this process cannot write there is refused before it is done.

const path = require('path');
const fs = require('fs');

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

if (args.config != null && !fs.existsSync(path.resolve(process.cwd(), args.config))) {
  console.error(`--config: file not found: ${args.config}`);
  process.exit(2);
}

require('@pryv/boiler').init({
  appName: 'admin',
  baseFilesDir: path.resolve(__dirname, '../'),
  baseConfigDir: path.resolve(__dirname, '../config/'),
  extraConfigs: [{
    scope: 'default-paths',
    file: path.resolve(__dirname, '../config/plugins/paths-config.js')
  }, {
    pluginAsync: require('../config/plugins/systemStreams')
  }, {
    scope: 'default-audit-path',
    file: path.resolve(__dirname, '../config/plugins/default-path.js')
  }, {
    plugin: require('../config/plugins/core-identity')
  }, ...(args.command === 'managed-storage'
    // `service.api` (the apiEndpoint of a root access), as the api-server
    // gets it: from `serviceInfoUrl`, else derived (below)
    ? [{ scope: 'serviceInfo', key: 'service', urlFromKey: 'serviceInfoUrl' }]
    : []), ...(args.config != null
    ? [{ scope: 'host-config', file: path.resolve(process.cwd(), args.config) }]
    : []), ...(args.command === 'managed-storage'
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
    const ctx = { config, db, storages };
    let status;
    switch (args.command) {
      case 'setup-code': status = await setupCodeCommand(ctx, args); break;
      case 'setup': status = await setupFinishCommand(ctx); break;
      case 'claim-code': status = await claimCodeCommand(ctx, args); break;
      case 'roles': status = await rolesCommand(ctx, args); break;
      case 'sessions': status = await sessionsCommand(ctx, args); break;
      case 'audit': status = args.sub === 'export' ? await auditExportCommand(ctx, args) : await auditTailCommand(ctx, args); break;
      case 'managed-storage': status = await managedStorageCommand(ctx, args); break;
      default: throw new Error('unknown command');
    }
    process.exit(status);
  } catch (err) {
    console.error('admin: ' + ((err && err.message) || err));
    process.exit(1);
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
    const { hostingsOf, scopeState } = require('../components/business/src/admin/scopes.ts');
    const hostings = hostingsOf(ctx.config);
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
  const { hostingsOf, scopeState } = require('../components/business/src/admin/scopes.ts');
  const orphan = scopeState(a.scope, hostingsOf(ctx.config), await knownCoreIds(ctx)) === 'orphan';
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
      console.error('admin: this core has no key to hash account names (accountErasure.ledger.hmacKey or auth.adminAccessKey): the trail cannot be searched by username.');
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

/** `90m`, `12h`, `30d` ago, or an ISO 8601 date-time: milliseconds since the epoch, not in the future. */
function parseSince (raw, now, option = '--since') {
  const s = String(raw).trim();
  const m = /^(\d+)\s*([mhd])$/i.exec(s);
  const at = m != null
    ? now - Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()]
    : (/^\d{4}-\d{2}-\d{2}/.test(s) ? Date.parse(s) : NaN);
  if (!Number.isFinite(at)) throw new Error(option + ' must be a duration (90m, 12h, 30d) or an ISO 8601 date-time');
  if (at > now) throw new Error(option + ' must not be in the future');
  return at;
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
  console.log('Every administrator session of ' + userId + ' opened until now is refused from its next request.');
  return 0;
}

/**
 * `managed-storage status <username>`, `managed-storage root create|delete <username>`:
 * an account's managed store (platform-controlled streams and events), as the
 * `/system/admin/managed-storage/accounts/*` routes do it. Accounts of this
 * core only. The root's token is printed (also for a root that existed, the
 * print recorded in the platform trail with `created: false`): keep the output
 * out of shared logs.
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
    await recordAct(config, 'managed-storage.root.created', { target: account.id, accessId: access.id, created: created ? 'true' : 'false' });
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

/** The core ids the platform store lists, this core's included. */
async function knownCoreIds ({ config, db }) {
  const ids = new Set([String(config.get('core:id') ?? 'single')]);
  try {
    for (const core of await db.getAllCoreInfos()) if (typeof core?.id === 'string') ids.add(core.id);
  } catch (_e) { /* the core list is not readable: this core alone */ }
  return [...ids];
}

/** `30d`, `12h`, `90m` from now, or an ISO 8601 date-time: milliseconds since the epoch, in the future. */
function parseExpiry (raw, now) {
  const s = String(raw).trim();
  const m = /^(\d+)\s*([mhd])$/i.exec(s);
  let at;
  if (m != null) {
    at = now + Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()];
  } else if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    at = Date.parse(s);
  } else {
    at = NaN;
  }
  if (!Number.isFinite(at)) throw new Error('--expires must be a duration (90m, 12h, 30d) or an ISO 8601 date-time');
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

/** The audit method id of each act of this tool (declared in audit/src/apiMethods/adminRoles.ts, managedStorage.ts and adminAudit.ts). */
const ACT_METHOD_IDS = Object.freeze({
  'setup-code.replaced': 'admin.cli.setupCode.replaced',
  'setup.finished': 'admin.cli.setup.finished',
  'claim-code.created': 'admin.cli.claimCode.created',
  'role.granted': 'admin.cli.role.granted',
  'role.deleted': 'admin.cli.role.deleted',
  'sessions.revoked': 'admin.cli.sessions.revoked',
  'managed-storage.root.created': 'admin.cli.managedStorage.rootCreated',
  'managed-storage.root.deleted': 'admin.cli.managedStorage.rootDeleted',
  'trail.exported': 'admin.cli.trail.exported'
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
  let osUser = 'unknown';
  try { osUser = require('os').userInfo().username; } catch (_e) { /* no passwd entry in some containers */ }
  const parts = ['admin-cli', act];
  for (const [k, v] of Object.entries(fields)) if (v != null) parts.push(k + ':' + v);
  for (const [k, v] of Object.entries(result ?? {})) if (v != null && typeof v !== 'object') parts.push(k + ':' + v);
  parts.push('osUser:' + osUser, 'core:' + String(config.get('core:id') ?? 'single'));
  const line = parts.join(' ');
  require('@pryv/boiler').getLogger('admin-cli').info(line);
  if (config.get('audit:syslog:active') !== true) return stored;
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
  return stored;
}

/**
 * Where the record of `act` goes: `{ storage, methodId }` when audit is on,
 * the audit storage keeps the trail and `audit.platformTrail.filter` selects
 * the act's id (`admin-acts` does); `{ problem }` when it should go there but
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
  const out = { command: null, sub: null, action: null, target: null, positional: [], new: false, hash: false, force: false, role: null, scope: null, ttl: null, expires: null, method: null, since: null, until: null, out: null, limit: null, username: null, account: null, config: null };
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
    else if (a === '--out') out.out = value();
    else if (a === '--limit') out.limit = value();
    else if (a === '--username') out.username = value();
    else if (a === '--account') out.account = value();
    else if (a === '--config') out.config = value();
    else if (a.startsWith('--')) throw new Error('unknown option ' + a);
    else rest.push(a);
  }
  out.command = rest.shift() ?? null;
  switch (out.command) {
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
      if (out.sub === 'tail' && rest.length === 0 && out.out == null && out.until == null) break;
      if (out.sub === 'export' && rest.length === 0 && out.out != null && out.method == null && out.limit == null && out.username == null && out.account == null) break;
      throw new Error('audit tail [--method <id>] [--account <userId> | --username <name|->] [--since <when>] [--limit <n>] | audit export --out <file> [--since <when>] [--until <when>]');
    case 'managed-storage':
      out.sub = rest.shift() ?? null;
      if (out.sub === 'status' && rest.length === 1) { out.target = rest[0]; break; }
      if (out.sub === 'root') {
        out.action = rest.shift() ?? null;
        if ((out.action === 'create' || out.action === 'delete') && rest.length === 1) { out.target = rest[0]; break; }
      }
      throw new Error('managed-storage status <username> | managed-storage root create <username> | managed-storage root delete <username>');
    default:
      throw new Error('unknown command ' + JSON.stringify(out.command));
  }
  return out;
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
    '                                                90m, 12h, 30d or an ISO 8601 date-time; replacing the',
    '                                                last lasting owner grant by an expiring one needs --force',
    '  node bin/admin.js roles revoke <userId|username> [--role <r>] [--scope <s>] [--force]',
    '                                                remove grants; the last owner grant needs --force',
    '  node bin/admin.js sessions revoke <userId|username>',
    '                                                refuse every administrator session opened until now',
    '  node bin/admin.js audit tail [--method <id>] [--account <userId> | --username <name|->] [--since <when>] [--limit <n>]',
    '                                                the last records of this core\'s platform trail (default',
    '                                                20, at most 1000); <when>: 90m, 12h, 30d or an ISO date-time;',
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
    '  node bin/admin.js managed-storage status <username>',
    '                                                the account\'s managed store: enabled (root access), counts',
    '  node bin/admin.js managed-storage root create <username>',
    '                                                the account\'s root access (created, or the existing one);',
    '                                                its token is printed: keep the output out of shared logs',
    '  node bin/admin.js managed-storage root delete <username>',
    '                                                delete the root access and the accesses it created; the',
    '                                                managed data stays',
    '',
    'Roles: owner, operator, support, auditor, app-reviewer, viewer.',
    'Scopes: platform, region:<id>, zone:<id>, hosting:<id>, core:<id>.',
    '',
    'Options:',
    '  --config <file>   a host-config file layered on top (multi-core joiner), as for bin/master.js',
    '',
    'A username is looked up on this core; give the user id for an account of another core.',
    ''
  ].join('\n'));
}
