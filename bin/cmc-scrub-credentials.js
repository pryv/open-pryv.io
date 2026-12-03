#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Operator tool: remove access tokens left in CMC accept / refuse /
// back-channel records written before the core started stripping them.
//
// What it targets. Older cores stored working credentials in three places, all
// of them app-readable and all of them included in an account export:
//   - `consent/accept-cmc` in the accepter's own `:_cmc:apps:<app-code>`:
//     the data-grant endpoint under `acceptedBy.apiEndpoint`, a token to the
//     accepter's OWN data, and the invite URL under `capabilityUrl`.
//   - `consent/refuse-cmc` in the same place: the same `capabilityUrl`.
//   - `consent/back-channel-cmc`, peer-delivered into `:_cmc:inbox`, which apps
//     poll by design: `apiEndpoint`, the COUNTERPARTY's back-channel token. The
//     handler copies it onto the data-grant access's clientData, which is the
//     copy everything actually uses, and never removed it from the event.
//
// What it does. Rewrites each affected event's content with the tokens removed,
// keeping the rest of the URL (scheme, host, port, path) so the record still
// says WHICH endpoint it means. `dataGrantAccessId` and `content.from`, which
// is what the records are actually read for, are untouched.
//
// It covers settled records, 'completed' AND 'failed'. A failed one matters:
// a failed single-use accept leaves the requester's capability unconsumed, so
// the invite URL stored on it is still LIVE.
//
// A record carrying NO status was never stamped by any dispatch, so nothing is
// coming back for it: it is rewritten too, and counted separately.
//
// It does NOT touch:
//   - a trigger still mid-flight ('pending' / 'delivered'), because a live
//     dispatch may be working on it. Those are reported so a later run can
//     sweep them once they settle.
//   - the requester's own `consent/request-cmc` invite, whose `capabilityUrl`
//     IS the deliverable the app shares.
//   - the `:_cmc:_internal:*` subtree (retry queue, offers, responses), which
//     no API read path can reach. The retry queue's own snapshot of a
//     trigger's content keeps its token there by design: `processRetryEvent`
//     re-dispatches from that snapshot, never from the stored trigger.
//
// Every write passes `skipVersioning`, so the scrub does not archive the very
// content it is removing.
//
// Version rows: REPORTED, NOT REWRITTEN. On a core running with
// `versioning.forceKeepHistory`, a history row holds the content as it was
// before an update, so a record written before the fix can still have a
// credential in its history, reachable through
// `events.getOne?includeHistory=true`. There is no supported write path for
// those rows: the mall presents a version under its HEAD's id (see
// getHistory in the engines), so an update aimed at one would rewrite the head
// instead. Rather than appear to clean them, this tool counts them and names
// the events, leaving the operator to decide. A core with history off, which
// is the default, has none.
//
// Safe to re-run: an event with nothing left to remove is counted as clean and
// not rewritten.
//
// Legacy collector records (`--legacy-collector`, instead of the CMC records).
// Before 2026-05-27 a client library kept its invitations in plain events
// holding an API endpoint with its token: `response/collector-v1` and
// `invite/collector-v1` in the requester's account, `request/collector-client-v1`
// in the other party's. With this option the tool rewrites those, and only
// those, the same way: the token goes, the rest of the URL stays (scheme, host,
// port, path). See `components/cmc/src/legacyCollectorScrub.ts` for the shapes.
//   - Removed: the user part of the URL(s) in `content.apiEndpoint`; in
//     `request/collector-client-v1` also `content.accessInfo.token` (a whole
//     `access-info` answer, which holds the token) and the user part of any
//     URL in `accessInfo` and `deactivatedDetail`. Any other field stays; the
//     ones that still hold a credential are counted by name.
//   - Records are found by type, whatever their streams and their state
//     (trashed, and deleted ones whose content the deletion mode kept).
//   - Version rows ARE rewritten here (those of a record deleted or changed to
//     another type included). The integrity of a rewritten row is computed
//     again when the stored one verifies; any other value is kept as stored
//     and counted, for bin/integrity-check.js to report. `modified` and
//     `modifiedBy` do not change, and no version row is added.
//   - Reported per account, never changed: records per type and state; the
//     accesses that the removed tokens name, when the account the token
//     belongs to is on this core (`live`, `not live`, else `elsewhere`); the
//     accesses whose `clientData` holds a copy of a `request/collector-client-v1`
//     event. Tokens are never printed. Once the tokens are removed a later run
//     cannot list the accesses they name: keep the output.
//   - NOT reached: the copies in accesses' `clientData` (reported), backups
//     and dumps taken before, the records on other cores, and copies an app
//     made of these records in events of other types.
// A client that still reads the token from such a record stops working with
// it: check with the app's author before the rewrite.
//
// Usage:
//   node bin/cmc-scrub-credentials.js --dry-run   # report what would change
//   node bin/cmc-scrub-credentials.js             # rewrite
//   node bin/cmc-scrub-credentials.js --user <username>   # one account only
//   node bin/cmc-scrub-credentials.js --legacy-collector --dry-run   # legacy collector records: report
//   node bin/cmc-scrub-credentials.js --legacy-collector             # legacy collector records: rewrite
//
// Run once per core: it walks THIS core's local users.

const path = require('path');

if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

// Multi-core joiners (e.g. a raw-deploy secondary core) carry their PG /
// storage-path config in a host-config file layered on top via `--config`,
// exactly as `bin/master.js` does. Load it here too so the scrub reads and
// writes the same authoritative storage the running core uses.
const configFileArg = (() => {
  const i = process.argv.indexOf('--config');
  return i !== -1 && process.argv[i + 1] != null ? process.argv[i + 1] : null;
})();
// Boiler silently skips a missing file: refuse instead of scrubbing the wrong storage.
if (process.argv.includes('--config') &&
    (configFileArg == null || configFileArg.startsWith('-') ||
     !require('fs').existsSync(path.resolve(process.cwd(), configFileArg)))) {
  console.error(`--config: file not found: ${configFileArg ?? '(missing <file>)'}`);
  process.exit(1);
}

require('@pryv/boiler').init({
  appName: 'cmc-scrub-credentials',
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

// The record types that stored a credential. accept and refuse live in the
// user's own `:_cmc:apps:*` scope; back-channel is peer-delivered into
// `:_cmc:inbox`, which apps poll by design, and held the COUNTERPARTY's
// back-channel token.
const TARGET_TYPES = [
  'consent/accept-cmc',
  'consent/refuse-cmc',
  'consent/back-channel-cmc',
];

// A record is safe to rewrite once its orchestration has stopped. Both of
// these are terminal for the stored trigger: the retry path works off its own
// snapshot in the internal retries stream, not off this row.
const SETTLED = new Set(['completed', 'failed']);

// Rows read per query by the `--legacy-collector` run.
const PAGE_SIZE = 1000;

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();

    await require('storages').init(config);
    const { getUsersLocalIndex } = require('storage');
    const { getMall } = require('mall');
    // hasCredential / scrubCredentials are the SAME definition the running
    // core applies when it completes a trigger, so this tool and the live
    // path cannot drift apart on what counts as a credential.
    const cmc = require('cmc');
    const { hasCredential, scrubCredentials } = cmc;

    const mall = await getMall();
    const usersIndex = await getUsersLocalIndex();

    const byUsername = await usersIndex.getAllByUsername(); // { username: userId }
    let usernames = Object.keys(byUsername);
    if (args.user != null) {
      if (byUsername[args.user] == null) {
        console.error('cmc-scrub-credentials: no such user on this core: ' + args.user);
        process.exit(1);
      }
      usernames = [args.user];
    }

    if (args.legacyCollector) {
      await scrubLegacyCollectorRecords({ args, config, mall, usersIndex, byUsername, usernames });
      process.exit(0);
    }

    const counts = {
      users: usernames.length,
      seen: 0,
      scrubbed: 0,
      clean: 0,
      skippedUnsettled: 0,
      noStatus: 0,
    };
    // Events whose HISTORY still holds a credential (see the note at the top:
    // reported, not rewritten). Kept as `username/eventId` so the operator can
    // act on them.
    const dirtyHistory = [];

    for (const username of usernames) {
      const userId = byUsername[username];
      // `state: 'all'` because the default excludes trashed events, and a
      // trashed record still holds its token, is still readable by an access
      // with `state=all`, and is still in the account backup's export.
      const events = await mall.events.get(userId, {
        types: TARGET_TYPES,
        state: 'all',
        limit: 1_000_000,
      });
      for (const event of (events || [])) {
        if (event == null || event.id == null) continue;
        // In scope: the app scopes (`:_cmc:apps:*`, where accept and refuse
        // records live) and `:_cmc:inbox` (where a peer-delivered back-channel
        // lands). Both are app-readable and both are in an account export. The
        // requester's own invite keeps its capabilityUrl and is a different
        // type anyway, and an event in the internal subtree is unreachable by
        // any API read path.
        const streamIds = Array.isArray(event.streamIds) ? event.streamIds : [];
        const inScope = streamIds.some((id) => typeof id === 'string' &&
          (id.startsWith(cmc.NS_APPS + ':') || id === cmc.NS_INBOX));
        if (!inScope) continue;
        counts.seen++;

        // A record with NO status at all was never stamped: either its
        // dispatch could not write (the loop logs and moves on) or nothing
        // dispatched it. Nothing is coming back for it, so waiting for it to
        // "settle" would skip it forever. Treat it as settled, and count it
        // separately so the operator sees it happened.
        const status = event.content?.status;
        if (status == null) {
          if (hasCredential(event.content)) counts.noStatus++;
        } else if (!SETTLED.has(status)) {
          // Still mid-flight: a live dispatch may be working on it.
          if (hasCredential(event.content)) counts.skippedUnsettled++;
          else counts.clean++;
          continue;
        }

        // History is checked whatever the head looks like: an already-clean
        // head can still have a dirty version behind it.
        const versions = mall.events.getHistory != null
          ? await mall.events.getHistory(userId, event.id)
          : [];
        const dirtyVersions = (versions || []).filter((v) => hasCredential(v?.content)).length;
        if (dirtyVersions > 0) {
          dirtyHistory.push(username + '/' + event.id + ' (' + dirtyVersions + ' version row(s))');
        }

        const cleaned = scrubCredentials(event.content);
        if (cleaned == null) { counts.clean++; continue; }
        counts.scrubbed++;
        if (args.dryRun) continue;

        await mall.events.update(userId, { ...event, content: cleaned }, null, { skipVersioning: true });
      }
    }

    console.log('cmc-scrub-credentials: ' + (args.dryRun ? 'DRY-RUN (no writes)' : 'rewrite'));
    console.log('  users scanned       ' + counts.users);
    console.log('  records seen        ' + counts.seen);
    console.log('  records scrubbed    ' + counts.scrubbed);
    console.log('  already clean       ' + counts.clean);
    console.log('  skipped (unsettled) ' + counts.skippedUnsettled);
    if (counts.noStatus > 0) {
      console.log('  scrubbed (no status) ' + counts.noStatus +
        '  (never stamped by any dispatch; nothing was coming back for them)');
    }
    if (counts.skippedUnsettled > 0) {
      console.log('');
      console.log('  ' + counts.skippedUnsettled + ' record(s) still carry a credential and are still');
      console.log('  mid-flight (pending / delivered), so a live dispatch may be working on them.');
      console.log('  Re-run once they report status completed or failed.');
    }
    if (dirtyHistory.length > 0) {
      console.log('');
      console.log('  NOT CLEANED: ' + dirtyHistory.length + ' record(s) keep a credential in their');
      console.log('  VERSION HISTORY, which this tool cannot rewrite (no supported write path');
      console.log('  addresses a version row). They are reachable through');
      console.log('  events.getOne?includeHistory=true by an access holding read on the stream.');
      console.log('  Revoke the relationship to invalidate the token, or delete the record.');
      for (const entry of dirtyHistory) console.log('    ' + entry);
    }
    process.exit(0);
  } catch (err) {
    console.error('cmc-scrub-credentials: ' + ((err && err.stack) || err));
    process.exit(1);
  }
})();

/**
 * The `--legacy-collector` run: rewrite (or count) the legacy collector
 * records of each account, and report what their tokens name.
 */
async function scrubLegacyCollectorRecords ({ args, config, mall, usersIndex, byUsername, usernames }) {
  const { getStorageLayer } = require('storage');
  const { storeDataUtils } = require('mall');
  const { integrity } = require('business');
  const { fromCallback } = require('utils');
  const { pagedRows } = require('hfs-server/src/author_scrub.ts');
  const { legacyCollectorScrub: legacy } = require('cmc');

  const localEvents = mall.events.eventsStores.get(storeDataUtils.LocalStoreId);
  if (typeof localEvents?._getRowsOfTypesPage !== 'function' || typeof localEvents?._rewriteRowContent !== 'function') {
    throw new Error('the local events store of this core cannot rewrite event rows');
  }
  const storageLayer = await getStorageLayer();
  const accesses = storageLayer.accesses;
  // `service.api` when it is in the files (the service information URL is not fetched here).
  const endpointConfig = {
    api: config.get('service:api'),
    publicUrl: config.get('dnsLess:publicUrl'),
    coreUrl: config.get('core:url'),
    domain: config.get('dns:domain')
  };
  const now = Date.now() / 1000;
  const wouldBe = args.dryRun ? ' (would be)' : '';

  // The integrity to store with `content`: computed again when the stored
  // value verifies on the row (a version row is hashed under its head's id),
  // any other value as stored.
  function integrityFor (row, content) {
    if (row.integrity == null) return { value: null, verified: true };
    const hashed = { ...row, id: row.headId ?? row.id };
    if (integrity.events.hash(hashed) !== row.integrity) return { value: row.integrity, verified: false };
    return { value: integrity.events.hash({ ...hashed, content }), verified: true };
  }

  // What the token names: an access of an account of this core, live or not,
  // or elsewhere (another core, another platform, an account gone).
  async function accessNamedBy (credential) {
    const names = new Set(legacy.endpointUsernames(credential.endpoint));
    if (credential.username != null) names.add(credential.username.toLowerCase());
    let here = false;
    for (const name of names) {
      const resolved = await usersIndex.resolveName(name);
      if (resolved == null) continue;
      const username = await usersIndex.getUsername(resolved.userId);
      const owner = { id: resolved.userId, username };
      let access;
      try {
        access = await fromCallback((cb) => accesses.findOne(owner, { token: credential.token }, null, cb));
      } catch (err) {
        // Found by its hash, but its encrypted token does not open: it exists.
        if (err?.name !== 'TokenUnreadableError') throw err;
        access = { id: err.accessId, type: 'token unreadable' };
      }
      if (access != null) {
        if (access.expires != null && access.expires <= now) return { where: 'not live' };
        return { where: 'live', username, accessId: access.id, type: access.type };
      }
      if (legacy.isOwnEndpoint(credential.endpoint, name, endpointConfig)) here = true;
    }
    return { where: here ? 'not live' : 'elsewhere' };
  }

  // The accesses (live, expired, deleted, and their version rows) whose
  // clientData holds a copy of a request record.
  async function accessesWithCopies (user) {
    let unreadable = 0;
    const rows = await fromCallback((cb) => accesses.exportAll(user, cb, { onUnreadableRow: () => { unreadable++; } }));
    const byHead = new Map(); // head id -> { type, state, holds, versions }
    const heads = new Map();
    for (const a of (rows || [])) if (a != null && a.headId == null) heads.set(a.id, a);
    for (const a of (rows || [])) {
      if (a == null) continue;
      const copy = legacy.collectorRecordInClientData(a.clientData);
      if (!copy.present) continue;
      const headId = a.headId ?? a.id;
      const head = heads.get(headId);
      const entry = byHead.get(headId) ?? {
        id: headId,
        type: head?.type ?? a.type,
        state: head == null ? 'no head row' : (head.deleted != null ? 'deleted' : (head.expires != null && head.expires <= now ? 'expired' : 'live')),
        inHead: false,
        holds: false,
        versions: 0
      };
      if (a.headId == null) entry.inHead = true; else entry.versions++;
      if (copy.holdsCredential) entry.holds = true;
      byHead.set(headId, entry);
    }
    return { copies: [...byHead.values()], unreadable };
  }

  const totals = { seen: 0, rewritten: 0, versions: 0, clean: 0, notUnderstood: 0, unverified: 0 };
  const reports = [];

  for (const username of usernames) {
    const userId = byUsername[username];
    const buckets = new Map(); // 'type [state]' -> counts
    const named = new Map(); // token -> { credential, buckets, eventIds }
    const leftovers = new Map(); // field -> number of records
    const notUnderstood = [];
    const unverified = [];
    const account = { seen: 0, rewritten: 0, versions: 0, trashed: 0, deleted: 0, clean: 0 };

    const rows = pagedRows((afterId, limit) => localEvents._getRowsOfTypesPage(userId, legacy.LEGACY_COLLECTOR_TYPES, afterId, limit), PAGE_SIZE);
    for await (const row of rows) {
      const isVersion = row.headId != null;
      const eventId = row.headId ?? row.id;
      const key = row.type + ' [' + legacy.legacyCollectorState(row.type, row.streamIds, row.content) + ']';
      const bucket = buckets.get(key) ?? { records: 0, withToken: 0, versions: 0, tokens: new Set() };
      buckets.set(key, bucket);
      if (!isVersion) {
        account.seen++;
        bucket.records++;
        if (row.deleted != null) account.deleted++; else if (row.trashed === true) account.trashed++;
      }

      const credentials = legacy.legacyCollectorCredentials(row.type, row.content);
      for (const credential of credentials) {
        bucket.tokens.add(credential.token);
        const entry = named.get(credential.token) ?? { credential, eventIds: new Set() };
        entry.eventIds.add(eventId);
        named.set(credential.token, entry);
      }
      let cleaned = legacy.scrubLegacyCollector(row.type, row.content);
      for (const field of legacy.leftoverFields(cleaned ?? row.content, credentials.map((c) => c.token))) {
        leftovers.set(field, (leftovers.get(field) ?? 0) + 1);
      }
      if (legacy.endpointNotUnderstood(cleaned ?? row.content)) notUnderstood.push(eventId + (isVersion ? ' (version row)' : ''));
      if (cleaned == null) {
        if (!isVersion) account.clean++;
        continue;
      }
      let verified = integrityFor(row, cleaned).verified;
      if (!args.dryRun) {
        const written = await localEvents._rewriteRowContent(userId, row.id, (stored) => {
          cleaned = legacy.scrubLegacyCollector(stored.type, stored.content);
          if (cleaned == null) return null;
          const next = integrityFor(stored, cleaned);
          verified = next.verified;
          return { content: cleaned, integrity: next.value };
        });
        if (!written) continue; // changed or removed since it was read
      }
      if (!verified) unverified.push(eventId + (isVersion ? ' (version row)' : ''));
      if (isVersion) {
        account.versions++;
        bucket.versions++;
      } else {
        account.rewritten++;
        bucket.withToken++;
      }
    }

    const targets = new Map(); // token -> what it names
    for (const [token, entry] of named) targets.set(token, await accessNamedBy(entry.credential));
    const live = new Map(); // 'owner/access' -> { target, eventIds }
    for (const [token, target] of targets) {
      if (target.where !== 'live') continue;
      const id = target.username + '/' + target.accessId;
      const entry = live.get(id) ?? { target, eventIds: new Set() };
      for (const e of named.get(token).eventIds) entry.eventIds.add(e);
      live.set(id, entry);
    }
    const { copies, unreadable } = await accessesWithCopies({ id: userId, username });

    totals.seen += account.seen;
    totals.rewritten += account.rewritten;
    totals.versions += account.versions;
    totals.clean += account.clean;
    totals.notUnderstood += notUnderstood.length;
    totals.unverified += unverified.length;

    const lines = [];
    if (buckets.size > 0) {
      lines.push('records ' + account.seen + ' (trashed ' + account.trashed + ', deleted ' + account.deleted + '), rewritten ' +
        account.rewritten + wouldBe + ', version rows rewritten ' + account.versions + wouldBe);
      for (const [key, b] of [...buckets].sort(([a], [c]) => (a < c ? -1 : 1))) {
        const n = { live: 0, 'not live': 0, elsewhere: 0 };
        for (const token of b.tokens) n[targets.get(token).where]++;
        lines.push('  ' + key + ': ' + b.records + ' record(s), ' + b.withToken + ' with a token, ' + b.versions +
          ' version row(s) with a token; tokens naming an access: live ' + n.live + ', not live ' + n['not live'] + ', elsewhere ' + n.elsewhere);
      }
    }
    for (const { target, eventIds } of live.values()) {
      lines.push('  LIVE access ' + target.username + '/' + target.accessId + ' (' + target.type + '), named by event(s) ' + [...eventIds].join(', '));
    }
    for (const [field, n] of [...leftovers].sort(([a], [c]) => (a < c ? -1 : 1))) {
      lines.push('  NOT CLEANED: ' + n + ' row(s) hold a credential in field: ' + field);
    }
    for (const id of notUnderstood) lines.push('  NOT UNDERSTOOD: apiEndpoint of event ' + id + ' is not a plain http(s) URL, check it by hand');
    for (const id of unverified) lines.push('  integrity of event ' + id + ' did not verify: kept as stored');
    if (copies.length > 0) {
      lines.push('  accesses whose clientData holds a copy of a request record (not rewritten): ' + copies.length);
      for (const c of copies) {
        lines.push('    access ' + c.id + ' (' + c.type + ', ' + c.state + ')' + (c.holds ? ', with a token' : ', no token') +
          (c.versions > 0 ? ', ' + c.versions + ' version row(s)' + (c.inHead ? '' : ' only') : ''));
      }
    }
    if (lines.length > 0) {
      if (unreadable > 0) lines.push('  ' + unreadable + ' access row(s) not checked: their stored token does not open');
      reports.push({ username, lines });
    }
  }

  console.log('cmc-scrub-credentials --legacy-collector: ' + (args.dryRun ? 'DRY-RUN (no writes)' : 'rewrite'));
  console.log('  users scanned          ' + usernames.length);
  console.log('  records seen           ' + totals.seen);
  console.log('  records rewritten      ' + totals.rewritten + wouldBe);
  console.log('  version rows rewritten ' + totals.versions + wouldBe);
  console.log('  already clean          ' + totals.clean);
  console.log('  apiEndpoint not understood (left as is)      ' + totals.notUnderstood);
  console.log('  integrity not verifying (kept as stored)     ' + totals.unverified);
  for (const { username, lines } of reports) {
    console.log('');
    console.log('  account ' + username);
    for (const line of lines) console.log('    ' + line);
  }
  if (reports.length > 0) {
    console.log('');
    console.log('  No access is revoked or changed. `elsewhere`: not found on this core (another core or');
    console.log('  platform, or an account that no longer exists). Once the tokens are removed, a later');
    console.log('  run cannot list the accesses they name: keep this output.');
  }
}

function parseArgs (argv) {
  const args = { dryRun: false, user: null, legacyCollector: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--legacy-collector') args.legacyCollector = true;
    else if (a === '--user') { i++; args.user = argv[i]; } else if (a === '--config') { i++; /* file consumed by boiler at init */ } else {
      console.error('Unknown option: ' + a);
      process.exit(1);
    }
  }
  if (args.user != null && args.user.length === 0) {
    console.error('--user needs a username');
    process.exit(1);
  }
  return args;
}

function printUsage (stream) {
  stream.write([
    'Remove access tokens left in CMC accept / refuse records written before',
    'the core started stripping them.',
    '',
    'Usage:',
    '  node bin/cmc-scrub-credentials.js --dry-run        # report; do not write',
    '  node bin/cmc-scrub-credentials.js                  # rewrite',
    '  node bin/cmc-scrub-credentials.js --user <username>  # one account only',
    '',
    'Covers consent/accept-cmc and consent/refuse-cmc in the user\'s own',
    ':_cmc:apps:* scopes, and consent/back-channel-cmc delivered to :_cmc:inbox.',
    '',
    'Legacy collector records of an old client library (response/collector-v1,',
    'invite/collector-v1, request/collector-client-v1), instead of the CMC ones:',
    '  node bin/cmc-scrub-credentials.js --legacy-collector --dry-run',
    '  node bin/cmc-scrub-credentials.js --legacy-collector',
    'Rewrites version rows too; reports per account, and never changes, the live',
    'accesses the tokens name and the copies in accesses\' clientData. Keep the output.',
    '',
    'On a multi-core joiner that layers a host-config file (PG host, storage',
    'paths) on top, pass it through so the scrub reads the same storage:',
    '  node bin/cmc-scrub-credentials.js --config config/host-config.yml',
    '',
    'Run once per core. Safe to re-run. Covers settled records (completed and',
    'failed); one still mid-flight is left alone and reported, so re-run once',
    'those settle.',
    ''
  ].join('\n'));
}
