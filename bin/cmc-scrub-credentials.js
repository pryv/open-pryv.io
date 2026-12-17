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
// Every update of a live record passes `skipVersioning`, and the rows below are
// rewritten in place, so the scrub does not archive the very content it is
// removing.
//
// Version rows: rewritten too. On a core running with
// `versioning.forceKeepHistory`, a history row holds the content as it was
// before an update, so a record written before the fix can still have a
// credential in its history, reachable through
// `events.getOne?includeHistory=true`. The mall presents a version under its
// HEAD's id, so these rows are written through the local events store, by their
// own id, as the `--legacy-collector` run below does: only the content and the
// integrity change (the integrity is computed again when the stored one
// verifies; any other value is kept as stored and listed, for
// bin/integrity-check.js to report), on the row as stored at that moment.
//   - The version rows of the records above, and those in the same streams whose
//     record was deleted or changed to another type since. The versions of a
//     record still mid-flight wait for it: that record is counted as skipped.
//   - A version row of another type holding a credential is not one of these
//     records: left as it is, and reported (NOT CLEANED) when it is a version of
//     a live record above.
// A core with history off, which is the default, has none.
//
// Deleted records: one whose content the deletion mode kept is rewritten the
// same way, whatever its status, and counted.
//
// `modified` does not change, so an incremental backup does not carry the
// rewritten rows.
//
// Safe to re-run: an event with nothing left to remove is counted as clean and
// not rewritten. The output comes at the end: after an error, run again.
//
// Legacy collector records (`--legacy-collector`, instead of the CMC records).
// Before 2026-05-27 a client library kept its invitations in plain events
// holding an API endpoint with its token: `response/collector-v1` and
// `invite/collector-v1` in the requester's account, `request/collector-client-v1`
// in the other party's. With this option the tool rewrites those, and only
// those, the same way: the token goes, the rest of the URL stays (scheme, host,
// port, path). See `components/cmc/src/legacyCollectorScrub.ts` for the shapes.
//   - Removed: the user part of every URL in any field of the content, at any
//     depth (32 levels); in `request/collector-client-v1` also
//     `content.accessInfo.token` (a whole `access-info` answer, which holds
//     the token); then, in every string of the same row, every occurrence of
//     each token so found that has a Pryv token's shape (the user part of an
//     http(s) URL without a password, or `accessInfo.token`; 8 characters or
//     more): cut out of a text, and a property whose whole value is that token
//     is removed, as `accessInfo.token` is. A token in a query (`?auth=`),
//     under another key or quoted in a message goes too. The number of strings
//     cut this way is printed apart.
//   - Refused (left as it is, listed REFUSED): a row where such a token sits
//     inside a longer run of letters and digits, which may be another value.
//   - NOT removed: a token that appears in a row only as plain text (never in a
//     URL user part nor as `accessInfo.token` of that row), which cannot be
//     told from any other text; a token shorter than 8 characters outside the
//     URL user part that holds it; a token used as a property name; a token
//     equal to or part of an identity value of the row (an id, a username, a
//     host, a host label, a URL's first path segment), removed from its URL
//     only; the user part of a URL of another scheme or with a password,
//     removed from its URL only; a URL written with escaped slashes (`\/`). A
//     token an earlier run already removed from a row's URL can no longer be
//     found, so its plain copies elsewhere in that row stay. Fields still
//     holding a found token are counted by name (NOT CLEANED): check them by
//     hand.
//   - Records are found by type, whatever their streams and their state
//     (trashed, and deleted ones whose content the deletion mode kept).
//   - Version rows are rewritten (those of a record deleted or changed to
//     another type included). The integrity of a rewritten row is computed
//     again when the stored one verifies; any other value is kept as stored
//     and counted, for bin/integrity-check.js to report. `modified` and
//     `modifiedBy` do not change, and no version row is added.
//   - Copies in accesses' `clientData`: an access of the account whose
//     `clientData` holds, under any key, an object with `eventData.type`
//     `request/collector-client-v1` (an app kept the request there). Each such
//     copy is rewritten: its `eventData.content` as a record is, then the copy
//     as a whole (every URL user part, every occurrence of a token found in the
//     copy or in the account's records). Nothing outside the copies changes.
//     Head rows and history rows, of live, expired and deleted accesses, each
//     by its own id, through the accesses storage (PostgreSQL and SQLite):
//     only `clientData` and the integrity change; the access's token, its
//     permissions, its expiry, `modified` and `modifiedBy` do not, and no
//     history row is added. The integrity follows the rule of the events
//     (computed again when the stored one verifies, else kept as stored and
//     counted). An access row whose token does not open is not read: counted
//     ("not checked"), never rewritten. The copies are rewritten before the
//     records of the account, so that a run stopped in between still finds
//     the records' tokens next time.
//   - Running workers keep the accesses they read in a cache: until it
//     expires (`caching:accessMaxAgeSeconds`, 60 s by default) they may serve
//     the previous `clientData`, token included. After the rewrite, restart
//     the workers of each core (`POST /system/admin/core/restart-workers`, or
//     the portal) or wait that long before checking.
//   - Reported per account, before its first write: records per type and
//     state; the accesses that the tokens removed (from records and copies)
//     name, when the account the token belongs to is on this core (`live`,
//     `not live`, else `elsewhere`); the accesses whose `clientData` holds a
//     copy. Accesses are never revoked. Tokens are never printed. Once the
//     tokens are removed a later run cannot list the accesses they name, so
//     keep the output, or the `--report` file.
//   - An error or a signal (SIGINT, SIGTERM, SIGHUP) stops the run between two
//     rows: the totals and the account reached are printed, and the exit code
//     is not 0. Run again to continue. A row that changed since it was reported
//     is left for the next run. Of an error only its name, its code, the
//     account and the row id are printed: its message or stack may quote the
//     stored row.
//   - A running core may write while the run goes on (a new version row, a
//     deletion putting back content read before): run `--dry-run` again
//     afterwards, until it finds 0 to rewrite.
//   - NOT reached: records on other cores, managed-store events, copies an app
//     made of these records in events of other types or in `clientData`
//     outside an `eventData` of the request type, and every copy outside the
//     live rows: PostgreSQL
//     dead tuples and archived WAL, SQLite free pages and WAL (until vacuumed
//     or checkpointed), backups and dumps. Start a NEW FULL BACKUP after the
//     rewrite: `modified` does not change, so an incremental backup does not
//     carry the rewritten rows, and restoring that chain brings the tokens
//     back. For the same reason clients that sync with `modifiedSince` do not
//     see the rewrite, and keep the copy they have.
// A client that still reads the token from such a record, or from the copy in
// its access's `clientData`, stops working with it: check with the app's
// author before the rewrite.
//
// Report file (`--report <file>`, with `--legacy-collector` only, dry run or
// not): JSON Lines, one object per line. The file is created (an existing one
// is refused) with mode 0600, and holds ACCOUNT IDENTIFIERS (user ids,
// usernames, event and access ids, hosts): keep it as such. Never a token nor a
// full endpoint. The entries of an account are on disk before its first write;
// in a rewrite each `clientData` entry is written once more after the
// account's access rows are processed (or the run stopped), saying what was done.
//   - first line `{ kind: 'run', mode: 'dry-run' | 'rewrite', started }`
//   - `{ kind: 'record', account: { userId, username }, type, eventId,
//     row: 'current' | 'version', eventState, recordState, field, namedAccess,
//     clientDataCopy }`, one per token and place; `field` is the field of the
//     content holding it (a field of the three shapes: `apiEndpoint`,
//     `accessInfo`, `deactivatedDetail`, `type`, `requesterEventId`, ...; any
//     other is `other`) or `accessInfo.token`; `namedAccess` is
//     `{ state: 'alive' | 'expired' | 'deleted', accessId, type, ownerUserId,
//     ownerUsername }` (a deleted access keeps no token, so `deleted` also
//     stands for a token no access of the account holds; `accessId` is null
//     unless the record gives it) or `{ state: 'elsewhere', host, account }`;
//     `clientDataCopy`: whether the clientData of the named access holds a copy
//     of a request record (null when that access is not known here, or its row
//     could not be read); the `account` of an access `elsewhere` is given for
//     the record's own endpoint only, else null
//   - the same with `kind: 'notCleaned'` (a field left as it is that holds a
//     credential), `kind: 'notUnderstood'` (an endpoint to check by hand) or
//     `kind: 'refused'` (a row left as it is: the tokens found do not account
//     for what the rewrite would change), and `namedAccess: null`; a refused
//     access row: `{ kind: 'refused', account, type, accessId, row, field:
//     'clientData', namedAccess: null, clientDataCopy: true }`
//   - `{ kind: 'clientDataToken', account, type, accessId, field: 'clientData',
//     namedAccess, clientDataCopy: true }`, one per token of a copy and access
//   - `{ kind: 'clientData', account, accessId, row, versionRows, holdsToken,
//     access: { type, state }, rewritten, ... }`, one per access holding a
//     copy; `holdsToken`: before the run; `rewritten`: null in the entry
//     written before the writes of a rewrite, then whether every row of it
//     that held a token was rewritten by this run (false in a dry run)
//   - last line `{ kind: 'end', complete, accountReached, totals }`; a file
//     without it belongs to a run that was killed.
// Run the dry run with `--report` on EVERY core before the first rewrite
// anywhere.
//
// Usage:
//   node bin/cmc-scrub-credentials.js --dry-run   # report what would change
//   node bin/cmc-scrub-credentials.js             # rewrite
//   node bin/cmc-scrub-credentials.js --user <username>   # one account only
//   node bin/cmc-scrub-credentials.js --legacy-collector --dry-run --report before.jsonl   # legacy collector records: report
//   node bin/cmc-scrub-credentials.js --legacy-collector --report rewrite.jsonl            # legacy collector records: rewrite
//
// Run once per core: it walks THIS core's local users.

const path = require('path');
// What is printed reaches a pipe whole (`... | less`), above 64 KB too.
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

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

// Rows read per query.
const PAGE_SIZE = 1000;

// Set before the first stored row is read: see `crash`.
let readingRows = false;

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.legacyCollector) {
      process.on('uncaughtException', crash);
      process.on('unhandledRejection', crash);
    }
    const { getConfig } = require('@pryv/boiler');
    const config = await getConfig();

    await require('storages').init(config);
    // Accesses are looked up by a token hash keyed from the key root: refused when it is not the platform's.
    await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: require('storages').platformDB, config, tool: 'bin/cmc-scrub-credentials.js' });
    const { getUsersLocalIndex } = require('storage');
    const { getMall } = require('mall');
    // hasCredential / scrubCredentials are the SAME definition the running
    // core applies when it completes a trigger, so this tool and the live
    // path cannot drift apart on what counts as a credential.
    const cmc = require('cmc');
    const { hasCredential, scrubCredentials } = cmc;
    const inScope = (streamIds) => inCmcScope(cmc, streamIds);

    const mall = await getMall();
    const usersIndex = await getUsersLocalIndex();

    const byUsername = await usersIndex.getAllByUsername(); // { username: userId }
    let usernames = Object.keys(byUsername);
    if (args.user != null) {
      if (byUsername[args.user] == null) {
        console.error('cmc-scrub-credentials: no such user on this core: ' + args.user);
        await exitOnceWritten(1);
      }
      usernames = [args.user];
    }

    readingRows = true;
    if (args.legacyCollector) {
      await exitOnceWritten(await scrubLegacyCollectorRecords({ args, config, mall, usersIndex, byUsername, usernames }));
    }

    const counts = {
      users: usernames.length,
      seen: 0,
      scrubbed: 0,
      clean: 0,
      skippedUnsettled: 0,
      noStatus: 0,
      versionRows: 0,
      deletedRecords: 0,
    };
    // Events whose HISTORY still holds a credential this run does not remove
    // (see the note at the top). Kept as `username/eventId` so the operator can
    // act on them.
    const dirtyHistory = [];
    // Deleted records that keep a credential this run does not remove.
    const dirtyDeleted = [];
    // Events with a row (version, or of a deleted record) whose stored integrity does not verify.
    const unverified = new Set();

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
      // Per record: whether its versions wait for it, and how many hold a
      // credential (of a target type, of another one).
      const heads = new Map();
      for (const event of (events || [])) {
        if (event == null || event.id == null) continue;
        // In scope: the app scopes (`:_cmc:apps:*`, where accept and refuse
        // records live) and `:_cmc:inbox` (where a peer-delivered back-channel
        // lands). Both are app-readable and both are in an account export. The
        // requester's own invite keeps its capabilityUrl and is a different
        // type anyway, and an event in the internal subtree is unreachable by
        // any API read path.
        if (!inScope(event.streamIds)) continue;
        counts.seen++;

        // History is checked whatever the head looks like: an already-clean
        // head can still have a dirty version behind it.
        const versions = mall.events.getHistory != null
          ? await mall.events.getHistory(userId, event.id)
          : [];
        const dirtyVersions = (versions || []).filter((v) => hasCredential(v?.content));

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
          if (hasCredential(event.content) || dirtyVersions.length > 0) counts.skippedUnsettled++;
          else counts.clean++;
          heads.set(event.id, { unsettled: true, ours: 0, others: 0 });
          continue;
        }
        const ours = dirtyVersions.filter((v) => TARGET_TYPES.includes(v.type)).length;
        heads.set(event.id, { unsettled: false, ours, others: dirtyVersions.length - ours });

        const cleaned = scrubCredentials(event.content);
        if (cleaned == null) { counts.clean++; continue; }
        counts.scrubbed++;
        if (args.dryRun) continue;

        await mall.events.update(userId, { ...event, content: cleaned }, null, { skipVersioning: true });
      }
      const rows = await scrubRows({ mall, cmc, inScope, userId, heads, dryRun: args.dryRun });
      counts.versionRows += rows.versions;
      counts.deletedRecords += rows.deleted;
      for (const [eventId, n] of rows.left) dirtyHistory.push(username + '/' + eventId + ' (' + n + ' version row(s))');
      for (const eventId of rows.leftDeleted) dirtyDeleted.push(username + '/' + eventId);
      for (const eventId of rows.unverified) unverified.add(username + '/' + eventId);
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
    if (counts.versionRows > 0) {
      console.log('  version rows scrubbed ' + counts.versionRows);
    }
    if (counts.deletedRecords > 0) {
      console.log('  deleted records scrubbed ' + counts.deletedRecords);
    }
    if (unverified.size > 0) {
      console.log('');
      console.log('  ' + unverified.size + ' record(s) with a rewritten version or deleted row whose integrity does');
      console.log('  not verify: kept as stored.');
      for (const entry of unverified) console.log('    ' + entry);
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
      console.log('  VERSION HISTORY, in row(s) this run cannot rewrite. They are reachable through');
      console.log('  events.getOne?includeHistory=true by an access holding read on the stream.');
      console.log('  Revoke the relationship to invalidate the token, or delete the record.');
      for (const entry of dirtyHistory) console.log('    ' + entry);
    }
    if (dirtyDeleted.length > 0) {
      console.log('');
      console.log('  NOT CLEANED: ' + dirtyDeleted.length + ' deleted record(s) keep a credential this run cannot remove.');
      for (const entry of dirtyDeleted) console.log('    ' + entry);
    }
    await exitOnceWritten(0);
  } catch (err) {
    await crash(err);
  }
})();

/** The app scopes and the inbox (see the note in the loop). */
function inCmcScope (cmc, streamIds) {
  return Array.isArray(streamIds) && streamIds.some((id) => typeof id === 'string' &&
    (id.startsWith(cmc.NS_APPS + ':') || id === cmc.NS_INBOX));
}

/**
 * The version rows, and the rows of deleted records, of one account that hold a
 * credential: rewritten (with `dryRun`, counted), except the versions of a
 * record still mid-flight and those that are not of a target type.
 * @param heads the account's live records: id => { unsettled, ours, others }
 * @returns {{ versions: number, deleted: number, left: Map<string, number>, leftDeleted: string[], unverified: Set<string> }}
 *   by event id, `left`: the version rows that keep a credential; `leftDeleted`: the deleted records that do
 */
async function scrubRows ({ mall, cmc, inScope, userId, heads, dryRun }) {
  const { storeDataUtils } = require('mall');
  const { integrity } = require('business');
  const { hasCredential, scrubCredentials } = cmc;
  const { integrityFor } = cmc.legacyCollectorRun;
  const hashing = { hashEvent: (event) => integrity.events.hash(event) };
  const result = { versions: 0, deleted: 0, left: new Map(), leftDeleted: [], unverified: new Set() };
  const leave = (eventId, n) => { if (n > 0) result.left.set(eventId, (result.left.get(eventId) ?? 0) + n); };

  const store = mall.events.eventsStores.get(storeDataUtils.LocalStoreId);
  const canRewrite = typeof store?._getRowsOfTypesPage === 'function' && typeof store?._rewriteRowContent === 'function';
  for (const [eventId, head] of heads) leave(eventId, canRewrite ? head.others : head.others + head.ours);
  if (!canRewrite) return result;

  let afterId = null;
  for (;;) {
    const page = await store._getRowsOfTypesPage(userId, TARGET_TYPES, afterId, PAGE_SIZE);
    for (const row of page) {
      const isVersion = row.headId != null;
      if (!isVersion && row.deleted == null) continue; // a live record
      const head = isVersion ? heads.get(row.headId) : null;
      if (head != null ? head.unsettled : !inScope(row.streamIds)) continue;
      const cleaned = scrubCredentials(row.content);
      if (cleaned == null) continue;
      const eventId = row.headId ?? row.id;
      if (hasCredential(cleaned)) {
        if (isVersion) leave(eventId, 1); else result.leftDeleted.push(eventId);
        continue;
      }
      if (!integrityFor(hashing, row, cleaned).verified) result.unverified.add(eventId);
      const written = dryRun || await store._rewriteRowContent(userId, row.id, (stored) => {
        const content = scrubCredentials(stored.content);
        return content == null ? null : { content, integrity: integrityFor(hashing, stored, content).value };
      });
      if (written) result[isVersion ? 'versions' : 'deleted']++;
    }
    if (page.length < PAGE_SIZE) return result;
    afterId = page[page.length - 1].id;
  }
}

/**
 * Once rows are read, never a message or a stack: it may quote a stored row.
 * Before (configuration, storage not reachable), the message says what to fix.
 */
async function crash (err) {
  console.error('cmc-scrub-credentials: ' + (readingRows ? describe(err) : (err?.message ?? err)));
  await exitOnceWritten(1);
}

function describe (err) {
  try {
    return require('cmc').legacyCollectorRun.describeError(err);
  } catch {
    return 'Error';
  }
}

/**
 * The `--legacy-collector` run (see `legacyCollectorRun` in the cmc component).
 * @returns the exit code
 */
async function scrubLegacyCollectorRecords ({ args, config, mall, usersIndex, byUsername, usernames }) {
  const { getStorageLayer } = require('storage');
  const { storeDataUtils } = require('mall');
  const { integrity } = require('business');
  const { fromCallback } = require('utils');
  const { legacyCollectorRun } = require('cmc');

  const localEvents = mall.events.eventsStores.get(storeDataUtils.LocalStoreId);
  if (typeof localEvents?._getRowsOfTypesPage !== 'function' || typeof localEvents?._rewriteRowContent !== 'function') {
    console.error('cmc-scrub-credentials: the local events store of this core cannot rewrite event rows');
    return 1;
  }
  const { accesses } = await getStorageLayer();
  if (typeof accesses?._rewriteClientData !== 'function') {
    console.error('cmc-scrub-credentials: the accesses storage of this core cannot rewrite access rows');
    return 1;
  }

  // Stop between two rows (the totals are printed, then the run exits with the
  // signal's code once they are written); a second signal ends the process at
  // once, whatever is still to be written.
  let stopCode = null;
  const requestStop = (code) => {
    if (stopCode != null) process.exit(code);
    stopCode = code;
  };
  process.on('SIGINT', () => requestStop(130));
  process.on('SIGTERM', () => requestStop(143));
  process.on('SIGHUP', () => requestStop(129));
  process.stdout.on('error', () => { stopCode ??= 1; }); // the reader is gone

  const report = args.report != null ? openReport(args.report) : null;
  report?.([{ kind: 'run', mode: args.dryRun ? 'dry-run' : 'rewrite', started: new Date().toISOString() }]);

  const { complete, error } = await legacyCollectorRun.runLegacyCollectorScrub({
    events: localEvents,
    findAccessByToken: async (owner, token) => {
      try {
        return await fromCallback((cb) => accesses.findOne(owner, { token }, null, cb));
      } catch (err) {
        // Found by its hash, but its encrypted token does not open: it exists.
        if (err?.name !== 'TokenUnreadableError') throw err;
        return { id: err.accessId, type: 'token unreadable' };
      }
    },
    allAccesses: (owner, onUnreadable) => fromCallback((cb) => accesses.exportAll(owner, cb, { onUnreadableRow: onUnreadable })),
    resolveName: (name) => usersIndex.resolveName(name),
    getUsername: (userId) => usersIndex.getUsername(userId),
    hashEvent: (event) => integrity.events.hash(event),
    // The clientData copies: through the accesses storage, the row read and written under a lock.
    rewriteAccessClientData: (owner, rowId, rewrite) => accesses._rewriteClientData(owner, rowId, rewrite),
    hashAccess: (access) => integrity.accesses.hash(access),
    // `service.api` when it is in the files (the service information URL is not fetched here).
    endpointConfig: {
      api: config.get('service:api'),
      publicUrl: config.get('dnsLess:publicUrl'),
      coreUrl: config.get('core:url'),
      domain: config.get('dns:domain')
    },
    print: (line) => console.log(line),
    report: report ?? undefined,
    shouldStop: () => stopCode != null
  }, {
    users: usernames.map((username) => ({ userId: byUsername[username], username })),
    dryRun: args.dryRun,
    pageSize: PAGE_SIZE
  });
  if (complete) return 0;
  if (error != null) console.error('cmc-scrub-credentials: ' + describe(error));
  return stopCode ?? 1;
}

/** A new report file (an existing one is refused): appends entries, on disk when it returns. */
function openReport (file) {
  const fs = require('fs');
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    fs.fchmodSync(fd, 0o600);
  } catch (err) {
    console.error('--report: cannot create ' + file + ': ' + (err.code === 'EEXIST' ? 'it exists already' : err.message));
    process.exit(1);
  }
  // The name of the new file too, where a directory can be synced.
  try {
    const dir = fs.openSync(path.dirname(path.resolve(file)), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } catch { /* not supported here */ }
  return (entries) => {
    fs.writeFileSync(fd, entries.map((e) => JSON.stringify(e) + '\n').join(''));
    fs.fsyncSync(fd);
  };
}

function parseArgs (argv) {
  const args = { dryRun: false, user: null, legacyCollector: false, report: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--legacy-collector') args.legacyCollector = true;
    else if (a === '--report') {
      i++;
      args.report = argv[i];
      if (args.report == null || args.report === '' || args.report.startsWith('-')) {
        console.error('--report needs a file');
        process.exit(1);
      }
    } else if (a === '--user') { i++; args.user = argv[i] ?? ''; } else if (a === '--config') { i++; /* file consumed by boiler at init */ } else {
      console.error('Unknown option: ' + a);
      process.exit(1);
    }
  }
  if (args.report != null && !args.legacyCollector) {
    console.error('--report goes with --legacy-collector');
    process.exit(1);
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
    'Remove access tokens left in CMC accept / refuse records written before',
    'the core started stripping them.',
    '',
    'Usage:',
    '  node bin/cmc-scrub-credentials.js --dry-run        # report; do not write',
    '  node bin/cmc-scrub-credentials.js                  # rewrite',
    '  node bin/cmc-scrub-credentials.js --user <username>  # one account only',
    '',
    'Covers consent/accept-cmc and consent/refuse-cmc in the user\'s own',
    ':_cmc:apps:* scopes, and consent/back-channel-cmc delivered to :_cmc:inbox,',
    'their version rows and the deleted ones that kept their content included.',
    '',
    'Legacy collector records of an old client library (response/collector-v1,',
    'invite/collector-v1, request/collector-client-v1), instead of the CMC ones:',
    '  node bin/cmc-scrub-credentials.js --legacy-collector --dry-run --report before.jsonl',
    '  node bin/cmc-scrub-credentials.js --legacy-collector --report rewrite.jsonl',
    'Rewrites version rows, and the copies of request records kept in accesses\'',
    'clientData (head and history rows; nothing else of an access changes). Reports per',
    'account, before its first write, the live accesses the tokens name: keep the',
    'output. --report <file> writes it as JSON Lines to a new file (mode 0600;',
    'it holds account identifiers, never a token). Run the dry run with --report on every',
    'core before the first rewrite; afterwards run the dry run again until it finds 0,',
    'then start a new full backup (an incremental one does not carry the rewritten rows).',
    'Then restart the workers of each core (POST /system/admin/core/restart-workers): they',
    'may serve the previous clientData of a cached access until caching:accessMaxAgeSeconds.',
    'An app still reading a token from these records or copies stops working: check first.',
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
