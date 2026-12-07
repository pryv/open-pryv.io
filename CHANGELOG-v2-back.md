# Changelog - Internal (no API impact)

## Unreleased

### Storage engines, storage, mall and cache: doc comments read against the code, engine parity fixes

- Doc comments and prose comments of `storages/` (interfaces, engines, backup, shared helpers,
  account datastore, plugin loader) and of `components/{storage,mall,cache}/src` corrected against
  the code: wrong or stale statements, blocks on the wrong declaration, dead references (MongoDB,
  removed files and helpers). Comments only (each changed file prints identically with comments
  removed); `storages/README.md` and the migrations README corrected the same way.
- `storage`: the attachments store is handed out only once initialised; a caller arriving during its
  initialisation waits for it, and a failed initialisation is retried at the next call instead of
  staying cached. Test `[GEFI]`.
- `cache`: `cache.isActive` follows the loaded configuration (it was a copy taken at module load,
  always false). Test `[CISA]`.
- SQLite engine: only the audit storage migrates legacy v0 `audit.sqlite` files; the storage of the
  users' own events no longer takes them over when it starts first (SQLite base storage with a
  PostgreSQL audit, or a process opening the events storage first). Test `[SQAM1]`.
- SQLite engine (test helpers): `clearCollection` empties the shared `sessions` and
  `password_resets` tables, as on PostgreSQL. Test `[SCLC]`.
- PostgreSQL user storage: a query with an empty `$in` list matches nothing (was a SQL syntax
  error), as on SQLite. Test `[USIN1]`.
- PostgreSQL sessions: `getMatching` with no criteria returns no session (it returned the latest
  live session of any account), as on SQLite. Test `[SEGM1]`.
- Sessions and password reset requests: `importAll` accepts every `expires` form of the contract
  (milliseconds, ISO string) and JSON-text session data on both engines; the PostgreSQL imports run
  in one transaction. The `Sessions` and `PasswordResetRequests` conformance suites now run in the
  storage component. Tests `[SEIM1]`, `[PRIM1]`, `[SECF]`, `[PRCF]`.
- SQLite events: with history kept, updating an event removed meanwhile answers "no update" instead
  of an unexpected error, as on PostgreSQL. Test `[LEVH1]`.
- Events: with history kept, a compare-and-set update (`onlyIfNotTrashed`) that loses writes no
  history version; the check, the version and the update run in one transaction on both engines
  (no caller combines the two today). Tests `[LEVH2]`, `[LEVH3]`.
- PostgreSQL events: removing a user's non-account events deletes the events before their stream
  links, so a link written concurrently cannot be left orphaned. Test `[LEVH4]`.
- PostgreSQL audit engine: a stream query item holding both `any` and `not` denies (reads nothing)
  instead of ignoring `not`; the SQLite engine already refused it. Test `[PGASX]`.
- SQLite engine: two concurrent creations of the same webhook (same access and url) could both be
  written; the uniqueness check and the insert run in one transaction, as PostgreSQL's unique index
  enforces. Test `[WHUQ1]`.
- Backup writer: a user id or attachment id that is not one path segment is refused instead of being
  joined to its directory (hardening; ids come from the core's own storage). Test `[BKWP1]`.

### Fixes: access-scope matching by base id, one usable-core-url check

- `accessMatchesQuery` (utils `eventMatchQuery`) takes an optional `accessKey` mapping an access id
  to what identifies the access across its versions; the notification engine passes the base-id
  extractor of `accesses/refs.ts`, so both sides of an `accessIds` comparison are base ids.
- `usableCoreUrlOf` (utils `coreUrls`, re-exported by `routes/reg/userCore.ts`) is the one check of
  another core's url: usable, and not this core's own (its url row or its configured `core.url`),
  urls compared normalised (scheme, lowercased host, explicit or default port, path without a final
  slash). `resolveUserCore`, the registry redirects, the wrong-core middleware and the OAuth2
  `coreUrlFor` use it; `coreUrlFor` answers null for a core with no usable url, and introspection,
  revocation and token exchange then leave `coreUrl` out of their `421`.
- Tests `[SNAC3]` and `[SNAC4]` wait for the deliveries they expect instead of fixed sleeps, and
  `[SNAC3]` asserts its negative case only once the scopes were resolved again (an event in a new
  child stream reaches a scope on its parent) and a later marker event was delivered.

### Small corrections: startup warning, custom auth step, registration and event update schemas

- The startup warning for `updates.ignoreProtectedFields` named a key that does not exist
  (`ignoreProtectedFieldUpdates`); it now names the configuration key.
- `getCustomAuthFunction` returned `undefined` instead of the documented `null` when no custom auth
  step is configured, and its debug line then reported a step as loaded. Callers test `!= null`, so
  no behaviour changed. Test `[GCAF1]`.
- Registration schema: `additionalProperties: true` sat inside the `messages` map (read as messages
  for a parameter of that name); it is now a schema keyword. Unknown properties were and are
  accepted. The required-field check of custom account fields compared the prefixed stream id with
  the field names, so it never matched (no duplicate was produced, `password` being the only field
  required beforehand); it now compares field names. The `regexError` type is `{ message, code }`,
  as configured.
- Event update schema: `references` is no longer listed among the alterable properties; the event
  schema has no such property, so an update carrying it was already refused by the validation.
- `resolveUserCore`'s `storage-error` outcome carries the original error (`error`), so a caller can
  tell a platform database that did not answer from another failure.

### OAuth2: introspection grant, DPoP binding at the code exchange

- Introspection reads the consent grant the session row names, falling back to the session index
  row's copy, as the token exchange does. Test `[OSGL1]`.
- The DPoP binding at the authorization-code exchange writes only the exchanging client's own
  session access (`oauth:<clientId>`); `bindAccessDpop` takes the client id. Test `[OSGL2]`.

### PostgreSQL: one cursor name for every streamed read

- `DatabasePG.queryIterable` declares its cursor as `pryv_cursor` for every read (was `pryv_cursor_<n>`, a new name
  per read): each read's `DECLARE` and `FETCH` were a distinct statement text, so with `pg_stat_statements` (and
  `track_utility`, its default) every streamed read added its own entries. One name is enough: the cursor lives in
  the read's own transaction, on a client checked out for that read alone, and is closed by its commit or rollback
  before the client goes back to the pool (else the client is discarded). Test `[PGQIA]`: one `DECLARE` and one
  `FETCH` text over repeated reads, reads nested in another's loop and interleaved reads each complete, no cursor left.

### API results: a source failing while drained is mapped to an API error

- `Result.toObject` (the drain used by `callBatch`, socket.io and `callAudited`) now hands up a source's failure
  mapped by `errors.factory.unexpectedError`, as `writeStreams` already did on the HTTP path: a cancelled statement
  (SQLSTATE 57014) becomes `api-unavailable` (503), any other error an `unexpected-error` APIError keeping it as
  `innerError`; an APIError (the `too-many-results` of the drain limit) is kept as it is.
- PostgreSQL reads stay unnamed statements: PostgreSQL keeps a plan only for a named statement and may switch it to a
  generic plan from its sixth execution, blind to the values: the paged events read with `types` and several
  `streams` can then be many times slower on a large account. A streamed read is planned with its values when its
  cursor is declared. A guard test keeps it so.
- Tests: `[STMC3]` (a cancelled `events.get` cursor over HTTP and inside a batch), `[RS2T]`, `[PGQI9]` (repeated reads
  leave no prepared statement on the connection).


### CMC: the relationship of a losing accept is ended at its refusal

- New `components/cmc/src/losingAccept.ts`, `endLosingRelationship`: on a fresh read of the accesses, with three
  guards (the relationship carries the link's `capabilityId` and the `counterparty` role; the link names a consumer
  other than it; another access, or the invite's `backChannelAccessId`, is that consumer), it sweeps the member
  accesses of the grant, ends the record (`recordEnd`, `endedBy: 'self'`), deletes the access and only then posts
  the revoke notice once (`deliverRevokeWithRetry({ attempts: 1 })`, queued with `retryQueue.enqueueDelivery` when
  the loop runs). A surviving access returns before anything is posted, so the accepter's grant stays alive for the
  retry's grant check. Never `stampRevokedFromRelationship`, never a write on the invite or the link.
- `handleIncomingAccept`: the three `cmc-capability-consumed` refusals (first read, re-read before the mint, the
  consume) call it through `endLoserAndRefuse` when the accept's relationship exists; a surviving access fails
  `cmc-revoke-delete-failed` (retryable), an unreadable guard read `cmc-incoming-accept-capability-unreadable`.
  Its deps take `enqueueRetries` (dispatch already passes its own).
- `handleRevoke`: the notice content is built by the exported `revokeNoticeContent` (no behaviour change);
  `deliverRevokeWithRetry` is exported.


### CMC: a received accept is recorded before it is handled; a re-run is judged

- `dispatch` writes a pending trigger record for an accept received through an invite link before its `delivered`
  stamp (`enqueueRetry({ notBeforeMs: INCOMING_ACCEPT_RESUME_AFTER_MS })`, 120 s), settles it once the handling
  reached a verdict (`settleRecord`, `settledReason: 'handled-live'`) and re-arms it with the real reason after a
  retryable failure (`rearmRecord`, instead of a second `enqueueRetry`). Live only, and only with queueing on.
- `handleIncomingAccept`: the first capability read moved before the anchor streams; `judgeConsumed` on both reads
  (`capability.consumedBy`, written by `markCapabilityConsumed({ consumedBy })` as `consumedByRef(accessId)`); on a
  retry the link's claim (`claimAccept`, the hook's key `accepterClaimKey`, now exported), a capability read that
  fails or an access that is gone refuses, and the inbox copy is written only when none exists for the same
  relationship and accept (`hasInboxMirror`). `claimAccept` is wired into the dispatch deps of the middleware and the
  retry loop (`BootDeps.claimAccept`).
- `handleAccept`: `cmc-capability-already-accepted-by-you` after a delivery that may have landed keeps the grant like
  `cmc-capability-consumed`.
- `markCapabilityConsumed` reports a link found already consumed (`alreadyConsumed`, the stored `consumedBy`); the
  handler stops before the invite stamp, the inbox copy and the back-channel when that reference is not its own
  relationship's. `judgeConsumed` takes `relationshipsRead` (false also when the relationship lookup threw). On a
  retry, `invalidated` does not stop an accept whose relationship through this link exists (`resumesOwnJoin`).
- Tests: `acceptResume.test.js` (`[CD40]` to `[CD42]`: a process cut after each of its writes in turn, then a restart
  running the loop, single-use and open links, the claim asked once per single-use re-run; `[CD43]`: a live handling
  beside its re-run), `[IA36]` to `[IA45]`, `[CSA49]`, `[RQ34]` to `[RQ36]`, `[CC39]`, `cmc-accept-resumed.test.js`
  (`[CAR1]` to `[CAR3]`, both engines; `[CAR3]`: an open link, the accepter's answer lost, kept and paired). Two relationship-record tests re-accepted through
  a consumed link; they use a new invite.

### Business component: doc comments checked against the code, and the fixes it found

- The doc blocks and prose comments of `components/business/src` (accesses, ACME, admin, auth, auto-deletion,
  backup, bootstrap, emails, MFA, observability, outbound, platform configuration, series, types, users,
  webhooks, `MethodContext`) were read against the code: wrong or stale statements fixed, blocks on the wrong
  declaration moved, dead references removed (MongoDB, removed files and helpers, review labels). Comments only:
  every changed file prints identically with TypeScript `removeComments`. `AGENTS.md` names `deriveHostnames.ts`.
  The API-facing fixes found are in `CHANGELOG-v2.md`.
- **ACME: one issuance at a time.** `AcmeOrchestrator.forceRenew` (the admin force-renew) ran its ACME order
  beside the renew ticks' single-flight: a tick could start a second order while it ran (every 60 s before the
  first certificate), and it could start while a tick's order ran. It now goes through the same single-flight,
  which waits for an issuance in progress; the ticks skip while it runs, and a tick that read the stored
  certificate while a forced renew started skips too, instead of ordering the same names again on its stale
  reading. Tests `[ACSF1]`, `[ACSF2]`.
- **Account erasure: a record of the account under another name** (the account renamed during or after an
  erasure that did not finish) was overwritten: a running erasure was taken over (it stopped at its next
  update) and its history lost. It is now refused while that erasure moves, then taken over as the same-name
  one is, with its trigger, start time, attempts and series namespaces; every step runs again under the new
  name, and the series of the recorded namespaces and of the old name are dropped with the account's own
  (unless another account holds that name now). Keeping the trigger keeps the ledger record: a takeover by a run with the trigger
  `system` (a registration rollback) would have written none. Tests `[ADSW14E]`, `[ADSW14F]`.
- **Account erasure: the last drop of the series looks up again which names another account holds.** It used
  the lookup made when the erasure started: an account registering a name the erasure had just freed, and
  writing series before the erasure's last step, lost those points. Test `[ADSW14G]`.
- External ids: a forced registration whose account write fails removes the id's local row by owner (the
  failed account's row in that namespace), not by the id's tokens after a read: an administrator release and a
  claim by another account in between could have removed that other account's row.
- **Join tokens (`TokenStore`): the writes run under an exclusive lock file** (`<tokens file>.lock`, broken after
  30 s): two acks with one token in two API workers could both consume it. Tests `[TKLK1]`-`[TKLK4]`.
- **Registration email challenge: verifying twice puts the proof back only where no new challenge was created
  meanwhile** (`setAccessStateIfAbsent`); it could overwrite that new challenge. Test `[EMCH14]`.
- `integrity.accesses.set` removes an `integrity` already on the object before anything else, as
  `integrity.events.set` does. No stored row changes: the engines call it only while integrity is on.
- Attachment checksums are always sha256, whatever `integrity.algorithm`: the comments, the configuration
  comment and the `integrity.algorithm` refusal message no longer say the setting covers attachments.
- Removed, no caller: `observability.recordError`, `mfa` `createMFAService` / `getMFAService` (and the factory's
  unit test), `MethodContext.retrieveUser()` and `MethodContext.streams`, `Platform.setAvailable` (and its test
  `[MC06B]`; nothing may mark a joined core unavailable, since `available: false` is what lets
  `revoke-token --ip` delete a core's pre-registration).
- Comments: cleartext telemetry to a DNS name is refused even when it resolves to private space (kept: a name
  can resolve differently when the data is sent); the managed-storage orphan pass drops an id whose checks fail
  from its candidates (kept: it only delays an adoption).

### Legacy collector records: the rewrite reaches every field (security)

- `components/cmc/src/legacyCollectorScrub.ts` `takeLegacyCollector`: the URL user parts of every string of the
  content (any field, to `MAX_DEPTH`), `accessInfo.token` of a request, then every occurrence of each token so found
  (`MIN_TOKEN_LENGTH` 8 or more) removed from every string of the same row; a property whose whole value is such a
  token is dropped (an array element becomes `''`). Each place is a found credential (`bare: true` when the token was
  removed as text), attributed to the top-level field (`other` outside the three shapes). Only tokens of a Pryv
  token's shape are looked for as text (`spreads`: http(s) user part without a password, `accessInfo.token`), and not
  one equal to or part of an identity value of the row (`identityValues`: `id` / `username` / `*Id` keys, URL hosts,
  host labels, first path segments). An occurrence inside a longer run of letters and digits is not cut
  (`cutDelimited`) and refuses the row (`Taken.undelimited`, checked by `accountedFor`): the guard against cutting a
  token out of another value. `Taken.explained` (strings changed for a reason the finder gives) is a consistency
  check of the walker, not a limit on what it removes. `Taken.cut` counts the strings cut as text (printed apart).
  `leftoverFields` also tests property names. `endpointNotUnderstood` ignores an
  `auth` query parameter left empty. `collectorRecordInClientData` says a copy holds a token when the same removal
  (`takeClientDataCopies`) would change it.
- Tests: cmc `[LGUE]`..`[LGUH]`, `[LGRE]`, `[LGR8]` and `[LGU6]` updated; api-server `[LGCG]`, `[LGC1]` / `[LGC4]`
  updated.

### Legacy collector records: the copies in accesses' clientData rewritten (security)

- New accesses-storage method on PostgreSQL and SQLite, `_rewriteClientData(user, rowId, rewrite)`: the `clientData`
  and the integrity of one access row by its own id (head, history row, deletion record), read as an item and written
  under a row lock (`SELECT ... FOR UPDATE` in a transaction) / an immediate transaction (compare-and-set on the stored
  data); only `client_data` / `integrity` (SQLite: those two keys of the stored data) change, the integrity in the
  stored form of the row (sealed when it was), kept as stored when it does not open; a row whose token does not open
  is not written. For maintenance tools; feature-detected (no interface pin).
- `legacyCollectorScrub.takeClientDataCopies(clientData, known)`; `legacyCollectorRun`: per account, the access rows
  holding a copy are planned once the records are read (their tokens known), their tokens resolved and reported
  (`clientDataToken`) with the records', written before the event rows through `deps.rewriteAccessClientData` (same
  re-check as the event rows: a row whose tokens changed is left), integrity by `accessIntegrityFor` (`deps.hashAccess`,
  the integrity check's hash); totals `accessHeads` / `accessVersions`; `clientData` entries gain `rewritten`.
- Tests: cmc `[LGRK]` (`[LGRL]`..`[LGRO]`); api-server `[LGCH]` (the storage method, both engines), `[LGC2]`, `[LGC4]`,
  `[LGC7]` updated.
- A copy changed only by a token of the account's records (as text) is cleaned, not refused: `takeClientDataCopies`
  returns that count (`known`), `accountedFor` accepts it as a reason and the write re-check compares it. The
  `clientData` entries are written before the first write (`rewritten: null`) and again in a `finally` once the
  access rows are processed or the run stops. Tests `[LGUI]`, `[LGUH]` / `[LGRK]` extended.

### Dependency: `pg` 8.18.0 to 8.22.0 (`pg-protocol` 1.11.0 to 1.16.1)

- `pg-protocol` before 1.15.0 serialises every message of the process through shared buffers: a statement parameter
  that pg cannot serialise (a circular object, a BigInt inside an object, a throwing `toPostgres`, a stack overflow
  on a very deep array) left its partial Bind message in them, sent in front of the next message of ANY connection.
  That unrelated statement then failed (`invalid message format` on a live connection, `unsupported frontend
  protocol` on a new one). 1.15.0 clears the buffers when serialising a parameter throws. `pg` 8.22.0 is the oldest
  release requiring it (`^1.15.0`; the lockfile resolves 1.16.1, with `pg-pool` 3.14.0). No request path was found
  where client JSON reaches pg unserialised (the engine stringifies JSON values itself, and deep values are refused
  at validation), so this closed a latent cross-request failure rather than a reachable one. Ranges `^8.22.0` in the
  root and `storages/engines/postgresql` package files. `npm audit`: unchanged (0 critical, 0 high, 5 moderate, all
  dev-only; `--omit=dev`: nothing). Test `[PGQE10]` (fails with `pg` 8.18.0).

### PostgreSQL: a failed statement no longer closes its connection

- `DatabasePG.query` took its statements through the pool's own `query`, which discards the client on ANY error: every
  duplicate key, trigger refusal, invalid statement or `statement_timeout` cancellation closed a pooled connection and
  the next statement opened a new one (a TCP and authentication round trip each; a burst of such errors could exhaust
  the host's ephemeral ports, seen under a synthetic load of concurrent stream creates). It now checks a client out,
  and releases it to the pool when the error was reported by the server for the statement alone (`sessionSurvives`:
  a server severity of exactly `ERROR`, and a SQLSTATE outside 08, 53, 57P, 58 and XX; 57014 cancellations included,
  the server answers them and stays ready). Anything else is discarded as before: errors without a server severity
  (network, protocol, a broken client, a client-side timeout, a parameter pg could not serialise, after which pg never
  completes the exchange), FATAL or PANIC (terminated backend, idle-in-transaction timeout), those classes, and every
  error of a server whose messages are translated (pg exposes the localised severity only). A failed text sent
  without parameters (simple protocol, possibly several statements, a `BEGIN` among them) is rolled back before reuse,
  whatever its text; so is any statement answered 25P02 (in a failed transaction) or 25001 (transaction already
  active), which heals a client some holder released inside a transaction instead of leaving it refusing every
  statement; a failed rollback discards the client. Statements with parameters run one per call over the extended
  protocol and cannot open a transaction. The client is guarded while checked out (a backend lost mid-statement no
  longer relies on the pool's listener).
- `queryIterable`: a cursor statement the server refuses (DECLARE or FETCH, a time-limit cancellation included) now
  rolls the transaction back and returns the client, instead of discarding it; a broken connection is discarded as
  before. `_doConnect` discards the client of a failed first `SELECT 1`.
- `LocalTransactionPG.init`: a `BEGIN` that fails now releases its client (discarded) and rethrows; the client used to
  stay checked out, its pool slot held until restart.
- Applies to every `DatabasePG`: main, audit and audit-read, attachments (`EventPGFiles`), managed store. Tests
  `[PGQE1]`-`[PGQE9]` (`storages/engines/postgresql/test/pool-query-errors.test.js`); `[STMC2]` now stubs
  `DatabasePG.query` instead of the pool's `query`, which the engine no longer calls.

### Password reset and notices: auto-deletion notices, transfer claim mails

- `sendAutoDeletionMail`: the held-address check covers the stored-email branch only (`to == null`); a
  refused notice keeps `ownerToldAt` unset (`tellOwnerStarted`, retried at each pass) and `logRefused` logs it once.
- Checked, not guarded: the transfer claim mails go to the beneficiary's address.

### Account transfer: the sweep, the record, the links

- The auto-deletion sweep no longer skips `transfer` policies: when one is due it opens the claim
  window instead of erasing (not counted in `maxDeletionsPerPass`); while a window is open a pass
  completes the transfer once the claimant controls the account, cancels it on account use before a
  claim (`inactivity`), lifts the failed-claim lock, re-sends the claim mail at +30 / +60 days, and
  applies the fallback at its end (erasure trigger `transfer-fallback`). The life of a transfer is a
  second key-value row next to the schedule (`TransferRecord`, key `transfer`), so a change of
  schedule never loses it; a closed record is kept as the record.
- The claim and decline links are derived (HMAC-SHA256 of kind, account id and a per-transfer salt
  under a key derived from `account.autoDeletion.transfer.identitySecretsKey`, else from
  `auth.adminAccessKey`, purpose `account-transfer-link-v1`); only the salt is stored, so a re-sent
  link is the same and a database dump holds none. Rotating the source key invalidates the links in
  flight.
- The delegation methods register the owner's side of the handshake for the transfer
  (`api-server/src/methods/helpers/transferDelegation.ts`: invite, state, withdraw); without
  delegation on the core, transfers are not offered.
- The shared ends of a transfer (completed, lapsed, cancelled / declined) live in
  `business/src/autoDeletion/transferFlow.ts`, used by the sweep and by the claim / decline methods.
- Delegation: `PURPOSE_ACCOUNT_TRANSFER` (`components/delegation/src/constants.ts`). An invite of that purpose
  is exempt from the sent and received caps (`attach.ts`; the `purpose` travels in the invite payload to the
  delegate's core), `listDelegates` keeps it once expired, and `sweepExpiredInvites` (`store.ts`) leaves it.
  Tests: unit `[DEXP5]`, `[DCAP6]`, `[DCAP12]`.
- Transfer mails: the claim and decline links are given to the beneficiary's mails only (`named`, `claim`).
- Auto-deletion transfer: the warning on failed claims is logged at 10, then again at 100, 1000 and every
  power of ten (`warnsAtFailedClaims`); it was logged once, at exactly 10. Test `[ADCW]`.

## 2.0.0-rc.100 - 2026-12-04

### Streams cache: no tree served while a write is in progress

- `cache.getStreams` answers nothing while `streamsWriteStarted` counts a write of the user in this process (the
  reader goes to storage). A write commits before its invalidation runs: in between, a storage read already returned
  the new stream while the tree cached before the write was still served, so a caller that had seen the stream was
  then refused `unknown-referenced-resource` when creating under it (concurrent first delegation records of an
  account: the parent create answered "already exists" from a storage read, the child create read the older cached
  tree). The fill side was fenced earlier; this is the read side. Test `[SEP8]`.

### Tests: attachment abort fd cross-check leaves out pooled client sockets

- `[ATAB5]` (`api-server/test/attachment-abort-release.test.js`) counted every fd of the test process, which also
  hosts the core's database, platform store and broker connections; a pool keeps an idle client up to 30 s, longer
  than the test waits, and a CI run failed on five new sockets while every attachment stream had closed. On Linux,
  TCP sockets with neither end on the core's port (`/proc/net/tcp`, `tcp6`, by inode) are no longer counted; files,
  non-TCP fds and the core's own sockets still are, and elsewhere every fd counts. The failure message names each new
  fd with its TCP ports.

### Methods: doc comments checked against the code, and the fixes it found

- The doc comments of `components/api-server/src/methods/**` read against the code: wrong ones fixed,
  signature restatements deleted (comments only, checked by a comment-free print of each file).
- `auth.extIdCores`: `refuseGenericDispatch` first. Test `[XIDLU4]`.
- `notifyExternalIdReleased` checks `isStoredEmailHeldElsewhere` before sending. Test `[XIDAR8]`.
- `accesses.getOne`: the history rows go through the same `forCaller` as the head (one line). Test `[ADCR13]`.
- `webhookScopes.reprepareWebhookScopes` drops a scope on an `APIError` below 500 only and throws
  anything else to its callers (which log it). Test `[WHRP]` (unit).
- `eventsGetUtils.findEventsFromStore`: one `forReader` (shared-secret redaction, then
  `cmc.chatEventForReader`) on the streamed and the merged paths. Test `[EGMR]`.
- `eventsGetUtils.findEventsFromStore`: with the account store queried and no limit on the local store,
  the local store goes through `generateStreamsWithParamsByStore` and `mergeSortedInto` (account events
  ahead of local events of the same time, as the in-memory sort did); with a limit, the in-memory merge of
  at most skip + limit events stays. Test `[EGAM]`.

### Methods: review fixes and decisions (2026-12-04)

- `scopeQueryUtils`: `runStep` rejects on an async step's rejection; the scope conditions are wrapped into
  `invalid-parameters-format`. `webhookScopes`: the two rescope loops run each webhook apart
  (`FirstFailure`) and throw the first failure at the end. `webhooks.update` passes an `APIError` through.
  Tests `[WHRF]` (through the callers), `[WHRP]`.
- `scopeQueryUtils.refusePluginInternalStreams` (a prep step after `coerceStreamsParam`, with the plugins'
  `isCmcInternalStreamId` / `isDelegationInternalStreamId`); `reprepareWebhookScopes` logs each dropped
  scope (its name and the refusal id, never its query). The do-not-expand marker (`!`) is left out
  before the test. Test `[WHSI]`. `events.get` with a marked internal root (`:_cmc:_internal!`,
  `:_delegation:_internal!`, any query form, any token class) returns nothing of it: the shared `not`
  exclusion of both internal roots covers it (the plugin hooks do not need to). Tests `[DPAT-15]`,
  `[DPAT-16]`.
- `webhooks.ts`: `mayChangeWebhook` (the same rule as `mayShowWebhookCredentials`) on update, delete and
  test. Test `[ADCR12]` rewritten (it asserted the delegate's update of an owner webhook).
- `oauthReviewNotice.mailNotice` checks `isStoredEmailHeldElsewhere`. Test `[ADRV10]`.
- `events.getOne` (`checkIfAuthorized`): a record without streams needs `isPersonal()` or
  `canReadWholeStore('local')`. Test `[EGDR]`.
- `localFirstFetch(api, storageLayer, peerFetch)` for the CMC update post-hook (accesses.ts), the detach
  notice (delegations.ts) and the member sweep (`cmcMemberSweep.sweepFetch`, over the API of the method
  family that built the sweep: `buildMemberSweep(api)`, the application singleton only as a fallback).
  Test `[CN23B]` (update hook); `[LDFT1]` the sweep's fetch (exported `sweepFetch`) in-process for an
  account of this core, also when the application singleton's API registers no method (a test run where
  another suite created a new application), peer transport otherwise; `[LDFT2]` checks that every CMC
  notice and sweep deps block (update and delete hooks, detach notice, sweep and its dispatch) is given the
  local-first fetch (a wiring check: the detach fetch is built inline).
- `localDelivery`: errors through `errorHandling.getPublicErrorData`, the JSON parse refused as
  `invalidRequestStructure`. Test `[IPAU10]`.
- `mailing.sendmail` guards its callback (`guardedCallback`): a throw from it, or the rejection of the
  promise it returns, is logged instead of becoming an unhandled rejection that ends the worker (no caller
  throws today). Test `[MLCB]`.
- `eventsGetUtils.readAccountAndLocalStores`: one path, `mergeSortedInto(stream, accountEvents, sortDir,
  skip, limit)`; the in-memory merge and its hand-written file read token loop removed (the local store's
  `SetFileReadTokenStream` sets them). Test `[EGAM2]`.
- `auth.cores` (`coresLookup`): the email branch answers a core URL in every case; `INSTALL.md` hashed-mode
  note updated; `auth.usernameCheck` says why it keeps no budget. Tests `[ELAC2]` (rewritten: it asserted
  the account endpoint), `[MC02C]`.
- External ids: the claim methods check and count the budgets themselves (`refuseOverProbeBudget`,
  `countRefusal`, awaited so the next call of a batch sees it); the route no longer counts;
  `extIdAccountBudget` (`ext-id-probe-account/`, keyed by account id); `extIdLookupBudget.clear` drops both
  (tests). `[IPAU0]` lists one in-process caller less. Tests `[XIDLU5]`, `[XIDLU6]`.

### CMC: the answer to a delivered accept waits for its handling

- `cmc/src/dispatch.ts` `createDispatchMiddleware`: an accept on a responses stream (`isIncomingAccept`, the stream
  prefix, not the type: the account's own accept on `:_cmc:apps:*` stays fire-and-forget) is dispatched before
  `next()`, raced against `INCOMING_ACCEPT_SYNC_BUDGET_MS` (5000, `deps.incomingAcceptSyncBudgetMs` overrides it);
  `next()` is called once, at the end of the handling or at the budget. The body is not replaced by the stored row
  (the caller holds the capability token only). The retry loop is unchanged. Cause found: the accepting core marks
  its trigger `completed` on this answer, which used to leave before `handleIncomingAccept` consumed the link; the
  access cache and its cross-worker busts were read and are not involved.
- Tests: `[CMCAA]` / `[CAA1]` (api-server, the accepter's `access-info` answers delayed through the fetch shim; fails
  without the change: `open` read right after `completed`), `[CAA2]`; cmc `[CD34]` to `[CD37]` (answer after the
  handler, own accept answered at once, budget, one answer on a throwing handler). `components/cmc/INTERNALS.md`.
- Review follow-ups: per-account cap of waiting deliveries (`MAX_WAITING_ACCEPTS_PER_ACCOUNT` = 6, module-level map,
  place released at the answer), `next()` guarded against a throw, `[CD37]` through the middleware's own catch,
  `[CD38]` (cap), `[CD39]` (budget at most half the 15 s delivery timeout), `[CAA1]` also asserts the back-channel on
  the accepter's grant (the accepter's inbox post delayed too). `handleAccept`: a redelivery after a retryable delivery
  failure that meets `cmc-capability-consumed` with an unpaired grant returns `cmc-handler-accept-awaiting-pairing`
  (retryable) instead of rolling back (`earlierDeliveryMayHaveLanded`), test `[CSA48]`. Worker stop does not drain
  in-flight calls (`workerStop.ts` 2 s bound, master kill at 5 s), hence this path.

### Delegation records: backup round trip covered

- `[PCDR15]` (`api-server/test/delegation-records-at-rest.test.js`, both engines): the account's events exported
  with `storageLayer.events.exportAll` hold the delegation records sealed (no URL with a user part), and after
  `clearAll` + `importAll` the stored value is the exported one and the relationship still issues a token. Test only.

### Platform configuration: URLs and identity keys

- `business/src/platformConfig/schema.ts`: the sign-in pages, allow-lists, consent and portal keys (all
  read at use: no reader captures one in a module constant or a constructor), `KeyDef.portalOrigin`,
  cross-checks `pageCheck`, `consentUrlProblems`, `returnOriginsProblems`
  (`describeReturnOrigins`, also used by config-validation), `describeAdminConfig` for the portal keys.
  `BOOT_REQUIRED_KEYS` gains the two `auth.*` pages (REQUIRED_WHEN).
- `business/src/platformConfig/index.ts`: `applyRows` runs the keys' `crossCheck` at each load on this
  core's own values with the rows applied before (repeated while one more row applies), `notAppliedRows`
  (list, get, files report, CLI) and `readerWith` (what the core would read after a change of the rows:
  lockout guard, `bin/oauth-client.js`).
- `middleware/src/adminAuth.ts`: `AdminSubject.portalOrigin`, the `Origin` of a session request accepted by
  the portal's configuration.
- `seed` skips a value of the scopes a release ships (`SHIPPED_SCOPES`; boiler `getScopeAndValue(key,
  skipScope)`). The URL patterns refuse control characters, the service keys' ones included.
- `bin/master.js`: the `oauth.consentUrl` boot warning moved after the load of the platform store's values.
- Tests: `[PCB]` (business unit), `[PCX]` (api-server), `[PLCSA]`. Invariants rewritten: `[PLCS7]` (an `auth.*` /
  `admin.*` key is owner-only, step-up and listed as replace-and-pin, instead of none), `[PLCS10]` (the
  registration policy keys only, the other `oauth.*` keys have their own test), `[PLCS16]` (the feature-gated
  boot requirements too), `[ADSM2]` (`portal.customCapabilities` is in the store schema now).

### Mail templates that carry a secret

- `mail/src/templateSecrets.ts` (new): `isSecretName` (the naming convention of the senders, pinned by
  `[MSVC]`), `inspectTemplate` (placement rule on the Pug AST: raw HTML, tags, attributes, hosts, a secret
  standing alone in the HTML and in the text alternative, which prints the `href` of an `a` at its end),
  `rawText`. `templateValidator.ts` keeps the code
  rule, applies the tag rule to raw HTML (names cut by a variable or a branch included) and returns
  `secretLocals`, `hosts`, `warnings`; `ValidationOptions.linkHosts`. Also refused there: dotted variables and
  void tags with content (both failed at render only), a source above `MAX_SOURCE_LENGTH` (before lexing).
- `emailTemplatesDelivery.ts` renders through its own `render`: the inherited one calls the engine twice and
  drops the first promise, an unhandled rejection when the template fails (`[MADP14]`). The `htmlToText` option
  is explicit (images left out: the placement rule relies on it).
- `mail/src/templateSet.ts` (new): `effectiveTemplates` (stored rows, refused ones replaced by the shipped
  (type, language) pair, a type never left without a template in the default language because of a refused
  row), `readShipped`, `readTemplatesDir`; used by the delivery, the seeder, the master's boot warning, the
  list route and `bin/mail.js`. `mail.init` takes `rules` (read at each refresh). `pretty: true` is explicit
  in the renderer: the placement rule relies on it.
- `business/src/emails/sensitiveTemplates.ts` (new): `sensitiveMailTypes`, `templateLinkHosts`,
  `mailTemplateRules`, `linkHostEntryProblem` and `templateLinkHostsProblems` (`*.domain` entries, checked by
  `checkTemplateLinkHosts` in `config-validation.js` and by `check-config`).
- Templated addresses: `templateSecrets.ts` `templatedValue` (a backtick literal as text pieces and `${NAME}`
  substitutions), `localClass` (`secret`, `label`: `USERNAME`, `plain`) with the classes each part of an
  address (host, path, query, fragment) accepts, `templatedLinkProblems`; `isAllowedHost` reads `*` labels
  and `*.domain` entries; `hostOf` takes a literal host of `[a-z0-9.-]` only (`parsedHost` for the addresses
  of the text); a templated host's written-out characters are checked as ASCII before lower-casing; a
  templated `href` / `src` goes through the templated rule before the `mailto:` / `cid:` ones.
  `templateValidator.ts` accepts a backtick literal as `href` / `src` only, with one non-secret local per
  substitution. `linkHostEntryProblem` also refuses a wildcard on a well-known hosting domain or a numeric
  label; `templateLinkHosts` keeps a page host only when it is a host name. Tests `[MTPT1]`-`[MTPT6]`,
  `[MTRG]`, `[MTRH]`, `[CV-GA10]`, `[EMFLA]`, `[CKLH1]`.
- Mail variables: the password-reset mail is given `USERNAME`; `mail.sendTestSubstitutions` (fixed
  `SEND_TEST_USERNAME`, a reserved word) for the send-test route and `bin/mail.js send-test`; `Platform`
  refuses `undefined` as a new username (`PRINTED_PLACEHOLDERS`). Tests `[RSLK1]`, `[MA80]`, `[PLRR5]`.
- api-server `helpers/ownerGate.ts` (new): `holdsPlatformPermission`, `isStepUpMissing`, shared with
  `systemPlatformConfig.ts`; `routes/system.ts` checks the sensitive writes; method id
  `system.mailTemplates.validate` (not audited, `other` in the access usage).
- `bin/mail.js` loads the platform store's configuration; `bin/migrate-platform.js` passes the link hosts,
  and copies refused rows (the load replaces them).
- Tests: `[MTPP]`, `[MTST]`, `[MTRU]`, `[MSVC]`, `[MAST]`, `[MSD7]`, `[MCL11]`, `[MCL12]`, `[MPK6]`.

### Account limits: field sizes and quotas

- `business/src/limits/accountLimits.ts`: defaults, keys, `readAccountLimits`, `describeLimits` (the boot
  check `checkAccountLimits` of `config-validation.js`, `bin/check-config.js`: every `limits` key; warnings
  for `maxContentBytes` above `uploads.maxSizeMb`, `maxAttachments` below `uploads.maxFiles`,
  `batch.maxTotalItems: 0`). `limits.account.**`, `limits.fields.**`, `limits.accesses.**`,
  `limits.events.maxAttachments` and `maxContentBytes` are of scope platform in the effective configuration
  (not in the platform store: files only).
- `api-server/src/methods/helpers/accountLimits.ts`: sizes measured without recursion and stopped at the
  limit (`jsonBytesOver`), `capRefusal` (over the limit and larger than what is stored), one step per method
  chain (`events.create` / `update`, `streams.create` / `update`, `accesses.create` / `update` / `checkApp`,
  `profile.update` / `updateApp`). Storage-direct and mall-direct writers never pass there.
- `api-server/src/methods/helpers/accountQuotas.ts`: `UsageCache` (per worker, 5000 accounts; a figure trusted
  60 s, 10 s for bytes, 5 s / 1 s near the quota, and counted again once the worker added a tenth of the room),
  `quotaRefusal` (fails closed: the count's own error, 503 for a cancelled statement, 500 otherwise),
  `passesFullAccount` (what a full account may still write or be sent, bounded by `mall.countLocalEvents`),
  `leavesFullAccountClass` (updates of those events). Engine functions: `getLocalUsage` (`mall.localUsage`),
  `countLocalEvents` and the accesses storage's `countHeld`, bounded counts on both engines. `countHeld` leaves out
  the platform's accesses and the OAuth sessions (`app`, created by `system`, named `oauth:`, no `clientData.cmc`).
- `routes/oauth2/grants.ts`: `requireRoom` before the first write of a consent; a grant withdrawn to be replaced
  gives its room back to the figure.
- `bin/admin.js limits report`: `helpers/limitsReport.ts`, `getLocalSizes` (`mall.localSizes`), `fieldSizes` and
  `permissionCounts` on both engines.
- Storage interface: `baseStorage` version 3 (`fieldSizes` in `UserStorage`, `countHeld` / `permissionCounts` in the
  new `AccessesStorage`; validators, pins, conformance `[US15]`, `[ASCF]`); `dataStore` stays 1 (optional
  `getLocalUsage`, `countLocalEvents`, `getLocalSizes`; `quotaStoreProblem` stops the master, where a worker
  refusing to start was only restarted, `[QTAUF]`).
- `utils/src/exitOnceWritten.ts`: the command-line tools that print lists exit once their output was written
  (`process.exit` cut an output above 64 KB in a pipe): `bin/admin.js`, `access-scope-audit`, `access-tokens`,
  `backfill-access-index`, `backup`, `dns-records`, `emails-unproved-report`, `erasures`, `events-stamp-backfill`, `gather-former-series`,
  `hfs-author-scrub`, `hfs-duration-repair`, `integrity-check`, `mail`, `oauth-client`, `platform-backloop-cleanup`,
  `platform-config`, `platform-pii-migrate`, `platform-pii-rotate`, `reconcile-user-cores`. `[LRPT5]`, `[EXOW]`.
- `bin/init.js` appendix: the `limits` paragraph; `eventFiles.attachmentSizeMaxKB` is gone (nothing read it, the
  size of an attached file is bounded by `uploads.maxSizeMb`).
- Error id `quota-exceeded` (`errors.quotaExceeded`). Tests `[FSZU]`, `[FSZE]`, `[FSZS]`, `[LUSG]`, `[QTAU]`,
  `[QTAE]`, `[QTAX]`, `[LRPT]`, `[CKLM]`, `[CFCL]`, `[INWZL]`, `[OEQT]`, `[OEQU]`, `[OPSQ]`, `[MGQT]`.

### CMC: versioned access ids

- `business/src/accesses/refs.ts`: `accessBaseId(ref)` (base of a reference or null). `handleRevoke.relationshipAccessById`
  (shared with the revoke gate), `handleSystem.resolveScopeUpdateTarget`, `memberSweep.sweepMembership`,
  `delegation/src/detach.ts` `parseKeepList`, the OAuth accept's grant lookup and `hooks.ts` `accessBaseOf` use the one
  parser; `CmcAccessLike.serial`.
- `cmc/src/peerAccessDelete.ts` (`deletePeerAccess`): base id first, then the serial a `409 stale-resource` names (at most
  three times). The sweep's read-back compares base ids. `[CSER*]`, `[CSERG*]`, `[CSERD1]`, `[CSERP*]`.

- Storage (both engines): `accesses.updateVersioned(user, { id, serial }, update)`, history row and head in one
  transaction, null when the access is not at `serial`. Used by `accesses.update` and `mallAccessesAdapter.update`
  (versioned when `permissions` change; `StaleAccessError`, `AccessGoneError`, `expectedSerial`, `modifiedBySerial`);
  `cmcMall` does the route's after-write steps. `permissionSet.sameEntries`. `[MAAV*]`, `[HSVR*]`, `[CSER6]` to `[CSER12]`,
  `[ACVR1]`.
- Storage interface `baseStorage` 3 (no release carries it yet): `updateVersioned` is a required method of
  `AccessesStorage`; conformance `[ASC7]` to `[ASC9]`. `snapshotHead` and `findHistory` are documented as not part of it.
- `reconcileSessionsOfGrant` returns the accesses it could not narrow (`failed`), never narrows for a personal access,
  and runs on every permissions update of `accesses.update` (`managed`, source `account`).
- Test setup: `interface-versions` resets the whole barrel after resetting the plugin loader (`[MPKV]` found a barrel
  with no engine selected once a failing migration was no longer ignored), and `[MPKV]` initialises the storages before
  its skips, so the setup is checked in every run.
- Retry loop: the outcome of a scope update a retry applied is kept on its record (`[RQSU1]`).
- `reconcileSessionsOfGrant(user, grantId, { managed: true })`: the accesses a grant created are narrowed with it (`[CSERG6]`).
- Test helpers: a migration that fails in `dependencies.init` fails the run (it was ignored, `[THFX3]`); a parallel
  worker ended by a signal exits 128 + its number, not 0 (`[THFX4]`).

### Small fixes in utils, middleware and test helpers

- `utils/deepMerge`: a plain object assigned to the target is copied at every depth. It was shared with its
  source, so `deepMerge({}, a, b)` wrote `b` into `a` (`[DMRG6]`, `[DMRG7]`). Arrays and class instances
  are still shared.
- `middleware/checkUserCore`: a platform initialisation that failed is tried again by the next request; its
  rejection was kept for the life of the worker (`[CUCB5]`). `getUsersRepository()`: a failed initialisation
  no longer leaves every later caller waiting on the "initialising" flag, and concurrent first calls run one
  initialisation (`[UR0A]`).
- `utils/jsonValidator`: `params` of a `MULTIPLE_OF` error holds the schema's `multipleOf` instead of `null`
  (`[JSVP1]`). Seen by a client only with an event type that uses the keyword.
- Parallel tests: `helpers-base` and the hfs-server helpers set the worker's environment through
  `presetWorkerEnv()` (`parallelWorkerSetup.ts`), hence the port band of `[PWP]`, before boiler reads it; they
  had kept former fixed ports, which are the host services of this or another checkout (`[PWP4]` to
  `[PWP6]`). Sequential mode is unchanged.
- Test helpers: the default `dynData` prefix is random and unique in the process (it was the timestamp part
  of a cuid, `[DY06]`); `resetUsers` (`data.ts`, `dynData.ts`) no longer carries a property of one user to the
  next (`[DY24]`); `clusterFixture.stop()` ends when a worker has already exited, a released
  `ConditionVariable` waiter clears its timer (`[THFX1]`, `[THFX2]`). Removed, without caller: the server
  option of `parallelTestHelper`, `data.getStructure`, `treeUtils.flattenSimpleObject`.

### Legacy collector records: token removal

- `bin/cmc-scrub-credentials.js --legacy-collector` (`--report <file>`), `components/cmc/src/legacyCollectorScrub.ts`
  (pure part: shapes, rewrite, tokens found, state, copies in `clientData`) and `legacyCollectorRun.ts` (the run:
  read, resolve, report, then write, per account; a row whose tokens are not those reported is left for the next
  run, one the tokens found do not account for is refused); not used by the running core.
- `storages/interfaces/_shared/credentialStrings.ts`: `takeUrlUserinfo` gives the user parts it removes;
  `withoutUrlUserinfo` is its value (same result).
- New local-store methods on PostgreSQL and SQLite: `_getRowsOfTypesPage` (keyset on the row id; heads in
  any state and version rows, each with its own id and `headId`) and `_rewriteRowContent` (content and
  integrity of one row by its own id, read-modify-write under a row lock / immediate transaction, no version
  row added): the first write path that addresses a version row. SQLite: `UserDatabase.getRowsOfTypesPage` /
  `rewriteRowContent`.
- Tests: cmc `[LGU1]`..`[LGUD]`, `[LGR1]`..`[LGRD]`, api-server `[LGC1]`..`[LGC9]`, `[LGCD]`, `[LGCE]`, mall `[LGE1]`..`[LGE4]` (the store methods).
- The scrub and backfill tools no longer say that no write path addresses a version row: `hfs-author-scrub.js` and
  `events-stamp-backfill.js` do not rewrite them.

### CMC records: version rows and deleted records rewritten by the plain scrub run

- `bin/cmc-scrub-credentials.js` `scrubRows`: the version rows of the target types and the rows of deleted records,
  through `_getRowsOfTypesPage` / `_rewriteRowContent` (`legacyCollectorRun.integrityFor`, now exported, decides the
  integrity). Scope: the versions of the live records the run visits, plus the rows in `:_cmc:apps:*` /
  `:_cmc:inbox` of deleted records or whose record changed type; not the versions of a record still mid-flight (which
  is counted as skipped when only its history holds a credential; it was counted as clean). `getHistory` still finds
  the version rows of another type to report. Tests api-server `[CSV1]`..`[CSV6]`.

### Account emails: the primary lock

- `business/src/emails/primaryLock.ts` `withPrimaryLock` (the platform-store key `email-promote/<userId>`): one holder
  value per acquisition, renewed every 5 s while the work runs and released by compare; `assertHeld` refuses a write
  when the lock is lost or within 10 s of its 30 s end; waited for (50 ms doubling to 500 ms, with jitter) for 10 s,
  then `too-many-requests`. Taken by `promoteToPrimaryIfNone` (which gave up when it was held), `setPrimary`,
  `removeEmails`, `ensureSeeded` (checked again under it; not the seeding of a new account, which nothing can race),
  the stamping of a proved address (`stampProved`, for `verifyToken` and `verifyCode`, after the token or code matched)
  and `account.update { email }`, whose three steps are now one (`writeAccountFields` in `methods/account.ts`).
- A work that has not ended after 2 minutes is no longer renewed: its lock counts as lost and ends by itself.
- **`platformStorage` interface version 3**: new required `PlatformDB` methods, on PostgreSQL and rqlite:
  `deleteAccessStateIfValue`, `extendAccessStateIfValue` (atomic, for an entry whose value names its holder). An
  engine maintained elsewhere must implement both and declare 3. `getAccessState` and `sweepExpiredAccessStates` drop an expired row only
  as read, so a key taken again meanwhile is kept.
- Tests `[DCEW1-8]`, `[DCEL1-11]`, platform conformance `[AS19]`, `[AS20]`.

### Failed account insert: the invitation stays the claimer's to give back

- `usersRepository.compensateFailedInsert` deletes the platform rows of the name without `platform.deleteUser`, which
  also reassigned the consumed invitation to a deleted account: the release that followed (registration,
  `provisionAccount`) matched nothing. Tests `[LG59]`, `[DCEP18]` (an address taken between the check and the write
  of a controlled-account creation that has a proof); `[DCEP17]` pins the same without a proof (a pending address),
  which gave the token back already.

### Streams cache: no fill while a write is in progress

- `cache.streamsWriteStarted(userId)` (called by the streams writes of both engines, ended after their
  invalidation): `setStreams` with an epoch keeps nothing meanwhile. Between a commit and its invalidation, a read
  started before the commit could store its older tree over a newer one, so a concurrent create under a stream the
  caller had just seen was refused `unknown-referenced-resource` (seen on the first delegation records of an
  account created at the same time). Within a process; a write of another worker is covered by its invalidation
  message, as before. Tests `[SEP7]`, `[SB07]`.

### CMC: names that hold `--`

- `cmc/src/slug.ts`: run-length escape of hyphens in a name (`escapePiece` / `unescapePiece`), the separator read
  back as the single run of exactly two, the plain form kept for what was accepted before (`[SLGE1]` to `[SLGE5]`:
  frozen vectors, exhaustive injectivity on small alphabets; the vector tables are a cross-core contract, copied in
  the client library's test). New `counterpartySlugOrNull`.
- `counterpartyConflict.ts` compares stored counterparties through `counterpartySlugOrNull` (it concatenated the raw
  names, which would have switched the conflict refusal off for names holding `--`, `[SLGE6]`).
- `[SLGEA]` (whole life of a relationship, both roles), `[SLGEB]` (punycode platform), `[SLGEC]`.

### CMC: `cmc.allowedPeerHosts`, `cmc audit-peers`

- `business/src/outbound/peerAllowList.ts` (`createPeerHostPolicy`, `allowAllPeers`, `allowedPeerHostsProblems`,
  `allowedPeerHostsWarnings`); `bin/check-config.js` runs `describeCmcConfig` (it did not check the `cmc` block); `peerIdentity.ts` exports `normaliseHost`, `templateShape`, `pinnedApiFor`.
- `peerPolicy` in the CMC deps: required in `DispatchDeps` and the retry loop's boot deps, carried by the member sweep,
  the `accesses.update` post-hook and the capability response hook (`cmcPeerPolicy()` in `cmcCounterpartyVerifier.ts`);
  `cmc/src/peerHostGate.ts` (handler checks, the two write hooks; fail closed without a policy, test seam in
  `cmc/test/_verifier.js`). `outbound.requestPeer` / `postToPeer`: `purpose: 'revocation'`, refusal kind
  `peer-not-allowed`. The scope update handler judges the host before it changes the grant. OAuth authorize:
  `offerUrlAllowed`.
- The write hooks judge a child access on the grant it was made through (`clientData.cmc.viaAccessId` of a
  `member-child`, refused when not found; else the access its `createdBy` names), `accesses.update` is gated like
  `accesses.create`, and the inbox revoke of a counterparty outside the list is rebuilt from its protocol fields
  (`revokeToEnforce`: `accessId` and this relationship's `scopeStreamId`; without `acceptEventId` nor `revokedAt`, so `handleIncomingRevoke` tears it all down). The hooks take `mall`.
- `createInternalWriteGuardHook` and `createEventUpdateGuardHook` refuse `:_cmc:_internal` whatever the token.
- `bin/cmc-scrub-credentials.js` exits through `exitOnceWritten` (both runs, and an error): an output above 64 KB
  reaches a pipe whole (`[LGCF]`). A second signal still ends it at once.
- `api-server/src/methods/helpers/cmcPeersAudit.ts`, `cmcVerifierSettings()`; `bin/admin.js` loads the `service.api`
  plugins for `cmc` as for `managed-storage`; method id `admin.cli.cmc.peersAudited` (`audit/src/apiMethods/adminOps.ts`).
- Tests `[CAPH*]` (unit, `cmc-allowed-peer-hosts.test.js`, check-config), `[CMAP*]` (`cmc-peers-audit.test.js`, admin CLI).

### Portal default version 0.7.0

- `business/src/admin/portalDefaults.ts` `PORTAL_VERSION` 0.7.0 (contract 1, unchanged); the three init-wizard
  profile snapshots follow.

## 2.0.0-rc.99 - 2026-12-04

### Platform configuration foundations

- `bin/master.js` runs `runPlatformConfigBoot({ poll: true })` right after `storages.init`, reloads its
  own scope on the relayed `platform-config:invalidate`, and records `hostBootRev` / `bootRev` (merged
  into `core-config-rev/<coreId>` by compare-and-set; `loadScope` keeps those fields when it records the
  revision a process loaded). `[PLCS13]` now checks that nothing read before the load is a schema key,
  and that a schema key read after it is not `appliesAt: restart`.
- `business/src/platformConfig/index.ts`: `AppliesAt` gains `host-restart`; `KeyDef.ownerOnly`,
  `KeyDef.crossCheck` (async, `crossCheckProblems` keeps only the problems a value adds,
  `withCandidate` reader); `afterChange` records `platform-config-history/<rev>` (the last
  `HISTORY_MAX` = 100) and `platform-config-restart-rev` `{ rev, hostRev }`; `restartPending`,
  `recordBoot`, `listHistory`, `getHistory`, `revertProblem`. `setEntry` / `unsetEntry` / `seed` take
  `WriteOptions` (`ifRev`, `fingerprint` for a sensitive value). `BOOT_REQUIRED_KEYS` (the service
  fields config-validation requires, `[PLCS16]`). Portal keys cross-check with `describeAdminConfig`.
- `business/src/workerRollingRestart.ts`: `createRollingRestart` (fork, wait for `listening`, disconnect,
  SIGTERM after the drain, SIGKILL after that; a failed replacement stops the run), `isPlannedExit` read
  by the master's `exit` handler before the back-off; the replacement of the worker holding the
  webhooks / CMC loop roles takes them at fork. `restartRequestHandler` (IPC `core:restart-workers`).
  Tested on a real cluster `[WRRS]`.
- `business/src/platformConfig/secretFingerprints.ts` (`Platform.registerSelf` publishes them),
  `business/src/platformConfig/filesReport.ts` (`[PLCF]`), answered by `system.getEffectiveConfig` as `files`
  beside `keys`.
- api-server: `system.platformConfig.history`, `system.coreWorkers.get`, `system.coreWorkers.restart`
  (route table, audit lists, `[AUG8]` lists the two as acts no access calls), `helpers/workersRestart.ts`;
  `[SYPC20]` to `[SYPC28]`, `[MC07B]`; conformance
  `[PLATCFG15]` to `[PLATCFG17]` on both platform engines.
- Review fixes: `workerRollingRestart.ts` gains `createWorkerRoles` (the master's webhooks / CMC loop
  roles; a failed replacement hands them back to the worker it replaced, whichever of its `exit` and
  the run's abort comes first), `handleExit` (replaces `forget`), `isBeingReplaced`, `retiring()`,
  `stop()`, `onReplacedDied` (an old worker that died while its replacement booted is replaced through
  the back-off when the replacement fails) and `guardWorkerErrors` (a worker `error` listener at fork:
  a message to a worker the run disconnected no longer ends the master). `masterShutdown.ts`:
  `beforeStop` and `otherWorkers` (the run stops forking, the draining workers are ended and waited
  for). `bin/master.js` uses them; `[WRRS]` now runs the fixture primary wired the same way (one and two
  workers, roles, a message to a draining worker, a shutdown during a run, `[WRRS5]`).
  `platformConfig/master.ts`: a start without the store records `bootRev` / `hostBootRev` 0 once it
  answers; `afterWorkersRestart` records only when a load at the end succeeds; `stop()`
  (`[PLCM1]`). `runPlatformConfigBoot` answers what it loaded (null when the store did not answer).
  `recordBootRevs`. `setEntry` of the value a row holds: no write, no revision (`[PLCM2]`); a change
  whose revision bump failed still raises the restart revision. History keeps an unknown key's value
  as a sensitive one. Files report stops at `secret` / `opaque` subtrees (`[PLCF4]`); the effective
  configuration answers `keys` when the report fails. `secretFingerprints` only for a secret
  `weakSecretReason(v, { production: true })` accepts; `system.listCores` answers them to
  `config:security` holders (`[MC07C]`). `UNKNOWN_KEY_DEF.ownerOnly`. `system.platformConfig.validate`
  (route picks it from `validateOnly`, body or query, `notAudited`). `askMaster` tells `no-master` from
  `no-answer`. `RunState.masterStartedAt`. Worker
  IPC sends (`dns:updateRecords`, `mail:template-invalidate`, `platform-config:invalidate`) only on a
  connected channel, with a callback. CLI: cross-check with `--force`, `revert` writes with `ifRev` and
  prints the reverted and not reverted keys when it stops. `letsEncrypt:atRestKey` in `SECRET_PATHS`
  (`[CVWS2B]`).

### Platform trail retention: prefix removal on the audit engines, the pass, the export

- `UserAuditDatabase` gains two optional methods (feature-detected, not in `REQUIRED_METHODS`, no interface
  version change), implemented by both audit engines: `pruneRange(beforeTime, maxCount)` reads the oldest prefix
  (count, first, last in the order `time, id`) and `pruneThrough(boundary, limit)` removes the oldest rows up to and
  including that boundary, at most `limit`, in one statement. PostgreSQL: ranges of `idx_audit_time_id`, the
  delete by row comparison `(time, eventid) <= (...)` on the write pool, `audit_event_streams` kept by its delete
  trigger. SQLite: the `time` index, one `concurrentSafeWrite` transaction per call, the full-text index kept by its
  trigger and the terms table refilled when rows went. Conformance cases `[ATRP1]` to `[ATRP6]`.
- `audit/src/platformTrailRetention.ts`: the key's reader and boot check (`describePlatformTrailRetention`, used by
  `config-validation.js` and `bin/check-config.js`), `platformTrailKeeps` (the audit filters keep a method's record)
  and the pass `prunePlatformTrail` (injected trail, expiring state, record writer and clock): window key
  `trail-prune/<coreId>` for 23 h in the platform store, released on a failure or at the cap (1000 per statement,
  50 statements); range read, record, then removal of at most the recorded count. Wired by
  `api-server/src/methods/helpers/platformTrailPrune.ts` (record through `recordAdminAct`, subject `system`) in
  `startAccountAutoDeletionSweep` after `purgeExpiredManagedData`. Tests `[PTRT1]` to `[PTRT9]`, `[PTRC1]` to
  `[PTRC5]`.
- `audit/src/platformTrailExport.ts`: canonical line (`exportLine`: fixed top-level key order, nested keys sorted),
  `writeTrailExport` (ties on `time` ordered by id, temporary file renamed, manifest last, 0600). `bin/admin.js`:
  `audit export`, `--out` and `--until`; `recordAct` / `storeAct` take an optional `result`. Tests `[PTRE1]` to
  `[PTRE8]`.
- Classification row `audit.platformTrail.retentionDays` (public, core); method ids in
  `audit/src/apiMethods/adminAudit.ts` (`all`, `withoutUser`).
- Hardening: the pass reads its record back from the trail (`getEvents` on the trail handle, part of
  `PrunableTrail`) before the first removal, and fills `exportRef` from the newest `admin.cli.trail.exported`
  record covering the removed range (`coveringExport`); `platformTrailKeeps` reads an absent key as its default
  (check-config reads a file without the defaults) and backs the new "retention can never apply" warning; a WARN
  when the platform store has no expiring state. The export publishes with `linkSync` (exclusive copy where hard
  links fail), removes its data file when the manifest cannot be published, fsyncs the manifest and the directory,
  clears `.partial-<pid>` files of dead processes (`removeStalePartials`), keeps `toTime` at least
  `EXPORT_SETTLE_MS` (60 s) in the past; `recordAct` / `storeAct` resolve whether the record was written. Measured
  on a generated SQLite trail of 1 million rows (90 % due): `pruneRange` with a cap of 50,000 in about 90 ms, a
  capped pass (50 statements of 1000, terms refilled each) in about 1.3 s, 35 ms at worst per statement; the plan
  walks `events_time` with a partial sort of ties only (`USE TEMP B-TREE FOR LAST TERM OF ORDER BY`), so no new
  index. Tests `[ATRP7]`, `[PTRC6]`, `[PTRT10]` to `[PTRT14]`, `[PTRE9]` to `[PTRE11]`.
- Export watermark and removal by hand: `planPrune` (the cut, the range, what the watermark holds back; nothing
  written) and `exportedUntil` (the end of the gapless union of the recorded export ranges from the oldest record,
  newest 10,000 export records read, an older one not seen so the cut stops there (fails closed); malformed or
  refused export records ignored; a failed read fails the run) in `platformTrailRetention.ts`;
  `prunePlatformTrail` takes `before`, `pruneOnlyExported` and `trigger`, refuses a cut later than
  `latestCutAllowed` (the retention, else 30 days), and records `trigger` (checked on read-back) and, with the
  watermark, `exportedUntil`. A second expiring key `trail-prune-run/<coreId>` (1 h, released at the end of the
  run) is taken by the pass (after its day key, which it gives back when the run key is held) and by
  `bin/admin.js audit prune` (run key only), so the two never run at once and a removal by hand never takes the
  pass's day; the run window holds a token and is released only while it is still the run's. `bin/admin.js`:
  `audit prune`, `--before`, `--dry-run`, `--yes`; `announceAct` split out of `recordAct` for a record written by
  the removal itself; `parseSince` (all `<when>` options of `audit`) strict (`parseIsoInstant`); the pass and the
  tool name the core `core.id ?? 'single'`. Classification row
  `audit.platformTrail.pruneOnlyExported` (public, core). Tests `[PTRC7]` to `[PTRC9]`, `[PTRT15]`, `[PTRT16]`,
  `[PTRW1]` to `[PTRW7]`, `[PTRP1]` to `[PTRP8]`, `[PTRE12]`.

### CMC retry loop handed over without overlap at a rolling restart

- The master gives the replacement of the worker that runs the loop the pid of that worker
  (`PRYV_CMC_LOOP_AFTER_PID`); `cmc/src/bootRetryLoop.ts` `predecessorGone` starts the retry loop, the member
  ledger pass and the deletion outbox pass once it ended (polled every 500 ms, at most 180 s), so a pending record is
  not sent by two workers. Test `[BRL11]`.

### CMC: one counterparty per slug

- New `cmc/src/counterpartyConflict.ts` `checkCounterpartyConflict`, called by `handleAccept` (after the
  self check, before any stream is provisioned) and `handleIncomingAccept` (after the grant check, before the
  relationship lookup): a verified counterparty whose slug is another exact identity's (a live relationship
  access of the account, any scope; the identity stamp of the scope's per-peer leaves; for a leaf made by an
  earlier release, the relationship records of the scope) is refused when its relationship is new in the
  scope. Exemption: same slug, existing access verified on the same endpoint. New error ids
  `COUNTERPARTY_IDENTITY_CONFLICT` (not retried) and `COUNTERPARTY_CONFLICT_CHECK_FAILED`.
- `anchorStreams.provisionAnchorStreams` takes `owner`: the per-peer leaves are created with
  `clientData.cmc = { kind: 'channel', counterparty }`, an existing unstamped one is stamped, and an existing
  one stamped with another identity refuses a new relationship (`conflict: true`, the race loser of two
  concurrent accepts). The collectors leaf (the lock) is now provisioned before the chat leaf. A stamp is
  taken over only when it names a spelling that vouched for the account (`vouchedFor`). A leaf that exists
  but does not read back, or whose read fails, gives `unverified` / `peerLeafFailed`: a new relationship
  stops with `COUNTERPARTY_CONFLICT_CHECK_FAILED` (no grant minted on the accepter side).
- `handleAccept` self check on the exact identity (was the slug); a slug-equal spelling of the account is
  refused by the new check (`own-identity`).
- `relationshipRecord`: `findRecord` passes over a record naming another exact identity, `namesCounterparty`
  compares exact identities. Tests `[SLGC1]` to `[SLGCX]`.

### Emails: the short verification code

- `business/src/emails/verificationCode.ts`: one row per (account, address) in the platform TTL store
  (`email-verify-code/<userId>/<keyed hash of the address>`, `{ codeHash, attempts, createdAt }`, expiry = the
  link's), `codeHash` an HMAC under the store-key secret; never on the container event. A try consumes the row
  before comparing (a try that finds it taken compares nothing, every compared try is counted), then reinstalls
  it with `setAccessStateIfAbsent`; a generation row (`email-verify-code-gen/...`, written before the code) makes a
  code replaced meanwhile dead rather than reinstalled. Daily failures per (account, address) in
  `email-verify-code-fails/...` (read-modify-write, compares serialised by the code row). `probeNothing` runs the
  same store round trips when no address was tried. No platform store, or the verification mail not live
  (`mintCodeForMail`): no code; the mailer, the creation mail and the welcome mail discard the code of a mail they
  did not send; discards after a success are best effort (`discardCodeQuietly`). `codeMaxAttempts` clamped to
  1..20, `codeFailuresPerDay` to 1..100. `MethodContext` drops a `code` query parameter from the audit.
- `MintedVerification` gains `code`; `addEmails` / `resendVerification` / `foundingVerifyLink` mint it,
  `verifyToken` / `removeEmails` / a failed delivery discard it; new `operations.verifyCode`.
  `challenge.generateCode(length)`. Tests `[VECD1-F]`, `[WVLC1-2]`, `[WEL08]`, `[VCU01]`.

### Emails: controlled-account creation and the email proof

- Verification mail sending moved to `api-server/src/methods/helpers/verificationMail.ts`
  (`createVerificationMailer`: `isLive`, `send` returning the number of mails that went out), shared by
  `account.update` and the controlled-account creation; same gates in the same order.
- `business/src/emails/operations.ts` `promoteToPrimaryIfNone` (platform-store lock `email-promote/<userId>`, state
  read again under it), called by `account.verifyEmail`.
- `provisionAccount` (`helpers/delegationAccounts.ts`) checks the address before the invitation token is claimed and
  returns `{ userId, emailStatus?, emailVerificationSent? }`; a pending address is recorded with `addEmails` (a
  failure rolls the account back). The delegation plugin carries `emailProof` in the payload and the two answer
  fields back (unknown values from a peer dropped); `mapCreateFailure` keeps the `emailVerificationRequired` refusal.
- `ProvisionResult.afterCommit` (proof consumption + seed, or the verification mail), called by
  `handleSystemCreateAccount` after the anchor is written, never on a roll-back; its failure is logged. The
  creation mail also takes a send slot keyed by the address alone (`reserveSendSlot('delegated-creation', email)`).
- `assertCreateAccountParams` (both entries): `email`, `emailProof`, `language` types and bounds.
- `mailing.ts` `mailLanguage`: the language passed to every transport is a language tag or the default.
  Tests `[DCEP1-16]` (`[DCEP13]` in `delegation-account-deletion.test.js`), `[DCEV1-4]`, `[DCEM1-4]`, `[MLNG1-2]`.

### rqlite engine: node-local single-row reads (`PlatformReadMode`)

- `getPlatformKv(key, read?)` and `getAccessState(key, read?)` take `'local'` or `'localHit'`: one attempt at
  `level=none&freshness=<localReadFreshnessMs>ms&freshness_strict`; a refused, unanswered or failed attempt,
  and (`localHit`) a row not found, fall back to the default-level read with its usual wait. Default calls are
  unchanged. Never for a read-modify-write. Used by `oauth2/src/introspection.ts` through `storage.getClient`,
  `getSessionIndex` (`localHit`) and `getRevokedAt` (`local`). rqlited answers a refused read with HTTP 200
  `{"results":[],"error":"stale read"}`.
- `freshness_strict` does not bound the age of the applied data while a node catches up (it passes as long as
  the node applies entries). So node-local reads are used only once `syncLocalReads()` saw the node in sync: a
  `strong` read answers the index of its Raft entry (`raft_index`), then the node's `/status?key=store` must show
  `fsm_index` at or past it (polled at 25 to 200 ms for 2 s at most; reads start the next check 1 s after one that
  did not pass, 60 s after one the node could not answer: 401 / 403, no `raft_index`, warned once) (`/readyz?sync` compares commit indexes only, so it passes before the entries are
  applied); any read or write without an answer or that cannot
  connect, a local attempt refused or unanswered, and `localSyncIdleMs` (5 s) without an answered exchange in
  this process clear that mark (per `DBrqlite` instance, so per process), and the next mode read starts a new
  check (not waited for: meanwhile mode reads go to the leader). A generation counter keeps a check answered
  before a clearing from setting the mark after it. Cost on a quiet follower: the first introspection after
  5 s idle pays one leader round trip, and its check one strong read (a Raft log
  entry, also on the leader's own core and on a single core) and a few reads of `/status`. Remaining gap: an outage this process did not notice, shorter than
  that idle bound. A lazy-expired row read node-locally is deleted only if the leader still holds the same
  value.
- New config key `storages.engines.rqlite.localReadFreshnessMs` (per-core, default 1000, whole ms, at most
  60000, 0 = off): default config, engine manifest, effective-config classification, the `bin/init.js`
  appendix, `INSTALL.md`.
- `routes/oauth2/perUserIssuer.ts` reads through `getUserCoreForRouting`, a miss confirmed by `getUserCore`.
- Tests `[RQLR1]` to `[RQLR9]`, `[RQLI1]` to `[RQLI4]` (new `local-reads-integration.test.js`, two real rqlited
  nodes), `[OXI09]`, `[OXI10]`, `[PUIR1]`.

### Platform backup: runtime DNS rows

- New `components/platform/src/dnsRecordRows.ts`: `exportDnsRecordRows` (the `dns-record/` rows as stored,
  `{ key, value }`, without the ACME challenge rows), `isDnsRecordEntry`, `importDnsRecordRows` (writes an absent
  row; a present one is kept, compared without the bare domain's `updatedAt`; a row `validateDnsRecord` refuses after
  `normalizeStoredRecord`, or a name an account holds, is skipped; `@` is written with the time of the restore).
  `BackupOrchestrator._backupPlatform` appends the rows to the platform data; `RestoreOrchestrator._readPlatform`
  sets them apart (`PlatformRead.dnsRecords`, emptied for an account restore) and `_writePlatform` writes them after
  the account rows (`_writeDnsRecords`), returned as `dnsRecords` and in the `restoreAllUsers` report. An older
  release reading such a backup counts the rows as unsupported keys and skips them. Tests `[DNSB]`, `[DNSBK1]` (both
  platform engines), `[BKDN1]`.

### CMC: counterparty writes limited to its own channel messages

- `hooks.ts` `counterpartyNotAuthorRefusal`, called first (after the personal-token pass) by
  `createEventUpdateGuardHook` and `createEventDeleteGuardHook` (so events.update, attachments added through it,
  events.delete and events.deleteAttachment): an access with role `counterparty` whose old event (or, on update,
  the new one) is a channel message (`CMC_CHANNEL_TYPES`, or a stream under `chats` / `collectors`) must be its
  author: `createdBy` base id (serial and caller id ignored) equal to the access's base id. New error id
  `CmcErrorIds.COUNTERPARTY_NOT_AUTHOR` (`cmc-counterparty-not-author`). The plugin never updates or deletes a
  peer's events (every delivery is a create), so no flow depends on it. Tests `[CPWR1]`, `[MSBAB]`, `[MSBAC]`.

### CMC group accounts: member attribution setting and pseudonym

- `business/src/cmcGroupSettings.ts`: the group setting as the account field `cmcGroup` (`effectiveGroupSettings`
  reads absent or `null` as `member`, an unknown stored value as `none`). `api-server/src/methods/accountGroupSettings.ts`, its schema and
  route; `AccessLogic.can` (personal only) and `audit/src/ApiMethods.ts` list both ids; `core-process.js` registers
  them for the in-process test core.
- `cmc/src/memberPseudonym.ts`: the modes, the pseudonym (HMAC-SHA256 under a per-group 32-byte key) and the key
  event `cmc-internal/pseudonym-key-cmc` at the fixed id `cmcpk_v1` in `:_cmc:_internal:members` (created at the
  first pseudonymous reply; a lost create race reads the winner's key).
- `createCounterpartyFromStampingHook` is async and takes `memberAttributionOf`, `mall` and `logger`; a member's
  chat create is stamped per the mode, an update keeps the stored `sentBy`. `isPseudonymSentBy`,
  `isForwardedSentBy`, `forwardedSentByOf` join `isStampIdentity`; `handleChat` forwards `forwardedSentByOf` of the
  stored value, and `deliverChatToPeer` takes either shape. `createChatServerOwnedFieldsHook` takes
  `acceptsPseudonymSentBy` (events.ts validates a sample against the type repository) and drops a peer's
  `{ pseudonym }` on an account holding a `member` access.
- The bundled catalogues are 1.6.0, the published catalogue; `scripts/event-types-pending.json` holds no
  `message/chat-cmc` entry.
- Read projection: `hooks.chatEventForReader(access, event)` (exported by the plugin) gives a counterparty reader
  the forwarded shape of a chat's `sentBy`; applied in `events.ts` (`checkIfAuthorized`, the history, and the
  `cmcChatResultForReader` step closing the create, update, delete and deleteAttachment chains) and in
  `eventsGetUtils.findEventsFromStore` (the per-store transform beside the shared-secret redaction).
- `memberAttributionOfValue` / `effectiveGroupSettings`: a present unknown value reads as `none`.
  `isGroupAccount` (receiving side) replaces the member-access check: a `member` access, the pseudonym key event, or
  a member ledger record. `handleChat` resends once without `sentBy` when the peer answers a `{ pseudonym }` with
  `400 invalid-parameters-format`. The plugin exports `memberPseudonym`.
- Tests: `memberRole.test.js` `[CMCMB-SENTBY]` (`SBPS1`-`SBPSD`), `cmc-group-accounts.test.js` `[CMCGA-SENTBY]`
  (`MSBA1`-`MSBAA`).

### CMC: counterparty identity bound to its endpoint

- `business/src/outbound/peerIdentity.ts` (new): `createPeerIdentityVerifier({ fetch, settings, now })`
  (local identity host, `cmc.trustedPeers` pin, else the claimed host's service information through
  `peerFetch`: two fixed well-known URLs, no credentials, 64 KiB, 5 s each, 8 s in all; template
  sanity, anchoring, endpoint equality), a per-process template cache (10 min, unreachable 60 s, 500
  hosts, re-read once on a mismatch against a template older than 60 s,
  `resetPeerIdentityCacheForTests`), `endpointIdentity`, `trustedPeersProblems` (boot check, called by
  `describeCmcConfig`, which now takes `cluster.allowInsecurePeerUrl`).
- `api-server/.../helpers/cmcCounterpartyVerifier.ts` (new): one verifier per process (local host from
  `selfIdentityHost`, config read per call), injected as `verifyCounterparty` into the dispatch, the retry
  loop and the member sweep, with `memberAccountOf` (`cmcMemberSweep.ts`: the account's id on this core,
  or "on another core" from the platform store).
- `cmc/src/counterpartyIdentity.ts` (new): runs the injected verifier (refused without one, unavailable
  when it throws), maps a verdict to the handler failure, reads a grant's recorded endpoint identity.
  `handleAccept` (offer provenance, claim via `counterpartyClaim`, verification before anything is made,
  `verifiedEndpoint` on the grant, member id confirmation), `handleIncomingAccept` (verification of
  `from`), `handleIncomingBackChannel` (endpoint check, recorded identity kept), `replacedGrants`
  (`replacedBy` / `newerGrantOf` restricted to the same endpoint; `endReplacedGrants` takes
  `keeperEndpoint`). `inferCounterparty` removed.
- `capability.mintCapability` requires `requesterIdentity` and always replaces the offer's identity
  fields; `capabilityMintHook` refuses a request when the identity lookup fails; `cmcSelfIdentityFor`
  throws instead of answering `'unknown'`.
- `hooks.createAccessInternalPermissionsGuardHook` on `accesses.create` / `accesses.update`; the internal
  write guard and the update guard refuse an offer stream for every token.
- Requester-side grant check: `counterpartyIdentity.createGrantConfirmer` (`GET <grant>/access-info`
  through `peerFetch`, role / counterparty / account compared), injected as `confirmGrant`
  (`cmcGrantConfirmer`, wired like `verifyCounterparty`); `handleIncomingAccept` runs it before the
  relationship lookup. Test seam `setGrantConfirmerForTests` (as `setVerifierForTests`, both active only
  under `NODE_ENV=test`).
- `peerIdentity`: a refused well-known URL falls through to the next; cache keyed by scheme and host,
  in-flight lookups shared; endpoints with a query or fragment refused; claimed strings in details cut at
  256 characters. `reviewConflict`: a membership whose id is not the reviewer's but whose name resolves to
  the reviewer is the reviewer's.
- Tests added with these: `[PIDVA]` (fall-through), `[PIDVF]` (cache key, shared lookup), `[CIAV3-4]`
  (grant check), `[RCON21]`, api-server `[CSPFE]` (subdomain-style platform, `x.D`, `D:443`), `[CSPFF]`
  (legacy back-channel stamped), `[CSPFG]` / `[CSPFH]` (a grant given to someone else: no relationship, no
  re-pairing; the account's own second accept still heals), `[CSPF2]` (offer stream write refused).
- Tests: `peerIdentity.test.js` (`[PIDV1-9]`, `[PIDVA-E]`); cmc unit `[CHID1-4]`, `[CIAV1-2]`, `[CBCE1-2]`,
  `[CRGE1]`, `[CMIN1-2]`, `[CSPFA]` (the cmc suites load a stub verifier from `test/_verifier.js`;
  `setVerifierForTests(null)` checks the fail-closed path); api-server `cmc-spoofed-peer.test.js`
  (`[CSPF1-9]`, `[CSPFB]`, `[CSPFD]`; remote platforms answered by the peer transport seam, no socket);
  `delegation-child.test.js` retry pass wires the verifier.

### Delegation: records read by status, pending invites bounded

- `components/delegation/src/store.ts`: reads take `status` / `relId` content conditions in the query
  (`listAnchorsStored` / `listMirrorsStored` options, `readAllStored` pages up to 20 pages and reports
  `truncated`); lookups by relationship id are single queries; lookups by name scan the stored form status by
  status, open the one record they return and throw 503 rather than answer "not found" from a cut read;
  `inviteExpiresAt` / `isExpiredInvite` / `sweepExpiredInvites` (deletion at the next write, at most 200).
- `DelegationError` moved to `components/delegation/src/delegationError.ts` (re-exported by `attach.ts`).
- `methods/helpers/delegationInvites.ts`: `delegationLimits(config)` (call-time read, defaults, clamp) and
  `buildSystemInviteDeps()`, the one builder of the invite handler's deps (same-core delivery and
  `POST /system/delegation/invite`).
- Account deletion: the guard reads active relationships by status; the teardown reads every record before it
  visits the first (`store.eachStoredRecord`): a release whose notice comes back from another core deletes records
  of the account during the walk, which shifted later pages.
- `delegationLimits` reads its defaults from the plugin constants; `describeDelegationLimits` reports malformed
  values, which refuse the start of the delegation methods. The setup gate of `createAccount` is also checked in
  `provisionAccount` (the creating core), and `mapCreateFailure` passes `forbidden` through.
  `seal-records` visits every record (it read the newest 1000 of each kind). Auto-deletion reads one active
  anchor.
- `business/src/admin/registrationGate.ts`: the setup predicate shared by `auth.register` and
  `delegations.createAccount`. `POST /system/delegation/create-account` error answers carry `data`.
- Tests: unit `[DRDS1-5]`, `[DRDS7]`, `[DEXP1-4]`, `[DEXP6]`, `[DEXP8]`, `[DCAP1-5]`, `[DCAP7]`,
  `[DCAP10-11]`, `[DCAP14]`, `[DCAL11-12]`, `[DLIM1]`; integration (both engines) `[ICAP1-3]` (an account holding
  more than 1000 pending invites), `[DRDS6]`, `[DRDS8-9]`, `[DEXP7]`, `[DCAP8-9]`, `[DCAP13]`, `[DCAL1-10]`, `[DCAL13]`.

### Tests (SQLite): user directories of deleted test accounts are removed

- `databaseFixture` user removal and `dynData` cleanup now remove the account's user directory on the
  SQLite engine (`test-helpers/src/removeTestUserDirectory.ts`), after closing this process's handles
  on the account and audit files (fixture ids are reused). `usersRepository.deleteOne` keeps its
  behaviour: the account deletion flow wipes the directory as a step of its own.
- The per-file integrity check, once it passed, removes the user directories the users index does
  not list (it reports any of them holding rows, so these hold none), except the platform trail and
  a directory changed in the last 10 s. Accounts deleted by a test with `usersRepository.deleteOne`
  or `deleteAll`, and those a suite leaves behind once a later reset wipes the index, no longer
  pile up.
- Before, these directories piled up (over 800 by the end of a SQLite api-server run), and the
  check opened the files of each one at every test file: a growing cost over the run. PostgreSQL
  runs are unchanged.

### Portal default version 0.6.0

- `business/src/admin/portalDefaults.ts` `PORTAL_VERSION` 0.6.0 (contract 1, unchanged); the three init-wizard
  profile snapshots follow.

## 2.0.0-rc.98 - 2026-12-03

### Accesses: `none` entries in checkApp and stream provisioning

- `methods/accesses.ts`: `checkPermissions` resolves a `none` entry before the `defaultName`
  requirement (name from the stream when it exists, no similar-name or account-field check);
  `ensurePermissionStream` and `accountFieldNameCollisionError` skip `none` entries.
- Tests: `accesses-none-permission.test.js` (`[NONE1-7]`, including an auth request with a `none`
  mask through checkApp, create and ACCEPTED).

### CMC: one source for the accepter's app-code

- `acceptOrchestration.requesterAppCodeFromOffer`: the app-code of an offer, `getAppCode` of its
  `originStreamId`, else `requesterMeta.appId`, else null. Used by `buildDataGrantPayload` (stamp and
  default name) and by `handleAccept` (the `requesterAppCode` delivered to the requester).
- `handleIncomingBackChannel` realigns a grant's `appCode` on the delivered one when the delivery is
  bound to its writer and the value is the app of the grant's own `scopeStreamId`.
- Tests: `[AOAC1-3]`, `[HAAC1]`, `[BCAC1-2]`, `[CNAC1]` (accept + back-channel with an `appId`
  differing from the scope's app: both sides carry the scope's app-code).

### Dependencies: `fast-xml-parser` advisory (S3 engine)

- `package-lock.json` only: `@aws-sdk/xml-builder` 3.972.29 to 3.972.43 (and `@smithy/types` 4.14.3 to
  4.20.0), pulled by `@aws-sdk/client-s3`. The new `xml-builder` parses XML itself and no longer depends on
  `fast-xml-parser`, which leaves the tree (it was 5.12.0, GHSA-7cfw-w2rf-f3jc, moderate, runtime).
  `npm audit --omit=dev` is now clean. The S3 client parses list, delete and error responses as before.

### OAuth tests: one scope stream per offer

- `oauth2-permission-merge.test.js` published its 17 offers on one scope stream, so each test's
  consent ended the previous test's grant asynchronously and `[PMRG2]`'s session count flaked: each
  offer now has its own scope stream, and the count is that of the test's own grant
  (`clientData.oauth.dataGrantId`). `[PMRG18]` covers two offers on one scope stream on purpose.
- `oauth2-e2e.test.js`: the all-or-nothing offer, the DPoP offers and the re-consent offers each get
  their own scope stream; `[OE21]` and `[OE26]` take the grant their session names, not the first
  one listed.
- The shared-scope warning (`routes/oauth2/grants.ts` `warnSharedOfferScope`) compares the new grant
  with the account's grants read before the consent, with the CMC rule's own selector
  (`relationshipGrantsOf`), so a replacement that already ran is still seen.

### CMC group accounts: member ledger lookup

- `memberLedger.findRecord`: a failed read of the pair's record by id is logged (debug) and tried once
  more before the ledger is scanned (warn when it failed twice). It was swallowed silently, so a
  transient SQLite error turned an idempotency check into a full scan unseen (an intermittent
  `[GA18]` failure under the full SQLite suite). Test `[MA37]`.

### Delegation: chain gate and marker credentials

- `methods/delegations.ts`: `CHAIN_REFUSED_METHODS` (one constant: `getToken`, `acceptAttach`, `createAccount`)
  and `refuseDelegatedSession` (after `requirePersonalAccess`, test `isGenuineLoginAccess`, any marker kind
  fails closed); new id `DelegationErrorIds.CHAIN_NOT_ALLOWED`. No peer protocol change: the gate runs on the
  core of the account the token acts as. `clientGate` throws at registration for a method id in neither
  `CHAIN_REFUSED_METHODS` nor `DELEGATED_SESSION_OPEN_METHODS`; a test pins the class of every registered
  `delegations.*` method.
- `commonFns.refuseReservedAppId` (in `auth.login`, `auth.ssoLogin`, `auth.register`): an app id starting with
  `delegation:` (`DELEGATE_APP_ID_PREFIX`, `isReservedAppId` in `components/delegation/src/constants.ts`, used by
  `patMint.delegateAppId`) is refused with `invalid-operation`, whatever `delegation:active` says.
- `methods/accesses.ts`: the delegation forge hooks of `accesses.create` / `accesses.update` are registered whatever
  `delegation:active` says (the other delegation hooks stay passthroughs when it is off).
- `methods/accesses.ts` `mayShowCredentials`: a plugin-owned marker access (`isPluginOwnedMarker`, now exported by
  the delegation component) shows its credentials to itself only. Tests that need a marker token read it from the
  storage layer.

### Tests: delegation and administrator erasure across two cores, upgrade check

- Tests: two-core suite `[2CD1]`-`[2CD3]` (a delegate token taken on the delegate's core for an account of the
  other core, kept while its session lives, a new one once it ended; the delegate's email change and password-reset
  request on the account's core; no administrator role for an account with a delegate, from either core) and
  `[2CE1]`-`[2CE3]` (`users:erase` asked on the wrong core answers `homeCoreUrl`; the strict guard refuses the
  erasure of a delegate whose controlled account's core does not answer, `data.unavailable`, and lets it pass once
  that core is back; an owner session of one core erases an account on its home core). The suite's cores now
  register the role and erasure methods, as `server.ts` does.
- `scripts/upgrade-check.mjs`: boots a previous release's `bin/master.js` on a fresh store (PostgreSQL or SQLite),
  writes accounts, a stream and an event, an app and a shared access, an administrator role, a platform setting and
  an erasure, then boots this checkout on the same store with the same configuration and reads each back.

### Tests: the per-file platform integrity hook gets 180 s

- `test-helpers` `helpers-base.ts`: the per-file integrity check hook timeout goes from 60 s to 180 s. On SQLite
  the check reads the files of every user directory the users index does not list (deleted test accounts keep
  theirs, about a thousand by the end of an api-server run); under load a check took over 60 s and stopped the run.

### Portal default version 0.5.0

- `business/src/admin/portalDefaults.ts` `PORTAL_VERSION` 0.5.0 (contract 1, unchanged); the three init-wizard
  profile snapshots follow.

## 2.0.0-rc.97 - 2026-12-02

### Dependencies: `ws` 8.23.1 and `node-forge` 1.4.4 (security advisories)

- `ws` 8.21.0 -> 8.23.1 (GHSA-37g9-w4hg-h9qr, high: memory exhaustion by unbounded automatic pong replies;
  reachable through the socket.io endpoint, also listed under `socket.io-adapter`, now 2.5.9) and `node-forge`
  1.4.3 -> 1.4.4 (GHSA-w73w-hhm4-q25p, low: multi-prime RSA private keys read as two-prime keys). Lock file only
  (`npm audit fix`, no breaking change); `npm audit --omit=dev` reports 0.

### Managed user storage: storage type, store, authorization, erasure step, backup sections

- **New storage type `managedStorage`** (interface version 1, `storages/interfaces/managedStorage/ManagedStorage.ts`,
  required export `createManagedDataStore`, declared by the `postgresql` and `sqlite` manifests; engine from
  `storages.managed.engine`, default the base engine). The store answers the `@pryv/datastore` contract plus the
  retention and backup methods (`retainUser`, `getRetained`, `listRetained`, `getRetainedStreams`,
  `getRetainedEvents`, `purgeUser`, `countUserData`, `exportUserStreams`, `exportUserEvents`, `importUserStreams`,
  `importUserEvents`; `listUserIdsWithData` for the orphan pass). Its `deleteUser` is a no-op and
  `getUserStorageInfos` answers `{}` (the managed data never counts in the account's storage report). Shared
  DataStore rules (v1 refusals of attachments and `series:*` types, the store root stored as a null parent):
  `storages/shared/managedStore.ts`.
- **Engines reuse the local code through factories, the local store's SQL unchanged.** PostgreSQL:
  `localUserEventsPG.ts` became `USER_EVENTS_IMPL` with a table set (`LOCAL_EVENT_TABLES`; the managed instance
  names `managed_events`, `managed_event_streams`, `managed_streams`), `StreamsPG` takes a table name,
  `createUserStreamsPG({ table, cacheStoreId })`; tables `managed_*` plus `managed_retained` created at boot
  (idempotent DDL under the schema advisory lock, no migration), in the engine database or in a database of its
  own (`storages.managed.postgresql`, `DatabasePG` option `withoutMainSchema`); the users-index guard is not
  installed on them. SQLite: `ManagedEventsStorage extends SqliteStorage` (own root, no users-directory init),
  `BaseStorageSQLite.openUserDb` seam used by `ManagedStreamsSQLite`, `retained.json` beside each account's file;
  the root is refused inside the users directory. The managed streams are read without the streams cache
  (`cacheStoreId: null`: the cross-process bust covers the `local` key only); `AccessLogic` reads the account's
  managed tree once per access object for its permission walks (`_managedParents`, same lifetime as the
  managed level cache: the object is dropped on any stream write of the account, in every process), a stream
  missing from it read on its own. **Core stamp:** `ManagedStorageOptions.coreId` (the boot passes `core.id`,
  `single` when unset): `initStorage` writes it on first use (PostgreSQL table `managed_meta`, insert-if-absent;
  SQLite `<root>/.core-id`, linked in place) and throws `coreStampMismatch`'s error on another core's id; a
  store built without it (tools, conformance) reads no stamp. SQLite `listRetained` leaves out (with a warning)
  a `retained.json` that does not read as a record; `getRetained` of that id throws.
- **Mall.** `_managed` in `BUILT_IN_STORE_IDS`, registered with `includeInStarPermission: false` when
  `managedStorage.active`; `parseStoreIdAndStoreItemId(':local::_managed:x')` routes to the store (as
  `canonicalStreamId` does); the `:_managed:` pseudo-root is never listed among the other stores' roots;
  attachments refused before the event is written. `eventsGetUtils.ts` skips the store in an implicit query, beside
  `_audit`.
- **Authorization.** `business/src/accesses/managedStorePolicy.ts` (`isManagedStream`, `platformAccessRole`,
  `userPolicyLevel` with an injectable parent resolver, policy cache invalidated by revision) and `AccessLogic`
  (`_managedStoreLevel`, tested before the `isPersonal()` shortcut in every `can*`, the permission level, the
  whole-store read and the list helpers; per-access managed level cache keyed on the policy revision).
  `streams.update` / `streams.delete` now judge the requested canonical id rather than the in-store id the store
  answers (before, a personal token's check on a non-local stream judged the local stream of that name); stream
  create or move with `parentId: null` on a managed id judges `:_managed:`; `ensurePermissionStream` skips managed
  ids. Platform accesses: `business/src/accesses/platformAccess.ts` (marker, reserved `platform:` names, root row),
  hooks in `methods/accesses.ts` (forge refusal on create and update, lineage stamp, marker kept on update, name
  prefix, store-only permissions, hiding in list / getOne / update / delete / checkApp and in the notifications),
  `AccessLogic.canUpdateAccess` / `canDeleteAccess` refuse them to other accesses (the plugins' checks too); a child
  marker counts only on a `shared` access whose `createdBy` is its root. A managed stream withheld from an
  access that is no platform access (no level or `none`: `AccessLogic.isManagedStreamWithheld`) answers as an
  absent one in `events.get`, `events.create` / `update` (`normalizeStreamIdAndStreamIds`), `streams.get`
  parentId, `streams.create` / `update` parentId (absent or withheld, decided before the permission check) and
  `streams.update` / `delete`; other stores unchanged. Scoped notifications: `NotificationEngine` subscribers
  may carry `admit(payload)`, asked before delivering a change of the managed store (webhooks: the access as
  it is now, `Repository.accessLogicOf`; socket.io: the socket's access). `scopeQueryUtils.toStreamGroups`
  writes the expanded ids of a non-passthrough store back with their store prefix (the expansion answers in-store
  ids, a change signal the API's: such a scope never matched). `platformName` writes the prefix in
  lower case. Platform-config schema key
  `managedStorage.userAccess.permissions` (live, step-up, capability `managedStorage`); `managedStorage.active`
  YAML-only; capability `managedStorage` in `admin/capabilities.ts`; permissions in `admin/permissions.ts`
  (`managedStorage:write` and `:delete` step-up). Every new configuration key classified in
  `effectiveConfig/classification.ts`.
- **Routes and methods.** `routes/systemRoutes/managedStorage.ts` (`MANAGED_STORAGE_ACCOUNT_ROUTES`,
  `MANAGED_STORAGE_RETAINED_ROUTES`), handlers `routes/system-admin-managed-storage.ts`, methods
  `methods/systemManagedStorage.ts`, helpers `methods/helpers/managedStorageAccounts.ts` (root minted
  storage-direct, reindexed in the access index, idempotent under a concurrent insert; `RootNameTakenError`
  when an access that is no platform access holds the root's name, `reservedNameHolders` for the CLI) and
  `managedStorageRetained.ts` (an id that is a live account, or whose liveness cannot be read, is never retained
  data). Audit ids in `audit/src/apiMethods/managedStorage.ts`.
- **Erasure step `retainManagedData`** (`business/src/auth/deletion.ts`, after `deleteAuditData`, before
  `dropHFDataAgain`, so that no access of the account can still write to the store; logic
  `business/src/managedStorage/retention.ts` `settleManagedData`, idempotent on a resumed erasure with the
  erasure's start as `deletedAt`). The step does nothing when the store is not mounted. Erasure ledger
  `managedData` field written without a `ROW_VERSION` bump (readers keep unknown fields). Boot check
  `checkManagedStorageRetention` (`config/plugins/config-validation.js`).
- **Retention and orphan passes** in `api-server/src/methods/helpers/autoDeletionSweep.ts`, after the ledger
  retention pass, in the sweep's worker and in `runMaintenance`: `purgeExpiredManagedData`
  (`managedStorage.retentionDays`) and the orphan adoption pass (an id with managed rows, not live on this core,
  not retained and with no erasure in progress is adopted on its second sighting by the process; liveness read
  once per pass, a failed read ends it; an id with deletion records only is cleaned without a record).
- **Backup and restore.** Optional, feature-detected methods on the backup writer and reader (no interface bump;
  `validate*` unchanged): user writer `writeManagedStreams` / `writeManagedEvents`, writer
  `writeManagedRetainedData` / `writeManagedRetainedRecords`, readers `readManagedStreams` / `readManagedEvents` /
  `readManagedRetained`. Layout `users/<id>/managed-streams.*`, `users/<id>/managed-events/`,
  `managed-retained/records.*`, `managed-retained/users/<id>/`. `retainUser` stamps `retainedAt` so incremental
  runs pick up data retained since the previous whole-core run. The retained section's restore skips an id the
  core holds managed data for (a record, or rows without one) whatever `overwrite` says; it only clears an id
  holding deletion records alone. `restoreReadme.ts` gains a "Managed store"
  section. `just test-backup-roundtrip` seeds a root and a child through the route, managed streams and events and
  a retained account, and compares them (`platformAccesses` pseudo-stat).
- **Integrity.** `IntegrityCheck.checkUser` adds `managedEvents` when the store is mounted (rows converted with
  `convertEventFromStore('_managed', ...)`); a retained id gets a managed-only check (`checkRetained`).
- **Tests.** `[MGEP*]` / `[MGES*]` engine and conformance (`[MGEP23]` / `[MGES26]` core stamp, `[MGES25]`
  unreadable record), `[MGM1-11]` mall, `[MSP*]` policy, `[MSA*]` AccessLogic, `[MGU1-13]` personal-token API
  matrix (`[MGU11]` withheld as absent, `[MGU12]` one tree read per walk, `[MGU13]` scoped webhook after the
  policy narrows), `[MGR1-5]` `[MGC1-4]` `[MGV1-8]` `[MGS1-7]` `[MGI1]` platform accesses and routes,
  `[MGD1-11]` `[MGN1-9]` `[MGW1-3]` `[MGK1]` retention, `[MGB1-11]` backup, `[SNED8-9]` notification admission. The api-server test helpers turn
  the store on (`PRYV_TEST_MANAGED_STORAGE=0` opts out); `just clean-test-data` removes `var-pryv/managed-users`.

### Auth-request consent check: canonical ids, storage read

- `api-server/src/routes/reg/consentCheck.ts` maps both the granted permissions and the consent form to canonical
  stream ids (`storeDataUtils.canonicalStreamId`, annotations kept) before `checkConsentGrant`. `permissionKey` in
  `permissionSet.ts` is unchanged (it also serves the OAuth2 paths).
- `api-server/src/routes/reg/accessLoader.ts` `loadLocalAccess` sets `bypassAccessCache` on its `MethodContext`, as
  the OAuth2 and webhook-scope loaders do; the fresh read also refreshes the cache entry. The remote arm still goes
  through `access-info` on the account's core, which serves its cache.

### Administration follow-ups (second pack): sweep guards, invitation rules, gate step-up record, CMC scope test

- `api-server/src/methods/helpers/autoDeletionSweep.ts` `checkErasable`: `runDeletionGuards(..., { failClosed: true,
  strict: true })`. The reason is `guard-unavailable` only when every objection says nothing but `unavailable` /
  `uncheckedRelationships` / `guard` (`undecidedOnly`), else `deletion-guard`. Tests `[ADSW29]`, `[ADSW30]`.
- `api-server/src/methods/helpers/invitationRules.ts` (new): `MAX_INVITATION_ROWS`, `MAX_DESCRIPTION_LENGTH`,
  `hasControlCharacter`, `isValidInvitationDescription`, `invitationsLimitError`, moved out of `systemAdminOps.ts`
  (which re-exports `MAX_INVITATION_ROWS`) and used by `routes/reg/legacy.ts` too. Test `[ADIV2]`.
- `systemAdminOauth.ts` `system.publishers.list`: `result.total`. Test `[ADMO3]` extended.
- `middleware/src/adminAuth.ts`: new option `onStepUpRefused(req, subject)`, awaited before the 403 (a throw is
  ignored); the session subject is built once for both paths. `routes/system.ts` wires it to `recordAdminAct` on a
  copy of the request context, with the route table's method id, outcome `error`, target `{ stepUp: true }`. Test
  `[SYAU23]` (`system.roles.set`, `system.users.delete`).
- Tests `[CNRE5]`, `[CNRE6]` (`cmc-ns.test.js`): a notification scope (`prepareWebhookScopes`, the step webhooks and
  socket.io scopes share) on a removed `:_cmc:inbox` is prepared and the inbox recreated; during an erasure it is
  refused and nothing is recreated.
- `bin/check-config.js`: the hosted-site name note. Test `[CKPS4]`.

### Administration audit follow-ups: trail-read window, delegation log lines, tests

- `api-server/src/methods/systemAdminAudit.ts` `recordTrailRead`: the window row is still reserved first (one record
  under concurrent reads), and is deleted (`deleteAccessState`) when the record is not written, whether a step
  throws or `recordAdminAct` reports a failure; a failed release is logged. The record's query no longer carries the
  time range (the `range` argument is gone). `methods/helpers/adminAudit.ts` `recordAdminAct` now resolves `true`
  once the record is handed to the audit, `false` when audit is off or the write failed (still logged, never
  thrown); existing callers ignore it. Test `[SYAU22]` (a platform trail refusing the trail-read record once).
- Delegation log lines (`methods/delegations.ts` `logThrown`, `methods/helpers/delegationAccounts.ts` `logFailure`):
  a fixed description of the step and the error's `name`, `code` and `cause.code` (short identifiers only), never
  its message, which may quote a request body with the new account's password or a token. Shared helper
  `methods/helpers/errorSummary.ts` (`errorSummary`, `logErrorSummary`, `logThrown`); `helpers/urlCredentials.ts`
  (`withoutUrlCredentials`) is removed with its tests `[DLOG1-2]`. Tests `[DLOG3-5]`.
- Test `[SYPM9]`: a `POST /system/create-user` the gate refuses (no credential, so no administrator subject) goes
  through the real app and its error log line carries no `username` from the body (the path rule of
  `middleware/errors.ts`).
- Test code: the certificate renewal test of `system-admin-audit.test.js` is now `[SYAU21]` (it shared `[SYAU20]`
  with the trail-read test).

### CMC revoke: one predicate for the app-token leave

- `cmc/src/handleRevoke.ts` exports `mayRevokeRelationship(writer, target)`: `writerCanDeleteAccess`, or an app writer
  (`isApp()`) with `canUpdateEventsOnStream(scopeOfAccess(target))` on a `counterparty` target. Used by the
  events.create revoke gate and by `handleRevoke` (live writer and the replay judge, whose permissions are loaded).

### CMC member chat reply: where it is decided

- `createCounterpartyFeatureGateHook({ errors, registry, mall })`: a membership's chat create is admitted on a
  patient chat stream (`memberChatRefusal`: one stream, `parseChatStreamId`, not its own slug, not a membership's,
  `canUpdateEventsOnStream`), then takes a token of the new `chat` budget of `memberMintRegistry` (keys
  `cmc-member-chat/<membership>`, limits from `cmc:memberAccess:chatBurst` / `chatRatePerMinute`). New
  `createChatServerOwnedFieldsHook({ mall })`, wired before `validateEventContentAndCoerce` on `events.create`, so a
  malformed `sentBy` is dropped before the published chat schema could refuse it, and a peer's `sentBy` naming the
  receiving account or one of its members (a `member` access with that identity) is dropped too. The from-stamping hook stamps
  `sentBy` for a member; `CHAT_SERVER_OWNED_FIELDS` joins `preserveServerOwnedContent`; `isPeerDeliveredEvent`
  takes the event type (a member's chat is a local trigger); `handleChat` forwards a stamp-shaped `sentBy` through
  `deliverChatToPeer`. The delete guard refuses a membership on a chat event.

### CMC relationship record: where it is written

- New module `cmc/src/relationshipRecord.ts`: `recordIdOf` (a derived event id, `cmcrl_` + 32 hex of the SHA-256 of
  scope, username and host slug, with `_1` to `_3` past an id the owner deleted, which keeps its id), `findRecord`
  (one read by id per suffix), `recordAccept`, `recordEnd`, `endRecord`. Writes go through the mall with
  `createdBy` / `modifiedBy` `system`, versioning on, best-effort (a failure is a warn). `handleIncomingAccept`
  records after the mint or heal (skipped for the `unknown` scope fallback); `handleRevoke`, `handleIncomingRevoke`
  and `accessesDeleteHook` end it after the delete, requester side only (the relationship access carries the
  `capabilityId` key); an end older than the record's `acceptedAt` is skipped. `resolveMintTarget` marks a live
  record `ended` / `unknown` when no relationship matches (the patient username compared lowercased, as the
  record keys it; `endRecord` leaves a record naming another counterparty as it is). `endedAt` is read by each
  caller right after its delete and passed in. `consent/relationship-cmc` joins `ALL_EVENT_TYPES`
  (`EVENT_TYPES_RECORD`), the server-only create guard and the owner-only update / delete guards; the dispatch
  skips it (`server-record`); `preserveServerOwnedContent` keeps it whole.

## 2.0.0-rc.96 - 2026-12-01

### CMC revoke: one permission rule at write, at dispatch and on replay

- `cmc/src/handleRevoke.ts` exports `relationshipAccessById` (the target a revoke names) and `writerCanDeleteAccess`
  (`AccessLogic.canDeleteAccess`, failing closed), used by the handler and by the new events.create hook
  `createCmcRevokeAccessGateHook` (`cmcAcceptAccessGate.ts`, wired after the accept gate). Without a live
  `triggerAccess` (a retry replay) the handler builds an `AccessLogic` from the account's live access named by the
  trigger's `createdBy`, its permissions loaded (`deps.accessLogicFor` overrides it in unit tests); no writer, an
  expired writer or a load that fails means refused. Before, an absent `triggerAccess` skipped the check.
  `cmc-revoke-forbidden` joins `NON_RETRYABLE_REASONS`. The gate judges a capability writer like any other (no
  protocol flow has one write a revoke).

### Access creation: capability check for stream levels

- `AccessLogic.canManageAsChild` judges each stream entry of a candidate child with `levelCapabilityExcess` (the
  capability table of `permissionSet.ts`) instead of the level rank plus a blanket refusal of `create-only` parents.
  Same verdicts for `read`, `contribute` and `manage` parents; a `create-only` parent now accepts `create-only` and
  `none` children. An unknown level is refused. `cmc/src/handleMemberAccess.ts` `defaultMemberPermissions` derives
  the default member child from the offer the same way.

### Security hardening: restore refuses item keys that are not column names (PostgreSQL)

- On PostgreSQL the restore path built the column list of each INSERT from the keys of the backup's items
  (`BaseStoragePG.insertMany`, behind `importAll` of streams, accesses, profile and webhooks, and
  `storageLayer.events.importAll`), so a crafted backup could put its own SQL in the statement. A key is now checked
  before it reaches the SQL text (`storages/engines/postgresql/src/columnNames.ts`, `checkedColumn`: the column it
  maps to must be a plain lowercase snake_case identifier, as every column of the schema is). Anything else is
  refused with an error that names the key (cut at 40 characters, code `invalid-column-name`), and since the whole
  batch is built before the first write, nothing of a refused import is written. Valid backups import as before.
  The same check guards the other inserts built from object keys: `insertOne` (base and webhooks), event creation
  and event history rows (`localUserEventsPG`). The SQLite engine binds a fixed column list on these paths (the item
  goes in a JSON column, events through a fixed mapping) and needed no change. Tests `[PGCG1-3]` (unit) and
  `[RCG1-7]` (both engines: a crafted key on every restored collection, the truncated name, a normal round trip).

### OAuth review separation of duties: where the check is made

- `api-server/src/methods/helpers/reviewConflict.ts`: `reviewConflictOf(subject, ownerUserId)` answers `clear`,
  `conflict` (with its reason), `elsewhere` (421) or `unavailable` (503). Only an administrator session is checked
  (one without an account is never cleared). Same account id: conflict on every core. Owner of this core: its
  delegation records as stored (`listAnchorsStored`, nothing opened nor written), an `active` one whose
  `delegate.userId` is the administrator's; a record without `userId` is matched through the username resolved on
  this core, and counts as `delegation-unverified` when neither that name nor the administrator resolves here; a
  read returning the store's limit (1000 records) counts as `delegation-unverified`. Owner of another core:
  `elsewhere`, whatever the administrator's own records say (the delegate's side of a relationship grants nothing
  and is not read). A lookup that throws is logged and gives `unavailable`. Called by `systemAdminOauth.ts`
  `clientAct` (every act but `suspend`; a developer's client without `owner.userId` is refused to a session) and
  `system.publishers.set`, after the region check (a row out of reach still answers 404). The 421 of the
  submission routes and of this check share one builder (`ownerNotHere`). The platform trail records a refusal as
  other refused acts (who tried, the target, the error id); it keeps no error message, so the target carries
  `conflict`: the reason, `elsewhere` (421) or `unavailable` (503). Tests `[RCON1-9]`
  (unit), `[ASEP1-6]` (both engines: a stale or deleted delegate-side record still refused, HTTP fail-closed,
  trail records of the 403, 421 and 503), and `[2C83]` on two cores (the reviewer of the other core gets 421 on its
  own core; attached as a delegate across cores, 403 on the owner's core, also after dropping its own record of
  the relationship, whose delegate token keeps working; detached, it reviews again).
- Test harness: the child cores of the two-core suite (`test/helpers/core-process.js`) register the
  `delegations.*` methods, as `server.ts` does.

### Account erasure by an administrator session: one more entry point to the shared erasure

- `api-server/src/methods/systemAdminErasure.ts` registers `system.users.erase` on the system API: `auditAs`, a
  request check (parameters, `user-account.delete`, the session's second factor, the home core through
  `platform.getUserCore`), then `Deletion.validateUserExists` and `validateUserFilepaths`, an account check
  (`userId` match, an active role row needs `roles:grant` or the key, a dry run reads the erasure record younger
  than `STALE_ERASURE_MS`, then `runDeletionGuards(..., { failClosed: true, strict: true })`: any objection
  refuses), every step of `Deletion.erasureSteps()` (teardown included; each skipped on a dry run, otherwise
  unchanged: same maintenance scope wrapper), the answer (adds `result.rolesRevoked` to the record),
  `inActorTrail()`. No erasure code is duplicated; `deletion.ts` is unchanged.
- The second factor is checked by the method, not by the gate's `STEP_UP_PERMISSIONS`, so that its refusal reaches
  the platform trail with its subject and target (the gate's refusals carry no method id and are not recorded).
  `stepUpMissing` fails closed: only the admin key skips it; a session without its row, or any other or missing
  subject, is refused.
- `business/src/auth/deletionTeardown.ts`: a deletion guard now gets `(account, { strict })`;
  `runDeletionGuards` takes `strict` (default false) and passes it. The delegation guard, when strict, objects
  (`unavailable: true`, `uncheckedRelationships`: relationship ids) for an active relationship whose controlled
  account it could not check (another core unreachable, a non-OK or malformed answer, no control endpoint);
  without `strict`, as before (`DELETE /users/:username`, the auto-deletion sweep). A fail-closed objection no
  longer carries the error text (logged only).
- Route table: new area list `routes/systemRoutes/accountErasure.ts` (one entry, not break-glass), served by
  `routes/system-admin-erasure.ts`; audit ids in `audit/src/apiMethods/adminErasure.ts` (recorded, without a user).
- `business/src/admin/permissions.ts`: `users:erase` in `PERMISSIONS` and `OWNER_ONLY_PERMISSIONS` (the `owner`
  bundle is the whole catalogue), not in `PLATFORM_ONLY_WRITES` nor `STEP_UP_PERMISSIONS`.
- Tests `[ADER1-21]` (both engines; `[ADER10]`, every DELETE / DROP of the route's erasure issued in the
  maintenance scope, PostgreSQL only; `[ADER20]` the strict delegation guard against a controlled account's core
  that does not answer, and the lenient check kept for the other paths), `[ADRO21]`.

### Developer API: a delegate publishing for a group account, pinned end to end

- Security hardening, delegation error answers: a delegation call whose peer or same-core step throws no longer
  answers the thrown message in `data.cause` (it could quote an endpoint with its token, a password, or an
  internal storage or session error): `getToken` (`503 delegation-delivery-failed`, the control call),
  `requestAttach` (`503`, the invite delivery), `acceptAttach` (`503`, the controlled-side call),
  `createAccount` (`502 delegation-creation-failed`, the call to the target core) and the target core's
  provisioning (`502`, `handleSystemCreateAccount` and `provisionAccount`). The api-server logs the detail instead,
  every URL's user-info removed (`methods/helpers/urlCredentials.ts` `withoutUrlCredentials`; the peer callers of
  `methods/delegations.ts` through `logThrown`, the provisioning through the new optional `logFailure` dep). No
  path known today puts a credential in such a message on the supported Node version (the cross-core transports
  return their HTTP failures as values, `new URL` no longer quotes its input); the same-core paths forwarded raw
  storage errors. Tests `[DPTC1-5]` (delegation, each failing on the previous code), `[DLOG1-2]` (api-server unit).
- `api-server/test/oauth-apps-delegate.test.js` `[ODLG1-7]` (both engines), no behaviour change: the
  `delegations.getToken` answer (`{ token, apiEndpoint }`, the endpoint's user-info being the same token, a second
  call answering the same token, 404 for an unknown relationship); `access-info` of the delegate token (`type:
  personal`, `delegation { isDelegatedAccess, controlledUsername, delegate { username, hostSlug } }`,
  `clientData.delegation.relId`) and `delegations/delegates` read with it; the terms accepted by the delegate (event
  `by` and publisher row `delegate:<relId>`, trail stamp); create, app stream, draft and submit by
  the delegate (`owner.userId` the group account, `registeredBy`, `pending.by` and `statusLog` `delegate:<relId>`,
  trail stamps on `oauthApps.create` / `oauthApps.submit`); an app token the delegate grants answered 403; a member
  accepted and its membership ended (`consent/revoke-cmc`) with the delegate token; after the detach the token is
  refused and `getToken` answers 404 on the same core (the mirror is dropped; 410 when the mirror outlived the detach).
- `docs/oauth2.md` § 3e: "Acting for a publisher account as its delegate" (the two delegation routes, what the token
  is, never logged out by one client, the `access-info` shape to check, the errors).

### Test coverage: administrator OAuth review across cores, focused runs, component runner

- `[2C82]` (two-core suite) asserts the platform trail of the core that is not the owner's home core: each refused
  submission read (421 `not-home-core`) is one `audit-log/pryv-api-error` record of
  `system.oauthClients.getSubmission` with the administrator and `target { clientId, draftEventId }`, never the
  draft's content; a session whose grant does not reach that core is refused by the `/system` gate and leaves no
  record; the 421 body never names the home core (id, URL, hosting). The calls go through `node:http`: Node's
  `fetch` sends a request answered 421 a second time (two records). The test child core
  (`test/helpers/core-process.js`) takes `AUDIT_ACTIVE=1` to keep its audit (off by default, syslog off) and
  registers the trail read method; core B of the suite runs with it.
- `[2C84]`: `POST /oauth2/clients/validation` answers at the account's own host (`<username>.<domain>`) as at the
  core's root, the address the account app reads it from.
- `[OAPP]` registers the administration methods in its `before`, so `[OAPP1]` / `[OAPP2]` (the public portal
  settings) pass in a focused `--grep OAPP` run.
- `scripts/components-run`: a `COMPONENT` the run does not have fails with exit 1 instead of running nothing and
  exiting 0; a base storage engine left out by `STORAGE_ENGINE` names the recipe to use (`just test storages:sqlite`
  says `just test-sqlite storages:sqlite`).

### Trail reads recorded, erasure ledger key in the bundle, platform-config checks, reserved trail id, breach-scope trail section, SMTP timeouts

- `api-server/src/methods/systemAdminAudit.ts`: before reading, `recordTrailRead` reserves the window in the
  platform's expiring state (`setAccessStateIfAbsent('admin-trail-read/<coreId>/<digest>', ..., now + 1 h)`, digest
  = HMAC under the ledger key of the reader (`session:<hashed token>`, `setup:...`, `key`, `peer`) and the four
  filters, SHA-256 without a key), then writes the record through `recordAdminAct` on a copy of the call's context
  (`auditAs('subject')` with the method's own id for the grant, `originalQuery` replaced by the scrubbed filters):
  the call itself stays unrecorded. `audit/src/apiMethods/adminAudit.ts`: `system.audit.read` in `all` and
  `withoutUser`. Best-effort (a failure is logged, the read answers). Test `[SYAU20]`; `[AUG8]` lists the id as
  `other` on purpose (the account app's method-class fixture may want the same line).
- Bundle v5 (`business/src/bootstrap/Bundle.ts`, `BUNDLE_VERSION` 5): optional
  `platformSecrets.accountErasure.ledger.hmacKey`, validated when present. `resolveContext` reads it when it is a
  valid key (`explicitKeyBytes`, trimmed), `cliOps.newCore` (`secrets.ledgerHmacKey`) puts it in the bundle,
  `applyBundle` writes `accountErasure.ledger.hmacKey` into the joiner's bootstrap config (an operator override of
  it is reported like the other bundle keys). `bin/init.js`: `config.accountErasure.ledger.hmacKey = genSecret(32)`
  on single and new-platform runs (a join run writes nothing), its own section "Erasure ledger key", named in the
  generated-secrets summary; the appendix comment says it is written above. Tests `[BV51]`, `[BV52]`, `[BRCX8]`,
  `[BV41]` (cliOps), `[BV53]` (applyBundle), `[INWZE]`; `[INWZC]` and the init snapshots follow.
- `errors/src/errorHandling.ts`: `summarizeBody` leaves `username` out when `adminRequest`;
  `api-server/src/middleware/errors.ts` sets `adminRequest` also from the path (`isAdministrationPath`:
  `/system/`, `/reg/admin/`, `/admin/`, on `originalUrl` or `url`). Tests `[UNKR5]`, `[AELP1]`.
- `business/src/platformConfig/schema.ts`: the three `oauth.clientRegistration.levels.<level>.scopeTemplate` keys
  get a `localCheck` that asks the checker `oauth2/src/clientValidation.ts` installs when it loads
  (`setScopeTemplateChecker(scopeTemplateProblem)`; new export: the level's template parsed by the installed
  grammar, as `checkClientRegistrationAtBoot` does). No checker (a process that never loads oauth2: the
  command-line tools) or no extension installed: the check answers null. The boot step loads the
  store before the OAuth routes install the extension: `platformConfig/boot.ts` `reloadLoadedScope(config,
  logger)` (new; a no-op in a process that never loaded the scope, errors logged) is called by
  `api-server/src/routes/oauth2.ts` right after `registerRoutes` when an extension is installed. Test `[SYPC19]`.
- `business/src/platformConfig/index.ts` `parseRow`: `updatedBy` goes through `parseUpdatedBy` (a known `kind`, a
  non-empty `coreId` and optional `userId` of at most 200 characters, other fields dropped), else
  `{ kind: 'cli', coreId: 'unknown' }`. Test `[PLATCFG14]` (rqlite and PostgreSQL platform engines).
- `platform/src/Platform.ts`: `INTERNAL_ACCOUNT_IDS` (`platform-trail`) joins `isUsernameInReservedList` (new
  names: registration, rename, delegation accounts); not `isUsernameRoutingReserved` (the restore and boot paths).
  Test `[PLRR3]`.
- `api-server/src/methods/systemAdminAudit.ts`: `TrailQuery.namedUnderOtherKey` (a key id; tools only, not a
  route parameter) matches records whose target holds `usernameHash` or `delegateUsernameHash` with another
  `hashKeyId`. `bin/breach-scope.js` reads them in a third pass and reports their count; records carry `as`
  (`delegate` when every target field naming the account is a `delegate*` field); `subject.userId` is null unless
  `--with-admin-ids`. `audit/src/breachScopeReport.ts`: `PlatformTrailSection` gains `administratorIds`,
  `otherKeyRecords` and `as`; the Markdown table gains an "account named as" column. Test `[BRSC9]`.
- `mail/src/emailTemplatesDelivery.ts`: the transport config handed to `email-templates` gets `connectionTimeout`,
  `greetingTimeout` and `socketTimeout` of `_internal.smtpTimeoutMs` (30 s) where `services.email.smtp` sets no
  number (a transport object is passed as is; the configuration object is not changed). Test `[MADP13]` (a TCP
  server that never greets).

### OAuth review list: filters counted after the region rule

- `methods/systemAdminOauth.ts` `system.oauthClients.list`: reads every client row in one query
  (`oauth2/src/storage.ts` `listClients`: `listPlatformKvEntries('oauth-client/')`, parsed, sorted by id as
  `listClientIds`; an unparsable value is skipped) instead of one read per id, and each owner's publisher row once
  per call (a memo in front of `getPublisher`). It applies the region rule (`coversRegions` over the caller's grants
  holding `oauthClients:read`) first, then the filters (`origin`, `status`, `pending`, `owner`, `region`, then
  `queue` / `level`, which need the row's review), counts the kept rows in `total` and answers the page `skip` /
  `limit` of them. The review of a row is resolved only when a filter needs it or the row is answered. The `region`
  and `owner` grammars are the row grammars of `oauth2/src/clientValidation.ts` (`REGION_KEY_RE`, now exported;
  `publisherIdProblem`). Tests `[ADMO4]` (filters, paging, regional reviewers at one and two regions get the same
  answers as for rows that do not exist), `[ADMO5]` (a metadata-document client listed, read, suspended and resumed
  by its `url~` key; its URL and malformed keys `404`).
- `methods/oauthApps.ts`: `recordAgreement` takes the actor tag of `oauth2/src/developer/apps.ts` (`actorTag`) for
  a delegate. Test `[OAPT3]` (also: after a detach, the account's deleted control access and delegate token keep
  the relationship id and the delegate's name, so the account still maps the id to its delegate); `[OAPP6]` asserts
  `by: 'owner'`.

### Administration routes follow-ups

- `api-server/src/methods/system.ts`: `system.extIdRelease` and `system.autoDeletion.reset` answer a remote outcome
  through `remoteAnswer()`: an `AdminSession` subject gets `invalid-operation` with `data.homeCoreUrl`, any other
  subject keeps `result.redirect` (the route's 307). The external-id 404 sets `data.id` (`unknown-external-id`) on
  the factory's `unknownResource` error, also in `auth.extIdCores` (`methods/externalIds.ts`). Tests `[ADCLM2]`,
  `[XIDAR4]`, `[XIDAR7]`, `[XIDLU1]`.
- `api-server/src/routes/system.ts`: force-renew refusals go through `next(errors.invalidOperation(...))` /
  `next(errors.invalidParametersFormat(...))`: the error middleware records the refusal (one record, the target set
  by `setAdminAct` kept). The mail-template comment now says what the PUT parses (JSON `{ pug }` only). Test
  `[SYAU20]`.
- `api-server/src/methods/systemAdminOps.ts`: `MAX_INVITATION_ROWS` (10 000) read before a creation (two creations at
  once may both pass); `hasControlCharacter()` on the description. Tests `[SYOP3]`, `[SYOP20]`, and `[SYOP21]` (a
  400 of the operations methods is recorded in the platform trail, without the refused value).
- `business/src/hostedSites.ts`: `forwardQuery` (boolean, proxy sites only, kept on the parsed site only when set);
  `hostedSitesIngress.ts` drops the search when it is `false`. Classified `public`, scope `platform`
  (`effectiveConfig/classification.ts`) and YAML-only per core (`platformConfig/schema.ts`), like `hsts`.
  `bin/init.js` writes it for the Pages portal entry (init snapshots updated). Tests `[HSCQ1]`, `[HSFQ1]`, `[INWPG]`,
  `[INWPI]`. `Referer` was already outside `FORWARDED_REQUEST_HEADERS`; `[HSFQ1]` asserts it.

### CMC reserved streams named by an event: recreated when found missing

- The reserved-parent recovery (`cmc/src/reservedParents.ts`) also holds where an event names a reserved stream
  itself (e.g. `:_cmc:inbox`): `events.create` / `events.update` (`normalizeStreamIdAndStreamIds`) and `events.get`
  and notification scopes (`eventsGetUtils.streamQueryCheckPermissionsAndReplaceStars`) recreate the tree once per
  request (`reservedStreamRecovery`, local store only) and look the stream up again before answering
  `unknown-referenced-resource` (`data.streamIds` / `data.streams`); nothing more is read while every stream is
  found. These request-time recreations (and the `streams.create` one) never run for an account that is gone or
  being erased: `cmcMall.ts` `cmcReservedRecoveryDeps` passes `accountActive` (users index entry present, no
  erasure record), read only on a miss. Tests `[CMRP8-10]`, `[CNRE1-4]` (both engines), `[EGS3]`.
- `test/maintenance-scope.test.js` `[MNSC4]`: the failure message names the statements issued outside the
  maintenance scope (tells an erasure statement from other traffic of the process).

### Portal default version 0.4.0

- `business/src/admin/portalDefaults.ts` `PORTAL_VERSION` 0.4.0 (contract 1, unchanged); the three init-wizard
  profile snapshots follow.

## 2.0.0-rc.95 - 2026-12-01

### Event-types drift guard: pending fields

- `lint-event-types` compares the vendored catalogue with the published one, which does not carry the
  account-transfer fields the vendored copies still describe. The guard now reads `scripts/event-types-pending.json`:
  exact replacements (a value or a removal) applied to both vendored copies before comparing. It lists the 7
  transfer-only differences in `audit-log/account` and `audit-log/account-auto-deletion`; any other drift is still
  reported. When the full catalogue is published, the guard reports drift again: delete the file then.

### Security fixes

- `routes/system-setup.ts` `verifyPersonal` (the one check behind every administrator route that takes a personal
  token: session create, renew, step-up, role claim, first administrator) also requires
  `delegation.isGenuineLoginAccess`: a personal access carrying a `clientData.delegation` marker is refused with the
  same 404. Tests `[ADDG1-4]` (each fails without the check).
- Delegate token rotation: `delegation/src/patMint.ts` rotated an existing delegate token access through the
  generic `mall.accesses.update`, which drops `token` (`cmc/src/mallAccessesAdapter.ts` `UPDATE_FORBIDDEN_FIELDS`),
  so the stored token stayed the dead session's while the new session id was answered. The generic path is
  unchanged (still never writes a token); a new `rotateDelegateToken(userId, { id, previousToken, token })` on the
  adapter writes a token only to a `type: personal` access carrying the `delegate-pat` marker, as a compare-and-set
  on the previous token (a concurrent issue that rotated first wins, its token is answered), and drops the old
  token from the access cache of every worker; the account write guard covers it like `create` / `update`. The
  issue answers the token and the endpoint read from the stored row, so they always agree (also on the
  duplicate-create race, where the concurrent issue's live token is now answered instead of the caller's own).
  Rotating in place keeps the access id: the anchor's `patAccessId`, the audit stream and what the delegate
  created stay attached. Tests `[DPRN1-2]` (integration, both engines), `[DPRT1-3]`, `[MADR1-3]`; the unit fake of
  the mall now drops a token on `update`, as the adapter does.
- `methods/systemAdminRoles.ts` `system.roles.set` resolves the id on this core's users (`getUsernameForUserId`)
  after the parameter checks and the audit details (a refusal is recorded with its target) and answers
  `unknown-resource` (404) before any write when it is not an account here. Tests `[ADMR12]` (both engines);
  `[ADMR1]`, `[ADMR3]`, `[ADMR7]` and `[ADMC8]` now grant to fixture accounts instead of made-up ids.
- No administration while delegated: `delegation/src/store.ts` `hasDelegationAnchor` (any anchor of the account,
  read as stored; an account without the delegation streams has none, any other read failure throws) behind
  `api-server/src/methods/helpers/adminDelegation.ts`, checked by `verifyPersonal` once the token is a genuine
  sign-in (so the uniform 404 is unchanged for anyone else) and by `system.roles.set` after the account check;
  `delegations.requestAttach` refuses an account holding an active grant (`hasActiveGrant`). A delegate token
  presented to an administrator route is logged at warn (path, account id, access id; never the token).
  `system.roles.set` reads the users index without swallowing a storage error (a failed read is a 5xx, not "no
  such account"). Tests `[ADDG1-10]` (both engines; with the second factor required, an account without a grant,
  a pending request, the attach refusal, and the detach that lifts the rule).
- Delegate token issue: a stored token whose session is alive is kept (the session mint answered another live
  session of the same account and appId, left by two issues that raced), as a login keeps a live token; the
  session the issue minted and does not answer (kept token, lost compare-and-set, duplicate create) is ended, so
  no session that no access carries is left to be handed to a later issue. New optional `sessionAlive` /
  `destroySession` deps of `handleIssueToken`. `getMatching` on both session engines picks the latest-expiring
  matching session (`ORDER BY expires DESC, id`) instead of an unordered first row. A personal access of the
  delegate token's name that carries no `delegate-pat` marker is neither rotated nor stamped: 409
  `delegation-creation-failed`. Tests `[DPRT4-5]`, `[DPRT2-3]` (the loser's session ended).
- `bin/admin.js roles grant` resolves its target with `resolveAccountId`: a username of this core, or an id that
  is an account of this core; anything else (an unknown id, a stray role row) is refused, nothing written. `roles
  revoke` and `sessions revoke` keep the former resolution (a stray row stays revocable). Test `[ADMC11]`; the
  other `[ADMC]` grants now use fixture accounts.

### Portal default version 0.3.1

- `business/src/admin/portalDefaults.ts` `PORTAL_VERSION` 0.3.1 (the published portal whose role grant goes to the
  account's home core); the three init-wizard profile snapshots follow.

## 2.0.0-rc.94 - 2026-12-01

### Streams parent check in the mall, mail subject and send timeout, wizard mail switches

- `MallUserStreams.create` reads the parent (`get({ id: parentId, childrenDepth: 1, includeTrashed: true })`) and
  refuses an absent one with `unknown-referenced-resource` (`data.parentId`), before the id and sibling-name checks;
  the same read feeds the sibling-name check (`namesOfChildren`), so the create makes no extra query. A store root
  (`:store:`) is always a valid parent; a trashed parent is still accepted at this layer (the streams API refuses
  it). Before, an absent parent wrote an orphan row on PostgreSQL and SQLite alike. Server-side callers reviewed:
  CMC provisioning, delegation and shared-secret parents create parent before child; CMC app-scope, accept-scope
  and membership-scope creates already log and continue on any non-"exists" error; the OAuth notice and
  `recordAgreement` check the parent first; `accesses.create` and the e-mail container create at the root or under
  a store root. Tests `[MSPR1-5]` (both engines).
- `mail/src/emailTemplatesDelivery.ts`: the renderer subclasses `email-templates` and passes the rendered subject
  through `plainTextSubject`: the entities are decoded once (`&amp; &lt; &gt; &quot; &apos; &nbsp;`, decimal and hex
  references; a surrogate or out-of-range reference is left as is), then every run of control characters (CR, LF,
  tab, U+0085, U+2028, U+2029 included) becomes one space and the result is trimmed. Tests `[MADP10-12]`.
- `api-server/src/methods/helpers/mailing.ts`: the Mandrill and microservice `fetch` carries
  `AbortSignal.timeout(30 s)` (answer body included; `_internal.httpTimeoutMs`, for tests); a timed-out send goes
  through `parseError` (logged, generic client error). The in-process path keeps nodemailer's own timeouts
  (nodemailer 10.2.1 defaults: connection 2 min, greeting 30 s, DNS 30 s, socket inactivity 10 min; settable through
  `services.email.smtp`, which is the nodemailer transport config). Tests `[MLTO0-2]`.
- `bin/init.js`: the config appendix lists every `services.email.send*` switch of `default-config.yml` with its
  default (`sendExternalIdReleased`, the auto-deletion switches and `sendOauthReviewDecision` were
  missing or only named in a comment). `[INWZD]` compares the appendix with `default-config.yml`.
- CMC reserved parents (`cmc/src/reservedParents.ts`): a create refused because a reserved parent is missing
  (`unknown-referenced-resource`, `data.parentId` one of the six reserved ids, e.g. `:_cmc:apps` removed after the
  per-process memo was set) drops the account's memo entry, provisions the reserved tree again and retries once: the
  plugin's app-scope, accept-scope, anchor, membership-scope, ledger and capability-mint creates, and `streams.create`
  under a reserved parent (the OAuth consent flow's `:_cmc:apps:oauth`); no read in the normal case, no restart
  needed. Tests `[CMRP1-7]`, `[OCRP1]` (both engines).

### `streams.get` result schema names `streamDeletions`

- `schema/streamsMethods.ts`: the `streams.get` result declared `eventDeletions`; the method answers
  `streamDeletions`, now declared (and checked by the tests that validate the answer, `[RDD5]`, `[T8AM]`).

### Error log of administration routes

- `errorHandling.logError` takes `{ adminRequest }`; the error middleware sets it when the request went through the
  administrator gate (admin key or session). The logged message loses its quoted values (`Unknown user "..."`) and
  the error data keeps its keys only, so a lookup of an account that does not exist (a mistyped name) no longer
  lands the name in the log, in line with the request-trace redaction of 2.0.0-rc.93. The client answer is unchanged.

### DNS: a shadowed stored record is warned about once

- `DnsServer.refreshFromPlatform`: a stored record shadowed by a config static entry or a hosted site was warned
  about at every refresh (every 30 s; a multi-core platform whose config names a core also stored as a record logged
  it about 2 800 times a day per core). It is now warned about once, and again only when the stored value changes or
  the row comes back after a refresh without it, like the refused rows ([DNP10]).

### OAuth developer API

- `components/oauth2/src/developer/`: `apps.ts` (create, submit, withdraw, delete, rotate, testers, view;
  `draftCandidate` for the home-core review; `heldClientCount` drops index entries with no row after 60 s; developer
  trail entries capped), `publisher.ts`, `registration.ts` (the developer field allow-list), `lifecycle.ts` (account
  deletion: suspend and purge best effort, the removal always runs; `renameTesterEverywhere`), `errors.ts`
  (`LIMIT_CODES`), `config.ts` (`describeDeveloperConfig` checks terms, limits and audiences; `developerAudiences`,
  `audiencesOutsideBound`, `developerView`).
- `clientRegistry.untrustedRedirectUrisProblem` is shared by metadata documents and developer registrations;
  `testersProblem`, `MAX_TESTERS` in `clientRegistry.ts`.
- `clientValidation`: `appendPublisherLog`, `MAX_REQUEST_LOG_ENTRIES`; `decidePublisher` takes `ifUpdatedAt`
  (PublisherDecisionError code `changed`); `parsePublisher`, `termsVersionProblem`, `PublisherAgreement` exported;
  `testersRefusal` takes the consenting username.
- Platform KV families: `oauth-dev-app/<userId>/<clientId>` (index); windowed counters
  `oauth-dev-creations/<userId>`, `oauth-dev-rotations/<clientId>` (released if minting fails),
  `oauth-dev-requests/<userId>`. No new storage method; `bin/migrate-platform.js` copies them with the whole table.
  Revoked-client tombstones are not swept (documented in `docs/oauth2.md`).
- `OAuthClient` gains `pending` and `testers` (developer origin only, checked by `checkedClientRow`).
- The method wrapper sets `context.originalQuery` from a per-method allow-list (`clientId`, `draftEventId`,
  `draftModified`, `requestReview`, `keepPreviousSeconds`, `testerCount`), the same over HTTP, callBatch and
  socket.io.
- Account deletion teardown step `oauth-developer-apps`; `account.changeUsername` moves tester names.
- `business/src/accesses/methodClasses.ts`: `submit` and `withdraw` in `WRITE_PREFIXES`.
- Tests: `oauth2/test/developerApps.test.js` `[ODEV]`, `api-server/test/oauth-apps.test.js` `[OAPP]` (route table
  equals the audited id list), `api-server/test/oauth-apps-teams.test.js` `[OAPT]`. The seam test of the empty
  per-area lists is gone: both areas are filled.
- `developer/apps.ts` `actorTag`: `delegate:<relId>`; `DeveloperActor.delegate.relId` from the marker. `submitApp`
  records `pending.eventModified`; `checkedClientRow` accepts it (optional, a finite number).
- `oauthApps.recordAgreement` creates the developer space stream only under an existing `:_cmc:apps`
  (`ensureDeveloperStream`); without it the agreement event is not written, logged.

### OAuth review of developers' submissions

- `oauth2/src/clientReview.ts`: `readSubmission` (checks `SubmissionChecks.outsideAudiences`, reports
  `audiencesOutsideBound`; a row the rules refuse maps to `invalid-row`), `approveSubmission` (equality on
  `pending.eventModified`, the clock comparison kept for a `pending` without it; refuses audiences outside the
  bound), `rejectSubmission`, `changedReviewedFields`; error codes `no-submission`, `submission-gone`,
  `submission-changed`, `invalid-submission`; `holdsChanges` any kind in `review`; `inReviewQueue` counts `pending`;
  `approveClient` clears a matching `pending`; trail entries may carry `fields`.
- `clientValidation.decidePublisher`: `replaceUnreadable`, error code `unreadable`, trail `from: unreadable`;
  `listUnreadablePublishers`.
- `api-server/src/methods/systemAdminOauth.ts`: the records (platform trail, owner's trail) are set before the
  notice; the publisher notice is gated on the account having entered the developer space; the submission acts
  take the audit `submission` from the row read under the compare-and-set; a storage error reading the draft or the
  account goes through as 500 (no longer read as "absent" / "not on this core").
- `api-server/src/methods/helpers/oauthReviewNotice.ts` (notice event + mail; `ensureDeveloperStream` reads the
  stream and its parent before creating, never taking a sibling of the same name for it; the mail waited for
  `NOTICE_MAIL_WAIT_MS`, 3 s; `decisionFlags`: one substitution per act and publisher status, since the template
  rules allow only `if` on a local); mail kind `oauthReviewDecision`; template `oauth-review-decision` worded per act
  and publisher status in each language.
- `config/test-config.yml`: `sendOauthReviewDecision: false`.
- Test helper `core-process.js`: `OAUTH_CLIENT_REGISTRATION_JSON`; registers `systemAdminOauth` and `oauthApps` (the
  production boot registers both in `server.ts` `registerApiMethods`).
- Tests: `[OCRV9]` to `[OCRV14]`, `[ADRV1]` to `[ADRV9]` (`system-admin-oauth-submissions.test.js`), `[OAPT2]`
  (a member's edit after a submit, decision notices told apart), `[2C80]`, `[2C81]`, `[2C82]` (administrator
  sessions on the core that does not hold the account).

### Peer endpoints of consent relationships, webhook secrets, delegation records: sealed at rest

- `storages/interfaces/_shared/peerEndpoints.ts`: the server-only access property `peerEndpoints`
  (`counterparty`, `backChannel`), sealed as one value bound to the account and the access row
  (`sealSecret('access-peer-endpoints-v2:' + userId + ':' + accessId, ...)`, a history row to its own id, label
  `outbound-credential-enc-v1`, no new key), and the move out of / back into `clientData.cmc`. Lookups open that
  form only (`openPeerEndpoints`); the operator passes use `openPeerEndpointsForPass`, which also accepts the first
  form (`access-peer-endpoints:<userId>`, written by builds of master between the two changes, never released)
  when each endpoint is the one the row's `clientData.cmc` names (`peerEndpointsNameClientData`, the check the CMC
  accessor also applies). `AccessesPG.protectUpdate` seals with the id of a one-row query (`TypeError` without a
  string `query.id`; `updateMany` writes `null` / `$unset` only); `toStorageItem` with the item's id. Rebind of the
  first form: PostgreSQL migration `20261130_120000_access_peer_endpoints_bound.js` (`rebindPeerEndpointsRows`,
  compare-and-set on the stored value, `integrity` untouched), SQLite walk marker `v4`
  (`rebindPeerEndpointsOfUser`, also at the first use of a database while that walk is pending). `status` adds
  `accessPeerEndpoints.notOpening` (+ the first 100 ids). An image built from master between the two changes is
  not a rollback target (it cannot open the bound form). `AccessesPG`
  (column `peer_endpoints`, migration `20261128_120000_access_peer_endpoints.js`, `SCHEMA_SQL`) and
  `AccessesSQLite` (`data.peerEndpointsEnc`) seal it at every write, open it at every read (one that does not open
  is left out, logged once), refuse a query on it, drop it on deletion and from the history of a deleted access,
  and move a token-bearing endpoint still in `clientData` out at write time (restore of an earlier backup) and in
  the conversion pass (integrity re-hashed when it verifies, compare-and-set). `tokensAtRest.ts` of both engines:
  conversion, `unprotect` (reverse move), `rekey`, status. `composeWireAccess` and the access integrity drop the
  property.
- CMC: `src/peerEndpoints.ts` (`peerEndpointOf`, `peerApiEndpointOf`, `withPeerEndpoints`, `clientDataEndpoint`)
  replaces every direct read and write of the token-bearing endpoint (accept, back-channel, revoke, delete and
  update hooks, chat, system, member access / revoke / sweep, replaced grants, withdrawal, the OAuth refresh-reuse
  revoke). The update hook reads the endpoint from the stored access (`before`), not from the API result.
- `WebhooksPG` / `WebhooksSQLite` take the token protection and seal `secret` (`webhook-secret:<userId>`); passes
  in both `tokensAtRest.ts`; PostgreSQL migration `20261128_120100_webhook_secret_sealed.js`; SQLite converts at
  the walk and at the first use of a user database.
- Start probe (`hasClearPeerEndpointRows`, every start pass): measured on PostgreSQL 16 (this machine, scratch copy
  of `accesses`, 5 % relationship rows): without an index the planner walks the primary key in order (it expects
  matches early) and reads every heap page, about 540 ms per million rows in steady state (4.4 s on the first
  probe right after a bulk load, before `ANALYZE`), 1.8 s at 5M rows (median of three; one matching row placed last:
  0.5 s at 1M, 2.8 to 4.2 s at 5M). Over the 150 ms per million rows rule: migration
  `20261130_120100_access_peer_clear_index.js` adds `idx_access_peer_clear ON accesses(user_id, id) WHERE
  <CLEAR_PEER_ENDPOINTS_WHERE>`, built from the probe's exported constant; the probe then reads an empty index
  (0.02 ms at 1M and 5M rows). Build: 0.3 s at 1M rows, 3.0 s at 5M; 1000 inserts / 1000 updates of
  `client_data` show no measurable cost (1M rows: 145 / 149 ms without, 147 / 153 ms with; 5M rows: within the
  noise of a loaded machine, 260 / 400 ms without, 191 / 223 ms with).
- Delegation records (`components/delegation`): `recordSeal.ts` seals the anchor's `notifyApiEndpoint` and the
  mirror's `controlApiEndpoint` / `capabilityUrl` in the event content (`delegation-record:<userId>:<eventId>:<field>`,
  same key and label, set once per process by `configureRecordSeal`: `methods/delegations.ts`, also when the methods
  are off, and `bin/access-tokens.js`). `store.ts` seals at `createAnchor` / `createMirror` (event id minted first,
  the store must keep it) and in the content merges, opens in `listAnchors` / `listMirrors` (a value that does not
  open reads absent, logged once, ids only), converts a clear record at its first read (`updateWithMerge`,
  `skipVersioning`, `modified` untouched), and hands `events.delete` the record as stored (the store writes the
  given event as a history version or deletion record). `recordWalk.ts`: `sealRecords`, `countRecords`,
  `openRecords`, `rekeyRecords` over every local account; an account whose records cannot be processed is listed
  (`failed` / `failedAccounts`) and the walk goes on, the tool exits 2 and still runs and reports the storage
  passes. A value handed in (record created, patch) is always sealed (`sealedIncoming`), a `sealed:`-looking one
  included; only stored values already sealed are left. A record whose first-read conversion failed is updated
  without a history version and deleted without its clear credential. `clientData.delegation.capabilityUrl` (never written)
  left the model type.
- `bin/access-tokens.js`: status, rekey and unprotect report both, and the delegation records (`status`:
  `delegationRecords`; `rekey` after the storage pass, `unprotect` before it); new command `seal-records`; help text.
- Tests: `components/storage/test/unit/accessPeerEndpointsAtRest.test.js` ([PCCD1]-[PCCD5], [PCCD7]-[PCCD10],
  [PCCD13], [PCCD14], [PCSB1], [PCSB3]-[PCSB10], [PCPB1], [PCPB2]), `webhookSecretsAtRest.test.js`
  ([PCWH1]-[PCWH4]), `cmc-handshake.test.js` [CMCHS-PEER] ([PCHS1], [PCCD11], [PCCD12]) and [PCSB2];
  `components/delegation/test/recordSeal.test.js` ([PCDR1]-[PCDR4], [PCDR6]-[PCDR8], [PCDR10]-[PCDR13]),
  `api-server/test/delegation-records-at-rest.test.js` ([PCDR1]-[PCDR3], [PCDR5], [PCDR8], [PCDR14]); CMC unit tests assert
  the new placement.

### CMC retry queue sealed at rest; expired shared secrets scrubbed

- `storages/interfaces/_shared/credentialStrings.ts`: the one definition of a credential string (a URL user part:
  `withoutUrlUserinfo` / `hasUrlUserinfo`, moved from `business/src/accesses/credentialUrls.ts`, which re-exports
  them) and the walks over a stored value: `needsSeal`, `sealStrings` (a `sealed:` text from above is sealed too),
  `openStrings` (an envelope that does not open reads `null` and its path is listed, never its value; a `sealed:`
  text without the envelope shape is returned as stored), `hasClearCredential`, `hasSealedString`. Unit test
  `business/test/unit/credentialStrings.test.js` ([PCST]).
- `cmc/src/retryQueue.ts`: `configureCredentialSeal` (set once by `methods/events.ts` from
  `resolveTokenProtection(config)`; the cmc index re-exports it as `configureRetryCredentialSeal`); enqueueing mints
  the record id first (the envelope context is `cmc-retry:<userId>:<eventId>`) and throws, writing nothing, without
  a seal. One writer, `writeRecord`: a pending record has every credential string sealed, a terminal one goes
  through `terminalDelivery` and `withoutCredentialUrls`. One reader, `openRecord` (exported): `processRetryEvent`
  opens the record first and retires one that does not open (`cmc-retry-credential-unreadable`, non-retryable,
  the failed accept's data grant released). Without a configured seal, a sealed pending record throws and stays
  pending (never retired as unreadable). The loop also scrubs, once, a kept terminal record that still holds a
  clear credential (`hasClearCredential`, records of earlier releases). The foreign-record retirement opens the
  record and writes through the same writer. `createRecord` throws when the store does not keep the minted id;
  the unreadable paths are capped (20 paths, 200 characters). Tests `[PCRQ1-12]`; the cmc suites load `test/_seal.js` (a seal under a test key); the tests that read a queued record
  raw now open it (`cmc` unit suites, `cmc-handshake` `[CN85]`).
- `shared-secrets/src/expiry.ts`: `transitionItem` (the compare-and-set move out of `pending`, now also used by
  `methods/shared-secrets.ts`) and `scrubExpiredItems` (the namespace streams read first, then the untrashed
  items oldest first, `toTime` the pass time, pages of 100, at most 100 pages, at most `limit` scrubbed).
  `api-server/src/methods/helpers/sharedSecretsExpiry.ts` (`scrubExpiredSharedSecrets`: the accounts of
  `cmcLoopUserIds`, so none whose erasure is under way; a counts-only info line, a debug line per account not
  read) runs after each auto-deletion sweep pass, under `runMaintenance`. `toPublicView` reports `expired: true`
  for an item discarded for expiry. `shared-secrets/src/guards.ts` `redactForRead` (no `secret`, no signature
  `value`, no `keyHash`, no `integrity`; never mutates the row) is applied by `methods/events.ts` (`events.getOne`
  head and history, the `events.delete` result, the scoped notification payload of `notify`) and
  `methods/helpers/eventsGetUtils.ts` (every store stream and the merged account and local read of `events.get`).
  `contentQueryRefusal` (same file): a query whose expanded streams include a namespace stream may carry `content`
  conditions on readable metadata only; applied by the new `events.get` step `refuseSharedSecretContentConditions`
  (after the expansion) and by `prepareScopeQuery`. `[SHS02]` and `[SHS36]` check the key hash and the integrity at
  rest through the mall. Tests `[SSRU1-3]` (shared-secrets unit), `[SSRD1-6]` (api-server: personal token,
  creator, other accesses, delete, content conditions, merged read, scoped notification, webhook scope),
  `[SSXP1-4]`
  (shared-secrets unit) and `[SSXS1-2]` (api-server).
## 2.0.0-rc.93 - 2026-11-30

### Administration trail hardening, install wizard

- The refusal counter of administrator session requests lives in the core-local key-value store
  (compare-and-set, with a time to live, at most 100000 accounts per core; fail closed past it): no
  platform-store write per refusal. The old platform counter rows (`counter/admin-session-refusals/*`) are no
  longer written; existing ones are inert.
- `settleAuditTarget()`: the error answer waits at most 1.5 s for the account id of a refusal's target, then the
  record is final (a late lookup no longer changes it).
- `trailWriteProblem()` (`methods/systemAdminAudit.ts`) and `trailRecordPlan()` / `refusedUnrecorded()`
  (`bin/admin.js`).
- `redactUrl` redacts `targetUsername` and `search` (on any URL: no other route takes a `search` query today)
  and the account-name path segment of the administration reads and acts on an account.
- Audit storage conformance: the platform-trail row an import test may leave is removed in `after()`.
- `bin/init.js`: the lockdown block copied at install goes through the boot validator (`describeLockdown`) in
  the wizard's validation step; the appendix no longer repeats the admin key scope or, when a lockdown block is
  written, the commented lockdown keys. Init test snapshots carry the written scope.

### Administration: operations routes, platform configuration policy keys

- DNS record checks and writes shared by `/reg/records` and the administrator-session routes
  (`api-server/src/methods/helpers/dnsRecords.ts`); `/reg/records` answers unchanged.
- New audited method ids (platform trail, `admin-acts`): `system.invitations.create`, `system.invitations.delete`,
  `system.observability.set`, `system.dnsRecords.set`, `system.dnsRecords.delete`; reads `system.invitations.list`,
  `system.observability.get`, `system.dnsRecords.list` not audited.
- Telemetry emitter: OTLP sends refuse redirects (`redirect: 'error'`), so the backend's credential headers never
  follow a redirect to an unchecked host.
- New per-core `platform.configStore`: `ignore: true` (the core loads no value from the platform store, one warning
  at boot; escape hatch for a harmful value) and `localOnly: [keys or key prefixes]` (the core always takes those
  keys from its own files). A name that is no store key stops the boot (`bin/check-config.js` reports it).
- Event types from a platform-store URL: the private / loopback / link-local refusal is made by the connection's own
  name resolution (no second resolution between the check and the connection), on its own socket, redirects
  refused, the server certificate verified, a 32 MiB cap; a host that does not resolve and one that resolves to a
  refused address give the same load-state text. Tested end to end against a local TLS server.
- The schema test holds the configuration paths `bin/master.js` reads and checks the modules it loads from
  `components/` and `storages/` for reads of a store key (it loads no store value); the two-core test helper sets
  the event types URL in the test scope.
- `gitops` lockdown profile: the new keys are read-only.

### Docker entrypoint: data-ownership mode

- `scripts/docker-entrypoint.sh` reads `PRYV_DATA_OWNERSHIP` (`walk` default, `root-only`, `off`; an unknown
  value logs a line and falls back to `walk`). Checked in a container with a stubbed `setpriv`: default walk of a
  root-written volume and of one deep root-owned file, `root-only` over a node-owned root (deep file left) and
  over a root-written volume (walked), `off`, and an unknown value.

### Consumed single-use invite links: contract locked by tests, adapter update hardened

- Storage `accessTokensAtRest.test.js` `[ATCV]`: a capability access stored in the clear form of an image before
  tokens at rest, then converted and consumed (`[ATCV1]`), consumed while in clear and converted (`[ATCV2]`), and
  on PostgreSQL through the upgrade migrations then consumed (`[ATCV3]`): its token still finds it, with the
  consumed state and a verifying integrity, on PostgreSQL and SQLite.
- `cmc-handshake.test.js` `[CN111]` / `[CN112]`: once a single-use link is consumed, its token still answers
  `access-info` with `clientData.cmc.capability.state: 'consumed'`, reads the offer (plain `events.get` and the
  batch call a client makes), and the stored row still authenticates it (issue 176).
- CMC `mallAccessesAdapter.update` drops `token`, `id` and `integrity` from an update (top level, `$set`,
  `$unset`) with a warning: the plugin never rotates the token of a link it handed out. Unit test `[CAPK1]`.

### Bootstrap: join-bundle secrets selection is unit-tested

- `bin/bootstrap.js new-core`: the config reading that picks the secrets of a join bundle (`resolveContext`,
  `isUsableSecret`, `httpPortFromUrl`, the default CA and token paths) moved to
  `business/src/bootstrap/resolveContext.ts`, exported by the bootstrap index; no behaviour change, except that a
  non-string flag or config value no longer stands in for a path and a digit-string `raftPort` override reads as a
  number. New unit test `bootstrap-resolveContext.test.js` ([BRCX]): required secrets refused on their placeholder,
  the v4 `cluster.peerKey` / `peerAuth` and `storages.engines.rqlite.auth` carried only when usable, the optional
  at-rest key and PII pepper, flags over config.
- `Webhook.test.js` `[FYOR]`: the reference runs are taken once the throttled sends of the setup have landed (an
  intermittent failure when the scheduled run came after the snapshot).

### rqlite HTTP credentials, signed core-to-core calls

- rqlite engine: `src/auth.ts` (`readAuthConfig`, `basicAuthHeader`, the authentication file written 0600 through
  a temporary file and a rename, next to the data directory, at each start, removed when off or with
  `enforce: false`; `enforce` also accepts the strings `true` / `false` of an environment override);
  `rqliteProcess` adds `-auth` / `-join-as` when enforced, sends the header on `/readyz` and `/status`
  (`waitForReady`, `fetchStatusPid`, `waitForExternal`), words the non-loopback boot warning by whether
  credentials are required, and names the credentials when a joiner exits early; `DBrqlite` sends it on
  `/db/execute` and `/db/query` and raises `RqliteAuthError` on 401, never retried, with one message when
  credentials were sent and another when this core sends none. `bin/master.js`, `bin/bootstrap.js`
  (promote-core, applied-index: `cliOps.promoteCore` / `readAppliedIndex` take `authHeader`),
  `bin/migrate-platform.js` (exports `buildPlatformDB`), `bin/observability.js`, `bin/mail.js` send it too;
  `bin/integrity-check.js` goes through the storage barrel. With `external: true` the core only sends the
  credentials. `manifest.json` gains the `auth` and `httpBindAddr` fields; its `tls` description no longer
  allows an unencrypted multi-core Raft.
- `business/src/auth/peerSignature.ts`: `Authorization: CorePeer v1;from;to;ts;bh;sig` (HMAC-SHA256 with
  `cluster.peerKey` over destination host, method, path, time and body hash; 60 s window; the destination is
  checked against `core.url`, the URL the platform maps this core to and `dnsLess.publicUrl`, never the `Host`
  header; `verifyPeerCall` never throws). `peerCallAuthorization` builds the header of both senders
  (`delegations.ts` `postToCore`, `externalIdCheck.ts` `askHomeCore`), signed or the admin key, never a fallback
  from one to the other; `postToCore` refuses to send without a credential. The `/system` gate
  (`middleware/src/adminAuth.ts`) admits it as a `peer` subject holding only the permission of the route, on
  routes that accept `peer` (`PEER_OR_KEY`), refuses it with an `Origin` header; the three core-to-core routes
  accept `peer` and `key` (break-glass kept), and `key` is refused there with `cluster.peerAuth: signed-only`.
  The admin audit names the subject `core-peer` with its `from`. The cross-core registration forward is signed
  with `cluster.peerKey` when signing is on; the receiver checks `peerKey`, then the admin key unless
  `signed-only`. A multi-core boot with `cluster.peerAuth: adminKey` logs a warning.
- Bootstrap bundle version 4: optional `platformSecrets.cluster` (`peerKey`, `peerAuth`) and
  `platformSecrets.rqlite.auth` (`username`, `password`, `enforce`), embedded by `bin/bootstrap.js new-core` when
  the issuing core has a usable value, checked by `Bundle.validate` when present, written by `applyBundle` into
  the joiner's `bootstrap-config.yml`; version 3 bundles are still read.
- Config: `storages.engines.rqlite.auth.{password,username,enforce}`, `cluster.peerKey`, `cluster.peerAuth`
  (defaults off, `adminKey`); boot checks (`checkRqliteAuth`, `checkPeerAuth`: unknown mode, a signing mode
  without a key, a key equal to the admin key; both secrets under the optional-secret rule) and
  `bin/check-config.js` checks and rollout warnings; classification and platform-config schema rows (the
  secrets as secrets, `username` and `peerAuth` YAML-only). `Platform.getPlatformConfigSnapshot` adds
  `storages.engines.rqlite.auth.fingerprint`, `cluster.peerKey.fingerprint` (keyed like the admin key's, through
  the generalised `secretFingerprint`, whose output for the admin key is unchanged) and `cluster.peerAuth` when
  not `adminKey`, each only when set. `bin/init.js` generates both secrets (the rqlite password with the rqlite
  platform engine only) and writes `cluster.peerAuth: signed-only`, whether the other secrets are generated or
  typed; its config appendix documents both blocks.
- Hardening of the above: `parseFields` refuses a header field outside `from`, `to`, `ts`, `bh`, `sig` and a
  `ts` not written as `String(ts)` writes it (sign, leading zeros); the gate refuses a signed call whose
  `originalUrl` carries a query string (the query is not signed) and counts `dnsLess.publicUrl` as a destination
  on a single core only (on a multi-core platform it may be shared). `peerAuthConfigProblems` also refuses
  `cluster.peerKey` equal to `auth.filesReadTokenSecret` or to the rqlite password, and reports an unknown mode
  by its kind (`kindOfValue`); `readAuthConfig` reports `auth`, `username` and `enforce` by kind, never by value,
  and `checkPeerAuth` puts the config path, not the value, in its payload. `auth.ts`
  `cleartextCredentialsWarning` (credentials set, `storages.engines.rqlite.url` on `http:` to a host that is not
  loopback), logged by `bin/master.js` and listed by `bin/check-config.js`. `writeAuthFile` / `removeAuthFile`
  remove the `<file>.<pid>.tmp` siblings an interrupted write left; `bin/master.js` removes a leftover
  credentials file on the `external: true` and PostgreSQL-platform paths (no rqlited spawned). Docs: the rollout
  in the config reference is three passes (`signed-only` separate), the rqlite rollback is two passes, the
  forwarded registration is described as it is signed (sender, client address, body, time; not bound to the
  destination or the route), "replayable for 60 s against the same core", where the credentials file lives,
  the effective-config route name.
- Tests: rqlite engine `[RQAU1]`-`[RQAU9F]` (real one- and two-node runs `[RQAU4]`-`[RQAU7]`, the conformance
  suite on an rqlited that requires credentials `[RQAU8]`), `[RQAU3C]`-`[RQAU3E]`, `[RQAUA]`,
  `[RQAUB1]`-`[RQAUB5]`, `[RQAUC1]`-`[RQAUC6]`, `[RQAUD1]`; `[PRSG1]`-`[PRSG9]`, `[PRSGA]`-`[PRSGC]`,
  `[PRAU1]`-`[PRAU8]`, `[SYPM8]`, `[PR2C1]`-`[PR2C8]` (one process plays both cores: the sender's captured call is
  delivered to the real routes under core B's configuration; `[PR2C7]` the admin key on path variants under
  `signed-only` and a signed call with a query string, `[PR2C8]` a non-ASCII account creation through the real
  sender), `[CV-PK1]`-`[CV-PK6]`, `[CKPA1]`; `[BV41]`-`[BV43]`, `[PCSN1]`, `[INWZC]`. `bin/bootstrap.js`
  `resolveContext` (the bundle's v4 fields from the issuing core's config) has no unit test: the script exports
  nothing, and a test needs a CA directory and a running CLI.

### Delegation origin, email resend cooldown view

- delegation: anchors and mirrors store `origin` (`constants.ORIGIN`, model `DelegationOrigin`), written by
  `createAccount` / `handleSystemCreateAccount` (`created`) and `requestAttach` / `handleSystemInvite`
  (`attached`), and stamped `attached` on activation (`acceptAttach`, `handleAcceptResponse`) for invites written
  before. `attach.originOf` reads it, falling back to the rule `requestedAt === activatedAt` for older records. No
  storage migration: the records are plugin events whose content the event integrity hash covers, on both engines,
  so a SQL rewrite would break the hashes; reading the rule keeps older records correct without a write.
- business emails `container.ts`: `toView` / `listViews` return `EmailEntryView` (`EmailView` +
  `verificationCooldownUntil`, the rule of the `resendVerification` cooldown check); `synthesizeFromLegacy` answers
  `null`. api-server `accountMethods` result schema: the field is required on email entries.
- Tests: delegation units `[DLOR1]`-`[DLOR4]`, api-server `[DLOI1]`-`[DLOI4]` (`delegation-origin.test.js`) and
  `[EMCD1]`, `[EMCD2]` (`account-emails.test.js`).

## 2.0.0-rc.92 - 2026-11-28

### Administration: places for the next features, trail follow-ups

- Empty per-area route lists (invitations, observability, DNS records), an operations router and method module,
  the developer-space account methods and routes, and audit id lists (`adminOps`, `oauthApps`), all wired in.
  Validators of the new keys (`describeConfigStore`, `describeCustomCapabilities`, `describeDeveloperConfig`) run at
  boot and in `bin/check-config.js` and report nothing yet. No behaviour change. Tests `[ADSM1-6]`.
- `readPlatformTrail` drops duplicates by id across batches. Handler refusals carry the account id in their target
  (`auditTargetPending` awaited by the error middleware). `trailFileProblem()` keeps the shell tools from creating
  or opening a SQLite trail file of another OS user. `UserAuditDatabasePG.importAllEvents` ignores a row's
  `user_id`. New `[ADAN2]` key scan of record parts; `[AAIMU]`, `[BKP-SHAPE-RESTORE-AUDIT-05]`.

### Test runs leave no audit records behind

- test-helpers: the end-of-run cleanup (root `afterAll`, sequential runs, skipped with `PRYV_TEST_KEEP_DATA=1`)
  also removes the audit records of an audit storage that keeps them outside the user directories:
  `AuditStoragePG.deleteAllTestOnly()` (refused outside `NODE_ENV=test`), the platform trail's included. Records
  of the removed accounts used to accumulate from run to run (over 100 000 rows after a few suites).
- Tests: `[AUAB]` removes its 20 000 seeded records; `[PGAS6]` resumes the fill just before its own account
  instead of rebuilding the index of the whole shared table (it timed out on a table other suites had filled).

### OAuth review over HTTP, current validation read

- oauth2 `src/clientReview.ts`: `approveClient`, `withdrawReview`, `setClientStatus` and `decidePublisher`,
  compare-and-set updates of the client / publisher row with a `statusLog` entry (reviewer note kept), shared by the
  HTTP routes and `bin/oauth-client.js`. Review acts answer `invalid-row` (400) for a row the registration rules now
  refuse (was a 500); the client view drops a legacy account username.
- api-server `/system/admin/oauth` routes filter every row through `scopeCoversRegions` over the caller's
  replicated grants holding the route's permission (local grants never count).
- oauth2 `src/routes/clientsValidation.ts` (`POST /oauth2/clients/validation`), mounted only when the host wires
  `listHeldClientIds` (the api-server does); the session branch of the held-clients rule requires `type: app`.
- Tests: `[OCRV]`, `[ADMO]`, `[OCLR]`, `[OCURA]` and the oauth2 `clientsValidation` / `clientReview` units.

### Platform-wide configuration in the platform store, lockdown

- boiler: a `platform-store` scope right below `memory`, above override-config.yml, bootstrap-config.yml, the
  test scope, the environment and the files, filled from the store and replaced on each change;
  `Config.getLocal()` reads a key without it.
- `business/src/platformConfig`: the schema of the keys the store may hold (unit tests: every key classified
  `platform` is in it or listed with the reason it stays in the files; values bounded and closed; no secret, no
  `admin.*` / `auth.*` key; capability `config` only until the write checks the key's own capability); rows
  `platform-config/<key>` (`{ value, updatedAt, updatedBy }`), `platform-config-rev`, `core-config-rev/<coreId>`
  (written when it changes, never while the store is unused). Compare-and-set writes; once the row is written a
  failed revision bump is retried, then logged; every process reloads when the revision changes and in full every
  20 checks; the writing worker sends `platform-config:invalidate`, relayed by the master to its other workers.
  hfs-server loads the store values at boot. Unknown or refused rows are skipped (`[platform-config-invalid]`,
  once per process).
- Audit of the writes, without a user: key, before, after, changed; a sensitive value shows a keyed fingerprint,
  or only `{ set: true }` when no fingerprint key is configured.
- `config/plugins/public-url.js` sets only the leaves it derives (`service.api`, `service.register`,
  `service.access`) instead of a copy of the whole `service` object in the memory scope, which outranks the
  store; the default assets moved to a `service-defaults` scope below the files, the environment, the service
  information and the platform store.
- The event types catalogue is loaded from the store's value first (https, a host that does not resolve to a
  private, loopback or link-local address, no redirect followed), then from the core's local value.
- Lockdown (`business/src/admin/lockdown.ts`, `middleware/src/adminLockdown.ts`): checked after the `/system`
  gate; `lockdownRefusal` / `lockdownKeyRefusal` also used by the admin-key routes outside `/system`; an invalid
  block reaching a running process refuses every lockable write (500 `admin-lockdown-invalid`);
  `platformConfig.readonly` checked against the schema. The boot step writes `admin-lockdown-hash/<coreId>` only
  when the digest changed, and nothing for a core that locks nothing and never wrote one.
- Tests: the platform-store conformance (`[PLATCFG]`), the administration rows and `PlatformDB` conformance and the
  `bin/migrate-platform.js` round trip (with the new families) run on a private rqlited of their own, and on the
  PostgreSQL `platform_kv` table only when no other suite holds rows in it: they no longer wipe the shared store
  (which left other suites' accounts without platform rows).

### Administration: roles, scopes, local policy, platform trail (internals)

- `business/src/admin/scopes.ts` (new): `parseScope`, `coreContext(config)` (`{ coreId, hosting, zone, region,
  regions, hierarchy }`), `scopeCoversCore`, `scopeCoversRegions` (for OAuth review by region), `scopeState`,
  `hostingsOf`, `placeHosting`. The OAuth client region walk (`oauth2/src/clientRegistry.ts`) uses it. The
  administration configuration check refuses duplicate zone or hosting keys in `hostings`.
- `business/src/admin/roles.ts`: `ROLES` / `ROLE_PERMISSIONS` for the six roles; `effectivePermissions(row, now,
  { core, policy, userId })` answers `{ permissions, denied }` (`permissionsOf` without a context counts `platform`
  grants only); `hasActiveGrant`; a grant whose `expiresAt` is present but not a number is inactive.
  `permissions.ts`: `PLATFORM_ONLY_WRITES`, `REGION_SCOPED_PERMISSIONS`.
- `business/src/admin/localPolicy.ts`: `describeLocalPolicy` (validation, warnings for a platform-wide write or an
  OAuth permission in `requireLocalScope`), `readLocalPolicy`, `policyView`, `localPolicyLine` (boot log line, no
  account id). `resolveAdminSession` and the `/system` gate pass the core context and the policy; the subject
  carries `denied`.
- Role management: `api-server/src/methods/systemAdminRoles.ts`, `routes/system-admin-roles.ts`,
  `routes/systemRoutes/roles.ts`, ids in `audit/src/apiMethods/adminRoles.ts`. `system.roles.set` and
  `system.roles.delete` record `target: { userId }` and the role and scope as `diff`, also on a refusal.
- Audit storage: the reserved id `platform-trail` (`storages/interfaces/auditStorage/AuditStorage.ts`
  `PLATFORM_TRAIL_USER_ID`), announced by the optional method `acceptsPlatformTrail()`. PostgreSQL exempts that
  exact id from the users-index condition of its insert; both engines refuse `deleteUser` on it; the audit
  component skips the erased-account check for it and stores the audited calls of `WITHOUT_USER_METHODS` there
  (syslog only with a storage without the method).
- `api-server/src/methods/helpers/adminAudit.ts`: `auditAs`, `setAuditDetails`, `auditTarget`, `inActorTrail`,
  `recordAdminAct` (Express-handled routes), `adminRoute`, `digestOf`, `actorOf`, `auditAdminAct`. The record's
  `role` / `scope` is the grant that gives the route's permission on this core (`effectivePermissions` with this
  core's context and local policy), or this core's local grant (`localGrant: true`). `methods/system.ts` uses the
  shared `auditAs('subject')` (it set the `admin` access id for every subject). `system.listUsers` is declared
  without a user (its record was refused as invalid).
- `methods/systemAdminAudit.ts`: `readPlatformTrail` / `keepsPlatformTrail`, shared by `system.audit.get` and
  `bin/admin.js audit tail`. With a `subject` or `target` filter it reads the trail in batches of 1000 and filters
  before cutting the page (20000 records at most per page); without, it reads `limit + 1` to answer `hasMore`.
- `AuditFilter`: a third filter, `audit.platformTrail.filter` (default `DEFAULT_PLATFORM_TRAIL_FILTER`,
  `include: ['admin-acts']`); the group `admin-acts` (`ADMIN_ACT_METHODS`: audited ids without a user starting with
  `system.` or `admin.`) is known to every filter; an entry gains `platformTrailValidOnly` for
  `PUBLIC_REFUSAL_METHODS` (`system.setup.createSession`) selected through the group, and `Audit.eventForUser`
  then stores only its done calls. `adminRoute({ recordRefusals: false })` (cores ack) logs a refusal instead of
  recording it. Config: `checkPlatformTrailFilter` (boot and `bin/check-config.js`), classification, the init
  appendix.
- `methods/helpers/adminAudit.ts`: `scrubAccountNames` replaces `username` / `delegateUsername` / `search` in a
  record's target, diff and recorded query by `usernameHash` / `delegateUsernameHash` / `searchHash` (the erasure
  ledger's `usernameHash` and key); `auditTarget` and `adminRoute` add the account id of a username of this core.
- `business/src/admin/accountNames.ts` (new): `scrubAccountNames` and `accountNameHash` moved out of the api-server
  helper (which re-exports `scrubAccountNames`), now also adding `hashKeyId`; used by the helper, by
  `Audit.eventForUser` and by the account deletion.
- `Audit.eventForUser`: a record stored under the platform-trail id goes through `forPlatformTrail` (message dropped
  but a `HTTP <status>`, query, target, diff and delegation stamp scrubbed), independent of the record's subject;
  the caller-side masking stays as defence in depth. `AuditFilter`: `ADMIN_SUBJECT_METHODS` (`auth.delete`) join
  `admin-acts`; selected through the group they carry `platformTrailAdminOnly` (stored only when the record's
  `subject.via` is `admin-key`, `session` or `setup`), and `auth.delete` joins `PUBLIC_REFUSAL_METHODS`.
  `Deletion.checkIfAuthorized` / `validateUserExists` set the record (`subject`, then `target`).
- `bin/admin.js` `storeAct`: writes its acts' records straight to the audit storage's platform trail (the
  configured filters applied); ids `admin.cli.*` in `audit/src/apiMethods/adminRoles.ts` (`CLI_ACTS`).
- `/reg` admin writes: `adminKeyAct(methodId, config)` (a request authorized by the admin key in full scope gets the
  context of an administration act) before `adminRoute()`, and `setRouteAct(res, details)`; ids `system.reg.*` in
  `audit/src/apiMethods/adminAudit.ts`.
- `readPlatformTrail` answers `scannedToTime` with `scanLimitReached`.
- Tests: audit `[AFPT1]` `[AFPT2]` `[AFPT4]` `[AFID]`, `[APTR6]` (platform-trail copy), `[APTR7]` (`auth.delete`
  through `admin-acts`); api-server `[SYAU9]` (admin-key deletion), `[SYAU10]` (opted-in refused registrations of a
  taken username and email), `[SYAU11]` (`scannedToTime`), `[SYAU12]` (`/reg` writes), `[ADMC9]` (CLI acts).
- `system.claimCodes.create`, `system.roles.claim` and `system.setup.createFirstAdmin` set the record's target and
  diff before their write, as `system.roles.set` / `delete` do. `RestoreOrchestrator` refuses the reserved id
  `platform-trail` as a manifest user id or a remap target.
- Tests: business `admin-roles`, `admin-scopes`, `admin-localPolicy`; middleware `adminAuth`; api-server
  `[SYPM]` (scoped sessions, local policy), `[ADMR]` (role management, trail records of grants, the grant named on
  a scoped and a local grant), `[ADMC7]` `[ADMC8]` (CLI grant, audit tail), `[SYAU]` / `[SYAS]` (platform trail,
  attribution, trail read, users paging, session acts on this core's accounts), audit storage conformance on the
  reserved id under `audit.onUserDelete: erase` and `keep`.

### Access tokens at rest: access integrity sealed, audit copy and deleted tokens gone, deletion notices sealed

- Protection object (`business/src/accesses/tokenProtection.ts`, contract in
  `storages/interfaces/_shared/tokenProtection.ts`): two more HKDF labels, `access-integrity-enc-v1` and
  `outbound-credential-enc-v1`; `sealAccessIntegrity` / `openAccessIntegrity` (context `access-integrity:<userId>`),
  `sealSecret` / `openSecret` (caller context), `isSealed`, `ownsSealed`. Stored form `sealed:<kid>.<envelope>`
  (version-2 envelope only; the key id is in the value, so rows without a token hash carry it too). An envelope
  that does not open throws `TokenUnreadableError`.
- Access `integrity` (both engines, same column / JSON key, no DDL for the value): sealed on every write
  (`AccessesPG.toStorageItem` / `protectUpdate`, `AccessesSQLite.itemToRow`); an item or update from above the
  engine never carries a stored form, so every string is sealed there, a `sealed:`-looking one included (it reads
  back unchanged and never trips the key guard); only the raw passes (conversion, re-key) leave a stored sealed
  value as is. Opened on read; a value without the prefix is a clear one and returned as stored. A sealed value
  that does not open is logged once per access and process (ids only) and the item is returned without
  `integrity` (reads never throw for it; the integrity check reports "missing integrity property"). A query on an `integrity` value is refused (`refuseIntegrityValueCondition`; `null` and
  `{ $ne: null }` pass); SQLite `compareAndSetJson` refuses the path. The wire-form recompute compares and sets on
  the stored value and writes it sealed. Passes: PostgreSQL `sealClearIntegrityRows` (batched compare-and-set,
  keyset on the primary key), `unsealIntegrityRows`, `rekeyIntegrityRows` (a value that does not open under its
  previous key is logged, left and listed as `integrityUnreadable`; the run goes on), `hasClearIntegrityRows`,
  `hasForeignKeyIntegrityRows` (two-bound probe), `integrityStatus`; SQLite: the per-user conversion, rollback,
  re-key, foreign-key check and status cover `data.integrity`. The boot guard refuses integrity values under
  another key; the PostgreSQL probe returns `clearIntegrityOnly`, which `tokensAtRestAtBoot` turns into a warning
  (not a refusal) when `migrations.autoRunOnStart` is false.
- Deleted accesses: `delete()` (both engines) also unsets the token (its three stored forms) and, in the same
  transaction, drops the token of the history rows of the heads it marked (`dropTokensOfDeletedRowsOn(client,
  userId, deletedAt)` / `_dropTokensOfDeletedRowsSync(udb, deletedAt)`: `head_id IN` the heads with `deleted =
  deletedAt`, through `idx_access_head_id` on PostgreSQL, the `deleted` / `head_id` indexes on SQLite; the passes and
  `importAll` sweep every deleted row and history row of a deleted head): `modified` untouched, a stored integrity
  that verifies on the row with its token re-hashed without it, any other kept as stored. `applyDefaults` mints a
  token for a live head only. `importAll` (a restore) runs the user-wide drop afterwards (not in the import's
  transaction: a crash between leaves them to the next conversion pass); `insertMany` (fixtures) does not.
- Audit: `accesses.create` puts `{ key }` only in `context.auditIntegrityPayload`. Existing records are scrubbed by
  the AUDIT engine, whatever the base one: the storages barrel's `getTokensAtRest().protectTokensAtRest` (master
  start, `bin/migrate.js up`) calls the audit engine's `scrubAccessAuditIntegrity({ force, auditStorage })`, `force`
  when the base pass converted rows (a previous image wrote them after a rollback, and its audit records carry the
  hash). SQLite (`sqlite/src/auditAccessIntegrityScrub.ts`): a walk over the users' audit databases, `VACUUM` of
  each one changed, marker `audit-access-integrity-scrubbed.done` (`force` walks again). PostgreSQL
  (`postgresql/src/auditAccessIntegrityScrub.ts`, also migration `20261127_120500`): `content #- '{record,integrity}'`
  where `content.record.key` starts with `ACCESS:`, through the partial index `idx_audit_access_integrity`
  (created on first use only when `to_regclass` finds none: `CREATE INDEX IF NOT EXISTS` would take the table's
  SHARE lock at every start and break a concurrent index build of `audit_events`; empty afterwards), at every
  start, so a core whose audit alone is on PostgreSQL (its
  migrations do not run there) is covered too. Audit records carry no integrity of their own (`Audit.ts` never sets
  it), so the content is edited in place. `breachScopeReport` renders an access write as `(key only)`.
- Deletion notices (`deletionNoticesLocal.ts`, both engines, helpers in `interfaces/_shared/deletionNoticeSeal.ts`):
  a pending row's `api_endpoint` is sealed (context `deletion-notice:<id>`), a terminal row keeps the stripped URL in
  clear; a value that does not open reads as `''`, which `runDeletionOutboxPass` retires as `failed-permanent`
  with reason `cmc-notice-credential-unreadable`. A pending row's endpoint given from above is sealed whatever its
  shape. `protectClearRows` / `unprotectRows` / `rekeyRows` (one that does not open under its previous key is logged
  and left) / `sealStatus`, called by `tokensAtRest.ts`. The protection comes from storage init, else from the
  configuration. SQLite `status` does not create the notice database when it is absent.
- PostgreSQL migration `20261127_120400`: `idx_access_integrity_clear` (`accesses(user_id) WHERE integrity IS NOT
  NULL AND integrity NOT LIKE 'sealed:%'`, empty in steady state), `idx_access_integrity_kid`
  (`left(integrity, 16)` of sealed values), `idx_access_head_id` (`accesses(user_id, head_id)` of history rows),
  then `protectTokensAtRest(db, { deletedTokens: true })`. Migration `20261127_120100` now runs
  `protectTokensAtRest(db, { tokensOnly: true })`: tokens and sessions only, the rest after `120400`'s indexes. The
  start pass drops deleted tokens only after converting access rows (rows a previous image wrote).
- SQLite walk marker: first line `<kid> v2`. A marker without `v2` is a walk to do again (not another key); the
  walk now also drops the tokens of deleted rows; the first use of a user database converts tokens and integrity
  only. `rekey` keeps the marker's walk version.
- `bin/access-tokens.js`: `status` adds `accessIntegrity` and `deletionNotices` (SQLite also `markerWalk`);
  `unprotect` / `rekey` report the integrity values and notices they rewrote; `rekey` lists the integrity values
  that did not open (user id, access id) with the remedy.
- Tests: `[TKPA6]`, `[TKBT4]` (business unit); `[TKIN0]`-`[TKIN9]`, `[TKIM1]`, `[TKIR1]`, `[TKUP1]`,
  `[TKDL1]`-`[TKDL5]`, `[TKDN1]`-`[TKDN3]`, `[TKDN5]`, `[TKIA2]`, `[TKIA3]`, `[TKIA4]` (the
  scrub runs while another session holds `SHARE UPDATE EXCLUSIVE` on `audit_events`; fails with the guard removed)
  (`components/storage/test/unit/accessTokensAtRest.test.js`; `[TKST6]`, `[TKMG1]`, `[TKPR2]` adjusted);
  `[TKDN4]` (`components/cmc/test/deletionOutbox.test.js`); `[TKIA1]` (`components/audit/test/acceptance/integrity.test.js`,
  replaces the check that the record carried the hash).

### Access tokens at rest: cheaper start checks, concurrent conversion, report of unreadable rows

- The checks every start runs no longer read whole tables. PostgreSQL migration `20261127_120300` adds
  `idx_access_token_kid` (`left(token_hash, 9)` of protected access rows), `idx_session_kid` (`left(id, 9)` of
  protected sessions) and `idx_session_clear` (sessions keyed by their clear id, empty in steady state); the key-id
  guard reads the smallest and the largest prefix (`keyIdPrefixesForeign` in
  `storages/interfaces/_shared/tokenProtection.ts`) instead of scanning for a row under another key. SQLite: the
  shared database gets `sessions_clear` and `sessions_kid` (created at init), the same two-bound probe. Measured on
  200 000 access rows and 50 000 sessions (PostgreSQL): the start checks went from about 60-90 ms of sequential
  scans to index reads.
- PostgreSQL: a pass that rewrote rows (`protectTokensAtRest`: tokens, deleted tokens, integrity; sessions) ends with
  `ANALYZE` of the tables it rewrote. Measured on 200 000 access rows and 50 000 sessions right after the chain of
  migrations: the statistics still described the clear form, so the clear-row probes read the whole tables (start
  checks about 120 ms) until autovacuum analyzed them; after the `ANALYZE` (0.45 s, once) they read the empty
  partial indexes (start checks 2 to 5 ms). Test `[TKPR3]`.
- PostgreSQL conversion pass: a batch whose rows another process converted meanwhile (two masters starting on one
  database) no longer ends the pass; it selects again until no clear row is left (`AccessesPG.protectClearRows`,
  stopping only when the same first row comes back with no progress). `AccessesPG.tokenBatchSize` (default 1000)
  sets the batch.
- Cache: `setAccessLogic` for an access id already cached under another token drops that token from the token map.
- `accesses.exportAll(user, callback, { onUnreadableRow })` (both engines): a row whose token does not open is
  reported and left out instead of failing the read; `IntegrityCheck` uses it, so `bin/integrity-check.js` reports
  such an access as an error ("integrity not verifiable") and goes on with the others, and a SQLite user database
  under another key as an error of that user. Lookups and the plain `exportAll` still fail closed.
  `BaseStorageSQLite._userDbAnd` is now protected.
- `bin/access-tokens.js` accepts `--config <file>` like `bin/master.js` and `bin/integrity-check.js` (a missing file
  is refused before boiler init, which would skip it silently); it was refused as an unknown argument.
- SQLite per-user audit layout migration (`userSQLite/migrations/index.ts`, `foreachUserDirectory`, now exported):
  the shared files of the users base directory (users index, shared database, markers) are logged at debug, no
  longer as `Skipping no 1 char...` warnings at every first start of a fresh directory; an entry that does not belong
  inside the one-character tree still warns, with its path.
- Tests: `[TKMG8]`, `[TKPR1]`, `[TKPR2]`, `[TKUR1]`, `[TKUR2]` (`components/storage/test/unit/accessTokensAtRest.test.js`),
  `[CAKY3]` (cache), `[ATCL1]` to `[ATCL4]` (`components/api-server/test/access-tokens-cli.test.js`), `[SMNW1]`
  (`storages/engines/sqlite/test/storage-migration.test.js`).

### Events write methods: the read-hiding rule

- `components/business/src/accesses/canReadEvent.ts`: new `isEventHiddenByGrants(access, streamIds)` (always false
  for a personal access) = `hasStreamForbiddenForReading` (any stream for which
  `AccessLogic.isStreamForbiddenForReading` is true) or `isOutsideForcedStreams` (the forced-streams part, moved out
  of `canReadEvent`). `canReadEvent` uses it for those two parts; `components/api-server/src/methods/events.ts`
  `applyPrerequisitesForUpdate` and `checkEventForDelete` (hence `events.deleteAttachment`) refuse with
  `errors.forbidden()` before the any-one-stream `contribute` rule, through one helper `refusalForWriteById`, which
  also answers `unknownResource` for a deletion record (`streamIds` not an array) instead of a `TypeError`, and,
  for every access, personal included, for an event under `:_cmc:_internal` (`cmc.isCmcInternalStreamId`), matching
  `cmcEventGetOneInternalGuard`, and under `:_delegation:_internal`
  (`delegation.isDelegationInternalStreamId`, when `delegation:active`), matching
  `delegationEventGetOneInternalGuard`; the delegation update / delete guards are unchanged and still refuse the rest
  of the namespace. `events.deleteAttachment` now chains `cmcEventDeleteGuard`,
  `sharedSecretsUpdateGuard` (the shared-secrets delete guard is a discard transition, not a refusal),
  `emailsDeleteGuard`, `blockAccountEventDeletion` and `delegationEventsDeleteGuardHook`.
  `isOutsideForcedStreams` groups the event's streams by store and checks each store's forced list (was: the
  store of `streamIds[0]` only). The emails exclusion of `canReadEvent` is not applied to writes: its dedicated
  write guards keep their own errors. HF series writes (`hfs-server`
  `definePermissions`) and `streams.delete` are left as they were.
- Tests in `components/api-server/test/events-single-read-exclusions.test.js`: `[WRHD]` with `[WRN1]` to `[WRN9]`
  (`none`) and `[WRC1]` to `[WRC9]` (`create-only`): getOne, empty and content update, delete, deleteAttachment,
  multipart file add, inherited grant, streamIds escape, batch; `[WRD1]` (deleted event); controls `[WRR1]`
  (second stream at `read`) and `[WRP1]` (personal); `[WRFD]` with `[WRF1]` to `[WRF5]` (forced streams, the
  access stored by the fixture); `[SRD7]` (emails item attachment), `[SRC7]` (inbox attachment), `[SRC8]`
  (internal event 404, the inbox keeps its id), `[DLI1]` / `[DLI2]` (`[DLIW]`, delegation internal 404, root keeps
  `delegation-managed-resource`). `components/business/test/unit/accesses-canReadEvent.test.js`
  `[CRF1]` to `[CRF4]` (forced streams per store).

### PostgreSQL audit: records indexed by access (`audit_event_streams`)

- New `storages/engines/postgresql/src/auditStreamIndex.ts`. Table `audit_event_streams (user_id, stream_id, time,
  eventid)`, primary key in that order, one row per `access-...` term of each audit record with a time (several
  per record: an access deleted with its children, the alias term of a versioned access; none for records without
  an access term), and a one-row `audit_event_streams_state (complete, cursor_user_id, cursor_eventid)`. Both in
  the schema DDL.
- Kept by two triggers on `audit_events`, so every writer and deleter is covered (this release, a previous one, a
  restore, a hand statement): `audit_event_streams_put` (AFTER INSERT OR UPDATE OF the key columns, row level;
  an update removes the old rows first) and `audit_event_streams_drop` (AFTER DELETE, statement level with the
  deleted rows as a transition table; an account left with no record loses its rows by one range of the key,
  found and deleted in ONE statement so one snapshot: with two statements, a record committed for that account
  between them lost its row). `AuditStoragePG.deleteUser` also deletes the account's rows directly.
- Installed at each boot under the schema advisory lock, after the unindexed-user guard
  (`installAuditStreamIndex`, same pattern: each function replaced only when its stored body differs, each trigger
  created where absent and enabled where disabled, short lock timeout, retried); then the state row, complete only
  when `audit_events` is empty. A trigger found absent, disabled or not installable resets the state, complete or
  not (a saved fill position is stale too: writes the trigger missed may sort behind it): the next fill starts from
  zero. A changed trigger DEFINITION is never applied by the install (it creates absent triggers only): it must
  ship as a drop + create (comment next to the constants).
- Filled by `ensureAuditStreamIndex`: a dedicated connection (`DatabasePG.connectDedicated`, application name
  `open-pryv.io audit stream index`, outside the pools), `statement_timeout` and `lock_timeout` 0, a session
  advisory lock of its own taken by polling (`advisoryLock.ts`, with the holder in the waiting log); refuses to
  start, and resets the state, while a trigger does not fire; a run from zero empties the table (`TRUNCATE` with a
  2 s lock timeout, up to 30 attempts, so audit inserts never queue more than 2 s behind it while a streamed read
  holds the table), then batches of 20 000 records walk `audit_events` by primary key, one transaction each with
  its position in the state row (a stopped run resumes), log line before and every 10 s; complete only once both
  triggers fire (else the state is reset). State writes are compare-and-set on the cursor and `updated_at` last
  read or written: a reset by another process during the fill makes it start again from zero (at most 3 times)
  instead of being overwritten. Each batch holds an exclusive transaction advisory lock that the delete trigger and
  the update branch of the put trigger take shared: a deletion or update committing while a batch has read the
  record waits for that batch, then removes the rows it added. Inserts take no lock. A missing state table is an
  error, never a reported fill. Called by migration
  `20261127_140000_audit_stream_index.js` (a failure there is logged, not fatal), by `bin/master.js` after the
  migrations (all pairings, the SQLite base storage with the PostgreSQL audit storage included; a failure is
  logged and the core starts on the slower plan) and by `bin/migrate.js up`.
- Reader (`UserAuditDatabasePG.buildSelectQuery`): with the state complete (read by `AuditStoragePG` at init and
  again in the background after 60 s) and a query naming exactly one block holding one `access-` id (plain or
  `{ any: [id] }`; other items of the block, `not` included, kept), sorted on `time` alone, with no condition on
  `time` a record without time could meet: candidates from the table in key order, each looked up in
  `audit_events` (`CROSS JOIN LATERAL ... OFFSET 0`, joined on `eventid` and `time`) under every condition of the
  plain statement, the stream filter included. The table orders and narrows, never authorizes: a forged or stale
  row returns nothing the filter refuses. `OFFSET 0` keeps the planner from flattening the join and scanning
  `audit_events` first (seen in the plan test: the LIKE is estimated to match almost nothing). Everything else is
  the statement as before. `getAllAccesses` (the `:_audit:accesses` listing) reads the table by a skip scan (one
  index descent per access) plus the access ids of records without a time; `getAllActions` unchanged.
- Tests: `storages/engines/postgresql/test/audit-stream-index.test.js` `[PGAS1]` to `[PGAS9]`, `[PGASA]` to
  `[PGASM]` (trigger rows, updates, deletes of one record and of a 5 000-record account, `deleteUser`, fill, resume
  after a stop, install repair and reset, writes during a fill, row and order equivalence of the two statements
  over 840 shapes (several accesses, alias, `%` and `_` in an id, ties, history, deleted and trashed rows, time
  bounds including `equal`, a block naming two ids, both directions, limits, skips, streamed reads with and
  without a limit), eligibility, the exact text of the indexed statement, plan (outer side of the nested loop an
  ordered scan of the primary key in the sort direction, no sort, read from the JSON plan), forged and stale rows,
  the deletion during a batch, two fills at once, the listing, the state refresh, a stale fill position reset when
  a trigger is repaired and a fill refused or reset while a trigger does not fire, a reset during a fill, an update
  during a batch, a whole-account delete racing an insert for that account, the `TRUNCATE` not holding inserts
  behind a read, a restore through the triggers, a fill with inserts, single deletions, account erasures and time
  updates going on, and the record without a time (returned by the plain read, not by the indexed one: a recorded
  decision)). api-server `[AADL1]` / `[AADL3]` on the PostgreSQL audit engine: the rows stay with a kept trail
  (which still reads through the table) and go with an erased one. Conformance `[ASQC]` (one access among many
  records, pages of 3 with ties, both engines). `[ASFL8]` (the own-trail read reaches the store as one block naming
  the id alone, all audit engines), `[ASFL9]` (an app token is refused the listings and another access's stream),
  `[SQQPD]` (SQLite: rowid set for one access). Before the fixes `[PGASF]`, `[PGASG]`, `[PGASH]`, `[PGASI]` and
  `[PGASJ]` failed (an audit insert waited 5.5 s behind the waiting `TRUNCATE`). Mutations, each failing its test:
  the `time` join removed (`[PGASA]`: the record twice), the inner stream filter neutralised (`[PGAS7]`,
  `[PGASA]`), the delete trigger's lock removed (`[PGASB]`), `OFFSET 0` removed (`[PGAS8]`, the text pin), the
  install's reset limited to a complete state (`[PGASF]`), the compare-and-set removed (`[PGASG]`), the update
  branch's lock removed (`[PGASH]`), the `TRUNCATE` lock timeout removed (`[PGASJ]`). Removing `OFFSET 0` does not
  fail the plan test `[PGAS9]` (5 runs, seeded with every record naming the access): on the shared test table the
  planner estimates the new account small and picks the table first even without the fence (EXPLAIN checked), so
  the fence is pinned by the statement text only.
- A type filter keeps the plain statement (served by `idx_audit_type`): through the table it was slower on an
  access holding 2 % of the records (39 ms against 7 ms). The delete trigger removes the rows of an account left
  with no audit record by one range of the key (the keyed join took 4.3 s for a 200 000-record erasure; two
  statements 1.3 s; the one-statement form 1.5 s; 0.5 s without triggers; no drift after the runs).
- Measured on mbp2 (PostgreSQL 16, `shared_buffers` 128 MB, 5 accounts x 200 000 records, 20 per time value; one
  busy access 60 %, 20 medium 1.9 % each, two rare ones of 50 records, newest and oldest, one without records),
  median of 7, plain / indexed: limit 20 any access 100 to 133 ms / 0.3 ms server side (1.4 ms round trip);
  skip 5 000 limit 20 busy 185 / 54 ms; limit 500 busy 151 / 10 ms; limit 20 with `toTime` 87 to 106 / 0.3 ms;
  ascending limit 20 100 to 109 / 0.3 ms; all 3 998 records of a medium access 124 / 77 ms; accesses listing
  281 / 1.2 ms. Fill: 31 s per million records idle (473 MB WAL), 33 s with a writer at 200 records/s including a
  stop after 20 batches and the resume; no drift afterwards. Table: 129 MB heap + 231 MB key per million rows.
  Audit insert (30 000 per side, alternating rounds): median 2.92 / 2.99 ms, p99 3.6 / 6.8 ms. Erasure of
  200 000 records 0.5 / 1.5 s; one-record deletion 2.3 ms with triggers; 20 000 records of an account 51 / 448 ms
  (no caller in the core). Several ids in one `any` (the LIKE path before the merge of the next section): 100 ids 8.5 ms when the
  page fills from recent records, but 5.6 s with 80 ids that match nothing plus a rare old access (480 ids:
  33 s), one LIKE per id per row over the whole trail; only a personal token can name such a set. SQLite (no
  change; one 1-million-record audit file, a laptop): limit 20 of any access 0.1 to 0.8 ms; skip 5 000 limit 20:
  40 ms on a 1.9 % access, 608 ms on a 60 % one (the deep page of a dense access, a separate matter).

### PostgreSQL audit: a read naming several access ids merges their ranges of `audit_event_streams`

- `buildSelectQuery`: `streamIndexTerm` becomes `streamIndexTerms` (`string[] | null`). Same preconditions (state
  complete, one stream query of one block, sort on `time` alone, no type filter, `time` conditions a record without
  a time cannot meet). Then an item naming ONE covered id gives the one-id statement, unchanged to the byte (the
  `[PGAS8]` pin); else the block's `{ any: [...] }` item whose ids are all covered (`access-`, no space, not `*`),
  2 to `MULTI_MAX_IDS` (500) distinct ids, the one with the fewest. A stream filter that denies (`FALSE`) takes the
  plain statement on both paths (before, a deny with an eligible id walked that id's keys to return nothing).
- The statement: one branch per id (`SELECT time, eventid FROM audit_event_streams WHERE user_id = $1 AND
  stream_id = $k` plus the `time` bounds, `ORDER BY time, eventid` in the sort direction), joined as a balanced tree
  of parenthesised `UNION ALL` (nesting log2 N); `DISTINCT ON (time, eventid)` over them, ordered; `CROSS JOIN
  LATERAL` into `audit_events` with the complete conditions text of the plain statement and `OFFSET 0`, joined on
  `eventid` and `time`; outer `ORDER BY` / `LIMIT` / `OFFSET`. The table chooses and orders candidates, the
  lateral's filter (same text, same values) decides; a record named by two ids comes once.
- The `ORDER BY` inside each branch was not in the first form: without it PostgreSQL 16 appended every key of every
  id and sorted them on every data set tried (vacuumed 1 M records: 240 ms for a page of 20 next to a dense id);
  with it, `Limit > Nested Loop > Unique > Merge Append > N x Index Only Scan` on the primary key, no sort. The plan
  still follows the statistics (it cannot be forced from a production statement): on a table never vacuumed (a
  fresh fill without the closing `VACUUM` of the last bullet, before autovacuum's first pass) or one an account fills, the planner sorts a dense id's keys
  (bitmap or sequential scan, then sort), and a deeper `OFFSET` or no limit can flip it to `Append + Sort`. Bounded
  by the named ids' keys, never the LIKE walk of the trail: measured 0.25 to 0.4 s for a page of 20 next to an id
  holding 120 000 keys, where the plain statement takes 4 ms. A vacuumed table, including one with 20 % of its rows
  inserted since the last vacuum, gives the merge for every page of 20 measured.
- Measured on mbp2 (PostgreSQL 16.8, `shared_buffers` 128 MB, 5 accounts x 200 000 records, the recipe of the
  section above, vacuumed and analyzed, median of 7, plain / merged, round trip): a rare old access + 79 ids with
  no record 5 497 / 21 ms (2.4 ms execution, 14 ms planning); + 479 ids 32 355 / 132 ms; 500 ids with no record
  34 454 / 138 ms. Ids whose records fill the page from recent rows: 10 ids 1.65 / 4.2 ms, 100 ids 5.5 / 26 ms,
  500 ids 22 / 143 ms (planning). A 60 % access + 79 ids: limit 20 4.2 / 20 ms, skip 5 000 351 / 82 ms, no limit
  streamed 196 000 rows first row 13 / 35 ms, all 1.35 / 3.1 s; 3 medium accesses no limit 383 / 177 ms; busy +
  rare recent 143 / 2 ms; 2 medium skip 1 000 126 / 12 ms. Planning grows faster than the id count: 2 ids 0.6 ms,
  10 1.6 ms, 80 10 ms, 480 73 ms, 500 77 ms, 1 000 215 ms, 2 000 817 ms: hence the cap at 500 (the merge's cost
  stays bounded by the ids, the plain statement's grows with the trail). Rows equal the plain statement's in every
  case measured.
- Tests (`audit-stream-index.test.js`): `[PGASN]` eligibility, the exact statement in both directions with a time
  bound, values, tree shape and nesting for 500 ids, list choice, the ineligible shapes (an uncovered or parent id,
  `*`, a space, a type filter, 501 ids, two blocks, a deny with one or several ids, no sort, `time` or null);
  `[PGASO]` rows and order against the plain statement over 35 shapes x 32 options plus streamed reads (lists of
  2, 3 and 9 ids, alias, `%` / `_` in an id, ids with no record, `not`, a second `any`, every `time` operator,
  all states, skips cutting ties); `[PGASP]` the plan from the JSON `EXPLAIN` (one Merge Append, one child per id,
  each an index scan of the primary key in the sort direction, a Unique, no sort) on the shared test tables and on
  fresh copies, 50 ids among which 2 dense, the account among 200 000 rows of others, vacuumed; `[PGASQ]` forged
  and stale rows with two ids. `[PGAS8]` no longer lists two ids as ineligible. `[ASFLA]` (api-server level, all
  audit engines): a personal token naming two access streams reaches the store as ONE block with one `any` of both
  ids, `:_audit:accesses` as an `any` holding the parent id `accesses` (stays plain); on the PostgreSQL audit engine
  the merge runs and returns the same pages (limit, skip, ascending) as with the state forced incomplete.
- Mutations (each fails a test): `DISTINCT ON` removed (`[PGASO]`, `[PGASQ]`, `[PGASP]`); the lateral filter
  neutralised with `OR TRUE` (`[PGASO]`, `[PGASQ]`); the `time` join removed (`[PGASQ]`); `user_id = $1` removed
  from a branch (`[PGASN]` text, `[PGASP]`); the branch `ORDER BY` removed (`[PGASP]`); the outer order reversed
  (`[PGASO]`, `[PGASQ]`); `OFFSET 0` removed, the deny guard removed, the id cap removed, one covered id accepted
  as enough (`[PGASN]`).
- A fill that did work (from zero, or a resumed run that read records) ends with `VACUUM (ANALYZE)
  audit_event_streams` on its dedicated connection, after the batch loop and before the final trigger check and the
  completion, so readers switch to the table once it has statistics and a visibility map (`ANALYZE` alone left the
  planner sorting a dense id's keys). Best effort: a failure is logged at warn and the fill completes. It takes
  SHARE UPDATE EXCLUSIVE (no read or write of the table waits). Measured on mbp2 (the recipe above, 1 010 500 rows,
  129 MB heap, autovacuum off on the table): 478 ms idle, 552 ms with a writer at 200 records/s during the fill; the
  visibility map 100 % afterwards; then the page of 20 next to the dense id is the Merge Append (0.4 to 0.6 ms,
  where the never-vacuumed table measured 0.25 to 0.4 s). `[PGASR]`: the VACUUM runs once, before the completion,
  after a fill from zero (`relallvisible > 0`, `reltuples` set); a VACUUM made to fail is warned and the fill
  completes exact; a complete state and a resumed run with nothing to read run none. Mutations: the VACUUM
  removed, run unconditionally, or replaced by `ANALYZE` (with the test relaxed to that statement:
  `relallvisible` stays 0) each fail `[PGASR]`.
- Review follow-ups: the cap's literal 500 pinned in `[PGASN]`; `[PGASM]` also records the untimed-record decision
  for several ids; `[ASFLA]` asserts the plain pass never reads `audit_event_streams` (and passes run alone).

### SQLite: a deep page of a stream most events hold no longer reads every one of them

- A read sorted by time with a stream filter counts its full-text candidates up to a cap (20 000) to choose its plan.
  At the cap, the walk of the `time` index was taken only for a page (`limit + skip`) up to `cap^2 / rows`, about 400
  on 1 M rows (80 on 5 M): a deeper page, or a plain `limit=500`, read every candidate through the rowid set and
  sorted them, synchronously. Measured on a 1 M-row audit file, an access on 60 % of the rows: 0.8 ms at skip 380,
  548 ms at skip 400, 588 ms at skip 5000, 604 ms for `limit=500` (descending; ascending 150 ms). The same code
  serves the user events store on the SQLite base engine.
- At the cap, when the whole walk is refused, a probe on the full-text index (by rowid, the index only) now finds the
  page-th candidate from the end the walk starts at; the rows between them (`reach`) estimate the walk, since an
  audit log is written in time order. The walk is taken over `2 x reach` rows of the `time` index (a `time >=` bound,
  or `time <=` ascending) when that is not above half the candidates the rowid set would read, and it answers only
  when it fills the page, else the rowid set runs (the bounded walk of the under-cap case, same exactness: the walk
  holds the exact stream condition and every other condition, whole tie groups at the bound, the same order with
  the rowid tie-breaker). Not taken: descending from a `toTime` (a `rowid <=` bound does not shorten the probe
  backward, measured 6 to 12 ms instead of 0.1), ascending when a row has no time (it sorts first, outside any
  window).
- Measured (same file, median of 7, warm): skip 5000 588 -> 3.5 ms descending, 143 -> 1.9 ms ascending; skip 50 000
  926 -> 27 ms; `limit=500` 604 -> 2.0 ms; with a type filter 606 -> 2.7 ms; skip 100 000 (the API maximum) keeps
  the rowid set as before (the rule refuses it). On 5 M rows (3 GB), `limit=100`: the rowid set 2.5 to 15 s (the
  spread is page-cache contention), the walk 0.9 ms; skip 5000 2.2 ms. The probe costs 0.1 ms at page 5 000, 2 ms at 100 000. A file
  restored in shuffled order: skip 5000 224 -> 11 ms (the walk still fills there; when it does not, the wasted walk
  is at most half the rowid set's rows). Unchanged: a stream under the cap, a filter of rare streams, a page the
  whole walk takes.
- Tests storages:sqlite `[SQQPE]` (descending: walk, skips cutting tie groups, type filter, `not`, all / trashed
  states, deeper than the rule, past every match, `toTime`, the test hook off), `[SQQPF]` (ascending, and a row
  without a time), `[SQQPG]` (rowids not in time order: shuffled, newest first, a probe that misjudges the density:
  the walk falls short and the rows stay those of the rowid set). Mutations, each failing a test: the `time >=` or
  `time <=` bound dropped while the fallback is kept, a page that is not full answered, the no-time refusal removed,
  the upper bound applied as a lower one, the reach probe read in the wrong direction.

### Deletion records: one order for equal deletion times

- `getDeletionsStreamed` (events.get with `modifiedSince` + `includeDeletions`, read with `limit` / `skip`) ordered by
  `deleted` alone: records sharing a deletion time (a stream deleted with its events) could come back in another order
  from one page to the next, so pages repeated or missed records. The order of a page (`limit` or `skip` given, which
  includes the default limit of 20 when no time range is given) now ends with the id (PostgreSQL) / rowid (SQLite), in
  the same direction. PostgreSQL keeps reading `idx_event_deleted`, with an incremental sort over each tie group of the
  rows read (EXPLAIN ANALYZE on 200 000 deletion records of one user, 50 per deletion time: first page of 20 0.09 to
  0.16 ms, skip 10 000 5.6 to 16.6 ms); a read without limit or skip keeps the index order alone (the sort cost 2.8
  times the 200 000-row read). SQLite's index on `deleted` holds the rowid after the key: no sort, same plan and time
  measured. Tests: api-server `[EGLD1]` (both engines), `[EGLD2]` (the same without the deletion-time index, the
  planner sorts).

### PostgreSQL: a process starting during a concurrent index build no longer breaks it

- The schema DDL every process runs at start (`DatabasePG` `_initSchemaOnce`) issued `CREATE INDEX IF NOT EXISTS`
  for each index, and PostgreSQL takes the SHARE lock on the table before it looks at the name. While another
  session built an index of `events` CONCURRENTLY (the time sort index migration, or a by-hand build), that
  request queued every write to `events` behind it, and PostgreSQL aborted the build as a deadlock (the build waits
  for the DDL transaction's snapshot): measured on 1.5 million events, a second process starting at any of three
  points of the build stalled a write 3.5 to 5.5 s and made the build fail with `deadlock detected`, leaving an
  invalid index (the starting core then fails its migration; the next start rebuilds from zero). Each of the 22
  `CREATE [UNIQUE] INDEX IF NOT EXISTS` statements of the schema now runs only when `to_regclass(name)` finds no
  relation of that name (`createIndexesOnlyIfMissing`), so an existing index takes no lock at all. Test
  storages:postgresql `[PGTI9]` (a build held in its wait for old snapshots: the schema DDL of a new `DatabasePG`
  completes and a write goes through; fails with the guard removed: the DDL then waits for the whole build, writes
  behind it). A process of the previous release still runs the old DDL (operator notice).

### Migration runner: one run at a time per PostgreSQL database

- `MigrationRunner` had no cross-process lock (the migrations README said it had one): a booting core and
  `bin/migrate.js up`, or two cores on one database, each read the version and applied every pending migration. A
  capability may now give `withLock(fn)`; `runAll()` (not the dry run) runs the engine's pending migrations inside it
  and reads the version once the lock is held. PostgreSQL holds a session advisory lock of its own
  (`MIGRATIONS_LOCK_KEY`, distinct from the schema DDL key and from the time sort index migration's key) on a dedicated
  connection for the whole run, polled with `pg_try_advisory_lock` (a waiting `pg_advisory_lock` holds a snapshot
  that a migration's `CREATE INDEX CONCURRENTLY` waits for, through a lock session waiting for nothing: PostgreSQL
  detects no deadlock and both would wait for ever), released in `finally`. rqlite has no lock and no migration yet
  (README says so). Tests: storages:postgresql `[PGML1]` (two runners, each migration once), `[PGML2]` (waits for
  another session's lock, then re-reads the version), `[PGML3]` (the time sort index migration under it, two
  runners: built once, no hang).
- Hardening of both locks (the migration runner's and the time sort index migration's), shared in the new
  `src/advisoryLock.ts`:
  - The lock connection is a `pg.Client` of its own (`DatabasePG.connectDedicated`: the main pool's settings minus
    the time limits, TCP keepalive, application name `open-pryv.io migrations` / `open-pryv.io time sort indexes`),
    outside the pools and ended after the run. It used to be a pooled client: with
    `storages.engines.postgresql.max: 1` the first version read waited for a connection that never came and the
    boot failed after 60 s, and a client could go back to the pool still holding the lock.
  - `pg_advisory_unlock`'s result is checked: `false` (the session no longer held the lock, e.g. a transaction-mode
    pooler in front of PostgreSQL) or a lost connection logs a warning (another runner may have run at the same
    time) instead of passing in silence. The runner's lock connection also listens for its own 'error' (warns at
    once) and runs a `SELECT 1` every 30 s while the migrations run, which keeps a server `idle_session_timeout` or
    an idle-flow firewall from closing it.
  - No maximum wait (a core must not start with pending migrations; a dead holder's connection closes, which
    releases the lock), but the waiting process now logs the holder (pid, client address, application name, from
    `pg_locks` joined with `pg_stat_activity`), repeats the line every 60 s with the time waited, and logs when it
    gets the lock.
  - `MigrationRunner` warns when it applies a migration of an engine without `withLock` (rqlite today).
  - The test versions live in a table of the test: `[PGML]` no longer empties the shared `schema_migrations`.
  - Tests: `[PGML1]` (no advisory lock of the key left after the runs), `[PGML4]` (a throwing migration releases
    the lock, the next run retries it), `[PGML5]` (the dry run does not wait for a held lock), `[PGML6]` (the
    holder's backend terminated: the waiter goes on), `[PGML7]` (the waiting log: holder pid, repeated, obtained),
    `[PGML8]` (lock connection terminated during the run: one warning), `[PGML9]` (unlock returning false: warning;
    fails with the result check removed), `[PGML10]` (a pool of `max: 1` runs a migration that takes a pooled
    client; fails with the lock connection taken from the pool); api-server `[MR10]` (the unlocked-engine warning,
    not on the dry run), `[MR11]` (fails once the rqlite migrations directory holds a migration while rqlite has no
    `withLock`).

### Test tooling: a development core starts after `just clean-test-data`

- `just clean-test-data` removes the one-time pass markers of the users directory (`accesses-token-protected.done`,
  `accesses-token-unprotected`, `accesses-integrity-wire-form.done`): the token marker written under the test key
  made a development core refuse to boot (`ForeignTokenKeyError`). It also stops this checkout's rqlited (only the
  one `storages/engines/rqlite/scripts/start` launched: the pid file's process must name this checkout's data
  directory, so another checkout's rqlited, a running master's or a reused pid is never signalled) and leaves it
  stopped, so `bin/master.js` can spawn its own on the same ports; the test recipes start it again
  (`scripts/test-rqlited start` from `scripts/components-run`, sequential mode; also the coverage and backup round
  trip tools). Something else answering on the port still gets the keyValue-only reset.
- `check-config` CLI tests: each check's child process is killed after 90 s instead of 30 s (a check took over 30 s
  at a load average of 40), and the tests no longer carry a 60 s mocha timeout that a test running several checks
  could hit first.

### PostgreSQL: time sorts with a tie-breaker, served by `(user_id, time, id)` indexes

- `localUserEventsPG.ts` `buildEventQuery` and `UserAuditDatabasePG.ts` `buildSelectQuery`: when the last sort key
  is `time`, the sort ends with `id` (`eventid` for audit) in the same direction. Equal-time rows used to come back
  in scan order, which differs between plans (top-N heap sort, full sort, backward index scan), so `skip` pages
  could repeat or miss rows. Tests `[EGLT1]` (now on PostgreSQL too, 48 events over 6 times), `[EGLT2]` (the same
  on PostgreSQL with the time index dropped, so the planner sorts) and `[PGTI5]` (audit pages, plain and streamed,
  with and without the index). With the index present, a backward index scan hands ties over in index order and
  hides a missing tie-breaker; `[EGLT2]` and the no-index `[PGTI5]` cases fail with the tie-breaker disabled.
- New `src/timeIdIndexes.ts` + migration `20261127_130000_time_id_indexes.js`: `idx_event_time_id` /
  `idx_audit_time_id` built `CONCURRENTLY` (an invalid leftover, or an index of that name with other columns, is
  dropped and built again; one being built by another session stops the run), then `idx_event_time` /
  `idx_audit_time` dropped `CONCURRENTLY` (same leading columns: every use of the old index is served by the new
  one). The whole run holds a session advisory lock of its own on one dedicated connection (an index being built
  concurrently reads as invalid, so two unserialized runs could drop each other's build and leave a table with no
  time index). The lock is polled with `pg_try_advisory_lock`: a session waiting in `pg_advisory_lock` holds a
  snapshot that the holder's concurrent build waits for, through a lock session waiting for nothing, so PostgreSQL
  detects no deadlock and both wait for ever (seen in the test). The run sets `statement_timeout` and
  `lock_timeout` to 0 and logs before each build. The
  schema DDL builds the new indexes only on a database holding neither them nor the old ones (fresh), so a boot
  never builds them without `CONCURRENTLY`. Tests `[PGTI1]` to `[PGTI4]`,
  `[PGTI6]` (two runs at once: each index built once, a third connection sees a valid time index at every look;
  fails with the lock removed), `[PGTI7]` (new index present, old one only dropped), `[PGTI8]` (other columns).
- Measured on 1 million events and 1 million audit records (5 users, 20 rows per time value, 50 streams), median
  of 7, before (time sort, `(user_id, time)`) / after (time + id sort, `(user_id, time, id)`): one stream limit 20
  17.0 / 15.5 ms; one stream limit 500 109.6 / 110.5 ms; two streams + time frame limit 20 12.6 / 11.1 ms; skip 5000
  limit 20 3.3 / 3.6 ms; no filter limit 20 0.06 / 0.05 ms; audit limit 20 0.06 / 0.04 ms; audit skip 5000 3.0 /
  3.4 ms; audit one access limit 20 231 / 250 ms. Same plans, no sort step added (without the new index the id
  sort made a restricted page of 20 three to four times slower). Migration: 3.4 s (events) + 3.3 s (audit);
  second run 3 ms.

### SQLite: `events.get` with a stream filter no longer slows down as the stream grows

- `storages/engines/sqlite` `UserDatabase`: a page sorted newest first, with a stream filter selecting fewer
  full-text candidates than the probe cap (20 000), read every candidate row and sorted them before `LIMIT`, so a
  restricted `events.get?limit=20` grew linearly with the events of the queried streams (measured 4.6 ms at 2 400
  candidates, 30 ms at 18 000), then dropped to 2.4 ms once the cap switched to the `time` index walk. Such a page
  now first walks the `time` index over the newest rows only (budget: at most half the candidates, four times the
  uniform estimate; bound read on the `time` index alone, `INDEXED BY events_time`), and runs the rowid set when
  that walk does not fill the page. Measured on 16 000 to 32 000 rows: 1.1 to 2.2 ms instead of 4.6 to 30 ms; a
  stream holding only old rows pays the rowid set plus the bounded walk (10.1 vs 8.6 ms on 55 000 rows) instead
  of the 58 ms of an unbounded walk. Ascending pages and the at-cap plan are unchanged; same rows as the rowid set
  (tests `[SQQPB]`, `[SQQPC]`). `ANALYZE`, a WAL checkpoint, an FTS `optimize` or a larger page cache changed
  nothing measurable. Test hook `_setBoundedWalk`.
- SQLite, events sharing a `time`: the time sort had no tie-breaker, so equal-time events came back in an order
  that depended on the plan (ascending rowid from the sorted rowid set, descending from a walk of the `time`
  index). A read paged with `skip` could switch plan between pages (the bounded walk for the first pages, the rowid
  set deeper), and then repeated some events and missed others. The time sort now ends with `rowid` in the same
  direction (the `time` index's trailing key, so the walks keep the index with no temporary sort): pages over
  equal-time events no longer repeat or miss rows (tests `[SQQPC]`, `[EGLT1]`). PostgreSQL: see the
  `(user_id, time, id)` entry above.
- Through the API (one core, 2 workers, one user seeded with 16 000 events, then events created in 2 of the
  restricted streams): restricted `events.get?limit=20` went 12, 19, 27, 35, 43, 51 ms from 2 400 to 17 500
  events in those streams, then 5.6 ms past 20 000; now 4.3 to 5.9 ms throughout. A personal
  `events.get?limit=500` also had every event of the account as a candidate (its stream filter lists every
  stream): 85 ms until the account held 20 000 events, 19 ms after; now 19 ms from the start.

### Restore cache invalidation, deterministic cache test, performance seed failures

- `messages`: `pubsub.flushPublished(timeoutMs)` (tcp transport `flushPublished`) lets a short-lived process wait
  until the broker routed what it published: a `sub` to a one-off scope sent after the publications, its `subok`
  answered in order on the same connection. Returns `routed`, `alone` (this process is the broker, nobody else
  connected) or `unreachable` (not connected now, or no answer in time); no wire protocol change.
  `bin/backup.js` restore calls `cache.unsetUserById` for every account it wrote (restored, rolled back, emptied,
  failed rollback), then `flushPublished(5000)`; test `[RCBC]` restores into the running test core and reads at
  once.
- Cache test `[FELT]` counts the stream storage reads (`storageLayer.streams.find`) instead of timing calls: a
  miss reads, a hit reads nothing and returns the same tree, every call reads with the cache off. Runs on both
  engines and in CI (the SQLite and `IS_CI` skips are gone).
- `tools/performance/datasets/seed.js`: events are written 16 at a time (the per-access in-flight ceiling is 32
  per worker: the 100-call batches got 429 for a fifth to a third of the events, silently) with 429 retries; any
  failed write is listed by reason at the end and the seed exits 1. `apiCall` throws on every non-2xx answer,
  including one without a JSON error body. README: registration on a fresh core (setup finished or
  `setup.registrationWhilePending: open`).

### Access tokens and session ids at rest: keyed hash plus encrypted copy

- `components/business/src/accesses/tokenProtection.ts`: the protection object injected at storage init (contract in
  `storages/interfaces/_shared/tokenProtection.ts`). Four keys HKDF-derived from the key root
  (`auth.accessTokensKey`, else `auth.adminAccessKey`; none throws, no unkeyed fallback), labels
  `access-token-hash-v1`, `access-token-enc-v1`, `session-id-hash-v1`, `session-id-enc-v1`. Access hash
  `kid + '.' + base64url(HMAC(userId | 0x00 | token))`; session hash without user id. The envelope is the version-2
  at-rest envelope of `acme/AtRestEncryption.ts`, its context binding the user id and the hash
  (`access-token:<userId>:<hash>`, `session-id:<hash>`). The `kid` (8 hex chars) identifies the key root.
- The engine classes are the only place that knows the stored form; items above them are unchanged (integrity is
  computed on the item, so its values do not change). PostgreSQL: `AccessesPG` writes `token_hash` / `token_enc`
  (`token` stays NULL, the column goes in a later release) through the new `BaseStoragePG.toStorageItem` hook, maps
  `token` conditions (`=`, `$eq`, `$ne`, `$in`, `null`, also inside `$or`) to the hash and `token` updates (`plain`,
  `$set`, `$unset`) to the pair, opens on read and throws `TokenUnreadableError` (with `accessId`) when the copy
  does not open. SQLite: the same in the JSON `data` column (`tokenHash`, `tokenEnc`); `BaseStorageSQLite`
  threads the database's user id to `rowToItem` / `itemToRow` / `buildWhere` (`UserBaseStorageDb.userId`) and has
  an `onUserDbReady` hook, used by accesses for the first-use conversion and the foreign-key check. The uniqueness
  check of `AccessesSQLite.insertOne` compares hashes. `SessionsPG` / `SessionsSQLite` key the row by the hash of
  the id, with `id_enc`.
- PostgreSQL migrations `20261127_120000` (columns, `idx_access_token_hash` unique on `(user_id, token_hash)` for
  live heads, `idx_access_token_clear` for the probe), `20261127_120100` (conversion pass), `20261127_120200` (drops
  `idx_access_token`). `SCHEMA_SQL` creates the columns on fresh installs and no longer the clear-token index.
- `storages/engines/*/src/tokensAtRest.ts` (barrel: `storages.getTokensAtRest()`): `protectTokensAtRest` (guard,
  then conversion; master before workers fork, `bin/migrate.js up`, the PostgreSQL migration),
  `probeTokensAtRest`, `tokensAtRestStatus`, `unprotectTokensAtRest`, `rekeyTokensAtRest`. Per-row compare-and-set
  statements on PostgreSQL (keyset batches of 1000), one transaction per user database on SQLite.
  `bin/access-tokens.js` drives them.
- Cache: the `UNSET_ACCESS_LOGIC` broker message carries `accessId` only; the receiver evicts the token its own map
  holds for that id (messages with `accessToken` still accepted).
- Start: `tokensAtRestAtBoot` (`storages/interfaces/_shared/tokenProtection.ts`, called by `bin/master.js`) runs the
  pass and warns when access rows were left in clear (`accessesSkipped`, PostgreSQL); with
  `migrations.autoRunOnStart: false` it refuses to start while the probe reports rows the serving path will not
  convert (PostgreSQL: columns there, rows in clear; SQLite: the `unprotect` marker present), and only warns while
  the columns are missing.
- Rollback state on SQLite: `unprotect` writes `accesses-token-unprotected` in the users directory first; while it
  is there, `initStorageLayer` does not convert sessions and `AccessesSQLite.onUserDbReady` only runs the
  foreign-key check (the handle is not marked ready), so `status`, `bin/backup.js` and other tools leave the rows
  in clear; `protectTokensAtRest` removes it before converting. The first-use conversion compares and sets on the
  whole stored data, converts a number or boolean legacy token to its string, and leaves (and logs) any other
  non-string token.
- PostgreSQL `unprotect` opens only rows without a clear token (a clear token with a stale pair keeps the clear
  token and loses the pair) and names the live accesses sharing a token when the clear-token index cannot be
  created; `rekey` names the access when its token is already held under the configured key; `status` lists the
  access rows in clear (`accessesInClear`, at most 100). `SessionsPG` passes a hashing failure to the callback.
- The openers accept version-2 envelopes only. A `token` condition inside `$or` takes a plain value (an operator
  throws, both engines). `auth.accessTokensKey` joins the optional secrets of the boot validation.
- Storage interface: `baseStorage` goes to version 2 (`storages/interfaces/versions.ts`, the PostgreSQL and SQLite
  manifests, history in `storages/interfaces/README.md`): an engine written for version 1 keeps tokens in clear and
  has no `getTokensAtRest()`, so the boot refuses it.
- Not in this change: CMC `clientData` credential URLs, the user-level CMC retry queue, one-time shared secrets and
  backup files keep tokens as they did. The `/reg/access` polling state is master memory only (`cluster_kv`, never
  on disk). The access `integrity`, pending deletion notices and deleted accesses: see the entry above.
- Tests: `[TKPA]` (business unit, `[TKPA4]` envelope version, `[TKPA5]` optional secret), `[TKBT]` (start logic,
  same file), `[TKAR]` with
  `[TKST]`, `[TKSS]`, `[TKMG]`, `[TKTL]`, `[TKSQ]` (`components/storage/test/unit/accessTokensAtRest.test.js`, both
  engines, raw rows asserted), `[TKAP2]` (cache).

### PostgreSQL unindexed-user guard: per-user advisory lock

- `storages/engines/postgresql/src/unindexedWritesGuard.ts`: `refuse_unindexed_user()` takes
  `pg_advisory_xact_lock_shared(LOCK_CLASS, hashtext(user_id))` then probes `users_index` without a row lock (two
  statements, so the probe's snapshot follows the wait); outside READ COMMITTED it keeps `FOR KEY SHARE`. New
  `lock_user_index_removal()` + trigger on `users_index` take the exclusive lock. Install order: removal side first;
  if it cannot be installed, the insert function gets the row-lock body (`ROW_LOCK_FUNCTION_SQL`) so no state leaves
  a hole. Outcome key `users_index`. `usersLocalIndex.ts` unchanged; the audit insert keeps its row lock.
- Tests `[PGAL1]` to `[PGAL9]` (`storages/engines/postgresql/test/unindexed-user-guard.test.js`): one shared lock and
  no tuple lock per insert, removal holds inserts back, read committed and repeatable read, id change versus
  rename, boot repair, previous body coexistence, colliding keys, concurrent writers versus an erasure, install
  order and the row-lock fallback on each failure of the removal side. `[PGUG*]` unchanged.
- Bench (`[PGUC]`, `BENCH_GUARD_BODY=rowlock|advisory`, 3 alternating runs at 1 to 32 writers, macOS arm64, load 4
  to 31 during the runs). Advisory body: MultiXacts per insert 0 at every writer count (row lock: 0.1 to 0.99 on one
  account from 4 writers); one account against separate accounts, mean trigger time ratio 0.95 to 1.16 at 8 to 32
  writers (row lock 1.0 to 3.3), p99 at most 107 us (row lock up to 879 us); no `MultiXactGen` or heavyweight
  advisory-lock wait, 0 deadlocks, 0 errors; `LWLock:LockManager` on one account at most 0.31 backends per sample
  above separate accounts at 32 writers. Single writer: median trigger time 2 to 4 us above the row lock (13 to 20
  us), about 0.15 % of an API event. `[PGUC1]` through the API: the trigger is 0.05 to 0.54 % of a writer's event
  time. Lock-table bound: the operator note in `CHANGELOG-v2.md` and the guard's header.

### Storage engines: interface method pins

- `storages/test/interface-method-pins.test.js` pins, per storage type, the interface version next to the engine
  module's required exports and each interface's required methods (read from the live validators). A contract
  change without a matching version decision and table update fails the suite with a message saying what to bump
  and update. Tests `[IFPA]` to `[IFPD]`.

### Cache: evaluation memo, deletion records bust the stream tree

- `components/cache/EVAL-2026-11-27.md`: cache on vs off under PostgreSQL and SQLite (throughput, latency, stream
  table reads per request, invalidation paths, the `[FELT]` threshold). Outcome: keep the cache on both engines.
- `createDeleted` of the local streams store (PostgreSQL and SQLite) now busts the user's cached stream tree and
  access logic after its write, like the other stream writes; marking a live stream deleted left it in the cached
  tree until the max age. Only reachable through `mall.streams.create` with a `deleted` timestamp (test fixtures).
  Test `[CDLB]`.

### Administration portal settings: internals

- `business/src/admin/config.ts`: `describeAdminConfig` also validates `portal.url`, `portal.spaces` and
  `portal.modules.{disabled,order}` (boot and `bin/check-config.js` through the same validator); `portalUrl()` returns
  `portal.url` when set, so the `/system` origin rule accepts that portal's origin; `portalSettings()` and
  `portalServiceInfo()` build the settings answer and the service-info field.
- `portalDefaults.ts`: `portalPagesUrl()` takes no topology (one relative-base build per version), plus
  `PORTAL_APP_ID` and `PORTAL_SPACES`. Method `system.portalSettings.get` (public, not audited) in `systemAdmin.ts`,
  its row in `system-permissions.ts`; the four keys are classified public / platform for the effective config; the
  service-info result schema accepts `portal`. Tests `[ADCF8]`, `[ADCF9]`, `[ADMS26]`, `[ADMS27]`, `[SN14]`,
  `[INWPN]`; init snapshots updated.
- `system.portalContext.get` gives `core.url` through `platform.coreIdToUrl()`, as `system.listCores` does
  (`[ADMS16]`).
- `hostedSitesIngress.ts` `rewriteLocation()` resolves the upstream `Location` against the request target and
  answers null (the proxy then answers 502, logged as a warning) when it leaves the upstream base (`[HSTL]`).
- `bin/check-config.js`: the dnsLess shared-origin warning for the portal (`[CKPS1]`, `[CKPS2]`) and the clear-text
  portal origin warning (`[CKPS3]`). `[ADMS28]`: a session call from the `portal.url` origin, and look-alikes.

## 2.0.0-rc.91 - 2026-11-27

### Storage engines: interface versions checked at boot

- `storages/interfaces/versions.ts` gives each storage type an interface version (all 1). An engine's
  `manifest.json` declares the version it implements per storage type (`interfaceVersions`; a type left out counts
  as 1), and `storages/pluginLoader.ts` refuses to start when a discovered engine's version differs from the
  server's, lower or higher, before loading the engine's code, naming the engine, the type and both versions. Every
  discovered engine is checked, selected or not: an outdated engine folder left under `storages/engines/` stops the
  boot once a version moves (update or remove it). The six in-tree engines declare 1; nothing changes for them.
  Bump policy and history: `storages/interfaces/README.md`. `storages/README.md` rewritten from the loader (it named
  factories, files and config keys that no longer exist). Tests `[IFVA]` to `[IFVH]`.

### MFA: strict session kind in `mfa.confirm` and `mfa.verify`

- `api-server/src/methods/mfa.ts`: `mfa.confirm` accepts an enrolment session only and `mfa.verify` a login session
  only, by strict equality on `context.kind`; a session without a kind is refused by both (`invalid-access-token`).
  Every session is tagged when opened (`mfa.activate`: `enroll`, `auth.login`: `login`), so nothing a client holds
  changes. Test `[MSKD1]`.

### Config layers: platform-wide keys only in `default-config.yml`

- `config/production-config.yml` no longer carries the `auth` block (`sessionMaxAge`, `passwordResetRequestMaxAge`);
  both are in `config/default-config.yml` with the same values. `[CFCA]` (business, effective config) builds the
  document with and without the production base layer and requires the same value for every platform-scoped key and
  the same platform digest; `[CVLY2]` pins the base layer's top-level keys to `env`, `http`, `logs`.

### Install wizard deltas: internals

- `components/business/src/admin/portalDefaults.ts`: the default portal of this core release (Pages base, version,
  contract, default site name) and the URL / CSP helpers `bin/init.js` writes the `hostedSites` entry from. Release
  checklist: bump `PORTAL_VERSION` to the portal version published for the release, before the tag.
- `bin/init.js` validates the portal entry with `describeHostedSites` (the boot validator) and initialises the
  cluster CA holder in process through `cliOps.initCaHolder` (config merge off: the keys are in the generated file).
- `[INWP]` tests in `components/api-server/test/init-wizard-cli.test.js`, with structure snapshots under
  `test/fixtures/init-wizard/` (`UPDATE_INIT_SNAPSHOTS=1` rewrites them); `default-dnsless-before-portal.json` was
  recorded with the wizard as it was before these steps.

### CI: cosign-installer 4.1.4, cosign held at 2.6.5

- `.github/workflows/ci.yml`: `sigstore/cosign-installer` v3.9.1 -> v4.1.4 (pinned by commit), with
  `cosign-release: v2.6.5` so the image signatures keep the cosign 2 format (installer 4 defaults to cosign 3, which
  writes the new bundle format to OCI referrers). The verify command for pullers is unchanged.

### Audit: `account.deleted` and `account.restored`; a restore under `keep` keeps the trail

- New `components/business/src/auth/accountAudit.ts`: `recordAccountDeleted(userId, { trigger, ip?, accessId? },
  config)` and `recordAccountRestored(userId, { snapshotMs, target, afterErasure? }, config)`, on the pattern of
  `recordAccountCreated` (never throw; audit off or not initialised: nothing; a failed write is logged and counted
  by `eventForUser`). `ACCOUNT_EVENT_TYPE` is defined there and re-exported by
  `api-server/src/methods/helpers/accountCreationAudit.ts`. `recordAccountDeleted` writes only when
  `audit:onUserDelete` is `keep`, takes the trigger from a closed list (`deletionWordsOf`: any other word is written
  `unknown`) and keeps the address and the access for the trigger `holder` only. `backupDateOf` leaves the date
  out when the snapshot is not finite, before 2000 or more than a day ahead.
- `business/src/auth/deletion.ts`: recorded step `recordAccountDeleted`, after `runTeardownSteps` and before
  `deleteUserFiles`; the trigger is read as `writeErasureLedger` reads it (one private `#triggerOf`), the address
  and the access only for a personal access of a deletion that is not the admin key's; it always continues. A
  resumed erasure that lists the step skips it; one recorded before this change runs it at the resume. The
  teardown steps before it (CMC relationships, delegations) act on other accounts.
- `business/src/backup/RestoreOrchestrator.ts`: `_restoreSingleUser` keeps per account (`restoreFacts`, by the id
  restored under) the backup's snapshot, whether the id was an account of the core and the erasure overridden or
  withdrawn; `recordRestored(accounts)` writes the records once each (no `ledgerConfig`: nothing). Called at the end
  of `restoreUser` / `restoreAllUsers` unless `deferRestoredStamp`, in the `catch` of `restoreAllUsers` and of
  `restoreUser` (a failure after the account's data was restored) for the accounts kept (deferred or not), and by
  `bin/backup.js` after `--verify-integrity`, beside `stampRestored`; the `import` of the helper is inside its
  `try`. `_clearUserData` (overwrite, roll-back, cleanup of a failed restore) no longer calls
  `auditStorage.deleteUser` under `audit:onUserDelete: keep` (`_keepsAuditTrails`), except with `accountRemoved`
  (the `'removed'` roll-back, the cleanup that releases the index entry) for an id in `auditTrailsCreated`: under
  `keep`, `_importUser` records before any write whether the id had a trail (`_hasAuditTrail`: the audit file
  exists for a file-backed audit, `existingPathForUser`, nothing opened; else `countEvents() > 0`; a failed check
  counts as a trail).
- SQLite `AuditUserDatabase.importAllEvents`: `INSERT ... ON CONFLICT (eventid) DO NOTHING` (prepared on first
  use), the PostgreSQL audit engine's behaviour; the audit interface states it. The events import
  (`UserDatabase.importAllEvents`) stays strict: an id already stored throws. One code path (`importRows`).
- `audit/src/Audit.ts`: `eventForUser(..., kind, waitMs)`: with `waitMs`, the storage write is raced with a timer;
  past it the record is counted lost (`storage-write-failed`) and the call throws, the late answer is swallowed
  (logged, never counted again). `accountAudit.erasureRecordWait.ms` (10 s) bounds `recordAccountDeleted` and the
  sweep's `auditErasure` (tests change it). Edge left as is: a restore that fails after withdrawing a stopped
  erasure puts it back (`_putBackErasures`, steps not kept), and under `keep` the sweep's completion writes a
  second `account.deleted`, with no restore record between them.
- `api-server/src/methods/helpers/autoDeletionSweep.ts`: the audit copy of the sweep's erasure record leaves out
  `username`.
- `audit/src/ApiMethods.ts`: `account.deleted`, `account.restored` in `ALL_METHODS`, not in
  `WITHOUT_USER_METHODS`. `audit/src/breachScopeReport.ts`: the dead `account.delete` class entry removed (no such
  method), `ACTION_CLASS` exported for its test.
- Tests: `[AADL1-5,7-9]`, `[AADLD]` (`api-server/test/audit-account-deleted.test.js`), `[AADL6]` (sweep),
  `[AADLA]` (`AuditFilter`), `[AADLB]`, `[AADLE]` (`breachScopeReport`), `[AADLC]` (method classes; `[AUG8]` lists
  `account.restored` as `other` on purpose), `[AARS1-9]`, `[AARSA]`, `[AARSC]`, `[AARSD]`, `[AARSE]`, `[AARSG]`
  (a trail the restore created, removed with the account), `[AARSF]` (`restoreUser` failing late)
  (`api-server/test/audit-account-restored.test.js`), `[AARSB]` (audit storage conformance, both engines), `[SQIM]`
  (SQLite: events import strict, audit import skipping), `[AADLF]`, `[ADSW28]` (a write that never answers). The step
  lists of the erasure tests hold the new step; `[AGPE3]` counts the deletion record; `[ADSW17]` checks the username
  is gone.

### Mail switches: one reader

- `components/business/src/emails/mailCapability.ts`: `mailSwitchKey`, `isMailKindSwitchedOn` /
  `isMailKindSwitchedOnInConfig` (fail-closed on a non-boolean value) replace the per-site decodes of
  `services.email.enabled` (reset, welcome, MFA, external-id and auto-deletion mails, `service.info`,
  REQUIRED_WHEN, `bin/check-config.js`; `mailSwitchedOn` removed); `describeEmailSwitches` is the boot and
  check-config refusal of the former object form, over every config scope. Config classification and the pinned
  wildcard-leaves fixture follow the new keys.

### Platform setup and administrators: internals

- `components/business/src/admin/`: `permissions.ts` (the permission names, a public contract), `codes.ts`
  (Crockford base32 codes, base64url tokens, SHA-256 keys, constant-time comparison), `store.ts` (the platform-store
  keys), `setupState.ts`, `sessions.ts`, `roles.ts` (role rows, claim codes, the last-owner guard
  `LastOwnerError`), `config.ts` (validation and derived URLs; the portal address comes from `portalDefaults.ts`),
  `setupBoot.ts` (the master boot step), `setupChecks.ts` (the checks of the setup page), `capabilities.ts`.
- Platform store: `PlatformDB.setPlatformKvIfAbsent` (first writer wins) on rqlite (`INSERT OR IGNORE`) and
  PostgreSQL (`ON CONFLICT DO NOTHING`), and `PlatformDB.replacePlatformKvIfValue` (compare-and-set, or delete when
  `next` is null: `UPDATE` / `DELETE .. WHERE key = ? AND value = ?`, `rows_affected` / `rowCount`). Every write of
  `setup/state` and `admin-role/` rows goes through `admin/store.ts updatePlatformKv` (compare-and-set, retried), so
  a `ready` state never goes back to `pending` and concurrent role writes all land; a revocation that leaves no
  lasting owner because of a racing one is undone (both fail). Conformance `[PLKV13]`, `[PLKV14]`, `[ADKC]` (both
  engines, `[ADKC17]`, `[ADKC18]` for the races), `[MPKV]`. Two new required methods: the `platformStorage`
  interface version goes to 2 (`storages/interfaces/versions.ts`, the `postgresql` and `rqlite` manifests,
  history in `storages/interfaces/README.md`); an engine maintained elsewhere must implement both and declare 2.
- `bin/migrate-platform.js` carries `setup/state` and `admin-role/`, and copies the TTL rows of codes and sessions
  like every other row (hashes only: no secret moves; a live code or session stays valid on the new engine).
- `mfa.verify` stamps the second factor of a sign-in in the home core's local key-value store, one entry per
  account (`admin-mfa-sign-in/<userId>` holding the SHA-256 of the released token, TTL `admin.session.ttlMinutes`):
  the personal access does not record it.
- A new role row carries `sessionsRevokedAt` (sessions left from an earlier, deleted row stay refused); renewal
  reads then rewrites the session row (no window where it is missing); a step-up stamp up to 60 s ahead of the
  core's clock is accepted. Account deletion: the deletion guard `admin-last-owner` and the teardown step
  `admin-role` (role row deleted, `force`), registered by `methods/systemAdmin.ts`.
- `middleware/src/isAdminKey.ts isAdminKeyInFullScope`: the admin key outside `/system` (account deletion,
  `/reg/records`, `/reg/admin/*`), refused under `break-glass`; the gate refuses the key on an unlisted `/system` path
  under `break-glass`. The own origins of the setup page include the request's host under both schemes.
- `middleware/src/adminAuth.ts`: the `/system` gate (admin key, administrator session, setup session) reading
  `api-server/src/routes/system-permissions.ts` (one entry per route; `[SYPM]` fails on a route without one), the
  origin rule, and the `ownCors` branch of `commonHeaders` for portal calls. `routes/system-setup.ts` +
  `methods/systemAdmin.ts`: the routes; `routes/setup-page/`: the static setup page.
- `auth.login`: the trusted-app check also passes for the setup page (app id `pryv-setup-page`, own origin, valid
  setup session, setup pending); `auth.register` refuses while setup is pending unless a setup session is sent or
  `setup.registrationWhilePending: open`.
- `bin/master.js` runs the setup step in the master process; `bin/admin.js` is new; `bin/check-config.js` checks the
  new keys; `bin/init.js` writes `setup.codeHash` and mirrors the keys in its appendix.
- Tests: `[ADMS]` (routes, page, checks, setup-page sign-in, admin-key finish, app tokens refused, regrant,
  account deletion), `[SYPM]` (with `[SYPM5]`, break-glass outside `/system`), `[ADMC]` (`bin/admin.js`),
  `[ADKC16]` (last-owner guard), `[ADAU11]`, `[ADAU12]`, `[INWPL]`, `[INWPM]`, plus the business and middleware
  units.

## 2.0.0-rc.90 - 2026-11-26

### rqlite reads without an answer

- `DBrqlite.query`: at every level, HTTP 503, a top-level `error`, no `results[0]` (also a body without `results`,
  which threw a `TypeError`) or a failed connection to `rqlited` throws `RqliteNoAnswerError` (message
  `rqlite query got no result at level <level|default>: ...`); an answered result without rows stays `[]`; an SQL
  error and another HTTP failure keep their plain `Error`. A no-answer is sent again every 100 ms for
  `readWaitMs` (instance field, from `storages.engines.rqlite.readWaitMs`, default 3000, checked at construction;
  0 = one attempt), then thrown; after a read that used its whole wait, later reads make one attempt until a read
  at a level other than `none` is answered (private latch; a node-local read is answered without a leader). The
  wait bounds the new attempts, not one in progress (no fetch timeout: a large read is not cut short). Limits:
  requests already waiting when an outage starts each wait their full time (the first to time out sets the
  latch), and the latch is per process (each API worker and the master). `setUserUniqueFieldIfNotExists` reads
  back at `strong`; `bumpWindowedCounter` keeps `now + 1000` when its read-back gets no answer.
  `RqliteNoAnswerError` is exported.
- New `storages/interfaces/platformStorage/noAnswer.ts`: `isPlatformNoAnswer(err)` (by `name`, through
  `innerError` / `cause`), used by `errors` (`unexpectedError` maps it to 503 `api-unavailable` with
  `Retry-After: 2`, `logError` logs it at warn; the constants are exported), the api-server error middleware
  (a raw no-answer passed to `next`, e.g. by `checkUserCore` or `routes/reg/legacy.ts`, goes through
  `unexpectedError`), `ingressGuard.failIngress` (503 + `retry-after`, warn), `routes/reg/records.ts` (passes it to
  `next`), `oauth2` (`guardRoute` answers 503 `temporarily_unavailable`; `revocation.otherCoreIds` rethrows it),
  `dns-server` (`start` with the periodic refresh on: a first unanswered refresh is retried every second until it
  succeeds, and meanwhile a lookup miss is SERVFAIL, `#runtimeRecordsLoaded`), `business` (`AcmeOrchestrator`
  logs it as a retry). `Platform._readCoreUrlsAtInit` (called by `init`): on a multi-core core a no-answer of the
  first core URL read is left to the 30 s timer; any other failure, or a single core, stops the boot.
- Config: `readWaitMs` in `default-config.yml`, the engine manifest, the effective-config classification, the
  `bin/init.js` appendix and `INSTALL.md`.
- `Platform.selectCoreForRegistration`: a hosting asked for and served by no available core throws
  `invalid-parameters-format` (`data.reason` `hosting-unknown` / `hosting-unavailable`) instead of returning this
  core; `null` or `''` keeps the fallback. Hostings compare through the new `hostingKeyOf` (`core.hosting ||
  'default'`, `DEFAULT_HOSTING`), shared with `auth.hostings`; without a `hostings` configuration, `default`
  counts as no hosting asked.
- `errors.factory.unsupportedOperation` answers `ErrorIds.UnsupportedOperation` (501); the `@pryv/datastore` error
  factory is this one (`mall/src/helpers/storeDataUtils.ts`), so data-store refusals carry it too.
- Tests: `[RQNR1-8]`, `[RQRC6]` (default level now rejects), `[RQSI1]`, `[UNXP1-4]`, `[UNSO1]`, `[PUCC8]`,
  `[PCUR-03]`, `[DNNA1-4]`, `[ORNA1]`, `[ACML3]`, `[IGNA1]`, `[PNAH1-3]`, `[MCHR1-2]`, `[MC05C]` / `[MC06A]`
  (refusal instead of the fallback), `[MC05E-H]`, `[JUWH]` (id).

### OAuth: one removal for an unexchanged session

- New `components/api-server/src/methods/helpers/oauthSessionRemoval.ts`: `revokeOAuthSessionLocal(storageLayer,
  { userId, username, accessId, clientId })`, the former body of `revokeAccessLocal` in `routes/oauth2/sessions.ts`
  (find the client's OAuth session access, delete it, bust the user's cache, tombstone the breach-scope index row,
  release the alias if this session was its last holder, notify), which now calls it. `bin/master.js`'s
  expired-code orphan sweep calls it instead of its own find and bare delete (required inside the call, so a load
  failure is a failed revoke of the tick; the module does not load the OAuth glue). From the master, the cache bust
  and the notification reach the workers over the pub/sub broker.
- A failed alias release after the delete no longer fails the removal: it is logged
  (`oauth2:session-removal`, with the first 16 hex characters of the alias's SHA-256), since nothing retries it.
- `revokeExpiredCodeOrphans`: `revokeLocal` returns whether the access was there; the `[oauth-orphan-revoke]` count
  leaves out accesses already gone.

### Errors: data store errors of another copy of `@pryv/datastore`

- `factory.unexpectedError` maps an error of another copy of `@pryv/datastore` (marked with
  `Symbol.for('@pryv/datastore:error')`, or named `PryvDataStoreError`, with a string `id`) to the API error the
  core's own copy would have made, through the same factory functions. Every path that converts a non-API error
  goes through it (the mall's `throwAPIError`, `API.ts`, `MethodContext`).

### Audit: `account.created` in the new account's trail

- New `components/api-server/src/methods/helpers/accountCreationAudit.ts`: `recordAccountCreated(userId,
  { source, ip?, accessId? })` (never throws; audit off or not initialised: nothing; a failed write is logged and
  counted by `eventForUser`), `recordAccountCreatedStep(source)` (the chain step after `registration.createUser`,
  a no-op on `result.redirect` / `result.forwarded`), `ACCOUNT_EVENT_TYPE = 'audit-log/account'`. Wired in
  `methods/auth/register.ts` (`auth.register`), `methods/system.ts` (`system.createUser`) and
  `methods/helpers/delegationAccounts.ts` `provisionAccount` (same-core and cross-core
  `delegations.createAccount`, after `insertOne`). `ip` is kept for `registration` only; the access id is left out
  when it is the system id (no personal access made). `routes/auth/register.ts` keeps the signed client address of
  a forward on `context.registrationForwardClient`; on a forwarded registration the step uses only that value ('':
  no `ip`), never `context.source.ip` (the peer, the other core).
- `audit/src/ApiMethods.ts`: `account.created` in `ALL_METHODS`, not in `WITHOUT_USER_METHODS`; the
  undeclared-method error names `ApiMethods.ts`.
- `audit/src/breachScopeReport.ts`: `SERVER_RECORD_TYPES` (`audit-log/access`, `audit-log/account`) are listed, not
  counted as calls.
- `audit/src/validation.ts` `validateFunctions`: the dead `return ALL_METHODS_MAP[m]` inside a `forEach` is gone
  (a `for...of` checks the groups only, the behaviour it always had); `[GFCE]` asserted a refusal that never
  happened and passed only because its own `assert.fail` was caught: it now asserts the acceptance, `[GY6E]` uses
  `assert.throws`.
- The event type `audit-log/account` is in data-types (unpublished 1.4.0, with the other `audit-log/*` record
  types); the vendored catalogue (1.3.4) is unchanged: audit records are not validated against it.
- Tests `[AACR1-9]`, `[AACRC]`, `[AACRD]`, `[AACRE]` (`api-server/test/audit-account-created.test.js`), `[AACRA]`
  (`AuditFilter`), `[AACRB]` (`breachScopeReport`). `[AT04]` (`audit/test/acceptance/Audit.test.js`): a
  registration now gives two records, the `auth.register` call row (syslog only) and `account.created` (syslog and
  the new account's storage); the test waits for the audit writes, then asserts both exactly.

### CMC: one grant per relationship

- New `components/cmc/src/replacedGrants.ts`: `endReplacedGrants` (accepter side, called by
  `handleIncomingBackChannel` on the path bound to the writing grant once the stamp succeeded: older grants of the
  same role, counterparty and scope deleted through the mall, accept marked `replaced`, a replaced membership swept;
  a failed delete fails the delivery retryably, `cmc-back-channel-replace-failed`), `closeOutFormerPairing`
  (requester side, called by `handleIncomingAccept` on a re-pairing: `sweepRelationship` with the access as read
  before the heal, former invite stamped `revoked` + `replacedBy`), `isRePairing`, and the test seam
  `setOlderPeerForTests`.
- `handleIncomingAccept`: stamps `clientData.cmc.peerAcceptReceivedAt` (the accept's `created`, read by id on a
  retry) and refuses an older accept (`cmc-incoming-accept-superseded`, in `NON_RETRYABLE_REASONS`); the
  back-channel post is queued with `retryQueue.enqueueDelivery` on a retryable failure.
- Member ledger records carry `grantKey` (first 16 hex characters of the SHA-256 of the grant endpoint) and
  `viaAccessId`; `ledger.displace` keeps a former grant's record at a random id as `residual` / `grant-replaced`.
  `revokeRecords` skips a record of another grant, only lets the read-back settle a residual for a child of the
  sweeping grant, never after `peer-rejected`, and reports 401 as `residual` / `grant-gone`; snapshot records the
  ledger no longer holds are checked through the grant (`track: false`). `memberSweep.relationshipEnded` takes the
  ended access. `handleMemberAccess`: no read by id for a record of another grant, three-way namesake lookup,
  fallback child name, the trigger stream's own relationship first.
- `handleAccept`: a queued retry reads the stored trigger first and is refused (`CmcErrorIds.ACCEPT_WITHDRAWN`,
  non-retryable) when it carries `withdrawal`, or when a newer grant of the same relationship exists
  (`replacedGrants.newerGrantOf`); an own grant never paired is then deleted and its accept marked `replaced`.
  `CmcErrorIds.INCOMING_ACCEPT_SUPERSEDED` and `ACCEPT_WITHDRAWN` are new catalogue entries.
- `revokeRecords` settles a record already known unreachable (`residualReason` `grant-replaced` / `grant-unknown`)
  before it looks at the relationship; the ledger pass leaves those out of its residual batch;
  `relationshipEnded` leaves a keyless record `residual` / `grant-unknown` while its expiry is ahead. The
  close-out runs right after the heal. An unreadable accept age on a stamped relationship is a retryable failure.
  A terminal queued back-channel delivery drops the endpoint from its body.
- `handleAccept` 3d: a paired own grant completes the replay without delivering (`acceptedResult`); the own grant
  is judged and the relationship taken from the same read of the accesses (its stored stamps); the `replaced`
  marker only after the delete succeeded (else `cmc-handler-replaced-grant-delete-failed`, retryable); a deleted
  trigger refuses the replay. The delivery roll-back tests the back-channel on the grant as stored now
  (`currentGrant`) before any roll-back.
- Tests: `[CMCSA]` e2e `CSA05`-`CSA16` (`components/api-server/test/cmc-second-accept.test.js`), unit `CSA20`-`CSA47`
  in `components/cmc/test`; `[MR44]`, `[HMA11]`, `[HMA13]` updated to the new verdicts and fixtures.

### Accesses: closed feature names, account-field name guard

- `business/src/accesses/permissionSet.ts`: `FEATURE_PERMISSION_NAMES` (the closed set), `isKnownFeatureName`,
  `unknownFeatureMessage`, `findUnknownFeature`, and the `knownFeaturesOnly` option of `normalizePermissions`
  (strict at intake; `isFeaturePermission` and the default stay shape-only for stored data); `cmc` `validators.validate`
  takes the same option (set by the write hook except on inbox deliveries); `accountStreamPermissions.ts`
  `accountStreamIdForBareName`; `accesses.create` / `accesses.update` run the account-field collision check as a
  pre-pass before any stream is created.

### Tests

- `[CFE5]` no longer looks for a short secret (CI's PostgreSQL password, `pryv`) inside an answer whose host names
  contain it; it also asserts that each secret key is redacted.
- `[AUAB4]` (PostgreSQL audit engine) fills the audit read pool with one access per reader: the limit of one streamed
  audit read per access made it wait forever.

### Bundled rqlite 10.7.5

- `Dockerfile`, `storages/engines/rqlite/scripts/setup`: rqlite 10.7.5 and its per-arch sha256.
- `.grype-image.yaml`: the five `x/net` 0.59.0 exceptions are removed (the 10.7.5 binary carries 0.63.0);
  Grype reports nothing on `rqlited` for either architecture. The list is empty.

- `DBrqlite.execute`: an answer with a top-level `error`, or without `results[0]`, throws
  (`RqliteNoAnswerError`); `init` retries it until there is a leader (`initWaitMs`). Never sent again by
  `execute`: what was answered may have been applied. A failed registration releases its invitation token
  and its external id claim independently, and answers with the first failure. Reads: see "rqlite reads without an answer". Tests `[RQNA*]`.

### Audit: in-process calls, erased accounts, telemetry at stop

- `methods/helpers/auditedCall.ts` `callAudited`: runs an API method in-process and records it after
  draining, as batch and socket.io do (`localDelivery.ts`, `routes/reg/credentialHandoff.ts`,
  `routes/sso.ts`, `routes/oauth2.ts` `apiWrite`; `apiRead` stays unrecorded). `[IPAU0]` lists the only
  files that may dispatch without `methodCallback`. `resetAuditEnrichment` also serves `callBatch`.
- `methods/helpers/accessWriteAudit.ts`: `recordAccessWrite`, and `deleteAccessChainRecorded` for every
  deletion that is not the API route. The CMC and delegation writes are recorded once, where their accesses
  adapter is wired (`cmcMall.ts`); nothing changes in the two components. `[ASDWD]` pins where a chain is
  deleted and where access rows are written directly. `bin/oauth-client.js` initialises the audit for the
  purge (a warning, never a refusal, when it cannot). `deleteAccessChain` gains `onDeleted`;
  `revokeAccessLocal` tells whether there was a session to revoke. Tests `[ASDW*]` (`audit-access-writes`), and in
  `oauth2-registry-consent`, `oauth2-e2e`, `oauth2-registry-purge`, `oauth2-per-user-audience`, `AuditFilter`,
  `breachScopeReport`.
- `unknownFilterMethods` (`audit/src/validation.ts`), boot warning `[CVAF*]`.
- `UserAuditDatabasePG.createEvent`: `INSERT ... SELECT` from the locked `users_index` entry when
  `AuditStoragePG.refuseUnindexedUsers(true)` (set by `Audit.init` unless `keep`; without effect when the
  base storage is not PostgreSQL). `importAllEvents` is not guarded (restore).
  Cost (`test/bench/pg-audit-unindexed.bench.js`, idle Linux x86_64, audit pool 5, 40 alternating rounds of
  1000 records): one writer, about 3.4 ms per record, no difference; five writers, about 510 us without,
  +95 us (18 to 20 %) with, the same on one account and on five (no contention on the locked entry), of
  which the lock is about 25 us and the guarded statement the rest.
- `Audit.ts`: a refusal of an erased account is a `warn`, not a loss (`erasedAccountRefusal.ts`).
- SQLite base with PostgreSQL audit: `refuseUnindexedUsers` answers false, so `Audit` checks the erased mark of
  `userLocalDirectory` before a write (an account erasing itself in a batch always left its `callBatch` record
  there). Boot warning for the pairing (`[CVAE*]`). New recipe `just test-sqlite-pg-audit` (with
  `resolveTestAuditEngine`), in CI for the audit component; `[AUAB*]` now run on any PostgreSQL audit.
- SQLite: `getAllActions` / `getAllAccesses` are on `AuditUserDatabase`, the class of the audit files only; the
  users' own events files use `UserDatabase`, without them. `[AUSC*]` pins what the audit can reach.
- `workerStop.ts` (API worker): the CMC loop drain and the telemetry flush share one signal hook, one bound
  and one re-raise; `emitter.shutdown` waits for a send in progress.
- `bin/server` on SIGINT: exits once `workerStop` is done (`isStopping`, asked after every listener ran).
  `emitter.defaultSend`: `AbortSignal.timeout`. New user-resolved audit action `sso.failed`.
- Tests `[IPAU*]` (`in-process-audit`, `sso-e2e-seq`, `oauth2-registry-consent`, `oauth2-e2e`), `[AGPE*]`
  (`audit-erased-account`), `[AGPG*]` (PostgreSQL storage), `[WSTP*]` (`unit/worker-stop`), `[OBSF*]`
  (`observability`). `[SD02]`: its hook starts two servers, 30 s instead of 5 s.

### Lost audit records

- `components/audit/src/lossCounter.ts`: counts per process, by kind and cause; tells the observability
  facade (`recordAuditLoss`) and, from a cluster worker, the master. Counting is guarded, synchronous and in
  memory. Only the audit object counts (`Audit.ts`: `eventForUser`, and the part of `validApiCall` /
  `errorApiCall` before it); callers log, they never count. The one exception is the OAuth event dropped
  before the audit object (`oauth2/src/audit.ts`).
- `lossAggregator.ts` (master): totals of the core, answers a worker's status request;
  `methods/helpers/auditStatusIpc.ts` (worker): 2 s, then its own counts.
- Observability allow-list: metric `audit.records.lost`, two closed label lists (pinned equal to the audit
  component's by `[ALRS1]`).
- `validApiCall` / `errorApiCall` finish their tracing span when the write fails or the record cannot be built; a tracing
  error no longer replaces the audit error.
- Tests `[ALRS1]`..`[ALRS4]` (`observability.test.js`), `[ALRC1]`..`[ALRCA]`, `[ALRW1]`..`[ALRW8]`
  (`audit-lost-rows.test.js`, `[ALRW6]` on a real cluster).

### Batch audit writes

- `methods/utility.ts` `callBatchApiFn`: the per-call audit runs outside the call's `try`, through
  `auditBatchedCall`, which catches and logs a failed write (success and error audits alike); order kept:
  call, drain, count, audit. Tests `[BAUF1]`..`[BAUF5]` (`batch-audit-failure.test.js`).
- `socket-io/Manager.ts` audit-failure logs `warn` to `error`; `methods/delegations.ts` logs the audit
  failure at `error` with the error object (the stack was dropped).

### Test diagnostics

- boiler `SyncFileTransport` (`logs:fileSync`, the test trail `var-pryv/logs/test-sync.log`) writes each
  entry's context, masked, as the `logs:file` transport does: an `unexpected-error` line used to carry
  only its reference, the inner stack was lost. Test `[BLFS3]`.
- Audit `[AT61]` filtering hooks get a 20 s timeout: each writes up to one audit row per API method, one
  committed insert each, which passes the suite's 2 s while another workload keeps the disk busy.

### Mandrill merge-tag language

- `mailCapability.ts` `describeMergeLanguage` (problems + warnings), used by the boot validation
  (`checkMergeLanguage`, `collectWarnings`) and `bin/check-config.js`; `mailing.ts` adds
  `merge_language` to the Mandrill message when the key is set. Tests `[CV-GA9]`, `[RSLK7]`, `[CKML1]`;
  `[CV-GA1]`..`[CV-GA3]` set the key so their warning counts stay about verification.

### Effective configuration document

- `components/business/src/effectiveConfig/`: `classification.ts` (the allow-list: ordered rules
  `{ pattern, class, scope }`, most specific match wins, `NAME_EXCEPTIONS` for the name heuristic),
  `redact.ts` (value scan, redacted entries, fingerprints, `stableStringify`), `snapshot.ts` (walk of
  each known top-level section over the boiler layers, per-leaf source by own-property descent through
  `config.store.stores`, digests). Unit tests `[CFGU]` (`[CFC1]` completeness over
  `default-config.yml`, `[CFC3]` canary leak test), API tests `[CFGE]`.
- `Platform.getObservabilityResolution()` returns the resolved observability values plus their origin
  (`local` / `db` / `default`); `getObservabilityConfig()` returns its `values`, unchanged.
- Method `system.getEffectiveConfig` is audited without a user (`WITHOUT_USER_METHODS`).
- `secretValues.ts` `PUBLIC_DEVELOPMENT_SECRETS` lists the published admin keys and files-read secrets
  too; the effective-configuration fingerprint key relies on it instead of a list of its own.
  `tools/backup-roundtrip` (which runs its legs with `NODE_ENV=production`) draws its admin key and
  files-read secret per run. Tests `[CVWS4]`, `[CKPK5]`.

### Erasure ledger: wording

- The derived ledger key (`deriveKey(auth.adminAccessKey, 'erasure-ledger-v1')`) is HKDF, as `storeKeyHash.ts`.
- Log and help wording: "record of the erasure in progress" for the per-core `account_erasures` row
  (`users/repository.ts`, `bin/reconcile-user-cores.js`, INSTALL.md).

### Erased accounts: SQLite keep-mode marker, PostgreSQL unindexed-user insert trigger

- `components/storage/src/userLocalDirectory.ts`: `ERASED_MARKER` (`erased.json`), written by
  `deleteUserDirectory(userId, keep, { erased: true })` in its keep branch only (a kept entry exists),
  before the removal loop, with `wx` (a resumed erasure keeps the first one), and never removed by the
  loop. `ensureUserFile(userId, fileName)`: `ensureUserDirectory`, then refuses (`ErasedUserError`)
  an entry that does not exist yet when the marker is there (one `stat` per open, a second only for a
  missing entry; the name must be one entry of the user directory). Wired into the per-user SQLite
  openers (`userSQLite/Storage.dbgetPathForUser`: events and audit; `userAccountStorage.openUserDB`;
  `UserBaseStorageDb.open`; `SeriesConnectionSQLite.pathForUser`) and into
  `EventLocalFiles.saveAttachmentFromStream` (it created the directory with a bare `mkdir`, so an
  attachment saved late re-created an erased account's directory in erase mode too: now refused like
  the databases). `unmarkErased(userId)`: unlinks the marker and drops the process mark; called by
  `usersLocalIndex.addUser` once the engine insert succeeded (a refused entry leaves the marker; every
  path that makes an id live again indexes it before writing its data: registration, every restore
  form, fixtures) and by `RestoreOrchestrator._importUser` for an `--overwrite` whose index insert was
  refused. A restore that fails after that puts the marker back (`hasErasedMarker` read before,
  `remarkErased` after `_clearFailedAccount`). `forgetErasedTestOnly` removes the marker too. The per-process `erased` set is unchanged (erase
  mode). The naive variant that used that set as the signal broke a restore by another process and
  is not what this does.
- Residual (SQLite keep mode): an open that passed the check just before the marker was written can
  still create one empty file after the removal loop (a millisecond window, no row in it).
- `storages/engines/postgresql/src/unindexedWritesGuard.ts`: `refuse_unindexed_user()` (plpgsql:
  `PERFORM 1 FROM users_index WHERE user_id = NEW.user_id FOR KEY SHARE`, `RAISE ... USING ERRCODE =
  'PU001', TABLE = TG_TABLE_NAME` when not found, `RETURN NEW` when
  `current_setting('pryv.unindexed_writes', true) = 'allow'`) and a `BEFORE INSERT ... FOR EACH ROW`
  trigger `refuse_unindexed_user` on `events`, `streams`, `accesses`, `profile`, `webhooks`,
  `account_fields`, `passwords`, `store_key_values`. `installUnindexedWritesGuard(client, logger)` runs
  in `DatabasePG._initSchemaOnce` after `SCHEMA_SQL`, under the schema advisory lock, with
  `lock_timeout` 2 s and up to 5 attempts on `55P03` / `40P01`: replaces the function, then per table,
  each its own statement (a first install under traffic holds one table's lock at a time), creates the
  trigger where absent and enables one found with `tgenabled` other than `O` / `A` (warn), logging at
  error and going on when a table keeps timing out. `DatabasePG.ensureUnindexedWritesGuard()` takes the
  advisory lock and runs the same; the migration `20261121_120000_unindexed_user_guard.js` calls it.
  Not a foreign key: the erasure removes the index entry first and is multi-step and resumable,
  `RESTRICT` would block it and `CASCADE` would turn a lost index into a data wipe. The lock is what
  closes the window: the index delete waits for an insert in flight, and the data removal after it
  sees that row.
- `event_streams` without a trigger (one more probe and lock per stream of every event): the link
  insert (`localUserEventsPG._syncEventStreams`, and the engine's `importAll`) is now
  `INSERT ... SELECT ... WHERE EXISTS (SELECT 1 FROM events WHERE user_id = $1 AND id = $2 FOR KEY
  SHARE)`, and `_deleteUser` (and `clearAll`) delete `events` before `event_streams`: the event delete
  waits for a link insert in flight, the link delete after it sees the row, and a link written once the
  event is gone stores nothing. The residual of a link written between an event's insert and an
  erasure is closed. `update` no longer syncs the links when it matched no event (it did without
  `onlyIfNotTrashed`).
- Other excluded tables: `audit_events`, `series_data`, `attachment_files` (removed before the index
  entry), `external_ids`, `alias_index`, `cmc_deletion_notices`, `account_erasures`.
- Error mapping: `errors.isAccountGoneRefusal(err)` / `accountGoneRefusalOf(err)` (`code` `PU001` or
  `USER_ERASED`, through `innerError` / `cause`); `factory.unexpectedError` answers such a refusal
  `404` `unknown-resource` "Unknown user" (kept as is when wrapped again); `errorHandling.logError`
  logs it at warn with the refusal's message and table (a `PU001` outside an erasure is a write under a
  wrong id). CMC `isAccountGoneError` accepts `PU001` (and walks wrapped errors), so a late CMC write
  refused by the database logs at info like a guard drop. The erasure's `isErasedUserError` does not:
  no erasure step inserts a row.
- `UsersRepository.createLocalUserData`: `usersIndex.addUser` runs before the session and the
  personal access (the access insert would otherwise be refused); `compensateFailedInsert` unchanged.
- Tests: `[ERMK1-5]` (marker written and kept, `ensureUserFile`, a child process refused, `addUser`
  clears it, a `bin/backup.js` restore of an account erased in keep mode then read by the test
  process), `[CMCER3]` / `[CMCER4]` assert the kept directory holds only `audit*` and the marker,
  `[CMCER6]` (PostgreSQL: a write bypassing the CMC guard is refused as account-gone), `[PGUG1-4]`
  (engine: per-table refusal, unguarded tables, the lock race, the session setting), `[PGUG5]`
  (registration order), `[PGUG6]` (erased account refused until restored), `[PGUG7]` (404 mapping),
  `[PGUG10]` (warn log with the table), `[PGUG8]` (a disabled or missing trigger is enabled / created again), `[PGUG9]` (no link
  without its event; the link delete after the event delete sees a link written in flight),
  `[ERMK6]` (a refused `addUser` keeps the marker).
  Storage-level tests that write under ids of their own index them first:
  `test-helpers/src/indexedUserIds.ts`; the `UserStorage` / `UserAccountStorage` conformance suites
  take an id factory; `[WHBK]` indexes its made-up accounts; `[PG04]` indexes its id. Tests that build
  leftover rows on purpose (`[RCCR]`, `[RCRG]`, `[UIIX]`) write them through `writeAsOrphans` (the id
  indexed while they are written, the entry removed after, which is how such rows arise). `[ULE2]`
  and `[DKP1]` expect the marker; `[UASF4]` intercepts `ensureUserFile`.
- Bench (not in the matrix): `components/api-server/test/bench/pg-unindexed-writes.bench.js`
  (`[PGUB]`, run command in its header): trigger enabled / disabled in alternating rounds, single
  writer. The cost figure is the direct one: 11 to 18 µs of trigger time per single-row insert
  (`EXPLAIN ANALYZE`), 0.3 to 1.7 % of the API per-event time of a batch `events.create`. The A/B
  throughput comparison was noise-bound on the loaded dev machine it ran on (per-round spread about
  +-8 %) and shows nothing either way. A set-based `INSERT ... SELECT` into `events` pays ~6.5 µs per
  row, about 20 % of that statement (bulk loads only). Concurrent writers:
  `pg-unindexed-writes-concurrent.bench.js` (`[PGUC]`, 1 to 16 parallel writers, one account and
  separate accounts, API batch and direct SQL). No deadlock, no SQL error, no row-lock wait (one API
  `unexpected-error` in about 45k events at 16 writers on one account, not reproduced). The trigger
  takes 13 to 35 µs median per insert (mean up to ~60 µs, one run of 413 µs under machine load) and
  stays under 1 % of a writer's API per-event time (one loaded run: 5 % at 16 writers on one
  account); the A/B throughput is noise-bound again. Writers of ONE account at database speed make
  about 0.8 to 1 MultiXact per insert (0.03 to 0.12 through the in-process API) and wait on the
  `users_index` page, so from 8 writers that account's trigger time is 1.3 to 2 times that of
  separate accounts; the stop condition is met on the API path, not proven for a database-bound
  single-account load. Both benches enable the trigger again at the end, also when killed (watchdog
  process, `guard-trigger-toggle.js`); a boot also enables a disabled guard.

### Bearer secrets from node:crypto, cluster cert extensions

- `storages/interfaces/_shared/secureToken.ts`: `secureToken()` (a letter + 23 base36 symbols, the
  24-character shape of cuid2 3.x ids, from
  `randomBytes`, rejection sampling, no modulo bias); used by `AccessesPG/SQLite` (`applyDefaults`
  token, `generateToken`), `SessionsPG/SQLite.generate`, `PasswordResetRequestsPG/SQLite.generate` and
  CMC `mallAccessesAdapter`'s default token generator. cuid2 kept for ids. The stale
  `@paralleldrive/cuid2` `^2.2.2` declarations of the postgresql and s3 engines aligned on the root's
  `^3.3.0` (the engines are not npm workspaces: no lockfile change). Tests `[SCTK1-3]`.
- `ClusterCA`: the CA is created from an explicit `req` config (`basicConstraints critical CA:TRUE
  pathlen:0`, `keyUsage keyCertSign cRLSign`), node certs get `basicConstraints critical CA:FALSE`,
  `keyUsage digitalSignature`, `extendedKeyUsage serverAuth clientAuth`, SKI / AKI; `[dn]` carries a
  CN so LibreSSL accepts the config; `issueNodeCert` refuses a coreId / hostname that is not DNS labels
  and an ip that `net.isIP` rejects (they reach `-subj` and the extfile). Tests `[CLCX1-4]`.

### Signed webhook calls: storage and wiring

- PostgreSQL: `webhooks.secret TEXT` in the table DDL, and migration
  `20261120_120000_webhooks_secret.js` (`ADD COLUMN IF NOT EXISTS`) for existing databases. SQLite
  keeps the webhook in its JSON `data` column: no schema change. The secret is stored in clear in
  the webhook row (the server reads it on every call), travels in server backups (`sanitize` keeps
  it) and is restored with the webhook.
- `business/src/webhooks/destination.ts`: `signatureHeader(secret, body, nowSeconds)`,
  `generateWebhookSecret()`; `postWebhook` takes the secret as 4th argument and signs the buffer it
  sends. `Webhook`: `secret` (in `forStorage()` only when set), `forApi()` adds `signed`,
  `forApiWithSecret()` for the create and rotate results.
- Every webhook pubsub message (`webhooks.create`, the reloads after `webhooks.rotateSecret`, a
  scope change or a rescope, and `webhooks.update` reactivation) now carries `{ id }` only: no
  secret, no URL. The webhooks service always loads the webhook from storage; the fallback that
  built a webhook from the message is gone, so a webhook no longer in storage is not run.
- Webhooks service reloads: `addWebhook` replaces (and stops) a running copy with the same id, so
  two reloads close together leave one copy; a webhook loaded after boot now gets the service's
  `apiVersion`, `serial` and logger (before, only the webhooks loaded at start had them, and the
  calls of the others carried `meta` without `apiVersion` and `serial`).
- `Webhook.stop()` is final: a stopped copy no longer sends, retries or writes its run, also for a
  call under way when it is stopped (it used to retry with the previous secret and could set the
  stored webhook `inactive`). The messages a stopped copy still holds (buffered for a retry or a
  throttled send) are dropped, not handed to the reloaded copy; the next change notifies again.
- `webhooks` repository `updateOne` matches live rows only (`deleted: null`): a rotation or a run
  racing a delete writes nothing on the tombstone.
- With `migrations:autoRunOnStart: false`, run the migrations before serving: until the `secret`
  column exists, `webhooks.create` and every webhook delete (the `accesses.delete` cascade
  included) fail on PostgreSQL.
- `webhooks.rotateSecret` added to the audit method list (class `write` in the breach-scope report)
  and to the access rules (same as `webhooks.update`). The audit records the call, not its result.
- SQLite (fix): deleting a webhook now clears its `scopes` from the tombstone row, as PostgreSQL
  already did; both engines clear `secret`. `StoredWebhook` gains `scopes` and `secret`.
- Tests `[WHSG1-9]`, `[WHSR1-7]`, `[WHST1]`, `[WHSP1]`, `[WHSM1]`; `[Z1XD]`, `[XKLU]`, `[YTLW]`, `[UC6J]`, `[JSOH]` updated for the
  new fields.

### Keyed store-key hashes, chosen-token floor, CMC retry-row sweep

- `business/src/auth/storeKeyHash.ts`: one helper, HMAC-SHA256 under an HKDF key (purpose
  `store-key-hash-v1`) derived from `auth.adminAccessKey`, plain sha256 only when that setting is
  absent (warned once); used by `passwordIpThrottle`, `passwordResetThrottle`, `reg/accessState`
  (`ipRefOf`), `emails/challenge` (challenge, sent, daily, fails keys), `emails/operations`
  (`sendSlotKey`) and `reg/addressBudget` (`keyFor`, `markerKey`: every `createAddressBudget` and
  marker user). Same derivation pattern as the TOTP `secretsKey` fallback. Tests `[SKHA1-4]`,
  `[EMCH12]` updated.
- `MIN_CHOSEN_TOKEN_LENGTH` (16, `business/src/accesses/chosenToken.ts`): checked by `accesses.create`
  after slugify and after the reserved-name check (so reserved names keep `invalid-item-id`), not in
  the schema, and by `POST /reg/access` for the app's requested `token`. Tests `[TKMN1]`, `[TKMN2]`;
  audit / cache / mall acceptance tests moved off 9- and 10-character chosen tokens.
- PostgreSQL engine capabilities `listEventTypeOrphans(type, userIds?)` and
  `deleteEventTypeOrphanRows(type, userId)` (one statement: deletes the events and their
  `event_streams` links, re-checking `users_index`, `account_erasures`, `account_fields` and
  `passwords`; the listing scans `events` by type, there is no index on type alone, acceptable for
  an operator run);
  `usersRepository.reconcileCmcRetryOrphans({ apply, forceEmptyLocal })`;
  `bin/reconcile-user-cores.js --cmc-retries [--apply]`. `#holdsUserData` takes `skipEvents`. Tests
  `[RCCR1-4]`, `[RCRG9]` message updated.

### Docs: the nginx sample says which nginx releases to run

- `docs/nginx-ingress-sample.conf` now asks operators who front a core with nginx to keep it
  patched against the flaws disclosed on 2026-11-18 (nginx 1.9.5 to 1.31.8 affected, fixed in
  1.30.7 and 1.31.9): the sample enables HTTP/2, and turning it off blocks only part of them.
  A core serving TLS itself (the default) runs no nginx.

### Test harness: a stopped run does not go on with the next component

- `scripts/components-run` (behind `just test all`) now stops when a component's tests are stopped
  by any stop signal (SIGKILL, SIGHUP and SIGQUIT as well as SIGINT and SIGTERM), and when the
  process that started it is gone. It used to go on with the next component: a run killed by PID
  kept writing into the test databases, where a new run's integrity check then found the half-built
  fixtures of the old one (an hfs-server fixture event read by the api-server suite). A component
  that crashes still counts as a failure and the run goes on.

### SQLite series: opening a namespace survives its directory removed by another process

- `SeriesConnectionSQLite` creates the namespace directory, then opens the file. Another process
  dropping the namespace (the cleanup after a username change) removes the directory while it is
  empty, which could fall between the two steps and fail the open ("unable to open database file").
  The open now creates the directory again and retries (at most 3 attempts) when the directory is
  missing.
- Test harness: the cache acceptance suite's setup hook gets 20 s (it timed out at mocha's default
  2 s in a loaded full PostgreSQL run).

### Test harness: the root integrity check once per test file

- The platform / users-index integrity check of the root mocha hooks runs once per test file (at its
  first test once the storages are up, naming the previous file) and once at the end of the run,
  instead of before and after every test: on SQLite its platform side reads every user's files, so
  a long suite paid a growing cost twice per test (api-server runs stopped on 20 s hook timeouts
  under machine load). `INTEGRITY_CHECK_EACH_TEST=1` restores the per-test check to find the test
  that left a problem.

### At-rest envelopes: version 2 written by default

- `AtRestEncryption.WRITE_VERSION` is 2 (`CertRenewer`'s default follows): every encrypted-at-rest
  row is written bound to its context. Version 1 stays readable and can still be written on
  request (`encrypt(..., 1)`, `new CertRenewer({ envelopeVersion: 1 })`).
- A restore under another user id (`remapUserId`) re-binds the account-transfer identity envelope to the
  new id (`rebindIdentityEnvelope`); one that cannot be read is kept as it is and logged (by user ids).

### Operator sweep for unfinished registrations

- `bin/reconcile-user-cores.js --registrations` (logic in `usersRepository.reconcileUnfinishedRegistrations`):
  reports by default, deletes only with `--apply`. Account-store rows under an id the users index lacks
  (PostgreSQL, new optional storage-layer listing `listAccountStoreOrphans`: counts and newest field time,
  no value) are cleared with `_clearAll` only when they hold account fields alone, no erasure record, and
  are older than `--grace` (hours, default 24), read again just before the delete. Indexed accounts with
  no password (both engines) are erased with `Deletion.eraseAccount` (`teardown: false`, trigger
  `unfinished-registration`) only when named with `--user-id` and still passing every check at start,
  after `--settle` (default 60 s) and just before the erasure; an account with no account field is never
  erased with a settle below 60 s. Everything else is listed. Logger lines carry ids, class, counts and
  the trigger only. `--user-id` without `--apply`, and `--registrations` with another pass, are refused.
  An empty users index facing account-store rows is refused (exit 3) unless `--force-empty-local`.
  Every check of an indexed account first re-reads the index under its name (deleted or renamed meanwhile:
  `gone`, left alone), and a collection the pass cannot probe counts as holding data. An erasure that
  stops midway keeps its ledger record, which the running core's auto-deletion sweep completes.
  A deleted stream (its deletion record) counts as data: new `countAllIncludingDeletions` on the PostgreSQL
  and SQLite streams storage, which the check prefers over `countAll` (live streams only). The report
  gives the index size (`N of M`), and when most of the index (3 accounts or more) has no password it
  prints a warning that the account storage is more likely unreadable (a wrong storage path or
  `--config`) than full of failed registrations (`mostIndexWithoutPassword` in the summary). With
  `--user-id`, a `--settle` below 10 s is refused, so the second look still comes after a registration or
  restore in flight could finish. The username pass's dry run says `stale rows to delete` and
  `platform rows to release`.
- `reconcileUserCoreMap`: before deleting a stale self-row, deletes the unique and indexed platform rows
  its name owns (new `Platform.deleteUserRowsByPreHashedUsername`, which `deleteUser` now calls), so the
  email of a registration that died before indexing its user is free again; counted in
  `platformRowsReleased`, dry run included.
- Test harness: the root integrity hook's watchdog is armed at hook entry (side `init`, then `platform`,
  then `users index`), and a hook that took longer than 5 s writes `[integrity hook] <title>: took N ms`.
  The per-test integrity hooks run under their own 60 s limit instead of the suite's: on SQLite the
  platform side reads every user's files, so its cost grows through a long suite, and under machine load
  it crossed the 20 s api-server limit, which stops the whole run.
- `bin/reconcile-user-cores.js` loads the default audit path config (syslog socket), as `bin/backup.js`
  does, so the registrations pass can init the audit.
- Test harness: `[SINF]` and the webhooks acceptance mock servers take their port from
  `services.register.url` (and the next one) instead of a fixed 5123, so checkouts running their suites
  side by side can each set their own in their test config.

### OAuth2 composed consent: levels held through the stream tree

- `CurrentGrant.heldAt` (oauth2 `consentComposition.ts`): the level the grant gives each stream the
  request or the consent names but the grant does not hold by id, resolved through the stream tree
  by the api-server's `readRegistryGrant` (new `streamIds` parameter, `accessLogicResolver` over the
  grant's stream entries; `/offer` and `/accept` pass the requested streams; a stream that does not
  exist yet is left out, so an entry at the `*` level never follows it to where it is created).
  `composeShownOffer` and the join branch of `nextGrantPermissions` lift such a stream to the held
  level when it covers the request (`liftThroughTree`); absent `heldAt`, the composition is by id as
  before.

### Registration and account update: no idle transaction client

- `usersRepository.createLocalUserData` and `updateOne` no longer open the local store's transaction.
  On PostgreSQL it covered none of their writes (sessions, accesses, users index and account storage
  all write through the pool, and the account fields live in the account store, which has no
  transaction), while its client sat idle in `BEGIN`: with as many registrations or account updates in
  flight as the pool has connections, every one waited for a second connection until
  `connectionTimeoutMillis`. A failed registration is undone by `insertOne`'s compensation, as before;
  an account update writes field by field, as it in fact did. Write order is unchanged (the users
  index first). SQLite behaviour is unchanged (its transaction was a pass-through).
  `createSessionForUser` / `createPersonalAccessForUser` lose their unused `transactionSession`
  argument.
- Account store `deleteUser` clears the account fields and password history through its lazy storage
  accessor: it did nothing in a process that had not read an account field yet, so a failed first
  registration in a fresh worker left its account fields (email included) behind.

## 2.0.0-rc.89 - 2026-11-26

### Erasure ledger

- `components/business/src/erasureLedger/index.ts`: platform KV rows `account-erasure/<userIdHash>`
  (`v: 1`, `keyId`, `usernameHash`, `startedAt`, `deletedAt`, `trigger`, `coreId`, `stepsCompleted`,
  `auditMode`, `attempts`, `serverVersion`, optional `restoredAt`). `userIdHash` = hex
  HMAC-SHA256(key, `'user-id:' + userId`), `usernameHash` the same over `'username:' + lowercased
  name`. Key: `accountErasure.ledger.hmacKey` (base64, 32 bytes) or `deriveKey(auth.adminAccessKey,
  'erasure-ledger-v1')` (HKDF); not `platform.piiHmacKey`, whose rotation tool
  re-keys from plaintext a ledger row no longer has. `keyId` = first 8 hex of HMAC(key, `'key-id'`).
  Listing reads the prefix whole and orders by (`deletedAt`, `userIdHash`); the cursor is that pair.
  A secondary key ordered by `deletedAt` is the follow-up past about 100,000 rows (not built).
  `mergeErasureLedgerRows`: a backup row is written when absent, replaces a live one only with a
  later `deletedAt`, or adds a later `restoredAt` to the same erasure; never removes.
  `components/business/src/erasureLedger/config.ts`: defaults and the boot check (config-validation
  and `bin/check-config.js`, which also hints when the key is derived from the admin key).
- `deletion.ts`: new recorded step `writeErasureLedger`, last of `erasureSteps` (after
  `dropHFDataAgain`, before `closeErasureRecord`), so `auth.delete` and `eraseAccount` both run it, and
  a resumed erasure skips it once recorded done. Skipped for `trigger === 'system'` and an erasure that
  lost its record. A failed write answers the step's error: the record of the erasure in progress
  stays and the sweep's completion pass runs this step again.
- Retention: `purgeErasureLedger(config)` runs after each auto-deletion sweep pass (on every core's
  designated loop worker; the deletes are idempotent).
- Admin methods `system.erasures.list` / `system.erasures.get` (declared WITHOUT_USER: audited to
  syslog only), routes in `routes/system.ts`.
- Backup: `BackupOrchestrator._backupPlatform` also exports the `account-erasure/` rows (`exportAll`
  carries only `user-unique/` and `user-indexed/`, on both platform engines, so a platform rebuilt from
  a backup lost every other row). `RestoreOrchestrator._readPlatform` sets them apart,
  `_mergeErasureLedger` merges them before the accounts are checked (and from `_writePlatform` for a
  platform-only restore). `_erasedSinceBackup` refuses an account whose row has `deletedAt` after the
  backup's data of it and no later `restoredAt`; `restoreErased` (`--restore-erased`) restores and
  stamps `restoredAt` after the platform rows and aliases. Report fields `erasedSince`,
  `erasedRestored`. The account is dated by `snapshotBeforeByUser[userId]`, a new field of the merged
  chain manifest (`FilesystemBackupReader.readManifest`: the `snapshotBefore` of the newest run listing
  the account), else the manifest's `snapshotBefore`, else `backupTimestamp`; unknown: refused.
- Review follow-ups: `writeErasureLedger` takes the trigger from the record of the erasure in
  progress whenever there is one (`null` -> `unknown`), so a resumed legacy erasure is not read as a
  creation rollback. `writeErasureRecord` keeps an existing row of the same erasure (same `startedAt`,
  same key, not restored: the step ran twice) and carries `firstDeletedAt` / `firstTrigger` when it
  replaces a row no restore marked. `_erasedSinceBackup` fails closed (`_erasureLedger()` returns
  `{ error }` when the key cannot be built: the restore throws unless `restoreErased`), warns when the
  ledger holds rows of another `keyId` (`otherKeyRecordCount` / `otherKeyWarning`), and also refuses an
  account whose record of an erasure in progress (of the target id) is stale and started after the
  snapshot; with the override, `stampRestored` writes that erasure's ledger row already carrying
  `restoredAt`. `stampRestored` (public, returns the refs it could not mark, report field
  `restoredStampFailed`) runs in the orchestrator unless `deferRestoredStamp`; `bin/backup.js` defers
  it until after `--verify-integrity` and marks only the accounts the restore kept (exit code 4 when a
  mark failed). Lookup answer: `keyId`, `otherKeyRecords`. `bin/erasures.js`: `--list` reads the
  ledger once, `--check` / `--replay` warn on other-key rows, `--replay` lists ids with date and
  trigger. `since=` (empty) is refused. `accountErasure:ledger:hmacKey` is not added to
  `SECRET_PATHS` in config-validation: that list only drives the weak-secret check of the keys
  `REQUIRED_WHEN` lists (it is no secret registry: no redaction nor cross-core fingerprint reads it),
  and the key already has its own format check.
- `bin/erasures.js` (`--list`, `--check`, `--replay [--apply]`); `bin/backup.js --restore-erased`,
  restore exit codes 3 and 4.
- Tests: `components/api-server/test/erasure-ledger.test.js` (`[ERLG]`, `[ERLA]`, `[ERLR]`, `[ERLT]`),
  `components/business/test/unit/erasureLedger.test.js` (`[ERLU]`, row logic over an in-memory store),
  `[2CEL1]` in `reg-2core-seq.test.js` (erased on core A, found and refused from core B).

### Event types catalogue 1.3.4

- The vendored catalogue (test fixture `test/event-types-flat.json` and runtime seed
  `components/business/src/types/event-types.default.json`) is the published 1.3.4:
  `consent/request-cmc` describes `requireVerifiedEmail`. Description only; a core downloads the live
  catalogue at boot anyway.

## 2.0.0-rc.88 - 2026-11-25

### CI supply chain

- Every GitHub Action is pinned to a commit (version in a comment), kept current by `dependabot.yml`
  (weekly, GitHub Actions only). The jobs, which also run for a release tag, no longer restore an npm cache.

### PostgreSQL time limits: per-batch cursor, maintenance pool, guarded clients

- `DatabasePG`: the pools of a request-serving process (`utils.isRequestServingProcess()`, now
  `api` / `hfs` / `previews`) carry `statement_timeout` / `idle_in_transaction_session_timeout`
  from the two config keys (main pool, both audit pools, the dedicated files pool); every other
  process builds unlimited pools.
- `queryIterable` runs `BEGIN; SET LOCAL idle_in_transaction_session_timeout = 0; SET LOCAL
  cursor_tuple_fraction = 1`, `DECLARE … NO SCROLL CURSOR`, one `FETCH` per batch, `COMMIT` on a
  complete read, `ROLLBACK` on an early stop, and discards the client on any failed statement or
  lost connection: the limit is per batch. `pg-cursor` (a protocol-level portal, one statement
  timer for the whole stream) is no longer used and is removed from the dependencies.
- `storages.runMaintenance(fn)` / `isInMaintenance()`: an `AsyncLocalStorage` scope in which every
  `DatabasePG` serves `fn`'s statements from its own lazily created unlimited pool (2 connections).
  Used by the erasure steps (`Deletion.erasureSteps`, so `auth.delete` and `eraseAccount`), the
  auto-deletion sweep and storage-size passes, `reconcileContentIndexes` in `storages.init`, and
  `system.checkPlatformIntegrity`; `_initSchemaOnce` always takes the maintenance pool.
- `getClient` attaches an `'error'` listener for the hold and discards the client on release when
  its connection was lost; `withTransaction` and `LocalTransactionPG.exec` make `ROLLBACK`
  best-effort (a failed rollback discards the client and never hides the original error).
- A cancelled statement (SQLSTATE 57014) carries `statementText` (truncated, no parameters);
  `errors.factory.unexpectedError` maps it first to 503 `api-unavailable` (also from the API error
  middleware for routes outside the method chain), and `errorHandling.logError` logs it at warn
  with that text. `storages/engines/postgresql/src/timeLimits.ts`: one reading of the two keys for
  the boot validation and `bin/check-config.js`.

### Bounded bcrypt concurrency

- `utils/src/concurrencyLimit.ts`: a generic per-process limiter (slots, first-in-first-out queue
  with a bound, wait limit checked when the turn comes; a refused call throws `CapacityRefusal`,
  `code: 'capacity-refused'`, and its work never runs). `encryption.hash` / `compare` run in one
  shared instance; `encryption.withBcryptSlot` lets `oauth2/clientSecret.ts` use the same slots
  with its own cost factor. A slot is held for one bcrypt call: the password-history loop re-queues
  between comparisons. Unconfigured it is a pass-through; `api-server/src/server.ts` configures it
  when `utils.isRequestServingProcess()` (`PRYV_WORKER_TYPE` `api` / `hfs` / `previews`; only
  the API worker issues password checks).
- The refusal is mapped once per surface: `errors.factory.unexpectedError` (and the API error
  middleware, for routes outside the method chain) to 429 `too-many-requests`; the OAuth
  `guardRoute` to 503 `temporarily_unavailable`. `verifySecret` rethrows it instead of answering
  `false`.
- `accountAttemptThrottle.reserveAndCheck`: the tally is reserved before the password check (as
  before); a check refused for capacity takes the reservation back with a compare-and-set on
  exactly what it wrote (a reservation made meanwhile keeps the count).
- `business/src/auth/passwordCheckLimit.ts`: one reading of the two keys for the boot validation,
  `bin/check-config.js` and the worker.

### Cache invalidation: acknowledged subscriptions, broker heartbeat, publish outbox

- `messages/src/tcp_pubsub.ts`: the broker answers each subscription with `subok`, echoing the
  subscription's sequence number. Clients ping the broker every second; an answer missing for 5 s
  suspends the caches as a lost connection does, and the next answer flushes them (a late tick, the
  process itself blocked, re-measures instead). Publications made while disconnected are queued (up
  to 10000, oldest dropped with a warning) and sent after re-subscription. The broker drops empty
  scopes; debug logs carry no payload.
- `messages/src/pubsub.ts`: keyed subscriptions are recorded before the transport answers, so a
  removal arriving first no longer leaks one.
- `cache/src/index.ts`, `cache/src/synchro.ts`: a cache fill is kept only when its user's
  subscription was confirmed before the storage read began (the epoch getters return a sentinel until
  then). Cache hits refresh the user's listener; a listener leaving the LRU drops the user's cached
  accesses and streams.
- The name map takes the same set-after-unset epoch (`storage/src/usersLocalIndex.ts`); account
  deletion (`business/src/auth/deletion.ts`) clears the account's cache entries again after every
  removal settled.

### SQLite events query: plan for a filter most rows meet; write-guard error

- `UserDatabase` `prepareEventsGetQuery`: before reading a stream filter's full-text rowid set, a
  page sorted by time counts the candidates (capped, `candidateProbeCap` 20 000, test hook
  `_setCandidateProbeCap`). At the cap, when `(limit + skip) x max(rowid) <= candidates x cap`, the
  `time` index is walked with the exact condition alone (`streamsQueryExact`), so the read stops at
  `LIMIT`. Measured on 1M audit rows, 3000 accesses, `LIMIT 20`: all accesses 10.4 s -> 137 ms, 300
  accesses 217 ms -> 14 ms, one access 0.4 ms either way. `[SQQPA]` checks both plans return the
  same rows.
- `schema/events.ts` `toDB`: an empty `streamIds` list is stored as the tag alone (it read back as
  `['']`), `[SQQBL]`; a stream id it cannot store throws `UnstorableStreamIdError`, which
  `localUserEventsSQLite` turns into `invalid-parameters-format` `[SQCS6]`. `INTEGRITY_RELEASE`
  (backup chain) is `2.0.0-rc.86`: rc.85 was cut without the backup integrity work.

### Local PostgreSQL install in `bin-ext/postgresql/`

- `storages/engines/postgresql/scripts/setup` builds PostgreSQL into `bin-ext/postgresql/` (data
  and logs stay in `var-pryv/`), like the other engines' binaries. An install left in
  `var-pryv/postgresql-bin/` is not moved (its client tools load libpq from that absolute path):
  setup builds again into `bin-ext/`, then removes the old install once no server runs from it
  (restart a running one with `scripts/start`, then run setup again). `scripts/start` and the
  `clean-test-data` recipes use `bin-ext/postgresql/` first, the old place while it is there.
- `storages.init()` applies `DATABASE_URL` to the PostgreSQL connection fields
  (`storages/engines/postgresql/src/databaseUrl.ts`, uses boiler's `getScopeAndValue` to tell a
  `default-file` value from an explicit one). The mall sorts `custom:dataStores` with
  `planCustomStores()` (exported from `components/mall`).

### Dependency: `@pryv/stable-object-representation` 1.2.0

- Bumped from 1.1.4 to 1.2.0: the library now leaves `usage` out of an access's hash and its
  `compute(item, algorithm)` honours the algorithm. The core's own `usage` strip in `canonicalAccess`
  and its `key()` + `hash(…, algorithm)` composition stay (same results); hashes are unchanged.

### Audit storage: `summarize` (for `audit.getSummary`)

- `UserAuditDatabase` contract: new required method `summarize({ fromTime, toTime, slotSeconds,
  accessStreamIds?, deadline? })` returning `{ slot, action, error, count }` groups of head, non-deleted
  rows over `[fromTime, toTime)` (`slot = floor(time / slotSeconds)`, `action` = `content.action`,
  `error` = type `audit-log/pryv-api-error`). **BREAKING for third-party audit engines:** the method is
  listed in `REQUIRED_METHODS`, so an engine without it fails validation at boot. Only `undefined` means "no access filter": an empty, malformed or `'*'` filter,
  or an id that is not printable ASCII without space or holds no letter or digit, returns no
  groups (`summaryAccessFilter`, shared by the engines). The groups never count a row the engine's
  `getEvents` would not return for the same stream query. Past `deadline` the engine throws
  `summaryBudgetError()` (`SUMMARY_BUDGET_ERROR_CODE`); an engine whose store is closed while it
  reads throws `summaryInterruptedError()` (`SUMMARY_INTERRUPTED_ERROR_CODE`). `slotSeconds` is a
  positive integer.
- PostgreSQL: one `GROUP BY` on the long-read pool, streams condition from the existing
  `convertCondition` path; with a deadline, inside `withTransaction` with
  `set_config('statement_timeout', …, true)`, the time left computed once the pool client is
  acquired (none left: the budget error, no statement), a timeout (`57014`) maps to the budget
  error. No new index (`idx_audit_time`).
- SQLite: windowed aggregation on the `time` index of the range, with or without an access filter
  (10 000 rows per window, the event loop released between windows, deadline checked before each,
  the handle checked after each yield). The access filter does not read the full-text index: the
  aggregate also groups by the lower-cased stored stream ids and a group is kept when one stored
  term equals a requested id (ASCII case folded), matched in JS; the ids never reach SQLite. This
  is a subset of the full-text match of `getEvents` (a stored id glued to another by a non-token
  character is listed there, not counted). Test hooks `_setSummaryChunkRows`, `_summaryCounters`.
- `business/src/audit/summaryBuckets.ts`: time-zone bucket boundaries (IANA, daylight saving, weeks
  from Monday, 750-bucket cap) and folding of the engine's groups into dense buckets by method class
  (`classifyMethod`). `slotSeconds` is 3600, else 900, else the greatest common divisor of 900 and
  every boundary (zones whose offset is not a multiple of 15 minutes), so a slot never straddles a
  boundary.
- `audit.getSummary`, per worker: one summary per account in flight and four waiting; across
  accounts two read at once and eight wait for a slot (first in, first out), the next is refused,
  and a call whose turn comes more than 10 s after its arrival is refused without reading
  (`too-many-requests`); 20 s budget from the start of the read. A summary interrupted by a closed
  store is run once more on a store resolved again, a second interruption answers
  `too-many-requests`. Caps are per worker process; a `callBatch` of summaries runs them one after
  the other.

### Backup file table, frame authentication, manifest signature, envelope v2

- `storages/interfaces/backup/BackupCipher.ts`: header `v: 2` carries `path`, `run`, `chain`; AAD
  per frame = sha256(header bytes) || u64 index || final flag; the last frame is flagged and
  required (an empty plaintext is one empty final frame); `authTagLength: 16`; the decryptor
  checks the header identity against the path and run it was asked for; v1 files read as before.
  New symmetric envelopes: scrypt N = 131072 (`maxmem` raised on both sides). `createBackupEncryptor`
  takes the run (`forRun` binds an unbound encryptor; one bound to another run is refused),
  `createBackupDecryptor` takes the run; `encryptBuffer` / `encryptStream` / `decryptBuffer` /
  `decryptStream` take the file's path relative to its run.
- `FilesystemBackupWriter`: `manifest.integrity = { version: 2, cipher, files[{ path, size, sha256 }] }`
  of the bytes on disk (measuring transform on the attachment pipeline); `manifest.sig` when a
  `signingKey` is given (Ed25519 over `"pryv-backup-manifest-v2\n" + chainId + "\n" + runId + "\n" +
  sha256(manifest.json)`); `chain.json.signing` pin, set by the full run only (`checkSigningKey`
  refuses a signing key on an unsigned chain, `key-model`, before anything is written); `withChainLock` (`.chain.lock`, `wx`, stale
  after 60 s) around the re-read + write of `chain.json` in both branches of `writeManifest`.
  A run at the root refuses, at creation, a directory where `listRunFiles` finds anything (litter
  aside): `BackupChainError('exists')`, nothing written. `writeManifest` walks the run directory
  again and refuses (`exists`, no manifest, no `chain.json` entry) a file the run did not write.
- `FilesystemBackupReader` / `chain.ts`: `BackupChainError` codes `integrity` and `signature`;
  per applied run: signature (when `signingPubKey` is given, over the manifest bytes before they
  are decrypted), completeness walk (unlisted, missing, size, no link or special file), format pin
  (`cipher: 2` refuses a v1 file), hash on read (`readBackupBytes` path and a verifying transform
  on attachments), every file of an account hashed when the account is opened, chain entry
  cross-check (`users`, `scope`, `snapshotBefore`), legacy notice, legacy-after-current refusal.
  `validateChain` accepts `bootstrapped` on run 0 only, and only as `true`; the cross-check
  tolerates an entry without scope only when the run's MANIFEST carries no chain fields (the
  cleartext flag alone lifts nothing).
  `inspectBackup`: `files` and `signed` lines, `verifyFiles`, `signingPubKey`, status `failed`.
- `chain.ts` `isFilesystemLitter` / `isLitterPath`: a fixed list (files `.DS_Store`, `Thumbs.db`,
  `desktop.ini`, `._*`, `.nfs*`; directories `lost+found`, `@eaDir`, `.snapshot`, `.zfs`,
  `.Spotlight-V100`, `.fseventsd`, `.Trashes`, `.TemporaryItems`, `$RECYCLE.BIN`, `System Volume
  Information`), not configurable. Skipped, when the table does not list them, by `listRunFiles`
  (notice `Run <id>: ignored <path> (not a file of the backup)` through `onWarning` and in
  `--inspect`), `listAttachmentFiles`, `listStrays` and the bundled script (same lists,
  interpolated); the writer refuses to write such a name. The unlisted-file refusal names the way
  out. The bundled script walks with `lstat` and reports a link or special file as damage.
- Bounds and checks on what a backup file says: a header over 64 KiB, a `chunk` outside
  1..16 MiB, a frame payload over `chunk + 16` are refused before anything is buffered (both
  formats, buffer and stream, and the bundled script); an encryptor refuses such a chunk size. A
  run's table `cipher` must match its key model (`cipher: null` with a decryptor, or `2` without,
  is a malformed table). A backup without `chain.json` whose manifest cannot be read is refused by
  `openUser`, `readPlatformData` and `readServerMappings` too, not only `readManifest`. A signed
  backup (chain pin or a `manifest.sig`) read without `signingPubKey` gets one `onWarning`
  notice. `manifest.sig` that is not a JSON object is reported as not readable; fingerprints,
  run ids and times read from cleartext files are printed only when well formed. The bundled
  script verifies a run's signature over the raw manifest bytes, with the chain id of
  `chain.json`, before decrypting the manifest (a run decrypted alone takes it from its manifest).
- Chain lock takeover: a stale `.chain.lock` is removed only by the run holding
  `.chain.lock.takeover` (`wx`), after looking at the lock again; an existing takeover file
  refuses the run (`concurrent`, both files named). Staleness compares the lock file's mtime with
  the local clock: a destination whose clock runs over a minute ahead of the host defeats the
  lock, one behind makes a crashed lock linger.
- Backup format compatibility: a backup written by this release is restored with this release or
  later (an earlier one answers `unsupported file format version 2`). Key derivation of new
  passphrase backups (scrypt N = 2^17, r = 8) needs about 134 MiB of memory and a fraction of a
  second, once per run at restore and inspect; a `decrypt-backup.mjs` left at the root by an
  earlier release has no `maxmem` and cannot derive the new parameters (use the newest run's copy).
- `RestoreOrchestrator._importUser`: the account is opened in the backup (and its files checked)
  before it is added to the local index or cleared.
- `bin/backup.js`: `--signing-key`, `--signing-key-passphrase` (`PRYV_BACKUP_SIGNING_KEY_PASSPHRASE`),
  `--signing-pubkey`, `--inspect --verify-files`; not-signed warning for a hybrid run.
- `restoreReadme.ts`: the script reads v1 and v2, verifies the file table manifest-first,
  `--ignore-damaged`, `--signing-pubkey`, mirror manifests without `integrity`, skips `manifest.sig`
  and `.chain.lock`; the README gains an "Integrity" section.
- `components/business/src/acme/AtRestEncryption.ts`: envelope byte 2 with AAD `'pryv-at-rest-v2' ||
  0 || context`, `authTagLength: 16` (both versions), `envelopeVersion()`; `encrypt` / `decrypt` /
  `*Json` take a context, `encrypt` / `encryptJson` a version (default `WRITE_VERSION`, = 1 in this
  release: no authenticated data, the context ignored); v1 decrypts without binding. Rows read by
  every core (TLS and ACME keys, observability credentials) must stay readable by a core of the
  previous release during an upgrade and after a rollback, hence expand then contract: a later
  release sets `WRITE_VERSION` to 2. `CertRenewer` option `envelopeVersion` (default
  `WRITE_VERSION`): 1 writes under the configured key and never rewrites; 2 writes under the
  derived key (`AT_REST_PURPOSE`) and rewrites a v1 account key once at `ensureAccount` (a failed
  rewrite is logged, the account still returned); v1 rows always read under the configured key;
  contexts `acme-account`,
  `tls-cert:<hostname>`, `observability:<key>`, `transfer-identity:<userId>`. TOTP secrets use the
  empty context: no stable account id reaches `TotpService.enroll` / `verify` (they get the
  username), so a TOTP envelope is bound to its purpose key only.
- `components/business/src/bootstrap/BundleEncryption.ts`: envelope byte 2, AAD
  `'pryv-bootstrap-bundle' || version || salt || iv`, `authTagLength: 16`; v1 read.
- `storages/engines/sqlite/src/userAccountStorage.ts`: no change; `[UASF4]` makes the shared first
  open observable (a slower `userLocalDirectory` set in the engine's registry, one open for three
  callers).
- Residuals: a hybrid run without `--signing-key`, and any run read without `--signing-pubkey`, is
  authenticated against anyone without the data key only; a plaintext run's file table detects
  corruption, not tampering; files a restore does not read are not hashed (`--inspect
  --verify-files` does); two FULL runs started together into one empty directory still both pass
  the plan check (a run that finds the other's files refuses its manifest, the lock catches the
  second at `chain.json`; files both wrote under the same path may have interleaved); a
  destination without atomic exclusive create keeps the sub-millisecond `chain.json` window; no
  at-rest row is written in v2 yet (every row stays v1 until the release that flips
  `WRITE_VERSION`); TOTP envelopes are not bound to the account.
- Tests: storages `[BKAD1]`..`[BKAD6]`, `[BKDS1]`; business `[BKSM1]`..`[BKSM9]`,
  `[BKLK1]`..`[BKLK3]`, `[BKRS9]`, `[AREV1]`..`[AREV3]`, `[BNEV1]`; api-server `[BKIS1]`..`[BKIS3]`,
  `[BKDS2]`, `[AREV3]`; storage `[UASF4]`. Fixtures of the first formats in
  `storages/test/fixtures/backup-cipher-v1.json`.

### Per-user storage lifecycle: deleted accounts, closed handles, failed restores

- `BackupOrchestrator.backupAllUsers`: an account listed at the start of the run and no longer in
  the local users index when its turn comes is skipped (logged), its stores never opened. A backup
  runs in a process of its own, which does not hear of an erasure: opening the stores of such an
  account created its directory and empty databases again. The API workers of the core already
  refuse to create an erased account's directory again (`userLocalDirectory` erased ids). Residuals,
  unchanged: an account deleted while its own export runs, a sibling worker that opens the account
  in the milliseconds before it hears of the erasure. Test `[BKDU1]`.
- SQLite per-user handle caches (`SqliteStorage.forUser`, `UserBaseStorageDb.forUser`,
  `userAccountStorage` `getUserDB`): the cached handle is returned only if it is still the cached
  one once its file check (`stat`) resolves. An entry removed meanwhile (LRU eviction,
  `closeUser`, `deleteUser`) was closed by its `dispose`, and was handed out closed: its first
  statement threw "The database connection is not open". The user's database is now resolved
  again. `UserDatabase.summarize` keeps its own open check. Test `[SQXC]`.
- `RestoreOrchestrator._importUser`: the account's writes run in `_writeUserData`; on any failure
  there, `_clearFailedAccount` clears the account (`_clearUserData`, as before an overwrite) and,
  when this restore added the index entry, releases it (`usersLocalIndex.deleteById`), so
  `_releaseUnindexedClaim` then removes the routing row too. A cleanup failure is logged, the
  original error rethrown. Tests `[RSFC1-3]`, `[RXCR11]` updated.

### SQLite events / audit query: bound values, exact stream ids

- `userSQLite/UserDatabase.ts`: the events query builder (`converters`, `jsonConditionToSql`,
  `prepareQuery`, `pagingClause`, `modifiedSincePlan`) returns `{ sql, params }`: every value is a
  bound parameter (`?`), including the JSON path, the `LIKE` patterns (`%` / `_` escaped in types
  too), the full-text `MATCH` argument and `LIMIT` / `OFFSET`. Column names are checked against the
  events schema (`column()`, an unknown one throws), in conditions and in `ORDER BY`.
  `schema/events.ts` `coerceValueForColumn` (SQL literal text) is removed with its `[SQLE]` test.
- Stream filter (`streamQueryUtils.ts` `toSQLiteStreamFilter`): the full-text index stays the
  candidate prefilter, on the positive ids only (a superset; never used as the condition); an
  exact, case-sensitive condition then checks the stored ids, mirroring the any / not / OR
  structure: below 8 ids per group, `instr(' ' || streamIds || ' ', ' id ')`; from 8 ids, the
  group is one bound JSON list, and a row whose stored ids hold only `[A-Za-z0-9 _:.-]` is split
  into its ids (`json_each` over the row text) each looked up in the list (built once per
  statement, so the per-row cost does not grow with the list), any other row checked id by id
  against the list. No limit on the bound-variable count; an id that is not a full-text token in
  the list changes nothing. `NOT INDEXED` only with a prefilter: a `not`-only filter walks the
  `time` index with no full-text read. An item with neither or both of `any` / `not` is refused.
  `deleteEvents` reads the candidates one by one only when the query uses the full-text index.
  Fuzzed against a case-sensitive set reference (36 000 statements, no difference).
- Audit terms (`UserDatabase.ts`): the `access-` / `action-` children are kept in a new table
  `events_stream_terms` in stored case, filled on insert and, when the table is new or the
  lower-cased `events_terms` of earlier releases is present (dropped then), from the full-text
  vocabulary plus one row read per term (the stored id equal to it once lower-cased). `summarize`
  groups on the stored ids and compares the requested ids as given (`[ASQ8]` requires equal counts
  on both engines).
- Stream id write guard: `schema/events.ts` `toDB` throws for a stream id that is empty, `..`, or
  holds a space or NUL; `streams.create` refuses whitespace or control characters in the final id
  and the reserved id `..`.
- Test harness: `test-helpers` `helpers-base.ts` integrity hook writes a stderr line naming the
  check (platform or users index) still running after 5 s; the unloaded
  `components/api-server/test/hooks.js` is removed.
- Tests `[SQQB1-9]`, `[SQQBA-M]`, `[SQQP10]` (stored-case terms, migration from `events_terms`),
  `[SQCS1-5]` (API, both engines), `[ASTE]` `[SQCS4]`; `[SQQP]` plan test binds nulls for `EXPLAIN`.

### Access integrity hashed on the wire form

- `business/src/integrity/integrity.ts`: `accesses.compute` / `hash` / `key` canonicalise the access
  through `composeWireAccess` (composite id and refs, `serial`, `*BySerial`, `headId` and `usage`
  left out; a history row hashes under `<base>[:<serial>]`) before the library hashes it. The form is
  a fixed point, so engines keep hashing the row they persist and verifiers (`IntegrityCheck`, the
  test teardown check) need no change. `accesses.rowFormHash` keeps the previous computation for the
  upgrade pass only. A row never updated hashes the same in both forms (null fields are dropped by
  the library), so its stored value and the `accesses.create` audit record are unchanged.
- Upgrade pass `recomputeIntegrityOfVersionedRows()` on `AccessesPG` and `AccessesSQLite`: rows with
  `head_id`, `serial`, `modifiedBySerial` or `createdBySerial` get the wire-form hash, only when
  their stored value is the row-form hash (any other value is left for the integrity check to
  report, never replaced); idempotent. The pass refuses to run (throws) when the integrity module
  it is given has no `rowFormHash`, so a row is never rewritten unchecked. Each UPDATE is a
  compare-and-set on the stored value (no lock around migrations: concurrent runs and an
  interrupted run are safe). PostgreSQL runs it in the migration
  `20261112_120000_access_integrity_wire_form.js` (at boot by default, or `bin/migrate.js up`),
  reading the versioned rows in batches of 1000 (keyset on `(user_id, id)`).
  With `migrations.autoRunOnStart: false`, `bin/integrity-check.js` reports a mismatch on updated
  accesses until the migration ran. SQLite has no schema-migration runner yet: the pass runs once at
  storage init (`recomputeAccessesIntegrityOnce`, in each process whose users directory is
  initialised: every API worker at its first start, before it listens, concurrently with the other
  workers, and the admin tools), recorded by the marker file `accesses-integrity-wire-form.done` in
  the users base directory. The marker is written only when every user database was processed: a
  user database that keeps failing makes the pass run again at every start, with one error line per
  failed user and a warning naming them (up to 20). Rolling back to an earlier image makes its
  integrity check report the rewritten rows (forward-only); accesses updated under the earlier image
  keep a row-form hash after upgrading again (the pass has run already) and are reported by the
  check the same way. Remedy: on SQLite, delete `accesses-integrity-wire-form.done` to run the pass
  again at the next start; on PostgreSQL there is none short of a new migration.
- `integrity.events.compute` / `integrity.accesses.compute` now hash with `integrity.algorithm`.
  The library's `compute` used its default `sha256` whatever the setting, so events written through
  the store hook the Mall gives every store and every verification (`IntegrityCheck`,
  `bin/integrity-check.js`, the test teardown check) were sha256, while `set()` / `hash()` honoured
  the setting. No change with the default `sha256`. Under another algorithm, events written through
  the hook before this release carry sha256 hashes and are reported by the check (not recomputed,
  as for any change of algorithm, see `business/src/integrity/algorithms.ts`); accesses, which were
  written with the configured algorithm, now verify.

### Access usage summary

- `components/business/src/accesses/methodClasses.ts`: `classifyMethod(methodId)` (read / write /
  session / other / batch) and `usageFromCalls(calls)`; the account app carries the same rules and the
  same test fixture (`[AUGC]` here), and `[AUG8]` pins that every declared method classifies.
- `methods/accesses.ts` reads `calls` only for a personal caller with tracking on (`findOptionsFor`),
  then replaces it by `usage` (`attachUsage`); the integrity wrapper hashes an access without `usage`.
- The access READ schema gains `usage`, and `clientData` and `deleted`, which reads already returned
  (an access with clientData, or a deletion record, did not validate against it).
- The in-process test core does not register the per-call tracker (`trackingFunctions`); tests seed
  counters with the same storage `$inc` the tracker makes.
- `accessTracking.isActive` is read per request for `usage` but once at boot by the tracker: flipping it
  off at runtime hides `usage` while counters keep being written (they reappear, interval included, when
  it is flipped back on). A negative projection is `SELECT *` plus an in-memory delete on both engines,
  so reading `calls` for personal callers costs nothing extra.

### Dependencies: fast-xml-parser 5.12.0, node-forge 1.4.3

- `fast-xml-parser` override raised to `^5.12.0` (GHSA-474x-hrwr-fgx4, low: quadratic CPU on unterminated
  stop-node tags; used by the S3 storage engine's SDK to parse the endpoint's answers).
- `node-forge` raised to `^1.4.3` (moderate advisories in Ed25519 verification, the TLS client and HTTP header
  trimming; the core only generates its self-signed placeholder certificate with it). Runtime `npm audit`: 0.

### `oauth.audienceBoundSessions`: the default and the boot pass

- `parseAudienceBoundSessions` (`components/oauth2/src/audienceBinding.ts`) reads an absent value
  as `true`, so a configuration layer that drops the key, or a unit context's partial config, lands
  on the refusing side; `config/default-config.yml` sets `true`.
- `checkRegistryClients` (`components/oauth2/src/registryBootCheck.ts`) collects the registry
  clients that may name a resource server (`allowedAudiences` non-empty or `anyAudience`) and logs
  a second platform-wide warning when the setting is true and no client may exchange; the warning
  for `false` with an exchanging client is reworded.

### `.api-version` read trimmed

- **Fixed:** the API version read from `.api-version` is trimmed. A trailing newline (an editor's, or a
  hand-written release cut) went into the `API-Version` response header, which refuses it, so every
  answer was a 500. Release builds were never exposed (the tag CI refuses such a file and the image
  stamps it with `printf '%s'`); a native install with a hand-edited file was.

### Adapter routes: early answers while the upload is still sent

- **Fixed:** `workerIngress.buildWorkerProxy` (adapter mode, `stripHopByHop`) sent `Connection: close`
  to the sidecar (the per-route agent has no keepAlive). A sidecar answering before reading the body
  then closed its socket mid-upload, and when the reset (EPIPE / ECONNRESET) reached the proxy before
  the answer did, the proxy answered 502. The proxy now sends `Connection: keep-alive` (the sidecar
  reads past the unread body); the connection is still one per request (the agent destroys the
  socket at the end of the exchange, an early answer ends it at once). An upstream connection error
  after the answer arrived is no longer handled as an upstream failure: the response pipeline relays
  the answer, or ends a cut one. Tests `[ADRI16]` (1000 early answers to a 512 KiB upload, all
  relayed, a new upstream connection each) and `[ADRI17]` (a socket error injected right after the
  answer arrives).

### OAuth per-user issuer

- `oauth2/src/perUserIssuer.ts`: the `oauth:perUserIssuer` setting (parse, boot problems shared by
  `config-validation.js` and `bin/check-config.js`), the request's issuer and the consent steps'
  issuer check. The host knowledge is the api-server's (`routes/oauth2/perUserIssuer.ts`: the
  adapter ingress's `addressedLabelOf` on the client-facing host, `externalRequestHost` shared with
  DPoP, then the name-to-core row must name this core: one PlatformDB read per request on an
  account host while the switch is on, none otherwise), injected as `perUserIssuerOf` and read per
  request from the live configuration.
- The signed state, the code row and the refresh row carry `issuer` only for a per-user issuer
  (absent: the configured one), so rows and states written before read as today; refresh keys are
  unchanged (still keyed by core id). The discovery handler builds per request and answers
  synchronously while the switch is off. `tokenEndpointAudiences(config, requestIssuer)` takes the
  request's issuer; revocation and introspection take `perUserIssuerOf` too, for their client
  assertion audiences only (their answers keep `issuerFromConfig`).
- `api-server/src/routes/oauth2/hostWrongCore.ts` reads `externalRequestHost` (the per-user
  issuer's host reader) instead of `Host`. `audienceAccount.ts`: `ISSUER_ACCOUNT_MISMATCH`, the
  audit reason of `issuerAccountRefusal` (the answer is unchanged).
- Tests: `[OPIS1-7]` (in-process core with the DNS topology injected), `[OPIS8]` two-core (Core A
  runs with the switch on: `OAUTH_PER_USER_ISSUER` in the child core helper), `[OPIU1-3]`,
  `[CVOA11]` (first published as a second `[CVOA9]`, renumbered), `[CKPU1]`, `[OTKW5]` (the guard's host), `[OAIH5]` (`/reg/service/info` on a user host
  of a DNS-topology app); `bin/init.js` appendix and `docs/oauth2.md` § 2 `perUserIssuer`.

### Address aliases

- `users/aliasShape.ts`: the minted shapes are `r-` + 8 (access aliases) and `a-` + 8 (address
  aliases); `isMintedAliasShape` covers both (registration refusal, alias-bound addressing, the
  former-username reading of the alias index), `isAddressAliasShape` the second. The alias index is
  unchanged: an address alias is an alias of the account of the address shape, so backup and
  restore, account deletion and username changes carry it like any alias.
- `UsersRepository.mintAlias(owner, ownerId, kind)`: `kind` `'address'` mints the `a-` shape; every
  minted value is also checked against the names the platform routes itself and minted again if it
  is one. `getAddressAliasesForUserId`.
- `api-server/src/methods/helpers/addressAliases.ts`: the account's address aliases, their holders
  (live accesses, expired ones included), the ones a consent of a client may bind. The consent's
  resolver (`resolveUser`, now given the `clientId`) fills `addressAliases` with these; the exchange's
  subject session with the alias its grant adopted. `accesses.create` adopts an address alias only
  when the OAuth consent flow sets it on its own context (`addressAliasToAdopt`), never from the
  request; after creating the grant the flow keeps one holder per alias (the earlier grant wins, the
  later withdraws its new grant and refuses `audience-account-mismatch`).
- `consentComposition.composeShownOffer(..., adopt, atUsername)`: an adopted alias makes the shown
  offer pseudonymous and a current grant with another alias (or none) a change of subject; a
  consent at the username (`audienceAccount.audienceNamesUsername`) over a grant holding an address
  alias is one too (`holdsAddressAlias`), and the grant step replaces that grant (the synthesised
  offer carries `atUsername`); `CurrentGrant.alias`.
- `deleteAccessChain(..., { keepAddressAliases })`: the lazy repair of a registry grant that expired
  or predates its client's revoke keeps the address aliases it carried (unheld), every other
  deletion releases them. The post-write holder check also refuses (and withdraws the new grant)
  when the alias left the account's index meanwhile; `account.addressAliases.delete` releases the
  name before withdrawing its holders.
- `helpers/addressAliases.maxAliasesPerAccount(config)`: the one reader of
  `accesses:maxAliasesPerAccount` (`accesses.create` and `account.addressAliases.create`).
- `UsersRepository.scanAddressAliasShape()` and `bin/reconcile-user-cores.js --address-alias-shape`
  (read only): this core's usernames and aliases of the address-alias shape, for the upgrade check.
- Test core and helpers register `methods/addressAliases.ts`.

### Mail: `html-to-text` 10, no `deepmerge` left at runtime

- `overrides`: `html-to-text` raised to `^10.0.1` (locked at 10.0.1) under `email-templates` 13.0.1, which
  still asks for `^9.0.5`. 10.x replaces `deepmerge` 4.3.1 (GHSA-gcqx-w48m-w2h4, prototype poisoning in
  `mergeObject()`, no patched release) with `deepmerge-ts`; same CommonJS `convert` export, no option
  removed, Node >= 20.19. `mailparser` already used 10.0.1, so the tree now holds one copy.
  `npm audit --omit=dev` is clean; mail tests unchanged.

### Adapter routes: the addressed account

- `api-server/src/addressedAccount.ts`: `addressedLabelOf(host, isPlatformRoutedLabel, domain)`, the
  one reader of "which account a host names" (exactly one label under `dns.domain`, port and final
  dot aside, username shape, not `adapter`, not platform-routed; any other host is a platform
  address), shared by the adapter ingress and the OAuth wrong-core guard, with the predicate of
  `platformLabels.ts` (the username rewriter's, which keeps its own wider rule).
  `perUserAddressingFor(config, logger?)` builds the reading (predicate, domain, `Retry-After` from
  `dns.defaultTTL`); null in dnsLess and without `dns.domain` (one boot warning when adapter routes
  are configured).
- `adapterIngress.ts`: with `addressing` an addressed request is placed with `resolveUserCore` (no
  lookup on a single core, on a platform address or for a declared body over the cap): local or
  unmapped is forwarded with the account, remote answers 421 with `Retry-After` through `refuse()`
  ("retry the same address"; `coreUrl` diagnostic; its own message when the core has no usable URL),
  a lookup failure 500.
- `workerIngress.ts` (adapter mode): every incoming header that reads `x-adapter-name` /
  `x-adapter-base` once `_` is read as `-` is removed, then the ingress's account is set; the base is
  the forwarded `X-Forwarded-Proto` (first value, `http` / `https` only, else the socket's), the host
  as addressed without a final dot, the route root.
- `api-server/src/routes/oauth2/hostWrongCore.ts`: one guard per endpoint (`token` answers OAuth
  JSON, `authorize` the static page) on `POST /oauth2/token` and `GET|POST /oauth2/authorize`,
  mounted ahead of the OAuth routes with the same reading as the ingress; a throw after the answer
  started is logged, not passed on.
- Test harness: `core-process.js` serves `ADAPTER_ROUTES_JSON` with the api-server's boot check and
  addressing; `requestWithHost` in the two-core suite. Tests `[ADRU1-5]` (ingress), `[ADRW1]`,
  `[ADRW3]` (real server), `[ADRW2]`, `[OTKW1-3]` (two cores), `[OTKW4]` (the guard's outcomes).
- `docs/nginx-ingress-sample.conf`: the adapter `location` blocks clear `X-Adapter-Name` /
  `X-Adapter-Base` and say that routing around the core drops the per-user triage.

### OAuth per-user audiences; platform names advertised by every core

- `oauth2/src/audienceTemplate.ts`: the syntax of a per-user audience (`audienceProbe`, a probe
  label in place of `{username}`, then the registry's and the template's usual URL rules: one code
  path). `resourceIndicator.ts` `matchAudience`: exact entries first, then per-user entries (a
  suffix test against the entry's comparison form, no regex built from it), answering the
  instantiated audience and its label; `/oauth2/authorize` stores it, the exchange's step 5 matches
  the caller's list with it. `audienceAccount.ts`: the binding (platform predicate first, then the
  current username or an address alias) at the signed-in `/offer`, in `/accept` before anything is
  composed or written, and on the exchange's home core.
- Token exchange step 6 reads the subject's former usernames from the home core's users index
  (`sessions.formerUsernamesOf`, through `series/namespace.ts` `formerUsernames`: its aliases minus the
  minted `r-` shape and the current username; a failed read refuses the exchange) and accepts a per-user
  label naming one; the consent side's type (`ConsentAccountNames`) cannot carry them.
- Token exchange step 5b: the optional `subject_token_resource` against the subject's audience
  (`sameResource`), before the 421; its shape in `requestShapeRefusal` (bounded by the caller's
  list, `isValidResource`, no placeholder). New audit reasons `subject-resource-mismatch`,
  `audience-account-mismatch` (exchange and consent), `audience-not-listed` (consent).
- `api-server/src/platformLabels.ts`: the one predicate for "a name the platform answers itself"
  (`ignoredUsernameSubdomains(config)` or `platform.isNameRoutedByPlatform`), used by the username
  rewriter (`expressApp.ts`, previously inline) and injected into the OAuth routes as
  `isPlatformRoutedLabel`. `sessions.addressAliasesOf` feeds the binding the account's address
  aliases (empty for now) through `resolveUser` and `readSubjectSession`.
- `Platform.registerSelf` advertises the core's `dns.staticEntries` keys and its issuer label under
  `dns.domain` as `dnsNames` on its core-info row (only when there are some);
  `refreshPlatformNames` merges every core's, so a sibling core refuses them at registration and
  rename and `isNameRoutedByPlatform` answers them everywhere. The platform-config snapshot is
  unchanged (these names are per core). Add per-user audience entries once every core runs this
  release: an older core matches such an entry to nothing and ignores a sibling's `dnsNames`
  (both fail closed, but that core keeps accepting a sibling's issuer label as a username until
  it upgrades).
- `bin/oauth-client.js`: `--audience` help, `template-from` note (a per-user entry is valid on
  every core). Config and install-wizard comments of `oauth.clientMetadataDocuments` say the same.
- Tests `[OPUA]`, `[OPUE]`, `[OPUX]`, `[OPUC]`, `[OPUR]` (oauth2 unit, api-server end to end on
  both engines, two-core); the core-process helper takes `STATIC_ENTRIES_JSON` and `OAUTH_ISSUER`.

### Tests: the suites that need rqlited fail without it

- The two-core suite (`[RG2C]`, api-server `reg-2core-seq.test.js`) and the two-node mTLS cluster test
  (`[RQMTLS]`, `storages/engines/rqlite`) skipped with one console line when `bin-ext/rqlited` was
  missing, so a local run (a git worktree has no `bin-ext/`) read green without them. They now fail
  with a message naming the binary's path and the way out; `SKIP_2CORE=1` skips them explicitly,
  with a `SKIPPED` line naming the variable (`test-helpers/src/requireRqlited.ts`). CI's test job
  runs `just setup-dev-env`, which installs rqlited and aborts the job when that fails, so CI runs
  them as before.
- The two-core suite file is `reg-2core-seq.test.js` again: without the `-seq` suffix the parallel
  test mode (`just test-parallel`, local only) ran it alongside other files.

### OAuth client metadata documents

- A metadata-document client is a registry row `oauth-client/url~<first 40 hex of sha256(URL)>`
  (`components/oauth2/src/clientMetadataId.ts`: `metadataClientKey`, `clientRef` / `clientKeyOf`,
  `publicClientId`, `metadataClientStamp`; the `url~` prefix is reserved: `clientIdError` and
  `persistClient` refuse it on any other row). New row fields: `origin: 'metadata-document'`,
  `metadataUrl`, `metadata = { fetchedAt, expiresAt, contentDigest, lastUsedAt }`. The translation
  from the URL to the key happens at `/oauth2/authorize`, at `/oauth2/token` (body `client_id` and a
  client assertion's `iss`), `/oauth2/revoke`, `/oauth2/introspect` and in the CLI; everything after
  (signed state, codes, refresh rows, the session index, session names `oauth:url~…`, the nonce and
  assertion `jti` keyspaces) uses the key.
- `clientMetadata.ts`: the URL policy (`clientIdUrlProblem`), the fetch through `peerFetch`, the
  document check (`clientMetadataProblem`), the row (`buildMetadataClientRow`: the template applied at
  every fetch, `updatedAt` changed only when `contentDigest` over the derived fields changes, so a
  content-identical refetch keeps a consent in progress valid), per-core budgets, negative cache and
  in-flight sharing, `resolveMetadataClient` (`/oauth2/authorize`), `refreshMetadataClient` (CLI) and
  `pruneMetadataClients` (master sweep: unused for the absolute refresh lifetime + 7 days, suspended
  rows kept). `clientMetadataConfig.ts`: the settings and their validation (`config-validation.js`
  `checkClientMetadataDocuments` and warnings, `bin/check-config.js`); the template's scope is checked
  against the grammar at boot (`registryBootCheck.ts` `checkClientMetadataTemplate`, a warning).
- `clientRegistry.ts`: `persistMetadataClient` (the registry rules plus `validateMetadataClient`,
  `updatedAt` kept); `persistClient` refuses on such a row a secret, `canIntrospect`, `canExchange`,
  allowed features, `anyAudience`, insecure redirects, DPoP and a `jwksUri` off the document's host.
- Confidential documents: `clientMetadataProblem` reads `jwks_uri` (on the document's host),
  an inline `jwks` (when no `jwks_uri`) and `token_endpoint_auth_signing_alg` for
  `private_key_jwt` only (ignored with `none`). `authenticateClient` checks an assertion's `iss` /
  `sub` against the row's `metadataUrl` when it has one, and burns the `jti` under the row key;
  `/oauth2/token`, `/oauth2/revoke` and `/oauth2/introspect` translate an assertion's URL `iss` to
  the row key. `CLIENT_ASSERTION_ALGS` gains `RS256` (`jwks.ts` `keyMatchesAlg` binds it to RSA
  keys).
- The access stamp: api-server `routes/oauth2/sessions.ts` `mintAccessDirect` stamps
  `clientData.oauth.client` on a session of a `url~` client's grant (not a derived session), and
  `grants.ts` stamps the grant at each registry consent (`setGrantClient`).
- Audit events `oauth.client.metadata_fetched` / `oauth.client.metadata_refused` (user-less, declared
  in `audit/src/ApiMethods.ts`); `ClientView` gains `origin` and `metadataUrl`.
- `metadata` also carries `authMethodSource`, `firstConsentAt` (written once by `/accept`,
  `recordFirstConsent`, over the row re-read) and `operatorRefreshedAt` (`refresh-metadata`). A row
  without either is provisional: a per-core creation budget (`newClientsPerMinute`) and a sweep pass
  that deletes it past `unconsentedRowSeconds` through `storage.deleteClientRow` (no tombstone,
  `url~` keys only: nothing can reference a row no consent reached, and a tombstone per discarded
  row would load every core's revoke cache).
- Permanence comes before the code: `/accept` calls `recordFirstConsent` (`marked` / `already` /
  `gone`, a store error thrown) before `setCode`; a failed write answers `server_error`, a row gone
  meanwhile 400, and no code is written either way. The code and refresh grants re-mark a row read
  as provisional at their success exit (`reassertPermanentRow`, best-effort), and the sweep reads a
  provisional row again right before deleting it. Both grants wrap their revoke-epoch read (a store
  error answers `server_error` after the orphan revoke / the consumed-row restore).
- `pruneMetadataClients` skips every row that is not `active` before the provisional rule (a
  suspended provisional row is kept); `suspend` / `resume` on a provisional row print what becomes
  of it.
- The creation budget's unit is reserved before the fetch and refunded when no row is written
  (unreachable, invalid, derived row refused): it bounds rows written, not attempts.
- `sampledRefusal(host, reason, now, subKey)` also caps refusal records at
  `REFUSAL_EMIT_CAP_PER_MINUTE` (60) per reason and minute over every key (reasons a fixed set,
  `RefusalReason`); the next emitted row of that reason carries `dropped`. `detail` and `host` are
  cut to 256 characters, the sampling key's host part too; `reportClientAuthRefusal` reduces the
  grant type to the known ones or `other`, and at `/oauth2/token` takes the body's URL `client_id`
  as the hint for a row gone (a revoked client still recorded); the sweep's re-read also checks the
  row is still active.
- Refusals (`metadata_refused` rows and their warnings) go through `sampledRefusal`: one per
  (host, reason) and minute per core, the count in `suppressed`, `metadataUrl` cut to 256; reason
  `client-auth` records an `invalid_client` of such a client at the token, revocation and
  introspection endpoints (endpoint and grant type in `detail`).
- A refetch and the hourly use record re-read the row before writing (status, trail and a
  concurrent refetch kept; a row removed during the fetch is not written again).
- Codes carry `issuedAt` (`storage.codeIssuedAt`: a row without it reads `expiresAt - 600 s`;
  `CODE_TTL_SECONDS` moved to `storage.ts`); the code and refresh grants read the revoke epoch
  directly (`getRevokedAt`) and refuse what was issued at or before it; the consent's
  `madeBeforeClientRevoke` compares with `<=`.
- One epoch comparison, `storage.issuedBeforeClientRevoke(issuedMs, revokedAt)` (issued at or
  before `revokedAt + REVOKE_CLOCK_MARGIN_MS`, 5000 ms), at the code and refresh grants, the
  consent's grant reuse, `MethodContext.checkOAuthClient`, the token exchange (subject session and
  derived-session reuse) and introspection.

### Email any-case uniqueness (cleartext piiMode); restore rollback; SSO bindings in single-account backups; values holding `/`

- New `PlatformDB.getUsersUniqueFieldAnyCase(field, value)`: the field's rows matching
  `anyCaseLikePattern(value)` (`storages/interfaces/platformStorage/anyCase.ts`: the trimmed value,
  `%` `_` `\` escaped, a non-ASCII character as `_`), the stored value trimmed of `TRIMMED_CHARS`
  (what JavaScript's `trim()` removes); a superset the caller narrows. rqlite: the key range of the
  field (primary key, BINARY order), then `trim(substr(key, n), chars) LIKE pattern ESCAPE '\'`
  (SQLite's LIKE is ASCII-case-insensitive). PostgreSQL: `key COLLATE "C"` range on a new index
  `platform_kv_key_c ON platform_kv (key COLLATE "C")`, created by the engine's `init()` (`CREATE
  INDEX IF NOT EXISTS`, next to its `CREATE TABLE IF NOT EXISTS`; no schema migration), then
  `btrim(...) ILIKE pattern`. Conformance tests `[ANYC1-2]`. Cost in cleartext mode: each call scans
  the email rows of the field's key range (O(accounts)); a claim makes one or two such calls, a
  whole-backup restore one per email row (O(n^2) over the email rows). The auto-deletion sweep does
  not scan per account: `createPassFactsLoader` (api-server `autoDeletionSweep.ts`, new optional
  `SweepDeps.beginPass`) reads the email rows once per pass (`Platform.getUniqueValueIndex`: one
  `getAllWithPrefix('user-unique/email/')`, rows keyed by `PiiHasher.normalize`, each lookup narrowed
  with `anyCaseLikeMatches`, the JS form of the rqlite query, so the owners and refusals are those of
  the per-account check), when the first evaluated account needs them; `loadAccountFacts` and
  `isEmailHeldByAnother` take that index (optional). Hashed mode reads nothing more (one exact read
  per account). Test `[EMCI7]`. The claim paths still scan per claim: a normalised key per address
  in cleartext mode would remove that scan (a data migration, not done).
- PostgreSQL `init()`: the `platform_kv_key_c` creation treats `duplicate_table` (42P07) as success
  (`IF NOT EXISTS` is not atomic across two booting sessions; not `CONCURRENTLY`). Test `[PGIX1-2]`.
- `parseEntry` of both engines (`getAllWithPrefix`, `getAllForUser`, `exportAll`) and the restore's
  v1 `parseRawPlatformEntry` use `parseUserRowEntry` (`storages/interfaces/platformStorage/userRowKey.ts`):
  type and field end at the first two `/`, the value (or username) is the rest of the key. Was
  `key.split('/')[2]`. Conformance test `[MUV06]`.
- `Platform.getUniqueValueRows(field, storedValue)` / `getUniqueValueOwners`: hashed mode or a field
  compared as written: the exact row; cleartext mode and a `CASE_INSENSITIVE_FIELDS` field (email):
  every row whose value `PiiHasher.normalize`s to the same. `isUniqueValueHeldByAnother(ownerToken,
  field, storedValue)`, `isUniqueValueTaken(field, value)` (plaintext). The claims consult it first in
  cleartext mode (`#otherSpellingHeldByAnother`, which returns before any read in hashed mode):
  `#claimUniqueValue` (`updateUser` create/update), `#reserveForRegistration` step 8,
  `setUserUniqueFieldIfNotExists` (emails container, `/system` reservations, reconcile),
  `checkUpdateOperationUniqueness`; registration step 3 lists the email conflict in any case. The
  answers that a value is free use `isUniqueValueTaken` / `isUniqueValueHeldByAnother`:
  `auth.emailCheck`, `auth.emailChallenge` (`refuseTakenAddress`), `/system/users` reservation
  conflicts, `container.isRowFreeFor` (gates `addEmails` and the resend). Check-then-claim: two
  concurrent claims of two spellings can both pass (the held-address check then flags both).
- `heldAddress.isEmailHeldByAnother` is `platform.isUniqueValueHeldByAnother` on the email;
  `emailSpellings` removed. A row of another spelling held by another account still counts as held
  when the account holds its own spelling (unchanged rule).
- `reconcileEmailRows` returns `heldBy` (cleartext mode: per held account, the other holders and the
  spelling each holds); `bin/reconcile-user-cores.js --emails` prints them.
- Restore `_writePlatform`: a unique row is not written when `coreRouting.isUniqueValueHeldByAnother`
  (another spelling of an email in cleartext mode), counted in `uniqueValuesLost`; in hashed mode
  this is one more exact read per unique row (a restore, not a hot path).
- `RestoreOrchestrator.rollBackAccount(userId, username)` -> `'removed' | 'emptied'`:
  `_clearUserData` (needed: the account deletion does not remove the audit and the series), then,
  for an account the restore created, `usersRepository.deleteOne` (index entry, platform rows owned,
  routing rows of the name and its aliases, access index, reset requests, external ids). An account
  indexed before the restore (`preExistingAccounts`, recorded by `_restoreSingleUser`) is only
  emptied. `bin/backup.js` (`--verify-integrity`): loud warning per emptied account, a failed
  rollback is listed (`report.rollbackFailed`, "Rollback INCOMPLETE", recovery commands), never
  counted as rolled back; the withdrawn erasure is put back as before.
- Backup: `UserBackupWriter.writeSsoBindings` / `UserBackupReader.readSsoBindings`
  (`sso-bindings.jsonl`, newest run of a chain); `BackupOrchestrator.backupUser` writes the
  account's unique `sso-*` rows (`ssoBindingsOf(platformDB.getAllForUser(token))`, storage form;
  option `withSsoBindings`, not for whole backups, whose platform rows hold them), every run, so a
  binding released since an earlier run is not brought back. Restore: read in `_importUser`
  (`isSsoBinding`: an `sso-<provider>` field and a non-empty value, `/` allowed; anything else
  warned and dropped), added to the derived rows of an account the backup has no platform rows of.
- `Platform._piiHasherForTests()` (test seam, as `_setDependenciesForTests`).
- Tests: `[RXCR24]` (rollback of a created account and of a pre-existing one, multi-core CLI),
  `[RXCR27]` (bindings, a subject holding `/`, CLI), `[RXCR28]` (a binding released before an
  incremental run is not restored), `[RXCR25-26]` (business unit), `[EMCI1-6]` (the core's platform
  switched to cleartext mode over the test store, its own hasher put back: registration, email
  change, emails container, `emails.add` through the API, availability check and email challenge,
  reset mail, reconcile holders), `[PLUC6]`, `[MUV06]`, `[ANYC1-2]`; `[RSLK6]` on a cleartext platform
  over the store (was a stub), `[RSLK5]` stubs the store reads. `[WHBK] [WB08]`: the clock (`Date`)
  is stopped from the first send until `[OZGP]` moves it past the interval (sinon, `Date` only,
  restored in its own hook), so a slow store no longer lets the throttled sends through nor the
  retry fire before the assertions. `Platform-unique-values.test.js` holds no literal NUL any more
  (git reads it as text).

### Adapter routes: dispatcher, shared proxy core, validator

- New `business/src/adapterRoutes.ts`: the single `adapterRoutes` validator
  (`describeAdapterRoutes` -> `{ routes, problems, warnings }`, `adapterRoutesInputFromConfig`,
  `parseAdapterRoutes`, `checkAdapterRoutesAtBoot`; refuses this core's own listener and worker ports
  as upstream, `idleTimeoutMs` above 24 h, port 0, the `acme-challenge` label), called by `config-validation.js`
  (`checkAdapterRoutes` + warnings), `bin/check-config.js`, `bin/master.js` (boot check before the
  workers fork) and `server.ts`.
- New `api-server/src/adapterIngress.ts`, first in the request chain (`adapters -> sites -> hfs ->
  previews -> express`; not built without routes): path-only match on the WHATWG-normalised path,
  which is also the forwarded path (raw query appended), 400 on encoded separators / `%00`.
- `workerIngress.ts` `buildWorkerProxy` gains opt-in options, defaults unchanged for the HFS and
  previews workers: `protocol` (`https:` upstream, verified against the upstream's own name or IP,
  not the client `Host`), `stripHopByHop` (both directions; `Connection` tokens never remove `host`,
  `content-length` or the `x-forwarded-*` headers; the request framing is derived from the received
  headers: the declared length, else chunked whatever the method; repeated response headers kept as
  separate lines), `forwardedHeaders: 'adapter'`, `maxBodyBytes` (413 on a declared length or once a
  chunked body crosses it), `messages`, `logPathOnly`, `releaseOnClientClose`, `agent`; the 502 / 504
  bodies share one helper. Adapter routes use a per-route agent without keep-alive.
- `adapterIngress.ts`: TRACE answers 405, a `transfer-encoding` other than `chunked` 400 (both before
  the upstream, `connection: close`); `attachAdapterContinueCheck` (a `checkContinue` listener, only
  with routes) answers 413 before `100 Continue` and hands every other request to the server's
  `request` listeners, as Node does by default.
- `hasEncodedSeparatorOrDotSegment` moved from `hostedSitesIngress.ts` to `ingressGuard.ts` (shared,
  no behaviour change). `Platform` `ROUTE_SEGMENT_NAMES` and `hostedSites` `DNSLESS_ROUTE_SEGMENTS`
  gain `adapter`.
- `default-config.yml` documents `adapterRoutes: {}`; the `bin/init.js` appendix and
  `docs/nginx-ingress-sample.conf` carry an example; new operator guide `docs/adapter-routes.md`.
- Tests: `[ADRC]` (validator), `[ADRI]` (dispatcher against a fake upstream), `[ADRE]` (the real
  api-server, both topologies, PG and SQLite).

### socket.io: notifications reach a socket authenticated while its namespace was released

- `socket-io/Manager.ts`: namespace contexts are keyed by the namespace object, not its name.
  socket.io releases a namespace once its last connected socket leaves, even while another
  socket of it is still in the handshake; that socket joins the released object and the next
  connection gets a new object under the same name. A context keyed by name was rebound to the
  newer object, and the sockets of the older one received no notifications. Each object now
  keeps its own context and subscription (`[SION7]`).

### Tests: no 429 asserted under a delay that a slow run can outlast

- `mfa.test.js` `[MA12]`, `credential-entry-dispatch.test.js` `[CEPB]`,
  `account-auto-deletion.test.js` `[ACST18]`: a delayed attempt is asserted under a delay of 60 s
  or more; a test about a delay running out reads the delay from storage and sleeps past it (or
  moves its end into the past). A 1 s delay could lapse during the next login + verify on a busy
  run, answering 400 / 200 instead of 429. `[CEPB1]` is split (`[CEPB1B]` waits the delay out).
- `mfa.test.js` `[MSMS12]`: a re-sent challenge is asserted accepted only when its answer came back
  within the session lifetime (3 s), and the final verify is sent past the lifetime counted from
  the login answer.
- `sockets.test.js` `[JC99]`: waits until every socket is connected before changing anything,
  fails a refused `streams.create` at once, and names the notifications each socket received when
  one is missing.
- `account.test.js` `[ACCO]`: a refused before-all login also reports the stored account state
  (does the stored password match, its time, the failed-password tally).

### OAuth token exchange: derived sessions, audience on sessions

- New `oauth2/src/grants/token_exchange.ts` (`handleTokenExchange`, `TOKEN_EXCHANGE`), dispatched by
  `routes/token.ts`; a refusal outcome may carry `extra` body members (`coreUrl`). Host deps
  `readSubjectSession` and `issueDerivedSession` (api-server `routes/oauth2/sessions.ts`). The
  lifetime floor (2 s) is checked, then the response parts (hooks included) are computed, before
  the derived session is issued; the audience is checked before the home core is named (421).
- Derived session row: `name oauth:<resource server>`, `deviceName oauth-exchange:<subject session
  id>` (one per subject session and resource server), `clientData.oauth.exchange = { subjectClientId,
  subjectAccessId, subjectCreated }`, the subject's `dataGrantId`, chain, alias and permissions; no
  `audience`, no DPoP. A found row is reused only when live and created after the resource server's
  revoke epoch (`notBefore`); otherwise it is deleted through `deleteAccessChain` (an expired row
  still holds the slot) and a new one minted. After a mint the subject is read again: gone, the new
  row is deleted (`invalid_grant`); re-cut, the new row follows it. A reused row whose expiry or
  permissions change is reindexed. `mintAccessDirect` gains `audience`, `deviceName`, `exchange`;
  `sessionClientData` writes `audience` / `exchange`. `createAccess` (from `/accept`) and
  `mintRefreshedAccess` (from the refresh row) record the audience on a registry client's sessions
  only. `readSubjectSession` reads the grant the session row names.
- `oauth-at/` index rows gain `exchange`; a derived token's row has no core tokens and no audience.
- `accessDeletion.ts`: `deleteAccessChain` / `accessChainIds` delete the derived sessions of a
  deleted session (first pass and final pass, the final one with what a deleted derived session
  created meanwhile). `oauthGrantPurge.ts`: a derived session does not bind its client's grant to
  the resource server's purge.
- `MethodContext`: `checkClientNotRevoked` also checks `clientData.oauth.exchange.subjectClientId`
  (same epoch and status read, `checkOAuthClient`; the epoch compared with `subjectCreated`); the
  revoke epoch refuses a session created at or before it (`<=`, as the exchange and introspection);
  new `checkAudienceBinding` after it.
- New `oauth2/src/audienceBinding.ts`: `oauth:audienceBoundSessions` as a boolean or the strings
  `true` / `false` (any case), used by `MethodContext`, `registryBootCheck` and the validators;
  `config-validation.js` and `bin/check-config.js` refuse any other value (a boot problem).
- Introspection: a derived token checks both clients (the subject's client's epoch against
  `subjectCreated`, from `introspectAccess`) and answers `client_id` / `act`; audit
  `oauth.token.introspected` gains `actorClientId`. New audit methods `oauth.token.exchanged` (user)
  and `oauth.token.exchange_refused` (user-less), declared in `audit/src/ApiMethods.ts`.
- Registry: `OAuthClient.canExchange` (registry only, `client_secret_basic` / `private_key_jwt`,
  non-empty `allowedAudiences`, never `anyAudience`), in `VETTED_FIELDS`; withdrawing it is a
  narrowing (`narrowedGrantFields`). `checkRegistryClients(platform, config?)` warns once when a
  client may exchange and `oauth:audienceBoundSessions` is off. `RESERVED_KEYS` unchanged; new
  `EXCHANGE_RESERVED_KEYS` (`tokenResponse`: `api_base`, `issued_token_type`;
  `introspectionClaims`: `act`) passed to `runHook` (new optional third argument) in the exchange's
  response and a derived token's introspection only; `HookCtx.actor`.
- Config: `oauth.audienceBoundSessions` (default `false`); the `bin/init.js` appendix shows it with
  the grant type URN.
- Tests: `[OTX01]` to `[OTX22]` (oauth2), `[ORI11]`, `[OCLI24]`, `[OTXE01]` to `[OTXE20]`
  (api-server), `[2C78]` (two cores).

### OAuth registry: `launchTypes` vetted, narrowing notice

- `clientRegistry.VETTED_FIELDS` gains `launchTypes` (`changedVettedFields`, the review trail and
  `resume` follow); `changedVettedFields` reads an empty list as none (a row from before the field).
  New `narrowedGrantFields(before, after)`: `scope`, `allowedAudiences` (not when `anyAudience` is
  set), `allowFeatures`, `launchTypes` lost an entry, or `anyAudience` withdrawn (not
  `offlineAccessAllowed` nor `grantTypes`: the refresh grant reads them). `bin/oauth-client.js update`
  prints the `purge-grants` hint for them on a registry client. Test `[OCLI23]`.
- `grants/refresh_token.ts`: a registry client whose `grantTypes` lacks `refresh_token` is refused
  next to the `offlineAccessAllowed` check (before the token is read). Test `[OTR-GT1]`.

### SQLite events read plan for `modifiedSince`

- `UserDatabase` (`storages/engines/sqlite`): a read with no stream filter and a `modified > X`
  condition first counts the rows modified since `X` on the covering `events_modified` index, capped
  at `modifiedProbeCap` (20,000). Under the cap the query runs `INDEXED BY events_modified` (at most
  the cap fetched and sorted); otherwise the condition renders as `+modified > X` and the `time` index
  is walked as before. No new index and no statistics: measured on 2M audit rows, `ANALYZE` (STAT4)
  left the planner on the time-index walk. `_setModifiedProbeCap` is a test hook. Test `[SQQP9]`.
  Measured on 2M rows: a page whose cursor lies below the rows modified since the bound went from
  5,365 ms cold / 577 ms warm to 1 ms; `modifiedSince` over the whole log stays ~4 ms per 1,000-row
  page; at the cap the `INDEXED BY` plan sorts 20,000 rows, ~20 ms. Past the cap the walk is the old
  one (the cliff is the cap). The query item is not mutated (the `+modified` variant is a copy).
- `UserDatabase`: new table `events_terms (term TEXT PRIMARY KEY) WITHOUT ROWID` holding the
  lowercased `access-…` / `action-…` stream ids, written with the row (`insertRow`, one transaction,
  on `createEvent`, `createEventSync` and `importAllEvents`). `getAllAccesses` / `getAllActions` read
  it instead of `events_fts_v` (fts5vocab `'row'` decodes every posting of those terms: 2 per audit
  row). Filled from the vocabulary when the table is created (`rebuildTerms`, on `init` of a file
  without it; logged when over 1 s) and refilled after `deleteEvents`, so terms without rows drop out
  as before. The `'instance'` vocabulary with a skip-scan was tried: no faster. Test `[SQQP10]`.

### Restore withdraws the erasure record of the accounts it restores

- `RestoreOrchestrator`: `erasures` / `staleErasureMs` (set in `init()` from `getErasuresLocal()` /
  `STALE_ERASURE_MS`; not set: not consulted). `_assertNoRunningErasure` refuses the whole restore
  (`restoreAllUsers`: every user not skipped as a conflict; `restoreUser`: the target id) before any
  write when a record is fresher than `STALE_ERASURE_MS`. `_withdrawStoppedErasure`, first thing in
  `_restoreSingleUser`, takes the target id's record over with `claim` (compare-and-set) and deletes
  it, warn line, and returns it; a lost `claim` (an erasure resumed meanwhile) fails that account's
  restore. Only the target id is touched (with `remapUserId`, the target, not the source). Before it,
  without `overwrite`, an account the index still holds is refused (`_isIndexed`), so a restore the
  index would refuse anyway never withdraws a record.
- `restoreAllUsers`: `_assertNoRunningErasure` checks every account it would restore before any
  write, and a running erasure refuses the whole run (nothing restored, nothing withdrawn); it does
  not skip that account and go on. Per-account failures after that point stop the run as before.
- A failed account restore puts its withdrawn record back: `_restoreSingleUser` withdraws, then
  imports the account (`_importUser`); on a throw there it calls
  `rearmWithdrawnErasures([record], reason)`: `insertIfAbsent` (a newer record is kept) of
  `{ ...record, doneSteps: [], lastError }` with the original `updatedAt` (stale: the sweep
  completes it at its next pass, and a retried restore is not refused for 15 minutes), error line.
  `doneSteps: []` because the restore wrote back what the done steps had removed (a resume skips
  done steps); the teardown runs again too. Only an account whose import completed is added to
  `report.erasuresWithdrawn` (full rows); its withdrawal stands when a later step of the run fails
  (another account, the platform rows, external ids, aliases): it is restored and is not erased.
  `bin/backup.js --verify-integrity` calls it for the accounts it rolls back and drops them from the
  report's withdrawn list; the rollback now passes the username to `_clearUserData`, so the series
  of a rolled-back account are dropped too (they were left in place).
- `Deletion.eraseAccount(account, { resumeOnly })` now returns a boolean: with `resumeOnly`,
  `openErasureRecord` finds no record of that id and username to take over (none, another name, or
  a fresh one / a lost `claim`: a restore or another erasure holds it) and the call returns false
  without running a step (no new record, no heartbeat). The sweep's `completeErasures` calls
  `erase(account, { resume: true })`, logs a false at warn ("nothing erased", after its
  "completing" warn line) and counts it neither completed nor failed. Restore and a completion race
  through the record: the restore's `claim` makes it fresh (the completion is a no-op), the
  completion's `claim` makes the restore fail, a withdrawn record makes the completion a no-op.
- Record writes of a running erasure are conditional (`Deletion#updateRecord`): each step update
  and the failure update first `claim` the record on the `updatedAt` this erasure last wrote, then
  `put` the change; the heartbeat only claims. One at a time per erasure (promise chain shared with
  the heartbeat). A lost
  `claim` sets `erasureLost`: the step stops the erasure with an `invalid-operation` error and an
  error line, and `closeErasureRecord` leaves the record alone. Before, an erasure frozen past
  `STALE_ERASURE_MS` that woke up after a takeover or a restore withdrawal wrote its record back
  with an unconditional `put` and ran its remaining steps.
- Not changed: the record is per core (never replicated); the restore cannot see another core's
  record. A restore onto another core than the one holding a stopped erasure of the same id is
  refused on a multi-core platform by the routing check (next section) while that erasure has not
  run its `deleteUser` step (which removes the account's platform-wide rows: user-core routing,
  unique fields). Complete the erasure on the core that holds it first (its next sweep pass), then
  restore on the other core with the platform rows. Never delete the record by hand: the first core
  would keep the account indexed with its data and nothing left to erase it.

### Restore checks the routing of the accounts it restores

- `RestoreOrchestrator.coreRouting` (set in `init()` to the Platform; not set: not consulted, no row
  written). `_detectOtherCoreAccounts(users)`: on a multi-core platform (`!isSingleCore`), an account
  whose `getUserCore(username)` is non-null and not `coreId` is a conflict of kind `other-core`.
  `restoreAllUsers` adds them to the conflicts, before any write (an account with a local conflict
  is not checked again: listed once): the run aborts without `skipConflicts` (the abort message now
  ends "Nothing was restored."), they are skipped with it. `restoreUser` throws on one, also with
  `overwrite` (as for `username-taken`). Treated as a conflict rather than like the running-erasure
  refusal (which ignores `skipConflicts`): an account that lives elsewhere is one the operator may
  choose to skip, and either way nothing is written for it. `OTHER_CORE_ADVICE`: back it up there,
  delete it there, restore that backup here; a core gone for good: a replacement core with its core
  id, or the admin route `/reg/admin/servers/<src>/rename/<dst>` (moves every user-core and ext-id
  row of that core, all its accounts, and needs the destination core registered) before the restore.
- `_claimUserCore(username)`, in `_restoreSingleUser` after the erasure withdrawal and before
  `_importUser`: multi-core `setUserCoreIfNotExists` (false: throws, nothing written for that
  account), single core `setUserCore` when the row differs (warn when the row named another core id;
  once per run, warn when `getAllCoreInfos()` lists other available cores). Answers whether it
  created the row (none read before). A refused claim puts the withdrawn erasure record back as it
  was (`_putBackErasures(..., asItWas = true)`: its `doneSteps` and `updatedAt`): the sweep resumes
  it where it stopped, never re-running a `deleteUser` step it did (which could remove the rows of
  the other core's account of the name; that step is also guarded now, see below). An import
  failure re-arms it as before (`rearmWithdrawnErasures`, every step again). An import failure
  releases the row only when this call created it and the name is not in the local index
  (`_releaseUnindexedClaim`, `deleteUserCoreIfValue`); once indexed the row stays (a retry confirms
  it, the re-armed erasure removes it). A kill between the claim and the index leaves a stale
  self-row, which `bin/reconcile-user-cores.js` deletes. "Created" means no row at the read before
  the claim: a registration of the same name on this core racing a failed restore can lose its row;
  `bin/reconcile-user-cores.js` writes it back.
- `_writePlatform`: per row `setUserUniqueFieldIfNotExists` (false: counted in `uniqueValuesLost`,
  fields and restored usernames logged at warn) or `setUserIndexedField`, instead of
  `platformDB.importAll` (INSERT OR REPLACE). A row the same owner holds is confirmed.
  `restoreAllUsers` and `restoreUser` return `uniqueValuesLost`; `bin/backup.js` prints it. The
  server mappings go through `coreRouting` (the Platform).
- `_platformRowsOf(read, accounts)`: `restoreAllUsers` and `restoreUser` write only the rows owned
  by the accounts restored (owner = username or `hashFor('username', ...)`: v2 rows in storage form,
  v1 rows in clear) and their server mappings; the count left out is logged. `restorePlatform`
  (platform only) writes every row, unfiltered.
- `repository.deleteOne`: on a multi-core platform, a username whose user-core row names another
  core (`#otherCoreOf`) keeps its platform rows: `platform.deleteUser`, the user-core row and the
  access-index cleanup are skipped for it, with a warn; the local index, data and collections are
  deleted. User-core rows (the username's and each alias's) are removed through
  `Platform.deleteUserCoreIfValue(name, coreId)` (new; `deleteCoreRowIfValue` on `user-core/`): only
  while they name this core. Single core unchanged (`deleteUserCore`). Covers every caller (account
  deletion, the erasure sweep, admin deletion). Residual: the unique values only this core's copy
  held (an email the other core's account never had) stay reserved under the name: a registration
  with them is refused and a lookup by them answers that core's account, until that account
  releases them or an operator removes the rows. They cannot be told apart by owner, and deleting
  the ones the deleted account carries would remove values the other core's account holds too.
- Not changed: `--overwrite` does not clear the account's current platform rows: an account that
  changed its email after the backup keeps that row and gets the backup's email back when free (two
  email rows). A whole restore that fails on one account (a lost claim included) ends the run: the
  accounts restored before are kept, no platform rows, external ids or aliases are written.
- Fixed: a `--user` restore wrote no platform rows other than the routing row (a per-user backup
  carries none, and `restoreUser` defaulted `skipPlatform` to true). `restoreUser` now defaults it
  to false and reads the platform part with `_readPlatform(reader, isReserved, [{ username }])`,
  which keeps (and checks) only the account's rows and server mapping. Both paths go through
  `_accountPlatformRows(read, restored, imported)`: `_platformRowsOf`, then for each restored
  account without a row there, `_derivedPlatformRows`: one row per
  `accountStreams.indexedFieldNames` field (stored value, else the field's default, as
  `repository.insertOne`), unique for `uniqueFieldNames`, plus a unique `email` row per address the
  account's `:_emails:` container holds as `verified` (`verifiedEmailsOf` over the imported events:
  heads only, not deleted, not trashed); storage form through `coreRouting.hashFor`. Written by
  `_writePlatform` (same held-value protection and count). Unique rows are deduplicated by storage
  form (two spellings of one address are one row in hashed mode); indexed values are passed as
  registration passes them (not coerced to strings). `_importUser` returns `ImportedAccount`
  (external-id `entries`, `verifiedEmails`). A pending address gets no row: the email methods
  reserve a row when an address is proved, not when it is added. Derived rows trust the backup's
  email list as a whole backup's platform rows were already trusted.
- `restoreUser` from a whole backup also writes its external-id namespace rows (`_platformRowsOf`
  keeps `extIdNamespaces`; `importNamespaceRows` writes absent ones only) and returns
  `extIdNamespaceSaltMismatch` like `restoreAllUsers` (`bin/backup.js` prints it for both).
  `_writePlatform` skips, with a warning, the register server mappings of restored accounts
  (`read.ownerNames` set) when `defaultCoreId` is not `coreRouting.coreId`: `_claimUserCore` routed
  them here, the mapping would re-route them to the platform's single available core (another one
  when this core is unavailable). A platform-only restore writes the mappings as before.
- `_emailsHeldElsewhere(restored)`, both paths, after the platform rows: an account whose stored
  `email` field `coreRouting.getUsersUniqueField` gives to another owner is listed in
  `emailsHeldElsewhere` (report; `bin/backup.js` prints it, filtered of rolled-back accounts) and
  warned. A failed lookup is a warning, never a failed restore.
- `restoreUser` callers: `bin/backup.js` only (it passes no `skipPlatform`, so it takes the new
  default).
- `usersRepository.reconcileEmailRows(dryRun)`, `bin/reconcile-user-cores.js --emails [--dry-run]`:
  run per core; for each account of the local index (skipped: no email, the email field not
  unique, a name routed to another core), the stored primary email: held by another account under
  one of its three spellings (`isEmailHeldByAnother`, below) -> `heldElsewhere`, nothing claimed; else its row
  absent -> `missing`, claimed with `platform.setUserUniqueFieldIfNotExists` unless dry run
  (`claimed`; a lost claim is listed as held). Never deletes nor overwrites a row (safe with the API
  running). An account that cannot be read goes to `failed` (warned), the others are done; the CLI
  then exits 1. `--emails` with `--ext-ids` is refused (exit 1): separate passes.
- Not changed: a `--verify-integrity` rollback (`_clearUserData`) leaves the platform rows, the
  routing row and the index entry of a rolled-back account; a rolled-back `--user` restore now
  leaves its email reserved too, and `uniqueValuesLost` still counts its values.
- Tests `[RXCR1-5, 18-20]` (api-server: `bin/backup.js` run as a member of a multi-core platform
  over the test platform store; `[RXCR19]` compares the derived rows with the rows registration
  wrote; `[RXCR20]` the email reconcile), `[RXCR6-17, 21-23]` (business unit), `[DXCR1-2]`
  (api-server: the users repository over the test platform store as a member of a multi-core
  platform). `reg-multicore.test.js` puts back `core:id` with the single-core config (it left
  `core-a` for the later suites of the process); `[RXCR4]` asserts the routing row names
  `platform.coreId` again.

### Password reset and notices: no mail to an address another account holds

- `business/src/emails/heldAddress.ts`: `isEmailHeldByAnother(platform, username, email)`: another
  owner than `hashFor('username', username)` on the row of one of three spellings of the address
  (`emailSpellings`: in hashed mode the address once, the row key being normalised already; in
  cleartext mode, where `hashFor` returns the address as written and nothing normalises it at
  registration, the address as written, `PiiHasher.normalize('email', ...)` and its lowercase).
  Throws when the platform store cannot be read. Also used by the restore report
  (`_emailsHeldElsewhere`) and `reconcileEmailRows`. `isStoredEmailHeldElsewhere(username, email,
  what, logger)` wraps it with `getPlatform()` and warns naming the username. Used by:
  - `account.requestPasswordReset`, step `sendPasswordResetMail` (now async; a rejected step is
    answered as an error by the API runner): held -> `next()` with no mail (same status and body as
    a sent mail, the reset token generated and unused; sooner, no delivery round trip). A lookup
    error answers `unexpectedError` (fails closed).
  - `mfaChange.ts` `sendMfaChangeNotice`: held -> not sent; a lookup error is the notice's failure
    (logged, the MFA change stands).
  - `autoDeletion.ts` `loadAccountFacts`: `emailHeld` (new optional fact) from
    `isEmailHeldByAnother`, and then `mail: 'no-email'`, so `notifiable` and `presetApplies` are
    false: the account is treated exactly as one without an address (`deadline.evaluate` blocks a
    user schedule `no-email` unless `acknowledgedNoReminders`; the preset does not apply;
    `account.setAutoDeletion` asks for `acknowledgeNoReminders`). A lookup error throws (the get/set
    method fails, the sweep skips the account for the pass): an account is not judged on a guess.
  - `sendAutoDeletionMail`, before the switch checks:
    `facts.emailHeld`, or the address found held at the send (`isStoredEmailHeldElsewhere`) ->
    `'rejected'`, not `'off'`: a notice not given, never recorded as given (retried at each pass);
    a lookup error is `'failed'` (retried at the next pass).
- Checked, not guarded: the verification and registration-challenge mails go to the address being
  proved, the welcome mail to the address just registered. No other sender mails a credential to the stored email (`sendmail(` callers).
- Tests `[RSLK3-6]` (held: no mail, same status and body; absent row: sent; lookup error: fails, no
  mail; cleartext mode, another spelling held: no mail), `[MSN4]`, `[ACST15D]` (view `no-email`,
  acknowledgement asked, no mail, no notice recorded, facts not notifiable, `'rejected'`),
  `[RXCR23]` (restore report, cleartext spelling).
- Not changed: in cleartext mode two spellings of one address are two rows, so registration and
  the email methods accept an address another account holds under another spelling (pre-existing
  uniqueness semantics; the checks above look the spellings up, the writes do not normalise).

### CMC: background writes check the account first

- `cmc/src/accountWriteGuard.ts`: `guardAccountWrites(mall, { accountStatus, logger })` wraps a mall
  (Proxy, groups bound to themselves, one stable function per method) so
  `events.create|update|updateWithMerge`, `streams.create|update` and `accesses.create|update` first
  await `accountStatus(userId)` (`'active' | 'gone' | 'erasing'`); otherwise the write rejects with
  `AccountGoneError` (`code: 'cmc-account-gone'`, `isAccountGoneError`). The line names the operation
  and the record (id, type; not its streams, whose ids can name the counterparty, nor its content):
  info for `gone`, warn for `erasing` (at most once per account per 10 min in a process, info
  otherwise). Reads and deletes pass through.
- api-server `helpers/cmcMall.ts`: `cmcAccountStatus` = `gone` without a users-index entry, `erasing`
  with an entry and an erasure record (`getErasuresLocal().get`), `active` otherwise, so the guard
  closes from the first step of an erasure. `buildBackgroundMallForCmc()` (promise-cached) /
  `guardCmcBackgroundWrites(mall)` give the guarded mall to the dispatch middleware, the retry loop,
  the member sweep, the accesses.update and accesses.delete post-hooks, the delegation detach notice
  and the stream-delete narrowing. Request-time hooks keep the plain mall. `cmcLoopUserIds()` (the
  retry loop's and ledger pass's `userIdsProvider`) leaves out every id with an erasure record (one
  `listAll()` per tick): an erasure stopped half way would otherwise have its queued deliveries re-sent
  every tick, their bookkeeping writes being refused.
- Expected refusals are not reported as faults: `dispatch.ts` (stamps, retry enqueue), the retry
  loop (`runRetryLoop` leaves the account for this pass at info instead of warning per record), the
  member sweep record and the accesses.update audit event log them at info.
- `accessesDeleteHook`: when the account's own queue refuses a revoke notice (account erased
  meanwhile), the notice goes to the core's deletion outbox (`deletionOutbox`, now also wired into the
  accesses.delete hook and the delegation detach notice).
- Not done, residue: on SQLite with `audit.onUserDelete: keep`, a read by late work still opens (and so
  creates, empty) the account and base databases in the kept directory. Refusing new per-user files
  for an id marked erased in the process breaks a restore of that id into a running core (the mark
  outlives the restore), so it needs a persistent marker that a restore clears.
- `business` `peerFetch.getPeerTransportForTests()`: a suite that replaces the test transport puts the
  previous one back.
- Residual window, by design: a write whose check passed lands after the erasure's data removal only
  if the whole erasure (record, teardown, files, index entry, data) ran between the check and the
  write; for an erasure without teardown (`eraseAccount({ teardown: false })`, a plain
  `repository.deleteOne`) that is only an index delete and a data delete. The same residual window
  applies to a grant minted while the teardown runs (the teardown reads the relationships before the
  grant lands, so no revoke notice is sent for it). The erasure does not wait for or cancel in-flight
  work (it may run on another worker). A storage-level refusal would close it for every writer.

### OAuth extension: grouped consent entries, offer size bound

- `SynthOffer.entryGroups` (optional offer member, `EntryGroup = { key, label, entries }`; extension
  `apiVersion` stays 1). Checked in `callParse` (`scopeGrammar.ts`, every purpose: request, maximum
  set, echo parse) by `typedEntryGroups` against `ENTRY_GROUP_BOUNDS`; the typed copy drops unknown
  group members. A violation is a contract error (`invalid_scope` "scope could not be parsed",
  detail through `logServerError`).
- `MAX_SYNTH_OFFER_BYTES` (256 KiB): `Buffer.byteLength(canonicalJson(offer))` of the normalised offer,
  checked once in `callParse` after the members are typed; also bounds what the per-state offer cache
  holds. An offer that is not JSON (a BigInt, a cycle) is a contract error there too, so a bad
  registered-scope offer no longer throws out of the boot pass over registry clients (the others are
  still checked) nor out of `resolveRequestedScope`.
- Digests and composition unchanged in code: `entryGroups` is an offer member, so it is already in
  `offerDigest`, in the composed `shown` offer and in `shownDigest`. Contract doc in the `extension.ts`
  header (entry keys incl. the level-less form, groups, bounds).

### OAuth: registry fields, vetting status, grant purge

- `clientRegistry.ts`: `clientUnavailable(client, config)` is the one check of a client's status
  (`active` or absent; `suspended`, `review` or any other value refused) and regions (`coreRegion`
  from `core:hosting` and `hostings`), used by `/authorize` (status first, as an HTML 400 before the
  redirect URI is looked at; region after it, redirected), `/offer`, `/accept`, the three grants and
  introspection (token's client with regions, caller status only). New write rules (every kind):
  `status` in `active | suspended | review`, `statusLog` (at most 50 well-formed entries), `name` /
  `description` (a text, or a map by language code; 128 / 1024 characters, no control or
  direction-override characters, newlines allowed in a description), `softwareId`, `regions` (keys,
  unique, at most 32), `maxEntries` (1 to `MAX_SYNTH_ENTRIES`); registry rows: `logoUri` https
  without user information or fragment. `logoAllowed` / `servedLogoUri` against `oauth:logoHosts`;
  `changedVettedFields` over `VETTED_FIELDS`.
- `scopeGrammar.entryCeiling(client)` bounds the synthesised offer (`resolveRequestedScope`), the
  composed re-consent offer at the signed-in `/offer` and, at `/accept`, the grant the consent leaves
  (`consentComposition.grantEntryCount`: the grant after `nextGrantPermissions`, without exclusion
  masks and the client's default forbids; checked before the grant state and any write). Both
  refusals share `scopeGrammar.grantTooLarge`.
- `extension.toClientView` also drops `statusLog`.
- Data API: `MethodContext.checkClientNotRevoked` also runs `checkClientActive`, a per-client status
  read through `revokedClientsCache.getClientStatus` (one platform read per client and
  `oauth:clientRevokeCheckSeconds`, bounded map, fail-open on a read error like the revoke epochs).
- `storage.revokeClientRefreshTokens(platform, coreId, clientId)` ends a client's live refresh rows in
  one core's keyspace; api-server `methods/helpers/oauthGrantPurge.ts` (`purgeClientGrants`) runs the
  purge over the core's local users through `deleteAccessChain`: registry grants, the grants the
  client's sessions name (`clientData.oauth.dataGrantId`), then the remaining minted accesses.
  `REGISTRY_GRANT_PREFIX`, `REGISTRY_GRANT_DEVICE` and `SESSION_NAME_PREFIX` move to
  `routes/oauth2/types.ts`.
- `bin/oauth-client.js`: `purge-grants`; `update --approve` (approves on a suspended client too);
  `resume` refuses while the trail holds a `review` entry after its last `approve`; profile and
  region flags; a stored non-https registry logo is dropped by `update` and `rotate-secret`; `cliEnv`
  gains `logoHosts`, `platformRegions` and `purgeClientGrants` (replaceable in tests).
- `default-config.yml`: `oauth:requireAppAccountMfa` removed (boot warning when set), `oauth:logoHosts:
  []` added (boot warning when malformed); `bin/init.js` appendix names it.

### OAuth: redirect URI matching, one loopback list

- `clientRegistry.matchLoopback` relaxes the port for every host of `LOOPBACK_HOSTS` (`127.0.0.1`,
  `[::1]`, `localhost`), the same host string on both sides; `localhost` was in the list for the
  registration rule only. `resourceIndicator.ts` imports the same list. A presented redirect URI with
  a control character is refused before parsing.

### OAuth2 documentation consolidated (no behaviour change)

- `docs/oauth2.md`: suspension answers as the code does (HTML 400 at `/authorize`, data API refusal
  within `oauth:clientRevokeCheckSeconds`, sessions kept), `revoke`, the purge of a data-grant shared
  by two app-account clients on one offer and its cache bound, where exclusion masks come from,
  `oauth:logoHosts` as an upgrade step, `sso:stateKey` beside `oauth:stateKey`, `show` output,
  troubleshooting rows (loopback redirect URIs, review, `grant-too-large`).
- `components/oauth2/IMPLEMENTERS-GUIDE.md`: permissions on streams that do not exist yet, masks
  refused in offers, the `clientData.oauth` shapes. `INTERNALS.md`: every keyspace, consent
  composition and digests, the grant bound, client status and regions, the purge. `AGENTS.md` points
  to the three.

### OAuth extension: the grant state

- New optional extension hook `scopeGrammar.grantState({ permissions, requestedTokens, client })`
  (`apiVersion` stays 1: an optional hook and optional context fields). Called at every registry
  consent once the grant's final permissions are known and before anything is written; its answer
  (any JSON value, or `undefined` for none) replaces the grant's previous state, stored storage-direct
  at `clientData.oauth.extensionData[<extension name>]` on the grant only (never on a session), and is
  not recomputed at a refresh nor on the owner's narrowing. Bound: 16 KiB of JSON
  (`Buffer.byteLength(JSON.stringify(state))`, `GRANT_STATE_MAX_BYTES`); over it, not
  serialisable, throwing or past `oauth:extensionHookTimeoutMs`: `/oauth2/authorize/accept` answers
  `500 server_error`, the size is logged, the grant is left unchanged.
- The stored state is handed back as `grantState` to `scopeGrammar.echo` and to the `tokenResponse`,
  `idTokenClaims` and `introspectionClaims` hooks (read with the grant's subject, at the code
  exchange, at refresh and at introspection; at `/accept` the new state). Advisory: the echo's
  coverage check is against the session's `permissions` only.

### Accesses: `accessCreation` and the sub-accesses of OAuth sessions

- `AccessLogic.canCreateAccess` refuses an access carrying `accessCreation: forbidden`; the scope
  rules alone are `canManageAsChild`, which the update chain rules of `accesses.update` and the
  access scope audit now use (a creator barred from creating still manages its accesses).
  `accessCreation` joins `INHERITED_RESTRICTION_FEATURES`.
- `accesses.create` by an OAuth session stamps `clientData.oauth.dataGrantId` (the session's grant)
  on the new row, in the insert itself. `reconcileSessionsOfGrant` then brings those accesses, and
  the unstamped ones whose `createdBy` names a session of the grant, within the grant
  (`effectiveChildPermissions`: the meet with the grant's level at each stream through the tree,
  the grant's carve-outs below, the grant's forbidden inherited restrictions); the grant's deletion
  collects every live row stamped with it (`sessionsOfGrant`, and the final pass of
  `deleteAccessChain`).

### State keys: no admin-key fallback

- `signedState.stateKeyFromConfig` and `sso`'s `ssoStateKeyFromConfig` return the configured
  `oauth:stateKey` / `sso:stateKey` or `''`, never `auth:adminAccessKey`. With `''` authorize, accept
  and refuse answer 500, offer refuses the state (400), and the sign-in routes are not mounted
  (fail-closed, as before).
- `config-validation.js`: two `REQUIRED_WHEN` entries, `oauth:stateKey` when `oauth:consentUrl` is a
  non-empty string and `sso:stateKey` when `sso:enabled` is true (a non-string counts as missing; a
  set value goes through `weakSecretReason`, both being in `SECRET_PATHS`). `checkOptionalSecrets`
  skips a path whose `REQUIRED_WHEN` condition holds, so one bad key gives one problem. The boot
  warnings for an unset key are removed (the equal-to-another-key and shorter-than-32 warnings stay).
- `bin/check-config.js`: `checkOptionalStateKey` becomes `checkStateKey`, an unset key under its
  condition is a problem instead of a warning.
- `/oauth2/authorize` checks `oauth:consentUrl` before the state key, so a core without a consent
  page reports the missing page rather than the missing key.
- Test cores spawned by the multi-core suites set a per-core `oauth:stateKey` with their consent
  page (`OAUTH_STATE_KEY` overrides it).

### Call telemetry follows how a streamed call ended

- The call counter and duration of a streamed result are recorded when the result ends (fully
  written, failed while read, or cut by the client), no longer when its method returns, before any
  row is read. A store failing on its first row now counts as `5xx` `unexpected-error` instead of a
  success, a client leaving as `4xx` `client-closed-request` (status 499, not reported as a server
  fault), and the duration covers the streaming. The same holds on the socket and batch paths
  (`Result.toObject`). `Result` gains `onSettled(outcome)`, and `onEnd` now receives the outcome
  (`success` or `aborted`; a failure stays with the error handler).

### `reconcile-user-cores` keeps the routing rows of registrations in flight

- A registration (or an alias mint) claims its name's routing row before it indexes the user, so a
  run during a registration could see the row as stale and delete it, freeing the name for another
  core for a moment. A row found stale is now deleted only if it is still this core's and still
  unowned after a settle delay, on a fresh read of both (`--settle <seconds>`, default 10; `0` keeps
  the former single snapshot); rows that came alive meanwhile are kept and counted in the summary
  (`inFlight`). The tool no longer needs the API stopped.

### Accesses: last sign-in time

- New access field `lastLogin` (seconds): PostgreSQL column `accesses.last_login DOUBLE PRECISION`
  (fresh schemas get it from the table definition; existing ones from the idempotent migration
  `20261102_120000_access_last_login.js`); SQLite stores it in the access JSON, no schema change.
  No data migration: older rows keep it unset until their next sign-in.
- Written by the login chain (`auth.login`, `auth.ssoLogin`) next to `lastUsed` when no second
  factor is pending (whatever `accessTracking.isActive`), and by `mfa.verify` when it releases the
  token (best-effort; a token rotated by another login matches no access). It is covered by the
  access integrity hash (unlike `lastUsed`): every write carries `modified` / `modifiedBy`, so the
  storage recomputes the hash.
- The OAuth consent resolver reads the personal access from storage (not the access cache, which a
  sign-in keeping its token does not refresh) and reports `lastLogin`, else `created`, as the
  authentication time.

### Accesses: `lastUsed` is server-written only

- `schema/access.ts` drops `lastUsed` from the create schema (kept on update, where the protected-field
  check refuses it). `business/src/accesses/accountActivity.ts` skips a `lastUsed` later than now plus
  `ACTIVITY_CLOCK_SKEW_SECONDS` (3600); `activityOf` / `getActivity` take an optional `now`, and the
  auto-deletion sweep passes its own clock (`loadAccountFacts` and `readActivity`), so a test clock
  ahead of the wall clock still sees the use it plants. The schedule's activity floor
  (`autoDeletion/deadline.ts`, the latest activity recorded by earlier passes) is bounded the same way, so
  a future use time recorded before this fix no longer holds the deadline.
- Not guarded: `system.getUserInfo`'s `lastAccess` (an operator report over every access) still takes
  the latest stored `lastUsed`; storage-direct writers (backup restore, migration import) store the
  value they are given.

### OAuth: client keys, lifetimes, rotated refresh marker

- Consumed refresh markers gain `rotated`: once a rotation's new refresh row and session index row
  are durable (and the chain was not ended meanwhile), the marker of the replaced token is rewritten
  `{ consumedAt, rotated: true }` (`storage.markRefreshRotated`), then re-read so an end that read the
  marker still bare and lands after the write is still seen. `revokeRefreshByHash` leaves a `rotated`
  marker as it is and turns only a bare one (a rotation in flight) `revoked`: deleting the replaced
  session inside the retire grace (the account lists both rows for a minute) no longer erases reuse
  detection for the replaced token, whose replay still collapses the chain. One more replicated write
  per refresh; best-effort (a failed write leaves the bare marker, as before).
- New oauth2 modules `jwksUri.ts` (the `jwks_uri` fetch through `peerFetch`, with its cache) and
  `clientLifetimes.ts` (a client's lifetimes clamped to the `oauth:` caps, `offlineAccessAllowed`);
  `jwks.ts` validates EC P-256 / P-384 and RSA public keys (`usablePublicJwkSet` for fetched sets);
  `clientAuth.ts` `hasKeySet` counts a `jwks_uri`, and its new `isConfidentialClient` (a secret or a
  key set) serves introspection. `extension.ts` `toClientView` also drops `previousSecretHash`.
- Server log: every refused client assertion is a warning naming the client and the reason (the
  answer stays the uniform `invalid_client`); an unusable `jwks_uri` is a warning once per fetch. The
  boot pass over the clients (`registryBootCheck.ts`) now also warns, for every client kind, about an
  inline key set that fails the key rules (several keys without a distinct `kid`). `persistClient`
  drops a rotated secret whose window is over.

### Dependencies

- `follow-redirects` 1.16.1 to 1.16.2 (lockfile only, transitive through `acme-client` > `axios`):
  GHSA-mrwp-f3q8-3g9p (high; a `sensitiveHeaders` array built in another JS realm was ignored, so a
  custom credential header could follow a cross-origin redirect). The production-dependency audit gate
  is green again.

### OAuth: OpenID Connect, consent-state key

- New oauth2 module `signingKeys.ts` (`loadSigningKeys`, validated at route mount, `hasSigningKeys`,
  `publicJwkSet`, `signJwt`); `responseHooks.prepareRegistryResponse` signs the id_token and calls the
  extension's `idTokenClaims`; `scopeGrammar.resolveRequestedScope` takes `{ oidcEnabled }`; the
  discovery documents and the JWK Set are built per request from the live configuration (mounted
  always; the OpenID ones answer 404 without a key).
- Code rows of registry clients carry `nonce` and `authTime` when `openid` was requested; the api-server
  resolver of `/accept` reports `authTime` (the personal access's creation, its sign-in; superseded
  by `lastLogin`, see "Accesses: last sign-in time"). A burnt
  nonce is an access-state row `oauth-nonce/<clientId>/<sha256(nonce)>`, kept while its id_token
  lives and at least one hour.
- `signedState.stateKeyFromConfig`: `oauth:stateKey`, else `auth:adminAccessKey`; every route that
  signs or verifies the state uses it. (The admin-key fallback and the unset-key warning were removed
  later: see "State keys: no admin-key fallback".)
- New config keys `oauth:stateKey` (default empty), `oauth:signingKeys` (default empty),
  `oauth:idTokenTTL` (default 300, clamped to 3600); `oauth:audAllowList` removed. Boot warnings: state
  key unset while the consent flow is configured, equal to the admin key or shorter than 32 characters,
  `audAllowList` still set, `idTokenTTL` not a positive integer or above 3600. Boot problem (and
  `bin/check-config.js` problem): a set `oauth:stateKey` that is a placeholder, an unexpanded `${…}`
  reference or (in production) a short or published value (`checkOptionalSecrets`, the
  `weakSecretReason` rule of the required secrets; `oauth:stateKey` is listed in `SECRET_PATHS`). The
  install wizard generates `oauth.stateKey` and its config appendix shows the signing-key block.

### OAuth: introspection, revocation, refresh-chain life

- New oauth2 modules `introspection.ts` (`POST /oauth2/introspect`) and `revocation.ts`
  (`POST /oauth2/revoke`), mounted when the host wires `introspectAccess` / `revokeSession`; new glue
  `api-server/src/routes/oauth2/introspect.ts` (`introspectAccess`, `coreUrlFor`; the session's
  permissions through `storedSessionPermissions`); `revoke.ts` gains `revokeSession`, used for both
  token kinds (a refresh token's row names its session, `accessId`); `revokeChain` stays the reuse
  collapse only.
- New audit event `oauth.token.introspected` (caller client id, `active`, the token's user and client
  when active; never the token), user-less (syslog only), declared in the audit method lists.
  `oauth.token.refreshed` gains `retiredAccessId`; `oauth.token.revoked` is also emitted for the
  client's revocations (reason `access token revoked by the client` / `refresh token revoked by the
  client`, with the deleted session's `accessId`) and for a rotation whose chain was ended while it ran
  (reason `refresh chain ended during its rotation`).
- New audit event `oauth.nonce.reused` (`clientId`, `userId`, `codeId` = the code's hash; never the
  nonce), user-resolved, emitted when a code exchange is refused because its OpenID Connect nonce was
  already used; declared in the audit method list.
- Refresh grant order: Basic / `client_id` consistency, suspension, client authentication and a
  non-consuming read of the row's client binding now run before the atomic consume (the
  post-consume `client_id` check stays as a defence); a rotation re-reads its consumed marker once its
  new rows are durable and, if the chain was ended meanwhile, ends the new refresh row, index row and
  session. `oauth.token.reuse_detected` gains reason `foreign-client` (a rotated token presented by
  another client: no collapse). Refresh-token correlation ids in audit rows (`codeId`, `oldTokenId`,
  `newTokenId`) are now `refresh:` + 12 characters of the token's SHA-256, not its first characters
  (this also changes the format of the existing refresh audit rows).
- Boot warning: `oauth:refreshRetireGraceSeconds` below `oauth:refreshReuseGraceSeconds`. The
  `bin/oauth-client.js update` output warns when a client made public keeps `canIntrospect`.
- Session index rows (`oauth-at/`) gain `refreshTokenHash` (written by the refresh and, after the
  refresh row, by the code exchange); `deleteAccessChain` reads it for every OAuth session it deletes,
  removes the refresh row, marks it revoked and deletes the index row (non-fatal, after the delete).
- Refresh rows gain `accessId` (the session the chain backs); consumed markers gain `revoked`. A
  revoked marker's replay is refused (`oauth.token.reuse_detected`, reason `revoked-token`) without
  `revokeChain`; final refusals after the consume write it; `storage.restoreConsumedRefresh` puts a
  row back only while the marker is still the one its rotation wrote (and takes it out again if the
  token was ended meanwhile). New storage helpers: `revokeRefresh`, `revokeRefreshByHash`,
  `findRefreshCore`, `setSessionIndexRefresh`, `deleteSessionIndex`.
- New config key `oauth:refreshRetireGraceSeconds` (default 60, clamped to `[0, accessTokenTTL]`);
  `handleRefreshToken` takes an optional `retireSession` dependency (storage-direct `expires` update
  plus a cache bust; a failure never fails the refresh).
- The scope echo has one input at the code exchange, at refresh and at introspection: the session's
  stored permissions without its selfRevoke override (`resolveAccess` and the mints return them).
- Test suites: the two-core suite starts its cores with a toy OAuth grammar and covers introspection,
  revocation and suspension across cores (`OAUTH_TOY_EXTENSION` of `test/helpers/core-process.js`).

### Third-party sign-in: state-cookie key

- `sso` component: `signStateCookie` / `verifyStateCookie` take the signing `secret` (was the admin
  key; the HMAC label `pryv-sso-state-v1` is unchanged), the mount deps carry `stateKey` (was
  `adminKey`), and the new `ssoStateKeyFromConfig` (exported) resolves `sso:stateKey`, else
  `auth:adminAccessKey` (fallback and unset-key warning removed later: see "State keys: no admin-key
  fallback"). No dual-key verification: a sign-in in flight across the change fails once
  and is retried.
- New config key `sso:stateKey` (default empty), listed in `SECRET_PATHS` and `OPTIONAL_SECRET_PATHS`
  (boot problem, and `bin/check-config.js` problem: a set value that is a placeholder, an unexpanded
  `${…}` reference or, in production, a short or published value). Boot warnings while `sso:enabled`
  is true: key unset, equal to `auth:adminAccessKey` or `oauth:stateKey`, or shorter than 32
  characters. `bin/check-config.js` shares one optional state-key check between `oauth.stateKey` and
  `sso.stateKey`. The install wizard generates `sso.stateKey` (sign-in stays off) and its appendix
  points the `sso` keys at that block.

### OAuth: registry clients, extension, glue split

- The OAuth glue of the API server is split: `routes/oauth2.ts` keeps the mount (user resolution, API
  calls, extension loading, wiring); the consent records and the `/accept` session are in
  `routes/oauth2/grants.ts`, the storage-direct session paths of `/token` in `routes/oauth2/sessions.ts`,
  the refresh-chain collapse on reuse in `routes/oauth2/revoke.ts`.
- New oauth2 modules: `extension.ts` (contract, hook runner), `scopeGrammar.ts` (whole-scope dispatch,
  core guards, digest, echo bound: the echo's own parse, memoised per client row and echo string),
  `responseHooks.ts`, `routes/offer.ts`, `registryBootCheck.ts`, `sessionIndex.ts`, `clientAuth.ts`
  (`decodeBasicAuth`, moved from the token route).
- New config key `oauth:extensionHookTimeoutMs` (default 5000): bound on each asynchronous extension
  hook; a hook that does not answer in time fails the token request (500, before any new refresh row).
  On a refresh, the consumed refresh row is put back and its reuse marker removed on any server-side
  failure (`storage.restoreConsumedRefresh`), so the chain survives; a suspended client is refused
  before the row is consumed.
- Boot pass over the registry clients: each one whose registered scope the grammar refuses, with
  plain-http redirect URIs on a non-loopback host (registered for them or not), or stored without a
  subject type, is reported with a warning; never fatal.
- `oauth2/consentComposition.ts`: `composeShownOffer` (the composed consent screen, `shownDigest`,
  `subjectChange`; pure) and `nextGrantPermissions` (the grant after a consent: replace exactly or join,
  kept restrictions, default forbids). Client row field `allowFeatures` (registry clients).
- `api-server/src/methods/helpers/oauthSessionReconcile.ts`: `effectiveSessionPermissions` (meet plus
  the two stream-tree passes, shared by refresh, the consent mint and the re-cut) and
  `reconcileSessionsOfGrant`, run by `accesses.update` when an access's permissions change (sessions
  rewritten storage-direct, token cache busted, scoped change notified; no reach: `deleteAccessChain`).
- The glue resolves the consenting user with the owner's personal token only; a session removed after a
  failed code exchange is tombstoned in the breach-scope index; grant deletions use the base access id
  (an updated grant, whose wire id carries a version serial, was not found, so a change of subject mode
  on it failed).
- `bin/oauth-client.js` runs its program only when executed; its registry command functions are
  exported for tests (`components/oauth2/test/oauthClientCli.test.js`).
- Storage-direct session mints (consent, refresh, client credentials) now emit the access-change
  notifications (coarse and scoped) and write the breach-scope index row, as `accesses.create` does.
  Refreshed and client-credentials sessions were previously missing from that index.
- `suspend` / `resume` of the operator CLI write the status only, without the registration rules, so a
  row registered before a newer rule stays suspendable.

### Aliases: shared by a grant and its sessions, bound addressing

- `business/src/accesses/aliasAddressing.ts`: `accessMayBeAddressedAs(access, { name, isCanonical })`,
  the one predicate of alias-bound addressing. `MethodContext.init` records the addressed name
  (`addressedName`; `usersRepository.resolveUsername` now tells whether the name is the username,
  `isCanonical`), and `checkAddressedName` runs right after the access is loaded by token or by id
  (before the expiry check), dropping it from the context before refusing. A server-side load on
  behalf of no request sets `skipAddressBinding` (the webhook scope re-preparation). A context whose
  `init` did not run (no addressed name) refuses an aliased access (fails closed). `isAccessAlias`
  (same file) gates `auth.login` / `auth.ssoLogin` and `account.requestPasswordReset` at an `r-` alias.
- The extension's `echo` and the response hooks receive `aliased` (`grantedScopeTokens(…, { aliased })`,
  from the grant subject at the code exchange and the refreshed session at refresh).
- `accessDeletion.ts` `releaseAliasesIfUnused(user, aliases)`: an alias is released only once no live
  (not deleted) access of the account carries it; used by `deleteAccessChain`, `revokeChain` (also
  after its bare-delete fallback) and the removal of a session after a failed code exchange.
  `sessionsOfGrant` takes expired sessions too; an expired access managed by a deleted one and sharing
  its alias is deleted with it (by `deleteAccessChain` and in `accessChainIds`, the bare-delete
  fallback's list).
- OAuth glue: `mintAccessDirect` takes the grant's `alias` (consent and refresh mints) and builds the
  session's `apiEndpoint` with `buildForAccess`; `findRegistryGrant` treats a grant created before its
  client's revoke epoch (read from the platform store at each consent) like an expired one. The
  temporary pseudonym refusal (`scopeGrammar.PSEUDONYM_SUBJECTS_AVAILABLE`, its CLI warning) is
  removed.
- `bin/hfs-author-scrub.js` released the alias of a revoked access without naming its account, so the
  release never happened; it now releases it (once no other access of the account carries it).
- Tests: the two-core suite boots core A with an OAuth extension (`OAUTH_EXTENSION` /
  `OAUTH_CONSENT_URL` of `test/helpers/core-process.js`, toy module `helpers/oauth-toy-extension.cjs`).

### Account fields: two writes of one field in the same millisecond both land

- Account-field versions are keyed by their time (milliseconds) on PostgreSQL and SQLite. A second
  write of the same field for the same account in the same millisecond (two concurrent
  `account.update` calls, for instance) failed on the key and the request answered `500`. It is
  now stored 1 ms after the other version. Conformance tests `[ATM09]` `[ATM10]`.

### Account auto-deletion sweep loop

- The sweep (`business/src/autoDeletion/sweep.ts`, wired in
  `api-server/src/methods/helpers/autoDeletionSweep.ts`) runs in the API worker the master
  designates for the core's background loops (the one running the CMC retry loop,
  `PRYV_CMC_LOOP_WORKER`), started by `server.ts` after the server is listening. Passes are chained
  (the next one is scheduled when the previous one ends) and a pass asked for while one runs is
  skipped. Accounts are processed one at a time. Its bookkeeping row is written only on a material
  change; accounts without a schedule are never written. The loop starts even with the feature off
  (it then only completes unfinished erasures, see below).
- `Deletion.eraseAccount` takes an optional `trigger`; the audit method list gains
  `account.autoDeletion.erase`. Mail failures of the sweep: `helpers/mailing.ts` now also marks a
  recipient deferred by the SMTP server (`isRecipientDeferred`, like `isRecipientRejected`), so
  the sweep tells a refused recipient (this account only) from a transport failure (no more mail
  this pass).

### Account erasure: an erasure that fails half-way is completed later

- An account erasure (`auth.delete`, the auto-deletion sweep, the rollback of a delegated account)
  failing at or after the removal of the account left it half-erased for good: the account was no
  longer listed (its index entry goes first), so nothing could find it again, and its user
  directory (on SQLite, its data files) and late series could stay. Every erasure now keeps a
  record in a new core-level store that the erasure does not wipe (`ErasuresLocalDB`, conformance
  suite `[ERLD]`: PostgreSQL table `account_erasures`, created at boot; SQLite file
  `account-erasures.db` in the engine path, next to the users index): written before the first
  step, updated after each one (steps done, the account's series namespaces while its aliases are
  still known, last error), removed after the last. A later erasure of the same account skips the
  steps done; the auto-deletion sweep completes every record idle for 15 minutes at the start of
  each pass, whatever started it. On SQLite, the refusal to reopen the files of an erased account
  (by design) counts as a step done on such a resume. The sweep's own `deleting` bookkeeping marker
  is gone (one source of truth). Tests `[ADSW14A-D]` (faults before, inside and after the removal
  of the account, lost progress), `[ADSW19]` (`auth.delete`).
- One erasure of an account at a time: a new record is created with an insert that fails when one
  exists, an unfinished one is taken over only once idle for 15 minutes and with a compare-and-set
  on its last update (`ErasuresLocalDB.insertIfAbsent` / `claim`, conformance `[ERLD4]`
  `[ERLD5]`); a running erasure refreshes its record every minute, a long step included. Test
  `[ADSW25]`.
- A resumed erasure leaves alone the names the account held that another account took after an
  earlier attempt freed them: no series drop under them, no platform rows, routing rows or
  sessions removed by them (`deleteOne` takes a null username for that). Tests `[ADSW24A]`
  `[ADSW24B]`. Session rows are removed together with the other rows of the account, so a resumed
  erasure meeting already-erased files no longer skips them (`[ADSW14D]`).
- The auto-deletion boot check (`config-validation`, `bin/check-config.js`) reads access tracking as
  on unless `accessTracking.isActive` is explicitly false, like the code that records use.
- `runDeletionGuards` takes `{ failClosed }`: a guard that throws then objects
  (`data.unavailable`), and every objection names its guard. The auto-deletion sweep uses it;
  `auth.delete` keeps failing open.

### Account auto-deletion: configuration and per-account state (feature not exposed yet)

- New per-core block `account.autoDeletion` in `default-config.yml` (off by default in effect:
  no operator preset, `inactivity.defaultDays: null`), checked at boot and by `bin/check-config.js`:
  malformed values and an inactivity preset with `accessTracking.isActive: false` refuse the boot;
  a preset without mail or without `service.account` is a boot warning. Init-wizard appendix
  updated.
- Per-account state accessors (the holder's setting as an account field, the sweep's bookkeeping in
  a key-value row written only on a material change, a transfer beneficiary's identity encrypted
  with `account.autoDeletion.transfer.identitySecretsKey` or a key derived from the admin key).
- Account activity helper: a delegate's use counts as use of the account and is reported as such,
  with a per-access-type breakdown.

### Boot: dns.domain with dnsLess.isActive unset is refused

- `config/plugins/core-identity.js` and `config/plugins/public-url.js` are synchronous boiler
  plugins: they run before `default-config.yml` loads and see `dnsLess.isActive` as undefined when
  the operator left it out. With `dns.domain` set, core-identity derived a multi-core identity
  (when `core.url` is absent) and public-url per-user subdomain service URLs (with or without
  `core.url`), while the runtime readers (express routing, `usernameSubdomains`, the register
  routes, hosted sites, ACME host names) read the merged default `true` and routed path-style.
  That undefined view stays as it is, since a DNSless multi-core member (`core.url`, no
  `dns.domain`, no `dnsLess` key) depends on it; only `dns.domain` with `dnsLess.isActive` unset
  is now refused, whatever `core.url` is. `core-identity.js` exports `dnsLessUnsetProblem(get)`
  (operator's layers in, message or null out); `config-validation.js` runs it as
  `checkDnsLessExplicit` over the config's scopes minus `memory` (what boot plugins derived),
  `default-file` and `defaults`; `bin/check-config.js` runs it over its operator layers. Tests
  `[CVDU1-6]` (boiler config over the shipped defaults with the core-identity plugin, as at boot:
  refusal with and without `core.url`, classification unchanged for every other topology, the
  operator layers: override, bootstrap, environment and a `--config` host file) and `[CCDU1-2]`.
  The layer filter is a deny-list: a shipped config extra must never carry `dns` or `dnsLess`.
### check-config: the shipped defaults are a layer; multi-core members without a DNS of their own

- `bin/check-config.js` read the checked file (with the environment and `bootstrap-config.yml`)
  without `config/default-config.yml`, and the `NODE_ENV` base layer only in a few checks. Keys
  left to their defaults were reported missing (`storages.base.engine`), and checks gated on a
  default value judged the wrong configuration (`storages.platform.engine: postgresql` with
  `dnsLess.isActive` left to its default, the registration email gate with the default mail
  method). It now merges the layers as boot does, lowest first: default-config, base layer,
  environment, bootstrap, the file; every check reads the merged result. The special cases that
  read the defaults or the base layer by hand (series engine, PII pepper, trusted apps, consent
  URL, custom system streams, MFA) are gone. The email-verification page URL check now runs boot's
  `describeVerificationMail`, with a `getScopeAndValue` that walks the layers highest first as
  boot's does: a plain `services.email.enabled: true` holds no `verifyEmail`, so the key resolves
  in the defaults and a missing page URL is a warning, as at boot (check-config reported a problem
  before). Test `[CKCF7]`. The registration email gate uses boot's `describeMailCapability`
  (so `services.email.from` is no longer required there, as at boot), hosted sites boot's
  `hostedSitesInputFromConfig`. An empty `storages.engines.postgresql.password` is a warning (boot
  accepts it; trust or peer authentication needs none); a placeholder in it stays a problem.
- Single or multi-core is decided as at boot: `config/plugins/core-identity.js` exports
  `deriveCoreIdentity(get)`, the derivation its `load` runs: an explicit `core.url`, or
  `dns.domain`, with `dnsLess.isActive` not true is a multi-core member. Boot runs that plugin
  before it loads default-config, so "not true" is read in the operator's layers, where a
  `dnsLess.isActive` left out counts as not true although the shipped default (true) applies at
  runtime; check-config feeds it the operator's layers only. A DNSless multi-core member relies
  on this (`core.url` and no `dnsLess` key, as `bootstrap new-core --url` writes it: multi-core,
  path-style routing); with an explicit `dnsLess.isActive: true` the same `core.url` is a single
  core. Such a member no longer needs `dnsLess.publicUrl` in check-config (boot does not require
  it there). Boot's validator does not refuse a core that runs neither `dnsLess` nor the
  embedded DNS (`checkDnsTopologyConsistency` only refuses both on); on a multi-core member
  check-config now reports it as a warning (the per-user names are served by a peer core's DNS or
  an external one) and keeps it a problem on a single core. The multi-core peer URL check uses the
  derived core URL, as boot's `checkCoreIdentity` does.
- Tests `[CCDL1]`-`[CCDL3]`, `[CCMC1]`-`[CCMC3]`. The check-config CLI tests run without
  `NODE_ENV` by default, so `config/test-config.yml` is not merged under the checked file.

### Tests: external-id blocks run alone

- In `components/api-server/test/external-ids.test.js` the claims, holder answer, admin release,
  lookup and logging blocks (`[XIDC]`, `[XIDH]`, `[XIDAR]`, `[XIDU]`, `[XIDG]`) used the namespace
  created by `[XIDA1]`, and the lookup block an id claimed in `[XIDC6]`: selected alone with
  `--grep` they failed. Each block now creates the namespace in its own `before` (a PUT accepting
  201 or 200, shared with `[XIDD]`), and the lookup block claims its own id. The lookup block's
  code was `[XIDL]`, also used by the ExternalIdsLocalDB conformance suite: it is now `[XIDU]`.
  The other external-id test files were already self-contained.

### `audit.onUserDelete: pseudonymise`: stated as not implemented

- The boot refusal of `audit.onUserDelete: pseudonymise` (config-validation), the runtime fallback
  log of the deletion flow and the `default-config.yml` comment said the mode waited for the alias
  primitive, which has shipped. They now say the pseudonymisation of the audit is not implemented;
  the mode is refused at boot as before (no behaviour change). The refusal's payload carries
  `implemented: false` instead of `dependsOn`. Test `[CV-AOUD-03]`.

### One-time repairs after the alias and username-change fixes

- `bin/reconcile-user-cores.js` (and `usersRepository.reconcileUserCoreMap`) now runs on a single
  core too, where it was a no-op: the embedded DNS of a single core answers every name through the
  name -> core rows, and the aliases and changed usernames of a single core got none before this
  release. One run after the upgrade gives them back (`--dry-run` reports first); it also deletes
  the rows of names no account of the core holds any more. Idempotent. Stale rows are deleted from
  one snapshot of the local index, so a registration in flight can lose its row: run it with the
  core's API stopped, or run it again afterwards. An empty users index facing rows of this core is
  refused (exit 3, nothing written, dry run included) unless `--force-empty-local` (like the
  `--ext-ids` pass): a lost index or a wrong `--config` would otherwise unroute every name of the
  core. Tests `[ALRT3]`, `[ALRT4]`.
- InfluxDB `renameDatabase` copies through the database's default retention policy (`db..m`)
  instead of naming `autogen`, which a server with another default policy does not have.
- `Platform.renameUser` writes the new username self-row before deleting the former one: a failure
  in between leaves both (the undo re-keys back), never none.
- `business/src/users/aliasShape.ts` (`ALIAS_SHAPE_RE`, `isMintedAliasShape`): the minted alias
  shape, shared by the registration refusal, the former-username series namespaces and the sign-in
  rule (which used `startsWith('r-')`, treating usernames such as `r-johnny` as access aliases).
- New `bin/gather-former-series.js` (`--dry-run`, `--user <username>`, `--config`): moves the HF
  series that a username change of an earlier release left under a former username into the
  namespace of the current one, with the same `renameDatabase` move a username change now makes
  (`business/src/series/namespace.ts` `gatherFormerSeries`; on a clash, the current username's point
  is kept on PostgreSQL and SQLite, the moved one on InfluxDB); a namespace holding nothing is left alone and nothing is created. Applies by default like
  the other repair tools, idempotent (a second run finds nothing). Run once per core after
  upgrading. **Cached credentials race:** HF workers cache the series credentials of a name for a
  while; a worker of an earlier release, or one that cached a former name and missed the change
  notification, can write under the former name during and after the move. A point written after
  the move is not returned until moved: run the tool once every API and HF worker runs the new
  release, and run it again (or let the next username change move them) if writes may have landed
  meanwhile. A point written during the move itself is lost on SQLite and InfluxDB (copied, then the
  source dropped; PostgreSQL moves in one statement): run it with the HF workers stopped for a strict
  guarantee. Tests
  `[HFGS1-3]` (PostgreSQL, SQLite, InfluxDB).
- Backup exports the series of every namespace of an account (its username's and each former
  username's, `formerUsernames`), concatenated with the username's last, and the restore imports
  them under the username, so on restore the username's points win on a clash (on InfluxDB this
  differs from the move, which keeps the moved point); a restore over an existing account clears
  the former namespaces too. Former usernames are the account's aliases except those of the minted
  shape (`r-` + 8 characters): a username such as `r-johnny` is one like any other. Before, only the
  username's namespace was exported: points left under a former name were lost by a backup and
  restore. Tests `[BKAL3]` (with a point under the former name the restore clears), `[BKAL4]`.
- `SeriesConnection.exportDatabase` of a namespace that never had series returns no measurement and
  creates nothing (SQLite created an empty series file for it; PostgreSQL and InfluxDB already
  behaved so). Tests `[SLEX1]`, `[IC12]` (InfluxDB, a pin).

### Username resolution: no storage read of the canonical name per request

- Every API request read the account's canonical username from the users index after resolving
  the addressed name (one PostgreSQL round trip or SQLite read per request). The name -> account
  cache now records whether a name is the account's username, so the read happens only for a
  request addressed by an alias. The flag lives in the same cache entry as the mapping (evicted
  and busted with it); a username change busts the former name again once all its writes are done.
- `UsersLocalIndexDB.renameUser` resolves `true` when a row was renamed and `false` when no user
  holds the old name (both engines); the storage `usersLocalIndex` adds `resolveName` and
  `getUserIdForAlias`. The users repository adds `resolveUsername` and `restoreAliases`.

### Username change and aliases: storage seams

- `SeriesConnection.renameDatabase(from, to)` (required): moves every point of a series namespace
  into another, merged, then removes the source; no-op when the source holds nothing. PostgreSQL
  re-keys the rows in one statement and SQLite merges the files through `ATTACH` (both keep the
  target's point on a clash); InfluxDB copies on the server (`SELECT ... INTO ... GROUP BY *`) and
  drops the source. `business/src/series/namespace.ts` adds `gatherAccountSeries`.
- New `pubsub.series` message `SERIES_USERNAME_CHANGED` (`{ username, newUsername }`): the HF
  metadata cache drops the entries of the former name.
- `PlatformDB.getAllForUser(usernameToken)` (rqlite, PostgreSQL): the unique and indexed field rows
  of one owner. `Platform.renameUser`, `deleteUser` and `listUserUniqueValues` use it instead of
  reading every account's rows (`getAllWithPrefix('user')`).
- `usersRepository.deleteOne` uses the account's current username for the platform cleanup when the
  caller passes a former one (the test fixtures did).
- The users repository writes the name -> core row of an alias or a changed username on a single
  core too (registration already did).

### Integrity check: user ids unknown to the users index are reported

- The users index part of the platform integrity check (`GET /system/check-platform-integrity`,
  admin key, `system.checkPlatformIntegrity`; also the per-test hooks of the test suites) never
  reported anything: it compared an unawaited promise to `null`, so a user id holding rows in
  `events`, `streams`, `accesses`, `profile` or `webhooks` that no account of the index owns (rows an
  account deletion left behind) passed. It now reads the index once and reports each such id
  (`User id "<id>" in "<collection>" is unknown in the user index DB`). Tests `[UIIX1]` (accesses)
  and `[UIIX3]` (events), on both engines. On the SQLite engine, where rows live in per-user files,
  the check walks the user directories on disk once and looks into the files of the ids the index
  lacks (storage-layer method `getAllUserIdsFromCollections(names)`, batched, replacing the
  per-collection `getAllUserIdsFromCollection`); indexed ids are counted without opening their
  files, and a file that cannot be read is reported under its user id (`[UIIX4]`) rather than
  failing the check. An account whose erasure stalled after its index entry was removed (see the
  resumable erasure) is reported there until the erasure completes.
- `usersRepository.deleteOne` removes the account's accesses, profile and webhooks too (events and
  streams already went with the mall). The account deletion flow (`auth.delete` and the other
  erasure paths) removed them itself, so production deletions left nothing; any other caller of
  `deleteOne` (the test fixtures and many test cleanups) left them as rows of a user id no account
  owns, which the check above, once it worked, reported in about ninety places of the API server
  suite. `usersRepository.deleteAll` (tests only) removes them as well. Both take
  `{ keepUserCollections: true }` for the test data resets that recreate the same accounts and reset
  those collections themselves (`data.ts` / `dynData.ts` `resetUsers`); `databaseFixture.cleanEverything`
  also clears `profile`; a fixture of `root.test.js` wrote its rows under a user id it did not
  have. Test `[UIIX2]`.

### Permissions: one merge rule for consent grants and refreshed OAuth sessions

- `business/src/accesses/permissionSet.ts` gains `joinLevel` / `meetLevel` (the level whose
  capability set is exactly the union / intersection of two levels' sets, or `null`; derived from
  `capabilitiesForLevel`, no hand-written table), `mergeStreamPermissions(current, incoming,
  'join' | 'meet')` (per canonical stream id, through `canonicalStreamId`; duplicates inside a set
  collapse to the last entry; feature `forbidden` always wins; deterministic order) and
  `PermissionMergeConflictError` (code `permission-level-conflict`).
- The OAuth re-authorization of a consent grant joins the new consent into the grant (it
  concatenated the entries not yet present, keyed by stream AND level). The refresh intersection
  is now a per-stream meet of the chain's permissions and the grant's current ones (it kept the
  chain's entries present verbatim on the grant, keyed by stream AND level, and dropped the grant's
  feature restrictions). In the meet, a stream with no common level (`read` / `create-only`) is
  emitted as `none`, and a `none` entry on one side only is kept. A meet holding no stream entry
  other than `none` counts as no reach (`invalid_grant`, as before). The meet is entry-wise; the
  refresh mint then applies `AccessLogic.inheritCarveOuts` twice on the candidate, from the grant
  row and from the chain's own permissions (an `app`-typed `AccessLogic`), as `accesses.create`
  does for a child access: the storage-direct mint skipped it.
- `mergeStreamPermissions` no longer throws on a stored entry that is neither a stream nor a
  feature permission (the access schema admits a `null` `streamId`): `join` re-emits such an entry
  of `current` as is, `meet` leaves it out. A throw there consumed the refresh token and failed the
  refresh, killing the chain.
- The consent accept maps the conflict to `400 invalid_scope` and audits it; the server log carries
  the stream and levels. It refuses `grantedPermissions` naming one canonical stream twice (`400
  invalid_scope`): the consent check compares entry sets, so the duplicate would reach the session
  `accesses.create`, which refuses it, and surface as a `500`. `AccessLogic._loadStreamPermission` is unchanged (the last
  entry for a stream wins), now documented. Tests `[PMRU1]`-`[PMRU19]` (unit, incl. the 25-pair
  join and meet tables), `[OAC-CR2]`, `[OAC-SC7]`, and `[PMRG1]`-`[PMRG14]` (PostgreSQL and SQLite).

### Storage: event deletion listings hold head events only (defence in depth)

- The deletion listings (`deleted > since`, used by `events.get` with `includeDeletions`) of both
  engines did not exclude history versions, where the single-event lookups do (`head_id IS NULL`
  on PostgreSQL, `headId IS NULL` on SQLite). No API path stamps a version with a deletion time (a
  version is a copy of the event before the change, deleted events cannot be changed), so this is
  not reachable through the API; a restored or hand-edited store could hold such rows. Both
  engines now filter them, in both SQLite query paths (default and paged). Test `[EGVI2]` stamps
  a version directly in the store.

### Config: an empty `oauth.consentUrl` is reported (boot warning and `check-config`)

- `GET /oauth2/authorize` answers 500 (`oauth:consentUrl not configured`) while `oauth.consentUrl`
  is empty, and nothing said so before the first authorization attempt. The master now logs a
  boot warning (`[oauth] oauth.consentUrl is not set: …`) and `bin/check-config.js` lists the same
  warning. A warning only, never a refusal: OAuth has no enable flag and a core that does not use
  the authorization flow runs fine without the key. Nothing is reported when the OAuth routes do
  not mount (no issuer can be derived). The rule lives in `components/oauth2/src/consentUrlCheck.ts`,
  shared by both. Tests `[OCUW1]`-`[OCUW3]`, `[CKOC1]`.

### Account-stream permissions: one validator, use-time refusal, final consent refusals

- `business/src/accesses/accountStreamPermissions.ts` holds the account-stream rules of a
  permission set (hidden or unknown account streams, the account root, account fields above
  `read`), shared by `accesses.create`, `accesses.update`, the CMC consent accept and the
  collector scope update (through `cmc/src/validators.ts` `accountStreamPermissionsError`, which
  initialises the account-stream state it reads). `AccessLogic.canCreateAccessForAccountStream`
  is removed (its contribute cap is replaced by the stricter rule).
- `AccessLogic.canCreateEventsOnStream` refuses any account-store stream for an access other than
  the personal one; `canUpdateEventsOnStream` and the delete checks go through it.
- `cmc/src/retryQueue.ts`: `cmc-offer-invalid-permissions`, `cmc-granted-permissions-not-subset`
  and `cmc-insufficient-permissions` join `NON_RETRYABLE_REASONS`. The retry loop replays a
  trigger without `triggerAccess`, so these checks could only be skipped on a replay.

### OAuth2 documentation brought in line with the code (no behaviour change)

- `oauth.requireAppAccountMfa` and `oauth.audAllowList` are read by no code: `docs/oauth2.md` and
  the `default-config.yml` comments now say they are not enforced (`audAllowList` is superseded by
  a planned per-client audience check). The keys stay in the config for now (both were removed
  later, each with a boot warning when still set).
- `docs/oauth2.md`: the discovery sample lists every field the server emits (`private_key_jwt`,
  `token_endpoint_auth_signing_alg_values_supported`, `response_modes_supported`,
  `authorization_response_iss_parameter_supported`, `dpop_signing_alg_values_supported`); the
  required `oauth.consentUrl` key is documented; on multi-core the issuer is per core and no core
  forwards a code or refresh exchange to another (the old "per-deployment issuer" wording is gone).
- `components/oauth2`: the scope-parser docs name the registered `cmc` namespace (not `pryv:`) and
  describe the real parser contract; the consent UI is named generically instead of the retired
  app-web-auth3; the `routes.ts` dependency comments give the 500 `server_error` answered for an
  advertised but unwired grant (not 501); the `authorize.ts` and INTERNALS text no longer claim
  cross-core forwarding at `/oauth2/token`; the README status is current.

### Config: `oauth.consentUrl` is declared and set by the install wizard

- `GET /oauth2/authorize` needs `oauth.consentUrl` (the consent page of the auth UI) and answers
  500 `oauth:consentUrl not configured` without it, but no config file or template mentioned the
  key. `config/default-config.yml` now declares it in the `oauth` section (empty by default, with
  a comment saying what it is and that the authorization flow needs it), `bin/init.js` asks for
  it like the other auth-UI pages (default `<auth UI>/oauth2-authorize`, the app-web-user-account
  route, answer key `oauth.consenturl`) and writes it to the generated config, and INSTALL.md's
  minimal production config shows it. Not added to the boot-time required keys: OAuth has no
  enable flag (its routes mount whenever `service.api` is set), so requiring the key would stop
  every deployment that does not use OAuth. Test `[INWZA]`.

### npm: dependency install scripts approved in `package.json`

- npm 11.19 checks dependency install scripts against an `allowScripts` list in `package.json`
  and ends every `npm ci` / `npm install` with a warning naming the ones not on it (here
  `bcrypt`, `better-sqlite3`, `fs-xattr`, `unix-dgram`, `unrs-resolver` and the `backloop.dev`
  git dependency). The check is advisory in this npm release (the scripts still run and the
  native modules are built), but npm announces that a later release will skip unapproved
  scripts, which would leave the SQLite engine, the previews cache (extended attributes) and the
  syslog socket without their native builds. `package.json` now approves these six by name (any version, so a
  dependency bump keeps building), which also silences the warning. CI and the Dockerfile, which
  install with `--ignore-scripts` then `npm rebuild`, are unchanged.

## Lint: the TypeScript sources are style-checked

- `eslint.config.js` enables neostandard's `ts` option, so `just lint` and CI's `npx eslint .` now
  check the `.ts` sources (spacing, semicolons, unused code, import order, ...), which no gate did
  before. A `**/*.ts` block keeps the JS options of `no-use-before-define` (plus export lists
  written above the definitions), leaves redeclarations to tsc (`no-redeclare` off: interface +
  value pairs sharing a name are deliberate), allows the `__ex_<name>` re-export names, and turns
  off the unused-directive report so the `no-explicit-any` disables of the separate `lint-ts-any`
  gate are not flagged.
- One autofix pass over the repo (mostly indentation, blank lines, imports moved to the top), then
  the rest by hand: unused imports, types and locals removed, dead helpers deleted (the SQLite
  `buildStub`, three unused `*_METHODS` arrays, `deleteUsersDataDirectory` and a `Sessions` class
  in the test helpers, an unused `NUMERIC_OPS`), targeted disables with a reason where the flagged
  construct is deliberate (control-character regexes, a for-await taking the first item). No
  behaviour change, except that `accesses.checkApp` no longer runs its root-stream name lookup
  for a permission whose stream exists (the lookup could not change anything there).
- `storages/index.ts` drops the always-null `database` handle left from the MongoDB engine (const,
  early copy, `registerInternals` parameter, exported binding); nothing read it.

## CMC deletion outbox (revoke notices of deleted accounts)

- New core-level store `DeletionNoticesLocalDB` (`storages/interfaces/baseStorage/`, conformance
  suite `[DNLD]`) on the base storage engine: PostgreSQL table `cmc_deletion_notices` (bootstrap
  DDL in `DatabasePG.ts`, index on `(status, next_attempt_after)`), SQLite file
  `cmc-deletion-notices.db` in the engine path; engine getter `getDeletionNoticesLocal()`,
  host resolver `business/src/auth/deletionNotices.ts`. Never replicated, outside the per-user
  backup, listed by no API route. A pending row holds the peer endpoint with its token; a
  delivered row is deleted, a `failed-permanent` one keeps the endpoint without its token and is pruned after 30
  days.
- `cmc` retry queue: `attemptDelivery` (one send of a queued delivery and its verdict) extracted
  from `processDeliveryEvent`, which applies it unchanged; `enqueueDeletionNotice` and
  `runDeletionOutboxPass` (stale after 30 h, `403 invalid-access-token` settles). The accesses
  delete hook takes a `deletionOutbox` dep (used when no `mall` is wired, same
  `enqueueRetries` gate); `auth.delete`'s CMC teardown step passes it. `bootRetryLoop` runs a
  third scheduler for the outbox on the designated worker (eager at boot, retry-loop interval,
  stopped by `stopAll`).
- Tests: `[CMCOB]`, `[DH27-29]`, `[BRL10]`, `[CND01-02]` (in-process, both engines) and `[2C60]`
  (two cores: delete while the peer core is down, restart, deliver). The two-core child cores
  answer `http://{username}.<domain>/` peer calls from the hosting core (test transport) and take
  `CMC_RETRY_INTERVAL_MS` / `CMC_DELIVERY_BACKOFF_BASE_MS` (`setDeliveryBackoffBaseMsForTests`).
- The settle rule (`isPeerAccessGone`) moved to `cmc/outbound.ts` and applies to the in-request
  attempts of `handleRevoke` and of the accesses delete hook and to the per-user loop's revoke
  delivery records, as it did to the outbox. Tests `[CRL29-31]`.

## Dependencies: qs 6.16.1

- `qs` (direct dependency and `overrides`) raised to `^6.16.1`, locked at 6.16.1: GHSA-6pq8-jhm2-2vcw
  (`qs.stringify` with `arrayFormat: 'comma'` throws on an array element carrying a non-callable own
  `toString`, a DoS) affects `>= 6.7.0, <= 6.16.0`. open-pryv.io only calls `qs.parse` at runtime
  (the query parser), so the crash was not reachable; the bump keeps the audit clean.
  `npm audit --omit=dev`: 0 vulnerabilities.

## Dependencies: node-forge 1.4.2, runtime audit allowlist emptied

- `node-forge` bumped to `^1.4.2` (also used by `acme-client`, deduped): 1.4.2 is outside the
  range of GHSA-86w9-cpqp-85rv (RSA PKCS#1 v1.5 signature verification), which had no patched
  release until now and was allowlisted in `scripts/audit-prod-deps`.
- The two other allowlist entries were stale: the brace-expansion advisory (GHSA-mh99-v99m-4gvg)
  now lists the patched 1.x line (1.1.21 installed) and js-yaml got a 4.x fix for
  GHSA-5p4m-2wfm-xmqj (4.3.2 installed). The allowlist is empty, so a high or critical runtime
  advisory on any of these packages is fatal again. `npm audit --omit=dev`: 0 vulnerabilities.
  The root `overrides` entry that keeps `minimatch@3.1.5` on `brace-expansion ^1.1.18` stays:
  brace-expansion 4+ exports `{ expand }` instead of the function, which breaks minimatch 3.x.

## Restore: an attachment not restored is closed before the restore goes on

- `RestoreOrchestrator.restoreUser` let go of the stream of an attachment no event references
  with `destroy()` only. A file stream opens its file asynchronously and `destroy()` does not
  cancel that open: the open (and its descriptor) could outlive the restore, and when the
  backup directory was removed meanwhile, its `ENOENT` was raised with no listener (seen as a
  flaky `[BKRS5]`: an uncaught error and `done() called multiple times` in the cleanup hook).
  The stream is now destroyed with an error listener and awaited until closed (`discardStream`).
  The test stub of `saveAttachmentFromStream` reads its stream to the end, as the real one does.
  Test `[BKRSA]` (a stream whose opening completes 50 ms later) fails on the previous code
  every time; `[BKRS]` passed 30 runs in a row.
- The wait is bounded (10 s, `discardTimeoutMs`): a stream that never closes is reported at warn
  and the restore goes on (`[BKRSC]`).
- Encrypted backups: `FilesystemBackupReader` joined the file stream to the decrypting stream
  with `pipe`, so destroying the plaintext side (an attachment not restored) left the file open
  until the process ended (one descriptor per such attachment), and a failed open of the file
  was raised with no listener. It now uses `pipeline`: the file stream is destroyed with the
  plaintext side and its errors reach the consumer. `[BKRSB]` (descriptor count back to its
  level after the restore, backup removed at once) fails with `pipe` every time.

## Two-core test harness: real multi-core children over separate user data

- The two-core suite (`components/api-server/test/reg-2core.test.js`) ran its child cores as
  single-core nodes over one test database, so every cross-core path took the local one. The
  children (`test/helpers/core-process.js`) now receive `core.id`, `core.url` and `dns.domain`
  through the environment before boiler loads (the core-identity plugin decides single or
  multi-core once, at load), a `core.hosting` (`CORE_HOSTING`) and their own user data
  (`CORE_DATA_NAME`: PostgreSQL database `pryv-node-test-<name>`, directory
  `var-pryv/users-<name>`, created empty and dropped by the suite). The platform store stays
  shared. The suite seeds the core rows with their URLs (each core reads the others' at boot),
  pins registrations to a core with `hosting`, and marks the refused core-c unavailable after
  `[2C44]`. `just clean-test-data` drops the per-core databases and directories an interrupted
  run leaves.
- Proof tests: `[2C00]` (multi-core, own URL, own database and directory per child), `[2C03]`
  (each core resolves both to the URLs they listen on), `[2C13]` (an account forwarded to core B
  is listed by B only; A answers 421 with B's URL; fails on a shared database). `[2C56]`/`[2C57]`:
  the forced external-id accept on core A for a holder of core B, checked over HTTP on B
  (mutation-checked: B stopped, A answers 503 `external-id-check-unavailable`).
- The registration forward relays the target core's 4xx API refusal (not 401/403, and only with
  a string `error.id` in its body) as an `APIError`, and answers 503
  `cross-core-registration-failed` for anything else, an unreachable target included (see
  `CHANGELOG-v2.md`). `[2C53]` covers the relay, `[2C58]` the unreachable target, `[XCRF1-5]` the
  mapping (all mutation-checked).
- The suite removes rqlited's log file in its teardown (kept when `LOGS` is set).
- The children load the test event-types dictionary (`service:eventTypes` from
  `test/service-info.json`); they used to boot degraded on the embedded fallback.
- The suite's ports (rqlite 14001/14002, cores 13000/13010/13020) and temp paths
  (`/tmp/rqlite-2core-test*`, `/tmp/rg2c-hosted-site`) shift with the checkout's PostgreSQL port:
  +100 per port above 5432, and a `-<n>` suffix on the paths, so checkouts that run their suites
  side by side on offset ports no longer collide. The canonical setup (5432, CI) is unchanged.
  `[2C00]` asserts the children's port and rqlite URL.
- `stopCore` sends SIGKILL to a child still running 5 s after SIGTERM (the check used
  `child.killed`, true as soon as a signal is sent, so it never fired).

## Mail: a failed send is logged once, at its level

- Mail failures are logged once, at the level they deserve (issue #163). A welcome mail whose
  recipient the SMTP server refused was logged twice at error, the second time as
  `unexpected-error (500)` although the registration had answered 201. `sendmail`
  (`methods/helpers/mailing.ts`) now logs every failure it reports itself: a refused recipient
  (nodemailer `EENVELOPE` on `RCPT TO`, `recipientRefusal`) at warn with the server's reply,
  worded "recipient rejected" for a 5xx reply and "recipient deferred ... not sent and not
  retried" for a 4xx one (greylisting, mailbox full: temporary, but nothing re-sends a mail);
  anything else (transport down, template missing, PlatformDB not ready, an invalid
  `services.email.method` or mail-service URL) at error. The error it hands back is marked (`isLoggedMailFailure`) so the senders that run
  after the response (welcome mail, MFA change notice, external-id release notice, verification
  mail of an added address) no longer log it a second time, and the welcome mail no longer goes
  through `errorHandling.logError`. Requests that answer the client with the failure (password
  reset, verification resend, registration code) answer as before. A malformed mail-service URL
  is reported through the callback instead of being thrown, as the same unexpected error a
  request answered with before. Tests: `[MLFL11-14]`, `[MLFL21-24]`, `[MLFL31]`, `[MLRJ1-4]`;
  mutation-checked (`[MLFL*]` all fail on the previous code, `[MLFL14]` and `[MLRJ4]` added
  after that check).

## External ids: admin release and core rename

- `ExternalIdsService.adminRelease` (new): the platform row decides the core; on this core the
  account holding the id is found in the local table and exactly that id is released by its
  tokens (`releaseRow`, then the new local `deleteByTokens`, both engines, `[XIDL9]`), so a
  concurrent `replace` of the holder's id is never released as collateral (`[XIDS19]`,
  mutation-checked); another core answers `{ kind: 'remote', coreUrl }`, which the route turns
  into the 307. A stale index row of this core with no account behind it answers 404 and is left
  to the reconcile (`[XIDAR6]`).
- `system.extIdRelease` (audited without a user) and `account.externalIds.adminRelease` (the
  per-user row, emitted directly like `mfa.deactivatedByAdmin`) declared in `audit/ApiMethods.ts`;
  `methods/helpers/externalIdRelease.ts` holds the mail notice and the audit row (modelled on
  `mfaChange.ts`). The mail kind is not added to `MAIL_KINDS`: the boot warning about unsent mail
  classes stays as it was for deployments that switched the other kinds off.
- PlatformDB `moveCoreRows(prefix, from, to)` (new, both engines): one UPDATE, used by the core
  rename for `ext-id/` rows. Conformance `[XIDP7]`.
- Tests: `[XIDAR1-5]` (mutation-checked: without the release in `adminRelease`, XIDAR1/2 fail),
  `[ADRN2]`, `[XIDP7]`; template set tests count the new template.

## External ids: per-user backup and restore

- `bin/backup.js` per-user section `external-ids` (`users/<userId>/external-ids.jsonl[.gz]`, one
  `{ namespace, blindedValue, claimedAt }` per id, written whole by every run, newest run wins in
  a chain; `stats.externalIds` in the user manifest): `writeExternalIds` / `readExternalIds` on the
  backup writer and reader interfaces, `ExternalIdsService.exportForUser` (`list` now built on it).
  The restore links the ids after the platform rows (`ExternalIdsService.restoreForUser`, claim
  then local row through the same `#link` step as `claim`), with the target platform's tokens: an
  id held by another core or account stays with its holder (`lost`), an unknown namespace is
  skipped; counts in the restore report (`externalIds`). A backup without the file restores as
  before. Tests: `[XIDS18]`, `[XIDB2-4]`, `[XIDBK1-2]`; mutation-checked (restore without the
  platform claim fails `[XIDS18]`, `[XIDB4]`, `[XIDBK1]`).

## External ids: forced mode

- `routes/reg/accessLoader.ts` (new): the access loader of the auth-request accept, extracted from
  `consentCheck.ts` and shared with the forced check: the platform decides the account's core,
  then the posted token is loaded for that username locally (`MethodContext` +
  `retrieveExpandedAccess`) or through that core's `access-info`; it also returns where the
  account lives (local user id, or the remote core URL).
- `routes/reg/externalIdCheck.ts` (new): the forced accept check (budget consulted first, token
  bound, then the holder answer in-process or from the home core's admin-key
  `/system/ext-id/holds` with `peerUrlProblem` / `peerFetchOptions` / 3 s timeout); only
  `not-holder` counts in the budget; any failure to answer is `unavailable`.
- `ExternalIdsService.holds` now requires the platform row to name this core as well as the local
  row to name the account (a stale local row never passes); `isClaimed` (new) is the forced
  registration pre-check (a platform row on any core or a local row).
- `Registration`: forced pre-check in `validateOnPlatform` before `validateRegistration`; in
  `createUser`, a forced claim that loses the race (`claimRow` false) throws inside the reserve
  `try`, so `compensateFailedInsert` and the invitation release give everything back.
- `system.extIdHolds` registered in `audit/ApiMethods.ts` (`ALL_METHODS` and `NOT_AUDITED_METHODS`).
- Tests: `[XIDS17]`, `[XIDH1-3]`, `[XIDFF1-8]`, `[XIDFC1-4]` / `[XIDFF9]` (remote arm, fetch and
  platform seams), `[XIDFR7-9]`, `[XIDFG1]` extended; mutation-checked: `[XIDS17]` (platform-row
  condition of `holds`), `[XIDFF3]` (the accept check), `[XIDFR7]` (the registration pre-check),
  `[XIDFR9]` (the race refusal). The two-core suite's child cores run as single-core nodes over one
  test database, so the cross-core forced accept is covered at the unit level, not end to end.

## Self-identity host: one helper

- `api-server/src/methods/helpers/selfIdentityHost.ts` replaces the four copies of the host
  derivation (`cmcMemberSweep.ts` `cmcSelfIdentityFor`, `delegations.ts`, `delegationAccounts.ts`,
  `routes/oauth2.ts`, and an inline copy in `delegation-child.test.js`). Order: `dns:domain`, host
  of `service:api` / `service:register`, host of `core:url` (new), `localhost`; a set but
  unparseable value falls through to the next source (the OAuth copy's behaviour; the others
  stopped at `localhost`). A `{username}` placeholder resolves to the username when given (OAuth
  path, as before), else to `x` (as before).
- Tests: `[SIDH]` (unit, mutation-checked: without `core:url` `[SIH4]` fails).

## External ids in the flows (hint mode)

- `ExternalIdsService.parseFlowField` validates the `externalId` of the auth request and of the
  registration (known namespace, value, mode; forced refused until the completion check exists).
- Auth request: stored on the core-local access state (`accessState.ts` `externalId`, never
  replicated), given to the page in the pending poll with the namespace label;
  `externalIdDeclined` is an updatable field of an ACCEPTED outcome, validated by the route.
- Registration (`business/src/auth/registration.ts`): validated in `validateOnPlatform` before
  `validateRegistration` reserves anything, claimed for this core after it
  (`reserveAtRegistration`), given back in `createUser`'s failure path like the invitation token
  (`releaseRegistrationClaim`), linked right after `insertOne` (`linkAtRegistration`, best
  effort: the account is written either way); `externalIdLinked` in the answer.
- Tests: `[XIDFA]` / `[XIDFR]` / `[XIDFG]` (API, both engines; `[XIDFG1]` asserts no log line
  holds a value), `[XIDS15]` / `[XIDS16]` (service, mutation-checked give-back).

## rqlite setup: no migration of a stale binary

- `storages/engines/rqlite/scripts/setup`: on Linux, the move of `var-pryv/rqlite-bin/rqlited` to
  `bin-ext/` happens only when its `-version` is `RQLITE_VERSION`; another version is renamed
  `rqlited.<version>-not-migrated` in place and the script continues as a fresh install (download,
  sha256 check). macOS (Homebrew symlinks) unchanged. Checked by hand in scratch directories: stale
  leftover (not moved, pinned version downloaded), pinned leftover (moved, no download), no leftover
  (download).

## External ids: platform rows, home-core table, tools

- PlatformDB (rqlite and PostgreSQL, shared conformance `[XIDP]`): `claimCoreRow`, `getCoreRow`,
  `deleteCoreRowIfValue`, `getAllCoreRows`, the `user-core/` claim-or-confirm for any row family
  whose value is a core id. `user-core/` methods are unchanged.
- `components/platform/src/externalIdIndex.ts`: `ext-id-ns/<namespace>` rows (generic platform KV;
  creation atomic through `claimCoreRow`, so a create race keeps one salt) and `ext-id/<nsToken>/
  <valueToken>` -> core id. Tokens through `hashFor` (`ext-id-ns` over the salt, `ext-id:<nsToken>`
  over the blinded value): HMAC in hashed mode, the values as is in cleartext mode (salts are
  base64url so the key keeps its shape).
- Home-core table `external_ids` (PostgreSQL in `SCHEMA_SQL`, SQLite `external-ids.db`, shared
  conformance `[XIDL]`): primary key `(ns_token, value_token)` is the authoritative
  one-account-per-id check (two accounts of one core both "win" the platform row), unique
  `(user_id, ns_token)`; it keeps the blinded value so the platform rows can be rebuilt.
- `components/business/src/external-ids/`: `service.ts` (platform row first, then the local row,
  compensation that never releases a row a local account holds), `refresh.ts` (new tokens after a
  pepper rotation or a mode switch: local row first, then the new key, then the old key deleted,
  so every crash state heals with the plain reconcile), `value.ts` (validation and
  `maskExternalId`).
- `bin/reconcile-user-cores.js --ext-ids [--old-pepper <BASE64>] [--dry-run]`: token refresh, then
  stale rows deleted, missing rows re-claimed, ids of deleted accounts released, ids held by
  another core dropped locally, ids of a deleted namespace reported. `platform-pii-rotate.js`
  refreshes the core's ids; `platform-pii-migrate.js` leaves `ext-id/` rows to each core's
  reconcile and prints the instruction.
- Backups: namespace rows (with their salts) travel in the platform data stream as raw
  `{ key, value }` entries (an older restore skips them); a restore never overwrites a live
  namespace whose salt differs and lists it in `extIdNamespaceSaltMismatch`. `ext-id/` rows are
  not backed up (rebuilt by the reconcile).
- `routes/reg/addressBudget.ts`: the per-address budget of the invitation-token check, made
  generic; the external-id lookup and claim refusals use their own instance.
- `utils/src/redactUrl.ts` masks a `blindedValue` query parameter. `methodCallback` now resolves
  a function success code before writing (a function reached `writeToHttpResponse` and the
  response never ended).
- Tests: `[XIDS]` / `[XIDR]` (service, reconcile, refresh, mutation-checked), `[XIDN]` (platform
  layer), `[XIDA]` / `[XIDC]` / `[XIDLU]` / `[XIDG]` / `[XIDD]` (API, both engines; `[XIDG]`
  asserts the value is in no log line, response or audit record), `[2C50]` / `[2C51]` (two cores).
## Cross-account messaging: receiver-owned fields of a revoke arrival

- `components/cmc/src/constants.ts`: `REVOKE_RECEIVER_OWNED_FIELDS` (`backChannelAccessId`,
  `dataGrantAccessId`, `revokedAccessIds`, `superseded`), the content fields of a
  `consent/revoke-cmc` arrival only the receiving server writes.
- `inboxWriteHook.ts`: a revoke written to `:_cmc:inbox` has those fields dropped before it is
  stored (the other inbox types are untouched). `handleIncomingRevoke.ts`: `withoutReceiverOwned`
  strips the same list on both recording paths, the enrichment (which previously stripped three of
  them, so a sender's `superseded` survived on an enforced revoke) and the superseded early return
  (which previously merged the marker onto the sender's content as is, so a sender's access ids and
  revoked ids survived on a dropped notice). Tests: `[CIR29]`, `[CIR30]`, `[CI11]`.

## Counterparty calls: destination guard

- `business/src/outbound/peerFetch.ts` (new): `peerFetch(url, init, settings?)`, a fetch-shaped
  client on `node:http(s)` with the webhook guard's `checkedLookup` pinned at connect, URL checks
  first (scheme, credentials, IP literal, length), no redirects (3xx refused), a 1 MiB streamed
  response cap; refusals are `PeerFetchRefusedError` (`code: 'EPEERREFUSED'`, `kind`, `host`).
  The peer's reason phrase is not forwarded (`Response` refuses bytes node's parser accepts) and the
  `Response` is built inside a try/catch, so a hostile answer cannot throw out of the listener.
  `platformHostMatcher` trusts the platform's own host names (never IP literals), cached per config;
  `describeCmcConfig` is the boot check (`config-validation.js` `checkCmcOutbound`);
  `setPeerTransportForTests` is the seam `test-helpers` `initTests()` points at `globalThis.fetch`
  (the api-server suites' shim). `webhooks/destination.ts` exports `checkedLookup`, `stripBrackets`,
  `normaliseHostName`.
- Wired as the `fetch` of every counterparty call: CMC dispatch and retry loop (`events.ts`), the
  group-account member sweep and its dispatch (`cmcMemberSweep.ts`), the accesses update / delete
  hooks and account deletion (`accesses.ts`, through `localFirstFetch`, whose in-process path is
  unchanged), the delegation `postToPeer` calls (`delegations.ts`; the admin call to a platform core
  stays as is) and the OAuth revocation notice (`oauth2.ts`).
- `cmc`: `requestPeer` maps the refusal to `{ ok:false, reason:'refused', kind, host }`,
  `isRetryableFailure` false; new error ids `cmc-handler-destination-refused` and
  `cmc-capability-destination-refused` (non-retryable; `isRetryableReason` also refuses on a
  `refused` detail); `handleAccept` (deliver: data-grant roll-back; refuse), `handleChat`,
  `handleSystem` report the new id; `readOfferViaCapability` maps the refusal. `handleRevoke` never
  queues a refused notice and the retry loop settles a refused delivery row as `failed-permanent`
  at once; a member-access mint reports `detail.reason: 'refused'` with kind and host. Config:
  `cmc.allowedPrivateHosts` (default `[]`; test and development configs allow loopback). Tests:
  business `[PFR1]`..`[PFR11]`, cmc `[CO20]`..`[CO23]`, `[HC13]`, `[HA08b]`, `[HA08c]`, `[HR41]`,
  `[RQ33]`, `[HMA16b]`, `[MR44b]`.

## Cross-account messaging: reserved parents, single-use withdrawal, retry of server-authored accepts

- `components/cmc/src/hooks.ts`: `createStreamCreateReservedRootHook` also checks `parentId`
  (`isReservedParentId`: a `:_cmc:*` id other than `:_cmc:apps` and the user-creatable region).
  Same `parentId` check in `components/delegation/src/hooks.ts` on the whole `:_delegation:*`
  namespace. The create guards are wired first in the `streams.create` chain. Tests: `[CRPP1]`,
  `[CRPP2]`, `[DSC05]`, `[CNRP1]`, `[CNRP4]` to `[CNRP6]`.
- Store-prefix canonicalisation. `components/cmc/src/constants.ts` and
  `components/delegation/src/constants.ts` gained `canonicalLocalStreamId` (strips a leading
  `:local:` store prefix, which the mall resolves to the same local stream). Every classification
  predicate (`isCmcStreamId` / `isCmcInternalStreamId` / `isUserCreatableStreamId` / `getAppCode`
  and the delegation twins) canonicalises first, so the reserved and internal write/read guards,
  `isReservedParentId`, the member-access permission check (`handleMemberAccess.ts`
  `resolvesToStoreRoot` also rejects the `:local:` root alias) and the scope-update partition
  (`handleSystem.ts` `isCmcMachinery`) judge the stream the id resolves to.
  `api-server/src/methods/streams.ts` normalises `id` / `parentId` / `update.parentId`, and
  `events.ts` `normalizeStreamIdAndStreamIds` normalises event `streamIds`, once before the guard
  chains (the mall canonicalises the stored value the same way, so no stored value changes).
  Tests: `[CNRP7]`, `[CNM2A]` to `[CNM2C]`, `[CRPP1]`.
- Stream moves. The move checks (a move into a plugin region, and a move of a plugin-managed /
  `:_delegation:*` stream) run in `api-server/src/methods/streams.ts` `applyPrerequisitesForUpdate`,
  guarded by the existing `parentChanges`, so a rename that repeats the current `parentId` is not
  treated as a move; the delegation half is gated on `delegation:active`. The
  `createStreamUpdateReservedRootHook` of both plugins now refuses only trashing a plugin-managed
  stream (`update.trashed === true`). Tests: `[CSU01]`, `[CSU02]`, `[DSU01]`, `[DSU02]`, `[CNRP2]`,
  `[CNRP3]`, `[CNRP6]`.
- Account-store aliases. `mall/src/helpers/storeDataUtils.ts` gained `canonicalStreamId` (the one
  spelling a guard compares: `:local:<id>` -> `<id>`, `:local:` -> `*`, nested prefixes resolved
  again, `:account::system:<f>` -> `:system:<f>`, a bare `:account:<f>` left as is, other stores
  normalised to `:store:item`). `api-server/src/methods/events.ts`: new `canonicalizeEventStreamIds`
  first in the `events.create` and `events.update` chains (before the shared-secrets, emails,
  plugin and account guards); `normalizeStreamIdAndStreamIds` canonicalises again (belt) and refuses
  an id routing to the account store that is not a known account stream id
  (`unknown-referenced-resource`); `blockAccountEventDeletion` judges the store the id routes to.
  `streams.ts` `canonicalizeLocalStreamIds` uses the same canonicaliser (a `:local:` parent is the
  root, `null`). `accesses.ts` `validateAccountStreamPermissions` rewrites each `permission.streamId`
  to its canonical form before the checks, and `isUnknownSystemStream` also catches any id routing
  to the account store. The plugin-side `canonicalLocalStreamId` helpers stay as the plugins' belt.
  Tests: `[ASA1]` to `[ASA5]` (`account-streams-alias.test.js`).
  Permission ids are canonicalised first in the `accesses.create` and `accesses.update` chains
  (`canonicalizePermissionStreamIds` / `...ForUpdate`, right after the params validation, before the
  plugin forge-prevention hooks and `applyPrerequisitesForCreation`'s `canCreateAccess`); the
  rewrite in `validateAccountStreamPermissions` stays as the belt. `AccessLogic._getStreamPermissionLevel`
  (so every `can*` check, the plugin callers of `canCreateAccess` included) and
  `isStreamForbiddenForReading` judge `storeDataUtils.canonicalStreamId(id)` and key the level cache
  on it; the permission map is still built from the stored ids as written, so a stored alias stays
  inert. `canonicalStreamId` leaves an id with no closing store marker (`:az&`) untouched for the
  callers' format checks. `handleIncomingAccept.ts`: the pre-mint re-read refuses
  (`cmc-capability-invalidated`) when the capability access found a moment earlier is gone; a
  storage error on the re-read still continues on the write hook's check. Tests: `[ASA6]`, `[ASA7]`,
  `[IA24]`, `[IA25]`.
- `handleIncomingAccept.ts`: the capability access is read again from storage immediately before
  the mint (not the copy loaded earlier), so a withdrawal completed meanwhile refuses the mint.
- Retry loop authorship. `components/cmc/src/retryQueue.ts` `runRetryLoop` dispatches only a record
  the plugin wrote (`isForeignRetryRecord`: positive evidence of a non-plugin write is a
  `createdBy` whose access id is not `system`, a `type` other than `cmc-internal/retry-cmc`, or a
  `streamIds` not including the retries stream); a foreign record is retired `failed-permanent`
  with `cmc-retry-foreign-record` (listed non-retryable) and never dispatched. A production record
  always carries these fields; an absent field (unit fakes only) is not evidence. Tests: `[RQ32]`,
  `[CNM2B]`.
- Accept vs. withdrawal race (`capability.ts`, `handleInvalidateLink.ts`, `handleIncomingAccept.ts`):
  `markCapabilityInvalidated` returns `priorState`; `handleInvalidateLink` answers
  `alreadyConsumed` when the state was already `consumed`; `markCapabilityConsumed` does not
  overwrite an `invalidated` link; `handleIncomingAccept` re-reads the capability state before
  minting and refuses with `cmc-capability-invalidated` if it flipped. Tests: `[CN102]`.
- `components/cmc/src/inviteState.ts`: single-use transition `pending | delivered | refused ->
  invalidated`. `handleInvalidateLink.ts`: the single-use no-op is now for a consumed capability
  only; an open one flips through `markCapabilityInvalidated` and stamps the invite, like an
  open-link; the access and its permissions are kept so the later accept gets the typed refusal.
  Tests: `[IS13]`, `[CMCIL-C]`, `[CMCIL-C2]`, `[CN100]` (the issue's repro with an app token),
  `[CN101]`, `[CN103]` (the offer stays readable through a withdrawn link).
- `components/cmc/src/retryQueue.ts` `processRetryEvent`: a trigger record of a
  `consent/accept-cmc` whose `originalCreatedBy` access id is `system`, or whose
  `originalStreamIds` holds `:_cmc:inbox`, is marked `failed-permanent` with
  `cmc-retry-system-authored` (listed non-retryable, with `cmc-retry-stale`) and never
  dispatched; defence in depth, no path writes such a record today. Tests: `[RQ30]`, `[RQ31]`;
  the retry fixtures now put a received accept on the capability's responses stream.

## Stream permission walk

- `AccessLogic._getStreamPermissions` keeps the ids it walked and stops on one seen before, so a
  parent chain stored with a cycle (written below the API, which now refuses it) cannot hang the
  walk; such a stream then resolves through the `*` permission.

## Log masking of contexts that do not convert to JSON

- `boiler/src/logging.ts` `inspectAndHide`: when the JSON round trip throws, the context is masked
  by `maskWalk` (JSON semantics: toJSON then `jsonReplacer`; functions, symbols and undefined left
  out of objects, null in arrays; non-finite numbers as null) instead of being returned raw. Cycles
  (tracked on the ancestors only, so a shared non-circular reference prints twice as in JSON) give
  `[Circular]`, a throwing toJSON / getter / ownKeys `[Unserialisable]` for that branch, depth
  beyond 32 `[Too deep]`; credential keys and strings are masked as by `_inspectAndHide`. The plain
  round trip stays the hot path; the walk runs only after it failed. `maskNested` is unchanged: a
  circular field of a logged Error is still left out as `(not logged)`. Tests: `[BLGM7]` (circular,
  token and `auth=` masked), `[BLGM8]` (toJSON throws), `[BLGM9]` (getter throws), `[BLGM10]` (depth
  cap), `[BLGM11]` (ordinary contexts: same output on the plain path and through the walk),
  `[BLFB15]` (circular context with a token on the text console, the JSON console and the file).
- `maskWalk` carries a walk state (`ancestors`, `nodes`): past `MAX_MASK_NODES` (20,000) visited
  values the rest is `[Truncated]` (one marker per array or object). Ancestor-only tracking expands a
  shared subtree once per path, so without the budget a 22-level "diamond" with a cycle took 1.5 s
  and 193 MB, 30 levels did not return. String / Number / Boolean objects are unboxed after the
  replacer, as JSON does (a String object was walked as a map of its characters). Tests: `[BLGM12]`
  (30-level diamond under 200 ms, truncated, token hidden), `[BLGM13]`.
- `Logger.log`: the message goes through `messageText` (`String()`, `[Unprintable message]` when that
  throws) before `hideSensitiveValues`; only Errors were converted before. `inspectAndHide`: a
  function context returns `[Function: name]`. `hideSensitiveValues`: the in-string pair regexp is
  built from `SENSITIVE_KEYS`, case-insensitive, `-` and `_` interchangeable. Tests: `[BLGM14]`,
  `[BLGM15]`, `[BLFB16]` (URL message on the text console, the JSON console and the file).

## Image base and image scan in CI

- `Dockerfile`: base `node:24-trixie-slim` (24.18.1, digest-pinned) instead of `node:24-slim`
  (bookworm); rqlite 10.6.0 with its per-arch sha256. Grype on the rc.53 image: 4 critical, 83 high
  (Debian 12: 2 critical / 72 high with no fix; rqlited 10.5.1: Go stdlib 1.27.1 + `x/net` 0.59.0).
- CI: the release build (`docker-build`, before anything is pushed) and the manual `docker-build-check`
  scan the built image with Grype: the full table in the log, then a gate that fails on a critical
  finding with a fix. Accepted exceptions live in `.grype-image.yaml`, each with its reason (today:
  five `x/net` 0.59.0 HTTP/2 advisories in rqlited, whose HTTP API the core serves without TLS, so
  HTTP/2 is never negotiated; remove once an rqlite release carries `x/net` >= 0.60.0); the source
  SBOM scan does not read that file, and the build context excludes it. How to unblock a gated tag:
  AGENTS.md. The manual check also builds the encryption-at-rest variant on the candidate image.
- `storages/engines/rqlite/scripts/setup`: rqlite 10.6.0, and the downloaded tarball is checked
  against its sha256 (same values as the Dockerfile) before extraction.

## Logger setup without transports, one JSON replacer

- `boiler/src/logging.ts`: `initLoggerWithConfig` reads the console settings (and `hasLogTarget`)
  before creating the winston logger, which is now created with its console transport. A config read
  that logs (`get: [key] is undefined` at debug) no longer reaches a logger without transports.
  Tests: `[BLFB12]` (boiler boot on the default config with no target: no `[winston]` line),
  `[BLFB13]` (same with `LOGS=debug`).
- `boiler/src/logging.ts`: one replacer, `jsonReplacer` (`errorsAsPlainObjects` plus a BigInt as
  a string), serves every JSON step: the masking copy in `inspectAndHide` / `maskNested`, the JSON
  console format and the `logs.file` format. The file format keeps an Error context's name,
  message, stack and cause; a BigInt no longer makes `inspectAndHide` fall back to the unmasked
  object, nor the JSON console throw. Tests: `[BLFB11]` (file), `[BLFB10]` (text console format:
  name, masked message and stack), `[BLFB14]` (BigInt + `token` context masked on the text console,
  the JSON console and the file).

## Mail without an SMTP host: not configured

- `business/src/emails/mailCapability.ts`: `isInProcessSmtpMissing(servicesEmail)` (in-process
  method, SMTP host missing or a placeholder) and `enabledMailKinds(config)` (the classes switched
  on in `services.email.enabled`).
- `api-server/src/methods/helpers/mailing.ts`: the in-process path, before initialising the mail
  component, skips the send (debug log, callback with no error and no result) when
  `isInProcessSmtpMissing`; it used to throw an `unexpected-error`. The email challenge of the
  registration gate is unaffected: the boot already refuses that gate without a complete mail
  configuration.
- `config/plugins/config-validation.js` `collectWarnings`: one "mail is not configured" warning
  naming the enabled classes; the verification warning is not repeated when its only cause is the
  missing SMTP host; a non-empty placeholder host is quoted. `routes/system.ts` send-test: the same
  `isInProcessSmtpMissing` check (it was a truthiness test), `apiUnavailable` instead of
  `unexpectedError`.
  Tests: `[MLNC1]` (registration and password reset with no SMTP host: 201 / 200, no error log),
  `[MLNC2]` (SMTP host with a refused connection: the error is still logged), `[ML07]`,
  `[CV-GA5]`-`[CV-GA8]` (`[CV-GA8]`: the shipped default mail settings give two warnings, the
  mail one and the verification page one), `[MA09]` and `[MA60]` (no or placeholder host: 503
  `api-unavailable`).

## Log fallback to stderr, wizard log targets

- `boiler/src/logging.ts`: `initLoggerWithConfig` turns the console on at `warn`, every level on
  stderr, when the console is inactive and none of `logs:file`, `logs:fileSync`, `logs:custom` is
  active (`LOGS=<level>` still wins, as before). Tests: `[BLFB1]`-`[BLFB4]` (child processes: the
  fallback, and no change with a file, a sync file or an active console).
- `boiler/src/logging.ts`: the text console format colours the logged context (`util.inspect`) only
  when `format.color` is true (it was always coloured); the stderr fallback forces
  `format.color: false`. `config/production-config.yml`: the unread `logs.console.colorize` is
  replaced by `logs.console.format.color: false`. Tests: `[BLFB5]` (fallback with a colour format),
  `[BLFB6]` (boiler booted on `production-config.yml`), `[INWZ9]` (boiler booted on a generated
  config; the error also lands in the error file): no ANSI escape in the console output.
- Tests: `[BLFB7]` (a `logs:custom` module is a target: no fallback, the module gets the entry),
  `[BLFB8]` (`LOGS=warn` with no target: stdout at that level, nothing on stderr).
- `boiler/src/logging.ts`: the JSON console format serialises with `errorsAsPlainObjects`, so an
  Error context (already masked) keeps name, message, stack and cause. Test: `[BLFB9]`.
- `bin/master.js`: `log` / `warn` and a new `error` helper go through the `master` logger only; the
  `console.*` mirrors (log, warn, platform integrity at boot and from the monitor, hosted sites,
  rqlite stop) are gone. The FATAL path logs through the logger and falls back to the raw console
  only when the logger is not initialised. The `[bootstrap]` lines, which run before boiler init,
  stay on the console.
- `bin/init.js`: the generated config carries `logs.console` (`info`, `format.color: false`) and `logs.file` (`error`,
  under the data folder) in a "Logs" section; the two commented `logs` entries of the appendix say
  to merge into it. Test: `[INWZ8]` (also passes `check-config`).

## Mail template reload, access-index prune classes

- `mail/src/emailTemplatesDelivery.ts`: `refresh()` materialises into a new directory with a new
  `email-templates` renderer and swaps them in (the previous directory is removed at the next
  refresh, for a send still reading it); refreshes run one after the other, so overlapping ones
  cannot leave the older templates in place; compiled-template caching is off. The admin template
  routes refresh the serving worker before answering (503 when it cannot) and still nudge the
  others through the master. Tests: `[MA12]`, `[MA13]`, `[MADP8]` (production mode, child
  process), `[MADP9]`.
- `bin/backfill-access-index.js --prune`: rows are judged against one map of every access held by
  the core's accounts (one storage walk instead of a query per row) and reported in three classes:
  `orphan` (no account holds the name), `stale` (another account of this core holds the access) and
  `missing` (no account of this core holds the access: an access removed without a deletion
  record, an older backup restored, or a former name taken again). `--apply` changes `orphan` and
  `stale` rows only, `--list-missing` prints the `missing` rows; until now all of them were
  labelled stale and `--apply` deleted them. `findPrunableAccessIndexRows` takes `accessHolder`
  (`owned` / `other-account` / `missing`) instead of `ownsAccess`. Test: `[ACC14]`.
- Tests: settings changed for a case or a suite go through the test config scope
  (`injectTestConfigSnapshot` / `withInjectedConfig`) and are restored, instead of `config.set()`
  then a "restoring" `config.set()`, which left an explicit value in the memory scope that outranked
  every later injection for the rest of the mocha process (webhooks allow-list, OAuth consent URL,
  email-challenge budgets, `dns:domain` in the multi-core suites, `cluster.allowInsecurePeerUrl`).
  `config.set()` stays only for the keys config plugins claim with it at boot (`core:*`, `service`)
  and inside multi-core child processes.
- Tests: `[SYSL]` is skipped on macOS (shown as pending) instead of returning early: datagrams
  written to `/var/run/syslog` are not observable there.

## CMC: the retry loop's backlog, pairing of a late revoke, member record guards

- `cmc/src/retryQueue.ts`: `processRetryEvent` retires a record whose `time` is older than
  `STALE_AFTER_MS` (2 h, triggers) / `DELIVERY_STALE_AFTER_MS` (30 h, deliveries) as
  `failed-permanent`, `STALE_REASON` (`cmc-retry-stale`), without dispatch; every write passes
  `WRITE_OPTS` (`skipVersioning: true`); `runRetryLoop` pages (`PAGE_SIZE` 200, `MAX_PAGES` 50),
  prunes succeeded records and `failed-permanent` ones past `FAILED_RETENTION_MS` (30 d) through
  the optional `mall.events.delete`, and treats a failing read as an empty queue.
  `DELIVERY_MAX_ATTEMPTS` stays 8 (docs now say "8 re-sends, about 27 h").
- `cmc/src/bootRetryLoop.ts`: `cmc:retryLoop:startScheduler === false` returns null after the
  enabled check (queueing stays on); `idleBackoff(provider)` wraps each scheduler's user list:
  the pass notes an account idle (`runRetryLoop` summary `pendingTotal === 0`; `runLedgerPass`
  `records === 0`, a new field) and the account is left out until `IDLE_RECHECK_MS` (10 min)
  has passed (every account holds the hidden streams, so their presence filters nothing);
  `defaultIsLoopWorker(env)` honours `PRYV_CMC_LOOP_WORKER` (`'1'` / `'0'`, set by
  `bin/master.js` on the designated API worker and on its replacement, like
  `PRYV_WEBHOOKS_WORKER`) before the cluster-id-1 rule; the returned scheduler carries
  `stopAll()`. `runRetryLoop` collects due pending records only (`nextAttemptAfter <= now`),
  keeps paging until `limit` of them, processes them oldest first (by `time`), and prunes after
  the paging loop (no delete while paging by `skip`).
  `api-server/src/methods/events.ts` keeps the handle (`stopCmcRetryLoop`) and, when a scheduler
  runs in the process, drains it on SIGTERM / SIGINT then re-raises the signal (bounded 2 s).
  `test-helpers` `initCore` injects `cmc.retryLoop.startScheduler: false` into the test core.
- `handleRevoke.ts` / `accessesDeleteHook.ts`: a delivery record is queued only with
  `enqueueRetries === true` (or a `retryContext`); `delegations.ts` passes the flag.
- `acceptOrchestration.ts` delivers `acceptEventId` (the accepter's trigger id);
  `handleIncomingAccept.ts` records it as `clientData.cmc.peerAcceptEventId` on the requester's
  back-channel; `handleRevoke.ts` / `accessesDeleteHook.ts` stamp `revokedAt` on the notice;
  `handleIncomingRevoke.ts` returns `relationship-re-established` (nothing deleted) when the
  notice names another accept than the paired one, and `tearDownRelationship` keeps siblings
  created after `revokedAt`.
- `handleInvalidateLink.ts`: the scope comes from `originStreamId` of the offer copy in
  `:_cmc:_internal:offer:<capabilityId>` (`mall.events.get`), then from the invite event.
- `hooks.ts`: `MEMBER_RECORD_TYPES` refused on update by non-personal tokens
  (`createEventUpdateGuardHook`) and on delete (`createEventDeleteGuardHook`, wired after
  `checkEventForDelete`), with inbox / internal events; `STAMP_STRING` also refuses C1, bidi
  and zero-width characters.
- `handleIncomingRevoke.ts`: a dropped stale notice is marked on the inbox arrival
  (`content.superseded: 'relationship-re-established'`, best effort, `updateWithMerge`).
  `accessDeletion.ts` `scrubOrWarn`: a scrub that throws after the soft delete is logged per access
  (a failing head-row update skips that access's history rows) and never aborts the late pass,
  the alias release, the tombstones or the notifications.
  `hooks.ts` `STAMP_STRING` is built from `\u` escapes (no raw bidi or zero-width code point in
  source).
- `accessesUpdateHook.ts` `createStreamDeleteNarrowing({ mall, memberSweep })` returns
  `narrowOnStreamDeleted(userId, stream)`, called by `streams.ts` `deleteWithData` once every
  check passed (a refused delete narrows nothing): on the final delete of a user-creatable
  `:_cmc:apps:*` stream, every live `member` access whose covered scopes touch it is swept
  `narrowed` with `recordFilter` (records under the stream), `uncovered: [streamId]`, `streamId`
  (the parent when user-creatable, else `:_cmc:apps`); `memberSweep.ts` `SweepOptions` gains
  `uncovered` / `streamId`; `handleMemberRevoke.ts` `coveredNow` excludes scopes under
  `content.uncovered`. `sweepErasedAccount` runs `ERASURE_CONCURRENCY` (16) workers; `goneSince`
  drops keys not seen by the pass. `handleMemberAccess.ts`: a child the post-mint re-read could
  not delete is set `residual`; an unreadable invite answers `MEMBER_ACCESS_RELATIONSHIP_NOT_FOUND`
  (`detail.reason: 'offer-not-found'`).
- `api-server/src/methods/helpers/accessDeletion.ts`: `scrubCredentialUrls` runs after the soft
  delete, on the deletion row (`clientData` scrubbed, `token: null`) and on its `findHistory` rows.
- `CmcErrorIds.OFFER_STREAM_NOT_OFFERABLE` (`cmc-offer-stream-not-offerable`) replaces the
  unshipped `cmc-offer-permissions-invalid`.
- Tests: cmc `[RQ25]`..`[RQ27]`, `[BRL07]`, `[BRL08]`, `[HR26]` / `[DH26]` (no flag: nothing
  queued), `[CIR26]`, `[CIR27]`, `[CMCIL-G]` (deleted invite), `[CMCIL-H]`, `[CHU4]`, `[CHD1]`,
  `[MR34]`, `[MB12]` (bidi / zero-width); api-server `[CN62]` (late notice after a re-accept),
  `[CN73]` (history rows, token), `[CN74]` (invalidate after the invite was deleted), `[GA41]`
  (team stream deleted), `[GA42]` (member records guarded).

## CMC: delivery records in the retry queue, the sweep after review

- `cmc/src/retryQueue.ts`: a second record kind, `content.delivery = { apiEndpoint, path, body }`,
  written by `enqueueDelivery` (a `consent/revoke-cmc` notice from `handleRevoke` or
  `accessesDeleteHook` after a retryable failure, gated on `enqueueRetries !== false`, or on
  `retryContext` for a loop re-dispatch) and processed by `processDeliveryEvent` (one `postToPeer`
  as stored; `DELIVERY_BACKOFF_BASE_MS` 60 s × 5^n capped at `DELIVERY_MAX_DELAY_MS` 6 h,
  `DELIVERY_MAX_ATTEMPTS` 8; `stripCredentials` on the endpoint at either terminal state). The
  api-server passes `enqueueRetries: config cmc:retryLoop:enabled` to the dispatch deps
  (`events.ts`, `helpers/cmcMemberSweep.ts`) and to the route delete hook (`accesses.ts`).
- `cmc/src/memberSweep.ts`: `runLedgerPass` re-sweeps up to `RESIDUALS_PER_PASS` (50) residual
  records through `revokeRecords` (no new sweep record), sweeps a vanished membership with reason
  `vanished` only on a pass at least `VANISHED_GRACE_S` (30 s) after first seeing it gone
  (`goneSince`, per worker), and returns `{ swept, expired, residuals, pruned }`;
  `sweepErasedAccount(userId, relationships)` (the account-deletion teardown step, before
  `trackTeardownDelivery`): one ledger read, `deleteChildThroughGrant` per live or residual record
  concurrently under `ERASURE_TIMEOUT_MS` (5 s), nothing written. The account-deletion notice hook
  no longer carries `memberSweep`. `bootRetryLoop.ts` warns at boot when the loop is off.
- `cmc/src/handleMemberRevoke.ts`: `grantOf` is a tri-state (`endpoint`, `gone`, `unreadable`);
  an unreadable relationship is a `residual` with reason `relationship-unreadable`. A `narrowed`
  sweep re-reads the membership and keeps (no outcome entry) the records whose scope it still
  covers (`coveredScopesOf`). `MEMBER_REVOKE_REASONS` gains `vanished`.
- `api-server/src/methods/helpers/accessDeletion.ts` `scrubCredentialUrls`: one `updateOne`
  (`clientData: withoutCredentialUrls(clientData)`, `modified`) per row that holds a credential
  URL, before the soft delete (the final pass included), so the deletion record never holds a
  peer token at rest.
- `cmc/src/handleInvalidateLink.ts`: the trigger's `:_cmc:apps` stream must equal, or be an
  ancestor of, a stream of the invite the capability's `requestEventId` names (read with
  `mall.events.getOne`); otherwise, or when the invite cannot be read,
  `CmcErrorIds.INVALIDATE_LINK_SCOPE_MISMATCH` (`cmc-invalidate-link-scope-mismatch`, in
  `NON_RETRYABLE_REASONS`).
- `cmc/src/hooks.ts` `isStampString`: a stamp string holds no whitespace and no control
  character (`STAMP_STRING`); `cmc/src/memberSweep.ts` `relationshipEnded` settles the records
  with `absentReason: 'relationship-ended-by-peer'` (new optional ledger field, `memberLedger.ts`).
- Tests: cmc `[RQ20]`..`[RQ24]`, `[HR25]`..`[HR27]`, `[DH25]`, `[DH26]`, `[MR24]` (two passes),
  `[MR25]`..`[MR28]`, `[MR42]`, `[CMCIL-G]`; api-server `[CN60]`, `[CN61]` (a requester down
  during a revoke, the notice delivered by the loop once it is back; failed-permanent when it
  never is), `[CN70]`, `[CN71]` (an offer asking `:_cmc:inbox` or `*` reads neither the inbox nor
  the plugin-internal subtree through the grant), `[CN72]` (invalidate scope), `[CN73]` (the
  deletion record at rest).

## CMC group accounts; one deletion for every access teardown

- `api-server/src/methods/helpers/accessDeletion.ts` (new): `deleteAccessChain(user, { id,
  accessToDelete?, relatedAccessesToDelete? })` is the body of `accesses.delete` moved out of
  `methods/accesses.ts`: managed accesses found with `managedAccessesOf` (non-personal accesses
  only), webhooks deleted and their running copies stopped (`WEBHOOKS_DELETE`), soft delete
  (`storage.delete`), the cache bust after the write on every worker, the final pass for an access
  created through the deleted one meanwhile, alias release, breach-scope tombstone,
  `USERNAME_BASED_ACCESSES_CHANGED` and the scoped notification (`notifyScopedAccessChange` moved
  there too). The route calls it with the rows it already read; `helpers/cmcMall.ts` wires it as the
  mall accesses adapter's new `deleteAccess` dep, so every CMC and delegation delete
  (`mallAccessesAdapter.delete`: `handleRevoke`, `handleIncomingRevoke`, the detach sweep, the
  account-deletion teardown, `gcCapability`, the member sweep) is that deletion. The adapter's bare
  `removeOne` path with its own cascade stays as the fallback of a wiring without the dep (unit
  fakes). The helper does not run the route's post-hooks, so a plugin delete never re-enters the
  CMC accesses-delete hook. Storage reads and the uniqueness indexes see live rows only, so the
  heal-in-place lookups (`handleIncomingAccept`, `handleAccept`) never reuse a deleted row.
- `business/src/accesses/AccessLogic.ts` `canDeleteAccess`: an app access matches only `shared`
  targets it manages, like `canUpdateAccess`.
- CMC constants: `ET_MEMBER_ACCESS`, `ET_MEMBER_REVOKE`, `ET_MEMBER_LEDGER`
  (`cmc-internal/member-cmc`, never published), roles `ROLE_COUNTERPARTY` / `ROLE_MEMBER` /
  `ROLE_MEMBER_CHILD`, `RELATIONSHIP_ROLES`, `MEMBER_ACCESS_SERVER_OWNED_FIELDS`,
  `MEMBER_REVOKE_REASONS`, `MEMBER_ACCESS_CONFIG_DEFAULTS`; `NS_INTERNAL_MEMBERS`
  (`:_cmc:_internal:members`) is the sixth reserved parent (`provisioning.ts`), also created lazily by
  `memberLedger.ts` on accounts provisioned before it (the reserved-parents memo probes `:_cmc:`
  only). New error ids in `errorIds.ts`; the member mint reasons are listed in
  `retryQueue.NON_RETRYABLE_REASONS`.
- `validators.ts`: `request.membership` type check, `membershipOfferViolations` (shared by the
  write hook and `handleAccept`), `validateMemberAccess`, `validateMemberRevoke`.
- `hooks.ts`: `createMembershipOfferHook` (rule + rewrite of `allowUserChoice` / `features.chat`),
  `createMemberRevokeWriteGuardHook`, `memberChildStamp` in the access-create forge hook (admitted
  for an `app` access with `role: 'counterparty'` only; the stamp rebuilt field by field),
  `createAccessUpdateStampGuardHook` (wired in `accesses.update` after `loadAccessForUpdate`, reads
  `params.targetAccess`); the from-stamping hook and the inbox write hook admit `member`; the
  feature gate refuses a member's chat / alert / ack first.
- `memberAccessHooks.ts` (new): `createMemberAccessServerOwnedFieldsHook` and
  `createMemberAccessGateHook` (rate limit, `resolveMintTarget`, in-flight lock left on
  `context.cmc.memberMintLock`); `memberMintRegistry.ts` (new): per-worker sliding-minute counter
  per membership and in-flight locks per (membership, relationship), a lock older than 60 s counted
  as released. `acceptServerOwnedFieldsHook.preserveServerOwnedContent` keeps the mint's outcome
  fields and the whole sweep record on update.
- `handleMemberAccess.ts` (new): `resolveMintTarget` (the gate, run by the hook and again by the
  handler; the bound is the group's invite to the patient, found through the relationship access's
  `inviteEventId` then `offerEventId`), the mint through the grant with `outbound.requestPeer`
  (new: any method, `postToPeer` is its `POST` case) under one timeout overall, ledger-keyed reuse by
  id, name-only fallback on `cmc-clientdata-cmc-forbidden`, ledger write then membership re-read
  before the token is returned, refusal to run with a `retryContext`.
- `dispatch.ts`: `consent/member-access-cmc` joins `SYNC_DISPATCH_TYPES`; `DispatchResult.response`
  carries a handler's one-shot payload, copied by the middleware to `result.memberAccess` and read by
  no stamp, log line or retry snapshot; after a sync dispatch the middleware re-reads the trigger
  (`replaceWithStoredRow`, also for `consent/back-channel-cmc`) and releases the mint lock in
  `finally`; `NEVER_ENQUEUE_TYPES` is checked in `markFailed` before `isRetryableReason`;
  `isPeerDeliveredEvent` treats a `member` writer as a peer; the outcome fields of the mint and the
  sweep are stamped with the status.
- `memberLedger.ts` (new): one `cmc-internal/member-cmc` event per minted child, keyed by
  (membership, relationship), states `live` / `deleted` / `absent` / `residual`, no token;
  `pruneExpired` for settled records past expiry.
- `memberSweep.ts` + `handleMemberRevoke.ts` (new): `sweepMembership` (writes and dispatches the
  sweep record; `persist: false` for account deletion), `sweepRelationship` (patient relationship
  ended by the group: records swept through the grant before the revoke, no record),
  `relationshipEnded` (ended by the patient: records settled `absent`), `runLedgerPass`; the handler
  deletes each child through the grant, reads back with `includeExpired`, re-reads the ledger for
  records added meanwhile. Entry points wired in `accessesDeleteHook` (route delete, detach,
  account deletion, each with its `sweepReason`), `accessesUpdateHook` (`narrowed`), `handleRevoke`
  (relationship sweep before delivery; membership sweep after its delete), `handleIncomingRevoke`.
  `api-server/src/methods/helpers/cmcMemberSweep.ts` (new) builds the sweep once and holds
  `cmcSelfIdentityFor` (moved from `methods/events.ts`).
- `bootRetryLoop.ts`: when the retry loop is enabled and a sweep is wired, a second
  `RetryScheduler` runs `runLedgerPass` per user every `cmc:memberAccess:sweepIntervalMs`, with an
  eager first tick.
- Relationship lookups take `role: string | string[]` (`relationshipKey.selectRelationshipAccess`);
  the group side passes `RELATIONSHIP_ROLES` where a membership can serve (back-channel stamping,
  revoke, alerts and acks, `findDataGrantByAcceptEventId`, the account-deletion filter, the
  incoming revoke teardown). `acceptOrchestration.buildDataGrantPayload` takes `membership`;
  `deliverAcceptViaCapability` carries `membership: true`; `handleIncomingAccept` marks the mirror.
- Delegation: `createDelegatedGrantGuardHook` takes `{ exempt }` (events.ts exempts `member`
  accesses); `detach.isConsentGrant` includes memberships; the detach notification hook is wired
  with the member sweep (`sweepReason: 'detach'`).
- Config: `cmc.retryLoop.*` and `cmc.memberAccess.*` declared in `default-config.yml` and in the
  `bin/init.js` appendix.
- Tests: cmc `[CMCMB]` (offer rule, accept, peer deliveries, stamp, ends), `[CMCMA]` (gate,
  registry, ledger, mint, hooks, dispatch), `[CMCMR]` (handler, records, entry points, sweep,
  retry), `[MA17]`; delegation `[DDG04]`; api-server `[CMCGA]` (in-process e2e: joining, the mint,
  offboarding by every path, the route deletion on every CMC teardown, `[GA31]` app delete rule).
  `cmc/test/_fake-assertions.cjs` accepts `includeExpired`.

## Erased accounts stay erased on disk; SQLite handle caches

- Account erasure: no process of the core creates an erased account's per-user directory again.
  `userLocalDirectory.deleteUserDirectory(id, keep, { erased: true })` (the erasure chain; not the
  failed-registration rollback, whose id nobody outside holds) marks the id before the removal and announces it to the other
  workers on the `cache` pub/sub scope (`user-erased`); `ensureUserDirectory`, through which every
  per-user directory is created, then refuses that id (`ErasedUserError`, code `USER_ERASED`)
  unless the directory still exists (audit `keep` mode). Before, a request already holding the id
  (a login in flight, a cached handle) re-created an empty directory and database. Residuals: a
  worker that opens within the pub/sub propagation window, the per-process set (bounded at 10 000,
  forgotten at restart, when nothing holds the id any more), a `bin/backup.js` run started before
  the erasure, and series namespaces (still handled by the second drop). A request racing its own
  account's erasure now fails (500) instead of answering from an empty file. Tests: storage
  `[ULE1]`..`[ULE4]`, sqlite `[SQXE]`, api-server `[DKP2]`, `[DKP3]`, `[UDRE]`.
- `UserAccountStorage.closeUser(userId)` (interface, default no-op; SQLite drops the cached
  connection), called by the erasure before the wipe.
- SQLite read-only exports (`openUserEventsDbSafe` with `create=false`) no longer create the user
  directory.
- SQLite per-user handle caches (events / audit, account, base storage, series): a `close()` that
  throws in the LRU `dispose` (better-sqlite3 refuses while a statement iterator is open) is logged
  and the entry still leaves the cache; it used to make `delete()` throw and keep the stale handle.
  Tests: sqlite `[SQDC1]`..`[SQDC3]`.
- Test fixtures (fixed ids, `id === username`) forget an id's erasure mark when they re-create or
  remove that account (`forgetErasedTestOnly`); the test-data reset clears the marks. The deletion
  tests that read a deleted user's stores to check they are empty do the same before reading.
- Command-line tools whose stdout is their output (`bin/mail.js`, `dns-records.js`,
  `breach-scope.js`, `integrity-check.js`, `observability.js`, `oauth-client.js`) send their logs to
  stderr (new boiler option `logs.console.stderr`, set by each tool's extra config), so `templates
  get > file`, `breach-scope --json | jq` and the like carry the output alone; before, a log line
  ("PostgreSQL schema initialized", or any line when console logs are active) landed in it. Tests:
  api-server `[MCL10]`, audit `[BRSC7]`.

## Log file size cap, admin username reservation shape

- `boiler/src/logging.ts`: the rotating transport takes `rotation.maxSize` (validated: a number
  with k / m / g, anything else is reported and ignored, since winston-daily-rotate-file turns it
  into "no limit" silently), passed only when set: winston-daily-rotate-file names its audit file
  after a hash of the options, so an extra key would orphan existing audits and stop pruning; the
  non-rotating `File` transport gets no size options any more
  (winston reads `maxsize`, not `maxSize`, and its `File` size rollover lost every entry of a
  200-entry burst in an experiment). Tests: boiler `[BLFS1]` (1k cap, 300-entry burst, several
  files, no entry lost), `[BLFS2]`.
- `routes/system.ts` `/system/users/validate`: `USERNAME_REGEXP_STR` checked before the invitation
  claim and the reservations. Test: api-server `[LGV6]` (no username / email row written, token kept).

## Tests: audit parents test waits for late audit rows

- Audit `[WLP1]` reads the whole log until two reads agree before comparing the parent reads with
  it: the audit row of an earlier streamed request can land after its response, which made the test
  fail once in CI on the PostgreSQL audit engine.

## Security audit follow-up: back-changelog entries for rc.45 .. rc.51

- `methods/streams.ts` `streams.update` prerequisites: `canCreateChildOnStream` is checked only
  when the update changes `parentId` (a move; `null` is the root). A rename, or an update repeating
  the current `parentId`, needs `manage` on the stream only; before, a rename checked the
  `parentId` of the update even when none was given, so an access managing the stream alone could
  be refused. Tests: api-server `[STRN1]`..`[STRN3]` (2.0.0-rc.45).
- `business/src/webhooks/repository.ts` `get`: every access that is not personal (app or shared)
  lists only the webhooks it created (`accessId`), as `getOne` / `update` / `delete` already
  allowed (`isWebhookInScope`); before, only app accesses were filtered and a shared access listed
  every webhook of the account. Test: api-server `[WHSL1]` (2.0.0-rc.45).
- Dev dependency `msgpack5` 6.1.0 (test harness only; clears its truncated-header advisories)
  (2.0.0-rc.46).
- Webhook scopes follow their access (2.0.0-rc.50): new `methods/helpers/webhookScopes.ts`
  (`prepareWebhookScopes`, moved from `methods/webhooks.ts`; `reprepareWebhookScopes`,
  `contextForAccess`, `reloadRunningWebhook`, `rescopeUserWebhooks`). `accesses.update` re-prepares
  the scopes of the updated access's webhooks (`rescopeWebhooksOfUpdatedAccess`): a scope now out
  of reach is dropped and a webhook left with none becomes `inactive`; `accesses.delete` stops the
  running webhooks of the deleted access. `webhooks.update` prepares new scopes against the
  webhook's own access, also when the owner calls with a personal token (a deleted access answers
  `invalid-operation`); `Webhook.update` replaces the stored scopes map (keys left out are written
  as `null`: the store merged maps, so removed keys stayed) and the running copy is reloaded.
  `contextForAccess` runs only the checks that do not belong to a request (validity and expiry,
  managing access, revoked DPoP key or OAuth client, permissions): a DPoP-bound access no longer
  fails them, which deactivated its webhooks on any access update. A failure other than an API
  error leaves the scopes as they are. Tests: api-server `[SNWA3]`..`[SNWA6]`.
- Scoped notifications follow the stream tree (2.0.0-rc.50): after `streams.create`, `update`,
  trash and `delete`, `rescopeUserWebhooks` resolves the scopes of the user's webhooks again (one
  pass at a time per user, changes during a pass cost one more pass), stores the changed ones
  (compared in canonical key order: JSONB does not keep it) and reloads them. socket.io
  `Connection.reprepareScopes` does the same for a connection's scopes on `streamsChanged`
  (coalesced per connection) and drops a scope only on an API error (permission or missing
  stream); any other failure keeps it until the next pass. Before, a scope was a fixed set of
  streams and a child created later matched nothing. Tests: api-server `[SNSK5]`, `[SNWA7]`.

## Backup incremental chain

- `storages/interfaces/backup/chain.ts` (new): `chain.json` read and check (run ids are one safe
  path segment, an incremental run's path is `incrementals/<runId>`, parents in order) and atomic
  write (temporary file + rename), run ids, recipient-key fingerprint (`sha256` of the SPKI DER,
  `BackupCipher.recipientKeyFingerprint`; a hybrid encryptor carries it), bootstrap from a
  pre-chain full manifest (refused when the root manifest says `incremental`), `sinceByUser`
  (`INCREMENTAL_OVERLAP_SECONDS = 60`), run resolution with `throughRun` and the stray-directory
  report, per-run envelope / manifest consistency checks (`chainId`, `runId`; a bootstrapped full
  run may carry neither), `planBackupRun` (every refusal before anything is written: existing
  backup without `--incremental`, damaged directory, key model, passphrase checked against the
  latest run's manifest, recipient key fingerprint) and `inspectBackup`.
- `FilesystemBackupWriter`: option `run` (`runId`, `path`, `parentRunId`, `chainId`,
  `baseChain`); an incremental run writes only under `incrementals/<runId>/` (created with a
  non-recursive `mkdir`, `incrementals/` refused when it is not a real directory), its own
  envelope there (and the script and README, see below); the manifest gains
  `chainId`, `runId`, `parentRunId`, and the run is appended to `chain.json` after it. Refuses a
  run whose key model differs from the chain's. Without `run` the writer writes a full backup at
  the root and no `chain.json`, as before.
- `FilesystemBackupReader`: options `secrets`, `throughRun`, `allowIncomplete`, `onWarning`
  (`decryptor` still accepted for the root run); one decryptor per run from its own envelope;
  presents a merged backup (per collection newest run first with a seen-set on `id`, audit rows
  on `eventid`; profile, account data, series and platform rows from the newest run that has
  them; register mappings from the root run; attachments by file id, newest first, mapped to
  their event through the merged events). A single run takes the previous code path unchanged.
  The symbolic-link refusals apply to `incrementals/` and every run directory.
- `BackupOrchestrator`: `since` from `options.chain` (previous run's `snapshotBefore` minus 60 s,
  per user; a user no run exported is exported in full); `_passesTimestampFilter` reads
  `max(modified, deleted)`; manifest users carry `since`. `RestoreOrchestrator`: the log line
  names the runs. `bin/backup.js`: `--through-run`, `--allow-incomplete`, `--inspect` (exit 0 OK,
  1 DAMAGED / INCOMPLETE / INVALID, 2 UNKNOWN); the hybrid incremental takes the public key only;
  the header comment no longer shows a `--since` flag the parser never had. `decrypt-backup.mjs` decrypts
  every run with its own envelope (data key cached per envelope) and writes a plaintext
  `chain.json` into the mirror. Tests: business `[BKC1]`..`[BKC7]`, `[BKC9]`; storages `[BKC8]`;
  api-server `[BKIC1]`..`[BKIC3]`.
- `FilesystemBackupWriter`: script and README in every encrypted run's directory; the script
  resolves a run directory to its chain root (`chain.json` two levels up) or decrypts the run
  alone, saying which. Tests `[BKCS1]`, `[BKCS2]`.
- `scope: 'all' | 'users'` in the manifest and the `chain.json` entry (absent: unknown, never
  evidence); `chain.ts deletedUsersOf`; reader `readManifest().deletedUsers`, `openUser` refuses a
  deleted user; `RestoreOrchestrator` logs them, `report.deleted`; `--inspect` scope and deleted
  lines. Tests `[BKCU1]`, `[BKCU2]`, `[BKIC4]`.
- `BackupOrchestrator` writes the series file on every successful export, empty when there are no
  measurements; a failed export still writes nothing (absent = not exported, the older run stands;
  a run on a core without a series engine therefore keeps the earlier run's series). Tests
  `[BKCE1]`, `[BKCE2]`.
- `FilesystemBackupWriter.writeManifest` of an incremental run re-reads `chain.json` and refuses
  (`BackupChainError` `concurrent`) when its last run is no longer this run's parent (another run
  joined meanwhile; a chain bootstrapped from a pre-chain full backup expects no `chain.json` yet);
  the refused run stays a stray. This narrows the race, it is not a lock: the re-read and the
  rename are a few synchronous calls apart, and two runs that both bootstrap the same pre-chain
  full backup at the same time both see no `chain.json`, so the second one's `chain.json` replaces
  the first and the first run is left a stray (reported by `--inspect`, covered by the next run). `chain.ts readRunManifest` also compares the manifest's
  `parentRunId` with the chain entry's, so a reordered `chain.json` is refused. The decrypt script
  run on a run directory without its chain defaults `--out` to
  `<directory holding incrementals>-<runId>-decrypted`. Tests `[BKCC1]`, `[BKC7]` (reorder case),
  `[BKCS2]` (default mirror), `[BKIC1]` (CLI incremental with a wrong passphrase: exit 1,
  `incrementals/` and `chain.json` unchanged).

## MFA login cleanup; other system streams refused; justfile; backup --help

- `methods/auth/login.ts`: `endsMfaLoginOnError` wraps the steps after `mfaOpenLoginSession`
  (`openSession`, `updateOrCreatePersonalAccess`, `addApiEndpoint`, `setAdditionalInfo`) in both
  login chains (`auth.login`, `auth.ssoLogin`): an error, a throw or a rejection of the step runs
  `endUnreleasedLogin` before the chain fails. `business/src/mfa/SessionStore.ts`: the claiming
  session records the holder it displaces (`displaced` in its context) before it takes the
  enrolment slot; `giveBackEnrolSlot(userKey, id)` (no `previous` argument) unlinks a refused
  activation from the chain (the holder hands the slot back to what it displaced; a non-holder
  relinks the session that displaced it) instead of clearing the earlier enrolment;
  `clearDisplacedEnrolment(id)` at success (`mfa.activate`, `takeEnrolSlot`); a session claiming
  the slot it already holds keeps its `displaced`. Tests: api-server `[MLSX1]`, `[MLSX2]` (SSO),
  `[MLSX3]` (a step that throws, a step whose promise rejects), `[MACC1]`, `[MACC2]`; business
  `[MSLT1]`..`[MSLT5]` (`[MSLT3]` claims again after the slot was handed back to nothing), `[MT7D]`
  updated.
- `config/plugins/systemStreams/index.js`: a non-empty `custom:systemStreams:other` throws at
  load; `validateOtherStreams` removed; `development-config.yml` sample removed.
  `bin/check-config.js` runs the same loader on `custom.systemStreams` (base layer included).
  Tests `[SD06]` `[ESOT1]` / `[ESOT2]` replace `[GZEK]` `[2IBL]` `[655X]` `[OJJ0]`; check-config
  `[ESOT3]`; `[KMT3]` / `[PVDC]` now search the loaded tree (they passed a stream id as the tree
  and matched anything).
- `justfile`: the 13 mocha recipes pass `"$@"` without a `--`, so `just test <c> --grep 7SGO`
  works (mocha's post-`--` positional check read a digit-leading code as a number).
- `bin/backup.js`: `--help` / `-h` handled before boiler init (boiler parsed the command line
  first and answered with its own help). Test `[BKHL1]`.

## SQLite account store follows its file on disk

- `storages/engines/sqlite/src/userAccountStorage.ts`: the cached connection of an account file
  (`account-1.0.0.sqlite`) is reused only while `fileIdentity` (device + inode) of the path still
  matches the one recorded at open, as `userSQLite/Storage.forUser`, `UserBaseStorageDb.forUser`
  and the SQLite series connection already do; otherwise it is closed and the file opened again
  (one `stat` per call). Concurrent first opens share one connection (`pendingOpens`). An account
  deleted in this process (`deleteUserDirectory`) leaves its connection cached until the next
  access reopens or the LRU evicts it. Tests: storage `[UASF1]` (file deleted by another
  process), `[UASF2]` (file replaced), `[UASF3]` (concurrent first opens).

## SQLite event reads: index use, audit parents

- `UserDatabase` (SQLite engine) reads `events.get` from the base `events` table instead of
  `events_fts`, on which no column index applied. A stream filter becomes
  `rowid IN (SELECT rowid FROM events_fts WHERE streamIds MATCH …)` read `NOT INDEXED` (cost follows
  the matches); with no stream filter the planner walks `events_time` and stops at `LIMIT`. The
  always-true conditions (`deleted IS NULL`, `headId IS NULL`, `trashed = 0`) are written with a
  unary `+`: without statistics the planner chose their indexes and sorted the whole table. Measured
  on a 500k-row audit file: 2.5 s per page before, 7 ms after for the whole log; 131 ms -> 32 ms for
  one access. Tests: storages:sqlite `[SQQP1]`..`[SQQP4]`.
- `toSQLiteQuery`: a block that matches every event (`any: ['*']`) returns no filter. It compared
  the quoted tag with the unquoted one and never matched, so `*` was a full-text match on every row;
  an OR with such a block is now no filter either. Tests: `[WCN1]`, `[WCN2]`.
- Audit store (`auditUserEvents.getStreamed`, both engines): an `any` naming the `actions` parent
  reads as `*` (every audit row carries an `action-…` stream id), instead of matching every expanded
  child term on every row; an export names `accesses` and `actions` in one `any`, so it reads by
  time. `accesses` alone stays an exact match (MFA, SSO and some OAuth2 rows have no access). `not`
  items stay; the parent only reaches the store when the access may read it. Tests: audit
  `[WLW1]`..`[WLW4]`, `[WLP1]`..`[WLP3]`.
- `getAllAccesses` / `getAllActions` (SQLite) read the term vocabulary by range (`term >= 'access-'
  AND term < 'access.'`) instead of `LIKE`, which read every term (93 ms -> 13 ms on 500k rows).

## Hardening batch: operations, limits, logging, deletion

- Tests: the resend-cooldown tests of `account-emails-verify` and `[EMRV1]` set
  `account.emailVerification.resendCooldownMs` through `withInjectedConfig` (the test scope,
  restored on exit); `config.set` left a value above the test scope for the rest of the mocha
  process, hiding later injections of that key.
- Deletion: `deleteHFData` keeps the namespaces it dropped on the context; the new last step
  `dropHFDataAgain` drops them again (errors logged, never failing the deletion); it closes
  `Deletion.erasureSteps()`, so `eraseAccount` runs it too. `deleteUser`
  lists the webhook ids before the removals and signals `WEBHOOKS_DELETE` for each after them.
  `business/src/webhooks/accountSignals.ts` (`storedWebhookIds`, `signalWebhooksStopped`,
  `signalWebhooksRenamed`); `account.changeUsername` signals delete under the former name then
  create under the new one. Tests: api-server `[DLLW1]`, `[DLWH1]`, `[CUWH1]` (`[635G]` / `[U004]`
  count the cache messages only: the deletion now also sends on the webhooks scope).
- `business/src/webhooks/testThrottle.ts`: `reserveWebhookTestCall` on PlatformDB's TTL store
  (`setAccessStateIfAbsent`, key `webhook-test/<userId>/<webhookId>`, expiry `minIntervalMs`).
  Test: api-server `[WHTT1]`; `[WH07]` fixtures and `[WVA3]` create their webhook with a 1 ms
  interval (they test it several times in a row).
- Previews: `sharp(..., { limitInputPixels })` for the metadata read and the render, the pixel
  limit error mapped to `payloadTooLarge`; `previews-server/src/renderLimiter.ts` (FIFO, the slot
  handed to the next waiter). Config keys `eventFiles.previewsMaxInputPixels` /
  `previewsRenderConcurrency` (defaults, `bin/init.js` appendix). Tests: previews-server
  `[PVPX1]`, `[PVRQ1]`, `[PVRQ2]`.
- `business/src/workerRestartBackoff.ts` (`createWorkerRestartBackoff`, `restartDelayMs`: base
  1 s, cap 30 s, stable after 60 s, counted per worker kind); `bin/master.js` records fork times
  (`cluster.on('fork')`) and forks the replacement after the delay unless shutting down; the
  webhooks-service designation of a dead API worker is released at its exit, before the delay. Tests:
  business `[WRBO1]`..`[WRBO4]`.
- `business/src/integrity/algorithms.ts` (`INTEGRITY_ALGORITHMS`, `integrityAlgorithmProblem`),
  used by `integrity.ts` at load (now whatever `isActive`), by `config-validation.js`
  (`checkIntegrityAlgorithm`) and by `bin/check-config.js`. Tests: api-server `[CVIA1]`,
  `[CVIA2]`, `[CCIA1]`.
- `Platform.getPlatformConfigSnapshot`: `adminKeyFingerprint` (HMAC-SHA256 keyed by
  `auth.filesReadTokenSecret` over a fixed label and the admin key; null when either is unset).
  Tests: platform `[PLFP1]`, `[PLFP2]`.
- `Platform.isUsernameRoutingReserved` (`pryv` prefix, the DNS service hosts `reg` / `access` /
  `mfa` / `lsc`, route segments, hosted-site names); `isUsernameInReservedList` = that or the word
  list. `RestoreOrchestrator` refuses on the routing check only and logs a warning per restored
  username of the word list (`_warnListedUsernames`). Tests: platform `[PLRR1]`, `[PLRR2]`,
  business `[BKRN2]`.
- Boiler logging: `inspectAndHide` returns a masked copy of an `Error` (`maskError`: message,
  stack, enumerable fields, non-enumerable `cause`, nested errors bounded at 5) and turns errors
  nested in objects into plain objects before masking; an `Error` given as the message is printed
  as `Name: message`; `debug()` masks its arguments when the `debug` instance is enabled; more
  keys in `SENSITIVE_KEYS` and in the message key pattern; URL user info rule. The file
  transports are built by `createFileTransports` (`options: { flags: 'a', mode: 0o640 }`, the
  directory created `0o750`); `SyncFileTransport` appends with `0o640`. rqlited's output file is
  opened `0o640`. Cache `synchro.handleMessage` logs the message without the access token. Tests:
  boiler `[BLGM1]`..`[BLGM5]`, `[BLFM1]`, rqlite `[RQLM1]`; api-server `[BIH5]` expects a masked
  `Error` copy.
- `bin/backup.js`: `warnIfPlaintextBackup` (before storage init), `--passphrase-file`. Tests:
  api-server `[BKPF1]`, `[BKPF2]`, `[BKPW1]`.
- `Dockerfile`: `ENV UV_THREADPOOL_SIZE=16` (libuv's pool, 4 threads by default, runs bcrypt, file
  system calls, DNS lookups and compression: a burst of logins held every thread). After the
  install, npm is removed (`/usr/local/lib/node_modules/npm`, `/usr/local/bin/npm`,
  `/usr/local/bin/npx`, `/root/.npm`): the server never runs it, and the copy bundled with the
  Node base image carried its own dependency advisories.
- `bin/master.js`: one API worker runs the webhooks service (`PRYV_WEBHOOKS_WORKER=1` on that
  fork, `0` on the others; the replacement of that worker takes the role over).
  `api-server/src/server.ts` starts the service unless `webhooks:inProcess` is `false` or
  `PRYV_WEBHOOKS_WORKER` is `0` (unset: it runs, so a server started without `bin/master.js` is
  unchanged). Before, every API worker ran it and received every change notification, so each
  webhook was called once per worker.
- Bootstrap (`business/src/bootstrap/applyBundle.ts` `stageBundle`, `consumer.ts`): the bundle's
  keys go to `bootstrap-config.yml` (mode `0600`); the operator's `override-config.yml` is never
  written. Boiler loads the new file as a layer just below `override-config.yml`
  (`components/boiler/src/config.ts`), and `bin/check-config.js` reads it the same way. Staging
  refuses an `override-config.yml` that sets a key the bundle provides (`overlappingKeys`) unless
  `--bootstrap-force`; an `override-config.yml` generated by an earlier `--bootstrap` is moved to a
  backup on commit. Tests: business `[BSTG3]`..`[BSTG6]`, boiler `[BCFL1]`, `[BCFL2]`, api-server
  `[CKBS1]`.
- `bin/check-config.js`: merges the configuration keys set as environment variables (nconf `env`
  with separator `__` and `parseValues`, as at boot) below the checked file, and names the merged
  variables in its output, never their values. Tests: api-server `[CKEV1]`, `[CKEV2]`.

## Hardening batch: sessions, sockets, registration, platform rows

- `MethodContext`: `checkSessionValid` only checks the session; the new `touchSession` runs at
  the end of `retrieveExpandedAccess`, after the custom auth step. Tests: business `[MCTS1]`,
  `[MCTS2]` (`[MCSV3]`, `[MCSV4]` no longer count touches).
- socket.io: `isUserNamespaceName` requires both segments of a two-segment name to be equal
  (case-insensitive); `Manager.ensureInitNamespace(socketNs, username)` keys the context by
  namespace name and subscribes it with the canonical username the handshake resolved (it used
  the name in the path, an alias included); a context already open under that name for another
  account is not joined. Tests: api-server `[SNNS1]`, `[SNAL1]`; `[APBS]` opens its extra
  namespaces of the same token through aliases of the account (it used `/<prefix>/<username>`).
- MFA SMS: `SmsSendLimiter.reserve` takes `userId` (key `mfa-sms-send/user/<userId>`);
  `MfaClientRequest.userId` is passed by the three challenge call sites and required by
  `SmsMethod.challenge` when limits apply. Test: business `[MSSLA]`.
- Emails: `resendVerification` checks `isRowFreeFor` before minting. Test: api-server `[EMRV1]`.
- Access requests: `accessState.update` is a compare-and-set on the pending state (`write` takes
  `ifEquals`, retried while a poll changes the entry), refusing a decided state with a `decided`
  rejection that carries it; the route answers it (`answerDecided`), before any check when the
  stored state is already terminal. Keys are `randomBytes(24)` in base64url. Tests: api-server
  `[RAD71]`..`[RAD73]`, `[RAKL1]` (`[RA01]` expects 32 characters).
- `invitationCheckBudget.ts`: per-address fixed-window counter on `cluster_kv` (hashed
  `addressBucket`), compare-and-set, fails open when the store cannot answer. Test: api-server
  `[IVCK1]`.
- OAuth2: `PKCE_VERIFIER_RE` checked before the code is consumed, `PKCE_S256_CHALLENGE_RE` at
  authorize. Test fixtures use RFC 7636 sized verifiers and challenges. Tests: oauth2 `[PKCV1]`,
  `[PKCF1]`.
- `Platform.isUsernameReserved` (new names) adds the alias shape `^r-[a-z0-9]{8}$` and `^..--` to
  the reserved-list check, which is public as `isUsernameInReservedList` (used alone by restore).
  Tests: api-server `[RSVN1]`, `[RSVN2]`.
- Delegated accounts: `assertDelegatedUsernameAllowed` (registration pattern, `isUsernameReserved`)
  in `delegations.createAccount` and in `provisionAccount` before the `user-core` claim; new id
  `delegation-invalid-username`, mapped from a peer answer by `mapCreateFailure`. Tests: api-server
  `[DLGU1]`, `[DLGU2]`.
- `UsersRepository#bindAlias` claims the alias's `user-core` row with `setUserCoreIfNotExists`
  before indexing it; on a lost claim the alias unique row is released, `mintAlias` tries another
  alias and `reserveSpecificAlias` answers false. Tests: api-server `[BXAL1]`..`[BXAL3]`.
- Admin routes: invitation `count` bounded (`MAX_INVITATIONS_PER_CALL` 1000), rename target
  checked with `getCoreInfo`, `/system/users/validate` step 5 uses `setUserCoreIfNotExists`,
  `PUT /system/users` checks owners then writes unique rows with `setUserUniqueFieldIfNotExists`.
  Tests: api-server `[ADIV1]`, `[ADRN1]`, `[SYUU1]`, `[SYUU2]`.
- `config-validation.js` `collectWarnings`: `revocationLagWarnings` above 300 s. Tests: api-server
  `[CVRL1]`, `[CVRL2]`.
- `RestoreOrchestrator`: `assertRestorableUsernames` (safe segment + reserved list) over manifest
  usernames, platform row owners and server mappings; `_restorePlatform` split into `_readPlatform`
  (read + check, before users) and `_writePlatform` (after them); conflicts carry a `kind`, and
  `restoreUser` refuses `username-taken` whatever `overwrite`. Tests: business `[BKRN1]`,
  `[BKRP1]`, `[RSOW1]`.
- socket.io `NamespaceContext.emitAccessUpdated`: `accessUpdated` (an access id and its new serial)
  is emitted only to the connections authenticated with that access (compared on the base id,
  `parseAccessRef`); the namespace still broadcasts the coarse `accessesChanged`, and every
  connection is revalidated as before. Before, every socket of the account received it. Test:
  api-server `[SNAU1]`.
- MFA SMS (`business/src/mfa/smsSendLimits.ts`): new budget `perCorePerHour` (default 100, `0`
  disables; counter in cluster_kv, the refusal logged once per window, the user and session
  reservations given back). `perDestinationPerDay` is counted platform-wide through the new
  `PlatformDB.bumpWindowedCounter` / `releaseWindowedCounter` (one conditional upsert on
  PostgreSQL `platform_kv` and rqlite `keyValue`) and fails closed when the platform store cannot
  answer (without a platform store it stays a core-local cluster_kv counter, with a warning);
  `bin/master.js` sweeps expired counters (`sweepExpiredWindowedCounters`) with the access-state
  sweep. The destination key is an HMAC of the number keyed by `auth.adminAccessKey` (a plain hash
  only when no key is set). Defaults in `config/default-config.yml` and the `bin/init.js`
  appendix. Tests: business `[MSSL10]`..`[MSSL12]`, platform conformance `[PDWC1]`..`[PDWC3]`.
- `methods/events.ts`: an indexed account field written through `events.create` /
  `events.update` claims its value on the platform before the write
  (`claimAccountFieldForCreate` / `claimAccountFieldForUpdate`; a unique value held by another
  account refuses the write) and settles the claim after it (`settlingAccountFieldClaim`): on
  success the previous unique value is released; on failure the claimed unique value is released,
  or a non-unique indexed value is put back (removed when there was none). `events.create` read the
  previous value from the context's user object, which does not carry it, so a replaced unique
  value stayed reserved (the previous value is now read with `getOnePropertyValue`). Tests: api-server `[EVUF1]`..`[EVUF4]`.
- `business/src/users/repository.ts` `updateOne`: a field the account never had (an account
  created without an email, given one later through `account.update` or `emails.setPrimary`) is
  written with `userAccountStorage.setAccountField` when no field event was updated; before, the
  address was reserved on the platform but never stored. `platformCheckIntegrity`: email rows of an
  account with no primary email are reported as such and cross-checked against its email records,
  instead of as rows of an unknown user. Tests: api-server `[EMLM15]`, `[EMLM16]`.

## Hardening batch: query semantics, client-keyed maps, credentials, storage statements

- `streamsQueryUtils.expandAndTransformStreamQuery` returns no query when an `all` entry expands to
  nothing (it skipped the entry); `validateStreamsQuerySchemaAndSetStore` applies the `*` rules to
  the parsed id and refuses a malformed store prefix. `scopeQueryUtils.toStreamGroups` returns a
  group no event satisfies when nothing resolved (an empty list read as "no stream filter" to
  `eventMatchesQuery`). Tests: api-server `[QALL1]`..`[QALL3]`, `[QRT1]`, `[QMAL1]`.
- `events.get` params: `fromTime` / `toTime` / `modifiedSince` bounded by `±Number.MAX_VALUE`
  (finite). SQLite `UserDatabase`: one `pagingClause` emits `LIMIT n` for any non-negative integer
  and `LIMIT -1 OFFSET n` for an offset alone; `getEventDeletionsStreamed(deletedSince, options)`
  honours `sortAscending` / `limit` / `skip`, passed through by `localUserEventsSQLite`. Tests:
  api-server `[QFIN1]`, `[QSKP1]`, `[QLIM0]`, `[QDEL1]`. SQLite deletions use `deleted > since` (strict, as
  the PostgreSQL engine; it was `>=`). Test: api-server `[QDEL2]`.
- Maps keyed by client strings have no prototype: `AccessLogic` permission maps, forced-stream map,
  feature map and level cache (`keyedMap()`), the PostgreSQL `BaseStoragePG` JSONB update maps and
  the SQLite `BaseStorageSQLite` merged field; `mergeClientDataMap` and `prepareWebhookScopes` define
  own properties. `string.isBuiltInPropertyName` (shared with `isReservedToken`) refuses such
  stream ids at `streams.create`. Tests: api-server `[PRTO1]`..`[PRTO4]`.
- Credentials: `getAuth` returns only a string (header or `?auth=`, first of a repeated one) or
  `null`; `MethodContext` parses `auth` only when it is a string (the batch route and socket.io
  hand over the raw value); the urlencoded `override` middleware takes `_method` from
  `GET`/`POST`/`PUT`/`DELETE`, `_auth` / `_method` as single strings and `_json` as an object or
  array. Tests: middleware `[GAN1]`..`[GAN3]`, `[OVR1]`..`[OVR4]`, api-server `[GAN4]`.
- `commonHeaders` `noStoreForJson` reads `Content-Type` / `Cache-Control` from the headers passed
  to `writeHead` too (object, flat array or pairs, with or without a status message); no Express
  route passes headers that way today. Test: middleware `[NSWH1]`.
- PostgreSQL content-index reconciler: existing indexes selected with an escaped `LIKE` prefix (a
  bound `pryv\_cq\_%`; `_` matched any character, so a foreign index named like ours was dropped)
  and dropped by quoted name (a mixed-case name was folded and missed). Test: storages `[IX13]`.
- `UsersLocalIndexDB.deleteAlias(alias, userId)` (interface, PostgreSQL, SQLite, storage wrapper):
  the delete is scoped to the owning user; `UsersRepository.releaseAlias` passes it. Test: storage
  `[ALDK1]`.
- `accesses.get` schema: `includeDeletions` / `includeExpired` declared in `properties` (they sat at
  the schema root as unknown keywords). `validateAccountStreamPermissions` refuses levels other
  than `read` / `none` on `:_system:account`. Tests: api-server `[AGOP1]`, `[AGOP2]`, `[ACRT1]`,
  `[ACRT2]`.
- events: `validateAccountStreamForCreate` / `ForUpdate` refuse account stream ids next to other
  stream ids (update: only when it sets `streamIds`); `validateAccountStreamContent` checks the
  value with `accountFieldValueProblem` (language 1..5, `regexValidation`, 300 characters, finite
  numbers) when the call sets it and stamps the server time on an account field event. Tests:
  api-server `[ACFT1]`..`[ACFT3]`, `[ACMX1]`, `[ACMX2]`.
- Hosted proxy sites: `hasEncodedSeparatorOrDotSegment` refuses the path before the upstream
  request. Attachment download: `contentDisposition()` falls back to a bare `attachment`. Tests:
  api-server `[HSPE1]`, `[ACFN1]`, `[ACFN2]` (SQLite only: PostgreSQL refuses a lone surrogate in
  JSON).
- `middleware/src/queryParser.ts` (new): Express's extended query parsing without
  `allowPrototypes` (`qs.parse(str, { allowPrototypes: false })`), installed as `query parser` on
  the api-server, hfs-server and previews-server apps. Express 4 passed `allowPrototypes: true`,
  so a query key such as `hasOwnProperty` shadowed an `Object.prototype` member; such keys are now
  dropped, the bracket syntax and repeated keys are kept. Tests: middleware `[QPR1]`..`[QPR3]`.
- Deletion records: `AccessLogic.canReadWholeStore(storeId)` (personal, or `*` read with no
  `none` / `create-only` exception other than the injected ones and no forced streams).
  `events.get` with `includeDeletions` returns no record to an access that does not read the whole
  store, except under `versioning.deletionMode: keep-everything`, where
  `methods/streams/ReadableDeletionsStream.ts` keeps the records whose kept `streamIds` the access
  can read; `streams.get` with `includeDeletionsSince` returns no record unless the access reads
  the whole store. The records keep no streams otherwise, so they cannot be filtered stream by
  stream; before, any token got all of them. Tests: api-server `[DLS1]`..`[DLS4]`.

## Registration forward, breach-scope index, raw ingress, invitations, account erasure

- Multi-core registration forward: the landing core signs the forward (`pryv-registration-forward`,
  HMAC with the shared `auth.adminAccessKey` over the landing core id, the client address, a
  timestamp and the body hash; the key never travels), checks the target with the peer-URL rule
  and follows no redirect. The target accepts the header only with a valid signature (60 s
  window; otherwise 403), then creates the account itself (no second forward or redirect: a
  stale `core.url` or a concurrent selection could bounce a registration between cores) and
  records the client address the landing core saw instead of the landing core's. Mixed versions:
  an older target ignores the header. Tests `[MC15]`-`[MC17]`.

- Breach-scope access index: a username change moves the account's index rows to the new name
  (`renameAccessIndexOwner`); they stayed under the former name, which a later holder of that name
  would have been resolved to. Account erasure also removes rows under the account's former names.
  Existing renamed accounts: run `node bin/backfill-access-index.js --resync` once on each core;
  then `--prune` (counts only) lists rows naming no account (orphan) or a later holder of the name
  (stale), and `--prune --apply` deletes them (tombstones under `audit.onUserDelete: keep`); run
  it on every core. Tests `[ACCIDX-12]`, `[ACCIDX-13]`, `[ACIX06]`.

- Raw ingress (hosted sites, HFS / previews dispatch, before express): a synchronous throw or a
  rejected async branch is answered 500 (or the connection closed when the answer has started) and
  logged, instead of ending the worker (`api-server/src/ingressGuard.ts`); the worker and
  hosted-site proxies guard their `writeHead` the same way. `hostedSites.<name>.headers` values are
  checked with Node's own header-value rule at boot and in `check-config` (control characters and
  non-Latin-1 text were accepted, then refused by `setHeader` at every answer). Tests: `[INGG]`,
  business `[HSC8]`.
- PlatformDB invitations: deleting an account rewrites `consumedBy` of the invitations it
  consumed to `(deleted)` (they stay consumed), and renaming an account moves them to the new
  name; the plain username no longer outlives the account in the replicated platform store. New
  PlatformDB method `reassignInvitationConsumer(from, to)` (PostgreSQL and rqlite). Tests:
  conformance `[PDIC1]`, platform `[INVT8]` `[INVT9]`. Invitations consumed by accounts deleted
  before this change keep the name (no sweep).
- Account erasure in one place: `Deletion.erasureSteps()` is the ordered list `auth.delete`
  registers, and `Deletion.eraseAccount()` runs it for the other whole-account removals. The
  rollback of an account created for a delegate (a failure after its control access was minted)
  used `deleteOne` only and left the control access, sessions, files and user directory; it now
  erases the account like `auth.delete` (no relationship teardown: none was established). Test
  `[DCRE-09]`.
- Registration compensation: a registration with a session that failed after the session and
  personal access were written (e.g. in `setUserPassword`) left them, and the user directory,
  behind; `compensateFailedInsert` now removes them (only when the attempt owns the id). Test
  `[URB2]` on both engines.
- `DELETE /system/users/:username?onlyReg=true` and restore `--overwrite` keep their partial
  semantics by design (the account stays hosted; its relationships stay valid). Test `[GF34]`.
- Account deletion, relationships: a consent revocation to an account of the same core is applied
  in-process (`events.create` with the same token, through the whole method chain) instead of a
  request to the core's own public URL, which a core behind a proxy without hairpin access could
  not reach (`helpers/localDelivery.ts`, also used by the `accesses.delete` hook). The deliveries
  to other cores (delegation releases, detach notices, revocations) are awaited for 5 s at most
  before the deletion answers (`trackTeardownDelivery`); still pending, they go on and are logged.
  Tests `[CN84]`, `[LDLV]`.
- `qs` is a runtime dependency (used by the query parser; it was declared as a dev dependency).
- Registration forward: `Registration` refuses to forward when `auth.adminAccessKey` is not set,
  and `verifyRegistrationForward` answers null for a missing or empty key (an unset key was used as
  the HMAC key `"undefined"`). Tests: business `[RGFW1]`, `[RGFW2]`.
- `platform/src/accessIndex.ts` `findPrunableAccessIndexRows`: a row is judged by the accesses of
  this core's account first (`stale` when that account has no such access); `orphan` only when no
  account of this core answers and no core holds the name, so a live account without its
  `user-core/` row is never pruned. Test: platform `[ACCIDX-13]`.
- Account deletion guards: `business/src/auth/deletionTeardown.ts` `setDeletionGuard` /
  `runDeletionGuards`, run by `Deletion.checkDeletionGuards` in the `auth.delete` chain. On an
  objection the owner's deletion is refused (`invalid-operation`, with the guard's data); an
  admin-key deletion goes through with a warning per objection; a guard that fails does not
  object. The delegation guard objects while an account the deleted one controls as delegate has
  no email (primary or pending); for a controlled account on another core it asks the new
  `delegations.controlledStatus` method (`POST .../delegations/controlled-side/status`, control
  access, answers `hasEmail`), and a core that cannot answer does not hold the deletion. Tests:
  api-server `[DADL08]`..`[DADL10]`.
- Same-core deliveries (`helpers/localDelivery.ts`) run the operator's custom auth step, as the
  HTTP path does; teardown deliveries are collected per deletion (`AsyncLocalStorage`), so each of
  several concurrent deletions waits only for its own.

## Hardening batch: paths, file modes, deletion, caches, credentials, request inputs

- `components/storage/src/userLocalDirectory.ts` `getPathForUser` refuses a user id holding `/`,
  `\` or NUL and checks that the resolved user directory (and the extra path) stays below the
  base path; every per-user path (attachments, SQLite base / account / audit / series files, the
  user-directory wipe at deletion) goes through it. Test: storage `[ULK4]`.
- Restore: `RestoreOrchestrator` validates every manifest user entry (id and username each one
  safe path segment, `^[A-Za-z0-9_-]{3,64}$`; the per-user path containment above keeps the
  paths inside their base) before any write, for a full restore and for a single-user restore
  (the target id included); attachments read with a null event id are skipped and counted.
  `FilesystemBackupReader` refuses a user id that leaves `users/`; resolves the backup root once
  (`realpathSync`, the root may be a link) and requires every directory it reads below it
  (`users/<id>`, its `attachments`, `events`, `audit`, `series`, the root's `platform` and
  `register`) to be a directory reached without a link (`lstat` + real path); reads every file
  with `O_NOFOLLOW` where available; reads attachment entries with `lstat` (a symbolic link or
  special file is refused, directories are skipped); yields `eventId: null` for a file no event
  references (`BackupReader` type updated). Tests: business `[BKRS1]`..`[BKRS9]`.
- `bin/backup.js` restore reads `encryption.json` with `O_NOFOLLOW`, like every other backup file:
  a symbolic link is refused.
- `FilesystemBackupWriter` creates its directories `0700` and files `0600` (`makePrivateDir` /
  `writePrivateFile`, chmod after write; attachments through `createWriteStream` with the mode
  and a chmod); the standalone decrypt script and `bin/breach-scope.js` do the same for what
  they write; `bin/config-to-env.js` writes `0600`, chmods, and chowns to the source YAML's owner
  when run as root. Tests: storages `[BC15]`..`[BC17]`, audit `[BRSC6]`, api-server `[CEN6]`.
- S3 engine: `keySegment` check on the user, event and file ids before any key or prefix is
  built. Tests: `storages/engines/s3/test/key-segments.test.js` `[S3KS1]`..`[S3KS3]` (no S3
  store needed).
- Deletion (`business/src/auth/deletion.ts`): `validateUserFilepaths` joins the user id once;
  `deleteUser` awaits the account removal and the accesses / profile / webhooks removals with
  `Promise.allSettled` and throws the first failure afterwards. Tests: api-server `[DLPF1]`,
  `[DLPF2]`.
- `accesses.get`: deletion records go through `withoutCredentials`; the result schema's
  `accessDeletions` items no longer require `token`. Tests: api-server `[NVCR]` (new), `[NVCQ]`
  now matches the record by name.
- Bootstrap consumer: logs the passphrase-file notice after a successful join and the
  bundle-plus-passphrase warning on any failure from staging to commit, when a passphrase file
  was used. Tests: business `[BPPF1]`, `[BPPF2]`.
- Users repository: `releaseAttemptUniqueValues` keeps a value the winner holds through
  `holdsUniqueValue` (its own field value, compared only when present, or, for `email`, a
  verified entry of its e-mail container). Tests: api-server `[EML87]`, `[EML88]`.
- `utils/src/deepMerge.ts`: skips an own `__proto__` key, recurses only into the target's own
  properties, and no longer treats `Object.prototype` as a plain object. Tests: utils
  `[DMRG1]`..`[DMRG5]`.
- `utils/src/encryption.ts` `isFileReadTokenHMACValid`: refuses a non-string HMAC and compares
  with a length check plus `crypto.timingSafeEqual`. Tests: utils `[ENRT1]`, `[ENRT2]`.
- CMC `capability.ts` `defaultIdGen` (fallback when no `idGen` is passed): `randomBytes(16)`
  base64url instead of `Math.random`; exported for tests. Test: cmc `[CCID1]`.
- `accesses.update` (`snapshotAndApplyUpdate`): the access cache unset runs once the head write was
  attempted, whether or not a later step fails. CMC mall accesses adapter: a failed re-read after
  `update` is rethrown after the cache invalidation; `api-server/src/methods/helpers/cmcMall.ts`
  `invalidateCmcAccessCache` falls back to `cache.unsetUserData(userId)` (broadcast by user id)
  when neither the local cache nor the adapter has the token. Tests: api-server `[ACBU1]`..`[ACBU4]`,
  cmc `[MA05]`.
- `shared-secrets` `filterVisibleStreams` drops every namespace substream when no access is given
  (it returned the list unfiltered). Tests: shared-secrets `[SSGF1]`..`[SSGF3]`.
- `accesses.checkApp` `accessMatches`: feature entries compared by `feature` + `setting`, stream
  entries by `streamId` + `level`; `checkPermissions` passes feature entries through (no stream to
  resolve). Tests: api-server `[CA02]`, `[CA03]`.
- `MethodContext`: `readToken` dropped from `originalQuery` with `auth` / `token`. `redactUrl`
  masks `code` and `state`; the request trace uses a `redacted-referrer` morgan token.
  `errorHandling.logError` reduces `invalid-parameters-format` array data to `code` / `path` /
  `param` per item. Tests: business `[MCQR]`, middleware `[RDL8]`, `[RDL9]`, `[RDLA]`.
- `passwordResetThrottle.ipKey` hashes `addressBucket(ip)`. Tests: business `[PRTB1]`..`[PRTB3]`.
- `AccessLogic.getForbiddenGetEventsStreamIds`: comment corrected (`create-only` is excluded from
  reads whatever a parent grants).
- `API.has(id)` (registered method ids); `callBatch` `countCall` skips an id it does not know.
  Test: api-server `[AU05]`.
- Routes `accesses`, `events`, `streams`, `webhooks`: params built as
  `Object.assign({}, req.query, { id: req.params.id })`. Tests: api-server `[HTP1]`..`[HTP3]`.
- `middleware/src/commonHeaders.ts`: `res.vary('Origin')` on every answer (plus the two
  `Access-Control-Request-*` headers on `OPTIONS`); `noStoreForJson` wraps `res.writeHead` to set
  `Cache-Control: no-store` when the answer is JSON and has no `Cache-Control` of its own (same
  middleware on api-server, hfs-server and previews-server, now registered before the body
  parsers so their error answers carry the headers too). The master ingress `502` / `504` JSON
  answers set `cache-control: no-store`. Tests: api-server `[HTC1]`..`[HTC5]`, `[PVIJ]`, `[PVIK]`.
- SQLite `UserDatabase` `typesList`: the `class/*` prefix keeps its slash (`LIKE 'class/%'`);
  the SQLite audit store queries through the same builder (audit event types are limited to the
  `log` and `audit-log` classes, so no audit query could hit a longer class). Tests: api-server
  `[PC81]` (both engines), audit `[ASTW]`.
- HF series parsing (`business/src/types/series_row_type.ts`, `value_types.ts`,
  `series/data_matrix.ts`): deltaTime strings must match `^\d+(\.\d+)?$`, deltaTimes must be
  finite and below 2^63 ns; number cells must be finite; empty `points` refused in the parser
  (before any write, single and batch); rows de-duplicated by deltaTime after coercion, last one
  kept. `hfs-server` `query_series_data` requires a number (not NaN) for both bounds after
  coercion; infinite bounds stay accepted (the series layer resolves out-of-range bounds). Tests:
  business `[DMF1]`..`[DMF4]`; hfs-server `[HFD1]`..`[HFD3]`, `[QAR1]`.
- `eventsGetUtils`: the stream-expansion failure is logged at debug through the logger (no more
  `console.log`; the redundant `console.error` before the missing-store throw is gone); the
  account-store `*` query is added for a personal access only. Tests: api-server `[EGS1]`, `[EGS2]`.
- `dns-server` `#answerClusterDiscovery` skips core-info rows with `available === false` (lsc and
  the reserved service names). Test: dns-server `[DN31]` (fixture gains an unavailable core;
  `[DN11]`, `[DN30]` cover it too).
- `config/plugins/systemStreams` `throwIfNotUnique` also refuses an unprefixed id already seen,
  and uses the `Map` API (a custom id such as `has` or `constructor` no longer reads a `Map`
  member). Tests: api-server `[SDB1]`, `[SDB2]`.
- Users repository `insertOne`: an indexed field's default is read through
  `accountStreams.toStreamId(key)`, custom (`:system:`) fields included. Test: business `[URD1]`.
- `previews-server` event-previews route and api-server `POST /reg/records`: every step that may
  throw runs inside the handler's `try` (`req.context` read, body destructuring and record
  validation); `/reg/records` refuses a non-object body with `400`. Tests: previews-server
  `[EPG1]`, api-server `[RR09]`.
- Test harness: `reg-2core` passes `childStorageEngineEnv()` to the child cores, which report
  their base engine in the ready message (`[2C00]`), so the multi-core suite runs on SQLite under
  `test-sqlite`; `[SO2E]` asserts the exact set of visible events (an empty answer passed).

## Tests: delegation scenarios independent of test order; login failures name their cause

- `components/api-server/test/delegation-detach.test.js` (`[DDET]`) and `delegation-create.test.js`
  (`[DCRE]`): each scenario step (create, token, genuine login, detach) runs once, from whichever test
  needs it first, so a filtered run (`--grep`) no longer fails on a test whose prerequisite was
  filtered out (`[DDET-06]`, `[DCRE-04]`).
- `test-helpers` `request.login`: a refused login reports the server's error id and message.

## CI: actions on Node 24, build-only image check on a manual run

- `.github/workflows/ci.yml`: `actions/upload-artifact@v6`, `actions/download-artifact@v7`,
  `docker/setup-buildx-action@v4`, `docker/setup-qemu-action@v4`,
  `actions/attest-build-provenance@v3` (wraps `actions/attest` v3) and `anchore/scan-action@v7`: the
  first majors that run on Node 24 (GitHub is retiring Node 20 for actions).
- `workflow_dispatch` trigger and two jobs that run only then: `docker-build-check` builds the
  stock image natively on amd64 and arm64 (loaded, not pushed), checks that the native modules load
  and hands a marker artifact to `docker-check`, which builds the encryption-at-rest variant for
  both architectures (arm64 under QEMU) from the published base, without pushing. No registry login,
  signature or attestation. Run it after changing the image actions or the Dockerfiles, before a tag
  (the tag jobs are the only other place the docker and artifact actions run; `scan-action` runs in
  `sbom` on every push).

## Platform: one shared initialisation, peer core URLs refreshed; quieter boot

- `platform/src/Platform.ts` `init()`: every `getPlatform()` call lands in it. The first call
  initialises; concurrent and later calls share the same promise (before, a concurrent caller got a
  half-initialised platform back, and every later call logged "Platform already initialized,
  skipping", 17 times on a dev boot plus once per request using it). A failed initialisation is
  retried on the next call instead of leaving a platform marked initialised.
- Multi-core: `startCoreUrlRefresh()` re-reads the other cores' URLs every 30 s (the embedded DNS
  interval; unref'd timer, a failed read keeps the previous URLs, `stopCoreUrlRefresh()`), so a
  running core learns the explicit `core.url` of a core that joined or moved after it booted;
  before, until its own restart it answered `/reg/cores` with the derived or the old URL.
- `boiler`: an `extraConfigs` entry whose `urlFromKey` is unset (`serviceInfoUrl` when `service.*`
  is in YAML) is skipped at debug level instead of warning "Null or Undefined Url"; a
  `getConfigUnsafe(true)` pre-init read (the documented integrity capture) logs at debug instead of
  "Warning! config loaded before being fully initialized".
- Tests: `components/platform/test/unit/Platform-init-refresh.test.js` `[PINI-01/02]`, `[PCUR-01/02]`.

## Server-written events: tracking properties stamped in the mall; backfill tool

- `components/mall/src/MallUserEvents.ts` `prepareForStore` fills missing `created` /
  `modified` (now; `modified` defaults to `created`) and `createdBy` / `modifiedBy` (`system`,
  the datastore `SystemAccessId`; `modifiedBy` defaults to `createdBy`) before the integrity hash;
  raw fixture loads (`doNotOverrideIntegrity`) are left as given.
- Server-side update sites set `modified` (write time) and `modifiedBy: 'system'` on the object
  handed to the mall: CMC retry queue (three transitions), invite state, dispatch status stamps,
  scope-request stamp and trigger outcome, incoming-revoke enrichment, consent withdrawal
  (`modifiedBy` only, `modified` was already set); delegation `mergeEventContent` (`modified`
  defaults to the write time); shared-secret transitions. New constants `SYSTEM_ACCESS_ID` in
  the CMC and delegation constants modules. The two scrub tools, the HF duration repair (which
  refreshes `modified` and keeps `modifiedBy`) and the backup restore keep the authors they read,
  as before.
- `streams.delete` stamps the events it moves (`updateMany` `fieldsToSet` from
  `context.updateTrackingProperties`) or trims, with the deleting access.
- New local-store methods `_getUnstampedPage` (keyset on the id; head rows, not deleted, any
  tracking column NULL) and `_countUnstampedVersionRows`, on PostgreSQL and SQLite
  (`UserDatabase.getUnstampedPage` / `countUnstampedVersionRows`), backing
  `bin/events-stamp-backfill.js` (`--dry-run`, `--user`, `--page-size`, `--config`; writes through
  the mall with `skipVersioning`, which recomputes the integrity).
- Tests: mall `[MSTP1]`..`[MSTP4]`; api-server `[SWS1]`..`[SWS6]` (CMC inbox copy and
  scope-update record, e-mail record, `streams.delete` with and without merge, shared-secret
  consume), `[SWS7]` (a client cannot claim `'system'` as author) and `[SBF1]`..`[SBF3]` (the
  tool); CMC `[RQ17]`, `[IS12]`, `[CD33]`, `[HS48]`, `[CIR25]` (new) and one assertion added to
  `[DH16]`; delegation `[DSM03]`.
- `components/cmc/src/accessesUpdateHook.ts` resolves the local scope-update record's stream from
  the relationship's scope (`relationshipKey.scopeOfAccess` on the updated access, then on the
  previous one) and the anchor slug, falling back to the app root only when no scope resolves.
  Tests: CMC `[AU13]`..`[AU16]`; api-server `[CN24]`, `[SWS2]` now reads the resolved stream.

## Per-address failed-password budget

- New `business/src/auth/passwordIpThrottle.ts`: `passwordIpRefusal(ip, cfg)` (read-only, before
  the check) and `countPasswordIpFailure(ip, cfg)` (after a wrong password) on PlatformDB's
  access-state store, keys `password-fail-ip/<sha256 of the address bucket>/<window>/<n>`. Fixed
  windows aligned on `windowSeconds`; each failure claims its own row with
  `setAccessStateIfAbsent` (exact under concurrency, the claimed rows form a prefix, found by
  bisection), so the budget is spent when row `maxFailures - 1` exists. One warning is logged per
  address and window when it is spent, without the address. `clearPasswordIpThrottle(ips, cfg)`
  for tests.
- Wired into the four password checks, before the per-account reservation: `auth/login.ts`
  (`checkPassword`), `account.ts` (`verifyOldPassword`), `mfa.ts` (`checkStepUp`, which now takes
  the client address, and `mfa.recover`). The address is `context.source.ip`.
- `business/src/auth/passwordAttempts.ts`: `normalizePasswordAttempts(...).perIp`
  (`maxFailures` 30, `windowSeconds` 900; invalid values and a zero window keep the default).
- `middleware/src/clientIp.ts` `addressBucket(ip)` (IPv4 as is, IPv6 by /64), moved from
  `routes/reg/accessState.ts`, which now uses it (same bucket hashes as before).
- Every failed password check now costs one PlatformDB read before it and about five reads and one
  write after it; every password check costs that one read. A PlatformDB error skips the budget
  (fail open, one warning a minute at most): the per-account delay still applies, and a platform
  database outage does not stop sign-in. The `passwordThrottle` key of the private profile is
  server-managed like `mfa` / `mfaThrottle`: `profile.update` refuses it, `profile.get` never
  shows it.
- `config/test-config.yml` turns the budget off (every test request shares the loopback
  address); tests opt in. Tests: `credential-entry-dispatch.test.js` `[CEPI1]`..`[CEPI8]`.

## Account deletion: teardown of delegation and CMC relationships

- New `business/src/auth/deletionTeardown.ts`: `setDeletionTeardownStep(name, step)` /
  `runDeletionTeardownSteps(account, logger)`, steps keyed by name (a re-registration replaces),
  each failure logged and skipped. `auth.delete` runs them in the new `Deletion.runTeardownSteps`,
  right after `validateUserFilepaths`, before anything is erased.
- `api-server/src/methods/delegations.ts` registers the `delegation` step: for each mirror of the
  deleted account, a controlled account on this core gets `delegation.releaseRelationship`
  directly (awaited, nothing sent back to the deleted account); on another core, an active mirror
  posts `controlled-side/release` with its control access and an invite mirror posts
  `controlled-side/refuse-response` with its capability (both sent, not awaited). For each anchor,
  the delegate gets the detach notice (active) or the invite cancel (pending), awaited on this
  core only. New method `delegations.releaseControl` (declared in `audit/src/ApiMethods.ts`).
- `api-server/src/methods/accesses.ts` registers the `cmc` step: the account's
  `clientData.cmc.role === 'counterparty'` accesses go through the accesses-delete post-hook built
  without the mall (its bookkeeping writes the erased account's own events), fire and forget.
- `delegation/src/detach.ts`: the teardown body of `detachDelegate` moved to `teardownAnchor`;
  new `releaseRelationship(deps, { bUserId, bUsername, relId, delegateUsername, delegateUserId? })`
  checks the anchor's delegate (name, and id when both are known) and tears down with an empty
  keep list; `{ released: false }` when the anchor is gone.
- `delegation/src/model.ts`: `DelegateRef.userId?` (anchor only, never in a marker). Recorded at
  `requestAttach` on the same core, from `acceptAttach`'s claim otherwise (`delegate.userId` is
  now sent), and from `createAccount`'s payload. `handleAcceptResponse` refuses a different id and
  a `stale` anchor. `requestAttach` refuses while a `stale` anchor holds the name.
- `delegation/src/patMint.ts` `handleIssueToken`: new `expectDelegateUserId` param (same-core
  path) and optional `delegateGone` dep; when it answers true the anchor is flipped `stale` and
  nothing is issued. The api-server's `delegateGone` checks the name through the platform, and the
  id through the local users index when the account is on this core; lookup errors propagate.
- Tests: new `components/api-server/test/delegation-account-deletion.test.js` `[DADL01]`..
  `[DADL07]`; `cmc-handshake.test.js` `[CN82]`, `[CN83]`; delegation unit `[DREL1]`..`[DREL3]`,
  `[DPGN1]`..`[DPGN3]`, `[DAID1]`..`[DAID3]`.

## Email uniqueness rows: claimed at proof; unique-field writes claimed atomically

- `business/src/emails/operations.ts`: `addEmails` creates the pending entry without a platform
  row (it only checks with the new `container.isRowFreeFor` that no other account holds the
  address); `verifyToken(userId, token, username)` (new required `username`) claims the row with
  `container.reserveRow` before `markVerified` and returns `null` when another account holds it,
  leaving the entry pending. `removeEmails` is unchanged (its release is owner-guarded).
- `api-server/src/methods/account.ts`: `refuseUnprovedLegacyEmail` step in `account.update`,
  before `updateDataOnPlatform`: with `account.emailVerification.requireAtRegistration`, a new
  value of `email` must pass `emails/status.ts` `isAddressProved` for the caller.
- `platform/src/Platform.ts` `#applyOperations`: `create` and `update` of a unique field claim the
  value with `setUserUniqueFieldIfNotExists` (`#claimUniqueValue`; an own row counts as claimed,
  another owner throws `item-already-exists`) instead of a read followed by `setUserUniqueField`
  (`INSERT OR REPLACE`). `update` releases the previous value's row only after the claim, and not
  when the value is unchanged. `setUserUniqueField` stays for imports, the PII tools and the
  `/system` admin user update.
- `business/src/users/repository.ts` `insertOne`: a failure of the platform write runs
  `compensateFailedInsert` (it ran only for a local failure), which releases the rows the
  registration reserved and its `user-core/` claim.
- `platform/src/platformCheckIntegrity.ts`: the reverse email cross-check (container entry without
  a row) skips `pending` entries, which hold no row by design.
- New read-only operator tool `bin/emails-unproved-report.js` (`--values`, `--config`): per account
  on the core, the unproved container entries (pending, and verified with method `registration`,
  `legacy` or none; the legacy field for accounts without a container), whether each holds a
  platform row, and the account's email rows that match no entry. Counts and usernames by default.
  Pending entries created before this release still hold their row; the tool lists them, and
  removing the entry (`emails.remove`) releases it.
- Tests: new `components/platform/test/unit/Platform-unique-claims.test.js` `[PLUC1]`..`[PLUC5]`;
  `components/api-server/test/account-emails.test.js` `[EML22]` (rewritten), `[EML81]`..`[EML83]`,
  `[EML91]`; `components/api-server/test/registration-email-gate.test.js` `[EMCR13]`, `[EMCR14]`;
  `components/api-server/test/reg-multicore.test.js` `[MCUC8]`;
  `components/api-server/test/account-emails-migration.test.js` `[EMLM13]` (now on verified
  addresses), `[EMLM14]`; new `components/api-server/test/emails-unproved-report-cli.test.js`
  `[EURP1]`..`[EURP3]`.
- `business/src/users/repository.ts`: a registration that loses a same-name race leaves the
  winner's platform rows alone. When another account holds the name in the local index,
  `compensateFailedInsert` releases only the unique values of the attempt
  (`releaseAttemptUniqueValues`) instead of `platform.deleteUser` on the name (single-core recycles
  names, so both registrations could get that far), and keeps a value the holder has itself (a
  double-submitted registration); an insert refused by the uniqueness check releases the values
  its registration reserved the same way. Tests: api-server `[EML84]`..`[EML86]`.

## Credential methods on the generic dispatchers, batch bounds

- `business/src/MethodContext.ts`: `genericDispatch?: 'batch' | 'socket.io'`, set by
  `methods/utility.ts` (`callBatch`, for its inner calls; the outer value is restored) and
  `socket-io/Manager.ts` (`onMethodCall`); `resultArrayLimit?: number`, a per-call drain ceiling
  below the API-wide one, honoured by `API.call`.
- `methods/helpers/commonFunctions.ts` `refuseGenericDispatch`: first step of `auth.login`,
  `auth.register`, `auth.emailChallenge`, `auth.emailChallengeVerify`,
  `account.requestPasswordReset`, `account.resetPassword`, `account.verifyEmail`, `mfa.recover`,
  `sharedSecrets.retrieve`. A new method that takes credentials instead of a token must start
  with it.
- `schema/generalMethods.ts`: `callBatch` params `maxItems` `BATCH_MAX_CALLS` (1000, the lib-js
  chunk size). `methods/utility.ts`: `refuseNestedBatch`; a shared budget of
  `limits.batch.maxTotalItems` items across the inner calls (each drains at most what is left;
  over it the batch fails with `too-many-results`). `API.ts` exports
  `RESULT_TO_OBJECT_MAX_ARRAY_SIZE`.
- Tests: `components/api-server/test/credential-entry-dispatch.test.js` `[CEDB1]`..`[CEDB6]`;
  `components/api-server/test/socket-io-namespaces.test.js` `[SION5]`.

## Per-account password backoff

- `methods/helpers/accountAttemptThrottle.ts` `createAccountAttemptThrottle({ profileStorage,
  field, label, attemptNoun, logger })`: the per-account tally formerly inline in
  `methods/mfa.ts` (`reserve` before the check, `backoffError`, `clearIfAny`, `busyError`),
  parameterised by the private-profile field. `mfa.ts` uses it for `data.mfaThrottle` (unchanged
  behaviour and messages) and `data.passwordThrottle`; `auth/login.ts` (`checkPassword`) and
  `account.ts` (`verifyOldPassword`) for `data.passwordThrottle`.
- `business/src/auth/passwordAttempts.ts` `normalizePasswordAttempts`: `auth.passwordAttempts`
  defaults (5 free failures, 2 s doubling to 300 s, 900 s window); invalid values keep the
  default.
- Every sign-in now reads the private profile item once more and writes the tally (then clears it
  on success): one profile read and up to two profile writes per password check.
- Tests: `credential-entry-dispatch.test.js` `[CEPB1]`..`[CEPB6]`; `mfa.test.js` `[MSU11]`
  (now on step-up codes) and `[MSU14]`.

## Per-account cap on pending MFA login sessions

- `business/src/mfa/SessionStore.ts`: `create(profile, context, { userKey })` keeps a per-user
  list of pending sessions in cluster_kv (`mfa-session-user/<userId>`, outside the session
  namespace so it does not count toward `maxPending`), compare-and-set; past
  `maxPendingPerUser` the oldest live session is cleared before the new one is written. A session
  evicted by a concurrent login before it was written is cleared and the login answers `429`
  `too-many-attempts` (retry in 1 s).
- `business/src/mfa/index.ts` `normalizeSessions` returns `maxPendingPerUser`;
  `configCheck.ts` validates it. `auth/login.ts` passes the user id as `userKey`.
- Tests: `business/test/unit/mfa/SessionStore.test.js` `[MT11A]`..`[MT11D]`;
  `mfa-config.test.js` `[MNORM18]`; `mfa.test.js` `[MCPU1]`..`[MCPU3]`.

## Access requests: per-address budget, unopened lifetime

- `routes/reg/accessState.ts`: per-address lists under `access-request-ip/<hash>` (sha256 of the
  IPv4 address or the IPv6 /64, never the address itself), compare-and-set
  (`reserveIpPlace` / `releaseIpPlace`); the state records `ipRef` (never in a poll body). A
  terminal `update` and `remove` give the place back; `buildState(params, { unopenedTtlMs })`
  and `markOpened` (compare-and-set on the state read by the poll) implement the unopened
  lifetime. `clear()` (tests) also drops the per-address lists.
- `routes/reg/access.ts`: the address is `clientIp(req)` (`http.trustedProxies`).
- Tests: `reg-access.test.js` `[RAI1]`..`[RAI5]`, `[RAU1]`, `[RAU2]`.

## socket.io namespaces

- `socket-io/index.ts`: the socket.io server is built inside `setupSocketIO` (was at module
  load), with `cleanupEmptyChildNamespaces: true` and `maxHttpBufferSize` from
  `socketIO.maxMessageBytes`; the dynamic parent namespace is a function
  (`isUserNamespaceName`) instead of `/^\/.+$/`. `setupSocketIO` answers `{ io, manager }`.
- `socket-io/Manager.ts`: contexts are keyed by namespace name (they were keyed by username and
  bound to the first namespace seen, so `/alice` and `/alice/alice` open together shared one,
  and only the first got notifications), dropped when their last connection leaves, and rebound
  to the live namespace object.
- Tests: `socket-io-namespaces.test.js` `[SION1]`..`[SION4]`.

## PostgreSQL events read through a cursor

- `storages/engines/postgresql/src/dataStore/localUserEventsPG.ts`: `getStreamed` and
  `getDeletionsStreamed` stream through `DatabasePG.queryIterable` (batches of 1000). The
  readable owns a pooled client until it ends or is destroyed, so a slow reader now holds a
  client for the duration of its response (as the audit streams already did); a query error now
  surfaces as a stream error rather than at the `getStreamed` call.
- `schema/eventsMethods.ts`: `limit` / `skip` are integers from 0 to `EVENTS_GET_MAX_PAGING`
  (100000).
- Tests: `events-get-limits.test.js` `[EGLV]`, `[EGLC1]`, `[EGLC2]`.

## Series and reset requests of every name of an account

- `business/src/series/namespace.ts` `accountSeriesNamespaces(aliasIndex, userId, username)`:
  the series namespaces of the username and of each alias of the account.
- `business/src/auth/deletion.ts` `deleteHFData`: drops the namespaces of the canonical username
  (resolved by `validateUserExists`, whatever name addressed the deletion) and of every alias,
  read before `deleteUser` removes the alias index. Before, it dropped
  `seriesNamespace(params.username)`, the name as addressed.
- `hfs-server/src/metadata_cache.ts` `dropSeries` (the `events.delete` series notification): drops
  the measurement under every namespace of the account; a failure is logged instead of being an
  unhandled rejection.
- `business/src/users/repository.ts`: `changeUsername` destroys the reset requests of the former
  name after the index rename; `deleteOne` destroys those of the username and of every alias
  (`#destroyResetRequests`).
- Series engines: `dropMeasurement` on a namespace that does not exist is a no-op. SQLite no
  longer creates the namespace file and directory to drop nothing; InfluxDB ignores the
  `database not found` answer.
- Series stay keyed by username: a username change still leaves the earlier points under the
  former name, unreachable by the owner until the account is deleted. Moving them at rename time,
  or keying series by user id, needs a data migration and is not part of this change.
- **Existing data:** cores may hold series left by earlier deletions or username changes:
  namespaces that match no account, and namespaces reachable only through an alias (points
  written before a username change). Read-only check on a PostgreSQL series engine:

  ```sql
  -- namespaces held by no account
  SELECT s.user_id AS namespace, count(*) AS points, min(s.point_time) AS first_point
  FROM series_data s
  LEFT JOIN users_index u ON s.user_id = 'user.' || u.username
  LEFT JOIN alias_index a ON s.user_id = 'user.' || a.alias
  WHERE u.username IS NULL AND a.alias IS NULL
  GROUP BY 1 ORDER BY 2 DESC;

  -- namespaces reachable only through an alias
  SELECT s.user_id AS namespace, a.user_id AS owner_id, count(*) AS points
  FROM series_data s
  JOIN alias_index a ON s.user_id = 'user.' || a.alias
  GROUP BY 1, 2;
  ```

  On a SQLite series engine, list the `user.*` directories under the users base directory
  (`find <base> -maxdepth 4 -type d -name 'user.*'`) and compare each name with the users and
  alias index. Rows of the second query belong to a live account (its pre-change points) and are
  to be re-attached to it, not dropped.
- Tests: `components/api-server/test/deletion.test.js` `[DLNS]` `[DLN1]`..`[DLN4]`;
  `components/api-server/test/account-reset-lifecycle.test.js` `[RPLC12]`..`[RPLC14]`;
  `components/hfs-server/test/acceptance/store_data.test.js` `[SDRN]` `[SD4D]`;
  `storages/engines/sqlite/test/series.test.js` `[SQDM]`;
  `storages/engines/influxdb/test/conformance/InfluxConnection.test.js` `[IC10]`. All of them
  failed before the change, on PostgreSQL and SQLite (`[IC10]` not run: needs InfluxDB).

## Access permissions loaded once, published in one step

- `business/src/accesses/AccessLogic.ts`: `loadPermissions()` memoizes one load per object
  (`_permissionsLoad`, reset only when the load fails) and `_buildPermissionMaps()` fills the
  feature, stream and forced-stream maps in locals, then assigns them together with a fresh
  `_streamPermissionLevelCache`. Before, every expansion of a cached access reset the shared maps
  to `{}` and refilled them across awaits; a reader resumed meanwhile saw default-allow features
  and missing carve-outs, and a stream level computed then stayed memoized on the shared object.
  Concurrent loads also duplicated the forced-stream entries. `MethodContext.retrieveExpandedAccess`
  keeps calling it, now a no-op after the first load.
- Tests: new `components/business/test/unit/accesses-permissionsLoad.test.js` `[APLD1]`..`[APLD3]`;
  new `components/api-server/test/access-permissions-batched-socket.test.js` `[APBS1]`, `[APBS2]`
  (raw Engine.IO polling payloads batching a namespace handshake with calls; `[APBS2]` failed
  before on the SQLite engine, events were created in read-only streams).

## Access cache keyed by Map; reserved token names

- `cache/src/index.ts`: a user's cached accesses are kept in `Map`s (`tokens`, `ids`) instead of
  plain objects, so a token or access id named like an `Object.prototype` member is an ordinary
  key (no inherited hit, no prototype swap on insert).
- `api-server/src/methods/helpers/string.ts` `isReservedToken()` (reserved ids, `prototype` and
  the own property names of `Object.prototype`), used by `accesses.create` for a chosen token.
- `api-server/src/routes/events.ts` `retrieveAccessFromReadToken`: an `APIError` from the access
  lookup is passed on as is instead of being wrapped as an unexpected error.
- Tests: new `components/cache/test/unit/access-logic-keys.test.js` `[CAKY1]`, `[CAKY2]`; new
  `components/api-server/test/access-token-reserved-names.test.js` `[ATRN1]`..`[ATRN3]`.

## Previews tied to their source attachment

- `previews-server/src/routes/event-previews.ts`: the local copy `0.jpg` and every rendered size
  carry the `user.pryv.sourceAttachment` extended attribute (attachment id, size, integrity). A
  mismatch fetches the attachment again (written to a temp file, then renamed) and removes the
  rendered sizes; a rendered size is reused only when both the event's `modified` and the source
  match. An event without an attachment, of another type, deleted or unknown has its previews
  directory removed. Previews cached by an earlier version carry no source attribute and are
  rendered again once.
- `previews-server/src/cache.ts`: `Cache.SourceAttachmentXattrKey`.
- Tests: `components/previews-server/test/event-previews.test.js` `[PVRS1]`..`[PVRS3]`.

## Credentials out of the logs: access-request key, Basic-auth user

- `utils/src/redactUrl.ts`: also hides the `readToken`, `key` and `poll` query values, and the
  segment after `/access/` in the path (`/reg/access/<key>`, `/access/<key>` behind the register
  host; `/access/invitationtoken/...` is kept). Every caller benefits: request trace,
  `errorHandling.logError`, hosted-sites and worker ingress lines, admin-route warnings.
- `middleware/src/requestTrace.ts`: the format (now exported as `COMBINED_REDACTED`) prints `-`
  in place of morgan's `:remote-user`, which decoded a Basic-auth token on requests answered
  before `getAuth` (root index, wrong-core 421, misrouted paths, HFS / previews body-parser
  errors).
- `api-server/src/routes/reg/access.ts`: the hand-off fallback (`warn`) and consent-check failure
  (`error`) lines log `ref <first 8 hex of sha256(key)>` instead of the key.
- Tests: `components/middleware/test/unit/redactedLogs.test.js` `[RDL5]`..`[RDL7]`; new
  `components/api-server/test/log-redaction.test.js` `[RAL1]`..`[RAL4]` (logger capture over a
  poll / refuse cycle, the inline fallback, a failing consent check and Basic-auth requests);
  new `components/hfs-server/test/unit/request-trace.test.js` `[HFRT1]`.

## Unexpected errors: generic public message with a reference

- `errors/src/factory.ts` `unexpectedError(err)`: for an `Error` source the message is
  `Unexpected error (ref <random 8 hex>)` and the source stays `innerError`, which
  `errorHandling.logError` already logs (stack included) at `error` level on the line that carries
  the message, hence the reference. The explicit-message and string branches are unchanged. The
  audit record (`Audit.errorApiCall` stores `error.message`) gets the generic text.
- `hfs-server/src/middleware/errors.ts`: a non-API, non-parser error goes through
  `unexpectedError` (non-`Error` values are wrapped first) instead of `new APIError(err.toString())`,
  which used the message as the error id, answered it to the client and logged it at `info`
  without the stack.
- Tests: new `components/errors/test/unit/unexpectedError.test.js` `[UNX1]`..`[UNX4]` (first test
  directory of the `errors` component); new `components/hfs-server/test/unit/errors-middleware.test.js`
  `[HFE1]`, `[HFE2]`; new `components/api-server/test/unexpected-error-response.test.js` `[UNXR1]`
  (500 body, error log line and audit record of a failing `profile.get`).

## Async Express handlers: no escaping rejections

- Inventory of the async handlers mounted directly on the api-server, HFS and previews Express
  apps (outside the API method chain): all of them catch every await (try/catch ending in
  `next(err)` or an answer) or are wrapped (`oauth2` `guardRoute`, HFS `catchAndNext`). Two tails
  could still reject and were hardened:
  - `api-server/src/middleware/errors.ts`: the part after the audit call (log, error headers,
    `res.json`) runs in a try/catch; on failure it logs and answers a plain `500`
    `unexpected-error` (or destroys a response already started). Before, an error whose `data`
    could not be serialized left the request unanswered and the rejection ended the worker.
  - `hfs-server/src/web/controller.ts` `catchAndNext`: the catch no longer reads
    `err.constructor.name` unguarded (a rejection with `null` threw inside the catch) and never
    calls `next()` without an error (which fell through to a 404).
- Tests: `components/api-server/test/unexpected-error-response.test.js` `[ERMG1]`; new
  `components/hfs-server/test/unit/series-route-guard.test.js` `[HFGD1]` (each answers `500`,
  then serves the next request).

## Signed-state verification: byte-length comparison; OAuth2 route guard

- `oauth2/src/signedState.ts` `verifyState` and `sso/src/stateCookie.ts` `verifyStateCookie`
  build the two UTF-8 buffers first and compare their byte lengths before
  `crypto.timingSafeEqual`. The previous check compared string lengths (UTF-16 code units), so a
  MAC of 43 characters with a non-ASCII one reached `timingSafeEqual` with buffers of different
  lengths, which throws `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH`. In the oauth2 handlers the throw
  became an unhandled rejection (Express 4 ignores the promise a handler returns) and ended the
  worker; in the SSO callback it was caught and cost a redirect.
- `oauth2/src/routes.ts`: new exported `guardRoute(handler)` wraps the four async handlers mounted
  by `registerRoutes` (`/oauth2/authorize`, `/accept`, `/refuse`, `/token`). A rejection is logged
  through `logServerError` and answers `500` `{ error: 'server_error' }`, or ends the response when
  it was already started; the wrapped handler never rejects.
- Tests: `components/oauth2/test/signedState.test.js` `[OSS-T8]`, `[OSS-T9]`; `refuse.test.js`
  `[ORF-S4]`; `accept.test.js` `[OAC-S5]`; new `routes-guard.test.js` `[ORG-1]`..`[ORG-3]`;
  `components/sso/test/state-cookie.test.js` `[SSOSC12]`; `components/api-server/test/oauth2-e2e.test.js`
  `[OE29]` (in-process server keeps answering after the malformed state).

## Password hashing: one salt per hash

- `utils/src/encryption.ts`: the module-level `bcrypt.genSaltSync` result is gone; `hash` and
  `hashSync` pass the cost (`10`, or bcrypt's minimum `4` under `NODE_ENV=development`, the value
  the former `1` was clamped to) so bcrypt generates a salt per call. `compare` reads the salt
  from each stored hash, so existing hashes and the password-history check are unaffected. No
  rehash on login in this change.
- Tests: new `components/utils/test/encryption.test.js` `[ENCR1]`..`[ENCR5]`; new
  `components/api-server/test/password-hash-salt.test.js` `[PWSL1]`.

## Backup restore: no silent plaintext fallback

- `bin/backup.js`: `checkRestoreEncryption(args)` runs before storage init on `--restore`. With
  no `encryption.json` in the backup and a decryption secret supplied (`--decrypt-passphrase`,
  `--encrypt-passphrase`, `PRYV_BACKUP_PASSPHRASE`, `--private-key`) or `--require-encrypted`, it
  exits 1 with an error naming `--allow-plaintext`. New flags `--allow-plaintext` and
  `--require-encrypted` (mutually exclusive). A plaintext restore without any secret is unchanged.
  Frame binding (path AAD, final-frame flag) and a signed manifest are not part of this change.
- Tests: new `components/api-server/test/backup-restore-encryption-cli.test.js` `[BKRE1]`..`[BKRE7]`.

## Multipart uploads: parser limits and temp-file removal

- `middleware/uploads.ts`: `buildUploadLimits` gives multer `fields: 1`, `files` from the new
  `uploads.maxFiles` setting (default 10, `config/default-config.yml`), `parts = files + fields`,
  and `fileSize` / `fieldSize` from `uploads.maxSizeMb`, defaulting to 50 MB when the setting is
  absent or invalid (before, no limit at all was passed then). Count overruns
  (`LIMIT_FIELD_COUNT`, `LIMIT_FILE_COUNT`, `LIMIT_PART_COUNT`) map to the existing `400`
  `invalid-request-structure` branch.
- `expressApp.ts` (via the exported `effectiveMaxSizeMb`) and `hfs-server/src/server.ts` give
  `express.json` the same 50 MB default: an absent `uploads.maxSizeMb` produced the limit string
  `undefinedmb`, which `express.json` rejects, so the worker did not start.
- `hasFileUpload` captures the paths of `req.files` as soon as multer completes and deletes them
  on the response's `finish` / `close` (or at once when the response already ended), through the
  new `removeUploadedFile` in `methods/helpers/uploadedFiles.ts`: same containment check as
  `openUploadedFile` (resolved path directly in the temp directory, 32-hex name), ENOENT ignored.
  multer still removes the files itself when it aborts on an error.
- Tests: `components/api-server/test/attachments-multipart-limits.test.js` `[MPLM1]`..`[MPLM8]`,
  `[MPLD1]`; `test/unit/middleware/uploads.test.js` `[UP02A]`, `[UP02B]`;
  `attachments-size-limit.test.js` `[UPSZ4]` now oversizes the single JSON part (a second non-file
  part is refused by the count limit first).

## events.get: exclusions expanded with trashed streams

- `methods/helpers/streamsQueryUtils.ts`: the `not` part of a stream query is expanded with
  `{ includeTrashed: true }` (new optional argument of the expand callback, forwarded by
  `expandSet`); the `any` / `all` expansions keep the query's state. `eventsGetUtils.ts`
  `expandStreamInContext` honours the option, otherwise derives it from `state` as before. Before,
  a trashed excluded stream expanded to nothing with the default state and its NOT clause was
  dropped.
- Tests: `components/api-server/test/permissions-forcedStreams.test.js` `[TRX1]`..`[TRX5]`
  (`none` on a trashed stream and on a stream with a trashed descendant, `create-only` on a trashed
  stream; default state, `state=all`, `state=trashed`, with and without `streams`).

## streams.get: closed parameter schema, store derived from the stream id

- `schema/streamsMethods.ts`: `streams.get` params get `additionalProperties: false` and declare
  `auth` (query-string token). `methods/streams.ts`: `checkAuthorization`, `findAccessibleStreams`
  and `includeDeletionsIfRequested` read `parentId` only and always derive the store from its
  prefix; the `params.id`, `params.storeId` and `params.includeTrashed` branches are removed (an
  array `id` threw a 500).
- Tests: `components/api-server/test/streams.test.js` `[SGU1]`..`[SGU6]`; `streams-patternc.test.js`
  `[PG5F]` and `components/audit/test/acceptance/audit-store.test.js` `[7SGO]` moved off the `id`
  parameter.

## Platform KV: `listPlatformKvEntries`, access-index erasure in one read

- `PlatformDB.listPlatformKvEntries(prefix)`: keys and values under a prefix in one query (rqlite
  `keyValue`, PostgreSQL `platform_kv`; same prefix rules as `listPlatformKvKeys`, now checked by a
  shared `checkKvPrefix` in each engine). `Platform` passes it through; `PlatformIndexHandle`
  requires it.
- `platform/src/accessIndex.ts` `deleteAccessIndexForUser` / `tombstoneAccessIndexForUser` read the
  `access-index/` prefix once and filter in memory (`entriesOwnedBy`); unparseable or `null` rows
  are skipped. Before, one `getPlatformKv` per row: on an rqlite follower each default-level read
  is forwarded to the leader.
- `DBrqlite.query` JSDoc: the default `weak` level is served by the leader (only `none` reads
  node-local state).
- Tests: `components/platform/test/unit/accessIndex.test.js` `[ACCIDX-11]` (1000 rows, one read for
  delete and tombstone), conformance `[PLKV10]` / `[PLKV11]` on both engines.
- `oauth2/src/storage.ts`: `listRevokedClients` and `listRevokedDpopKeys` (loaded by the per-core
  revoked-clients and revoked-keys caches on every refresh), `pruneRevokedClients`, `pruneRevokedDpopKeys`,
  `listDpopKeysSeen` and `pruneDpopKeysSeen` read their prefix with `listPlatformKvEntries`
  instead of one `getPlatformKv` per row; parsing and the fail-closed handling of corrupt DPoP
  tombstones are unchanged. `bin/platform-pii-migrate.js` reads `access-index/` the same way and
  skips `null` rows. Test `components/oauth2/test/storage.test.js` `[RJKT01i]` (one read per
  scan); the oauth2 test fakes implement `listPlatformKvEntries`.

## events.get: internal plugin subtrees excluded from every local query

- `methods/helpers/eventsGetUtils.ts` `streamQueryAddForcedAndForbiddenStreams` adds the
  delegation and CMC internal roots to `not` for every local-store stream query and every token
  class. The root is pruned with its subtree from the `any` / `all` expansion and becomes a NOT
  clause. A grant on a stream
  inside the subtree (the CMC capability access on its offer stream) still reads it: the `not`
  expansion leaves out the ids named by `any`.
- Tests: `components/api-server/test/delegation-pat.test.js` `[DPAT-09]`..`[DPAT-14]` and
  `cmc-ns.test.js` `[CIP1]`..`[CIP7]` (personal, app and shared `*`-read tokens; single, array and
  JSON queries, the `!` form, batch; capability access still reads its offer).

## socket.io: the reply function is checked, handler rejections are caught

- `socket-io/Manager.ts`: the reply is the packet's third element only when it is a function
  (socketio-wildcard never passes one to the `'*'` listener), otherwise a no-op; the unreachable
  `invalid data` reply branch is removed. The `'*'` and `disconnect` listeners and the namespace
  `connect` listener (`socket-io/index.ts`) catch and log their promise's rejection. No
  process-level `unhandledRejection` handler is added.
- Tests: `components/api-server/test/sockets.test.js` `[SRA1]`..`[SRA4]` (42, null, {}, 'x' as
  the reply argument on an unknown method, `events.get`, `subscribe`, `getSubscriptions`; a
  following call must answer and the spawned server must still run).

## Embedded DNS server: number of values per stored record capped

- `components/dns-server/src/recordValidation.ts`: `validateDnsRecord` refuses more than
  `MAX_VALUES_PER_KEY` (32) values for `a`, `aaaa` or `txt`, and more than
  `MAX_VALUES_PER_SUBDOMAIN` (64) values in all; an oversized list yields one problem, the
  per-value checks are skipped for it. Test: `components/dns-server/test/record-validation.test.js`.

## Embedded DNS server: stored rows normalised, TXT split on bytes, boot check of dns.publicIp

- `recordValidation.ts` `normalizeStoredRecord` (lowercase subdomain and cname target, one trailing
  dot stripped) runs before validation in `DnsServer.refreshFromPlatform`; each row still refused is
  logged once per name and reason (`#refusedRows`). Tests `[DNP08]`, `[DNP09]`, `[DNNM1]`, `[DNNM2]`.
- `toCharacterStrings` splits TXT values on UTF-8 bytes into Buffers of at most 255 octets;
  `isEncodableAnswer` bounds every TXT element. Tests `[DNTX1]`..`[DNTX3]`.
- `wire.ts` `parseName`: the 255-octet name limit counts the terminating zero octet (`[DNW18]`).
- `bin/master.js`: on the first dns-active boot, a `dns.publicIp` that is not IPv4 stops the boot with
  a FATAL line (checked before writing the `core` record).

## Embedded DNS server: own sockets, RFC 1035 request validation, bounded resources

- `components/dns-server/src/DnsServer.ts` now owns its UDP (`dgram`) and TCP (`net`) listeners
  and uses dns2 to encode responses. Every request is classified on the raw buffer by
  `components/dns-server/src/wire.ts` (RFC 1035 checks): out-of-range sizes and responses (QR=1)
  are dropped; a non-QUERY opcode answers NOTIMP, a bad `qdcount` / `arcount` or unparsable
  question FORMERR (header-only), a class other than IN REFUSED; name parsing enforces the
  label, name and label-type limits.
- Responses are built by splicing the single validated question's raw bytes between the dns2-encoded
  header and sections. Encoding runs inside a try with a SERVFAIL fallback; a UDP answer over 512
  octets is sent truncated (TC=1, no records, no EDNS), a TCP answer is capped at 65535 with a
  SERVFAIL fallback, and QTYPE ANY returns a single RRset (RFC 8482). Each request handler and send
  is guarded; failures are coalesced into one rate-limited warning with the qname JSON-escaped.
- TCP reads exactly one length-prefixed message per connection (the socket is destroyed when the
  length is below the header size, above the 16-bit ceiling, or extra bytes follow), answers once
  then ends, and carries an idle timeout plus an absolute per-connection deadline;
  `net.Server.maxConnections` comes from the new `dns.tcpMaxConnections` config key (default 64).
- `components/dns-server/src/recordValidation.ts` validates stored records (lowercase LDH +
  underscore subdomains; `a` IPv4, `aaaa` IPv6, `cname` host name, `txt` strings up to 2048 bytes
  split into 255-octet character-strings). Used by the `/reg/records` route (400 on an invalid
  record), `Platform.setDnsRecord` (throws), `bin/dns-records.js load` (validates every entry
  before writing), `updateStaticEntry`, and `refreshFromPlatform` (invalid stored rows skipped
  with a warning); each built record is re-checked at serve time and skipped if invalid. The static
  entries map is a `Map`, and `buildAAAA` expands the address to eight hex groups so dns2 encodes
  the `::ffff:a.b.c.d` form correctly.
- Tests: `components/dns-server/test/wire.test.js` (validation unit), `dns-robustness.test.js`
  (a forked child per invalid-request class, so a non-terminating parse is a timeout and a thrown
  error is the child exiting), and `components/api-server/test/reg-records.test.js` `[RR08]`.

## Attachments: upload descriptors on the method context

- `routes/events.ts`: the multipart routes put multer's `req.files` on
  `context.uploadedFiles` (typed on `MethodContext`) instead of the method params; the create
  route still drops a `files` key from a JSON body.
- `methods/events.ts`: `createEvent` / `updateEvent` delete `params.files`, read uploads from the
  context only and clear them after use. Every file is opened before anything is stored through
  `methods/helpers/uploadedFiles.ts`, which accepts only a regular file with a 32-hex name directly
  inside the upload temp directory (`os.tmpdir()`, where `middleware/uploads.ts` has multer write),
  opened without following symlinks; the stored `size` is the size on disk, the integrity is the
  one the upload storage computed.
- Schemas: `files` removed from the events.create params; the events.update params object is
  closed (`additionalProperties: false`).
- Tests `[EUPD]`, `[EUPC]`, `[SKUD]` (sockets.test.js), `[UPFC]` (unit).

## Account deletion: `audit.onUserDelete: keep` on the SQLite audit engine

- `business/src/auth/deletion.ts` `deleteAuditData`: under `keep`, when the audit storage is
  file-backed (`existingPathForUser`), closes this process's cached audit handle
  (`SqliteStorage.closeUser`, new) and wipes the user directory except the audit database and its
  `-wal` / `-shm` companions. The file is neither unlinked nor replaced, so handles other
  processes hold stay valid (the device + inode check keeps reusing them). Erase / pseudonymise
  and PostgreSQL audit are unchanged (whole directory removed).
- `storage/src/userLocalDirectory.ts` `deleteUserDirectory(userId, keep?)`: optional names of
  entries to retain; the directory is still removed when none of them exists, so no empty
  directory is left. Tests `[DKP1]`-`[DKP3]` (api-server, both engines), `[ULK1]`-`[ULK3]`.
  Closes the caveat noted under "operator setting `audit.onUserDelete`" below.

## Login: a login losing the personal-access creation race drops its session

- `methods/auth/login.ts`: when the personal access insert reports a duplicate (a concurrent login
  of the same app created it first), the login adopts that access's token as before and now
  destroys the session it had generated, which no access carries. Test `[SUBD5]`.

## Admin pre-registration: rows released on a refused or failed reservation

- `routes/system.ts` `POST /system/users/validate` records each unique-field row it writes (not a
  row the same username already held) and releases them with `Platform.releaseUserUniqueValue`
  (owner-guarded) when a later reservation is refused or throws, before giving the invitation token
  back. Tests `[LGV4]`, `[LGV5]` (the reservation of one field is stubbed to refuse or throw).
- The same route requires a username (`400` otherwise), refuses reserved names
  (`Platform.isUsernameReserved`, after `refreshHostedSiteNames`) and consumes a PlatformDB
  invitation token atomically once every check passed (`Platform.claimInvitationToken`: `claimed`,
  `not-consumable` when no check is configured or the token is a static config token, `invalid`),
  given back with `releaseInvitationToken` when a later reservation is refused or fails. Before,
  the token was checked but never consumed. Tests `[LGV1]`..`[LGV3]`.

## Login: cleanup of a login failing after its session was written

- `methods/auth/login.ts`: `openSession` records the session it generated
  (`context.generatedSessionToken`); when `mfaCheckIfActive` fails (the MFA session ended before
  the token was stashed), `endUnreleasedLogin` destroys that session if the login still holds its
  token (never a reused or adopted one) and clears the MFA session. The refusals of the MFA layer
  (session cap, SMS send limits, provider error, inactive method) already ran before any write and
  are unchanged. Test `[MLOR1]`.

## system.deactivateMfa: canonical username in the notice

- `methods/system.ts` resolves the account username from the user id
  (`getUsernameForUserId`) before `notifyMfaChange`. Test `[MAUD4]`.

## bin/access-scope-audit.js: existing audit stores only

- With a file-backed audit storage (SQLite, `existingPathForUser`), the tool wraps
  `audit.storage.forUser` so an account without an audit file gets an empty read-only view instead
  of a newly created database. Test `[ASAF]` (SQLite audit engine only).

## Removed `components/api-server/bin/migrate`

- The script required the missing `bin/_ts-register` shim and called
  `storageLayer.versions.migrateIfNeeded()`, which no longer exists; nothing referenced it.
  Schema migrations run from `bin/master.js` at boot or with `node bin/migrate.js`.

## Tests: `[CVSD3]` without `config.set`

- `[CVSD3]` passes a read-only view over the real config to `validate()`, as `[CVRT3]` does, so
  no explicit value is left above the test-injected scopes for the later tests of the process.

## Login routes: legacy `sso` cookie removed

- `components/api-server/src/routes/auth/login.ts` no longer mounts `cookie-parser` on
  `/<user>/auth/*` nor sets / clears the `sso` cookie; the `cookie-parser` dependency is dropped
  from the root `package.json`. The `/who-am-i` route keeps answering `410`. The login tests assert
  that neither login nor logout sends an `sso=` `Set-Cookie` header (`[2CV5]`, `[9WHP]`, `[6W5M]`).

## Accesses: inherited feature restrictions generalised

- `AccessLogic.inheritRestrictions` loops over `INHERITED_RESTRICTION_FEATURES`
  (`permissionSet.ts`, `secretSharing` and `webhooks`) instead of handling `secretSharing` alone;
  `canCreateSharedSecrets()` and the new `canUseWebhooks()` wrap one `_featureAllowed(name)`.
  `AccessLogic.can()` returns `true`, `false` or a refusal message, which
  `basicAccessAuthorizationCheck` uses as the `forbidden` message; it now also answers
  `webhooks.update` and `webhooks.test`, whose chains start with that check. Pure helper
  `isFeatureForbidden(permissions, feature)` in `permissionSet.ts`, used by the webhooks
  repository's `accessIsUsable`. Tests `[WHFP1]`..`[WHFPE]`, `[WCADF7]`, `[FPWH1]`.

## rqlite: Raft TLS required on a multi-core node

- `storages/engines/rqlite/src/rqliteProcess.ts`: `raftTlsProblem({ coreIp, tls, external,
  platformEngine })`, pure, returns the refusal message or null. `start()` throws it before creating
  the data dir or spawning rqlited; `bootWarnings()` keeps only the HTTP-bind warning.
  `config/plugins/config-validation.js` (`checkRaftTls`, at `storages:engines:rqlite:tls`) and
  `bin/check-config.js` (a problem, was a warning) call the same function, so the three share one
  rule. Tests `[RQTW3]`, `[RQTW4]`, `[RQTW5]`, `[RQRT]`, `[CVRT]`, `[CKRF]`.
- The refusal message tells a dns-active single-core node to set `dns.publicIp` instead of
  `core.ip` (its A record falls back to it).

## MFA config: no step-up switch

- `normalizeMfaConfig` no longer carries `stepUp` (the `StepUpCfg` type and `normalizeStepUp` are
  gone); `mfa.activate`, `mfa.confirm` and `mfa.deactivate` check the step-up unconditionally.
  `describeMfaConfig` warns, without refusing the boot, when `services.mfa.stepUp` is still set.
  Tests `[MNORM14]`, `[MCHK11]`, `[MSU12]`.

## boiler: `Config.get` returns copies and never writes into lower scopes

- nconf's merge assigned the lowest scope's nested objects by reference into the result and then
  merged the higher scopes into them, so reading an object key wrote, for example, an injected
  scope's values into the defaults, where they outlived that scope. `Config.get()` now resolves the
  scopes itself (`resolve()`, nconf's stop rule and merge, on copies); `has()` checks the scopes
  without merging; `getScopeAndValue()` returns a copy. The two MFA test workarounds this required
  are gone. Tests in `components/boiler/test/config.test.js`.

## Test harness: every suite and tool test honours the storage engine

- The hfs-server suite applies `STORAGE_ENGINE` like the other suites (it ran on PostgreSQL under
  `--sqlite`); `[HFSE1]` asserts the loaded base and series engines.
- `components/test-helpers/src/testStorageEngines.ts`: `applyTestStorageEngine()` and
  `childStorageEngineEnv()`; every test that spawns a `bin/` tool passes the parent's engines to the
  child.

## SQLite: cached handles follow the file on disk

- `storages/engines/sqlite/src/fileIdentity.ts`: `fileIdentity(path)` (device + inode). The series
  connection (`SeriesConnectionSQLite`), the per-user audit / events databases (`userSQLite/Storage`)
  and the per-user base storage file (`UserBaseStorageDb`) reuse a cached handle only while the path
  still points at the same file, and reopen it otherwise. Concurrent first opens share one handle;
  `deleteUser` unlinks the database and its `-wal` / `-shm` without opening it. Tests
  `stale-handle.test.js`, `series.test.js`.
- `auth.delete` runs `deleteAuditData` (the user directory wipe) after `deleteUser`, which reopened
  the per-user files.
- `AccessesSQLite` / `BaseStorageSQLite`: the uniqueness check and the insert run in one immediate
  transaction (`accesses-insert-unique.test.js`).

## Webhooks call path

- `business/src/webhooks/destination.ts`: URL rules (`MAX_URL_LENGTH` 2048, scheme, credentials),
  the address classification (IPv4 and IPv6 ranges, also in IPv4-mapped, NAT64 and 6to4 forms), the
  `webhooks.allowedPrivateHosts` allow-list (`describeWebhooksConfig`, used by the boot validator)
  and the call itself, on `node:http` / `node:https` with a checked `lookup` (the addresses the
  socket connects to are the ones checked), no redirect, `webhooks.requestTimeoutMs`, the answer
  body discarded. `Webhook.ts` sends through it (`postWebhook`) and logs a refused destination once,
  not on every retry. Tests `webhookDestination.test.js`, `Webhook.test.js` and `webhooks.test.js`.
- `schema/webhook.ts`: a dedicated create schema (`url`, `scopes`, `additionalProperties: false`).

## MFA internals

- `business/src/mfa/smsRequest.ts`: one-pass template rendering with per-context encoding, the
  `phone` / code patterns used by the API schema, and the challenge-verify success predicate.
- `business/src/mfa/smsSendLimits.ts`: `SmsSendLimiter` (per session, per user, per destination
  hash).
- `SessionStore`: `setSmsCode` (hashed code with its own lifetime), `takeEnrolSlot` /
  `claimEnrolSlot` / `giveBackEnrolSlot` (one pending enrolment per user, the slot claimed before
  the first challenge is sent), `addToContext`, the `maxPending` cap and an absolute expiry;
  `reserveAttempt` / `releaseAttempt` now rewrite within the remaining lifetime; `generateCode`
  uses `crypto.randomInt`.
- `Profile.enrolmentFingerprint` binds a login session to the enrolment it was opened against.
- `api-server/src/methods/helpers/mfaChange.ts`: `notifyMfaChange` (the `mfa-change` notice) and
  `auditMfaChange` (`mfa.recovered`, `mfa.deactivatedByAdmin` rows through `audit.eventForUser`).
- The MFA resolution in `auth.login` / `auth.ssoLogin`, and the opening of the pending MFA session
  with its challenge (`mfaOpenLoginSession`), run before the session and personal access are
  written; the issued token is stashed in that session last. The login and `mfa.challenge` no
  longer forward the client params to the method.
- `bin/master.js` boot warning on SMS enrolments without an active SMS method
  (`describeInactiveSmsEnrolments`, PostgreSQL `countSmsMfaEnrolments`).
- The bundled mail template set holds 20 rows (`mfa-change` added).

## Release CI: encryption-at-rest variant built for arm64 too

- `Dockerfile.encrypted` copies the payload from `pryvio/container-encrypted-volume:v0.1.2`, the first
  payload release published for both architectures.
- The tag-push `docker` job registers QEMU (`docker/setup-qemu-action`) and builds the variant with
  `platforms: linux/amd64,linux/arm64`. Only its `apt-get install` (cryptsetup, e2fsprogs,
  openssl, ca-certificates) runs emulated; the stock image stays built natively per architecture.

## Welcome mail verification link

- `business/src/emails/verifyLink.ts`: `buildVerifyLink` (moved from `account.ts`
  `deliverVerifyEmail`, same output) and `foundingVerifyLink(userId, username, email)` (mints and
  stamps a token on the founding container record when the verification mail is enabled and the
  address is not proved). `registration.sendWelcomeMail` resolves it in the background with the
  mail itself and sends the plain welcome mail if it fails. Tests [WELC] (API, Mandrill nock) and
  [WEL05] (template rendering).

## Boot validation: `platform.piiHmacKey` is required when PII is hashed

- **Operators:** a core whose `platform.piiMode` is `hashed` (the default since 2.0.0-rc.3) now
  refuses to start when `platform.piiHmacKey` is missing, empty or a `REPLACE` placeholder. Before,
  it started and then failed every registration (and any other PlatformDB PII operation) with
  `unexpected-error`. Configs made by the install wizard already carry the key; a hand-written
  config without it must add one (the same value on every core, see INSTALL.md "PlatformDB PII
  hashing (default since 2.0.0-rc.3)"; the minimal production config and the hand-written joiner
  config in SINGLE-TO-MULTIPLE.md now show it). A core that logs `piiMode=hashed requested but
  piiHmacKey is missing` today is the one affected. `platform.piiMode: cleartext` needs no key.
- **Operators:** with `NODE_ENV=production`, the pepper published for development and tests (in
  `config/development-config.yml` and the test harness) is refused like a placeholder secret;
  `bin/check-config.js` warns about it. `components/business/src/secretValues.ts` keeps the list of
  such public values; `platform:piiHmacKey` joins the validator's secret paths.
- `config/plugins/config-validation.js` `REQUIRED_WHEN` entry, gated like `Platform`'s own
  resolution (unset `piiMode` = cleartext), with a hint on how to generate the key;
  `bin/check-config.js` reports the same problem (resolving `piiMode` from the file, then the base
  layer, then the `hashed` default). CLI tools that do not run the boot validator keep Platform's
  deferred error.
- `config/development-config.yml` carries a public development key (the test harness value), so a
  stock `NODE_ENV=development` checkout can register users.
- Tests `[CVPK1]`-`[CVPK4]`, `[CKPK1]`-`[CKPK4]`, `[CVLY1]` extended; the check-config CLI tests'
  base config carries a key.

## Derived account events (`verification/email`)

- `storages/datastores/account`: `registerDerivedField(name, { baseField, type, provider })`
  registers a read-only event computed at read time from a base field's event and returned in the
  base field's stream, right after it. `AccountUserEvents.get` adds them only when the store query
  carries `includeDerived` (internal readers such as `getUserById` / `User`, `getOnePropertyValue`
  and `updateOne` map account events to fields by stream and must never see them) AND its `types`
  names their type (exactly or `class/*`: existing API readers of a stream keep getting one event
  per field); the account store's type filter also understands `class/*` now; `getOne`
  resolves a derived id directly; `getHistory` returns `[]`; `update` refuses it.
- The mall copies `includeDerived` through `getStoreQueryFromParams` (its store-query whitelist);
  `eventsGetUtils.findEventsFromStore` sets it on the account-store params only (`events.get`, so
  socket.io and batch calls too). The account event id rule in `convertEventFromStore` is now the
  first stream id's prefix + the field name (identical for real fields).
- `business/src/emails/status.ts`: `isAddressProved` (now used by the SSO email matching, same
  semantics) and `primaryVerification`; `registerVerificationEvent()` is called from the events
  methods' init. Tests [SIBS] (API) and [SIB2A] (adapter).

## Account events read their times from the field history

- `UserAccountStorage.getAccountFieldsWithMeta(userId)` (PostgreSQL: `DISTINCT ON (field)` with a
  `MIN(time)` window; SQLite: latest row per field with a `MIN(time)` subquery) returns each field's
  current value with its latest time, author and first time. `AccountUserEvents.get` builds events
  from it and `getOne` from `getAccountFieldHistory`, instead of stamping `timestamp.now()`.
  Conformance [ATM06]-[ATM07], adapter [ATM01]/[ATM02]/[ATM05], API [ATMS].
- The account datastore adapter test (`[ACDS]`) moved from `storages/datastores/account/test/` to
  `components/storage/test/unit/`: the storages workspace has no `test` folder, so the runner skipped
  it and it had never run. Its stale assertions (error ids, history semantics) were aligned with the
  current behaviour.

## Image build: native addons rebuilt one at a time

- The Dockerfile runs `npm rebuild --foreground-scripts`. Without it npm runs the implicit
  `node-gyp rebuild` of `unix-dgram` and `fs-xattr` in parallel; both copy the Node headers into the
  same `~/.cache/node-gyp/<version>/` file by file, and a compile read a half-written
  `uv/version.h` once (nan then picked the pre-libuv-1.0 callback: `invalid conversion … to
  'uv_async_cb'`), failing a tag build that passed on re-run. The build logs now show each native
  build.

## User data root persistence check

- `config-validation.js` `checkUserDataRootPersistence` (exported, tests [DRPC]): only when
  `PRYV_IMAGE_TAG` is set (baked into every image build) and `PRYV_EPHEMERAL_DATA_OK` is not `true`,
  and only when an engine writes under `storages.engines.sqlite.path` (sqlite base / audit / series,
  filesystem file store). It reads `/proc/self/mountinfo` (unreadable: skipped), takes the longest
  mount point covering the resolved path on a path-component boundary (octal escapes decoded, a
  later line wins at the same point) and refuses when that is `/` or a `tmpfs`.
- `production-config.yml` drops its `storages` block and the `${PRYV_LOGSDIR}` log path (now
  `var-pryv/logs/api-server.errors.log`); `.gitignore` drops the literal-directory guard for them.
  INSTALL.md documents the real layer order (`--config` replaces the `NODE_ENV` file).

## Node 24.18.1 in CI and the image

- Every CI job pins `node-version: '24.18.1'`, matching the re-pinned base image digest
  (`node:24.18.1-slim`). The Dockerfile runs `apt-get upgrade -y` in its first apt step and purges
  `curl` with the other build dependencies.

## Release CI: multi-arch image, built per architecture

- The tag-push `docker` job is split in two. `docker-build` runs once per architecture on a native
  runner (`ubuntu-22.04` for amd64, `ubuntu-24.04-arm` for arm64, no QEMU): the version assertions,
  a new check that the native addons (`better-sqlite3`, `sharp`) load, then a push by digest without a
  tag. `docker` joins the two digests into one manifest list (`docker buildx imagetools create`),
  tags it `<tag>` + `2.0.0-pre`, builds the encryption-at-rest variant (amd64 only: its payload image
  is amd64 only), and runs the SBOM, the keyless signature (`cosign sign --recursive`: the list and
  each platform image) and the provenance attestation against the list digest.
- `scripts/docker-entrypoint.sh` drops the server to `node` with util-linux `setpriv`
  (`--no-new-privs`, ambient `CAP_NET_BIND_SERVICE` only) after handing it the data directories:
  each root is resolved with `readlink -f`, then `find … -execdir chown -h`, so a link inside the data
  is changed, never followed, and no path is re-resolved from the root between the walk and the
  chown. The Dockerfile asserts `setpriv` is present and pre-owns `/app/data`, `/app/var-pryv`,
  `/etc/pryv/tls` and `/var/lib/pryv`.
- `TokenStore` running as root chowns the token file to the owner of its directory before the
  atomic rename.

## Placeholder secrets: one predicate

- `development-config.yml` ships `dev-only-admin-access-key` / `dev-only-files-read-token-secret`
  instead of `CHANGE_ME_WITH_SOMETHING`, which boot validation now treats as a placeholder (any
  `override me` / `change me` / `replace me` variant is). `tools/performance` defaults to the same
  admin key. `bin/bootstrap.js` refuses to ship a placeholder secret in a bundle with the same
  predicate as boot validation, and the API server's own `REPLACE_ME` check (which matched nothing) is
  removed: boot validation owns it.

## Coverage on c8; no more sprintf-js or vulnerable shell-quote in dev tooling

- Coverage moves from nyc to c8 (V8-native). nyc instrumented sources through its own require hook,
  which bypasses Node's TypeScript type stripping: `just test-cover <component>` failed on the first
  `.ts` file, and `.nycrc.json` only included `*.js`. `just test-cover`, `test-cover-all` and
  `test-cover-lcov` now use c8 (a dev dependency, no more on-demand `npx`) with one `.c8rc.json`
  covering `*.js` and `*.ts`; `test-cover-all` reuses `tools/coverage/run.sh` (PostgreSQL + SQLite).
  `.nycrc.json` and the MongoDB-era `scripts/coverage` are removed.
- `sprintf-js` (GHSA-hp3w-g68c-fv3c, no patched release) is gone from the dependency tree: it came
  through `argparse` 1.x, which `js-yaml` 3 (still used by `charlatan`) requires only for its command
  line tool; an override gives that `js-yaml` `argparse` 2. `shell-quote` (via `concurrently`) is
  refreshed to 1.12.0 (GHSA-pqg4-j6r4-53mv). All dev only; nothing in the image changes.

## Server writers on `updateWithMerge`

- Every server read-modify-write of an event row now goes through `mall.events.updateWithMerge`
  (the operation added for the client path): cmc `acceptWithdrawal`, `inviteState`, the three
  dispatch status stamps, `handleSystem` (`stampScopeRequest`, `persistTriggerOutcome`),
  `handleIncomingRevoke`; delegation `store.patchEventContent`, `updateAnchorContent`,
  `updateMirrorContent`; `emails/container.setContent`; hfs `metadata_updater.flush`; the file
  engines' `addAttachment` / `deleteAttachment` (on the store's own `updateWithMerge`, now part of
  the attachable store type). Pre-checks that decided "skip" after a read (already withdrawn,
  transition not allowed, duration not extended) run inside the merge on the stored row and return
  null. The dispatch stamps build `status` onto the STORED content (which never holds a
  credential) and scrub it again; a stamp other than `failed` drops a `failure` a previous attempt
  left on the row (a retry used to overwrite the row with its snapshot, which never carried one).
  `persistTriggerOutcome` writes only `applied`, `accessId`, `newPermissions`, no longer the
  hydrated copy whole. The in-memory copy keeps the usable values for the handler and the retry
  snapshot, as before. Left on `update`: the retry queue's internal rows (no client writer),
  `updateMany` and the stream merge/delete rewrites (bulk, in-transaction), the shared-secret
  compare-and-set.
- Mall `updateStreamedMany` passed the event object where `deleteAttachment` takes the event id
  (reached only with `fieldsToDelete: ['attachments']`, which no caller uses).
- Unit fakes: `fakeUpdateWithMerge` (cmc `_fake-assertions.cjs`, delegation `_fake-mall.cjs`),
  one `this`-based method per fake; `dispatch.test.js` keeps a store seeded with the dispatched
  event through two local shims.
- Tests: `[CN80]` `[CN81]` (withdrawal vs client edit / vs a second stamper), `[ESR20]` (dispatch
  stamps vs client edit), `[ESR21]` (attachment add/delete vs client edit), `[CD31]` `[CD32]`,
  `[IS10]` `[IS11]`, `[CIR24]`, `[DSM01]` `[DSM02]`.

## Event updates merge onto the stored row (`updateWithMerge`)

- New store operation `updateWithMerge(userId, eventId, merge, transaction, opts)`: a synchronous
  `merge(stored)` returns the row to write (or null for none). PostgreSQL runs it under
  `SELECT ... FOR UPDATE` in a transaction (versioning snapshots the locked row); SQLite in
  `UserDatabase.updateEventAtomic`, one `transaction().immediate()` that never yields, retried by
  `concurrentSafeWrite`. Mall `updateWithMerge` recomputes integrity on the merged row and falls
  back to `getOne` + `update` for stores without the operation (best effort, as before).
  `toStoreEvent` extracted from the mall's `update`; PG `buildSetClauses` shared by both writes.
- api-server: `events.update` writes `mergeOntoStored(stored, read, updated)`: the top-level fields
  the request changed against its read, plus the tracking properties, onto the stored row;
  `clientData` keys merged onto the stored map (`mergeClientDataMap`). Trash (outside shared
  secrets, which keep their compare-and-set) and attachment deletion stamp the stored row.
- cmc: `preserveServerOwnedContent(stored, event)` (pure, exported), used by the update hook and
  again at write time; `CMC_SERVER_OWNED_FIELDS` (`status`, `failure`) on every CMC type. The
  update hook also refuses content that is not an object on a CMC event (`[APB15]`): the published
  type schemas already do, this keeps the server-owned fields safe if a schema ever allows it.
- Tests: `[ESR1-6]` (stamp injected between the request's read and write), `[CN61]` (withdrawal
  stamped during an accept update), `[APB13]` `[APB14]`. The reverse direction (a server write
  built from a stale copy) is not covered by this change.

## SQLite busy retries on every per-user write; test spawners without self-dispatch

- `storages/engines/sqlite`: per-user connections run with `busy_timeout = 0` and retry
  `SQLITE_BUSY` through `concurrentSafeWrite.execute`; three writes skipped it and now go through
  it: `localUserStreamsSQLite.createDeleted` (deletion records, written by test fixtures: the
  intermittent `database is locked` in SQLite matrix runs), `clearCollection` (fixture clean-up,
  which also stopped swallowing every error: only a missing table is ignored), and the
  full-text-search setup in `UserDatabase.init` (two workers opening an account's events file
  for the first time at once). Test `[USBZ]` holds the write lock from a second connection.
  `usersLocalIndex` now awaits its retried writes in `init` and `deleteAll`: a busy table
  creation was retried detached while the next statement already used the table.
- `userAccountStorage` (SQLite account file: passwords, account fields, data-store key-values)
  joins the same model: it relied on better-sqlite3's default 5 s busy wait, which blocks the
  whole event loop while another process writes the account. Every write now retries through
  `execute`; two concurrent opens of the same account keep one connection. Tests `[UASB1]`
  (writes wait for a held lock) and `[UASB2]` (the event loop keeps running meanwhile).
  Conformance `[UAK1]`: a key-value `set(key, null)` removes the key (the SQLite statement had a
  stray parenthesis).
- `test-helpers`: `portAllocator.childPortSettings` + `deadEndPort`. `DynamicInstanceManager`
  (options `listenKey`, `workerPorts`) and `TestServerContext` (`listenKey`) give the spawned
  server's own port only to the key it listens on; an api-server child's `hfsPort` /
  `previewsPort` point at an explicit stub or at a port this process holds that drops every
  connection, never at itself. `[PVW1]` uses a stub previews worker; `[PVW3]` checks a test
  instance no longer answers its own preview URLs.
- `[RG2C]`: the registration the later tests depend on runs in a `before` hook, so a `--grep`
  that selects them without `[2C10]` no longer fails.

## INSTALL: the rqlite 10 snapshot-store check without the `sqlite3` client

- "Upgrading the bundled rqlite (9.x to 10.x)" required the `sqlite3` client on the host for the
  content comparison, which hosts such as Dokku production machines often lack. The section now
  gives the same check run with Node's built-in `node:sqlite` inside the core's own image
  (`docker run --rm -i` with the rqlite data directory mounted read-only): each file opened
  `mode=ro&immutable=1`, `integrity_check`, the `keyValue` row count with and without the index,
  and the schema and rows of `db.sqlite` against the newest snapshot.

## In-process dispatchers share one proxy core; previews dispatcher

- `components/api-server/src/workerIngress.ts` (`buildWorkerProxy`, `redactUrl`): the proxy core
  (abort, stall, idle-timeout and error handling, trusted-proxy header rewrite) now shared by
  `hfsIngress.ts` (unchanged behaviour) and the new `previewsIngress.ts` (`previewsTarget`,
  `buildPreviewsIngress`). `server.ts` chains hosted sites, HFS, previews (only when
  `cluster.previewsWorker` is not false), then express. Uses the default `node:http` import: a
  namespace import kept a test interceptor's wrapped `http.request` in the test process.
- `components/platform/src/Platform.ts`: route-segment usernames reserved (`ROUTE_SEGMENT_NAMES`).
- `components/utils/src/redactUrl.ts` shared by the proxy core, `middleware/src/requestTrace.ts`
  (morgan `combined` with a `:redacted-url` token) and `errors/src/errorHandling.ts` (`logError`).
  `check_username` consults `Platform.isUsernameReserved`. The previews dispatcher is built on the
  same `cluster.previewsWorker` reading as `bin/master.js` (`?? true`).
- Tests: `[PVI]` matcher + dispatch (incl. redaction, 502, 504), `[PVE2]` end to end through the
  real previews worker, `[PVW1]` the dispatcher wired into an api-server instance, `[PLH6]`
  reserved names, `[RCK1]` check_username, `[RDLG]` redacted request and error logs.

## Client address resolution shared by every consumer

- `components/middleware/src/clientIp.ts` (`proxy-addr` 2.0.7, now a declared dependency; it was
  already installed through express): `configureTrustedProxies`, `clientIp`, `trustedProxyFn`,
  `checkTrustedProxiesConfig`. Used by `initContext`, `setMinimalMethodContext`, socket.io, the HFS
  dispatcher (`hfsIngress.ts` rewrites `X-Forwarded-For`), the HFS worker (`requestClientIp`) and
  `oauth2/src/externalUri.ts`; the API, HFS and previews express apps set `trust proxy` to the same
  function, so `req.ip` / `req.protocol` agree. Config validation (`checkTrustedProxies`, plus a
  warning when loopback is left out while HFS workers run) and the offline `bin/check-config.js`
  mirror; install wizard template and appendix.
- socket.io reads the peer from the handshake (`socket.handshake.address`, recorded by engine.io
  at connect time), not from the handshake request's socket, which may be closed by the time a
  call is audited. The HFS dispatcher also drops `X-Forwarded-Host` / `X-Forwarded-Proto` from an
  untrusted peer. Express's `trust proxy` defers to the current list (`expressTrustProxy`).
- nginx sample and INSTALL set `X-Forwarded-Host $http_host` next to `X-Forwarded-For`: a
  trusted proxy that passes a client's own `X-Forwarded-Host` through would let it pick the DPoP
  host.
- Previews worker: the username-in-host rewrite is decided like the API server and the HFS
  worker (`usernameSubdomains.ts`); INSTALL no longer claims previews are routed in-process.
- `config/production-config.yml`: the leftover `storages.engines.mongodb` block is removed
  (MongoDB is no longer an engine).
- Tests: `[CLIP]` resolver, `[CVTP]` validation, `[ASIP]` audit source end to end, `[HF2X]` HFS
  dispatcher header, `[SKCI]` socket.io audit source, `[EXUR]` + `[DPN13]` DPoP URI; `[HFI2]`
  updated (an untrusted peer now wins).

## Let's Encrypt materialize tick: no error line while the platform DB leader restarts

- On a follower core, a certificate materialize tick that runs while the platform DB leader
  restarts got `rqlite query failed (503): leader not found` and logged it as
  `materialize tick error`. It is expected and healed by the next tick, so it is now logged as
  `materialize tick: platform DB leader unavailable (restarting?), retrying on the next tick`.
  Other tick failures are still logged as errors.

## `node-forge` declared

- The self-signed placeholder certificate (`components/business/src/acme/selfSignedPlaceholder.ts`)
  requires `node-forge` directly, but it was only installed as a dependency of `acme-client`. It is
  now declared in `package.json` (`^1.4.0`, the same copy `acme-client` uses, deduplicated). The
  runtime advisory on node-forge <= 1.4.0 stays allowlisted in `scripts/audit-prod-deps` until a
  fixed release exists; open-pryv.io only generates and signs with it, never verifies signatures.

## Previews cache clean-up no longer fails before the first preview

- **Fix: the nightly previews cache clean-up logged `Unhandled API error (Error): ENOENT ...
  scandir '<previewsDirPath>'`** on cores that had never generated a preview, because the previews
  folder is only created with the first preview. A missing previews folder now means nothing to
  clean (logged at debug level); any other error reading it still fails the clean-up. The
  in-progress flag is now also reset when a clean-up fails.

## INSTALL: the rqlite 10 snapshot-store check compares rows, not only bytes

- "Upgrading the bundled rqlite (9.x to 10.x)" asked for `db.sqlite` to be byte-identical to the newest
  snapshot. On a production leader the two differed in one page-header byte while holding exactly the
  same rows (most likely a row rewritten with the same value, which moves free space inside a page), so
  the strict check would have blocked a safe upgrade. Identical files still settle it; otherwise both
  files must pass `integrity_check` and hold the same schema and rows (commands in INSTALL.md, run on
  the host with the `sqlite3` client). An empty `<id>.data` file in a
  snapshot directory is now documented as normal (rqlite 9 writes one when a snapshot found no change).
## Username-in-host decision shared by the API server and the HFS worker

- `components/business/src/usernameSubdomains.ts`: `usernameInHost(config)` and
  `ignoredUsernameSubdomains(config)` (core id, reg/access/mfa, `dns.staticEntries`, hosted
  sites), used by `api-server/src/expressApp.ts` and the new `hfs-server/src/hostToPath.ts`. In
  username-in-host mode the HFS worker now also leaves the core's own and the reserved subdomains
  alone. Test `[HTP1]`.
- SQLite series engine: `dropDatabase` removes the WAL/SHM siblings and the empty namespace
  directory, and no longer creates the directory of a namespace it is asked to drop. Test `[SQ07]`.
- Benchmark tool (`tools/performance/`): storage sizes measure PostgreSQL, rqlite, SQLite and
  InfluxDB under `var-pryv/`; the README runs everything from the repository.
- Docs: nginx sample names `letsEncrypt.tlsDir`; the HFS Host note explains both URL modes.

## Backups now carry HF series data; cross-engine backup round trip

- **Fix: `bin/backup.js` backups contained no HF series data, on every engine, without any
  warning.** HFS stores a user's points under the series namespace `user.<username>`, while backup
  exported, restore imported and restore-with-overwrite dropped under the bare user id. The
  namespace now comes from one helper (`components/business/src/series/namespace.ts`) used by
  backup, restore, account deletion and HFS. Backups taken before this fix carry no series: take a
  new backup after upgrading.
- **Fix: series backed up on InfluxDB could not be restored.** The InfluxDB engine exported each
  point's `time` as a date object (an ISO string once written to the backup), which its own
  import refused. It now exports milliseconds of delta time like the PostgreSQL and SQLite
  engines and imports that value exactly (nanosecond precision is bounded by the shared
  millisecond format, as on the other engines), so series move between any two series engines.
- **Fix: the backup manifest's `coreVersion` read `1.9.3`** (an internal package's version) on
  every v2 core. It now reports the same version as `service/info`.
- New `just test-backup-roundtrip` (`tools/backup-roundtrip/`): seeds a user with events, streams,
  accesses, profile, a webhook, an attachment and HF series, then backs up and restores
  PG -> SQLite -> PG -> SQLite and compares the four bundles on counts and content. It found both
  series bugs above.
- New `just test-pg-influx` / `just test-sqlite-influx`: the test matrices with InfluxDB as the
  series engine (`storages__series__engine` is now honoured by the test helpers).
- Tests: `[BKSR]` (series through backup and restore, on all four engine pairings), `[BKVR]`
  (manifest version).

## rqlite 10.5.1

- `Dockerfile`: `RQLITE_VERSION` 10.5.1 with the per-arch sha256 of the release tarballs
  (amd64 `f0ebf593…49b0d`, arm64 `e0a05fa2…49a76`).
- `storages/engines/rqlite/scripts/setup`: pins 10.5.1 (CI and fresh Linux setups download it;
  macOS still links Homebrew's `rqlite`). An existing `bin-ext/rqlited` of another version is kept
  and reported with a warning, since moving a data directory to rqlite 10 is one way.
- `storages/engines/rqlite/scripts/start`: creates `var-pryv/` when it is missing (a fresh checkout
  that never ran setup resolved every path under `/`).
- `just clean-test-data` also removes rqlite 10's `wal-staging/` directory.
- Verified with rqlite 10.5.1: the rqlite engine suite (platform DB conformance, read levels,
  rqliteProcess including mTLS) and the two-core tests. Flags passed by `rqliteProcess.buildArgs`,
  `level=none|weak|strong`, `/readyz`, `/status` (`os.pid`, `store.raft.applied_index`),
  `/nodes?nonvoters`, `/remove`, `/db/backup` and `/db/load` are unchanged between 9.4.5 and 10.5.1.
  New in 10.x and not used: a web console under `/console` on the HTTP API (the HTTP API was
  already unauthenticated: keep it unreachable from outside the cluster).
- Forwarded writes after a leader restart: rqlite 9.4.5's cluster client forwarded an execute with
  no retry (`retries=0`), so a pooled connection to the restarted leader failed the request with
  `read protobuf length: EOF`; 10.x makes a last attempt on a forced new connection. Reproduced
  with a voter leader and a non-voter follower (leader SIGTERM + restart, then one write through
  the follower): 9.4.5 failed every time, 10.5.1 never, nor a 9.4.5 leader with a 10.5.1 follower
  (the rolling-upgrade window). No core-side retry: some platform writes (`DELETE … RETURNING`,
  conditional upserts) are not safe to replay.

## Comments and test titles: internal tracker ids removed

- Comments and test titles no longer carry internal bug-tracker ids. No behaviour change.

## Master shutdown waits for rqlited; periodic platform integrity check

A follower's platform DB was found with table and index pages from two points in time. Cause:
the master exited as soon as its last worker was gone, while rqlited was still taking its
snapshot-on-close, and rqlited's stdout / stderr were pipes read by the master, so its next log
line after the master exited killed it with SIGPIPE (reproduced). rqlite v9 is not crash-safe at
that point: the snapshot store lost a WAL segment, and a later restore at boot copied stale pages
into the live database.

- `bin/master.js`: the shutdown sequence moves to `components/business/src/masterShutdown.ts`.
  SIGTERM the workers and stop the master's services (bounded at 2 s: the DNS server's close
  waits for open TCP connections), wait for the workers (5 s, then SIGKILL),
  then stop rqlited and wait for it to exit, then `process.exit(0)`. The cluster `exit` handler
  no longer exits the master on its own when the last worker is gone. An overall deadline of 28 s
  forces `exit(1)` if a step hangs (fits a 30 s supervisor stop timeout). Liveness is judged by
  the worker state, since a worker leaves `cluster.workers` on exit and disconnect, in either
  order.
- `rqliteProcess.ts`: rqlited's stdout / stderr are no longer pipes read by the master. It
  inherits the master's stdout / stderr (lines keep their rqlite prefixes, without the former
  `[rqlite]` tag, and no longer go through the master's logger), or appends to
  `storages.engines.rqlite.logFile` when set. Readiness was already polled over HTTP.
- `rqliteProcess.stop()`: SIGKILL fallback raised from 5 s to 20 s, logged as an error ("rqlited
  did not stop within 20.0s, killed: its snapshot may be incomplete"); the timer is cleared once
  rqlited exits.
- Periodic platform DB integrity check: the master re-runs the boot check
  (`checkStoreIntegrity()`, this node's copy) every `storages.platform.integrityCheckIntervalMs`
  (default 1 h, 0 disables; `storages/interfaces/platformStorage/integrityMonitor.ts`). ERROR at
  every failed check, INFO once when it passes again, WARN when the check cannot run; checks never
  overlap; the timer is unref'd and stopped at shutdown.
- Tests: `[MSHD]` shutdown order (rqlited awaited before exit, a worker exit does not exit the
  master, worker kill fallback, overall deadline), `[RQOU]` rqlited finishes its close after the
  parent exits (fails with parent-read pipes), log file output, `stop()` waits and kills loudly,
  `[PIMO]` periodic check scheduling and logging.

## Docs: storage-engine facts in AGENTS, INSTALL, SINGLE-TO-MULTIPLE

- AGENTS.md: the SQLite engine lists `seriesStorage` (per its manifest); the config sample shows
  the real default `series: postgresql` (was `influxdb`) and the alternatives per storage type.
- INSTALL.md: the config sample no longer calls rqlite the only platform value (PostgreSQL is
  valid for single-core dnsLess), lists SQLite for series and PostgreSQL for audit.
- SINGLE-TO-MULTIPLE.md: rqlite is the default, not the only platform engine; a deployment on
  `platform: postgresql` migrates its platform data back with `bin/migrate-platform.js` before
  going multi-core; the joining core's base storage may be PostgreSQL or SQLite.

## Platform DB integrity check

- `PlatformDB` gains `checkStoreIntegrity()` (read-only), returning `{ ok, structural, duplicateKeys }`,
  and the module exports `describePlatformIntegrity(report)` for the log and CLI lines.
- rqlite: `PRAGMA integrity_check` plus `SELECT key, COUNT(*) … FROM keyValue NOT INDEXED GROUP BY
  key HAVING COUNT(*) > 1`, both at `level=none` so each node reports its own SQLite file. The
  `NOT INDEXED` scan matters: through a corrupted primary-key index a plain `GROUP BY` sees no
  duplicate, and point lookups return the stale row (reproduced on a fabricated corrupted file).
  An empty answer to the PRAGMA (rqlite did not run it) rejects as "not checked" rather than
  reporting a corruption. Named `checkStoreIntegrity()` to keep it apart from
  `Platform.checkIntegrity()` (user-mapping consistency, `system.checkPlatformIntegrity`).
- PostgreSQL: the same duplicate scan in a transaction with index, index-only and bitmap scans
  disabled; `structural` is null (no cheap built-in check without amcheck).
- `bin/master.js` runs it once right after the storages barrel init, before migrations write;
  a failure is logged as an error, an exception as a warning, the boot always continues.
- Tests: `[PLIC01]`/`[PLIC02]` in the PlatformDB conformance suite (both engines), `[PIDS01]`-
  `[PIDS04]` for the describer.

## PostgreSQL dev setup raises an older data dir's `max_connections`

`storages/engines/postgresql/scripts/setup` appended its dev settings block (with
`max_connections = 300`) only to a fresh `postgresql.conf`, so a data dir set up by an older
version kept a lower value (50) and full local test runs failed with `53300 too many clients`.
When the block already exists and the effective `max_connections` is lower than 300 (or unset),
the script now appends `max_connections = 300` (the last setting wins) and asks for a restart.
A higher value is left alone.

## Reviewed detach: internals; the CMC retry loop reads its queue again

- Delegation plugin `detachDelegate`: the keep list is checked against the relationship's
  `delegated-child` accesses before any write; the sweep re-reads them after the delegate token is
  deleted, so a grant minted while the token was being removed is still caught by its marker. A
  kept grant is updated through the mall with `clientData: { delegation: null }` only (the
  one-level merge removes the key and leaves `clientData.cmc` as stored); the decision is written
  on the grant's accept event (`clientData.cmc.acceptEventId`) through the new
  `store.patchEventContent` (versioned, `modified` stamped), best-effort (a missing event or a
  failed write is logged, the grant decision stands). Returns `keptConsentGrants` beside the two
  existing counts.
- CMC `handleAccept`: a grant reused from an earlier dispatch of the same accept is given its
  delegation marker with `clientData: { delegation }` only, no longer re-sending the stored
  `clientData` (a back-channel write in between would have been overwritten).
- CMC: `approvedByStampingHook.ts` is now `acceptServerOwnedFieldsHook.ts`
  (`createAcceptStampingHook`, `createAcceptPreserveHook`); the field list is
  `constants.ACCEPT_SERVER_OWNED_FIELDS`. Server writers of the accept event go through the mall
  and are not affected.
- Fix: the CMC retry loop (`cmc.retryLoop.enabled`, off by default) read its queue with a bare
  stream id, which the mall resolves to no store, so every pass threw and no retry was ever
  processed. It now queries `{ any: [':_cmc:_internal:retries'] }`. Covered end to end by
  `[DCH20]` (a delegate accept whose delivery fails once completes on the retry with its lineage);
  the retry unit tests' fake mall now refuses a bare stream id like the real one.
- Tests: `[DDK01-10]`, `[APB08-12]`, `[DCH20-24]`.

## Delegate consent: how the lineage reaches the CMC grant

Internals of the API change "A delegate may accept a consent for the account it manages".
- The delegation plugin exports `lineageOf(access)`: the `delegated-child` marker a grant made by
  a delegation-derived access carries (null otherwise); `createAccessCreateLineageHook` now uses
  it. The api-server injects it into the CMC plugin, which still imports nothing from the
  delegation plugin.
- `events.ts`: the delegation grant guard is fed `consent/scope-update-cmc` and
  `consent/request-cmc` only. New CMC hooks `createApprovedByStampingHook` (events.create, after
  the accept gate) and `createApprovedByPreserveHook` (events.update, after the prerequisites).
- `handleAccept`: lineage from `deps.triggerAccess` on live dispatch; on a retry, from the access
  named by the trigger's `createdBy`, which the retry snapshot now keeps
  (`content.originalCreatedBy`, restored on the re-dispatched trigger). A server-stamped
  `approvedBy` whose lineage cannot be resolved, or names another relationship, fails the accept.
  The relationship is checked before the mint (`relationshipExists`, wired to the anchor lookup)
  and after it (anchor plus the approving access with the same marker); a grant minted across a
  detach is deleted. A grant reused from an earlier dispatch of the same accept is given the
  marker. New non-retryable reason `cmc-handler-delegation-ended`. Both deps are wired for the
  retry loop too.
- Detach: the grants are deleted with the other `delegated-child` accesses (synchronous, the
  authoritative revocation), then the CMC grants among them (`clientData.cmc.role ===
  'counterparty'`) go to the new `notifyConsentGrantsRevoked` dep, which the api-server wires to
  the CMC `accesses.delete` post-hook (fire-and-forget). Writing a `consent/revoke-cmc` trigger
  through the method pipeline was not used: the dispatch middleware runs it fire-and-forget and
  `handleRevoke` deletes the grant only after its delivery attempts, so the grant would outlive
  the detach answer by up to the delivery retries. Returns `revokedConsentGrants` beside
  `revokedChildAccesses`.
`[DLO01-03]`, `[APB01-06]`, `[HAL01-08]`, `[RQC01]`, `[DDR01-03]`, `[DCH14]` (rewritten),
`[DCH15-19]`.

## Dependencies: runtime advisories cleared (nodemailer 10)

`npm audit` reported 8 high and 3 moderate advisories in runtime dependencies, all published
after the previous sweep: nodemailer (TLS `servername` reused across transports by a
process-global DNS cache, which can disclose SMTP credentials between tenants), axios, engine.io,
undici, brace-expansion, multer, moment and fast-uri. Non-major updates clear all but nodemailer;
the `overrides` pin moves from `^9.1.0` to `^10.0.13` (nodemailer 10's only breaking change is
Node.js 20 or newer). `npm audit`: 0 vulnerabilities, runtime and dev.

## Account app links point at `https://account.pryv.me`

The reference account app now has its own origin, served by the pryv.me platform itself. The
install wizard (`bin/init.js`) offers `https://account.pryv.me` as the default app-web-user-account
base URL, and the `bin/check-config.js` hint for a missing `access.defaultAuthUrl` and the cmc
IMPLEMENTERS-GUIDE example use it. The GitHub Pages build
(`https://pryv.github.io/app-web-user-account/`) stays online as a fallback demo.

## rqlited no longer outlives a master that exits early

When the master left through `process.exit()` before its normal shutdown (a failed boot check
after the spawn such as a hosted-sites refusal, the startup catch for anything that throws later
in the boot, or an uncaught exception), the rqlited child kept running on the data directory on
bare `node bin/master.js` starts (in a container the exit of PID 1 already takes it down). A
restarted master then found that orphan answering on the rqlite port, treated it as its own, and
a second rqlited could hold the same files, which rqlite (a single-writer store) does not
survive. `rqliteProcess.start()` now registers an exit hook that sends SIGTERM to a still-running
child. It also no longer trusts readiness alone: once `/readyz` answers, it reads `/status`
(`os.pid`) and fails with an explicit error unless the answering rqlited is the child it just
started, so an orphan or a hand-started rqlited on the same port is reported instead of silently
used (the child is terminated). Tests `[RQEX]`: a driver process exits right after the start and
the fake rqlited must be gone; a child that exits at once, or stays alive without binding, while
another process answers on the port makes `start()` reject.

## Hosted sites: dispatcher, shared validator, core-info advertisement

- `components/business/src/hostedSites.ts`: the one `hostedSites` validator
  (`describeHostedSites` never throws, `parseHostedSites` throws one error listing every
  problem, `hostedSiteNames` for the reservation), used by `config/plugins/config-validation.js`
  (boot refusal + http-upstream warning), `bin/check-config.js`, the platform, the DNS server
  and the api-server.
- `components/api-server/src/hostedSitesIngress.ts`: raw `http` dispatcher in front of the
  HFS one (`server.ts` chain `sites -> hfs -> express`), built on `send` for static files
  (plus a real-path containment check) and on `http(s).request` + `pipeline` for the proxy.
  `send` is now a declared dependency (root and api-server `package.json`; it was present
  only through express, same version 0.19.2).
- Boot checks (`checkStaticSiteFolders`, `checkHostedSitesAtBoot`) run in `bin/master.js`
  before the platform registration (folders first, without the database) and again in each
  api worker before it listens; `checkHostedSitesAtBoot` also refuses a site name equal to
  any core-info `id`, and the DNS server never treats a known core id as a site.
  `expressApp.ts` keeps site names out of `subdomainToPath`.
- `Platform`: `registerSelf()` writes `sites: [...]` into the core-info row when the core has
  sites; the platform-config snapshot gains `hostedSites.names` only when set (the hash of a
  platform without sites is unchanged); reserved-username checks consult this core's names
  plus every row's `sites`, re-read at registration and change-username
  (`refreshHostedSiteNames()`). `_setDependenciesForTests` takes an optional config.
- `DnsServer`: hosted-site branch after the reserved service names; advertised names are
  refreshed with the runtime records (start + every 30 s), the answer reads the core-info
  rows fresh.
- Tests: `[HSCF]` (business, validator), `[PLHS]` (platform, reservation and
  advertisement), `[HSTI]` (dispatcher, raw servers), `[HSBT]` (real `bin/server` with a
  site, and both boot refusals), `[DN7H]` (DNS), `[RG2C]` `[2C40]`-`[2C43]` (two cores; the
  child core accepts `HOSTED_SITES_JSON`).

## Embedded DNS server: header flags, SOA choke point, TCP listeners, fail-fast bind

`components/dns-server`: dns2's `createResponseFromRequest` returns the request object
itself, so the response echoed the request header (Z/AD/CD bits) and any records the query
carried. `#handleRequest` now resets them (`aa = 1`, `ra = 0`, `z = 0`, `tc = 0`, empty
answer and authority sections). After dispatch, a single choke point adds the apex SOA to
AUTHORITY for every in-zone NXDOMAIN or NODATA, TTL `min(defaultTTL, soa.minimum)`;
`start()` warns once when no apex SOA is configured. A platform-DB error answers SERVFAIL
(no SOA), so resolvers neither cache it as "name does not exist" nor stop at this
nameserver.
Out-of-zone queries answer REFUSED with `aa = 0`, and the zone test is exact
(`qname === domain || qname.endsWith('.' + domain)`).
The server no longer goes through dns2's `createServer().listen()`, which never rejects and,
with port 0, passes `{ port, address }` to `net.Server.listen` (which ignores `address`): it
binds dns2 UDP and TCP servers directly (plus UDP6 / IPv6-only TCP6 when `dns.ip6` is set),
racing each `listening` event against `error` so `start()` rejects on a bind failure and
releases the sockets already bound. Idle TCP connections are closed after 10 s.
`_getAddresses()` returns `{ udp, tcp, udp6?, tcp6? }`. Tests `[DN50]`-`[DN51]`,
`[DN60]`-`[DN65]`, `[DN70]` (raw UDP and TCP clients) and `[DNX1]`-`[DNX5]` (negative TTL,
missing SOA, IPv6 listeners, bind failure, idle timeout); `[DN06]` asserts an SOA query keeps
the SOA in ANSWER.

## SQLite: read-modify-write updates no longer lose concurrent writes

`findOneAndUpdate`, `updateMany` and `findAndUpdateIfNeeded` read a row and write it back.
With several API workers (separate processes) a write from another worker could land in
between and be overwritten, e.g. an `$inc` counter losing increments. They now run under
`BEGIN IMMEDIATE`, so the write lock spans the read and the write; a busy lock is retried
as before. Test `[PXP1]`: 4 processes x 60 increments lost 3 to 8 of 240 without it.

## cluster_kv: compare-and-set; MFA session attempts count under concurrency

`set()` accepts `ifEquals` (write only while the current value equals it, checked in the
same master-side step). The MFA session store records a failed attempt with it, so
parallel wrong codes on one pending session each count toward `perSession`.

## UserStorage conformance suite runs again

`storages/interfaces/baseStorage/conformance/UserStorage.test.js` was run by no suite. It
now runs on the profile collection for each engine (`[USCF]`), with its MongoDB-era
assumptions corrected (`getCollectionInfo` has no `indexes`; `importAll` takes what
`exportAll` produced, the backup round-trip), and gains the `[USUP]` update-path tests the
shared update-path contract refers to.

## Storage: `UserStorage.compareAndSetJson`, an atomic conditional update of JSON values

New method on every user-scoped collection (PostgreSQL and SQLite): the given JSON values
of ONE item are written only if every guard holds (`eq`, `lt` on a number, `absent`), in a
single statement, so two callers racing on the same guard cannot both pass, whichever
process they run in (PostgreSQL re-checks the WHERE after taking the row lock; SQLite runs
the statement under its write lock). Paths are validated before any SQL is built (2 to 6
segments of `[A-Za-z0-9_-]`, the first naming a JSON field), and each written path's
parent must already be an object, so `true` always means written. The MFA replay guard and the
per-account failure tally use it. Tests `[PCS1]`-`[PCS7]` (storage component, both
engines); a read-then-write variant of the same race lets 11 to 12 of 12 callers through
where this lets exactly one.

## bin/init.js: scripted installs (`--config-from`, `--non-interactive`, `--dry-run`, `--force`)

The install wizard can now run unattended. `--config-from=<file>` reads answers from a
YAML/JSON file keyed by answer key (e.g. `db.engine`, `publicurl`, `authui.url`), and
every key can also come from a `PRYV_INIT_<KEY>` env var (dots to underscores; a file
answer wins over the env). `--non-interactive` never prompts: an answer without a value
takes its default, and a required one with no value stops with an error naming the env
var to set. `--dry-run` prints every file the wizard would write without touching disk,
and `--force` overwrites an existing config and launcher scripts without asking. The
email-verification page URL prompt is scriptable as `auth.emailverificationpageurl`.
The answers file accepts dotted keys or nested mappings (case-insensitive). A scripted
value that is not a valid choice or yes/no stops the run (exit 2) instead of silently
taking the default, and file keys no prompt asked for are reported. Generated secrets
are not printed under `--dry-run` or `--non-interactive` (the output points at the
config file instead). Under `--dry-run` each prompt shows its env var name. `--help`
lists the options.

## events.get: forced and forbidden stream ids are merged without duplicates

When an access carries forced (or forbidden) stream ids and the caller's stream query
already names one of them, the merged query listed that id twice. The same happened with
the built-in exclusions (the wildcard-read exclusions and, for a non-personal token, the
account and emails roots were both added, so `:_emails:` appeared twice). Every merge now
appends only the ids not already present. Results are unchanged; the expanded query is
simply duplicate-free for the storage layer. Unit tests `[EGDU]`.
## HF series: the method context carries the real client ip

The HF series server built the method context that resolves the access with a literal
placeholder (`ip: 'TODO'`) as its source ip. Store, query and batch operations now pass the
requesting client's ip, taken the way the API server takes it (the `X-Forwarded-For` header
set by the front proxy, else the socket peer address); when no ip is known the field is
left out rather than filled with a placeholder. The series metadata cache key is unchanged.
No HF-series audit record is written today, so nothing recorded so far carries the
placeholder; this readies the context for when one is. Tests `[HFIP]`.
## SQLite account storage: backups keep the password history author

On the SQLite engine, a user-account export (backup) listed the password history without
`createdBy`, and restoring it inserted nothing into a `createdBy TEXT NOT NULL` column, so the
restore failed on any user with a password. The export now carries `createdBy`, and the import
accepts both spellings (`createdBy`, and PostgreSQL's `created_by`); an author missing from an
older export is stored as an empty string, the counterpart of PostgreSQL's NULL. Conformance
tests `[UAX1]` (round trip) and `[UAX2]` (legacy export) run on both engines.

`README-DBs.md` no longer claims that SQLite has no `seriesStorage` (it has had one, as a
per-user `series-<version>.sqlite` file), and its user-account-storage section points at the
engine implementations instead of a file that no longer exists.
## SQLite events store: the storage-infos count is awaited

The per-user database contract lets `countEvents` return a value or a promise, and
consumers must await it. The SQLite events store's storage-infos method did not, which is
harmless while the SQLite database answers synchronously but would report a pending
promise as the event count the moment it does not. The call is now awaited and the local
type admits both shapes, so dropping the `await` again is a type error. Tests `[SQSI]`.
## Embedded DNS: a CNAME answers every query type

A static or runtime DNS entry with a `cname`, and a core (or a username on a core) reached
by CNAME only, answered the CNAME for A, CNAME and ANY queries only. AAAA, TXT, CAA, MX or
HTTPS lookups on such a name got an empty NOERROR, so resolvers never followed the alias
(an IPv6 client, or a CA checking CAA, saw "no records"). Per RFC 1034 §3.6.2 the CNAME is
now returned for every query type, and an entry that has a `cname` no longer mixes other
record types for the same name. Tests `[DN13]`, `[DN14]`, `[DN25]`, `[DN38]`.

## test: the CA warm also trusts backloop's public certificate, so CI needs no secret

`scripts/backloop-ca-warm` now resolves the bundle from `certs/public/` in addition to
`certs/private/` and the legacy flat path. backloop 5.2.x caches the secret-gated and
the public, self-signed certificate material in separate directories; when no secret is
configured (CI, a fresh clone) it provisions only `public/`, which the warm did not look
in, so it exited non-zero, `NODE_EXTRA_CA_CERTS` was never set, and the lib-js
integration suite failed its first request on `self-signed certificate`. The earlier
work-around fed the test job a backloop secret; that is no longer needed and the CI job
no longer sets it. The suite now trusts the shared public certificate and passes with no
secret at all. Verified by running the conformance suite with no secret configured: 275
passing.

## test: backloop.dev 5.2.1, and the CA warm now finds the bundle in either layout

The dev-only HTTPS test proxy moves to backloop.dev 5.2.1, which keeps the proxy
alive when a reply lands after the response was already answered — the failure
mode that can take the proxy down mid-suite.

5.2.0 also began caching the public and private certificate material
separately, which moved the bundle from `certs/backloop.dev-bundle.crt` to
`certs/private/backloop.dev-bundle.crt`. `scripts/backloop-ca-warm` looked only
at the old path, so on the new version it exited non-zero, `test` and
`test-sqlite` silently degraded to "no extra CA", and the lib-js integration
suite was back to failing its first request with
`DEPTH_ZERO_SELF_SIGNED_CERT`. The warm step now resolves the bundle from
either location, newest layout first, so it works across the bump in both
directions.

Note that the certificate itself does NOT come from the pinned tag: backloop
fetches it in a `postinstall` step, so any install gets the current one
regardless of the version pinned here.

## Tests wait for writes the server makes after answering

The audit record of a successful call and the access usage counters (`calls`, `lastUsed`) are
written after the response is sent, by design. Tests that read them back right after the call
raced that write and failed on slower CI runners (`[AINT]`, `[AUDT]`, `[SYER] [9C1A]`). They now
re-read with a bound through a new `pollUntil` test helper (`test-helpers`, 1500 ms default so a
missing row reaches the assertion rather than mocha's 2 s timeout); the same applies to `[AUAB]`,
`[ASTE]` and `[AUDI]`. `[VBV0]` and `[0BK7]` check the audit row of a specific call instead of
whichever row came first, which let `[VBV0]` pass without checking anything. The `[AUDT]` filter
tests await the audit writes they start instead of leaving hundreds running into the next hook
(the `[JBPZ]` hook timeout), let earlier calls' writes settle before resetting their spies (now
restored afterwards), and assert "not called" as a zero count. `[ASFL]` waits for the rows of all
three accesses before its leak checks. `[WHBK] [WB07]` captures the webhook's state and arms the
retry's answer before the retry timer can fire, and its retry interval now outlasts the stored
read. Verified by slowing both writes by 300 ms: the previous tests fail, these pass.

## OAuth2 client rows store the app account's user id, not its username

The `oauth-client/<clientId>` row in PlatformDB (replicated to every core) carried the app
account's username (`accountUsername`). It now carries `accountUserId`; the
client_credentials grant resolves the canonical username on the account's home core (the
only core that can serve it) and answers 500 when the account is not hosted there. Each
core's master boot converts, once and before workers start, the rows of the accounts it
hosts (`migrateClientAccountIds`); rows of other cores' accounts are left to their home
core, and the grant still reads the old shape meanwhile. Rolling back the account's home
core after the upgrade makes client_credentials answer 500 for converted clients until it
is upgraded again or the client is re-created. Note: a CLI-created `client_id` IS the
account username, so the username remains in the row key; only an opaque `client_id` would
remove it. `[OCU1]`-`[OCU7]`.

## Test-server manager hygiene

`DynamicInstanceManager` installs one set of process `exit` / `SIGINT` / `SIGTERM` hooks for all
instances instead of three listeners per instance (which piled up and kept every manager
alive), removes its temp config file once its child has exited, and `stop()` now calls back
when the kill is reported as an `error` event rather than thrown. Its 5 s force-kill fallback
now actually fires for a child that ignores SIGTERM (it tested `proc.killed`, which is true as
soon as SIGTERM is sent) and no longer holds the process open. The port probe resolves only
after its socket has closed (a race too narrow to test deterministically). `[DIM4]`-`[DIM7]`.

## Test servers: a restart waits for the new server; unexpected exits are logged

`DynamicInstanceManager` reset its readiness flag only in `stop()`. After a spawned test
server died unexpectedly or was force-killed, the next `ensureStarted()` trusted the stale
flag and returned before the new server was listening, so the first request failed with
`ECONNREFUSED` (the `[SYRO]` sighting). The flag is now reset at every spawn, and an
unexpected exit after ready is logged at error level, which reaches the durable test log.
Exit, error and readiness messages only act for the current child (a stopped child's late
message cannot mark its successor ready), and a child killed by a signal or exiting 0
before announcing readiness now fails the start instead of resolving it.
The port allocator now probes the address the server binds (`127.0.0.1`; a probe on
`0.0.0.0` succeeds on macOS over a port another process holds on `127.0.0.1`) and stays
within 10000-49151, below the ephemeral range, wrapping around instead of running into it.
`[DIM1]`-`[DIM3]`.

## Auth-request credential hand-off: server conversion and a shared user-core resolver

`POST /reg/access/:key` converts an inline-token accept into a one-time shared secret
when the request asked for `credentialHandoff: 'shared-secret'`: it creates the secret on
the user's core authenticated AS the app token (in-process through a `MethodContext` on a
local core, over HTTPS to the platform-resolved core otherwise), stores only the key, and
never persists the token, which reaches the answering core in the POST handler's memory
only. A create that cannot be done (shared secrets disabled or forbidden, the core
unreachable, an unparseable endpoint, or a delegation-derived token, which may not create
the hand-off secret) falls back to inline delivery with one `warn` line, never the token.
The state store drops the token whenever a `handoff` is written, so a hand-off state can
never carry both. The "which core hosts the user, decided by the platform and never by the
posted apiEndpoint" resolution is extracted from the consent check into
`routes/reg/userCore.ts` (`resolveUserCore`) and shared by both callers. `[RA95]`-`[RA106]`.

## The externals suite no longer depends on the public assets site

The lib-js integration suite (`components/externals`) pointed
`service.assets.definitions` at the public assets site on GitHub Pages, so the
`[ASTX]` and `[ACNX]` lib-js tests failed with a connect timeout whenever that
site was slow or unreachable. The assets they read (`index.json`, the default and
sign-in-button CSS, the button HTML and messages) are now copied under
`components/externals/test/fixtures/assets/` and served by the suite's HTTPS proxy
at `/test-assets/`; `config/libjs-test-config.yml` points there.

## The last bare-app supertest suites bind on 127.0.0.1; `[SYRO]` leaves nock off

`[UPLD]` (uploads middleware), `[SDTP]` (subdomainToPath), `[SSOC]` (SSO OIDC client
flow) and `[SSOE]` (SSO end-to-end) still handed supertest a bare express app.
supertest then listens on `::` at an ephemeral port and connects to `127.0.0.1`; on
macOS another process already bound to `127.0.0.1` on that port receives the request
(reproduced standalone: the specific bind wins). That is how `[GY5H]` and `[SSOC11]`
got a foreign 404, and a plausible source of the `[SSOE]` `socket hang up`, in full
runs next to another test matrix. All four now use `listeningAgent()`, like
`coreRequest`. `[SYRO]` also stops calling `useNock()`: it mocks nothing, and it
routed its requests to the real spawned server through nock's mock socket.

## OAuth2 code and refresh rows no longer store the username

Authorization-code, refresh-token and consumed-marker rows live in PlatformDB, which
is replicated to every core, and carried the username in clear whatever the
platform's hashed-PII mode. They now carry the user id only: the core that serves
`/oauth2/token` (always the user's home core; another core's code row is refused)
resolves the canonical username from its local users index, so a renamed user's
chain also follows the current name. A user deleted since the grant gets
`invalid_grant` (a consumed refresh token still leaves its reuse-detection marker),
and the expired-code orphan sweep skips them. At boot, the master removes the
username from this core's live refresh rows and markers once, before workers serve
`/oauth2/token`; code rows (10 min) simply expire. Rolling back to an earlier
release after this upgrade makes refreshes of chains minted since then fail until
the user re-consents. `[OAC-OK2]`, `[OPI1]`, `[OPI3]`-`[OPI10]`, `[OE08]`, `[OE28]`.

## Delegation: lineage marker on accesses a delegate grants

The delegation plugin gains an `accesses.create` hook that stamps
`clientData.delegation = { kind: 'delegated-child', relId, delegate, viaAccessId }`
when the authenticated access is a delegate token or itself such a child (wired
after the forge-prevention hook, reads the authenticated access only), and an
`accesses.update` hook that re-applies the stored marker whenever an update touches
`clientData`. The delete and update lifecycle guards now protect only the markers
the plugin owns (control, delegate token, invite capability, notify, and any
unknown kind); a `delegated-child` access follows the normal access rules. The
detach teardown deletes the relationship's `delegated-child` accesses right after
the delegate token (`store.findMarkerAccesses`) and logs the count. A new
`events.create` hook (`createDelegatedGrantGuardHook`, fed the CMC gated trigger
types) and a check in the OAuth2 `resolveUser` refuse delegation-derived tokens
(`isDelegationDerivedAccess`) on the grant paths that do not stamp the marker.
`[DCHD]`, `[DLN01-04]`, `[DUP01-04]`, `[DAD05-07]`, `[DUG04-05]`, `[DDG01-03]`,
`[DDCH1]`, `[OE27]`.

## The v1 docker-compose test harness is removed

`build/test/` (compose file, start script, per-service config) described the v1
topology (InfluxDB 1.7.8, separate register and mail services, a config layout the
v2 image no longer reads) and could not run against the single v2 image; 2.0.0-rc.22
had already flagged it as stale. It is removed along with its `.gitignore`,
`.licenser.yml` and ESLint ignore entries. Running the release image locally is
covered by the install wizard (`bin/init.js`, which writes `run-pryv.sh`) and the
Dokku notes in `INSTALL.md`.

## The audited query never carries a token

`MethodContext` drops `token` from `originalQuery` (what the audit trail records as
`content.query`) next to the `auth` it already dropped. Callers that ask an access to carry a
chosen token send it in the body, which is not recorded, so this is a guard against a caller
putting it in the query string rather than a fix for an observed leak. `[MCQT]`.

## A port collision in a test now names the process holding the port

A suite that could not bind its port failed with a bare `EADDRINUSE`, which reads
like a defect in the code under test; in practice another checkout on the same
machine, or a server started by hand on the canonical port, was holding it. The
new `test-helpers/src/portHolder.ts` reports the holding pid and command line and
names the setting to move the suite's port to. Wired into the pubsub
broker-reconnect test, next to the existing check in the externals suite.

## The legacy manual Docker build path is retired

`build/build`, `build/Dockerfile` and `build/scripts/build_name` built an image
from the v1 base image and stamped `.api-version` themselves, a second mechanism
that could disagree with the tag a release is built from. Releases are built by
CI from the root `Dockerfile`, which stamps the version from the image tag, so
the legacy path is removed (it also still installed with `--omit=optional`,
which strips sharp's native binaries). `build/test/README.md` now builds its test
image from the root `Dockerfile`.

## `just install` keeps optional dependencies

`just install` ran `npm install --omit=optional`, which removes sharp's native
binaries (sharp ships them as optional `@img/sharp-<platform>` packages), so the
previews server failed to load (`Could not load the "sharp" module`) until
sharp was reinstalled by hand. A full test run then crashed that component at
load without printing a failing test. The recipe now installs optional
dependencies, like CI, the Dockerfile and the native deploy path already did.

## Credentials out of the replicated platform store

**`/reg/access` state** (`api-server/src/routes/reg/accessState.ts`) moved from
PlatformDB `access-state/<key>` rows to the core-local `cluster_kv` store (namespace
`access-request/`), the master-held map MFA sessions already use. The PlatformDB
choice was made to share state across `cluster.fork()` workers (issue #67); the
replication to every core was a side effect, and it put the ACCEPTED token and the
username on every core's disk. Nothing about a request is needed on another core:
the poll URL is the entry core's own. New `markDelivered()` shortens the life of a
terminal state to `access:terminalRetentionMs` after the first poll that reads it.
The cross-worker regression test (`[XS12]`) now runs the `cluster_kv` master handler
in the test process for the forked children (`clusterFixture` option `kvMaster`), so
the children no longer open rqlite.

**OAuth2 storage** (`oauth2/src/storage.ts`): codes and refresh tokens are keyed by
the SHA-256 of their value (`oauth-ac/`, `oauth-rt/<coreId>/`, `oauth-rt-used/<coreId>/`),
and the code row no longer carries `accessToken` / `apiEndpoint`, only `accessId` and
the issuing `coreId`. The code grant reads the access back from local storage through
a new `resolveAccess` dependency and refuses a row issued by another core; a failed
exchange deletes the orphaned access through `revokeAccessLocal` (storage-direct),
and the master's expired-code pass (extracted to `oauth2/src/orphanSweep.ts`) deletes
this core's orphans locally. Migration: `rekeyLegacyRefreshTokens` runs in the master
after migrations and moves this core's `oauth-refresh[-used]/` rows to hashed keys;
`consumeCode` still reads a legacy `oauth-code/<code>` row once (to be removed in the
following release), and legacy orphans keep the HTTP self-revoke. `INTERNALS.md` no
longer describes a `forwardIfCrossCore` hop at `/oauth2/token` that never existed, and
names the client-secret hash correctly (bcrypt).

## event-types dictionary: load-state tracking, bounded fetch, boot await + background retry

The type repository (`business/src/types.ts`) now tracks whether the published
dictionary ever loaded (`everSucceeded` / `degraded`, plus `source`, `version`,
`embeddedVersion`, `lastSuccessAt`, `lastAttemptAt`, `lastError`), exposed via
`getEventTypesLoadState()` and the instance `isDegraded()` / `getLoadState()`. The
fetch is now bounded by an `AbortController` timeout so awaiting it cannot hang.

At boot, `methods/events.ts` awaits the first fetch (a healthy core validates
against the published set before it serves, closing the previous startup window),
and on failure schedules a background retry with exponential backoff (5s → 5min,
unref'd) that self-heals the core once the endpoint is reachable, logging recovery.
The previous fire-and-forget `.catch(warn)` is gone.

The HFS worker had the same dictionary fetch as a fire-and-forget with **no**
`.catch`; with no global `unhandledRejection` handler, an unreachable endpoint at
boot could crash-loop that worker. It now catches and logs, running on the embedded
fallback (hfs is already fail-closed for unknown types, so it refuses rather than
under-validates).

## CMC capability accesses are read by id on the accept path

An accept or refuse arriving through a capability is written with the capability
token, so its `createdBy` names the capability access: `handleIncomingAccept`,
the new `handleIncomingRefuse` and `setRequestEventIdOnAccess` now read that access
by id (`mall.accesses.getOne`, a primary-key read on both engines) and fall back to
the full access scan only when the hint is not a capability access (a hint naming
another invite's capability resolves nothing). Invite state is written by
one helper (`cmc/src/inviteState.ts`) with a transition table, so a late write
cannot overturn a final state. `recordAccepter` / `clearAccepter` are removed; the
three revoke paths mark the invite instead.

## api-server tests: nock is off outside the suites that mock HTTP

nock 14 switches itself on when it is loaded and then sends every HTTP request of the
process through a mock socket. Mocha loads every spec file before running any, and a
suite filtered out by `--grep` never runs its own hooks, so a filtered run (the usual
way to debug one test) ran socket-level tests against the mock instead of Node. Suites
that mock HTTP now call `useNock()` (`test-helpers/src/nockScope.ts`). Root hooks switch
nock off at startup and around every test outside such a suite. If a test leaves it on,
the hooks switch it off and the run fails at the end, naming that test. Test-only
change.

## an event type with a malformed schema is now named in the log, and a download replaces types whole

The event-types catalogue is checked as a whole when it loads, which does not look
inside each type, so a type whose own schema was malformed loaded silently and every
event of that type was then refused with no visible cause (four such types shipped in
the published catalogue before it was repaired). Each type schema of the bundled
default list (once per process) and of the list after every download is now checked
against the JSON Schema meta-schema, a few milliseconds for the whole list, and each
malformed one is logged as a warning naming the type and the problem; a schema that
still fails when compiled (an invalid regex, an unresolvable `$ref`) is named once, on
first use. Behaviour is otherwise unchanged. The validator facade in `utils` gains
`schemaShapeError(schema)`, which never throws.

A downloaded catalogue is now applied entry by entry (each type, extras, classes and
sets entry replaces the current one whole; entries not in the download are kept)
instead of deep-merged, the same rule `scripts/update-event-types` uses for the bundled
list. The HFS server now logs a failed catalogue download instead of leaving an
unhandled rejection.

## the in-process HFS ingress proxy tears its worker request down when the client goes away

On raw deploys the API process forwards HF series traffic to the co-located HFS
worker by piping the client request into the worker request and the worker answer
back into the client response, and `.pipe()` forwards destroy in neither direction.
A client aborting mid-upload left the worker request half-open until the worker's
request timeout (300 s). A client leaving before the worker answered, or stopping
mid-answer, left the worker socket stalled with the unread answer, for good when the
answer (a series query) exceeded the socket buffers. Each hop now propagates the close
of the stream it forwards: a client request that closes before its body completed
destroys the worker request, the response hop runs under `pipeline()`, and a client
already gone when the worker answers gets nothing piped. A teardown the proxy caused
itself is logged at debug, not as an upstream failure.

A worker answering before the client's body was complete (an access refused on a large
batch) also stalled the rest of the client's upload until a request timeout; the proxy
now discards the unread body, as Node's own server does, and releases the worker
request. nginx-fronted deploys never ran this code.

## the runtime event-types seed is current again, and the catalogue gate covers it

`components/business/src/types/event-types.default.json` is what a core validates
event content against until its startup download of the catalogue lands, and for
as long as it runs when that download fails (the failure only logs a warning). It
was last refreshed in October 2023: 23 published types were missing (among them
the `consent/*-cmc`, `concentration/*` and `encrypted/aes-256-gcm` types) and 5
descriptions were behind. A core that could not reach the catalogue at boot served
on that list, and every core did so during its startup window.

The seed is now the published catalogue applied onto the previous seed entry by
entry: every published type (and extras, classes and sets entry) replaces the
seed's, and entries no longer published are kept. A running core merges its
download into the seed additively, so it still accepts types removed upstream;
keeping them makes a core that cannot reach the catalogue validate exactly like one
that can. That keeps the three legacy `density/g-dl`, `density/mmol-l` and
`density/mg-dl` types, which the catalogue renamed to `concentration/*`. Dropping
them would refuse new `series:density/*` events and is left as a separate decision.

`just update-event-types` now re-vendors both the test fixture and the runtime seed
(it used to overwrite the seed with the download) and re-checks them;
`just update-event-types-fixture` is kept as an alias. The catalogue guard in
`just lint` and CI fails when a published entry is missing from the seed or differs
there, and it checks the seed against the test fixture when the published catalogue
cannot be fetched, so that part no longer depends on the network.

## a failure after a response started streaming no longer crashes the worker

When a response failed after its headers were sent (for example an attachment
whose file read failed mid-transfer), the error handler still tried to write an
error status. That threw inside the async handler, an unhandled rejection that
takes a worker down under Node's default, and the client waited forever for the
bytes its `Content-Length` announced. The handler now audits and logs the error as
before, then cuts the connection, so the client sees a broken transfer at once.

A failure while writing the ERROR audit record had the same effect on the error
path of every request: the handler rejected before answering, so the request hung
and the rejection was unhandled. The audit failure is now logged and the error
answered.

On the download path, a failure while writing the success audit record after the
file was served was also left to reject unhandled; it is now logged. A file that
cannot be opened (a missing file) or whose read fails before the first byte answers
with a JSON error status and an error audit record, and no longer carries the
attachment's `Content-Type`, `Content-Disposition` and `Digest` headers, so a browser
does not save the error as the file.

## rqlite tests use the configured rqlite, and the conformance suite no longer skips silently

The rqlite PlatformDB conformance suite and the ACME integration test defaulted to
`localhost:4001` and ignored `config/test-config.yml`. A checkout running rqlite on
another port therefore either skipped 89 conformance tests while the run still
reported green, or ran them (writes and deletes included) against whichever rqlite
answered on 4001, possibly another checkout's. Both now resolve the URL from
`RQLITE_URL`, then the test config (including its `storages__engines__rqlite__url`
env mirror), then the default. Both fail, naming the URL, when that rqlite is
unreachable, instead of skipping. The helper that boots a child core for
multi-core tests falls back to the configured rqlite too.

## an aborted attachment download no longer leaks the attachment's file descriptor

An attachment download pipes the file read stream into the HTTP response, and
`.pipe()` does not forward destroy upstream. When the client went away
mid-transfer (or before the file was opened), the read stream stayed paused with
its file descriptor open for the life of the process, so enough aborted
downloads would exhaust the process file-descriptor limit. The response's close
now releases the source, and a client already gone when the file is opened gets
nothing piped. `.pipe()` is kept on purpose rather than `pipeline()`: a source
error before the first byte must still leave the response usable, so the client
gets a proper error status and the error is audited. An aborted download writes
no audit record, as before.

## the test event-type catalogue is re-vendored, and a gate keeps it in sync

`test/event-types-flat.json` is a hand-copied snapshot of the published
event-type catalogue. `test/service-info.json` serves it to the test platform and
the business unit tests read it directly, so it is what every content-validating
suite validates against. Nothing tied the copy to its source: it was refreshed
only when somebody remembered, and it had fallen two months behind: two published
types missing (`encrypted/aes-256-gcm`, `encrypted/ecies-aes-256-gcm`) and one
definition changed.

The drift was silent in both directions. A type added upstream was exercised by
no test until the copy was refreshed by hand, and a suite could pass against a
catalogue no deployed client is served. The `version` field does not detect it,
because the catalogue is republished under the same version.

The fixture is now re-vendored to the current catalogue, and `just lint` runs a
guard (`scripts/event-types-fixture-guard`, also a CI step) that compares it with
the published file and fails with the re-vendor command when they differ. The
comparison is on canonicalised JSON, so a reformat upstream is not reported as
drift, and it names the types added, removed or changed. The guard SKIPS when the
catalogue cannot be reached (raised as a workflow warning in CI): an upstream
outage must not redden every build, while an unnoticed two-month drift is worth
failing on. A 404 fails, since it means the catalogue moved.
`just update-event-types-fixture` refreshes the copy and re-checks it.

## backup export streams end to end, so its memory is a batch rather than the account

`bin/backup` materialised every collection before writing it, and walked the
events array a second time to find attachments. Peak memory was therefore the
size of the largest collection, which is the wrong shape for exactly the
accounts a backup matters most for.

Events and audit now flow through a lazy pipeline: the export source, the
snapshot/incremental timestamp filter and sanitize run one item at a time on the
way to the writer, and attachment references are collected during that same
single pass instead of a second full iteration. Both stores gained a streaming
producer next to the array one (`events.exportAllStreamed`, and
`exportAllEventsStreamed` on the audit interface) on PostgreSQL through a
server-side cursor and on SQLite through a statement iterator.

The streaming producer is **optional and feature-detected**, so this is additive:
the audit interface's required-method set is unchanged, an engine that does not
implement it keeps the array path, and the import/restore contracts stay
array-based. The backup file format does not change.

On PostgreSQL the audit export runs on the streamed-read pool
(`auditReadPoolSize`), not the audit write pool, because exporting one account's
audit set holds a cursor for the whole collection. `bin/backup` is a separate
process today, so nothing can be starved by it; keeping it on the read pool
means an in-process backup trigger added later cannot regress that.

## audit reads on PostgreSQL stream for real, and an aborted response releases the pool client

`UserAuditDatabasePG.getEventsStreamed` and `getEventDeletionsStreamed` looked
like streams and were not: on the first `read()` they ran one `SELECT`, held the
whole result set in memory and handed rows out one at a time. Memory was the
size of the matching audit set, not of a batch. They now read through
`DatabasePG.queryIterable`, a server-side cursor that yields fixed-size batches,
so an audit query over a large trail costs a batch rather than the trail.

Making the read a real stream is only safe once "the response went away" reaches
whatever holds the resource. A cursor-backed stream owns a checked-out pool
client for as long as it lives, and `.pipe()` does not propagate `destroy`
upstream: the client going away destroyed the response and the outermost
Transform while every boundary below swallowed it, leaving the source suspended
and its client checked out forever. A handful of aborted requests was enough to
starve the pool, which is why an earlier attempt at this had to be reverted.

Every wrap site on the response path therefore goes through one helper,
`utils/streams.ts` `pipeThrough`, which builds the chain with
`stream.pipeline()` instead of `.pipe()` so destroy is forwarded end to end.
`Result.writeStreams` destroys the chain when the response closes early. Keeping
the call in a single helper is what makes "no `.pipe()` on the response path" a
checkable property rather than a convention.

Proven at the pool, not at the stream: `[AUAB]` aborts an audit query mid-flight
and asserts the pool's checked-out count returns to its baseline, and
`[PGQI]`/`[RSAB]` cover the cursor's own release paths and the abort hook.
`pg-cursor` is a new dependency of the PostgreSQL engine.

Streamed audit reads run on their **own connection pool**, separate from the one
audit writes use. New PostgreSQL engine setting
`storages.engines.postgresql.auditReadPoolSize` (default 5);
`auditPoolSize` keeps its name, its default and its meaning, and now serves
writes and short reads only. This is not tuning, it is the condition that makes
the change above safe to run: a streamed read holds its connection for as long
as the client takes to drain the response, there is no server-side response
timeout, and every access can read its own audit trail by default. On a single
pool, enough slow or deliberately stalled readers would queue the audit write of
every request behind them, and a queued write is dropped once it times out, so a
handful of readers could silence a core's audit trail. With two pools the worst
a reader can do is deny audit READS to other readers for as long as it holds
them, which costs visibility rather than the record itself. Operators who raised
`auditPoolSize` for read throughput should raise `auditReadPoolSize` instead.
`[AUAB4]` holds the read pool at its ceiling and asserts an audit write still
lands.

Holding a client for the length of a response rather than a few milliseconds
also made two connection-loss paths matter that did not before. A checked-out
client has no `'error'` listener of its own, because the pool removes its idle
one while the client is out, so a backend that went away mid-read (restart,
failover, an administrator terminating the session) raised an unhandled
`'error'` event and ended the process; the cursor holder now listens for the
length of the hold. And `cursor.close()` waits for a `readyForQuery` that a dead
backend never sends, so closing the portal on that path parked the release
forever and cost the pool slot permanently; the portal is now closed only on a
healthy connection, which is the only case where there is one to close.
`[PGQI7]` covers both.

Two smaller release gaps close with them. A method that failed after registering
a stream but before the response was written left that stream flowing and
holding its resource, as did the elements queued behind one that failed while
being collected; both are now released. And on SQLite, the wrapper around a
statement iterator gained the `return()` that `Readable.from` needs in order to
close it, so destroying a streamed read now reaches the iterator instead of
stopping one hop short. Writes were not affected by that leak, because user
databases run in better-sqlite3's unsafe mode, which disables its open-iterator
guard; closing the database is checked whatever the mode, so a leaked iterator
made that user's handle unclosable, which is what account deletion and the
handle cache's eviction both need, and the un-reset statement held back WAL
checkpointing for as long as it lived.

`handleIncomingRevoke` now deletes the access named by the arrival's `createdBy`,
so that access is gone by the time the handler returns. The loop-avoidance test
resolves `createdBy` to a counterparty access, which then no longer resolves: a
re-dispatch of the same inbox event (retry loop, operator re-processing) would
fall through to the outbound `handleRevoke` with the peer's foreign
`content.accessId`, fail `cmc-revoke-counterparty-access-not-found` and rewrite
the arrival's `status` to `failed` -- which an app reads as "the withdrawal did
not work". A `consent/revoke-cmc` sitting on `:_cmc:inbox` therefore always takes
the incoming path now, whether or not `createdBy` still resolves. Sound because
`inboxWriteHook` refuses any write to that stream from an access that is not
counterparty-marked, so an inbox arrival is peer-delivered by construction.

Dispatch also keeps its in-memory copy of the event content in step with the
`status: 'delivered'` stamp it writes, so a handler that rewrites `content`
afterwards carries the status forward instead of dropping it.
## delegation: account-delegation plugin + internal read/namespace hardening

New `components/delegation/` plugin owning the `:_delegation:*` namespace:
forge-prevention on `clientData.delegation` (create + update), lifecycle protection
(delegation-marker accesses and `:_delegation:*` events are undeletable/unupdatable
via the generic APIs by any token, including personal), reserved-namespace write
protection, and internal-subtree read guards. The delegate token is a session-backed
personal access minted like the login flow, discriminated by a forge-protected
`clientData.delegation` marker whose ABSENCE is exactly what the genuine-login detach
gate checks. Post-invite handshake delivery is modeled as marker-authenticated
controlled-side method calls (not stream writes) so the namespace write-guard stays
blanket; activation is synchronous with idempotent re-accept, holding an
at-most-one-control-access-per-relationship invariant.

Hardening shipped alongside: the hidden plugin-internal namespaces
(`:_delegation:_internal` and `:_cmc:_internal`) are now excluded from wildcard `*`
event reads via the same seam that hides shared-secrets and emails — closing a leak
where a `*` read could return the delegation A-side mirror event (which carries a
control-channel bearer onto another account) and the equivalent pre-existing CMC
internal state. The CMC internal-read guard was also hardened for single-value and
logical-query forms. Fixed a latent production crash: relationship-id generation
required `cuid`, a devDependency pruned from production builds — switched to the
standard `@paralleldrive/cuid2`.
## emails: registration challenge module, shared token helpers, mail-capability predicates

- `business/src/emails/tokens.ts` now owns `mintToken` / `hashToken` /
  `hashEquals` (moved out of `operations.ts`, no behaviour change) so the
  registration challenge and the container verification share one
  implementation.
- `business/src/emails/challenge.ts`: PlatformDB access-state rows keyed by the
  sha256 of the lower-cased address (`email-challenge/<hash>` for the code and
  then the proof, `email-challenge-sent/`, `-daily/`, `-fails/` for the
  throttles). Attempt accounting is exact under concurrency: the row is
  consumed atomically and re-installed with `setAccessStateIfAbsent`, so
  parallel guesses cannot share a counter read. Rows expire by TTL and are
  removed by the master's existing access-state sweep.
- `business/src/emails/mailCapability.ts`: `describeMailCapability` (static,
  method-aware "is mail configured", no SMTP probe by design) and
  `describeVerificationMail` (`{ enabled, reason, explicit }`), the single
  predicate behind the boot validator, `isVerifyMailEnabled` and
  `service.info`, so the three cannot disagree. `explicit` uses boiler's
  `getScopeAndValue` to tell an operator-set `verifyEmail` from the shipped
  default (`default-file` scope).
- `config/plugins/config-validation.js`: the `auth:emailVerificationPageURL`
  REQUIRED_WHEN now fires only for an explicit `verifyEmail: true`; new
  `collectWarnings` logs non-fatal findings at every boot (default-on
  verification with missing keys).
- `business/src/emails/registrationPolicy.ts`: config getters for the gate.
- `errors.factory.forbidden(message, data?)` and
  `tooManyAttempts(retryAfterSeconds?, { message?, data? })` gained optional
  trailing parameters; existing callers unchanged.
- `bin/master.js` seeds `components/mail/templates` when `templatesRootDir` is
  empty and warns when the gate is on but the challenge template is missing.
- Registration chain: `requireEmailProof` runs before `forwardIfCrossCore`
  (non-consuming), the proof is consumed after `insertOne`, and the founding
  container event is seeded with the `email-code` provenance.
- `schema/accountMethods.ts`: the `emails[].verificationMethod` response enum
  now lists `email-code`. Result schemas are asserted by the tests
  (`account.test.js` validates `account.update` against this one), so the new
  provenance value had to land there as well as in `PROVED_METHODS`.
- `cmc`: the composed mall handed to the CMC modules is now fully typed, which
  surfaced a live defect — `streams.delete` was declared and called with a
  params object where the mall takes the stream id itself.
- Test codes: the `[MC01]`-`[MC09]` range was shared by three unrelated suites;
  the mail CLI moved to `[MCL0x]` and method-context to `[MCTX1-3]`, leaving
  `MC` to the multi-core suite.
- New suites: `[EMCH]` (challenge), `[EMCR]` (registration gate over HTTP),
  `[EMCX]` (cross-core forward ordering), `[EMCG]`/`[MLCP]`/`[VMPL]` (config),
  `[CV-GA]`/`[CKCF]` (soft-landing validator), `[EMLK]` (link format),
  `[MSEED5]`/`[MFCD5]`/`[MFCD6]`/`[MCLI7]` (bundled templates), `[AS18]` (platform
  conformance), `[SN09]` (service-info), `[SSOLI7]` (email-code links).

## cache: invalidate after the write commits, not before (closes a stale re-cache race)

The streams and access caches were invalidated BEFORE their backing DB write
committed, in the engine stream mutators (`insertOne`/`updateOne`/`delete`), the
`accesses.delete` method, and the local user-index rename/alias operations. That
left a window where a concurrent read of pre-commit data could re-populate the
cache with a stale entry that no later invalidation removed (the epoch fences
close the invalidation-during-read half of the race but not this one). Each
invalidation now fires AFTER its write completes. For `accesses.delete` the cache
unset is also now built from the authoritative access rows and issued even when
the entry is not cached on the current worker, so a deleted token can no longer
keep validating on a sibling worker until eviction (it is dropped cluster-wide via
the existing broadcast). Behavioural fix only; no API surface change.

## cache: fence the same set-after-unset race in the streams cache

The streams cache had the same race as the access-logic cache: a stream tree is
loaded from storage on a cache miss and inserted with `setStreams`, and a
concurrent invalidation (a local stream mutation, or a cross-process
cache-invalidation broadcast) landing during the read could have its continuation
re-insert the pre-mutation tree, served until the next bust. The per-(user, store)
monotonic unset epoch now fences the insert the same way: the producer captures the
epoch before the storage read and the cache skips the insert if any invalidation
moved it meanwhile.

## cache: fence a set-after-unset race that could re-cache a stale access

When an access is loaded from storage and inserted into the per-user access-logic
cache, a concurrent invalidation (a local access update/delete, or a cross-process
cache-invalidation broadcast) landing during the storage read could have its
continuation re-insert the now-stale entry, which then served stale authorization
state until the next eviction. A per-user monotonic "unset epoch" now fences the
insert: the caller captures the epoch before the read and the cache skips the
insert if any invalidation moved it meanwhile. The request's own freshly-read
access is unaffected; only the shared cache is guarded.

## cache: document that cross-process cache invalidation is always on

The cross-process cache-invalidation channel is a correctness requirement whenever
API workers are forked (a cache bust in one process must propagate), so it has no
configuration gate. Removed a dead always-true conditional and documented the
always-on intent.

## deps: bump multer / nodemailer / sharp / morgan off high + moderate advisories

Runtime-dependency security bumps, all within the existing semver ranges: `multer`
2.2.0 → 2.3.0 (three high DoS advisories: crafted multipart field names, file-descriptor
leak on aborted uploads, oversized array index in field names), `nodemailer` 9.0.3 →
9.1.1 (high addressparser O(n²) DoS plus the moderate recipient-domain / punycode
validation bypasses), `sharp` 0.35.3 → 0.35.4 (high libheif advisories), `morgan` 1.8.x →
1.12.1 (moderate log-forging via unescaped Unicode line separators). `npm audit
--omit=dev` is now clean (0 findings) and the `security-audit` CI gate passes.

## cmc: route the back-channel to the newest grant when several serve one relationship

When an accepter holds several data-grants for the same peer and scope (a new grant is
minted on every accept, e.g. after a revoke-and-re-invite), the relationship selector
returned the first name-sorted match, so every inbound back-channel stamped the OLDEST
grant: newer grants never received a peer endpoint and their revoke could not notify the
peer (`peerNotified: false`, `cmc-revoke-no-peer-endpoint`), while outbound traffic routed
through a grant whose token had since been deleted (403). When more than one grant has the
exact scope, the selector now picks by `created` (newest first): an inbound back-channel
stamps the newest grant still awaiting one (never clobbering a completed relationship), and
outbound delivery goes through the newest grant that already knows the peer. Single-grant
relationships are unchanged.

## cmc: the accesses.delete post-hook gets a mall with accesses (clears acceptedBy)

The accesses.delete post-hook clears a withdrawn subject from an open-link
capability's `acceptedBy` when a stamped relationship access is removed by a
plain accesses.delete. It was wired with the raw Mall, which exposes streams and
events but not accesses, so that local clear was a silent no-op: after a
requester removed a back-channel access directly, the subject stayed in
`acceptedBy` and re-consent through the same link was refused. The hook now
receives the composed CMC mall (an adapter over the accesses storage plus
token-auth cache invalidation), extracted into a shared helper so every CMC
wiring site uses it. A real-core integration test now covers the raw-delete path
the fake-mall unit tests could not.

## oauth2: consent poll keys on the trigger outcome, closing a transient-grant race

The OAuth2 authorization accept drives a CMC consent handshake and polls for the
resulting data-grant. The handshake creates the data-grant BEFORE delivering the
accept to the peer and rolls it back if the peer refuses (an invalidated or consumed
link). The poll trusted the data-grant the instant it appeared, so under CPU
contention it could observe the transient grant during the create-to-rollback window
and mint a short-TTL OAuth access against a consent that was about to be refused: a
200 with a valid code where a 400 invalid_grant was due, leaving an orphan access
minted through an invalidated link. The poll now keys on the trigger's terminal
status (the dispatch stamps `completed` / `failed`) and resolves the data-grant only
once the accept is completed, so the transient window is never observed. Extracted as
a pure `awaitConsentOutcome` helper with a deterministic, load-independent regression
test. A peer-refused accept still returns 400 invalid_grant carrying the peer's
specific reason; on a transient (retryable) delivery failure the accept now returns a
server error until a background retry completes the consent, rather than optimistically
returning 200 off a data-grant whose delivery had not yet been confirmed.

## test: trust backloop.dev's self-signed cert for the lib-js integration suite

The lib-js integration suite proxies lib-js over HTTPS on `l.backloop.dev`, with
the proxy's certificate provided by backloop.dev. When no backloop secret is
configured (as in CI, and on a fresh clone), backloop serves its public
self-signed leaf, which Node's built-in `fetch` rejects
(`DEPTH_ZERO_SELF_SIGNED_CERT`) so every lib-js suite failed at its first
request. The `test` and `test-sqlite` recipes now materialize backloop's
certificate bundle (`scripts/backloop-ca-warm`) and trust it via
`NODE_EXTRA_CA_CERTS` before mocha starts, so the suite passes with or without a
secret. `NODE_EXTRA_CA_CERTS` only adds to the default trust store, so a
secret-based cert keeps working unchanged; the step degrades to no extra CA when
backloop cannot provision, leaving unrelated component runs unaffected.

## storage: one shared update-path contract, so the engines cannot disagree

An update key addresses at most ONE level inside a JSON field, and both engines
now enforce that through a single shared helper (`storages/interfaces/_shared/updatePath.ts`,
carrying the contract as its doc comment). Previously a key with two dots meant
different things per engine and said nothing about it: PostgreSQL split off the
first segment and merged the remainder as a LITERAL top-level key (`data` gained
an entry actually named `a.b`), while SQLite walked every segment and nested
properly. The same write therefore produced different documents, and a read
could not agree across engines. Such a key is now refused on both, through the
normal callback error and leaving the row untouched. The object form
(`{ data: { k: v } }`) is unchanged and still merges one level with LITERAL
sub-keys, so an application key that legitimately contains a dot keeps working;
PostgreSQL no longer re-encodes it into a dotted string on the way through,
which would have made the new check reject it. PostgreSQL also gains one-level
`$min`/`$max` support, which it silently lacked where SQLite had it. To change
something nested deeper, read the entry, modify it, and set it back, or give it
its own entry. `[PDOT]` covers the semantics on every engine the suite runs.

## test: bind one server per app instead of one per request

Handed a bare express app, supertest binds a fresh ephemeral port for every
request and tears it down after. Across a full suite that was thousands of
bind/close cycles, and the resulting port churn was a genuine source of
cross-talk: a request could reach a port that had just been recycled and read a
response belonging to another listener on the machine, or a desynchronised one.
It presented as unrelated suites failing at random under load (spurious 404s,
socket `Parse Error`, hook timeouts) while every one of them passed in
isolation, which is why it survived so long as an apparently unfixable flake.
The global agent, the CMC/OAuth2 fetch shim and the per-suite agents now all run
against an already-listening server, via `listeningAgent()` which caches one
server per app instance so a suite that builds its own application still gets
its own. Full matrix went from 3 failing (PostgreSQL) and 5 failing (SQLite) to
0 on both.

## api-server: bind loopback when http.ip is unset

`startListen` passed `config.get('http:ip')` straight to `listen`, so an unset or
nulled value fell through to Node default of every interface, silently publishing
the API to the network. It now falls back to `127.0.0.1`, matching the guard the
HFS host already had.

## mfa: recovery codes are hashed at rest

A recovery code bypasses the second factor, but the codes were stored in the
clear on the user profile while the TOTP secret next to them was encrypted. Codes
are now stored as SHA-256 digests and the plaintext exists only in the response
that shows them once; a profile read back from storage cannot hand any code out.
A plain digest rather than a password KDF is deliberate: these are 122-bit random
values, so there is no guessable keyspace for a slow hash to defend and a KDF
would only add latency to every verification. Verification is constant-time over
all entries with no short-circuit, and accepts both shapes, so enrolments made
before this change keep working; those legacy cleartext codes disappear as soon
as the user re-enrols or recovers, both of which remove them. `[MRC]` covers it.

## mfa: recover stays exempt from the attempt limiter, and its code compare is constant-time

`mfa.recover` is deliberately NOT subject to the per-account limiter, in either
of its steps, and this is now pinned by test (`[MA12H]`, `[MA12I]`) rather than
left as an accident of where the gate was placed. It is the last-resort path: the
recovery codes are 122-bit random values so a ceiling buys no security against
guessing them, while the password check is the same one `auth.login` performs
unthrottled, so limiting it here would remove no capability from an attacker and
would instead let anyone, with no credentials at all, lock a known user out of
their own recovery by submitting wrong passwords. The endpoint therefore never
reads or writes the throttle on failure and never returns `too-many-attempts`; a
SUCCESSFUL recovery still clears it, since the enrolment it guarded is removed.
Separately, the recovery-code comparison now runs in constant time over every
stored code (`timingSafeEqual`, no short-circuit) instead of `Array.includes`, so
neither the response time nor the position of a match is observable (`[MA7E]`).
`[MA7D]` pins that a wrong password and a wrong recovery code stay uniform for an
existing user. No new config and no new error id.

## mfa: per-account attempt throttle on the profile

`normalizeMfaConfig` gained an `attempts` block (perSession/perAccount/
perAccountWindowSeconds/lockoutSeconds, defaults 5/20/900/900, applied in both the
new-model and legacy-mode branches; an absent or unusable field falls back to its
default rather than coercing to 0, which would silently disable the limit it
governs). The former `MAX_MFA_ATTEMPTS` constant is gone; the per-session ceiling
reads `attempts.perSession`. A new per-account counter lives on the user's private
profile at `data.mfaThrottle = { count, windowStartedAt, lockedUntil }`, a SIBLING of
`data.mfa` rather than a field inside it: the profile store expands only one level of
dot-notation, and a deeper path is not portable across storage engines, so a
one-level sibling key is the shape that behaves identically on PostgreSQL and SQLite.
Keeping it outside the enrolment blob also means a routine `data.mfa` rewrite cannot
reset an accrued count as a side effect, so every clear is explicit: on a successful
verify/confirm, and on all three recovery paths (`mfa.deactivate`, `mfa.recover`, and
the admin `system.deactivateMfa`, whose `$unset` now covers both keys). The counter is
per-core, which is complete rather than a compromise: a user is pinned to one home
core, so that core's profile sees all of their failed second-factor attempts and no
cross-core state is introduced. The verify/confirm paths gate on the lock BEFORE
verifying (no write while locked, no code-correctness leak) and `mfa.challenge`
honours the lock without accruing. A breach logs one `warn` (on the transition only,
never per guess) and returns the new `too-many-attempts` (429) error, which also
enters the anonymous telemetry error vocabulary and the existing per-user audit row.
`[MA12A-F]` cover the reported reproduction (fresh logins no longer buy a fresh
budget, and a correct code is refused while locked), auto-recovery, the
`perAccount: 0` escape, per-session accrual, recovery-code unlock, and enrolment
integrity across throttle writes; `[MNORM10-13]` pin the config normalization.

## fix(rqlite): configurable boot readiness timeout (`storages.engines.rqlite.readyTimeoutMs`) + a slow rqlited start is now visible in the log

`bin/master.js` waited for rqlited's `/readyz` with a hardcoded 30 s budget, on
both the managed path (`rqliteProcess.start()`) and the `external: true` path. A
node where rqlited legitimately needs longer (large platform dataset, slow disk)
failed boot with `rqlited did not become ready within 30000ms`, was restarted by
the supervisor and crash-looped until one attempt happened to land under the
limit; there was no config key to raise it. The budget is now
`storages.engines.rqlite.readyTimeoutMs` (default `30000`, so existing deployments
are unchanged; it must be a positive number of milliseconds, otherwise master
refuses to start with a message naming the key). While waiting, master logs a
warning at 50% and 80% of the budget, and on success it logs the elapsed time
(`rqlited HTTP API ready in 27.8s`), so an operator can see a node running close
to the limit before a boot fails. The timeout error now names the probed URL and
the key to raise. The key is declared in the engine manifest, documented in
`config/default-config.yml`, offered as a commented knob by `bin/init.js`, and
shown in `INSTALL.md`. `[RQREADY]` unit tests drive the poll loop against a local
HTTP stub (success with elapsed time, 50%/80% progress warnings, timeout,
connection refused, external path) and pin the value resolution.
(open-pryv.io#127)

## mfa: TOTP enabled by default + service-info advertises active methods

`config/default-config.yml` now ships `services.mfa.active: true` (TOTP default,
SMS off) so authenticator-app MFA works out of the box. To make the flip
upgrade-safe, `normalizeMfaConfig` (`business/src/mfa/index.ts`) precedence was
reordered: N0 explicit `active:false` wins, then a legacy `mode` shim (N2, now
ABOVE N1) so a `mode: single|challenge-verify` config keeps its SMS-only
behavior byte-identically instead of silently dropping to a TOTP-only model
where its SMS users would have no active method (a silent MFA bypass the flip
would otherwise have caused on upgrade), then the new `active:true` model (N1).
`service.info().features.mfa = { methods: [...] }` (`api-server/src/methods/service.ts`,
default-method-first, `[]` when off, absent on older cores) lets clients render
only active methods. Note: with MFA active, `login.ts mfaCheckIfActive` now does
one profile read per login that was previously skipped when MFA was off. Tests:
normalizer precedence `[MNORM8/9]`, disabled-vs-default `[MA1]`/`[MA15]`,
`features.mfa` `[SN05-07]`.

## mfa: multi-method model + in-process TOTP (registry, config normalizer, at-rest encryption)

The MFA subsystem grew a small `MfaMethod` interface + a per-method registry in
`components/business/src/mfa/index.ts`, alongside a `normalizeMfaConfig` that maps
both the new `active`/`defaultMethod`/`methods` shape and the legacy `mode` onto
one normalized form (rules N1/N2/N3; a one-time deprecation WARN on legacy
`mode`). The existing HTTP-provider SMS services are exposed through the interface
via a thin adapter; the HTTP `Service` base class is untouched. A new in-process
`TotpService` implements RFC 6238 over a dependency-free primitive (`totp.ts`:
Base32 codec + HOTP + constant-time verify with a drift window and a per-user
`lastUsedStep` replay guard), pinned by the RFC 4226/6238/4648 golden vectors.
TOTP secrets are encrypted at rest by reusing the shipped AES-256-GCM
`AtRestEncryption` envelope, under a key resolved from `services.mfa.methods.totp.secretsKey`
or derived from `auth.adminAccessKey`. The MFA profile and session store now carry
the `method`/`totp` state and a per-session attempt counter; the API layer resolves
the method per user, sets `confirmedAt` at confirm, persists `lastUsedStep` at verify
before releasing the token, and enforces a 5-attempt session limiter (all methods).

## events: harden SQLite duplicate-id detection + add concurrent duplicate-creation coverage

The SQLite events store recognised a duplicate `id` insert by an exact match on
the driver's error message string. That is brittle: if the message shape ever
changes, the branch would silently fall through to `unexpected-error` (a 500)
instead of `item-already-exists` (409). It now matches on the stable SQLite
extended result-code (`SQLITE_CONSTRAINT_UNIQUE`) scoped to the id constraint by
substring, in both `create` and `update`. No API-facing behaviour change: a
duplicate event id still returns 409 `item-already-exists`, on the concurrent
path as on the sequential one. Added Pattern-C coverage (`[EDUP1..3]`: concurrent
HTTP smoke, engine-contract, mall pass-through) exercising both engines, since
the events chain has no existence pre-check and relies entirely on the store
constraint mapping.

## fix(cmc): clear a withdrawn subject from an open-link capability on revocation

An open-link capability records each accepter in
`clientData.cmc.capability.acceptedBy` to dedup re-clicks. Nothing cleared that
record when the relationship was later revoked, so a withdrawn subject stayed
listed and could not re-consent through the same link. The revoke paths now
clear the matching accepter entry (only that one — co-accepters are preserved,
and the capability `state` is never touched): the requester's local revoke
(`handleRevoke`), a raw `accesses.delete` of the relationship (the delete
post-hook, which gains an optional `mall` dep), and a new `handleIncomingRevoke`
wired into the dispatch middleware for the peer-delivered case (local-only, no
outbound, with a legacy bridge that recovers the capability id from the revoke's
`offerEventId` for relationships minted before the id was stamped). The
back-channel access now carries `capabilityId` so these paths can correlate the
relationship to its capability.

## fix(backup): integrity verification no longer reports `[OK]` when it verified nothing

`--verify-integrity` (and the standalone `bin/integrity-check.js`) derived its
verdict solely from error counts, so a run that checked nothing — integrity
inactive for a store, or the store unavailable — was reported identically to one
that verified everything clean (`[OK] <user> — events=0 accesses=0`, exit 0). The
integrity report now carries a per-store status (`checked` / `inactive` /
`unavailable`) and a top-level `verified` flag, and both CLIs distinguish
`[OK]` (verified clean) from `[NOT VERIFIED]` (nothing to compare against);
`ok` keeps its error-free meaning. New exit codes: `1` an integrity failure was
found (backup restore rolls it back), `2` restored/checked but could not be
verified, `0` fully verified clean. A restore whose verification is not fully
green now keeps its backup source (never runs `--delete/move-on-success`), and a
`bin/backup.js` restore that rolled a user back now exits non-zero instead of 0.

## fix(storage): access integrity-preserving update/delete are now atomic

The integrity-preserving `updateOne`/`delete` on the accesses store wrote the
row hash-less in one statement and restored the hash in a second, as two
separate autocommitted round-trips. A concurrent full-store integrity scan on
another connection that landed between the statements observed the row without
its integrity hash and reported "access has no integrity property" — a
load-dependent false alarm (e.g. a back-channel data-grant update racing a
scan). Both statements now run inside a single transaction per engine
(PostgreSQL and SQLite), so no other connection can observe the intermediate
hash-less state, and a failure rolls back instead of leaving the row hash-less.
The accesses store also now requires its integrity reference at construction
(no silent inert fallback).

## fix(reconcile-user-cores): report names that cannot be healed due to a cross-core conflict

`reconcileUserCoreMap` now returns a `conflicts` list naming each local user or
alias whose routing row points at a DIFFERENT core (owned locally but claimed
elsewhere). Such names are never overwritten — they need manual operator
resolution — and were previously invisible: the tool silently declined to heal
them, so a dry-run counted them as would-be heals while apply healed nothing,
making the two disagree. The classification is now consistent across dry-run and
apply, and `bin/reconcile-user-cores.js` prints each conflicting name and the
core it is routed to.

## fix(multi-core): username checks and reservations must be platform-wide, not per-core

On a multi-core platform every username check read only the core-local user
index, so a username hosted on a DIFFERENT core reported as available: each core
answered `GET /reg/:username/check_username` with `reserved: false` for names it
did not host, and the registry hostname round-robins across cores, so a client
got a wrong answer roughly half the time. Registration, the `/system/users`
reservation endpoint, and `account.changeUsername` shared the same blind spot,
so a name already hosted elsewhere could be registered or renamed into on a
second core, silently repointing the original user's routing. See
https://github.com/pryv/open-pryv.io/issues/122.

A new platform-wide existence check consults the shared name-to-core map on
multi-core (single-core is unchanged by construction), and all the availability
call sites now use it. Registration reserves the username atomically for the
creating core (a redirecting core no longer writes the mapping, so a forwarded
registration is never pre-rejected), and `changeUsername` claims the new name
atomically as its cross-core collision gate. The name-to-core map is now kept
truthful: deleting a user (and each of its aliases) frees the routing row on
every core, and a failed registration releases its claim. A new operator tool,
`bin/reconcile-user-cores.js`, heals historical drift per core (removes
self-pointing rows with no local user, recreates missing rows for local users;
never touches rows owned by other cores). The engine layer gains an atomic
`setUserCoreIfNotExists` (claim-or-confirm) on both PostgreSQL and rqlite.

While here, two adjacent defects were fixed: registration now rolls back a
unique-field reservation if a later field in the same request conflicts (an
earlier value no longer stays reserved with no user behind it), and the
`DELETE /system/users/:username?onlyReg=true` admin route now deletes platform
fields through the mode-aware layer (the previous raw path read a unique
field's value from an indexed row and bypassed hashing, so it left the unique
row behind and broke outright in hashed piiMode).

## fix(backup): stop O(n^2) re-gzip that hung backups on large compressible collections

`writeChunkedJsonlFiles` sized chunks in compressed mode by probing
`gzip(whole accumulated buffer)` on every item once the raw size passed
`maxChunkSize`, and flushed only when that probe exceeded the limit. For highly
compressible data (audit logs, repetitive events) the gzip of the whole buffer
stayed under the limit, so the flush never fired: the buffer grew without bound
and the entire growing buffer was re-gzipped on every item, i.e. O(n^2)
synchronous compression that never completed. A full backup hung at ~100% CPU on
the first user with a large, compressible collection and never wrote a manifest
(issue #121). Chunks are now sized by raw (pre-gzip) bytes and compressed once at
flush, so total gzip work is linear and the in-memory buffer is bounded to one
chunk. `maxChunkSize` (and the `--max-chunk-size` CLI flag) now caps raw bytes
per chunk; gzip output stays at or below that, so on-disk files remain within the
target while compressible data yields smaller, more numerous chunks. See
https://github.com/pryv/open-pryv.io/issues/121.

## fix(platform): make Platform.init() idempotent

`Platform.init()` guarded re-entry on the private `#initialized` field, but the
initialiser set the public `initialized` field instead, so the guard never
fired and `init()` re-ran its whole body (self-registration, core-URL cache
refresh, invitation-token seeding) on every `getPlatform()` call. That let
invitation-token seeding re-run mid-request whenever the platform config listed
tokens, seeding and then consuming a token into the platform database where it
persisted, which could make a later registration that reused the same token
fail with "Invalid invitation token". `init()` now sets the guarded field so
its body runs exactly once.

## chore(docker): migrate base image to node:24-slim

Switch the Dockerfile base from `node:24-bookworm` to the digest-pinned
`node:24-slim` (Debian bookworm-slim). The build steps are unchanged (python3 +
build-essential + curl are apt-installed explicitly and then purged), so the
native modules (better-sqlite3, sharp) and the baked-in rqlite binary are
unaffected: a fresh image build passes the runtime smoke checks (`rqlited
-version`, and `require` of both better-sqlite3 and sharp). Slim carries far
fewer OS-package CVEs: a same-database Grype scan of the base images drops
Critical 60 -> 8 and High 248 -> 21. The built image's residual findings are now
dominated by the application's JS dependencies rather than the OS layer.

## chore(supply-chain): dependency-audit gate, SBOM, image signing + provenance, hardened base image

The build pipeline now detects, gates, and attests the software supply chain.

**Added.**
- `scripts/audit-prod-deps` — a CI gate that fails the build on high or critical
  advisories affecting the shipped (`--omit=dev`) npm tree. Accepted advisories
  live in a documented, justified allowlist rather than being silenced.
- A CycloneDX SBOM of the source tree is emitted on every CI run and scanned
  with Grype (build fails on critical findings); released images carry their own
  CycloneDX SBOM.
- On release tags, the published image is signed with keyless (OIDC) cosign and
  carries a SLSA build-provenance attestation that pullers can verify.
- The Docker base image is digest-pinned and the rqlite download is
  checksum-verified before unpacking.

**Changed.** nodemailer bumped to 9, clearing the standing runtime advisories.

**Known bound.** The pinned `node:24-bookworm` base image still carries
OS-level CVEs that image scanners surface; a slimmer-base migration is tracked
separately. The claim here is detection, gating, and attestation, not a
CVE-free image.

## fix(socket-io): the periodic client-revoke sweep had never run

`revalidateConnections()` is implemented on `NamespaceContext`, but the
30-second timer in `socket-io/index.ts` calls it on the `Manager`. The call was
`undefined`, so every tick threw `manager.revalidateConnections is not a
function`. The throw was caught and logged at `warn`, which is why it went
unnoticed on deployed cores while emitting two warnings a minute per worker.

A socket authenticates once at handshake and never re-authenticates, so two
things can drop a revoked connection: the pubsub notification on an access
change, which works, and this timer, which is the backstop for when that
notification never arrives. Since a broker loss is exactly the case where it
does not arrive (see the pubsub-reconnect fix in the same series), the belt was
working and the braces had never been fastened.

`Manager` now implements `revalidateConnections()` as a fan-out over its open
namespace contexts, which is what the call site already assumed. `[SNRS1-3]`
pin the manager-level shape, the fan-out, and the empty case; without the fix
they reproduce the production `TypeError` exactly.

## feat(breach-scope): operator tooling to scope a breach from a compromised accessId

An incident responder who holds only a compromised `accessId` and a time window
can now produce the technical inputs for a breach notification (subjects
affected, records affected, categories of data by stream scope) without an O(N)
walk over every user or a fragile re-run of the historical query.

**Added.**
- A cluster-wide access reverse-index over the platform key/value store
  (`components/platform/src/accessIndex.ts`) mapping a bare `accessId` to its
  owning user plus minimal operational metadata (type, expires, created /
  last-modified, deleted). PII posture follows the existing hashing regime: in
  hashed mode the row carries the username HMAC token, never plaintext, and the
  secret access token is never stored. Subject erasure removes or tombstones the
  row. Populated by hooks at every access-creation site plus update / delete
  cascade; a `bin/backfill-access-index.js` script backfills and repairs.
- An admin-key-gated `GET /system/accesses/:accessId` that normalises composite
  `<base>:<serial>` ids and always returns revoked accesses (scoping a breach
  after revocation is the primary case).
- Read audit rows now carry `content.recordCount` (records the read delivered;
  `0` on empty reads, `1` for a single-event read, absent on writes and
  pre-change rows) and `content.scopedStreamIds` + `content.scopedStreamCount`
  (the streams the read was scoped to; a bare wildcard collapses to `['*']`, the
  id list caps at 100 while the count preserves the true total). A partial count
  from an aborted drain is labeled `recordCountIncomplete`. The fields ride in
  the audit `content` blob, so no schema migration.
- `bin/breach-scope.js`: a read-only, credential-free operator CLI run on the
  subject's home core. It resolves the owner, recovers the plaintext username
  locally in hashed mode, pulls the access's audit rows for the window, and
  renders a caveat-labeled report as JSON and/or Markdown, plus a
  `breachScopeReport` module that does the classification and rendering.

**Fixed.** Socket.io API calls produced no audit row at all; they are now
audited like HTTP calls (best-effort, never breaking the socket response). Batch
calls drain the result before auditing so streamed reads finish counting.

## refactor(observability): replace the vendor agent with an allow-list emitter

The optional APM integration is rebuilt around a single choke point instead of
an in-process vendor agent. Rationale, since it is the whole point: configuring
an agent that auto-instruments everything makes the data-protection posture a
property of that agent's evolving defaults, provable only by enumerating what
must not escape. Constructing telemetry ourselves makes it a property of two
readable files.

**Removed.** The `newrelic` optional dependency; the provider boot shim
(`bin/_observability-boot.js`) and its require from all five entrypoints; the
provider adapter/config directory; the dead log-forwarder module; the
`setTransactionName` / `recordCustomEvent` / `startBackgroundTransaction`
façade surface and its call sites, including the named-transaction table in
`API.ts` and the background-transaction wrapper in `CertRenewer`. Because no
library is being patched, the "must be the first require in the process"
constraint is gone with it.

**Added**, all under `components/business/src/observability/`:
- `schema.ts` — the allow-list: metric names, per-metric attribute keys, closed
  enums, and the method-id and error-code vocabularies registered at startup.
  Validation returns a drop reason rather than throwing.
- `emitter.ts` — the choke point. Validates, aggregates in memory (delta
  counters and fixed-bound histograms), batches on a timer off the request
  path, and drops-and-counts anything refused or unsendable under
  `telemetry.dropped`. Bounded buffers; a failing backend costs a counter.
- `sanitizeError.ts` — class name plus stack frames, absolute paths rewritten
  repository-relative, frames from outside the repository discarded, and the
  message never forwarded.
- `errorRegistry.ts` — reuses `ErrorIds` as the code vocabulary, so emitted
  codes are the ones the API already documents; decides which failures deserve
  a stack (5xx, unexpected, unclassifiable) versus counting only.
- `otlp.ts` — OTLP/HTTP JSON payload builders, hand-rolled. No vendor SDK and
  no OpenTelemetry SDK: an SDK is precisely the kind of dependency that
  auto-instruments and widens the surface unnoticed.
- `startup.ts` — starts the emitter from the environment master resolved.

**Wiring.** `API.call` is the single instrumentation site: method id, outcome
and duration are all known there, and it serves HTTP and socket calls alike.
`Application.initiate` starts the emitter after the routes are registered,
because the method registry *is* the emitter's vocabulary. `Platform`'s
observability config swaps the vendor key for `otlp-endpoint` plus an encrypted
`otlp-headers` map, which is what makes the backend interchangeable.

**Two defects that only a deployment surfaced**, both fixed, and both worth
recording because they are the failure grammar this layer was rebuilt to
retire: telemetry that reports success while emitting nothing.

- **The emitter attached with an empty vocabulary.** API method modules
  register in `Server.registerApiMethods`, which runs after
  `Application.initiate`, where startup had been placed — so the emitter
  came up knowing zero method ids and would have refused every datapoint as
  `unknown-method-id`. The deployed log line read `telemetry emitter active
  (0 methods)`. Startup moved to the end of `registerApiMethods`, and
  `startFromEnv` now REFUSES to attach on an empty vocabulary with a legible
  reason rather than activating inert. `[OB11]` pins the refusal. The local
  suite could not have caught this: its tests hand the vocabulary in
  explicitly, and nothing asserted that the real wiring supplies one.
- **A rising `telemetry.dropped` said nothing about what was refused.** The
  drop path now names the offending value in the LOCAL log alongside the
  reason. Local logs already carry identifiers, so this adds no exposure, and
  it never becomes part of a payload.

**The reporting interval is now a real control.** It was hard-coded while the
documentation already told operators they could widen it to reduce the
low-traffic correlation residual. `observability set-interval <seconds>`
stores it in PlatformDB, master resolves it with the rest of the posture,
workers receive it, and the emitter clamps it to 60-3600 so a
misconfiguration cannot make individual activity finely observable. Default
raised 60s to 300s.

**Tests.** `[OBS1]`-`[OBSQ]` (business unit suite) are the filter proof: they
ask the validator what it decided for accepted *and* refused inputs, including
a fuzz pass over identifier-shaped keys and values, with a legitimate datapoint
pinned in each block so the suite cannot pass by dropping everything. `[OB01]`-
`[OB10]` cover config resolution, encrypted round-trip, worker env propagation
and startup refusal; `[OC01]`-`[OC08]` cover the CLI.

## fix(config): invalid-config problems now mirror to stderr so a fresh-deploy exit is diagnosable

On a fresh deploy the boiler logger's only sink is a log file that may not exist yet; an invalid config then produced `exit 1` with no output at all, forcing operators to wrap `process.exit` to find the caller. `config-validation.js` now factors the reporting into `reportProblems()`, which writes the header + every problem to stderr (tagged `[config-validation]`) in addition to the logger, before `load()` exits — stderr always reaches the operator (terminal, systemd journal, container stdout). Unit test `[CVSE-01]` asserts the mirror. Also: `tools/performance/README.md` now names rqlite instead of the removed "platform" SQLite engine.

## fix(filesystem): remove the dead `attachmentsDirPath` config knob

`storages.engines.filesystem.attachmentsDirPath` was declared required in the engine manifest and set in every config file, but read by no code path: event attachments co-locate with per-user data under the user local directory (`storages.engines.sqlite.path`) via `UserLocalDirectory.getPathForUser(userId, 'attachments')`. The knob was a leftover from before that refactor and actively misleading — `paths-config` and `production-config` pointed it at a separate directory that stayed empty. Removed from the manifest, default/production config, `paths-config` and `bin/init.js` (kept mirrored), documented the co-location in `userLocalDirectory` + the manifest previews description, and scrubbed the stale INSTALL.md examples (including the encrypted-volume one that recreated the empty-directory trap). No behaviour change — `getPathForUser` is untouched, so attachments land exactly where they already did; `manifest.configuration.fields` is declarative (not validated), so removing the field is inert.

## fix(observability): the agent never loaded its config file, the high-security opt-in was dead code, and the posture is now test-pinned

Three internal gaps behind the operator-visible scrubbing change.

**The agent never loaded the config file.** It discovers configuration by
scanning `NEW_RELIC_HOME` for exactly `newrelic.js`, `newrelic.cjs`,
`newrelic.mjs`, or whatever `NEW_RELIC_CONFIG_FILENAME` names, and otherwise
falls back silently to environment variables and built-in defaults. The config
lived in `newrelic.ts`, which is invisible to that scan, and the provider boot
module only calls `require('newrelic')` without referencing it. Verified against
the pinned agent's own loader: with the directory as it was, the agent resolved
`attributes.exclude: []`, `record_sql: 'obfuscated'` and
`application_logging.forwarding.enabled: true`. The configuration is now in
`newrelic.cjs` (`.cjs` because the package is ESM and the agent uses `require`),
with `newrelic.ts` re-exporting it so callers and tests read the same object.
`[OBSC5]` asks the agent's loader what it resolved, so this class of gap fails a
test rather than passing silently: every other assertion in the suite inspected
our own exported object and was happy throughout.

**The high-security opt-in never worked.** The worker-env builder read
`obs.newrelic.highSecurity`, but the platform config resolver never returned
that field and no CLI command could set it, so the corresponding environment
variable was always `false` regardless of operator intent. The resolver now
reads a `newrelic-high-security` platform row (stored in the clear: it is not a
secret, and operators compare it across cores), a local YAML override wins over
it exactly as it does for `enabled`, and `observability newrelic
set-high-security` writes it. Covered by `[OBHS]`-`[OBHS4]`, which assert the
row reaches the resolved config and the worker environment rather than just the
database.

**Agent config constants are now test-pinned.** The exclusion list, URL
obfuscation pattern, `record_sql: 'off'` and the log-forwarding default are
quoted verbatim in customer-facing data-flow documentation, so `[OBSC]`-`[OBSC4]`
assert each of them. A future edit that loosens the posture now fails a test
instead of silently contradicting published documentation. `[OBSC4]` loads the
config in a child process on purpose: the log-forwarding default is evaluated at
module load and these modules load through ESM interop, so clearing the module
cache in-process does not re-evaluate them.

**Diagnostics.** `observability show` now prints the high-security state and a
summary of what is and is not sent to the provider, and reports the
log-forwarding line conditionally since it cannot observe the service process's
environment from another shell. When storage engine start-up fails, the command
now explains that engine start-up opens the user-data connection before it
reaches the platform database, instead of surfacing a raw driver authentication
error that sends operators looking in the wrong place.

## fix(messages): pubsub workers now reconnect after the broker is lost

The internal TCP pub/sub bus (used, among other things, to broadcast cache
invalidations across workers) had no reconnect path. A worker that lost its
connection to the broker — because the broker process crashed, was redeployed
or recycled, or because the worker lost the startup race and its first connect
failed — stayed disconnected for the rest of its lifetime, logging only a
`warn`. Since access-cache invalidations travel over this bus, a disconnected
worker never dropped its cached copy and could keep serving a revoked access
indefinitely; on a clustered deployment with requests spread across workers,
whether a deleted token still worked became a coin flip until a full restart.

Clients now reconnect with capped exponential backoff, re-run broker election
on each attempt (so a survivor takes over the freed port when the elected
broker dies), and re-send their subscriptions once reconnected. A failed
initial connect no longer strands the module in permanent local-only mode, and
a worker that has genuinely lost the bus now logs at `error` rather than `warn`.
No API or behavioural change on the healthy path. Covered by regression tests
that kill the broker mid-run and assert delivery resumes.

## fix(api): an API method that fails asynchronously no longer hangs the request

The method-chain runner ran each function inside a synchronous `try`/`catch`
without observing the promise it returned. A function that threw *after* an
`await` therefore rejected without anyone noticing: `next` was never called,
the callback never fired, and the HTTP request hung forever with no response
and a leaked socket — reproducible with a single request from any valid token
via `GET /streams?parentId=:<unknown-store>:foo`, where the store lookup
throws past an await. Such failures now propagate normally and return an
error response. A late rejection arriving *after* the chain has already
advanced is logged instead of advancing it a second time. No change on the
healthy path; failures that previously hung now behave like any other error.

When integrity is active for accesses, `AccessesPG` / `AccessesSQLite` now
assert, at write time in `applyDefaults`, that the access being persisted
carries a computed `integrity` value. If the integrity step is silently
skipped (for example because the storage layer was constructed without a
real integrity reference and fell back to the inert stub), the write now
fails immediately with a diagnostic error naming the access, the process id
and whether a real integrity reference was injected — instead of the gap
surfacing one operation later as an "access has no integrity property"
whole-store scan failure that is hard to trace back to its origin. No API
or behavioural change on the healthy path; this only makes an otherwise
silent inconsistency loud at its source. Covered by unit tests on both
engines.

## chore(init): default auth UI is now app-web-user-account

The `bin/init.js` config wizard and `bin/check-config.js` now default
`access.defaultAuthUrl` / `auth.passwordResetPageURL` to the
`app-web-user-account` React app (routes `/auth`, `/reset-password`) instead
of the deprecated `app-web-auth3` (`/access/access.html`, …). Fresh installs
point at the current reference auth+account web app out of the box. No runtime
API change; existing deployments are unaffected (their configured values are
untouched).

## feat(cmc): access-permission gates on all access-mutating lifecycle triggers + chain checks in handlers

CMC orchestration previously treated `consent/{accept,scope-update,revoke}-cmc`
as authoritative user consent regardless of which access wrote them: an app
token with `:_cmc:apps:<app>:*, contribute` could write a `consent/accept-cmc`
event whose `capabilityUrl` pointed at a colluding requester offering
`permissions: [{streamId: '*', level: 'manage'}]`, and the recipient's plugin
would dutifully mint a `shared` data-grant access on the user with `*/manage`
— no consent UI shown, no user-presence guarantee. The fix layers an
events.create gate for the access-mint/widen triggers, an access-permission
gate inside the revoke handler, and defense-in-depth chain checks in all
three orchestrators that mutate access state.

### Token-class gate (mint + widen — accept + scope-update)

`cmcAcceptAccessGateHook` (`components/cmc/src/cmcAcceptAccessGate.ts`) is a
new `events.create` middleware. It rejects `consent/accept-cmc` and
`consent/scope-update-cmc` writes when `context.access.isPersonal()` returns
false, with `cmc-accept-requires-personal-token` (400 invalid-operation,
CMC id at `error.data.id`). Plugin-managed accesses
(`clientData.cmc.kind === 'capability'` or `clientData.cmc.role === 'counterparty'`)
are explicitly exempted so the cross-platform handshake — bob's capability
POST to alice's `:_cmc:_internal:responses:<capId>` and counterparty
deliveries via the shared data-grant pair — continues to work. Reuses
`AccessLogic.isPersonal()`; no parallel "is personal" implementation.

### Access-permission gate (revoke)

Revoke is a contraction, not an escalation — the access being deleted bounds
the impact. `consent/revoke-cmc` is NOT in the events.create gate; instead
`handleRevoke` calls `triggerAccess.canDeleteAccess(target)` before each
`mall.accesses.delete` (data-grant + counterparty). This is the same
primitive `accesses.delete` uses, so the existing `selfRevoke` feature
permission carries over:

- a personal token always passes;
- a relationship's data-grant access can be used by its holder to self-revoke (default `selfRevoke: allow`) — no auth-page bounce needed;
- an app token that created the access can revoke it;
- everything else is rejected with `cmc-revoke-forbidden`.

Peer-delivered revokes never reach `handleRevoke` (dispatch's
`isPeerDeliveredEvent` short-circuit on `OUTBOUND_LOOPABLE_TYPES` returns
`'skipped'` first), so the check doesn't interfere with cross-platform
delivery.

### Defense-in-depth chain checks inside the access-mutating handlers

The api-server's `accesses.{create,update,delete}` routes enforce
`access.can{Create,Update,Delete}Access(...)` in `applyPrerequisitesFor{...}`,
but the CMC plugin used to call `mall.accesses.*` directly — bypassing those
checks. All three handlers now run the same primitive before the
storage-layer call, no parallel implementation:

- `handleAccept` → `triggerAccess.canCreateAccess(dataGrantPayload)` before `mall.accesses.create`. Failure: `cmc-insufficient-permissions`.
- `handleSystemScopeUpdate` → `triggerAccess.canUpdateAccess(target)` + `triggerAccess.canCreateAccess({permissions: mergedPerms, type: 'shared'})` before `mall.accesses.update`. Failure: `cmc-insufficient-permissions`.
- `handleRevoke` → `triggerAccess.canDeleteAccess(target)` (see above) before each `mall.accesses.delete`. Failure: `cmc-revoke-forbidden`.

The trigger-writer's `AccessLogic` is plumbed through the dispatch's
per-request deps (`triggerAccess: context?.access`) so the handlers can reach
it. `handleIncomingAccept`'s back-channel mint stays on direct
`mall.accesses.create` — its permissions are bounded by the original
request, which is chain-checked requester-side at publish time.

### Test coverage

- `[CMCAUTH-*]` 10 unit + 8 integration — the events.create gate (now covers accept + scope-update; revoke moved to a separate suite).
- `[HR-AUTH-*]` 5 unit — `handleRevoke.canDeleteAccess` matrix (personal pass, self-revoke pass, total-no reject, partial reject, skip-when-no-triggerAccess).
- `[HS-AUTH-*]` 4 unit — `handleSystemScopeUpdate` chain check (personal pass, canUpdate=false reject, canCreate=false reject, skip-when-no-triggerAccess).
- Existing cross-platform handshake (`[CMCHS-*]` 14 tests) + the full CMC integration surface stay green.

User-facing impact: see `CHANGELOG-v2.md` "BREAKING — CMC trigger writes
that mint or widen accesses now require a personal token; revoke is
access-permission-gated" for the wire-level error contracts + the
`@pryv/cmc.requestAccept` / `requestScopeUpdate` hand-off helpers. No
`requestRevoke` helper is needed — apps holding the relationship access
self-revoke directly via the existing `cmc.revokeAcceptance` /
`cmc.revokeRelationship` calls.

## feat(oauth2): foundation component — discovery doc, scope/error/client registries, PlatformDB keyspaces, app-account CLI

New top-level component `components/oauth2/` lays the groundwork for the OAuth 2.0 authorization-server surface. No public auth flow yet — `/oauth2/authorize` + `/oauth2/token` arrive in a follow-up — but the substrate is fully wired:

- **`.well-known/oauth-authorization-server`** (RFC 8414) discovery doc is served from every core. The `issuer` + endpoints advertise the load-balancer-facing service URL, NOT per-core URLs, so the operator MUST keep the new `oauth.*` config block in sync across cores in a multi-core deployment. Discovery doc advertises `response_types_supported: [code]`, `code_challenge_methods_supported: [S256]` (PKCE mandatory, no plain), `authorization_response_iss_parameter_supported: true` (RFC 9207), and the configured `grantTypesSupported` (starts with `authorization_code`; later milestones add `refresh_token` + `client_credentials`).
- **Pluggable scope-parser registry** (`registerScopeParser(namespace, parser)`) shipping with the `pryv:` namespace registered (`pryv:read` / `pryv:write` / `pryv:manage`). Future namespaces (e.g. SMART on FHIR) layer on as plugins without migrating persisted scope data.
- **Hand-maintained Pryv `error.id` → RFC 6749 §5.2 error-enum map** at the endpoint edge; unmapped error.ids fall through to `invalid_request` rather than leaking Pryv-specific strings to OAuth clients.
- **App-account client registry** backed by a new cluster-wide PlatformDB keyspace `oauth-client/<clientId>` (allowed by the no-credentials-in-PlatformDB invariant — client_secrets stay on the app account's home core). Cross-core `/oauth2/authorize` validates client metadata without round-tripping to the app's home core. Exact-string redirect-URI matching with the loopback-port carve-out (RFC 8252 §7.3) — no regex, no prefix matching.
- **New PlatformDB ephemeral keyspaces** `oauth-code/<coreId>/<code>` (600 s TTL, single-use) and `oauth-refresh/<coreId>/<token>` (sliding 30 d, hard-cap 90 d absolute). The `coreId` prefix locks codes + refresh tokens to their issuing core (the wrong-core path will server-side-forward `/oauth2/token` in a follow-up milestone — vanilla RFC 6749 clients never see the cross-core hop).
- **`bin/oauth-client.js`** operator CLI for app-account promotion in `curated` registration mode (the only supported value in this milestone; `oauth.clientRegistration.mode: open` is rejected at config validation). Subcommands: `create <username>` (promotion-only — refuses if the user account doesn't already exist), `show <clientId>`, `list`, `update <clientId>`, `revoke <clientId> --yes` (the `--yes` gate is intentional operator-footgun protection).
- **`WWW-Authenticate: Bearer`** + **`DPoP`** challenge builders for the middleware layer's 401 responses (RFC 6750 §3); the middleware wire-up arrives with the public flow.
- **OAuth audit-event helper** (`audit.ts`) defines the event-type catalogue (`oauth.consent.{shown,granted,refused}`, `oauth.code.{exchanged,reused}`, `oauth.token.issued.<grant_type>`, `oauth.token.refreshed`, `oauth.token.revoked`) — emission lands when the public flow does.

Covered by `[OAUTH-SCOPE]` `[OAUTH-ERR]` `[OAUTH-CLIENT]` `[OAUTH-WK]` (component unit tests) and `[PLKV]` `[OAUTH-STORE]` (PlatformDB conformance — both engines).

## feat(multi-core): cores join as non-voters by default, so adding a core can't take an existing core offline

Adding a core could take a previously-healthy core's control plane **offline**. A new core joined the Raft cluster as a **voter** immediately, so a two-core cluster ran at 2-of-2 quorum: if the new core (or any core) then became unreachable — crash, restart, redeploy, transient network — the survivor lost majority, stepped down, and platform reads/writes stalled. Under container orchestrators this was easy to trip, because a zero-downtime health check could start a new core, let it ack and join as a voter, then stop the container — stranding an unreachable voter. Two further snags made the documented join fail or surprise operators: the bootstrap ack pinned the cluster CA (so it failed against a core whose API is fronted by a public/ACME cert), and there was no guidance on the quorum math.

A joining core is now a **non-voter by default**: it replicates the platform DB and transparently forwards writes to the leader, but does not count toward quorum or vote in elections, so an unreachable joiner can never stall the cluster. The first/single core stays a voter (a lone non-voter cannot elect a leader). Concretely:

- `bin/master.js --bootstrap` defaults to a non-voter join; pass `--bootstrap-as-voter` to join as a voter, which you should only do when building a **3-or-more-voter** HA cluster. `core.nonVoter` (default `false`, set automatically for bootstrap joins) drives `rqliteProcess.buildArgs()`, which emits `-raft-non-voter` and omits `-bootstrap-expect` (the two together are fatal in rqlited). DNS-based peer discovery is unchanged.
- `--bootstrap-ack-trust-system-ca` verifies the ack against the system CA store instead of pinning the cluster CA, for the common case where the existing core's API origin presents a public/ACME certificate. The one-shot join token remains the authenticator.
- `bin/bootstrap.js promote-core <id> [--force]` promotes a non-voter to a voter: it checks the target is a reachable, caught-up non-voter, refuses to create a fragile two-voter cluster without `--force`, then removes it on the leader so it can rejoin as a voter (rqlite has no in-place promotion).
- `SINGLE-TO-MULTIPLE.md` documents the quorum math (never run exactly two voters; use 1 voter + non-voters, or ≥3 voters), a topology→role preset table, the orchestrator deploy contract (disable zero-downtime health checks for cores that bind privileged ports directly, or front with nginx), and a `peers.json` single-node recovery note.

Covered by `[RQARGS]`, `[APPLYBUNDLE]` and `[BOOTSTRAPCLI]` unit tests. (open-pryv.io#99)

## fix(rqlite): embedded rqlited no longer leaves the Raft cluster on shutdown

`rqliteProcess.buildArgs()` passed `-raft-cluster-remove-shutdown` unconditionally, so every node removed itself from the cluster membership whenever its process stopped. A process stop is not a decommission: crashes, upgrades, and container reschedules all trip it, so multi-core clusters shrank on every restart and were fragile under orchestrators that recycle containers routinely (the single-core case re-bootstrapped its lone node, which masked the bug in the common deployment). The flag is removed — a restarting node keeps its membership and rejoins via its existing node id and Raft log; permanently removing a node is now strictly a deliberate operator action, not a side effect of the process exiting. The per-worker parallel-test launcher carried the same flag and is cleaned up too. `[RQARGS]` argv tests updated, with a regression assertion that the flag is never emitted (single- or multi-core); the two-node mTLS cluster integration test confirms cluster formation + replication are unaffected. (open-pryv.io#98)

## fix(backup): audit logs are now actually included in `bin/backup.js` output

`BackupOrchestrator` was calling `auditStorage.forUser(userId).exportAllEvents()` without awaiting `forUser` — which returns `Promise<UserAuditDatabase>` per the interface contract. The unawaited Promise has no `.exportAllEvents` method, so every per-user iteration threw `userAudit.exportAllEvents is not a function`. The surrounding `try/catch` downgraded the failure to a `warn`, and the backup completed `EXIT=0` with **zero audit data** for every user. This had been live since `464ce266` (the events-export fix that first allowed the audit step to be reached). Restore from such backups silently dropped the audit trail — a problem for operators relying on it as part of their retained record.

The fix adds the missing `await` and replaces the orchestrator's inline `AuditStorageLike` typedef with an import of the real `AuditStorage` interface, so a future drift between the orchestrator and the storage contract becomes a typecheck failure instead of a silent runtime warn. The catch is removed: when `auditStorage` is configured and the export throws, the backup now fails loudly (non-zero exit) — the silent warn was exactly how this lasted from `464ce266` to today. Operators who run without audit (engine declares no `auditStorage`) are unaffected — the `if (this.auditStorage)` guard already returned early there.

Audit data exported this way is intentionally raw engine rows (snake_case on PG, per the `UserAuditDatabase.exportAllEvents()` contract used for migration round-trip). The orchestrator's `_filterByTimestamp` does not see camelCase timestamps on those rows and falls to "no timestamp — always include", which means audit data is currently exported in full on every backup (not incremental). Promoting audit to incremental needs a parallel camelCase export surface and is out of scope for this fix. Regression coverage at `[BKP-SHAPE-AUDIT-01..03]` pins the missing-await shape so it cannot return silently.

## chore(audit): drop the legacy /audit/logs route plumbing

Removed the route handler, the `audit.getLogs` method + its parameter schema, and every registration site (`Paths.Audit`, `application.ts` route wiring, `server.ts` method wiring, the `audit.getLogs` entry in the audit `ApiMethods` list, and the two test-helper registrations). The audit datastore is untouched: recording, the `:_audit:` store, `auditUserStreams`/`auditUserEvents`, syslog, and the storage interfaces all stay — `events.get` over `:_audit:` is the supported (and now sole) read path. Audit acceptance tests were repointed to `events.get` (the deleted `legacy-route.test.js` is fully covered by the existing `[ASTE]` events.get suite); `Audit.test.js` reads audit logs through a dedicated personal "audit reader" access and filters out its own self-audited reads. Dead `isAuditActive` field in `server.ts` and dead `auditLogs` field in `Result.ts` removed.

## fix(backup/test-infra): engine events stores + parallel-checkout test hygiene

- Both storage engines now expose `storageLayer.events.exportAll` returning canonical (camelCase) event objects — the exact shape `events.importAll` consumes — and the backup/restore orchestrators plus the integrity check go through that store instead of querying engine databases directly. This fixes the PostgreSQL full-backup crash (raw driver result object forwarded as the events array) and the SQLite events black hole (no export, no-op import, and `iterateAllEvents`/`events.clearAll` reading an `events` table in the per-user baseStorage file while live events live in the per-user dataStore file — the teardown integrity pass silently covered zero events). Live round-trip tests cover export/import/clear/iterate on both engines.
- `just clean-test-data` resolves PG/rqlite host+port from env overrides, then `config/test-config.yml` (where parallel checkouts actually carry their port offsets), then canonical defaults — previously an offset checkout reset ANOTHER checkout's databases while leaving its own dirty. The rqlite full state reset now keys on the local pidfile (any port) and restarts on the same ports; the keyValue-wipe fallback curl gets `--max-time 10` (an unresponsive rqlited once stalled the recipe for 40 minutes). `rqlite/scripts/start` accepts `RQLITE_HTTP_PORT`/`RQLITE_RAFT_PORT`.
- The per-test platform-vs-repository integrity-check failure now names the usual cause and remedy (stale test DBs from another suite or an aborted run → `just clean-test-data`) instead of a bare "Check should be empty" dump.

## chore(deps): dev-tooling refresh — zero npm-audit vulnerabilities, zero install deprecation noise

Dev-dependency refresh; no production dependency changed. mocha 10→11, nyc 15→18, sinon 14→22, superagent 8→10, supertest 6→7. The `temp` package is replaced by a native `os.tmpdir()` path in the test-helpers instance manager. The vendored boiler component drops its unused `semistandard` lint setup (linting is covered by the repo-wide neostandard config). New `diff: ^8.0.3` override clears the jsdiff DoS advisory that mocha 11 still pins. `npm audit` reports 0 vulnerabilities; a fresh `npm ci` now prints a single deprecation line (`glob@10`, pinned by latest mocha) instead of fifteen.

## fix(storage): SQLite literal escaping + cross-process PG schema-init serialization

Storage-layer and registration robustness fixes, no API impact:

- User registration now compensates on failure: the platform reservation
  (unique/indexed account fields, written first for cross-core uniqueness)
  plus any partially-created local data are rolled back when the local
  side of the creation fails, and the original error is rethrown. A failed
  attempt no longer blocks re-registration of the same unique values nor
  leaves platform-vs-repository inconsistencies behind.

- SQLite column-condition literals now escape `'` by doubling (`''`) instead of backslash (not an escape character in SQLite) — a value containing a quote produced malformed SQL in the legacy coercion path. Covered by live round-trip tests including injection-shaped values. The `streamIds` FTS MATCH path was audited and is safe by construction (quotes and backslashes are forbidden streamId characters).
- PostgreSQL schema DDL is serialized across processes with an advisory lock: two servers booting together against the same fresh database (e.g. API + HFS in the integration suite) raced the idempotent `CREATE TABLE IF NOT EXISTS` and PostgreSQL failed one of them with a `pg_type` unique-constraint error.
- The SQLite engine now enforces the webhook-url uniqueness PG gets from `idx_webhook_url` (per access, live rows only) — duplicate webhook creation returns the documented 409 under both engines, and the collision test is re-enabled.

Companion test-infra fixes: the lib-js integration suite now boots HFS correctly (its CommonJS launcher crashed as ESM on every spawn), forwards WebSocket upgrades through the HTTPS test proxy, supports port overrides for parallel local servers, and `just clean-test-data` fully resets rqlite raft state (stale raft replays previously resurrected ghost platform entries and degraded the local api-server matrix).

## chore(lint): one type name, one meaning — canonical-noun guard

A type name now has exactly one meaning across the tree, enforced by lint. `just lint` fails when a TS source declares a local `type`/`interface` whose name collides with a canonical type (the AGENTS.md "Canonical type homes" table) — the error message points at the import instead. Implemented as `no-restricted-syntax` entries in `eslint.ts-any.config.js`; only the canonical-home files themselves are exempt. Naming rules: local structural views are `XxxLike`, engine rows `XxxRow`, domain-distinct concepts get their own name; when several shapes compete for a bare noun, the API-facing (wire) shape owns it.

A companion ratchet (`scripts/open-type-ratchet`, chained into `just lint`) pins the count of open index signatures (`[k: string]: unknown`) in production sources at 228 — it may only go down. Open index signatures disable typo detection on property reads; new shapes must enumerate their fields unless the openness is load-bearing (dynamic key access, passthrough, the open event data model).

Shipped in two passes, all type-only (no runtime change): first the guard plus three drift fixes (PG/SQLite engine entrypoints import `UserOrId` instead of carrying identical copies; the mail helper's `Callback` renamed `MailCallback`; five dead type declarations dropped from `Result.ts`), then a 40-site sweep renaming every remaining bare-noun local (`Event`→`EventLike`, `Stream`→`StreamLike` or direct `StoredStream` use, `Access`→`AccessLike`/`AccessRef`, `Permission` locals replaced by canonical `StreamPermission`/`FeaturePermission` imports where identical, `StreamQuery`→`StreamQueryLike`/`StreamGetOptions`, `Mall`→`MallStreamsOnly`/`MallLike`, `LogFn`→`LogLine` or boiler imports, `ConfigLike`→boiler imports, `AuditEvent`→`AuditEventLike`, `Query`→`SeriesQuery`, plus singles) and a dead duplicate access view removed from the webhooks methods.
## Diskless support — internal changes

- `DBpostgresql` (PG PlatformDB) rewritten from a dormant partial implementation on the pre-2026 `platform_unique_fields` / `platform_indexed_fields` tables (never declared in the engine manifest, no production caller) into a complete PlatformDB on a single `platform_kv` table, key-namespace-identical to the rqlite engine. The legacy two-table DDL is removed from the PG schema; existing deployments keep the (empty, unread) tables until dropped manually.
- `PlatformDB.exportAll()` in both engines now exports only the `user-unique/` + `user-indexed/` namespaces — the previous bare `user` prefix also matched `user-core/` rows, which `importAll` would corrupt into bogus keys (dormant: no production caller before `bin/migrate-platform.js`).
- `createMigrationRunner` only collects migration capabilities from engines selected for at least one storage type — an unselected rqlite engine would otherwise be probed while no rqlited runs.
- `[PGPF]` PlatformDB conformance now instantiates the PG implementation directly (it previously exercised the rqlite-backed barrel instance under the PG matrix); new `[PSEL]` barrel engine-selection test, `[CVPE]` boot-guard tests, `[S3EF]` S3 EventFiles conformance (skips without a reachable endpoint), `[CENV]` config-to-env round-trip tests.

## refactor(types): typed inheritance seam on the storage engine classes

The per-store engine classes (Accesses/Streams/Webhooks/Profile × PG/SQLite) used to extend their bases through an untyped `require()`, which made the parent type `any` and silenced all override-compatibility checking — the blind spot the `findDeletions` shadowing shipped through. The bases are now generic over the stored item shape (`BaseStoragePG<T>` / `BaseStorageSQLite<TItem>`), declare `implements UserStorage<T>`, and every subclass extends through a typed require handle binding its item type (new `StoredWebhook` in `interfaces/_shared/domain.ts`). One cross-engine payload fix shipped with it (latent — no caller reads it): `AccessesPG.delete` in the integrity path now delivers `{ modifiedCount, integrityRecomputed }` like the SQLite twin, instead of the raw recompute result. Type-coverage floor unchanged at 81 (actual 81.97%).

## refactor(types): strongly-typed storage and data-access contracts

The storage interfaces, their engine implementations and the main callers now exchange real domain types instead of structural bags. All type-level — no runtime behavior changed (two deliberate exceptions below); both engine matrices and CI stayed green throughout.

**Contracts** (`storages/interfaces/**`):
- New `_shared/domain.ts`: `StoredEvent` / `StoredStream` / `StoredAccess` / `StoredPermission` / `SessionData` — the storage-side counterparts of the wire types in `business/src/types/public.ts` (wire vs stored vs engine-row are deliberately distinct).
- `UserStorage<T extends StoredItem>` is generic over the stored item; `iterateAll` now declares the generator shape both engines actually implement; the mongo-era `CollectionInfo.indexes` field and the dead `insertOne` options parameter are gone.
- `Sessions` / `PasswordResetRequests` / `UserAccountStorage` / `EventFiles` / `UserAuditDatabase` / `BackupReader`+`Writer` fully typed (migration docs are the mongo-era `_id` formats, named as such; audit sync/SQLite-vs-async/PG dual-mode modelled on all read methods).

**Data-access layer**: new `components/mall/src/types.ts` exporting `interface Mall` / `MallEvents` / `MallStreams` (classes declare `implements`); `MethodContext.mall` uses it; `DataStore.supports` strongly typed with `StoreSupports`.

**Callers**:
- CMC modules share one set of mall views + `CmcAccessLike` / `CmcClientData` in `cmc/src/_types.ts` (15 per-module Mall views and 10 access shapes collapsed; `OutboundDeps`/`FetchLike` declared once).
- api-server method contexts declare their scratch fields (events/account/streams families) instead of `[key: string]: any`; `auditIntegrityPayload` and `authorizationHeader` live on the base `MethodContext` (cross-component contracts); canonical `PryvRequest` carries the typed context.
- `UsersRepository` plumbing fields use the storage contracts; `PlatformOperation` exported from the platform component.

**Runtime-visible fixes shipped with the typing** (each found by the new types):
- `mall.events.updateStreamedMany` on a multi-store query now throws the underlying error instead of failing with an opaque TypeError at iteration.
- The accesses storage method that looked up deletion records by query is now `findDeletionRecords` — it shadowed the contract's `findDeletions(deletedSince)` with different semantics.

**Guardrails**: `just type-coverage` floor raised 80 → 81 (baseline 81.77%); explicit `: any` down to 8 lines in 4 documented clusters (heterogeneous middleware registry, multer file bag, boiler logging internals, migration authoring contract).

## refactor(types): typing-consistency pass + lint/coverage guardrails

Closes the long-running TypeScript type-tightening effort. The earlier drain removed `: any` file by file with minimal-diff local types; this pass optimizes for consistency across files and locks the result in. All type-level — no runtime change intended; both engine matrices and CI stayed green throughout.

**Consistency / dedup** (each family one commit):
- Canonical `Logger`/`LogFn` + `ConfigLike` exported from `@pryv/boiler`; shared `AppLike`/`PryvRequest` in api-server `routes/_types.ts`; `MethodNext`/`ResultBag` in `methods/_types.ts` — ~120 duplicate local declarations replaced by `import type`.
- `: Function` fields (25) given real signatures; JSDoc brace-types (72) deleted in favor of the TS signatures (descriptions kept).
- Index-signature audit over all 307 `[k: string]: unknown` / `& Record<…>` sites: 47 cargo-culted ones removed (consumers only touch named members); scratchpad pipelines, plugin bags and DB-row dictionaries stay, commented. One real leak surfaced and got a named slot (multer `files` on events.update params).
- Generic-position `any` (`Callback<any>`, `Record<string, any>`, `Promise<any>` — invisible to the old line metric) drained, including the whole `storages/interfaces/**` family flipped to `unknown` equivalents.
- Producer-side typing where call sites repeated the same cast: `treeUtils` `children?: this[]` (19 casts deleted), generic `fromCallback<T>`, modelled mongo-style `UpdateData` in both engine bases, `Platform`-typed handles, new exported `UserManifest` for the backup writer chain.
- Canonical unions: `PermissionLevel`/`AccessType` imported from business types; new `EventsQueryState` (`storages/interfaces/_shared/types.ts`) and `HttpHeaders` (business types).
- Non-null `!` cleanup: assertions dropped where guards already narrow; locals capture narrowing across try/catch and closures; one-line invariant comments at the declaration sites the remaining clusters rely on.

**Guardrails:**
- `just lint-ts-any` (chained into `just lint`, enforced in CI): `@typescript-eslint/no-explicit-any` as error over TS sources via the dedicated `eslint.ts-any.config.js` (separate config on purpose — a `files: *.ts` block in `eslint.config.js` would pull every pattern-less neostandard style rule onto TS files). The ~28 surviving `any` lines (heterogeneous middleware registry, method-pipeline scratchpads, storage-plumbing escape hatches, config getter, winston splat, multer bag, per-backend store handles, polymorphic migration contract) carry justified `eslint-disable` comments in place.
- `just type-coverage`: baseline 80.91 %, `--at-least 80` regression floor (`type-coverage` devDependency).
- `tsconfig` flips the `strict: true` umbrella (all eight granular flags were already on individually; future strict-family flags now arrive by default).
- AGENTS.md gains a TypeScript-conventions section: `Xxx` canonical / `XxxLike` structural-local / `XxxRow` storage row / `Wire`-`Raw` wire shapes; most-precise-type-first, `unknown` only for genuinely-opaque pass-through and validator inputs; never add compiler-appeasing field initializers (`= ''`, `?? 0`) — use `field!`, `field?` or an explicit union.

Deliberately out of scope (next effort: strongly-typed interface I/O): nominal domain types — the remaining same-name local types (`MethodContext`, `MallLike`, `AccessLike`, `Event`, `SqliteDb`, `AccessRow`, …) are real wire-vs-stored-vs-engine-row divergences to be modelled once, then threaded through interfaces → engines → callers.

## fix(init): wizard preflight reads the NS delegation from the parent zone — no more false warning on first boot

The dns-active preflight's delegation check did a *recursive* NS lookup, which needs the zone's own authoritative server to answer. At wizard time that server is the not-yet-booted embedded DNS, so the check could only fail and warned "No NS delegation found" on every correctly-delegated first boot — training operators to ignore the one check that catches real delegation mistakes.

The check now walks up the label chain to the nearest ancestor zone a public recursor can resolve, then queries one of that zone's nameservers directly for `NS <domain>` (via `dns2`, now an explicit root dependency; 3s timeout race since the bare UDP client has none). Parents serve delegation referrals from their own zone data, so the answer is independent of the child zone's server being up. Three outcomes: delegation found (✓ + the NS→A-vs-publicIp cross-check as before), parent explicitly serves no delegation (warning — now a true config-error signal), lookup itself failed (informational note, best-effort tier). Verified live against a real parent zone in all three states: correct delegation pre-boot (no warning), undelegated name (warning), delegation pointing at a different IP than declared (wrong-server warning).

## fix(platform,dns): reserved service subdomains resolve in dns-active deploys — `registerSelf` falls back to `dns.publicIp`

In dns-active (subdomain-per-user) mode the embedded DNS answers the distribution-reserved service names (`reg.<domain>` / `access.<domain>` / `mfa.<domain>`) and `<coreId>.<domain>` from the `ip` field of each core's PlatformDB self-registration. `Platform.registerSelf()` only read `core.ip` — a key that neither the config wizard nor the bootstrap bundle sets (both carry `dns.publicIp`) — so those rows landed IP-less and the names returned empty answers, while `/reg/service/info` kept advertising `register: https://reg.<domain>/`: standard onboarding against the advertised register URL could not resolve. Verified live on a wizard-generated single-core deploy (LE staging, real public resolvers).

Fix: `registerSelf()` now falls back to `dns.publicIp` for `CoreInfo.ip` when `dns.active` is on and `core.ip` is unset; an explicit `core.ip` still wins, and non-dns-active deployments are unchanged. 3 new `[MCIP]` tests pin the fallback, the precedence, and the dns-inactive no-op.

## fix(rqlite): single-core rqlited binds its HTTP API on loopback, not 0.0.0.0

`rqliteProcess.buildArgs()` passed `-http-addr 0.0.0.0:<port>` unconditionally, while only the raft listener honored the single-core-stays-on-loopback rule the surrounding comment promised. The rqlite HTTP API is plaintext and unauthenticated with full read/write access to PlatformDB (DNS records, core registry, invitation tokens, access-state, encrypted TLS-cert blobs); docker deployments were shielded by the port mapping, but raw single-core hosts exposed it to anything the host firewall let through. Single-core (no `core.ip`) now binds `127.0.0.1:<port>` — all in-process and on-host clients connect via localhost, so nothing changes for them. Multi-core keeps `0.0.0.0` + `-http-adv-addr <core.ip>` (NAT-aware, as before). The dev/test launcher `storages/engines/rqlite/scripts/start` carried the same `0.0.0.0` literal and is fixed to loopback too (observed live: a long-running dev rqlited answering unauthenticated on a dev machine's public interface). `[RQARGS]` argv tests updated + a dedicated loopback assertion added.

## feat(dns,init,acme): dns-active first-boot DNS chain + wizard preflight

Closes the out-of-the-box gap for non-dnsLess (subdomain-per-user) single-core installs. Previously the embedded DNS server shipped empty, so even though ACME published the DNS-01 TXT in-memory, public recursors saw no authoritative answer for the zone and `acme-client` errored at preflight (`No TXT records found for name: _acme-challenge.<domain>`). Operators had to hand-run `bin/dns-records.js load` with a SOA/NS/A YAML before first boot — undocumented and easy to miss.

- **`bin/master.js` seeds the apex DNS chain at startup** when `dns.active: true` + `dns.domain` set. Before workers fork + the ACME orchestrator starts, it merges a bootstrap `SOA` + `NS` (→ `core.<domain>`) into `dns.records.root` in-memory and publishes an `A core.<domain> → dns.publicIp` record via PlatformDB. Idempotent: skips whichever records already exist, so operator-edited records always win. If `dns.publicIp` is unset, it logs a FATAL banner naming the key and skips ACME startup (rather than burning the LE rate limit on a guaranteed-fail issuance).
- **New `dns.publicIp` config field** (under the `dns:` block) — the host's public IPv4, consumed by the bootstrap above. Distinct from `core.ip` (multi-core CoreInfo).
- **Wizard prompts for `dns.publicIp`** on the non-dnsLess path, auto-detecting a default via `checkip.amazonaws.com` (2.5s timeout, falls back to manual entry).
- **Wizard DNS-chain preflight** (best-effort, warnings only, never blocks): queries a public recursor (8.8.8.8/1.1.1.1, via Node's `dns` module — no `dig` dependency) to check (1) whether the parent zone delegates `dns.domain` at all, (2) whether the delegated NS hostnames resolve to the declared `dns.publicIp` (mismatch → wrong-server warning), and (3) a UDP/53 reachability probe to `dns.publicIp` (informational — silence is expected before first boot; an answer flags an existing listener / possible host systemd-resolved conflict). Surfaced in the existing "Validating host environment" summary.
- **ACME fast-retry cadence for first issuance.** `AcmeOrchestrator` arms the renew timer at 60s when no cert is stored yet, downshifting to the normal 24h interval the moment a cert is present (first success OR restart with an already-issued cert). A `#renewInFlight` single-flight guard prevents the start()-side immediate trigger and the 60s timer from issuing concurrently. This absorbs the common first-deploy symptom where LE's distributed validators don't see a freshly-published TXT within the initial window (negative-cache hangover from the pre-delegation period) — the next 60s attempt succeeds instead of waiting a full day. `PlatformDBDnsWriter` default `waitMs` also bumped 15s → 30s for extra public-recursor cache headroom.
- **`bin/dns-records.js --help`** notes that operator-managed records now coexist with the master-auto-published bootstrap chain (master only writes records that don't already exist). INSTALL.md gains a "first-boot DNS chain (dns-active mode)" subsection.

Validated end-to-end on a real host with NS delegation: real LE production wildcard issued on first boot (after the 60s retry), cert restored from disk on restart, both confirmed externally via `openssl s_client`.

## 2.0.0-rc.1 — 2026-06-03

First Release Candidate divider. All entries below this line up to the next `## 2.0.0-*` divider were landed during the `2.0.0-pre` rolling line and are now sealed under the RC tag. Internal changes are no-API-impact; see `CHANGELOG-v2.md` for implementer-facing changes.

Notable internal work since `2.0.0-pre` open: SQLite full-matrix parity (Plan 76 close, both engines at 2351/0/7), TypeScript + ESM migration foundation (Plan 57 + Plan 64 strict-mode + Plan 65 noImplicitAny + ongoing Plan 80 type tightening), test-isolation hardening (`[P4OM]` customAuthStepFn race fixed), docker publish gated on git tags only.

## chore(init): self-referential image tag in generated launchers

`bin/init.js`'s `defaultImageRef()` reads `process.env.PRYV_IMAGE_TAG` (baked at image build time via `ARG IMAGE_TAG` → `ENV PRYV_IMAGE_TAG` in the `Dockerfile`) to compute the default `pryvio/open-pryv.io:<tag>` literal in the generated `run-pryv.sh` + `check-config.sh` launchers + the "Start the server" / "Verify the config" fallback hints. CI's `docker/build-push-action@v7` step passes `--build-arg IMAGE_TAG=${{ github.ref_name }}` on tag pushes, so the published image always carries the same tag it was published under.

Local `docker build .` without `--build-arg IMAGE_TAG=...` falls back to `dev` — a tag that doesn't exist on Docker Hub, so a wizard run from a local build surfaces the misconfiguration cleanly when the operator runs `./run-pryv.sh` and docker can't pull. No more stale `:2.0.0-rc.1` literals across RC bumps.

## fix(acme): TLS hot-swap actually works on first-boot + container restart

Two adjacent bugs in the embedded ACME flow that produced the same operator-visible symptom (workers serving a 1-day self-signed cert even after Let's Encrypt successfully issued the real one):

1. **First-boot hot-swap silently re-loaded the placeholder.** The `onRotate` IPC fanout in `bin/master.js` sent `{type:'acme:rotate', certPath, keyPath}` with the FileMaterializer's paths (`<tlsDir>/<hostname>/{fullchain,privkey}.pem`), but workers' `Server.reloadTls()` ignores the message paths and re-reads from `http.ssl.{certFile,keyFile}` (the configured boot-time paths) — which still held the placeholder. Fix: master copies the rotated cert over `http.ssl.{certFile,keyFile}` BEFORE the IPC fanout. New log line `[acme] copied rotated cert <materializer-path> -> <ssl-file>` precedes the worker reload.

2. **Container restart re-overwrote with a stale placeholder.** `selfSignedPlaceholder.ensure()` checked whether the configured ssl files existed and short-circuited "cert-files-already-exist" — leaving the stale placeholder in place. Even though FileMaterializer had a real LE cert at `<tlsDir>/<hostname>/`, the placeholder code never looked there. Fix: reorder the function to check the materializer's per-hostname dir FIRST. If a real cert is present, copy it over `http.ssl.{certFile,keyFile}` before workers fork. New return field `{ restored: true, source: <materializer-path> }` + log line `[acme] restored materialized LE cert for <host> from <materializer-path> -> <ssl-file>` on the restart path.

The wizard now pins `letsEncrypt.tlsDir: <install-dir>/data/tls` so the materializer's per-hostname dir lives on the same operator-mounted persistent volume as `http.ssl.*` — both paths converge cleanly on container restart. Operators with custom `tlsDir` paths get the same behaviour as long as the directory is persisted across container removal.

3 new unit tests pin the behaviour: `[SS20]` (dnsLess + http-01 restore), `[SS21]` (dns-01 wildcard restore — `wildcard.<host>` dir name), `[SS22]` (half-materialized state — only `fullchain.pem` present — falls through to placeholder rather than serving an incomplete cert).

## feat(init): wizard UX overhaul — no-arg, `/app/pryv` mount, sectioned YAML

`bin/init.js` reshaped for the `docker run -v "$(pwd):/app/pryv" pryvio init` UX. Concrete changes:

- **No argument.** Hardcoded in-container config dir is `/app/pryv`. Host path discovered via `/proc/self/mountinfo`. Local-dev escape hatch: `PRYV_CONFIG_DIR=/tmp/x node bin/init.js`.
- **Fixed config filename.** Wizard writes `pryv-config.yml` (was: operator-named). Run-pryv.sh + check-config.sh launchers reference this filename verbatim, so the in-container `--config` arg in the generated `docker run` matches the on-disk filename without operator action.
- **Auto-derived data folder.** `<install-dir>/data` (sibling to the config). One operator-mounted volume covers both. The data-folder prompt is dropped.
- **`letsEncrypt.tlsDir` pinned.** `<dataFolder>/tls`, on the same persistent mount as `http.ssl.{certFile,keyFile}` — see the ACME fix above.
- **`check-config.sh` companion launcher.** Mirrors `run-pryv.sh`'s self-locating + overwrite-on-exists pattern. Validates without booting.
- **Section-grouped YAML output.** Generated `pryv-config.yml` now opens with a banner + `# ── Section ───` dividers + per-section docstring comments. Logical top-down read order: identity → topology → HTTP+TLS → LE → auth → web-auth3 → cluster → storage. Ends with a commented-out optional-sections appendix (`services.email`, `services.mfa`, `hostings`, `custom.systemStreams`, `observability`, `eventFiles`, `webhooks`, `cluster.discoveryEnabled`, `core.url`).
- **Wizard UX polish.** No "Write config to X?" prompt (the wizard's whole purpose); `run-pryv.sh` + `check-config.sh` are created unconditionally on a fresh install, asks before overwriting an existing one. "Next steps" hints quote `./run-pryv.sh` + `./check-config.sh` (relative); fallback docker-run snippets use `$(pwd)` for the host-path source so the snippet pastes correctly from any cwd.

Maintenance directive: the optional-sections appendix in `buildOptionalAppendix()` must stay in sync with `config/default-config.yml` + `config/production-config.yml`. New top-level sections an operator commonly tunes need a mirror edit there.

---

## ci: publish docker image on git tags only

The `docker` job in `.github/workflows/ci.yml` now publishes
`pryvio/open-pryv.io` to Docker Hub **only on git tag pushes**, not on
every push to master. Master receives many no-behaviour-change commits
(TS tightening, lint, comment edits) and publishing an image per
commit churned the registry without any release-meaningful artefact.

The release flow becomes:

```
git tag -a 2.0.0-pre.5 -m "..."
git push --tags
```

Published tags:
- `pryvio/open-pryv.io:<git-tag>` — the named release (e.g. `2.0.0-pre.5`)
- `pryvio/open-pryv.io:2.0.0-pre` — rolling pointer, updated to the
  latest tag so hosts already pulling `:2.0.0-pre` keep tracking the
  current release candidate

The per-sha tag `pryvio/open-pryv.io:2.0.0-pre-<sha>` has been
retired. Pin hosts to a named tag instead.

## storages/sqlite + test-helpers: SQLite full-matrix parity

`just test-sqlite all` now matches `just test all` (PG) at exit=0,
0 fail, same baseline pass count. Six fixes, each gated narrowly so
the PG matrix is untouched:

1. **`test-helpers/src/helpers-base.ts` module-load engine
   override.** `STORAGE_ENGINE=sqlite` now propagates to every test
   component that loads helpers-base.ts directly (audit, cache,
   mall, webhooks, …), not just to api-server which loads
   helpers-c.ts. Without this, non-api-server components booted on
   the PG default and saw Pattern A child cores' cross-engine
   writes in their first `checkIndexAndPlatformIntegrity` hook.
   `storages:audit:engine` is DELIBERATELY left at the default —
   PG audit storage (`UserAuditDatabasePG.createEvent`) has a
   pre-existing `eventid` NOT NULL violation that fires on
   `[ASTO]` if audit is routed through PG. Override gated to
   `STORAGE_ENGINE === 'sqlite'`: under PG the memory-scope set
   blocked later `injectTestConfig` resets the mall suite relies
   on and timed `[MS04]`/`[MS08]` out.

2. **`test-helpers/src/helpers-base.ts` matrix-hygiene wipe** in
   `mochaHooks.beforeAll` — calls `platform.deleteAll()` +
   `usersLocalIndex.deleteAll()` once per non-api-server component
   process. Clears leftover users that api-server's
   `versioning.test.js [VE07]` (POST /users with no cleanup)
   writes to the persistent rqlite + per-user-file SQLite index.
   Without this, `mall [2Z7L]` and `audit [U2PV]` saw 4-vs-1
   repo-vs-platform drift in their per-test integrity hook. Gated
   to SQLite + non-api-server (api-server runs first and racing
   with helpers-c.ts `dependencies.init()` regresses
   `[ACUP07]`/`[EVNT]`).

3. **`TestServerContext.spawn` engine pass-through (SQLite only)**
   — copies parent's effective `storages.{base,series,file}.engine`
   into the spawned child's `injectSettings`. Fixes the 3-failure
   `webhooks [WH01]` block: the test parent spawns an api-server
   child via `context.spawn(...)`, and that child was booting with
   the default engine. The test wrote a user to the parent's
   SQLite store; the child looked it up in PG → 404. Settings
   are passed via `injectSettings` (test scope) rather than env
   (memory scope) so non-SQLite consumers can still pin their
   child to PG.

4. **SQLite engine: wire the `cache` internal end-to-end.** The
   engine manifest gains `cache` in `requiredInternals`;
   `_internals.ts` exposes the getter;
   `StreamsSQLite.{insertOne, updateOne, delete}` call
   `_internals.cache.unsetUserData(userId)` (or `unsetStreams` for
   non-structural updates) to invalidate the per-user
   permission-level cache on writes — mirroring PG `StreamsPG`.
   `localUserStreamsSQLite._getAllFromAccountAndCache` reads /
   sets the streams cache so subsequent `mall.streams.get` is a
   cache hit. Closes `cache [XDP6]`: under SQLite, stale
   `AccessLogic` permissions after `streams.update` reparenting
   kept granting access to a `parentId: null` move-out.

5. **`cache/test/acceptance/cache.test.js [FELT]` SQLite skip**
   on the 15%-speedup timing-gain assertion. Local SQLite's
   per-user-file fetch is fast enough that the cache memoization
   adds more overhead than it saves; the `isFull()` cache-hit
   invariant earlier in the same test still verifies the
   integration. Same skip already existed for CI for the same
   reason. (A future cache-evaluation pass can revisit whether
   local memoization is worth keeping when storage round-trips
   are sub-millisecond.)

6. **`api-server/test/helpers/validation.js checkObjectEquality`**
   — always exclude `integrity` from comparison when the
   expected object doesn't carry one. Previously this only
   skipped under "approximate match" (i.e. when
   `actual.modified !== expected.modified`); under PG the times
   always drifted from the test's post-response
   `timestamp.now()` so integrity got skipped, but under SQLite
   the modified timestamp could match exactly, integrity got
   compared, and the test failed with a phantom
   `+ integrity: EVENT:0:sha256-...` diff. Removes the
   engine-shape coupling from `[4QRU]` (events PUT),
   `[AC01]`/`[AC18]` (accesses), and the cluster of
   `[EVNT]`/`[CMCNS]` intermittent fails the SessionState had
   tracked as "matrix-only test isolation".

## test-helpers: TestServerContext (lazy fork) replaces SpawnContext

`SpawnContext` prespawned a pool of child processes at module-load
time, capturing `process.env` then. Under `MOCHA_PARALLEL=1` the
per-worker DB names + rqlite URL injected by `setupParallelWorker` in
the parent's `mochaHooks.beforeAll` arrived AFTER prespawn — so the
prespawned children booted against the default `pryv-node-test` DB and
the wrong rqlite endpoint. Tests that grabbed a prespawned child then
failed on stale connections (the `[SDHF]` Pattern A cold-start
failures in `hfs-server/test/acceptance/store_data.test.js`).

`TestServerContext` (new file
`components/test-helpers/src/TestServerContext.ts`) is a drop-in
replacement with the same external API: `spawn(customSettings?)`,
`shutdown()`, `Server` exposing `request()` / `baseUrl` /
`url(path)` / `stop()` / `process.sendToChild(cmd, ...args)`. The two
material changes:

1. **Lazy fork** — children are forked at the `spawn()` call, never
   ahead of time. No prespawn pool to drain or refill.
2. **Per-fork env capture** — `process.env` is snapshotted at fork
   time, so per-worker config injected after module load reaches the
   child.

IPC protocol with the child is unchanged (msgpack `[msgId, cmd,
...args]` → child `ChildProcess` handler → `['ok'|'err', msgId, cmd,
ret|errJson]`), so the existing launcher scripts
`api-server/test/helpers/child_process.js` and
`hfs-server/test/support/child_process.js` are untouched and
`server.process.sendToChild('mockAuthentication', false)` style mock
injection still works.

Consumers migrated:

- `api-server/test/test-helpers.js` — `context = new TestServerContext()`
- `hfs-server/test/acceptance/test-helpers.js` — `spawnContext = new TestServerContext('test/support/child_process')`
- `api-server/test/helpers/index.js` — re-export shifted from
  `SpawnContext` + `InstanceManager` to `TestServerContext`. Legacy
  `InstanceManager` (a sibling of `DynamicInstanceManager` that no
  test file actually consumed directly) is also dropped from this
  surface.

The legacy `spawner.ts` (367 LOC) and `InstanceManager.ts` (180 LOC)
are deleted. `DynamicInstanceManager` (used by api-server +
previews-server `dependencies.instanceManager` for the modern
in-process startup path) is unaffected.

Verification: `just test hfs-server` 60/0, `just test webhooks` 8/0
sequential PG. `just test-parallel hfs-server` 60/0 — closes the 4
`[SDHF]` `[SD01]/[SD02]` parallel-mode failures. Full
`just test-parallel all`: ~5 failing (down from ~10), all remaining
failures are pre-existing parallel-mode flakes in `audit`
(log-count race) + `api-server` (`[PFRC]`, `[PCRO]`) — neither uses
the spawn surface.

## chore: prune stale TODOs, dead skips, broken doc links

Code-meta-cleanup pass on tests, comments, and component READMEs. No
production behavior change.

- Two empty test-skip blocks deleted: `[H2GC]` (`result.test.js`
  never-implemented stub) and `[APRA]` (`accesses.test.js` Pattern-A→C
  migration leftover).
- Two surviving skips tightened to symptom-only comments; two title
  typos fixed (`differnt`→`different` for `[ZUTR]`, doubled `error`
  for `[60OQ]`).
- 41 source/test `TODO`s walked: most deleted as aspirational, the few
  flagging real follow-ups rewritten as dated entries anchored to the
  internal bug log. Three surfaced new bugs (hfs-server audit-context
  literal `'TODO'` IP, `events.get` forced/forbidden-id dedup,
  `test-helpers/spawner` port leak) which are now triaged.
- Two dead commented-out code blocks removed
  (`test-helpers/src/child_process.ts`,
  `api-server/test/acceptance/account.default-streams.test.js`).
- Two stale component READMEs removed
  (`components/audit/README.md`, `components/storage/README.md`).
- Two broken doc-links fixed in `README-DBs.md`
  (`userLocalDirectory.js`→`.ts`,
  `userLocalIndex.js`→`usersLocalIndex.ts`).

Test matrix unchanged: `just test api-server` 1073 passing / 0 failing
/ 6 pending; `just test business` 384 passing / 0 failing.

## fix(webhooks): cascade webhook deletion on accesses.delete (Plan 72 B)

`accesses.delete` did not remove webhooks attached to the deleted
access (or its descendant shared accesses for an app-access
deletion). Webhook rows survived with a dangling `accessId` and kept
firing notifications until manually cleaned. The data exposure is
bounded by the signal-only design (the receiver's GET back authenticates
with the now-deleted access and gets 401), but the outbound channel
itself was not torn down.

Fix is three small additions:

1. `Repository.deleteByAccess(user, accessId)` in
   `components/business/src/webhooks/repository.ts` mirrors the existing
   `deleteOne` / `deleteForUser` shape.
2. `deleteAccesses` middleware in
   `components/api-server/src/methods/accesses.ts` walks the same
   `idsToDelete` list (app access + descendants) and calls
   `webhooksRepository.deleteByAccess` for each — **before** the access
   row is deleted, so a partial failure leaves a retryable state.
3. `Webhook.send()` fire-time access-validity check: on cache miss for
   the parent access, the repository's new `accessExists(user, accessId)`
   is consulted and the webhook self-deactivates (`state = 'inactive'`)
   when the access is missing or tombstoned. Self-heals orphan webhooks
   from before this fix shipped, and any future code path that creates a
   dangling webhook.

`WebhooksRepository` constructor gained an optional third parameter
`accessesStorage`; existing two-arg callers still work (defensive
default `accessExists` returns true, so no-op for legacy wiring). Three
known instantiation sites updated: `api-server/src/methods/webhooks.ts`,
`api-server/src/methods/accesses.ts` (new), and
`webhooks/src/service.ts` (the dispatcher that actually fires webhooks
in-process per Plan 14).

Tests:

- `[WCAD]` 3 tests in `components/api-server/test/acceptance/accesses.test.js`
  cover the cascade (own webhook, descendant webhook, unrelated webhook
  untouched).
- `[WCAD-FIRE]` 3 tests in
  `components/business/test/acceptance/webhooks/Webhook.test.js` cover
  the fire-time check (missing access, tombstoned access, live access).

Closes the bug chips on `hipaa-security.164.308(a)(3)(ii)(C)`,
`iso-27001.A.5.16`, `iso-27001.A.5.18` in `compliance-matrix/`.
GitHub: pryv/open-pryv.io#82.

## feat(auth.delete): operator setting `audit.onUserDelete` (Plan 72 A.2)

Layered on top of A.1 (which made the erasure engine-consistent), A.2 surfaces the policy choice operators need for retention regimes that conflict with the GDPR Art.17 default:

- **`erase`** (default) — `auditStorage.deleteUser(userId)` runs (A.1 path). Matches GDPR Art.17 / CCPA §1798.105 / PIPEDA Principle 4.5 default.
- **`keep`** — `deleteAuditDataStorage` middleware skips the wipe with an info-log naming the user. For HIPAA §164.316(b)(2)(i) (6-year audit retention regardless of subject erasure), MDR Art.10(8) (10-year device-history retention), or any regime keeping the audit under a separate lawful basis (GDPR Art.17(3)(b) — compliance with a legal obligation). The operator must document the retention in their DPIA.
- **`pseudonymise`** — REFUSED AT BOOT. Depends on the not-yet-shipped `auth.randomAlias` primitive (open-pryv.io#38, backlog slug `ALIASES`). `config/plugins/config-validation.js` refuses this value with a clear error message naming the dependency, so operators selecting this mode get a deterministic failure instead of a silent fallback. If somehow seen at runtime (override during a hot reload), the middleware logs a warning and falls back to `erase` defensively.

Wiring:

- `config/default-config.yml` `audit.onUserDelete: erase` (with multi-line comment documenting all three modes + their lawful-basis fit).
- `config/plugins/config-validation.js` gains `checkAuditOnUserDeleteMode(config, problems)` — enum-style validation + the `pseudonymise` gate. New exports: `checkAuditOnUserDeleteMode`, `AUDIT_ON_USER_DELETE_MODES`.
- `components/business/src/auth/deletion.ts::deleteAuditDataStorage` reads `audit:onUserDelete` (defaults to `erase` if absent) and branches before the existing A.1 wipe.

Tests:

- `[CV-AOUD]` 6 unit tests in `components/api-server/test/config-validation-required-when-seq.test.js` covering: `erase`/`keep` accepted, `pseudonymise` refused with ALIASES dependency mention, unknown enum rejected with allowed list, absent value tolerated, enum exposed.

Known caveat — **SQLite audit + `keep` mode**: the parent `deleteAuditData` step (filesystem wipe of `userLocalDirectory`) still runs after `deleteAuditDataStorage` returns from `keep`. For SQLite-audit deployments, the per-user `.sqlite` file lives inside that directory and gets wiped regardless. PG-audit deployments work as designed (rows survive). Operators wanting `keep` semantics on SQLite need either a PG audit migration, or a follow-up that teaches `deleteAuditData` to skip when `onUserDelete === 'keep'`. Logged for follow-up; not blocking the chip discharge.

Closes 3 companion `feature` chips on the compliance-matrix (`gdpr.Art.17 feature`, `ccpa.1798.105 feature`, `hipaa-security.164.316(b)(2)(i) feature`). GitHub: pryv/open-pryv.io#75 (same issue as A.1; both phases discharge together on merge).

## fix(auth.delete): engine-agnostic audit-log erasure (Plan 72 A.1)

`auth.delete` (the GDPR Art.17 erasure primitive) silently left PG `audit_events` rows referencing the deleted subject behind. The existing `deleteAuditData` step in `business/src/auth/deletion.ts` only wiped the per-user filesystem directory — sufficient for SQLite (whose audit DB is a file inside that tree), insufficient for PG (whose `audit_events` is a shared table keyed by `user_id`). `AuditStoragePG.deleteUser` existed but had only one in-tree caller (the backup-restore preflight); the `auth.delete` pipeline did not invoke it.

Fix:

1. New `deleteAuditDataStorage` middleware in `components/business/src/auth/deletion.ts` calls `require('storages').auditStorage?.deleteUser(context.user.id)` (null-guarded — defensive for any future engine that doesn't declare `auditStorage` in its manifest; today PG and SQLite both do).
2. Wired into the `auth.delete` pipeline in `components/api-server/src/methods/auth/delete.ts` BEFORE the existing `deleteAuditData` filesystem wipe — so the SQLite path closes the per-user DB file cleanly before the directory rm fires (avoiding `forUser` re-creating the dir during the close).
3. Existing `[USAD][9]` test in `components/api-server/test/deletion-seq.test.js` ("should delete user audit events") gains an engine-agnostic assertion using `auditStorage.forUser(userId).countEvents() === 0`. The old `fs.existsSync` regression-guard for the SQLite path stays.

Closes the bug chips on `gdpr.Art.17`, `ccpa.1798.105`, `iso-27701.A.7.4.5` in `compliance-matrix/`. GitHub: pryv/open-pryv.io#75. Three companion `feature` chips on the same rows (operator setting `audit.onUserDelete: erase|keep|pseudonymise`) stay until Plan 72 Phase A.2 ships.

## fix(accesses): align update permission schema with create — accept the same `defaultName`/`name` extras

Closes a long-standing wire-format asymmetry between `accesses.create`, `accesses.checkApp` (returns `checkedPermissions` shaped per CREATE), and `accesses.update`: the first two accepted/produced permission objects with optional `defaultName` + `name` fields used during app-authorization UI; the third strictly rejected those fields with `OBJECT_ADDITIONAL_PROPERTIES`. Naive callers piping `checkApp.checkedPermissions` straight into `accesses.update` hit `invalid-parameters-format`; HDS worked around it by stripping extras client-side in `bridgeAccess.ts` / `Authorization.tsx` (see workspace BUGS B-2026-05-14-4).

`components/api-server/src/schema/access.ts` `permissions(action)` now extends the streamPermission shape with `defaultName` + `name` for `Action.UPDATE` as well as `Action.CREATE` — wire-format-symmetric. A new `cleanupUpdatePermissions` middleware (mirror of the existing `cleanupPermissions` used on CREATE) strips those fields in `accesses.update` before `snapshotAndApplyUpdate` persists, so on-disk shape is unchanged. 2 new `[ACUP-SYM]` tests: `[SYM01]` PUT with `defaultName`+`name` returns 200 and stored permission has neither field; `[SYM02]` full `checkApp` → `accesses.update` round-trip with `checkedPermissions` sent verbatim returns 200. The pre-existing `[PA03]` CMC-handshake test comment that documented the workaround is updated to point at the fix.

Behaviour on the wire is strictly additive — pre-fix callers (who sent bare `{streamId, level}`) keep working unchanged; the change just stops rejecting the wider shape.

## fix(backup): diagnostic shape-guard on every per-user export — replaces cryptic `items.filter is not a function`

`BackupOrchestrator._filterByTimestamp` previously called `items.filter(...)` directly; if any of the 6 upstream `exportAll`/`exportAllEvents` calls (streams / accesses / profile / webhooks / events / audit) ever returned a non-array (shape drift in a storage-layer wrapper, missing collection for a partially-provisioned user, etc.), the backup crashed at the first such call with `TypeError: items.filter is not a function` and no hint about *which* collection produced bad shape — see workspace BUGS B-2026-05-20-1 (HDS hit this in prod on the very first user). Without prod data to repro locally, the root-cause shape mismatch can't be triaged from this side; the value here is making the next occurrence diagnose itself.

`_filterByTimestamp` now takes a `source` label (`streams`/`accesses`/`webhooks`/`events`/`audit`) and asserts `Array.isArray(items)` before filtering — non-arrays throw a clear error: `Backup export shape mismatch: expected array from "streams" (user <id>), got object keys=[rows]. Likely a storage-layer return-shape drift; ...`. The single `profile` export (no timestamp filtering) gets the same guard via a sibling `_assertArray`. 7 new `[BKP-SHAPE-01..07]` unit tests in `components/business/test/unit/backup/orchestrator-shape-guard.test.js`. Smoke: `just test business` 381/0 (was 374 + 7 new tests).

## fix(system): make `DELETE /system/users/:username` error message self-documenting

The admin endpoint refuses calls without `?onlyReg=true` because it only deletes the user's *platform-side* fields (uniqueFields like email + indexedFields) — it does NOT cascade through base storage (events, streams, attachments) or the audit log. Previous error text "This method needs onlyReg=true for now (query)" said nothing about *why* — operators ran into it, assumed the endpoint was broken, then either gave up (orphan test users on shared hosts) or filed bug reports. New error text spells out the partial-delete semantic + points at `?dryRun=true` for preview. Closes B-2026-05-14-5 (workspace BUGS.md). Endpoint behaviour unchanged. Existing `[GF30]`–`[GF33]` tests still green (6/0 in `npx mocha --grep GF3`).

## fix(storages): drop `platformStorage` from postgresql/mongodb manifests + fail fast on engine/storageType misdeclaration

Plan 25 made rqlite the only platform engine in production: `default-config.yml` ships `storages.platform.engine: rqlite`, and the PG / Mongo `PlatformDB` implementations are intentionally incomplete (missing the Plan-27 DNS-records methods, the Plan-55 access-state methods, the Plan-35 LE TLS-cert + ACME-account methods, the Plan-38 observability-secrets methods — see workspace BUGS B-2026-05-21-1). Their manifests nevertheless declared `"platformStorage"`, which made `pluginLoader.getEngineFor('platformStorage')` happily return `postgresql` when a test config quirk set it that way — only to fail much later via the `validatePlatformDB` interface validator with a cryptic `PlatformDB implementation missing method: <X>` and no hint that the root cause was the engine selection.

Two-part fix:

- **Manifests** — `storages/engines/postgresql/manifest.json` and `storages/engines/mongodb/manifest.json` no longer declare `"platformStorage"`. Their `createPlatformDB` exports remain (legacy, unused) but the manifest now matches the Plan-25 reality.
- **Loader fail-fast** — `storages/pluginLoader.ts` `resolveConfig` now throws when a configured engine doesn't declare the requested storageType, e.g.:

  ```
  Configured engine "postgresql" for storages.platform.engine but engine
  manifest does not declare storageType "platformStorage". Engines
  declaring "platformStorage": rqlite
  ```

  This surfaces a misconfigured engine selection at init time with a clear message, instead of letting it fall through to the interface validator's missing-method error.

`tools/coverage/pg-early-init.js` had `platform: { engine: 'postgresql' }` left over from before Plan 25 / before the PlatformDB scope grew — corrected to `rqlite`.

New test `[PLUG-RESOLVE-MISDECLARE]` in `storages/test/pluginLoader.test.js` (48 passing). Component smoke tests `just test business` (374/0), `just test mall` (22/0), `just test storages` (48/0) all green.

## fix(justfile): `clean-test-data` falls back to system `dropdb`/`createdb`/`mongosh` when local `var-pryv/<engine>-bin/` is absent

The `clean-test-data` + `clean-test-data-parallel` recipes hardcoded `./var-pryv/postgresql-bin/bin/dropdb` etc. — if that local install was absent (e.g. on a Darwin dev box where the operator uses Homebrew / Postgres.app instead of running `storages/engines/postgresql/scripts/setup`), the recipes swallowed the binary-not-found failure as `... not reachable (skipping ...)` and silently left the prior run's PG/Mongo state in place. Tests then tripped on stale residue (e.g. webhook-lifecycle `[WH01]` flakes documented in workspace memory).

Both recipes now resolve `DROPDB`/`CREATEDB`/`MONGOSH` by preferring the local Plan-41 install if present, otherwise falling back to whatever is on PATH (`command -v dropdb` etc.). The skip-message path is preserved but now distinguishes "binary not found" from "server not reachable" so operators see the real cause.

Verified on Darwin: local bin present → unchanged behaviour; local bin hidden + system bin on PATH → fallback invoked correctly; both missing → clear "not found" message instead of misleading "not reachable".

## fix(cmc): auto-provision per-app appScope roots on `accesses.create` / `accesses.update`

The 5 reserved parents under `:_cmc:*` are pre-provisioned at user creation by [`components/cmc/src/provisioning.ts`](components/cmc/src/provisioning.ts). Per-app sub-trees under `:_cmc:apps:<app-code>` were historically created on-demand at CMC-acceptance time (`provisioning.ts:21-26`) — but the OAuth-grant flow used by `doctor-dashboard` (via `app-web-auth-3`) never reaches an acceptance event before the first invite, leaving the per-app *root* `:_cmc:apps:<app-code>` missing. Downstream `streams.create` for a child of the leaf then failed with `unknown-referenced-resource` ("Unknown referenced unknown Stream"). Bridge-onboarded doctors escape this because their onboarding flow uses a personal token to pre-create the stream — OAuth-onboarded ones cannot.

New `createAccessProvisionAppScopeHook` in `components/cmc/src/hooks.ts`, exported via `index.ts`, wired post-`createAccess` in `accesses.create` and post-`snapshotAndApplyUpdate` in `accesses.update` (`components/api-server/src/methods/accesses.ts`). Scans `result.access.permissions` for any `streamId` resolving via `C.getAppCode()` to a valid app-code (matches `/^[a-z0-9-]+$/`, excludes reserved `chats`/`collectors` segments), and lazy-creates the leaf `:_cmc:apps:<app-code>` as a child of `:_cmc:apps` via `mall.streams.create` — same bypass pattern as `provisionUserStreams` so the reserved-root hook doesn't reject our own provisioning. Provisioning failures are logged but don't fail the access response (the access is already stored; surfacing here would confuse the caller — if the stream truly can't be created, the user's first child `streams.create` will surface the same downstream error). Deep app sub-trees (`:_cmc:apps:<app>:chats:*` / `:_cmc:apps:<app>:<...>:collectors:*`) keep their on-demand-at-acceptance-time behaviour — this hook only provisions the leaf root.

NEW `[CMCHS-AP-PER-APP]` describe in `components/api-server/test/cmc-handshake.test.js` (4 tests, positioned after the existing `[CMCHS-AP]` block from `cad7627`):
- `[PA01]` — `accesses.create` with a `:_cmc:apps:<new-app>` perm auto-provisions the leaf (verified by re-attempting the leaf create and asserting `item-already-exists`).
- `[PA02]` — `accesses.create` referencing a pre-existing leaf perm returns 201 (idempotent on the provisioning side).
- `[PA03]` — `accesses.update` that *adds* a per-app perm provisions the new leaf. (Send bare `{level, streamId}` perms in the update body — `accesses.update` rejects the lenient `accesses.create` shape per the documented permissions-shape asymmetry.)
- `[PA04]` — `accesses.create` with a deep `:_cmc:apps:<app>:chats:*` perm also provisions the leaf, since any descendant create requires it.

`just test cmc` 396/0; `just test api-server` 1060/2 (the 2 failures are pre-existing `[WH01]` webhook lifecycle flakes from stale DB residue, documented in workspace memory, unrelated to this change).

## test(parallel): stabilize the parallel-mode test matrix on high-core dev boxes

Closes a long-running internal effort to make `just test-parallel all` (the local-dev productivity tool) survive 14-worker concurrency on a 15-core dev box. Matrix went from a broken 1654/79 baseline (with ~480 tests silently hidden) to 2248/68/3 in ~2:06 wall — and the remaining 3 failures are Pattern A cold-start flakes that don't reproduce at CI's 2-worker scale. CI continues to run the sequential PG matrix (`just clean-test-data && just test all`) as the matrix-of-record because parallel mode disables integrity checks, the caching layer, and `cluster_kv` IPC fallback semantics — three production-relevant verifications that the sequential mode exercises.

Key fixes that landed:

- `clean-test-data-parallel` auto-derives `WORKERS` from `MOCHA_JOBS` / `cpus-1` (was hardcoded `'8'`, hiding workers w8..w13 on 15-core boxes).
- Adaptive `computePgPoolMax()` in `parallelWorkerSetup.ts` + bumped `var-pryv/postgresql-data/postgresql.conf` `max_connections` 50 → 300; also bumped in fresh-install `storages/engines/postgresql/scripts/setup`.
- `DynamicInstanceManager.start()` force-pins per-worker DB names into the spawned api-server's tempfile config, defending against mid-suite boiler-config reverts.
- Per-worker `mochaHooks` coverage extended to `webhooks/`, `previews-server/`, `storages/engines/postgresql/`. New `storages/engines/rqlite/.mocharc.cjs` so engine tests don't inherit a non-applicable `test/hook.js`.
- `business/` mocharc + hook now chain `helpers.dependencies.init()` into `beforeAll` so every parallel worker initialises the StorageLayer proxies — fixes the `[WHBK] Repository.insertOne` hang.
- `[XS12]` accessState clear routed through cluster.request(0, 'clear') because parent test process doesn't init storages.
- `[ACMEINT]` `acme-integration.test.js` now uses per-worker rqlite URL (via boiler env-mirror) — eliminates the worker-0 leader-election 503 race.
- `setupParallelWorker` pre-inits the per-worker rqlite `keyValue` table (closes `[PCRO]`/`[RGLG]` "no such table" race).
- Integrity-check `beforeEach`/`afterEach` (sequential mode) now gated on `storages.storageLayer` being initialised — closes the historical Darwin Mongo `[EVNT]` crash where `ensureBarrel()` early-init locked pluginLoader to the wrong engine before `injectTestConfig` could apply the override.
- Cross-component HttpServer port collision on 6123 between `api-server/test/support/httpServer.js` and `business/test/acceptance/webhooks/support/httpServer.js` resolved by per-worker port shift (`6123 + MOCHA_WORKER_ID*10`) + a proper `await listen()` Promise wrapping `'listening'`/`'error'`.

Remaining flakes (3 tests in api-server: `[ACCO]`×2, `[SYRO]`) + 4 deferred follow-ups (hfs-server SpawnContext migration, port-collision proper fix shifting `RQLITE_HTTP_BASE` 4001→4011, harness cleanup, two non-api-server `-seq` files) tracked outside this repo for a future pass. A new `test-parallel-all.sh` wrapper (in the orchestration workspace) runs pre-checks (stops host rqlited, ensures PG + InfluxDB up) then `clean-test-data-parallel + test-parallel all`.

## fix(api-server/accesses): skip auto-create for `:_cmc:*` permissions

Implementation detail for the user-visible behaviour documented in `CHANGELOG-v2.md`. `accesses.ts::createDataStructureFromPermissions::ensureStream` now early-returns when `permission.streamId.startsWith(':_cmc:')` — the local-store streamId-validity regex (`^[a-z0-9-]{1,100}`) was rejecting valid CMC-plugin stream-ids like `:_cmc:inbox` and `:_cmc:apps:<app>`. The skip is intentionally narrow: the existing `:_system:` / `:system:` path is untouched (parses to `account` store, not `local`), and any non-CMC local streamId with forbidden characters is still rejected with the same `invalid-request-structure` error.

Also fixes the `chartacter` → `character` typo at the three sites that share the error wording (`accesses.ts`, `helpers/commonFunctions.ts`, `helpers/streamsQueryUtils.ts`).

NEW `[CMCHS-AP]` describe in `components/api-server/test/cmc-handshake.test.js` (3 tests):
- `[AP01]` — `accesses.create` with `:_cmc:apps:<app>` + `:_cmc:inbox` perms returns 201 + preserves perms.
- `[AP02]` — full doctor-dashboard / app-web-auth-3 shape (local app stream + two `:_cmc:*` perms in one call).
- `[AP03]` — regression-pin: truly invalid local streamIds still get rejected with `invalid-request-structure` + the fixed `forbidden character(s)` message.

Positioned LAST in the file for the same ordering reason CN14 is — extra alice-side `:_cmc:*` accesses confuse the `(username, host, appCode)`-keyed back-channel matcher used by CMCHS-IDEMP / CMCHS-EXT / CMCHS-SU.

Matrix at close: `just test api-server` (PG) 1058/0/7.

## build(influxdb): self-contained engine setup, drop apt-based install

`storages/engines/influxdb/scripts/setup` rewritten to mirror the PG / rqlite pattern — self-contained, no system packages, no sudo. Pins InfluxDB 1.8.10 (matches the `influx` 1.x npm client; 2.x is API-incompatible per `influx_connection.ts`). OS/arch detection covers Linux amd64 + Darwin amd64 (via Rosetta on Apple-Silicon since upstream has no darwin-arm64 1.x release). Binary in `bin-ext/influxdb/`, data + logs + config in `var-pryv/`, idempotent, generates `influxdb.conf` with paths pinned. Rosetta-presence check on Apple Silicon catches `Bad CPU type in executable` with a clear install instruction. New companion `storages/engines/influxdb/scripts/start` (mirrors rqlite start: pidfile, background-default, foreground via `DEVELOPMENT=true`). Unblocks fresh-clone dev setup on macOS arm64 + on any non-Debian Linux.

## fix(storage/pg): parse InfluxQL time literals as UTC in series query

`storages/engines/postgresql/src/pg_connection.ts::parseInfluxSelect` appends `'Z'` to the captured time literal before `new Date()`, so JS interprets it as UTC (matching InfluxDB's own semantics and `series.ts:timestampToDateString`'s intent).

Latent bug: `series.ts:timestampToDateString` emits InfluxQL literals like `'1970-01-01 00:00:01.000000000'` (no TZ marker — InfluxDB treats these as UTC). JS `new Date()` without TZ parses as LOCAL time. On a non-UTC dev machine (e.g. CEST/UTC+2) the literal became `-3,599,000 ms` instead of `1000 ms`; the resulting nanos range matched zero rows in PG `series_data`, so any HFS read with a deltaTime offset returned `[]`. Linux CI + Dokku production are UTC, so users were unaffected.

Verified: `just test hfs-server` 60/0 (was 59/1, `[SDHF] [KC15]` now passing); full PG matrix `just test all` 2312/0/8.

## fix(cmc): handleAccept reads `content.features` (was `content.extra`) — features-negotiation contract drift

One-line fix in `components/cmc/src/handleAccept.ts:94` paired with the `@pryv/cmc@1.1.1` lib-js patch. The user-visible behaviour change (data-grant access now carries non-null `clientData.cmc.features` reflecting the negotiated offer features) is documented in `CHANGELOG-v2.md`. This entry covers the unit-test additions that pin the fix:

- **NEW** `[HA01F]` — `handleAccept` reads features from `triggerEvent.content.features` and stamps them on the data-grant; `content.extra` decoy is ignored.
- **NEW** `[HA01G]` — when `content.features` is absent the data-grant's `clientData.cmc.features` stays `null` even if `content.extra` is set (compat with legacy SDK callers).

## feat(cmc): Phase 4 security hardening + Phase 1.1/2.1/2.2/3.1/3.2 fixes (Plan 68 Phase 2)

Wire-up + tests for the API-facing changes documented in `CHANGELOG-v2.md` (CMC security hardening). Adds:

- `components/cmc/src/hooks.ts`: four new middleware factories — `createAccessCreateForgePreventionHook`, `createAccessUpdateForgePreventionHook`, `createStreamDeleteReservedRootHook`, `createCounterpartyFromStampingHook`, `createEventsGetInternalGuardHook`, `createEventGetOneInternalGuardHook`, `createStreamsGetInternalGuardHook`. All follow the pure-factory pattern (no api-server deps, unit-testable with fake deps).
- `components/cmc/src/constants.ts`: new `isCmcInternalStreamId(streamId)` predicate.
- `components/cmc/src/errorIds.ts`: new `CLIENTDATA_CMC_FORBIDDEN` (cmc-clientdata-cmc-forbidden) + reused `CHAT_NO_REMOTE_APIENDPOINT` semantics.
- `components/api-server/src/methods/accesses.ts`: wires forge-prevention hook into accesses.create + accesses.update.
- `components/api-server/src/methods/events.ts`: wires from-stamping + events.get/getOne internal guards.
- `components/api-server/src/methods/streams.ts`: wires streams.delete reserved-root + streams.get internal guard.

Earlier Phase 2 phases (1.1, 2.1, 2.2, 3.1, 3.2) shipped on the same `feat/cmc-phase-2-hds-readiness` branch:

- **Phase 1.1** (inviteEventId stamping) — `handleIncomingAccept` looks up the capability access once, stamps `inviteEventId` on the inbox mirror from `capabilityAccess.clientData.cmc.requestEventId`. Closes `cmc.revokeRelationship({inviteEventId})` doctor-side convenience path. lib-js: `[CMCL1RC]` + `[CMCL1RD]` cover the post-stamping lookup contract.
- **Phase 2.1** (TTL configurable per-invite) — `capabilityMintHook` reads `event.content.request.expiresAt`, bounds-checks to `[60s, 30d]`, rejects out-of-range with `cmc-capability-ttl-out-of-range`. Default unchanged (7d when `expiresAt` omitted).
- **Phase 2.2** (features gating) — `handleChat` / `handleSystem` consult `clientData.cmc.features.{chat, systemMessaging}` on the counterparty access at send time. Reject with `cmc-chat-disabled` / `cmc-system-messaging-disabled` when explicitly `false` (default-permit on omission).
- **Phase 3.1** (scope-update suppression) — verified `accessesUpdateHook` runs `accesses.update` inside `runWithSuppression` so the post-hook doesn't double-fire the peer notification.
- **Phase 3.2** (`requestEventId` real-flow) — new `createCapabilityPostCreateHook` middleware runs AFTER `createEvent` assigns the trigger's real id, calls `capability.setRequestEventIdOnAccess(...)` to stamp it on the capability access's `clientData.cmc.requestEventId`. Pre-fix the mint hook fired pre-persist when `event.id === null` so `requestEventId` was always null in production (HDS-reported).

Test deltas (Plan 68 Phase 2 cumulative):

| Layer | Pre-Phase-2 | Post-Phase-2 | Delta |
|---|---|---|---|
| open-pryv.io cmc | 340 | 394 | +54 |
| open-pryv.io api-server | 1050 | 1055 | +5 (CN12/13/15/16/17) |
| lib-js pryv-cmc | 44 | 55 | +11 |

Plus 4 new deployed-infra validation scripts in `_plans/68-cmc-datastore-atwork/tests/` (04-extended-messaging, 05-scope-update, 07-recapture, 08-sdk-handshake) — release-blocking gates before npm publish per Plan 68 Phase 6.

## docs: storage-isolation keys for parallel tests

New `docs/storage-isolation-for-parallel-tests.md` enumerates every config key that a parallel-test fixture must override per mocha worker to avoid cross-worker collisions on shared PG databases, SQLite paths, ports, and rqlite endpoints. Audit confirmed every relevant key is reachable via `config.set()` and respected by its consumer — no code change needed; the doc is the canonical input for the per-worker test-helper that Plan 61 will ship.

Hardcoded fallbacks in `bin/master.js` (rqlite URL `http://localhost:4001`, raftPort `4002`, dataDir `var-pryv/rqlite-data`) and `components/api-server/src/server.ts` (`http:hfsPort` default `4000`) and `components/messages/src/tcp_pubsub.ts` (`tcpBroker:port` default `4222`) are intentional for single-core production deploys; the per-worker fixture overrides them explicitly before `ready()` resolves. The doc pins the convention: code touching these keys must read through `config.get()` without an in-code literal fallback that would mask a missing config — let REQUIRED_WHEN catch it at boot.

## feat(config): lazy-getter sweep across factories + helpers (plan 70 §2C)

Replace `const x = config.get('slice')` factory captures with lazy getters across `components/api-server/src/methods/*.ts` + the helpers that consumed captured slices (`commonFunctions.getTrustedAppCheck`, `commonFunctions.catchForbiddenUpdate`, `eventsGetUtils.findEventsFromStore`). After this commit, `config.set()` / `injectTestConfig()` / a future async config source reach every per-request callsite without a restart, and the PR-71-class bug shape (factory slice frozen at module init, missing a value populated later by override / plugin / extraConfig) is structurally impossible.

- **CHANGE** `methods/account.ts`: replace `authSettings`/`servicesSettings` captures with `getAuth`/`getEmail` getters. Drop the PR-71 request-time fallback (`auth.passwordResetPageURL` re-read + warn) — the §2A REQUIRED_WHEN check now guarantees the key is populated at boot. The `RESET_LINK` Pug substitution stays because it's a real ergonomics improvement.
- **CHANGE** `methods/auth/login.ts`: `getAuth` getter alongside the pre-existing `getMfaConfig`.
- **CHANGE** `methods/auth/register.ts`: pass a getter function to `new Registration()`.
- **CHANGE** `methods/events.ts`: `getAuth` + `getUpdates` getters. The `filesReadTokenSecret` HMAC seed and `updates.ignoreProtectedFields` validator gate are the highest-severity audit rows — every attachment file-read token and every `events.update` validator depends on them.
- **CHANGE** `methods/streams.ts`, `methods/system.ts`, `methods/webhooks.ts`: lazy getters for `updates`, `services`, `webhooks` respectively.
- **CHANGE** `methods/helpers/commonFunctions.ts::getTrustedAppCheck`: signature changes from `(authSettings)` to `(getAuthSettings)`. The closure-cached `trustedApps` list is dropped — re-parsed per-request from the fresh slice. Negligible cost; strictly more correct.
- **CHANGE** `methods/helpers/commonFunctions.ts::catchForbiddenUpdate`: second arg `ignoreProtectedFieldUpdates` → `ignoreOrGetter` (back-compat: accepts literal OR function via `typeof === 'function'` branch).
- **CHANGE** `methods/helpers/eventsGetUtils.ts::findEventsFromStore`: first arg `filesReadTokenSecret` → `secretOrGetter` (same back-compat shape).
- **CHANGE** `business/src/auth/registration.ts`: constructor stores `getServicesSettings` (function); accepts literal OR getter. Welcome-mail send path reads `this.getServicesSettings()?.email` per-call.

## feat(boiler): config.ready() accessor + factory sweep (plan 70 §2B)

New `ready()` export on `@pryv/boiler` — the stronger-contract sibling of `getConfig()`. Documents the "config is ready to trust" contract at the call site: by the time it resolves, sync + async init has completed AND any registered boot-time validators (today: the `config-validation` plugin's REQUIRED_WHEN + REPLACE-sentinel walk, which `process.exit(1)`s on problems) have run. Future Wave 2 work (PlatformDB-backed config, remote-file refresh) will extend the gate without touching every consumer.

- **NEW** `ready()` in `components/boiler/src/index.ts`. On the current codebase semantically equivalent to `getConfig()` — the value-add is the documented contract + the hook point for Wave 2.
- **CHANGE** 14 factory call sites under `components/api-server/src/methods/*.ts` (account, mfa, service, system, utility, auth/delete, auth/register, helpers/setCommonMeta, events, streams, trackingFunctions, webhooks, auth/login, helpers/updateAccessUsageStats) now use `await ready()` instead of `await getConfig()`. `getConfig()`, `getConfigSync()`, `getConfigUnsafe()` remain exported and unchanged for non-factory consumers.
- **NEW** `components/api-server/test/boiler-ready-seq.test.js` — `[CONFIG-RDY]` describe block. Six unit tests pin the exported shape, the identity with `getConfig()` / `getConfigSync()`, the resolved test-config values, idempotency, and the key contract that Plan 70 §2C + Plan 61 both depend on: **`config.set()` after `ready()` resolves is visible to the next `.get()` call**.

## feat(config): boot-time REQUIRED_WHEN validation

`config/plugins/config-validation.js` now refuses to boot when a feature-gated config key is missing or unset. Previously, a missing key silently degraded a downstream consumer at request time — the trigger for this work was PR #71, where `auth.passwordResetPageURL` could be absent at runtime when a deployment had the password-reset email feature enabled. The Pug template then rendered a broken href that some mail clients silently dropped.

- **NEW** `REQUIRED_WHEN` table in [config/plugins/config-validation.js](config/plugins/config-validation.js). Each entry pairs a colon-separated config path with a `when(config)` gating predicate. When the predicate is truthy, the key must resolve to a non-empty, non-sentinel value (`REPLACE …`, `${VAR}` env placeholders, `null`/`undefined`, empty string all fail) — otherwise the existing `process.exit(1)` path fires after logging every problem in one pass.
- **Initial seed**: `auth:passwordResetPageURL` (when reset-password email is enabled — mirrors the runtime gating in `methods/account.ts:174` against `services.email.enabled`), `auth:adminAccessKey` (always), `auth:filesReadTokenSecret` (always; the multi-core bootstrap bundle already enforces this — single-core deploys had no equivalent guard), `letsEncrypt:atRestKey` + `letsEncrypt:email` (when `letsEncrypt:enabled === true`).
- **NEW** exports: `validate`, `checkRequiredWhen`, `isMissingOrSentinel`, `REQUIRED_WHEN`. Lets the new `[CV-REQ]` unit-test suite exercise the validator with a fake config object without booting the boiler init lifecycle.
- **NEW** `components/api-server/test/config-validation-required-when-seq.test.js` — `[CV-REQ]` describe block. Twelve unit tests cover the predicate matrix (enabled-missing / enabled-present / disabled), the `isMissingOrSentinel` classifier, and the shape of `REQUIRED_WHEN`. `-seq` because the api-server mocha hooks run a Platform DB integrity check around tests; the validator tests themselves do not touch storage.
- **CHANGE** `config/test-config.yml` adds `auth.passwordResetPageURL: http://test.pryv.local/reset-password` so tests that override `services.email.enabled = true` (e.g. `[G1VN]`, `[HZCU]` in `account-seq.test.js`) pass the new REQUIRED_WHEN check. The URL itself is not used by the test (the SMTP transport is mocked) but the key must be present to satisfy the boot validator.

Side-note on the `services.email.enabled` config shape: today it's an object (`{ welcome: true, resetPassword: true }`), inconsistent with the rest of v2's flat boolean feature-gate convention. The REQUIRED_WHEN predicate for `auth:passwordResetPageURL` mirrors the existing runtime gating in `methods/account.ts:174` to stay consistent during this change. Flattening the schema is a focused follow-up — see `_plans/XXX-Backlog/SERVICES-EMAIL-FLATTEN.md` in the macroPryv workspace.

## docs(cmc): fix wrong Monitor API in IMPLEMENTERS-GUIDE + README

The CMC docs (since Plan 68 first published IMPLEMENTERS-GUIDE.md in
commit `02b6d94`) used a `monitor.subscribe(streamId, callback)` API
that doesn't exist on `@pryv/monitor`. The actual Monitor API is:

```js
const monitor = new pryv.Monitor(connection, { streams: [...] });
monitor.on('event', (event) => { ... });
await monitor.start();
```

Key semantic differences callers must understand (and the prior docs
hid):

- **Scope is fixed at construction.** You can't add/remove streams
  after `start()` — to watch a different scope, construct another
  Monitor (each shares the underlying socket.io connection via the
  `@pryv/socket.io` add-on).
- **One `'event'` callback per Monitor.** Branch on `event.type` /
  `event.streamIds[0]` inside the callback.

This commit sweeps all 14 occurrences in IMPLEMENTERS-GUIDE.md + 1
in README.md and replaces them with the correct pattern. The
"bridge multi-tenant subscription" section gets a more accurate
representation: one Monitor with a broad scope routes by streamId,
OR two Monitors share the same underlying socket — either way it's
one WebSocket per bridge backend. Pure docs; zero behavior change;
zero code change in CMC itself.

## docs(cmc): bridge multi-tenant subscription = standard one-socket pattern

HANDOVER Q6 asked whether bridges managing thousands of patients
need a new multi-tenant socket.io push channel ("inboxArrived") to
avoid opening N WebSocket connections. After working through it: the
concern is a misread of CMC's data direction. CMC traffic from a
counterparty lands on YOUR streams, not on theirs:

- Patient sends chat-cmc → arrives on bridge's `:_cmc:apps:bridge-app:chats:<patient-slug>`.
- Patient sends notification/ack → arrives on bridge's collectors stream.
- Patient writes revoke / accept → arrives on bridge's `:_cmc:inbox`.

So the bridge opens ONE socket.io connection on its OWN token, with
the SAME standard `monitor.subscribe(':_cmc:inbox', ...)` pattern
already documented, and receives push for every event from every
patient over that single connection. The counterparty slug in the
streamId identifies the patient. No new socket.io channel needed,
no new auth model.

The only N-connection concern is reading patient DATA streams (e.g.
real-time vitals push per data-grant) — that's a Pryv API surface
question outside CMC's scope.

Added a "Bridge / multi-tenant subscription" section to
IMPLEMENTERS-GUIDE.md's Socket.io reference making this explicit.
Zero code change. Closes HANDOVER Q6.

## docs(cmc): "no new HTTP route namespace" pinned as a design pillar

HANDOVER Q5 asked whether the doctor's "did patient X click my
invite yet?" UX needs a dedicated `GET /cmc/capability/<id>/status`
endpoint. The answer is no — after the Q1 Phase 1 lifecycle the
same data lives on the capability access (`clientData.cmc.capability.state`),
reachable via the existing `accesses.get`. Documented two query
paths in IMPLEMENTERS-GUIDE.md ("dashboard render" via
`accesses.get` + "real-time" via socket.io monitor on `:_cmc:inbox`).

Pinned the "**no `/cmc/*` route namespace**" rule as a fourth design
pillar in `components/cmc/README.md` (alongside "plugin, not storage
engine" + "zero new storage primitives"). Keeps the plugin a true
plugin — no API-surface ownership. Future CMC needs go via clientData
filters, trigger-event queries, or socket.io patterns, never via a
dedicated `/cmc/*` route.

## CMC dispatch — structural loop avoidance via `event.createdBy`

The chat / system / scope-update / revoke handlers POST outbound to
the peer via the counterparty access. Without a structural guard, a
peer-delivered event would re-trigger dispatch on the receiving side
and POST right back — the classic A→B→A→B ping-pong. Previously the
rate-limiter (`rateLimit.ts`, 100/60s per `(source, recipient)`) was
the only thing cutting the loop, at the cost of a defensive ceiling
that doubles as both abuse defence and runaway-control.

This change splits the concerns:

- **`components/cmc/src/dispatch.ts`** — new `OUTBOUND_LOOPABLE_TYPES`
  set + `isPeerDeliveredEvent` helper. Before invoking a handler for
  one of those types, the dispatch resolves `event.createdBy` to its
  access on this mall; if the access has
  `clientData.cmc.role === 'counterparty'` the event arrived from a
  peer's POST → return `{ status: 'skipped', reason: 'cmc-incoming-from-peer' }`,
  no outbound. The rate-limiter remains as defence-in-depth for
  abuse / quota.
- Lifecycle handlers (accept / refuse / back-channel / request) are
  exempt — their dispatch is direction-aware via `isOnInbox`, and
  the incoming variants do real protocol work.
- IMPLEMENTERS-GUIDE.md gains a "Reference — Loop avoidance" section
  documenting the two-layer defence.
- `[CMCDISP-LOOP]` test block — 9 new tests: 6 outbound types ×
  skip-when-counterparty, plus non-counterparty-passes, missing-
  createdBy-passes, lifecycle-type-exempt.

cmc 327 → 336 (+9). CMCHS handshake 3/3 unchanged (the chat
round-trip in CN13 now exits cleanly on the peer side instead of
relying on the rate-limiter to cut the loop).

Per-app-code rate-limit override (the original HANDOVER Q4 ask) is
captured as a separate backlog plan — operationally useful for
high-volume collector apps, but no urgency now that loop defence
sits at the right structural layer.

## CMC scope-update auto-merges CMC-machinery permissions

`handleSystemScopeUpdate`'s local-apply branch (the path that
synchronously updates the local data-grant before delivering the
peer notification) previously wrote `newPermissions` verbatim. If the
caller's `newPermissions` omitted the CMC-machinery streams
(`:_cmc:inbox` create-only, the per-peer `:_cmc:apps:*:chats:<slug>`
and `collectors:<slug>` contribute permissions), those plugin-owned
permissions silently disappeared — and chat / system delivery from
this peer broke until the next handshake.

Auto-merge now reads the current access via `mall.accesses.get`,
identifies the existing `:_cmc:*` permissions as machinery, filters
the caller's `newPermissions` to user-facing only, and overlays the
machinery back. Caller can include `:_cmc:*` perms — they're
filtered out; the plugin owns those.

- `components/cmc/src/handleSystem.ts` — local-apply branch updated.
  ~20 lines change.
- `[HS28a]` + `[HS28b]` tests cover both the auto-merge happy path
  and the caller-supplied-CMC-perm filtering.
- IMPLEMENTERS-GUIDE.md scope-update section gains a paragraph
  documenting the auto-merge contract.
- cmc 325 → 327 (+2).

## CMC capability lifecycle — Phase 1 (single-use state machine)

Builds on the typed error-id catalogue: introduces a real two-state
lifecycle on the capability access (`open` → `consumed` /
`invalidated`) so re-clicks on an already-accepted single-use invite
are rejected at events.create time with a typed `cmc-capability-consumed`
error.id instead of silently re-running `handleIncomingAccept` (and
relying on the bug #12 duplicate-name fix to avoid a duplicate
back-channel mint).

- **API surface** — `consent/request-cmc.content.capability.mode`
  (optional, default `'single-use'`): `'single-use'` enforces the
  state-flip, `'open-link'` mints with mode set but state stays
  `'open'` until Phase 2 lands (lifecycle enforcement for open-link
  is the [backlog plan](https://github.com/pryv/macroPryv/tree/main/_plans/XX-cmc-capability-open-link-later)).
- **`components/cmc/src/errorIds.ts`** — rename `CAPABILITY_UNKNOWN`
  → `CAPABILITY_INVALID` (BC: the prior name only existed on the
  Plan 68 reopen branch, never on master). New constants
  `CAPABILITY_CONSUMED` + `CAPABILITY_INVALIDATED`. `cmc-capability-invalid`
  covers "never existed + expired past TTL"; `cmc-capability-consumed`
  is the new state-flip rejection.
- **`components/cmc/src/capability.ts`** — `mintCapability` accepts
  an optional `mode` param (defaults to reading
  `triggerEvent.content.capability.mode` if present, else
  `'single-use'`) and stamps `clientData.cmc.capability = { mode,
  state: 'open', stateChangedAt }` on the access. Two new exports:
  `findCapabilityAccess(userId, capabilityId)` and
  `markCapabilityConsumed(userId, capabilityId)`. The pre-existing
  legacy `singleUse: true` advisory flag is preserved.
- **`components/cmc/src/capabilityResponseHook.ts`** (new) —
  events.create middleware that gates writes to
  `:_cmc:_internal:responses:<capId>` by the capability access's
  state. `'consumed'` → typed error `cmc-capability-consumed`;
  `'invalidated'` → `cmc-capability-invalidated`. Legacy capabilities
  (minted before this lifecycle field existed) and `'open'` state
  pass through.
- **`components/cmc/src/handleIncomingAccept.ts`** — after a
  successful accept-arrives flow (back-channel access minted), calls
  `markCapabilityConsumed` to flip state. Open-link mode capabilities
  skip the flip (state stays `'open'`). Best-effort; the back-channel
  is already minted so the relationship is established even if the
  state-flip fails (only the next re-click would mint a duplicate
  back-channel — same as today's behaviour).
- **`components/api-server/src/methods/events.ts`** — wires the new
  hook into the events.create chain right after
  `cmcInboxWriteHook`, before the persist step.
- **IMPLEMENTERS-GUIDE.md** — Error id catalogue updated; the gaps
  list narrows (the formerly-distinct `cmc-capability-stale` is
  collapsed into `cmc-capability-invalid`; tombstone-based finer
  discrimination is the explicit backlog work).
- **Tests**: `[CMCCAP-LF]` 7 new in `capability.test.js` covering
  mint-time field stamps, find/markConsumed primitive, idempotency.
  `[CMCCRH]` 6 new in `capabilityResponseHook.test.js` covering
  passthrough + rejection paths. cmc total 312 → 325 (+13).
  CMCHS handshake 3/0 unchanged.

## boiler: skip `override-config.yml` under `NODE_ENV=test`

`config/override-config.yml` is `.gitignore`d and intended only for
`NODE_ENV=development node bin/master.js` local iteration. When a developer
left it on disk, the boiler config loader (priority slot .1, above
everything else) merged it on top of `test-config.yml` for `just test`
runs as well, shifting `service.api` / `auth.adminAccessKey` / etc. out
from under tests that hardcode the canonical test expectations. Three
tests (`[SVIF] config: serviceInfo`, `[RGRC] register-records-admin`,
`[SYRO] system route`) plus the MFA-DELETE subroutes broke this way for
local development; CI never saw it because the file isn't committed.

- `components/boiler/src/index.ts` + `src/config.ts` — new
  `skipOverrideConfig` option on `boiler.init()`. When `true`, the
  override-config.yml load is skipped; the rest of the chain (memory →
  test → argv → env → `${NODE_ENV}-config.yml` → extras → default-config)
  is unchanged.
- Default behaviour: `skipOverrideConfig` defaults to `true` under
  `NODE_ENV === 'test'` and to `false` otherwise. Production and
  development runs continue to load `override-config.yml`. Callers
  can still pass `skipOverrideConfig: false` to force-load.
- `components/test-helpers/src/api-server-tests-config.ts` passes the
  flag explicitly for documentation; child processes spawned by
  `SpawnContext` inherit `NODE_ENV=test` and therefore get the
  default skip without each spawn-target having to know about it.

## CMC typed error-id catalogue (HANDOVER BLOCK-1)

Surfaces the stable kebab-case `error.id` strings the plugin emits via
`content.failure.reason` on failed trigger events as a single
authoritative catalogue. hds-macro Plan 59 Phase 5a's per-outcome UX
can now pattern-match on these constants instead of parsing English
`error.message`.

- **New** `components/cmc/src/errorIds.ts` — `CmcErrorIds` constants
  object (`as const`) enumerating 22 stable ids across capability
  lifecycle, trigger content, handler routing, counterparty
  resolution, access mint, outbound delivery, and chat/system
  handler outcomes. Type-export `CmcErrorId` for TS consumers.
- **New** typed detection: `readOfferViaCapability` in
  `acceptOrchestration.ts` now stamps `CmcErrorIds.CAPABILITY_UNKNOWN`
  (`cmc-capability-unknown`) on HTTP 401 responses. Previously these
  collapsed into the generic `cmc-handler-offer-read-failed`. Covers
  three runtime cases that look identical from the client today —
  token never existed, token expired (past TTL, plugin-GC'd), token
  already consumed. Finer discrimination (`cmc-capability-stale`,
  `cmc-capability-already-accepted`) requires capability tombstones
  — design call deferred pending the [07-recapture probe](https://github.com/pryv/macroPryv/blob/main/_plans/68-cmc-datastore-atwork/tests/07-recapture.js) outcome.
- **No rename** of existing reasons. Pre-existing `cmc-handler-*`
  strings in `handleAccept.ts` stay as-is for back-compat with any
  client matching on `content.failure.reason`. `errorIds.ts` exposes
  them under semantic names but value-strings are unchanged.
- **Exported via `cmc` index**: `cmc.CmcErrorIds` + the namespace
  `cmc.errorIds` (matches the existing `cmc.constants` / `cmc.slug`
  pattern).
- **Documented**: IMPLEMENTERS-GUIDE.md gains a new "Reference —
  Error id catalogue" section listing every id, when it fires, and
  the gaps that need a design call.
- **Test**: `[AO04B]` asserts the 401 → `cmc-capability-unknown` mapping.
  cmc 311 → 312 (+1).

## Plan 68 reopen — CMC test surface hardening

Follow-up to the Plan 68 TEST-GAP-DEBRIEF: Plan 68 shipped with
309 cmc unit tests + 1018 api-server tests but the real-deploy
validation suite still found 18 production-only code bugs +
3 fixture issues + 4 CI-only issues. The unit fakes accepted any
wire shape, and no test exercised the two-user handshake end-to-end.
This reopen closes the two highest-leverage gaps (debrief Phase 1 +
Phase 2). Phase 3 (deploy-smoke CI) is parked in the
`_plans/XXX-Backlog/cmc-acceptance-harness/` backlog.

- **Phase 1 — Unit-test fakes pin the wire contract.** New shared
  helper `components/cmc/test/_fake-assertions.cjs` exports
  `assertEventUpdateShape` (rejects `{ id, update: {...} }` — Plan 68
  bug #1) and `assertOutboundUrl` (whitelists Pryv API paths +
  permitted query params; rejects `?streamIds=` — bug #2). Wired into
  every `fakeMall.events.update` site (4 files) and every `fakeFetch`
  site (7 files; `outbound.test.js` deliberately skipped since it
  IS the URL builder under test).
- **Phase 2 — In-process two-user handshake.** New file
  `components/api-server/test/cmc-handshake.test.js` exercises the
  full request → accept → back-channel → chat handshake between two
  real users on the in-process api-server. Three tests: `[CN12]`
  happy-path handshake; `[CN13]` chat round-trip; `[CN14]` accept
  re-delivery idempotency (regression for bugs #12 + #13). Transport:
  a fetch shim that routes URLs whose host matches `127.0.0.1:3000`
  / `localhost:3000` (the test override-config's `service.api`)
  through `coreRequest` (the in-process supertest agent); pass-through
  for any other host (data-types `flat.json`, rqlited at `:4001`).
- **Supporting change** `components/api-server/src/methods/events.ts` —
  the cmc plugin deps now capture `globalThis.fetch` lazily via
  `(url, init) => globalThis.fetch(url, init)` instead of
  `fetch: globalThis.fetch`, so a test that installs a fetch shim
  after middleware registration is picked up by the dispatch loop.
  Production: one extra closure indirection per call. Two call sites
  tweaked (`cmcDispatchMiddleware` deps + the opt-in
  `startRetryLoopIfEnabled` deps).
- **Test counts**: `just test cmc` 309/0 unchanged. `just test
  api-server` +3 from `[CMCHS]` (baseline preserved at 1018 → 1021
  combined with the boiler skipOverrideConfig fix above).

## CMC plugin component — internals (Plan 68)

The `:_cmc:` namespace + write-hooks + orchestration handlers ship as a new top-level component `components/cmc/`. The plugin is loaded by the api-server like other components (event-content validation, capability-mint, inbox write-hook, dispatch middleware) plus a post-hook on `accesses.update`. No new storage engine — the entire plugin runs on standard per-user storage (PostgreSQL / MongoDB) + the existing pubsub layer.

- **NEW component** `components/cmc/` with module surface:
  - `src/constants.ts` — namespace + event-type constants; reserved-parent tree; classification predicates (`isCmcStreamId`, `isAppNestedPluginStream`, `getAppCode`); stream-id builders.
  - `src/slug.ts` — `counterpartySlug` + `parseCounterpartySlug` (load-bearing `--` separator).
  - `src/validators.ts` — hand-rolled per-type content schemas for the 9 cmc/* event types.
  - `src/hooks.ts` — content-validation hook + reserved-root rejection hook.
  - `src/inboxWriteHook.ts` — `:_cmc:inbox` write-hook (role check + content.from stamping).
  - `src/capability.ts` — single-use capability access mint + GC (creates real per-capability offer/responses streams + a shared access; cleaned up on consumption or TTL).
  - `src/capabilityMintHook.ts` — fires on `consent/request-cmc` events.create.
  - `src/outbound.ts` — federated HTTPS client (postToPeer + DeliverResult discriminated union; classify network/timeout/4xx/5xx).
  - `src/acceptOrchestration.ts` — read offer via capability, build data-grant payload, deliver accept-via-capability.
  - `src/anchorStreams.ts` — shared `provisionAnchorStreams` used by both sides at acceptance time.
  - `src/handleAccept.ts` — accepter-side: creates data-grant + provisions anchors + delivers accept via capability + rollback on 4xx.
  - `src/handleRefuse.ts` — accepter-side refuse delivery.
  - `src/handleIncomingAccept.ts` — requester-side: mints back-channel access + provisions anchors when a consent/accept-cmc lands on the requester's `:_cmc:inbox`.
  - `src/handleChat.ts`, `src/handleSystem.ts`, `src/handleRevoke.ts` — per-type orchestration handlers.
  - `src/dispatch.ts` — `dispatch(...)` type-router + `createDispatchMiddleware` (fire-and-forget). Auto-enqueues retryable failures.
  - `src/accessesUpdateHook.ts` — `createAccessesUpdatePostHook(deps)` + `runWithSuppression(fn)` (AsyncLocalStorage-backed double-fire suppression).
  - `src/rateLimit.ts` — per-worker sliding-window rate limiter (100 events / 60s window per (source, recipient) pair).
  - `src/retryQueue.ts` — events-in-`:_cmc:_internal:retries` retry mechanism with exponential backoff + reason-based retryability classifier.
  - `src/retryScheduler.ts` — `RetryScheduler` class wrapping the loop on an interval; operator-supplied `userIdsProvider`.
- **NEW mall routing** — `:_cmc:*` stream-ids route to `LOCAL_STORE_ID` passthrough (mirrors `:_system:*` precedent). Patched in `components/mall/src/helpers/storeDataUtils.ts`.
- **NEW api-server wiring** — `components/api-server/src/methods/events.ts` registers the three CMC write-hooks before `createEvent` + the dispatch middleware after `notify`. `components/api-server/src/methods/accesses.ts` registers `cmcAccessesUpdatePostHook` after `emitUpdateNotifications`. Both are fire-and-forget.
- **NEW slugify-skip** — `events.ts` and `streams.ts` skip slug normalization for ids starting with `:_cmc:` (otherwise colons would be munged and the path-style namespace destroyed).
- **TEST COVERAGE** — 285 cmc unit tests across `components/cmc/test/`; api-server matrix at 1018 passing / 14 pending / 0 failing (PG default).
- **Known follow-up**: reserved-parent auto-provisioning at user-creation time is currently no-op due to a state-dependent regression in `account-seq.test.js [AC04 6041]` (cumulative AC0X cycles + provisioning invalidate the test's stored personal-access token). Workaround: lazy creation at first `:_cmc:*` write + at acceptance time (handleAccept + handleIncomingAccept use `provisionAnchorStreams`). Documented as TODO in `business/src/users/repository.ts`.

## Surface skipped migrations at boot (Plan 69)

A demo deploy on 2026-05-13 hit a ~20 min outage when new code shipped against an unmigrated schema: the operator's `override-config.yml` carried `migrations: { autoRunOnStart: false }` and `bin/master.js` skipped the migration block in total silence — no log line at all. Every API call against the schema-dependent endpoints returned `unexpected-error: column "head_id" does not exist`.

The opt-out itself is intentional (operators want manual review on prod). The bug was the silent skip. master.js now always consults the runner.

- **NEW** `storages/interfaces/migrations/applyOrAnnounce.ts` — small policy helper. With `autoRun=true` it applies pending migrations (current behaviour byte-for-byte). With `autoRun=false` and pending migrations, it logs a top-line WARNING naming the count, the affected engine count, and a remediation hint (`Run \`node bin/migrate.js up\` to apply.`), followed by per-engine WARNING lines listing the pending filenames and current version. With `autoRun=false` and nothing pending, a single info line confirms the runner was consulted.
- **CHANGE** `bin/master.js` — replace the inline migration block with a single `applyOrAnnounce` call. Adds a `warn(msg)` closure mirroring the existing `log(msg)` so warnings hit both the boiler logger (`logger.warn`) and stdout (`console.warn`) with a `[master] WARNING:` prefix.
- **NEW** `components/api-server/test/migrations-skip-warn-seq.test.js` — `[MIGSKIP]` describe block. Five pure unit tests (`[MS01]`–`[MS05]`) against fake runner + fake logger cover the run-applied / no-pending / skipped-no-pending / skipped-one-pending / skipped-many-pending-across-engines cases. Pin the exact info/warn line counts and message templates so the deploy-warning contract can't regress silently.

Behaviour matrix:

| autoRunOnStart | pending migrations | log level | shape                                              |
|----------------|---------------------|-----------|----------------------------------------------------|
| true (default) | any                 | info      | unchanged from previous releases                   |
| false          | none                | info      | 1 info line: `Migrations skipped …; no pending …`  |
| false          | ≥ 1                 | warn      | WARNING summary + per-engine WARNING line per row  |

## Access versioning — tests + storage hardening (Plan 66 Phase F)

The `[ACUP]` test family validates Plan 66 end-to-end and uncovered several storage-path issues that needed fixing.

- **NEW** `components/api-server/test/accesses-update.test.js` — 17 tests across 7 sub-describes covering: composite-id bare-vs-versioned semantics, 409 stale-resource on update/delete, canUpdateAccess matrix (personal immutable, no self-update, app-can-update-managed-shared), Rule A/B/D (shared scope ⊆ managing app, narrowing parent rejects with `offendingChildren`, expiry chain on update + create), soft-deleted → unknownResource, accesses.getOne with current head / obsolete composite / unknown id / `?includeHistory=true`, pubsub coarse + fine-grained notifications, and `checkApp` head-only semantics.
- **CHANGE** `storages/engines/postgresql/src/user/BaseStoragePG.ts:DEFAULT_COLUMN_MAP` — added `createdBySerial → created_by_serial` and `modifiedBySerial → modified_by_serial`. Without these, PG lowercased the unmapped camelCase identifier and raised `column "modifiedbyserial" does not exist` on the first `accesses.update`.
- **CHANGE** `snapshotHead` rewrites on both engines — route the history-row insert through the standard `insertOne` path so `applyDefaults`'s integrity-recompute fires against the snapshot row's actual fields. The original approach copied the head's integrity hash verbatim, which never matched the snapshot row's (fresh `_id` + new `headId`) shape and the periodic `integrity-final-check` rejected every snapshot. Side effect: `snapshotHead` is now callback-based to fit BaseStorage's existing callback API.
- **CHANGE** dropped the storage-layer `headId` strip (PG `AccessesPG.rowToItem` `delete item.headId` + Mongo `stripHeadId` converter). The integrity hash was including `headId` at insert and the strip at re-read made every recompute miss. The strip moved to `composeWireAccess` (api-server seam) so the hash is consistent inside storage AND `headId` still never appears on the wire.
- **CHANGE** `composeWireAccess` now also strips `headId`, alongside the internal serial fields.
- **CHANGE** `components/test-helpers/src/dependencies.ts:init` runs the Plan 32 migration runner so the test DB matches the deployed shape. `bin/master.js` calls it in production; the test harness used to skip it, leaving the unique-token index without the new `head_id IS NULL` predicate and causing Plan 66's first `accesses.update` to hit a duplicate-token violation.
- **CHANGE** `components/api-server/test/migrations-runner-seq.test.js:beforeEach` resets each engine's `schema_migrations` tracking state before every test. The Phase F migration-runner invocation in `dependencies.init` would otherwise leave the tracker at v1 and trip [MR01]'s "fresh engines report v0" assertion.

## Audit + socket.io plumbing for versioned accesses (Plan 66 Phase E)

- **CHANGE** `audit/src/Audit.ts:buildDefaultEvent` — reads `context.access.serial` (set by `AccessLogic`'s `deepMerge(this, access)` from the storage row). When non-null, the event's `streamIds` array now carries both `access-<base>` and `access-<base>:<serial>` followed by the existing `action-<methodId>`. When null, behaviour is identical to before (single `access-<base>` entry). Cost: ~30 bytes per audit row on versioned-access activity. No schema change.
- **CHANGE** `api-server/src/socket-io/Manager.ts:messageFromPubSub` — handles both legacy string payloads (event-name only, used by `eventsChanged` / `accessesChanged` / `streamsChanged`) and the new structured object payloads (`{ type, …data }`). For structured payloads, looks up the socket event name by `payload.type` and forwards the entire payload as the socket.io message argument. Backwards-compatible: existing listeners that subscribe to `'accessesChanged'` keep receiving arg-less calls.
- **CHANGE** `messageMap[pubsub.ACCESS_UPDATED] = 'accessUpdated'` added — without this entry the structured payload would log `XXXXXXX Unknown structured payload` and silently drop.
- **CHANGE** `methods/accesses.ts:emitUpdateNotifications` — restructures the second emission so the payload is the entire structured object (`{ type, accessId, serial }`) rather than a 3rd arg to `pubsub.emit` (which only takes `(eventName, payload)` and would silently drop the data). The first emission stays as a string `USERNAME_BASED_ACCESSES_CHANGED` for the legacy `accessesChanged` socket event.

## Access versioning — read API + composite-id serialization (Plan 66 Phase D)

Internal plumbing for the new `accesses.getOne` and the composite-id wire format (see `CHANGELOG-v2.md`).

- **NEW** `composeWireAccess(row, historyOfBase?)` in `business/src/accesses/refs.ts`. Takes a storage row and emits the wire-format access object: composes the composite `id` / `createdBy` / `modifiedBy` from the row's bare `<col>` + sibling `<col>Serial` columns, and strips the now-redundant `serial` / `createdBySerial` / `modifiedBySerial` fields so the response stays inside the schema's `additionalProperties: false` whitelist. When `historyOfBase` is passed (history-row case), the wire `id` uses that base instead of the storage's fresh history-row id — so `<base>:<serial>` always means "this version of base."
- **NEW** `composeStoredRef(storedRef, serial)` helper inside `refs.ts`. Handles the `<base> <callerId>` tracking-author format: splices the `:<serial>` into the access-id slice and preserves the space-separated caller tail. (MethodContext.ts already parses callerId from the first space, so this round-trips cleanly.)
- **NEW storage** `Accesses.findHistory(userOrUserId, baseId)` on both engines. Returns history rows where `headId === baseId`, sorted by `modified` ASC (oldest first). PG uses `WHERE user_id = $1 AND head_id = $2`; Mongo uses `{ userId, headId: baseId }.sort({ modified: 1 })`. Each engine's existing `rowToItem` / `applyItemFromDB` pipeline strips `headId` before returning — the caller (composeWireAccess) gets the base from the query parameter.
- **NEW** `accesses.getOne` method handler `findOneAccess` in `methods/accesses.ts`. Parses composite id, looks up the head by base, applies visibility check (app callers see only self + their managed shareds, by base), then either (a) returns the head when bare/serial matches, (b) returns the historical snapshot + `current` hint when serial < head's, or (c) `unknownResource` for never-existed serials. `?includeHistory=true` appends the full chronological history.
- **NEW** `methodsSchema.getOne` entry — `params: { id, includeHistory? }`, `result: { access, current?, history?: [...] }`.
- **NEW route** `GET /accesses/:id` → `accesses.getOne`, with `tryCoerceStringValues` on `includeHistory` so the boolean comes through correctly from query string.
- **`AccessLogic.can('accesses.getOne')`** — added to the switch, returns `!isShared()` (same gate as `accesses.get`).
- **`accesses.getOne` registered in audit `ALL_METHODS`** (`audit/src/ApiMethods.ts`) — without it, `API.register` throws at boot and every api-server test that initializes the API crashes in the `before all` hook. (First Phase D test run had 298 failures from this single oversight.)
- **`composeWireAccess` applied to**: `accesses.get` (list), `accesses.get` deletions, `accesses.create` result, `accesses.update` result (replacing the ad-hoc id rewrite from Phase C), `accesses.checkApp` (matching + mismatching). Audit-driven and storage-driven internals continue to operate on the raw `(base, serial)` columns — composition is purely a presentation-layer concern.
- **Phase C's `snapshotAndApplyUpdate`** rewritten to delegate id composition to `composeWireAccess` instead of building the composite string in-place. Behaviour identical; less duplication.

## Access versioning — update handler + storage snapshot (Plan 66 Phase C)

Wire-up for the revived `accesses.update` (see `CHANGELOG-v2.md`). Internal-only plumbing notes:

- **NEW** `Accesses.snapshotHead(userOrUserId, baseId)` on both engines. Reads the current live head row by base, clones every column/field, replaces `id`/`_id` with a freshly-minted cuid and sets `head_id`/`headId` to the original base. The unique-token partial filters (`WHERE deleted IS NULL AND head_id IS NULL` in PG; `partialFilterExpression: { deleted: $type null, headId: $type null }` in Mongo) exclude the new history row, so the head and snapshot can share a token without violating uniqueness.
- **Handler chain** (`api-server/src/methods/accesses.ts`): `basicAccessAuthorizationCheck → schema-validate → loadAccessForUpdate → enforceUpdateChainRules → snapshotAndApplyUpdate → emitUpdateNotifications`. `loadAccessForUpdate` parses the composite id, conflict-checks `serial`, treats soft-deleted as `unknownResource`, and gates on `AccessLogic.canUpdateAccess`. `enforceUpdateChainRules` resolves `expireAfter → expires` and applies Rules A/D for shared targets + Rules B/C/D for app targets (iterating the user's live shareds, matching by `base`).
- **`AccessLogic.can('accesses.update')`** — added to the switch, returns `!isShared()`. Without this, `basicAccessAuthorizationCheck` threw on the unknown methodId and the handler crashed with `unexpected-error`.
- **Tracking fields** — `update.modifiedBy` is set by the standard `MethodContext.updateTrackingProperties` (caller's bare base). `update.modifiedBySerial` is set explicitly from `context.access.serial` (null today since AccessLogic doesn't yet carry serial — Phase D will plumb it). `update.serial` is set to `(prev || 0) + 1`.
- **NEW error** `stale-resource` (`ErrorIds.StaleResource`, 409) added to `errors/{ErrorIds.ts,factory.ts}`. Used by `accesses.update` and `accesses.delete` on composite-id mismatch.
- **`accesses.delete` composite-id check** — `checkAccessForDeletion` parses the composite, conflict-checks the serial against the head, then rewrites `params.id` to the bare base for downstream stages (`findRelatedAccesses`, `deleteAccesses`) which all expect bare ids.
- **Schema** — `accessesMethods.ts` gains `__ex_update = { params: { id, update: access(Action.UPDATE) }, result: { access: access(Action.READ) } }`. The UPDATE-action `access` schema already exists (Action.UPDATE branch) with the mutable-fields whitelist.
- **Test updates** — 4 pre-Plan-66 "endpoint is gone" tests refreshed to assert the new behavior: `[11UZ]` app-cannot-update-sibling-app → 403, `[U04A]` unknown-id-on-PUT → 404, `[1WXJ]` create-only-shared-cannot-update → 403, `[OS36]` `deleted` in update body → `invalid-parameters-format`. Test IDs preserved; assertions and descriptions updated in place.
- **Race safety** — no transaction (accesses storage has no transactional API). The composite-id check at entry catches the common stale-caller case; the read-then-snapshot-then-update window is narrow enough that genuine concurrent updates are rare. Plan 66 Q12.5=a explicitly accepts no-locking; honest audit captures the version that handled each request.

## Access versioning — business primitives (Plan 66 Phase B)

Internal-only utilities that the upcoming `accesses.update` (Phase C) will consume. No behavior change today besides the Rule D retrofit on `accesses.create` (see `CHANGELOG-v2.md`).

- **NEW** `components/business/src/accesses/refs.ts` — `parseAccessRef(ref)` and `serializeAccessRef({ base, serial })`. Wire format is bare cuid when no serial, `<base>:<serial>` otherwise; separator is `:` (URL-safe, never appears inside a cuid/cuid2 id). Throws on malformed input.
- **NEW** pubsub constant `ACCESS_UPDATED = 'access-updated'` (`components/messages/src/constants.ts` + `index.ts`). Payload shape (set when Phase C fires it): `{ accessId: '<base>:<serial>', serial: number }`. Companion to the existing `USERNAME_BASED_ACCESSES_CHANGED` event so fine-grained subscribers can act on a specific update without refetching.
- **NEW** `AccessLogic.canUpdateAccess(target)` — encodes the §3 caller-vs-target matrix from the plan: no self-update (parses both ids so a future composite ref still matches the caller's bare base), personal-immutable, personal-can-update-non-personal, app-can-update-only-shared-it-manages (chain match by `base` via `parseAccessRef(target.createdBy).base === this.id`), shared-cannot-update-anything. `canUpdateAccess` is the gate; chain-rule application (A/B/C/D on changes) is enforced by the call path in Phase C.

## Access versioning — storage primitives (Plan 66 Phase A)

Lays the schema and storage-layer plumbing for the upcoming `accesses.update` revival. No API surface change yet (the wire-format composite id `<base>:<serial>` and the revived method land in later phases). Both `baseStorage` engines (PostgreSQL, MongoDB) get the same treatment; engines that don't store accesses (sqlite, rqlite, filesystem, influxdb) are untouched.

- **NEW PG columns** on `accesses` table: `serial INTEGER`, `head_id TEXT`, `created_by_serial INTEGER`, `modified_by_serial INTEGER` — all nullable. Added via the new migration `storages/engines/postgresql/migrations/20260512_132200_access_versioning.js` (Plan 32 framework). Same migration tightens the two unique indexes (`idx_access_token`, `idx_access_name_type_deviceName`) to predicate `AND head_id IS NULL` so future history rows don't collide on token/(name+type+deviceName) uniqueness, and adds a new partial index `idx_access_head_id ON accesses(user_id, head_id) WHERE head_id IS NOT NULL` for history-lookup queries. `SCHEMA_SQL` in `DatabasePG.ts` keeps the pre-Plan-66 index predicates because `CREATE TABLE IF NOT EXISTS` is a no-op on existing installs — fresh installs converge once the migration runs at boot.
- **PG migrations directory CJS scope** — added `storages/engines/postgresql/migrations/package.json` with `{ "type": "commonjs" }` so migration files keep the README's `module.exports = { async up () {} }` shape despite the engine package being `"type": "module"`. Without this scope-override the runner's `require()` failed with `module is not defined in ES module scope`.
- **PG `AccessesPG`** — `hasHeadIdCol = true`. `rowToItem` strips `headId` from the returned item (internal storage marker, never on the wire). `BaseStoragePG.findOne` now adds `query.headId = null` when `hasHeadIdCol` is true so the auth-by-token path and `findOne({ id })` can never return a history row.
- **Mongo `Accesses`** — both unique indexes' `partialFilterExpression` extended with `headId: { $type: 'null' }`; new non-unique `{ headId: 1 }` partial index for history queries. New `setHeadIdNullIfMissing` converter forces live-row inserts to set `headId: null` explicitly (the `$type: 'null'` partial filter only matches BSON null, not missing fields). New `stripHeadId` converter on `itemFromDB` keeps `headId` off the wire. New `bootstrap()` method drops the pre-Plan-66 unique indexes (`token_1`, `name_1_type_1_deviceName_1`) and backfills `headId: null` on legacy rows so they re-enter the new unique-token set; idempotent over fresh DBs (`NamespaceNotFound`/`IndexNotFound` are silent successes).
- **Mongo `BaseStorage.findOne`** — adds `query.headId = null`. Equality-null in Mongo matches both missing-and-null fields, so this is a no-op for tables without a `headId` field.
- **`initStorageLayer` is now async** — Mongo's flavor awaits `storageLayer.accesses.bootstrap()` after construction; PG's stays sync (returns `undefined`). `StorageLayer.init` adds `await` accordingly.
- **Behavior unchanged today.** No history rows are written yet (Phase C lands `accesses.update` and the snapshot logic); no composite-id format on the wire yet (Phase D); `accesses.update` still returns `goneResource`. The schema and storage just sit ready.
- **Tests:** full PG matrix at close: **1873 passing, 0 failing, 7 pending** (Plan 67 close baseline ~1872, +1 within noise). Mongo matrix not re-run in this phase — schema-only change paired with engine-specific `bootstrap` test coverage; full Mongo re-run gated on Phase C when behavior actually diverges.
- **Integrity hash — no format-version bump.** Plan 66 §6 called for adding `serial` and `headId` to the canonical-fields list and rolling the integrity-format version. In practice no bump was needed: `@pryv/stable-object-representation/access.js:stringifyAccess0` already serialises every field on the access object (deep-clone + strip known volatile fields like `integrity` / `lastUsed` / `calls` / `apiEndpoint`). New nullable fields `serial` / `head_id` simply roll into the hash automatically — never-updated accesses have absent values (no hash change), versioned accesses include `serial: <N>`, and history rows include both `serial` (frozen) and `headId` (base). The `ACCESS:0:` prefix stays as-is. If we ever want a tamper-detection guarantee that REJECTS a serial removal (vs just detecting an integrity mismatch), bumping to `ACCESS:1:` becomes warranted then; current behavior is detection-via-mismatch.

## Default `storages.series.engine` flipped from `influxdb` to `postgresql`

- **CHANGE** `config/default-config.yml`: `storages.series.engine: influxdb → postgresql`. Operators who want influxdb-backed series storage must now set `storages.series.engine: influxdb` explicitly in override-config.yml (and run a reachable influxd on `http.ip:storages.engines.influxdb.port`).
- **CHANGE** `config/test-config.yml`: pins `series.engine: influxdb` explicitly. Test matrix behavior preserved — series tests still run against influxdb. Pin can be removed once the matrix is re-validated against postgresql series.
- **Why**: raw deploys (the now-canonical install shape per Plan 67's ingress dispatcher) rarely ship influxd. Setting `cluster.hfsWorkers > 0` with the inherited influxdb default produced a silent footgun: HFS workers came up, requests reached the worker, but every write hit a missing backend. PostgreSQL seriesStorage has been first-class since Plan 19. Flipping the default removes the trap for fresh installs.
- **Migration**: existing deploys with `engine: influxdb` set explicitly are unaffected. Deploys without an override that have an actual influxd running need to either keep it running (and add the explicit override) or migrate any existing series data — note: PG and influxdb series stores are NOT cross-compatible, this is a forward-going default.

## In-process HFS ingress dispatcher (api-server)

- **NEW** `components/api-server/src/hfsIngress.ts` — `buildHfsIngress({ hfsHost, hfsPort, logger })` factory returns a `(req, res, fallback) => void` dispatcher.
- **CHANGE** `components/api-server/src/server.ts` now constructs `https.createServer(opts, requestHandler)` where `requestHandler` is a wrapper that calls the HFS dispatcher first, then falls through to `app.expressApp`. The fall-through preserves the prior behavior for all non-HFS paths.
- **Routes:** `^/<user>/events/<id>/series` and `^/<user>/series/batch` are forwarded via `http.request` to `http.ip:http.hfsPort` (default `127.0.0.1:4000`), streaming both request and response bodies. JSON-shaped 502 on upstream unreachable.
- **Tests:** 6 `[HFSI]` cases in `components/api-server/test/hfs-ingress.test.js` cover regex matching, dispatch, fallback, and 502.
- **Note on extraction.** The dispatcher lives inside api-server today because it was the minimum-viable shape for a single dispatcher. When more in-process dispatch lands (previews, mail-templates UI, etc.) or someone needs a clean nginx-swap story, the right shape is to extract the public listener + TLS + dispatcher into a dedicated `components/ingress/` component — filed at `_plans/XXX-Backlog/EXTRACT-INGRESS-COMPONENT.md`.

## boiler config getters — `getConfigSync()` companion; defer module-top reads

- **NEW** `@pryv/boiler` exports `getConfigSync()` — sync access to the fully-loaded config. Throws if `init()` hasn't been called or if async config-loading is still pending. Use anywhere a sync read is needed at request/test time post-init.
- **CHANGE** `getConfigUnsafe(warnOnly)` retained as the documented escape hatch for genuine pre-init reads (returns partial config; with `warnOnly: true` warns instead of throws). Two production sites remain on it after the cleanup: `components/business/src/integrity/integrity.ts:9` (module-top capture; preserves cross-process symmetry between mocha-parent and api-server forked-child that the fixture-time hash compute relies on) and `components/storage/src/index.ts:_ensureMongoDatabase` (test-helpers/dependencies lazy-loads MongoDB at module-load). Plus 3 test-helpers fixture files (`data.ts`, `dynData.ts`, `dependencies.ts`) which run pre-init by lifecycle.
- **CHANGE** Deferred 4 module-top `getConfigUnsafe(true)` reads into function bodies:
  - `components/cache/src/index.ts` — `loadConfiguration()` is now `async` and awaits `getConfig()`. Module-bottom auto-call becomes fire-and-forget with stderr log on misconfig; cache stays inactive on failure instead of killing the worker. Cache ops short-circuit on `!isActive` so the brief async window matches legacy partial-config behavior.
  - `components/previews-server/src/attachmentManagement.ts` — module-top `previewsDirPath` capture → lazy-memoized `getPreviewsDirPath()`. All 3 callers run at request/test time.
  - `components/previews-server/src/runCacheCleanup.ts` — module-top sync config reads → async IIFE that awaits `getConfig()` before constructing `Cache`. Strictly safer than the legacy race against partial config.
  - `components/api-server/src/routes/register.ts` — drops `(true)` warnOnly; caller is express bootstrap post-`await getConfig()`.
- **CHANGE** `components/test-helpers/src/data/events.ts` — module-top `Array.map` calling `integrity.events.set(event, false)` synchronously at module-load → idempotent `ensureIntegrity()` helper. Called from `resetEvents()` and from `helpers-base.ts beforeAll`. Decouples fixture integrity from module-load timing.
- **CHANGE** Renamed `getConfigUnsafe()` (no warnOnly) → `getConfigSync()` at 7 production sites: `api-server/{API,middleware/errors,routes/auth/login,routes/register}.ts`, `business/src/accesses/AccessLogic.ts`, `previews-server/src/attachmentManagement.ts`, `utils/src/api-endpoint.ts`.
- **NOTE** Test matrices at close: PG `1857/1` (only pre-existing `[ASTE]` flake), Mongo `1849/2` (pre-existing `[ASTE]` + `[3TMH]` timing-sensitive webhooks test that passes on standalone re-run).

## ESM flip — components + tests + storages (Plan 57 Phase 5c.2 → 5f close)

- **CHANGE** All 22 production sources flipped to ESM. Every `package.json` for components + storages + engines now has `"type": "module"`; every `.ts` source file uses `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);` to keep its existing CJS-style internal `require()` calls working under the ESM module loader. Default exports use `export default X`; named exports use `export { X }` or `export const X = ...`. Sub-package.json `{"type":"commonjs"}` overrides drop `bin/server` (each component's CJS fork target), three `test/helpers/` directories that use the `module.exports = { ...require('test-helpers') }` spread-mutation pattern, and a few CJS-only fixture/test-engine subtrees.
- **CHANGE** All 13 test directories flipped to ESM same way. `.mocharc.cjs` files stay CJS as Node requires (mocha config is loaded via CJS); the `_ts-register` shim is loaded via `require:` from the base mocha config.
- **CHANGE** `components/middleware/src/project_version.ts` — added an ESM-safe fallback for `readStaticVersion()` that walks upward from the file's own `__dirname` looking for `.api-version`. Fixes a regression that surfaced once forked children (HFS test-helpers, accessStateWorker, etc.) became ESM: `process.mainModule` and `require.main` both went undefined, the function returned null, and the api-version header fell through to the git-describe stamp — breaking every consumer that asserted `/^\d+\.\d+\.\d+/` on it.
- **CHANGE** `components/test-helpers/src/helpers-base.ts:121-128` — the dynamic `for (const method of methods) { const loaded = require('api-server/src/methods/' + method); if (typeof loaded === 'function') { ... } }` loop was silently skipping every method registration once api-server became ESM (Node 24 `require(esm)` returns the namespace object, not the function). Fixed: unwrap `loaded.default` first. This single fix turned a "119 failing" intermediate api-server run into 978/0.
- **CHANGE** Storages barrel (`storages/index.ts`) exposes `database`, `databasePG`, `connection`, `storageLayer`, `userAccountStorage`, `usersLocalIndex`, `platformDB`, `auditStorage`, `seriesConnection`, `dataStoreModule` as live-bound `let` exports updated by `_refreshExports()` after `init()` and `reset()`. New test-only `_setPlatformDBForTest(db)` setter replaces the now-incompatible `Object.defineProperty(storages, 'platformDB', ...)` pattern (ESM module namespace properties are non-configurable).
- **CHANGE** Business `system-streams/index.ts` — top-level `let` bindings replace the previous `module.exports = X; X.foo = Y` mutation pattern; live-bound exports propagate state changes (e.g. `accountChildren` reassignment in `initializeState()`) to all consumers without breaking the namespace.
- **CHANGE** Storages PG engine: `storages/engines/postgresql/test/{global,audit-conformance}.test.js` had a pre-existing `_internals.getLogger = X` direct assignment that was always wrong (the export defines `getLogger` as a get-only property; CJS plain-object assignment silently shadowed the getter, ESM frozen namespace throws `Cannot add property getLogger`). Fixed by destructuring `{ _internals }` and using the proper `_internals.set('getLogger', X)` API.
- **CHANGE** Several `module.exports = ClassName` default-exports in test fixtures (`HttpServer` in business + api-server, `SyslogWatch`, `InfluxConnection.test.js`'s `conformanceTests` factory) became `export default ClassName`, with consumers patched to `.default`-unwrap.
- **CHANGE** `bin/_ts-register.js` is retained — its `require.extensions['.ts'] = require.extensions['.js']` mutation is still load-bearing for the three CJS helper subdirectories and the forked CJS `bin/server` targets that do extensionless deep `.ts` requires (e.g. `require('test-helpers/src/helpers-base')`, `require('messages/src/cluster_kv')`). Phase 5g experiment (commenting out the line) regressed the matrix; full removal moves to backlog.
- **NOTE** Test matrices: PG `1857/3`, Mongo `1852/1` — failures are pre-existing flakes (`[ASTE]` audit matrix-state, `[3TMH]` webhook timeout, occasional webhook DELETE app-token race with stale DB residue). No ESM regressions; both engines are correctness-equivalent to the pre-5f baselines (1858/2 and 1853/0).
- **NOTE** Top-level `await` is now syntactically available in any `.ts` file. The storages barrel still uses `async init()` (consumer-compatible with Node 24 `require(esm)` interop); switching it to TLA is the unblocker for `XX-finalize-storages-plugin-later` and is left as a follow-up.

## TypeScript conversion — storages/ top-level + shared + datastores (10 files, Plan 57 Phase 5c.1)

- **CHANGE** `.js → .ts` for the 10 production source files in `storages/` that Phases 1–3 left untouched (they were outside the `storages/interfaces/*` and `storages/engines/*` scope): `storages/{index,internals,manifest-schema,pluginLoader}.ts`, `storages/shared/{DeletionModesFields,treeUtils,localStoreEventQueries}.ts`, `storages/datastores/account/{index,AccountUserEvents,AccountUserStreams}.ts`. Added module markers + two minor TS-narrowing fixes: optional positional args on `fieldToEvent (fieldName, value, streamConfig, time?, createdBy?)` and `const engines: Record<string, any> = {}` in pluginLoader.
- **NOTE** `components/` + `storages/` production source is now **100% TypeScript**. Only `.mocharc.js` test-config files in `storages/engines/*` remain `.js` (intentional — mocha config). Runtime is still source-loaded via `bin/_ts-register.js` shim. Sets up Phase 5c.2 (rewrite source `require()` → `import`).

## tsconfig: `module/moduleResolution: nodenext` (Plan 57 Phase 5b)

- **CHANGE** `tsconfig.json` — `module: commonjs` → `nodenext`, `moduleResolution: node` → `nodenext`. Under `nodenext`, tsc decides per-file CJS-vs-ESM emit based on the closest enclosing `package.json` `"type"` field. Since no package.json declares `"type": "module"` yet, all files still emit CJS — no runtime change. Validates the toolchain switch in isolation; per-file emit format flips in Phase 5c onwards as packages opt into `"type": "module"`.
- **NOTE** Build verification: `dist/components/api-server/src/server.js` still has `Object.defineProperty(exports, "__esModule")` + `require()` (CJS shape). PG matrix 1860/0 unchanged.

## Pre-flight characterization tests for ESM flip (Plan 57 Phase 5a)

- **NEW** `storages/test/barrel-init-order.test.js` — 5 `[BIO]` cases pinning the current CJS barrel contract: pre-init getter access returns `undefined` (does not throw), `pluginLoader` is exposed regardless, `init()` is idempotent, `reset()` returns to pre-init state. ESM with top-level `await` in the barrel would fundamentally change pre-init semantics — without this pin a regression direction (silent vs throw) lands undetected on `feat/ts-esm`.
- **NEW** `components/messages/test/worker-fork-ts-loading.test.js` + `fixtures/wftl-worker.js` — 2 `[WFTL]` cases pinning the Phase 1 NODE_OPTIONS-shim mechanism: parent process has `NODE_OPTIONS=--require=…/_ts-register`, forked children inherit it and can `require()` a `.ts` source file without explicit shim load. Phase 5e drops the shim — must remain functionally equivalent under native ESM `.ts` loading or every `child_process.fork()` target (cluster_kv master, accessStateWorker, hfs background) breaks.
- **NEW** `storages/test/engine-runtime-contract.test.js` — 33 `[ERC]` cases, one per (engine × required export) combination across all 6 engines (filesystem, mongodb, postgresql, sqlite, rqlite, influxdb). Asserts each engine's loaded module exports the methods that `pluginLoader.REQUIRED_EXPORTS` demands for each storageType in its manifest. ESM `export { foo }` vs CJS `module.exports = { foo }` typically shifts exports under a `default` namespace — without this pin the silent shape change crashes consumers at deferred runtime, not at compile time.
- **NOTE** All 40 tests run against the current CJS state. Their value is in pinning behavior so Phase 5b–5g regressions are loud at unit-tier instead of surfacing in production.

## TypeScript conversion — api-server component (82 source files)

- **CHANGE** `.js → .ts` for every source file under `components/api-server/src/` across 8 sub-folders: top-level (5: `API`, `Result`, `application`, `expressApp`, `index`, `server`), `methods/` (12), `methods/auth/` (3), `methods/helpers/` (6), `methods/streams/` (5), `middleware/` (3), `routes/` (15 incl. `routes/auth/` + `routes/reg/`), `schema/` (22), `socket-io/` (2). Total: **82 source renames**. Plus the established Phase 4 fix-up patterns: module markers, `: any` casts on mutable response/options/query objects (e.g. `routes/reg/access.ts` response, `methods/accesses.ts` query, `routes/events.ts` params, `schema/{stream,user,access}.ts` mutable schema base), class field declarations (`Server.isAuditActive`), Promise<void> typed on void-resolving constructors (`server.ts` https-options ack), optional positional args (`?:`) on `nextElement`/`runNextMethod`/`isAccessExpired`/`nextPermission`, `Object.entries`/`Object.values` casts for nested config iteration in `methods/auth/register.ts` regions/zones/hostings, one `as any` cast on `system.ts` user-list entry that gets a `.core` mutated.
- **CHANGE** `components/api-server/package.json` `main` bumped `src/index.js → src/index.ts`.
- **FIX** `application.ts:259` — pre-existing typo `this.customAuthStep` (undefined) at logger.debug 2nd arg, masked the latent crash where passing a function to boiler's `inspectAndHide` throws `JSON.parse('undefined')` (`JSON.stringify(fn) === undefined`). Removing the 2nd arg entirely (the boolean is already in the message string) preserves the log information without crashing the worker on any test that exercises `getCustomAuthFunction()`.
- **PLAN57-FIXUP** `methods/accesses.ts:362-368` — pre-existing operator-precedence bug since `685034dd` (2023-10-13): `if (!accessToDelete.type === 'personal')` always evaluates to false (precedence: `!` before `===`), so the early-return branch is dead and `findRelatedAccesses` runs for every access type. Preserved current observed behavior with a defensive cast and a marker comment; tracked at `_plans/XXX-Backlog/ACCESSES-FIND-RELATED-PRECEDENCE-BUG.md`.
- **NOTE** Runtime is still source-loaded via the `bin/_ts-register.js` shim from Phase 1; deployability invariant preserved. **All `components/` + `storages/` source code is now 100% TypeScript** — Phase 5 (ESM flip + drop the shim) is unblocked.

## TypeScript conversion — business component (67 source files)

- **CHANGE** `.js → .ts` for every source file under `components/business/src/` across 14 sub-folders: top-level (2), `accesses/` (2), `acme/` (12), `auth/` (2), `backup/` (3), `bootstrap/` (10), `integrity/` (4), `mfa/` (7), `observability/` (6), `series/` (8), `system-streams/` (1), `types/` (5), `users/` (5), `webhooks/` (2). Total: **67 source renames**. Module markers added (`import type {} from 'node:fs'`), class field declarations (`foo: any;`) added wherever `this.foo = ...` was set in constructor, static class members declared (`static PERMISSION_LEVEL_*` on `AccessLogic`, `static replaceAll`/`replaceRecursively` on `mfa/Service`), destructure-default opts annotated `{ x, y }: any = {}`, mutation-after-`new Error(...)` patterns annotated `const err: any = new Error(...)`, `Object.entries(map)` widened with `as Array<[string, any]>` casts at iteration sites, `Object.values(map)` casts to `as any[]`, `Promise<void>` typed on void-resolving constructors, optional positional args `?:` on `_restoreSingleUser`/`_verifyEventIntegrity`/`setUserPassword`/`#issue`. One existing-bug callout: `IntegrityStream` constructor cast `as any` because the upstream type signature lacks the algorithm arg.
- **CHANGE** `components/business/package.json` `main` bumped `src/index.js → src/index.ts` so the workspace symlink resolution + `bin/_ts-register.js` shim resolve `.ts` first.
- **NOTE** Runtime is still source-loaded via the `bin/_ts-register.js` shim from Phase 1; deployability invariant preserved.

## TypeScript conversion — middleware, audit, hfs-server, test-helpers (74 source files)

- **CHANGE** `.js → .ts` for every source file under `components/middleware/src/` (15), `components/audit/src/` (16), `components/hfs-server/src/` (16), and `components/test-helpers/src/` (26 — 21 top-level + 5 in `data/`). Total: **74 source renames** plus `components/api-server/.mocharc.js` `require: 'test-helpers/src/helpers-c.js' → '…/helpers-c.ts'`. Module markers added (`import type {} from 'node:fs'`) on every renamed file (script-vs-module disambiguation), default-arg objects annotated `: any` on consumers that mutate them, `Promise<void>` typed on void-resolving constructors, optional callback params (`?:`) on tail-call recursive helpers, `super_` accesses on `util.inherits` classes cast `(SubClass as any).super_`, variadic `arguments` rewritten as `...rest: any[]`, and one `errorlogger` → `errorLogger` typo fix on `Server` (lowercase declaration was inconsistent with assignment + use sites).
- **CHANGE** `package.json` `main` bumped `src/index.js → src/index.ts` (or `src/server.js → src/server.ts` for hfs-server) on each touched component so the workspace symlink resolution + `bin/_ts-register.js` shim resolve `.ts` first.
- **NOTE** Runtime is still source-loaded via the `bin/_ts-register.js` shim from Phase 1; deployability invariant preserved.

## TypeScript toolchain — direct dep + emit pipeline (no source changes yet)

- **CHANGE** `package.json` — `typescript ^5.9.3` and `@types/node ^24.0.0` added to `devDependencies`. TypeScript was previously pulled transitively via `neostandard`; now it's pinned directly so the build pipeline doesn't break when neostandard updates.
- **CHANGE** `tsconfig.json` — reshape from a JSDoc-only checker config to an emit-capable config: `target: es2022`, `module: commonjs`, `outDir: ./dist`, `rootDir: .`, `esModuleInterop: true`, `skipLibCheck: true`. `checkJs` flipped to `false` — the previous `checkJs: true` baseline accumulated 7,200+ silent errors that nobody enforced; quality going forward is gated through new `.ts` conversions instead. `allowJs: true` remains so the codebase keeps building during incremental conversion. Includes broadened to cover `components/`, `storages/`, and `bin/` (was `components/` + `test/` only).
- **NEW** `justfile` recipes — `just typecheck` (tsc --noEmit) and `just build` (tsc emit to ./dist).
- **CHANGE** `.gitignore` — `/dist` ignored.
- **NOTE** Runtime is unchanged. `bin/master.js` still loads from source under `components/` + `storages/`; `dist/` is informational until later phases convert sources to `.ts` and flip the runtime entry. The deployability invariant — every commit on this branch keeps `bin/master.js` runnable from source — is preserved.

## PG `$inc` JSONB-path collision — `multiple assignments to same column`

- **FIX** `storages/engines/postgresql/src/user/BaseStoragePG.ts` — `_buildUpdateClauses` `$inc` loop emitted one `SET col = jsonb_set(...)` clause per dotted-path entry. When a single update contained ≥2 entries sharing the same top-level column (e.g. `$inc: { 'calls.events:get': 1, 'calls.accesses:get': 1 }`, produced by every batched API call when `accessTracking.isActive: true`), Postgres rejected the UPDATE with `multiple assignments to same column "calls"`. Per-method counters were silently dropped (the storage error was caught + logged by `updateAccessUsageStats.js` after the API response had already returned 200). Fix groups dotted-path `$inc` entries by top-key and emits ONE nested `jsonb_set(jsonb_set(..., k1, v1), k2, v2)` clause per column. Each nested call reads the original column value (`col->>$key`), preserving Mongo `$inc` disjoint-paths semantics.
- **TEST** new `[BTRK]` regression in `components/api-server/test/root-seq.test.js`: issues a real batched `POST /<username>` with `events.get` + `accesses.get` and asserts both per-method counters move (and by the same delta). Pre-fix the assertion fails because the SQL crashes and counters stay at baseline.

## Audit syslog transport — error listener prevents worker crash on missing socket

- **FIX** `components/audit/src/syslog/Syslog.js` — the `winston-syslog` transport's underlying `unix-dgram` socket emits `'error'` on the first send when the configured socket path doesn't exist (typical containerized deploy with no `/dev/log`). `winston-transport` extends `stream.Writable`, and `Writable.emit('error', err)` with no listener throws synchronously → worker exits code 7 → cluster master recycles → user-visible: registration row landed in `users_index` but the auth poll on `core-<id>.<domain>/reg/access/<key>` times out with no token issued. Now `transport.on('error', err => logger.warn('audit syslog dropped', err))` so audit emits become best-effort observability instead of a load-bearing path.
- **CHANGE** `config/default-config.yml` — `audit.syslog.active: false` (operator-facing, in `CHANGELOG-v2.md`). Defense in depth: even if the listener regresses, the gate at `audit/src/syslog/index.js:18` still short-circuits the whole code path.

## Bootstrap bundle schema — v2 (forward-compat-friendly)

- **CHANGE** `components/business/src/bootstrap/Bundle.js`: `BUNDLE_VERSION`
  bumped `1` → `2`. v2 adds an optional
  `platformSecrets.letsEncrypt.atRestKey` field carrying the cluster-wide
  AES-GCM key used by `AtRestEncryption`.
- **CHANGE** `Bundle.validate()` accepts any version in `1..BUNDLE_VERSION`
  (was strict equality on the current version). Producers always emit the
  latest version; consumers reject only forward-compat unknown versions or
  `version <= 0`. Restores graceful upgrade across mixed-version clusters
  during the rolling-out window.
- **CHANGE** `Bundle.assemble()` only emits `platformSecrets.letsEncrypt`
  when the input supplies an `atRestKey` — keeps v2 bundles minimal when
  the issuing core has no LE secret to ship. Bundle version stays `2`
  regardless.
- **CHANGE** `applyBundle.writeOverrideConfig()`: when the bundle ships
  `platformSecrets.letsEncrypt.atRestKey`, write it under
  `letsEncrypt.atRestKey` in the joiner's `override-config.yml`.
- **CHANGE** `cliOps.newCore()` accepts `secrets.letsEncryptAtRestKey`;
  forwards to `Bundle.assemble`. `bin/bootstrap.js` reads
  `config.get('letsEncrypt:atRestKey')` and threads it through (only when
  it's a real value — `REPLACE ME` placeholder is filtered out by
  `isUsableSecret`).
- **TESTS** `[BUNDLE]` +6 cases (omits/carries `letsEncrypt`, accepts v1
  shape, accepts v2 shape, rejects version 0, rejects malformed
  `letsEncrypt`); `[APPLYBUNDLE]` +1 case (writes
  `override.letsEncrypt.atRestKey`); `[BOOTSTRAPE2E]` +1 case (issuer →
  consumer round-trip of `atRestKey`). `just test business`: 363/0 (was
  354).

## Cluster-mode state fixes — accessState on PlatformDB + `cluster_kv` primitive

A class of bugs where module-scope `new Map()` looks fine in single-process
tests but breaks under `cluster.fork()` because each worker holds its own
copy. Surfaced in production as a 50 % auth-poll failure rate
(`/reg/access/:key` polls round-robin across workers; the second poll lands
on a worker whose Map is empty).

- **FIX** `components/api-server/src/routes/reg/accessState.js` — replaces
  the in-memory `new Map()` with PlatformDB-backed storage (rqlite
  `keyValue` rows under `access-state/<key>`). API turned async; the route
  in `routes/reg/access.js` is now async with try/catch wrappers. POST
  splits into `buildState()` → URL decoration (`pollUrl`/`authUrl`) →
  `persist()` so the URLs computed from per-core routing land in the
  stored state without an extra round-trip. Cluster-wide AND
  restart-survivable for free; the lazy expire on `get` matches the
  existing `tls-cert/*` posture.
- **NEW** `storages/interfaces/platformStorage/PlatformDB.js` — four new
  methods on the interface: `setAccessState(key, value, expiresAt)`,
  `getAccessState(key)`, `deleteAccessState(key)`,
  `sweepExpiredAccessStates(now?)`. rqlite engine implements them;
  `[ACCESSSTATE]` 8 conformance cases.
- **NEW** `components/messages/src/cluster_kv.js` — master-held key/value
  store + worker IPC primitive for the ephemeral cross-worker state
  class (single-core scope only; cross-core state goes to PlatformDB).
  Wire format `kv:get/set/delete/clear` with namespaced replies. Lazy
  expire on `get` + 60 s sweeper. In-process fallback when `process.send`
  isn't available (single-process tests, CLI tools). Wired in
  `bin/master.js` after `tcpPubsub.init()`. 14 unit cases under
  `[CLUSTERKV]`.
- **FIX** `components/business/src/mfa/SessionStore.js` +
  `components/business/src/mfa/index.js` — MFA session store backed on
  `cluster_kv` instead of a per-instance `Map`. API turned async
  (`create`/`has`/`get`/`clear`/`clearAll`). Same bug family as the
  accessState §12: login lands on worker A, verify hits worker B → "MFA
  session not found". The header comment that said "single-core only"
  reworded — under `cluster.fork()` "process-wide" is per-worker, not
  per-core. `[MT5A]` cross-worker case added.
- **NEW** `components/test-helpers/src/clusterFixture.js` +
  `components/api-server/test/clusterWorkers/accessStateWorker.js` +
  `components/api-server/test/access-state-cluster-seq.test.js` —
  multi-worker test fixture (forks N children via `child_process.fork`,
  JSON-RPC over IPC, ready handshake on boot). `[XS12A/B/C]` regression
  cases would fail against the pre-Plan-55 in-memory Map.

## Post-deps-bump fix-ups — uuid call sites + backloop.dev lazy require

Two follow-ups missed when the deps bump landed; both crashed the production
Docker image at boot before any config was read.

- **FIX** `components/business/src/mfa/Profile.js` +
  `components/business/src/mfa/SessionStore.js` — swap
  `const { v4: uuidv4 } = require('uuid')` →
  `const { randomUUID: uuidv4 } = require('node:crypto')`. Same alias, no
  call-site churn. The `uuid` package was dropped from `package.json` in the
  earlier deps bump but these two MFA files still required it; first MFA-
  touching require chain (`api-server/methods/auth/login → mfa`) crashed
  `MODULE_NOT_FOUND`. RFC-4122 v4 byte-equivalent.
- **FIX** `components/api-server/src/server.js` — move
  `require('backloop.dev').httpsOptionsAsync` from top-level into the
  `if (config.get('http:ssl:backloop.dev'))` block. `npm install --omit=dev`
  skips `backloop.dev` because workspace promotion marks it `"dev": true`
  in the lockfile, so the production image has no copy on disk; lazy-require
  keeps the dev-loop path working while letting prod boot.

## Deploy hardening — single-core LE first-boot, embedded DNS, Dockerfile

A bundle of five fixes surfaced by a fresh single-core Dokku deploy with
`letsEncrypt.enabled: true` + embedded DNS + ACME DNS-01 wildcard.

- **NEW** `components/business/src/acme/selfSignedPlaceholder.js` — when
  `letsEncrypt.enabled` is on and the configured `http.ssl.keyFile` doesn't
  exist yet, master writes a 1-day self-signed RSA-2048 cert at the
  configured paths *before forking workers*. Workers' `https.createServer`
  ENOENT-races would otherwise restart-loop the cluster until ACME issued
  the first cert. Real cert hot-swaps via `setSecureContext` when ACME
  completes (existing `acme:rotate` IPC + `reloadTls()` path). CN + SAN
  derived from `deriveHostnames()` — same hostname the eventual ACME cert
  carries. Pure node-forge (already a transitive of acme-client; no new
  dep).
- **CHANGE** `storages/engines/rqlite/src/rqliteProcess.js` — `-disco-mode
  dns` + `-bootstrap-expect 1` flags now gated on a new
  `cluster.discoveryEnabled: true` opt instead of unconditionally on
  `dnsDomain != null`. Single-core deploys with `dns.domain` set (so the
  embedded DNS can serve `<coreId>.<domain>`) no longer have rqlited block
  for 30 s waiting for `lsc.<domain>` peers via the embedded DNS that only
  starts *after* rqlited is ready.
- **CHANGE** `components/business/src/bootstrap/applyBundle.js` — bootstrap
  bundle now writes `cluster.discoveryEnabled: true` into the joiner's
  `override-config.yml` when the bundle ships a `cluster.domain` (DNS-based
  multi-core). DNSless multi-core deliberately leaves the flag unset —
  peers find each other via explicit `core.url` instead.
- **CHANGE** `components/dns-server/src/DnsServer.js` — embedded DNS now
  resolves `<coreId>.<domain>` from PlatformDB. Previously such queries
  fell into the `#answerUsername` path → NXDOMAIN, leaving the hostname
  advertised in `hostings.*.availableCore` (and used for inter-core HTTP
  routing) unreachable unless the operator pre-populated
  `dns.staticEntries`. New private branch consults
  `platform.getCoreInfo(prefix)` between `staticEntries` and the username
  fallback; record-emission tail extracted into `#emitCoreInfoRecords` and
  shared with `#answerUsername`. Operator overrides via `dns.staticEntries`
  still win.
- **CHANGE** `components/platform/src/Platform.js` — `coreIdToUrl()` now
  returns slash-terminated URLs in all branches (cache hit, derived,
  dnsLess fallback). Centralized via a small `withTrailingSlash()` helper.
  Three downstream consumers that did `coreUrl + '/something'` updated to
  drop the leading slash and avoid double-slash:
  `business/src/auth/registration.js` cross-core forward POST,
  `api-server/src/routes/reg/legacy.js` `?username=` redirect,
  `api-server/src/routes/reg/access.js` `pollBase` (defensive — operator
  may supply `core:url` with or without slash). Two `register.js` sites
  that bypass `coreIdToUrl()` (the `coreUrl || ApiEndpoint.build('', null)`
  fallbacks for the unknown-email and single-core/unconfigured branches)
  wrapped at the call site.
- **CHANGE** `Dockerfile` — `EXPOSE` now declares `80 443 3000 3001 4000
  53/udp` (was just `3000`). Dokku's `dokku ports:add` only publishes ports
  the Dockerfile exposes, so native HTTPS + embedded DNS deployments needed
  an explicit `docker-options:add` workaround. EXPOSE is informational
  only — no port is actually bound until the operator publishes it.
  `INSTALL.md` Dokku section gained a paragraph about
  `dokku ports:add http:80:80 https:443:443`.
- Local validation: PG `business` 354/0 (was 346, +8 new `[SSPL]` for the
  self-signed placeholder); PG `dns-server` 29/0 (was 26, +3 new `[DN35]`
  `[DN36]` `[DN37]` for the PlatformDB-resolved `<coreId>.<domain>` branch);
  rqlite-engine `[RQARGS]` 18/0 (was 15, +3 covering single-core /
  no-domain / discovery-without-domain); api-server PG full 967/0. Full
  `just test all` (PG) and `just test-mongo all` matrix at plan close.

## `z-schema` → `ajv` (with z-schema-shaped error wrapper)

- **DEP** `z-schema` removed from `package.json` `dependencies`. Replaced with `ajv@^8` + `ajv-draft-04` (our schemas use the draft-04 `id:` keyword) + `ajv-formats`.
- **NEW** `components/utils/src/jsonValidator.js` — backed by ajv-draft-04, exposes the slice of the legacy z-schema API that callers depend on (`validate(data, schema, callback?)` either sync-returning-bool or async-via-callback, `validateSchema(schema)`, `getLastError()` / `getLastErrors()` / `lastReport`). Errors are reshaped to z-schema's wire format: `{ code, params: [], message, path }` with z-schema-style codes (`PATTERN`, `OBJECT_MISSING_REQUIRED_PROPERTY`, `INVALID_TYPE`, `MIN_LENGTH`, `MAX_LENGTH`, etc.) so `commonFunctions._addCustomMessage` and the `messages: { CODE: { code, message } }` blocks in schema files keep working unchanged. `required`-error paths end with `/` (e.g. `#/`) to match z-schema's exact shape so paramId fallback in `_addCustomMessage` resolves correctly.
- **CHANGE** wrapper uses **per-schema fresh ajv instances**. Pryv schemas build new schema objects per request (e.g. `access.permissions(action)` returns a fresh top-level object each call, with nested `id: 'streamPermission'`); a shared registry would error with "reference resolves to more than one schema" on the second compile.
- **CHANGE** wrapper pre-processes each schema with `stripUnreferencedIds` — drops schema-level `id` strings whose values aren't `$ref`-targeted from anywhere in the schema. Distinguishes schema-level `id: 'foo'` (drop if unused) from data-property-named `id: { type: 'string' }` (always keep). Top-level id is preserved so self-references (e.g. `systemStreamsSchema → $ref: 'systemStreamsSchema'`) keep resolving.
- **CHANGE** `components/api-server/src/schema/event.js` — `id`-pattern regex replaced `\\:` (escaped colon) with plain `:`. ajv compiles `pattern` strings with the `u` (unicode) flag, which rejects unnecessary escapes; the colon is not a regex metacharacter and works in both modes.
- **CHANGE** `components/api-server/src/schema/methodError.js` — `subErrors.items.$ref: '#error'` (id-fragment) replaced with `$ref: '#'` (root self-reference). ajv-draft-04 doesn't auto-treat top-level `id: 'error'` as an in-document anchor; root self-ref is the portable form across both validators.
- **CHANGE** Three production callers migrated from `require('z-schema')`: `components/api-server/src/schema/validation.js` (the API method validator entry point), `components/business/src/types.js` (TypeRepository for event-type validation; both the lazy `TypeValidator.validateWithSchema` and the eager `TypeRepository._validator`), `components/api-server/test/helpers/validation.js` (test-side response-shape assertions). Callers consume the wrapper via `const { jsonValidator } = require('utils'); const v = jsonValidator()`.
- Local validation: PG `just test all` → 1742 / 0; Mongo `just test-mongo all` → 1735 / 0 (PG-pool exhaustion flake during cross-engine matrix runs cleared after `pg_ctl restart` — environmental, not from this slice).

## `mongodb` driver 4.17 → 7.2 bump

- **DEP** `mongodb` bumped from `^4.11.0` to `^7.2.0`. Three majors of driver: v5 removed callback-style APIs entirely (Promise-only), v6 dropped legacy `findOneAndUpdate` `{ value: doc }` wrapper (returns the doc directly), v7 ships BSON v7 + new connection-string parser + `@mongodb-js/saslprep`.
- **CHANGE** `storages/engines/mongodb/src/Database.js` — every collection method (`findOne`, `find().toArray()`, `insertOne/Many`, `updateOne/Many`, `findOneAndUpdate`, `deleteOne/Many`, `countDocuments`, `drop`, `listIndexes`, `dropDatabase`) wrapped via two new local helpers `p2c(promise, callback)` / `p2cWithDup(promise, callback)`. The Database class still exposes its callback-shaped public API to consumers (storages/business/api-server) — only the driver-facing internals changed. `findOneAndUpdate` now returns the doc directly: dropped the `r && r.value` indirection. The connection bootstrap no longer issues `db('admin').command({ setFeatureCompatibilityVersion: '6.0' })` — server FCV is an operator concern, not application init (and v7's `confirm: true` requirement breaks against older servers).
- Connection options (`connectTimeoutMS`, `socketTimeoutMS`, `writeConcern: { j, w }`, `appname`) all forward-compatible.
- `mongodb-core` was a stale `devDependency` with zero consumers — left in the file for now (separate cleanup if anyone touches it).
- Local validation: PG `just test all` → 1742 / 0; Mongo `just test-mongo all` → 1735 / 0 (one PG-pool exhaustion flake during the cross-engine run sequence, not a regression — cleared after a `pg_ctl restart -m fast`).

## Drop `bluebird` from production runtime

- **DROP** `bluebird` from root `package.json` `dependencies`. 26 production files migrated. Pass 1 (8 sites) replaced `bluebird.try` / `bluebird.all` / `bluebird.map` / `bluebird.mapSeries` with native equivalents (`Promise.all`, `Promise.all(arr.map(fn))`, for-of + await). Pass 2 (74 sites) replaced `bluebird.fromCallback((cb) => fn(args, cb))` with a tiny in-tree helper `fromCallback` exposed from `components/utils/`.
- **NEW** `components/utils/src/fromCallback.js` — 9-line wrapper that turns a `(cb) => ...` thunk into a Promise resolving with the callback's value (or rejecting with the callback's err). Identical semantics to bluebird's `fromCallback`. Exported as `utils.fromCallback`.
- **MOVE** `bluebird` from `dependencies` to `devDependencies` — three test files (`components/storage/test/hook.js`, `components/hfs-server/test/support/child_process.js`, `storages/engines/mongodb/test/hook.js`) still import it for legacy promise wiring; migrating them is a test-infra refactor for later (or folds into TS+ESM). `npm ls bluebird --omit=dev` shows no direct production dep; `bluebird@3.7.2` survives only via `email-templates → consolidate` (out of our control).
- **CHANGE** `components/test-helpers/src/helpers-base.js` — dropped the no-op `bluebird: require('bluebird')` re-export. Zero consumers grep-confirmed.
- Local validation: PG `just test all` → 1742 / 0; Mongo `just test-mongo all` → 1735 / 0 (one transient `[WHBK] [BLNP]/[1VIT]` webhook-retry-state flake on a single matrix run, cleared on re-run — same family as the documented `[WH01]` flakes; not caused by this slice).

## Drop `async` (callback control-flow lib) from production runtime

- **CHANGE** 9 production files migrated from `async.series` / `forEachSeries` / `forEachOfSeries` / `until` to native `async`/`await` + for-of/while loops. Affected: `components/api-server/src/API.js` (forEachSeries → manual `runNextMethod` chain to preserve tracing+error semantics), `components/api-server/src/Result.js` (forEachOfSeries → `nextElement` chain), `components/api-server/src/methods/accesses.js` (forEachSeries + nested series → IIFE async/await), `components/api-server/src/methods/events.js` (series → linear async/await), `components/api-server/src/methods/profile.js` (series → callback chain), `components/hfs-server/src/metadata_cache.js` (series of mixed sync+promise → linear async/await; deleted unused `toCallback` helper), `components/test-helpers/src/{InstanceManager,DynamicInstanceManager}.js` (until → while loop), `components/test-helpers/src/data.js` (5 series sites → IIFE async/await; introduced tiny `runSeries` helper for `dumpCurrent`/`restoreFromDump` which mix callback-style step lists).
- **MOVE** `async` from `dependencies` to `devDependencies`. Several `*-seq.test.js` files still use `async.series` / `async.eachSeries`; migrating those is a test-infra refactor we can do alongside the TS+ESM conversion.
- `npm ls async --omit=dev` shows no direct dep; `async@3.2.6` remains as a transitive of `nconf` (boiler) and `winston` — out of scope here.
- Local validation: PG `just test all` → 1742 / 0; Mongo `just test-mongo all` → 1735 / 0.

## `cuid` → `@paralleldrive/cuid2` for production ID minting

- **DEP** Added `@paralleldrive/cuid2@^3.3.0` to `dependencies`. Moved `cuid@^2.1.8` from `dependencies` to `devDependencies` — test-helpers still uses `cuid.slug()` (cuid2 has no `.slug()` equivalent) so cuid is kept as a dev-only dep.
- **CHANGE** 17 production files migrated from `require('cuid')` to `const { createId: cuid } = require('@paralleldrive/cuid2')` (or `createId: generateId` where the local alias was `generateId`). All call sites already use `cuid()` (default 24-char form) — cuid2's `createId()` is a clean drop-in.
- **CHANGE** `components/api-server/src/schema/event.js` — id-format pattern broadened to accept three alternatives: system-stream id (`:scope:name`), legacy cuid v1/v2 (`^c[a-z0-9-]{24}$`), and cuid2 (`^[a-z][a-z0-9]{23}$`). The legacy pattern stays because existing IDs in databases are still cuid v1/v2 strings; the new pattern is required because cuid2 IDs don't share the `c…` prefix.
- **NOTE — externally visible format change**: every newly minted event/stream/access/webhook/session/password-reset ID will be **24 lowercase alphanumeric chars without a `c` prefix** (cuid2 format), versus the prior `c[a-z0-9-]{24}` (25 chars total) cuid v1/v2 format. Existing IDs in production databases remain valid (string columns; no migration). Clients that regex-validate IDs against the legacy `^c[…]` pattern will need updating; the relaxed schema regex above accepts both.
- Local validation: PG `just test all` → 1742 / 0; Mongo `just test-mongo all` → 1735 / 0.

## `lru-cache` 7.14 → 11.0; `cron` 2.4 → 4.4

- **DEP** `lru-cache` bumped from `^7.14.1` to `^11.0.0`. The default export is now `{ LRUCache }` (renamed in v8). Six call sites updated with the alias trick `const { LRUCache: LRU } = require('lru-cache')` so the existing `new LRU({ … })` constructions stay verbatim. Affected: `components/cache/src/index.js`, `components/hfs-server/src/metadata_cache.js`, `components/hfs-server/src/web/op/store_series_batch.js`, `storages/engines/postgresql/src/AuditStoragePG.js`, `storages/engines/sqlite/src/userAccountStorage.js`, `storages/engines/sqlite/src/userSQLite/Storage.js`. Constructor options (`max`, `ttl`, `dispose(value, key)`) are forward-compatible.
- **DEP** `cron` bumped from `^2.4.4` to `^4.4.0`. v4 changed the constructor: `new CronJob({ cronTime, onTick })` no longer works (the constructor is positional in v4); use `CronJob.from({ cronTime, onTick })` instead. Single call site updated in `components/previews-server/src/routes/event-previews.js`. Cron pattern format unchanged (6-field with seconds slot still supported).
- Local validation: PG `just test all` → 1742 / 0; Mongo `just test-mongo all` → 1735 / 0.

## Tracing as a no-op shim; drop jaeger-client + cls-hooked + opentracing

- **CHANGE** `components/tracing/src/Tracing.js` — collapsed to a single `DummyTracing` no-op class. The exported `Tracing` and `DummyTracing` symbols both now point at the same no-op. The architectural slot is preserved so a future tracer (e.g. an OpenTelemetry adapter) can plug in here without touching consumers.
- **CHANGE** `components/tracing/src/index.js` — dropped the `isTracingEnabled` / `launchTags` config branches; `initRootSpan` always returns a `DummyTracing` instance. `tracingMiddleware` simplified to `(req, res, next) => { req.tracing ??= new DummyTracing(); next(); }`.
- **CHANGE** `components/tracing/src/databaseTracer.js` — replaced the Jaeger-driven monkey-patcher with `module.exports = function patch () {};`. Callers in `components/storage/src/index.js` and `storages/index.js` need no edits.
- **CHANGE** `components/tracing/src/HookedTracer.js` — replaced with a no-op `HookedTracer` class.
- **CHANGE** `components/hfs-server/src/tracing/cls.js` — replaced with a no-op `Cls` class. `setRootSpan`/`getRootSpan`/`startExpressContext` all return null or pass through.
- **CHANGE** `components/hfs-server/src/tracing/middleware/trace.js` — passthrough that calls `next()`.
- **CHANGE** `components/hfs-server/src/application.js` — dropped `opentracing` and `jaeger-client` imports; `produceTracer` removed; replaced with an inline `NoopTracer` / `NoopSpan` minimal stub used by `Context#childSpan`.
- **CHANGE** `components/hfs-server/src/server.js` — removed the `if (traceEnabled)` block that registered the trace+cls middleware. The `traceEnabled` config flag and the `clsWrapFactory` / `tracingMiddlewareFactory` imports are gone.
- **CHANGE** `components/hfs-server/src/web/controller.js` — `storeErrorInTrace` no longer reads `opentracing.Tags.ERROR`; it tags the root span (now always null) with the literal string `'error'`. With cls returning null, the function early-returns; behaviour is unchanged from the prior `trace.enable: false` default.
- **DROP** from `package.json` `dependencies`:
  - `jaeger-client`
  - `cls-hooked`
  - `opentracing`
  - `shimmer`
- `npm ls jaeger-client opentracing cls-hooked shimmer --omit=dev` is empty.
- **AGENTS.md** truth #6 rewritten to describe the slot-shim model and direct future tracer authors to `components/tracing/src/Tracing.js`.
- New Relic APM (Plan 38) is the active observability path and runs in parallel, not through `components/tracing/`. Operators using New Relic see no change. Operators relying on `trace.enable: true` (none we're aware of) will find the flag is now ignored — Jaeger is gone.
- Local validation: PG `just test all` → 1742 / 0; Mongo `just test-mongo all` → 1735 / 0.

## Dependency cleanup batch — Plan 52 Phase 4

- **DROP** `hjson` from `package.json`. Zero call sites in the entire repo (production or test).
- **DROP** `url` from `package.json`. The single `require('url')` site in `components/test-helpers/src/spawner.js` resolves to the Node 24 built-in `url` module (same name) — the npm package was a no-op shadow.
- **DROP** `mkdirp` from `package.json`. Replaced 8 call sites across 6 production files + 1 test-helper file with `fs.mkdir(path, { recursive: true })` / `fs.mkdirSync(path, { recursive: true })` (Node ≥ 10). Affected: `components/business/src/integrity/MulterIntegrityDiskStorage.js`, `components/previews-server/src/attachmentManagement.js`, `components/storage/src/userLocalDirectory.js`, `storages/engines/filesystem/src/EventLocalFiles.js`, `storages/engines/sqlite/src/usersLocalIndex.js`, `storages/engines/rqlite/src/rqliteProcess.js`, `components/test-helpers/src/data.js`.
- **DROP** `body-parser` from `package.json`. Replaced 3 production sites + 3 test sites with the express-built-in equivalents (`express.json()` / `express.urlencoded()`) — Express 4.16+ ships them. Affected: `components/api-server/src/expressApp.js`, `components/hfs-server/src/server.js`, `components/previews-server/src/expressApp.js`, plus three local-`HttpServer` test mocks.
- **MOVE** `awaiting`, `fs-extra`, `backloop.dev`, `msgpack5` from `dependencies` to `devDependencies`:
  - `awaiting` is required by 3 acceptance test files and zero production files.
  - `fs-extra` is required by 1 storage test file and zero production files.
  - `backloop.dev` is loaded only behind the `http:ssl:backloop.dev` config flag in `components/api-server/src/server.js`, a local-dev convenience; production runs use ACME (Plan 35) or operator certs.
  - `msgpack5` is required by `components/test-helpers/src/{child_process,spawner}.js` only.
- **AGENTS.md**: added architectural truth #6 documenting that `components/tracing/` remains a real production dependency (8 hot-path call sites) even when Jaeger is disabled, and that `trace.enable: false` only short-circuits the `Tracing` body — wiring is hot-path. Future deletion of `components/tracing/` requires touching all 8 callers in the same patch (filed as `XXX-Backlog/PLAN52-PHASE4-TRACING-RIPOUT.md`).
- Local validation: PG `just test all` → 1742 / 0; Mongo `just test-mongo all` → matches Plan 52 Phase 3.S.2 baseline.
- Out of scope (filed for follow-up): drop `async` callback-control-flow lib (`XXX-Backlog/PLAN52-PHASE4-ASYNC-CALLBACK-DROP.md`), drop `bluebird` (recommended to fold into TS+ESM migration), replace `unix-timestamp`'s duration DSL, major bumps for `lru-cache` / `cron` / `slug` / `email-templates` / `nodemailer` (`_plans/XX-deps-major-bumps-later/PLAN.md`), `mongodb` 4→7 (own plan TBD), `z-schema` → `ajv` (own plan TBD), `cuid` → `cuid2` (own plan TBD).

## `superagent` → native `fetch` complete; `superagent` moved to `devDependencies`

- **CHANGE** `components/api-server/src/methods/helpers/mailing.js` — `_sendmail()` uses native `fetch`. Callback contract preserved (`cb(err, res)`); `parseError()` now also matches `ENOTFOUND`/`ECONNREFUSED` in the unreachable-endpoint branch since native fetch's reject messages differ from superagent's.
- **CHANGE** `components/business/src/mfa/Service.js` — `_makeRequest()` uses native `fetch`, JSON-encoding non-string POST bodies and explicitly throwing on `!res.ok` so the existing `try/catch → invalidOperation('mfa-sms-provider-error')` translation still fires. Consumers (`SingleService`, `ChallengeVerifyService`) `await` without reading the response body, so the swap is transparent at call sites.
- **DEP** `nock` bumped from `^13.2.9` to `^14.0.13` (latest stable). v14's headline feature is native `fetch` interception via `@mswjs/interceptors`, which is what unblocked the two swaps above. Engine constraint `>=18.20.0 <20 || >=20.12.1` is satisfied by Node 24. No test API surface change required — `nock(host).post(...).reply(...)` chain works identically.
- **FIX** `components/api-server/test/mfa-seq.test.js` — `nock.enableNetConnect('127.0.0.1')` widened to `enableNetConnect(/127\.0\.0\.1|localhost/)`. nock v14 intercepts native `fetch` too, and the rqlite client (`DBrqlite.query`/`execute`) connects to `localhost:4001` — `'127.0.0.1'` and `'localhost'` are not aliased by the allowlist.
- **DEP** `superagent` moved from `dependencies` to `devDependencies` (still needed by `components/test-helpers/src/{request,parallelTestHelper}.js`). Production runtime no longer pulls `superagent` — and therefore no longer pulls its transitive `formidable@2.1.5`. `npm ls formidable --omit=dev` is now empty; `formidable` survives only via the test surface.
- Local validation: PG `just test all` → 1742 / 0; Mongo `just test-mongo all` → 1734 / 0 (one pre-existing flake `[AUTH] [AU01] [FMJH]` on concurrent login race, not caused by this slice — re-runs cleanly).
- Closes Plan 52 Phase 3.S.2 (combined with the previous Phase 3.S.1 commit, all four production `superagent` call sites are now on native `fetch`). Phase 3.F (formidable cleanup) auto-closed: production dep graph is `formidable`-free.

## `superagent` → native `fetch` for `business/types.js` and `business/webhooks/Webhook.js`

- **CHANGE** `components/business/src/types.js` — `TypeRepository.tryUpdate()` now fetches the remote event-types definition via Node's native `fetch` instead of `superagent`. Throws an explicit `Error("Event types fetch failed: HTTP <status> <statusText>")` on non-2xx so the existing `try/catch → unavailableError(err)` path still triggers. No behavior change at the call sites.
- **CHANGE** `components/business/src/webhooks/Webhook.js` — `makeCall()` uses native `fetch`. To preserve the prior superagent semantics consumed by `runOnce()` and the `webhooks.test` API method, `makeCall()` now explicitly throws on `!res.ok` with `err.response = { status }` attached; native `fetch` does not throw on 4xx/5xx by default. Removed the unused `request = require('superagent')` import.
- **NOT IN THIS SLICE**: `components/api-server/src/methods/helpers/mailing.js` and `components/business/src/mfa/Service.js` still use `superagent`. Both call sites are exercised by tests that intercept HTTP via `nock@^13.5.6`, which does not intercept Node 24's native `fetch` (Undici dispatcher). Migrating these two requires either upgrading to `nock@^14` (native fetch interceptor) or switching the affected tests to a real local HTTP server. Tracked in the next Phase 3.S.2 slice; out of scope here.
- `superagent` therefore stays in runtime `dependencies` for now. The two completed swaps still reduce the production runtime's reliance on it.
- Local validation: PG `just test all` → 1742 / 0; Mongo `just test-mongo all` → 1735 / 0 (both match Phase 3.L baseline).

## `@pryv/boiler` vendored as an in-tree workspace package

- **NEW** `components/boiler/` workspace package — exact copy of the `@pryv/boiler@1.2.4` source tree (8 files, 4 src/ files + lib/nconf-yaml + README + LICENSE + package.json). Resolves under the existing npm-workspace symlink at `node_modules/@pryv/boiler` so every `require('@pryv/boiler')` call site continues to work unchanged.
- `package.json` — `@pryv/boiler` removed from runtime `dependencies`; the workspace package now satisfies the import. No longer pulls boiler from the upstream `pryv/pryv-boiler.git#semver:^1.2.4` git URL at install time.
- `package-lock.json` — boiler's transitive deps (`debug`, `js-yaml`, `nconf`, `superagent`, `winston`, `winston-daily-rotate-file`) now resolve against the in-tree workspace; root-level entries unchanged in production behaviour.
- Local validation: `just test all` (PG default) → 1742 / 0 (matches pre-vendoring baseline).
- Why: this is the first slice of a phased removal. With boiler in-tree we can drop the remote-config `superagent` path, the unused `notifyAirbrake`/airbrake stubs, and the `pluginAsync` ordering surface in follow-up commits without coupling those changes to a `package.json` dep change. Each simplification step is a standalone commit with its own test pass.

## CI back to fully green; PostgreSQL-only test job

- **FIX** `storages/engines/rqlite/scripts/setup` — replaced `$0` with `${BASH_SOURCE[0]}` for `SCRIPT_FOLDER` resolution. The script is sourced (not exec'd) from `scripts/setup-dev-env`, which made `$0` resolve to the parent script's directory. As a result `REPO_ROOT=$SCRIPT_FOLDER/../../../..` landed one parent above the actual repo root, and `bin-ext/rqlited` was installed outside the repo. The start script (which uses its own correct path resolution) then could not find the binary, rqlited never came up, and every test that touches PlatformDB failed with `TypeError: fetch failed → ECONNREFUSED` against `localhost:4001`. Masked since 2026-04-14 by `continue-on-error: true` on the test jobs.
- **FIX** `storages/engines/mongodb/scripts/setup` — same one-line fix for consistency. The latent bug did not manifest for mongo because mongo's setup uses `$VAR_PRYV_FOLDER` (exported correctly by the parent) for path computation rather than `SCRIPT_FOLDER`.
- **FIX** `storages/engines/postgresql/src/userAccountStorage.js` — `getPasswordHash()` now returns `undefined` (not `null`) when no password row exists, matching the conformance contract and the MongoDB engine. `getCurrentPasswordTime()` now throws `Error("No password found in database for user id ...")` when no row exists, matching the MongoDB engine's behaviour. Closes the three pre-existing PG-side `[UAST]` conformance failures (`[V54S]` + the `clearHistory()` and `_clearAll()` round-trip checks).
- `.github/workflows/ci.yml` — `test-mongo` job removed. PostgreSQL is the default baseStorage engine since 2026-04-24; MongoDB is opt-in (`just test-mongo all`) and validated locally rather than in CI. `continue-on-error: true` stopgap removed from `test-postgres`; the job is fully blocking again. `docker` job depends only on `test-postgres` + `lint`.

## AGENTS.md — orientation doc for LLM coding agents

- **NEW** `AGENTS.md` at repo root — fast-orientation guide for LLM coding agents (Claude Code, Cursor, Copilot, etc.) bootstrapping against open-pryv.io v2. Covers the "single-binary codebase" framing, annotated repo map, local-run + test commands, five architectural truths (master.js lifecycle, native TLS, wildcard certs via `deriveHostnames`, pluggable storage engines, cluster CA lifecycle), common pitfalls, config precedence, and a curated block of in-repo + pryv.github.io links.
- `README.md` — "For LLM coding agents" paragraph at the bottom points at `AGENTS.md`.
- The draft that preceded this entry had drifted against the tree (non-existent `just dev` / `just test-postgres` recipes, wrong engine-config YAML keys, stale meta-repo framing, outdated `README-DBs.md` warning). All such issues fixed; file length 218 lines, under the 250-line soft cap.

## In-process mail component (services.email.method = 'in-process')

- **NEW** `components/mail/` workspace package — ports `Sender` / `Template` / `errors` from the standalone service-mail repo; adds `TemplateRepository` against an injected `templateExists` (so the backing store can be tmp-dir, disk or PlatformDB) and a tmp-dir-materialize `emailTemplatesDelivery` adapter around the `email-templates` npm module. Façade `init()` / `isActive()` / `send()` / `refresh()` / `close()` with silent no-op before init so callers don't need to guard.
- **NEW** `components/mail/src/TemplateSeeder.js` — idempotent `seedIfEmpty({platformDB, templatesRootDir})`. Walks `<root>/<type>/<lang>/*.pug` and populates PlatformDB only when zero `mail-template/*` rows already exist.
- **NEW** master-boot wiring — invokes the seeder after `storages.init()` when `services.email.method === 'in-process'`. Try/catch guard: a malformed `templatesRootDir` never blocks master startup.
- **NEW** PlatformDB interface methods — `setMailTemplate` / `getMailTemplate` / `getAllMailTemplates` / `deleteMailTemplate(type, lang, part?)`. Keyspace `mail-template/<type>/<lang>/<part>` on the existing rqlite `keyValue` table. `deleteMailTemplate(type, lang)` with no `part` wipes both html + subject scoped to that `<type>/<lang>/` prefix only.
- **NEW** `components/api-server/src/methods/helpers/mailing.js` — new `'in-process'` case in the `method` switch. First call in a worker lazy-inits the `mail` façade with `storages.platformDB.getAllMailTemplates` + the per-core SMTP config. Callback contract preserved — existing callers (`registration.js::sendWelcomeMail`, `account.js` reset-password flow) don't need any edit.
- **NEW** admin surface — `bin/mail.js` CLI + `/system/admin/mail/*` routes (see `CHANGELOG-v2.md`). Write routes emit `process.send({type:'mail:template-invalidate'})` so master broadcasts the nudge to every sibling worker (including the originating one is skipped); each worker's `components/mail/src/index.js` subscribes via `process.on('message', …)` in `init()` and calls `refresh()` on receipt.
- **NEW** master IPC handler — `cluster.on('message', …)` case for `mail:template-invalidate`; broadcasts to all workers except the originator.
- **DEPS**: `email-templates@^10.0.1`, `nodemailer@^6.9.16`, `pug@^3.0.4` added as production deps on the root `package.json`. No transitive conflicts with the existing stack.
- **TESTS**:
  - `[MAILTMPL]` 7 cases on `components/platform/test/conformance/PlatformDB.test.js` — round-trip, null-absent, overwrite, bulk decode, single-part delete, lang-wide delete scoped, namespace isolation from `dns-record/*` / `user-core/*` / `observability/*`.
  - `[MAILSEND]` / `[MAILTMPL]` / `[MAILREPO]` / `[MAILADAPT]` / `[MAILFCD]` / `[MAILSEED]` — 21 unit tests under `components/mail/test/`.
  - `[MLIP]` 2 cases on `components/api-server/test/methods/helpers/mailing.test.js` — end-to-end Pug render + nodemailer jsonTransport dispatch via the helper.
  - `[MAILCLI]` 9 subprocess cases + `[MAILADM]` 9 HTTP cases on `components/api-server/test/`.

## Docker image layout: rqlited moved to `/app/bin-ext/`

- `Dockerfile` — rqlited binary relocated from `/app/var-pryv/rqlite-bin/rqlited` → `/app/bin-ext/rqlited`. Operators who bind-mount `/app/var-pryv` (intending to persist rqlite data) no longer shadow the baked-in binary. The only persistent path docker operators need is `/app/var-pryv/rqlite-data`, now declared as `VOLUME`.
- Dev layout aligned: `var-pryv/rqlite-bin/rqlited` → `bin-ext/rqlited` in the setup script, start script, rqlite manifest default, bin/master.js fallback, and two test files that hard-coded the path. `.gitignore` covers the new location.
- Operators who override `storages.engines.rqlite.binPath` in `override-config.yml` are unaffected either way.
- `INSTALL.md` — new "Docker / Dokku deployment" section with a "What to persist" checklist, Dokku-specific storage mount commands, and an explicit note about `dokku ps:restart` requiring `dokku proxy:build-config <app>` afterward (nginx upstream caching bug that doesn't refresh on restart). Also documents the `DATABASE_URL`-not-auto-consumed caveat and the UDP/53 docker-options workaround for DNS-active multi-core on Dokku.

## Default baseStorage engine: PostgreSQL

- `config/default-config.yml` — `storages.base.engine` is now `postgresql` (was `mongodb`). Mongo remains fully supported; set `storages.base.engine: mongodb` in `override-config.yml` (or export `STORAGE_ENGINE=mongodb` for tests) to pick it explicitly. Deployments that pin the engine in `override-config.yml` are unaffected.
- `justfile` — `just test` + `just test-parallel` + all other `test-*` recipes run PG by default. New `just test-mongo` / `just test-mongo-parallel` recipes for the Mongo path. Removed: `test-pg`, `test-pg-parallel` (now redundant).
- `.github/workflows/ci.yml` — `test-postgres` job runs `just test all`, `test-mongo` job runs `just test-mongo all`.

## Optional observability — internal shape

- **New module** `components/business/src/observability/` — provider-agnostic façade. `isActive() / setTransactionName / recordError / recordCustomEvent / startBackgroundTransaction`. Every provider call wrapped in try/catch so observability can never break a request.
- **New module** `components/business/src/observability/logForwarder.js` — wraps a boiler logger to mirror its level methods into `observability.recordError / recordCustomEvent`. Errors always go to the provider's Error inbox regardless of log level; warn/info/debug become `PryvLog` custom events queryable via NRQL.
- **New module** `components/business/src/observability/providers/newrelic/{boot,adapter,newrelic.config.template}.js` — thin wrapper over the `newrelic` npm package. Agent config is driven entirely by env vars the master process populates, so no on-disk config edits are required per deployment.
- **New shim** `bin/_observability-boot.js` — must be `require()`d first in every entrypoint. Bypasses in `NODE_ENV=test` or when `PRYV_OBSERVABILITY_PROVIDER` is unset; otherwise dispatches to the provider's boot module so the underlying agent loads before `http` / `express` / `pg` / etc.
- **PlatformDB surface**: new `setObservabilityValue / getObservabilityValue / getAllObservabilityValues / deleteObservabilityValue`. Keyspace `observability/<key>` in the existing rqlite `keyValue` table — no schema change.
- **Platform surface**: new `getObservabilityConfig()` merges local YAML override + PlatformDB rows + derived fields (hostname from `new URL(core.url).hostname`, appName fallback). Local `observability.enabled: false` always wins; otherwise PlatformDB is authoritative. Secret rows decrypted on demand via `AtRestEncryption` with HKDF-derived keys (source: `auth.adminAccessKey`, per-key purpose label).
- **Master wiring**: reads `platform.getObservabilityConfig()` before forking workers, builds a shared `observabilityEnv` object, and spreads it into every `cluster.fork({...})` call (api / hfs / previews). Environment variables include `PRYV_OBSERVABILITY_PROVIDER`, `NEW_RELIC_LICENSE_KEY`, `NEW_RELIC_APP_NAME`, `NEW_RELIC_PROCESS_HOST_DISPLAY_NAME`, `NEW_RELIC_LOG_LEVEL`, `NEW_RELIC_HIGH_SECURITY=true`, `NEW_RELIC_HOME`.
- **Admin CLI** `bin/observability.js` — `storages` barrel directly, no HTTP. Parses `--help` before boiler init (same pattern as `bin/dns-records.js`).

### Tests
- `storages/engines/rqlite/test/platformdb-conformance.test.js` — 6 new `[RQPF]` cases under the shared `components/platform/test/conformance/PlatformDB.test.js`: round-trip, overwrite/rotation, bulk read, delete, namespace isolation vs `dns-record/*` and `user-core/*`.
- `components/api-server/test/observability-seq.test.js` — `[OBS]` suite (9 cases): Platform round-trip with encryption, local `enabled:false` override wins, appName fallback, hostname derivation, façade no-op when no provider, shim `NODE_ENV=test` bypass, shim unset-env no-op, logForwarder errors-only default, logForwarder `warn` level forwards errors + warns.

## Multi-core registration, service-info, and auth-popup fixes

Surfaced during pryv.me v2 rollout. The items below make cross-core registration atomic, expose the SDK-expected shape of `/service/info` + `/reg/access`, and fix several subtle multi-core plumbing bugs that appeared once a real two-core deployment hit a freshly-delegated domain.

### Cross-core registration: transparent HTTPS forward

Previously, a POST `/users` landing on a core whose `core.id` didn't match the user's chosen hosting would call `Platform.validateRegistration`, which **reserved unique fields + wrote `user-core/<username>`** in PlatformDB, then returned `{core: {url: targetCoreUrl}}` for the client to re-POST. Non-compliant SDKs silently swallowed the redirect, stranding orphaned `user-core` rows and empty PG on the target core.

- `components/business/src/auth/registration.js` — new `forwardIfCrossCore` step inserted into the `auth.register` chain between `prepareUserData` and `validateOnPlatform`. Calls `platform.selectCoreForRegistration(hosting)`; if target ≠ self, HTTPS-POSTs the original body to `{targetUrl}/users` (the target's own `forwardIfCrossCore` is idempotent when target == self). Target's response (minus its own `meta` block) is merged into `result.forwarded`. Atomic on the target: unique-field reservation, user-core assignment, user insert, welcome mail all on one core.
- `validateOnPlatform`, `createUser`, `buildResponse`, `sendWelcomeMail` all short-circuit on `result.forwarded` — no duplicate work, no duplicate mail.
- `components/platform/src/Platform.js` — `validateRegistration(username, invitationToken, uniqueFields, hosting)` now takes + honours the caller-provided hosting. Previously it always called `selectCoreForRegistration()` without the hosting filter, so with a least-users tiebreak a new aws-us-east-1 registration could leak to aws-eu-central-1 just because the latter had fewer users.
- `components/api-server/src/methods/auth/register.js` — wires `forwardIfCrossCore` into the `auth.register` method chain.

### `/service/info` multi-core shape

- `components/api-server/src/schema/service-info.js` — added optional `version` field.
- `components/api-server/src/methods/service.js` — populates `version` from `getAPIVersion()`. `lib-js` + `app-web-auth3` gate on `version >= 1.6.0` to pick the direct-core `/users` registration endpoint. Before this, our `/service/info` had no version → SDKs fell back to the legacy `/reg/user` via reg.{domain} round-robin, which (before the forward fix) compounded the orphaned-user-core bug.
- `config/plugins/public-url.js` — in multi-core (`dnsLess.isActive: false`) mode, `register: https://reg.{domain}/` and `access: https://access.{domain}/access/` instead of the old `register: https://core-{id}.{domain}/reg/`. The reserved-subdomain URLs are core-symmetric and match the v1 Pryv.io URL shape; `regSubdomainPathMap` middleware (below) handles the `/reg` prefix inside the core.
- `config/plugins/config-validation.js` — new `REQUIRED_SERVICE_FIELDS = ['name', 'serial', 'home', 'support', 'terms', 'eventTypes']` check. Master fails fast with a clear error instead of starting into an api-server crash-loop when operators forget the `service:` block.
- `bin/master.js` — added `config-validation` plugin to master's boiler init (previously only in api-server's `application.js`), so the service-required-fields check triggers on master bring-up too.

### Distribution-reserved DNS subdomains

- `components/dns-server/src/DnsServer.js` — new `RESERVED_SERVICE_NAMES = ['reg', 'access', 'mfa']`. The embedded DNS auto-resolves these three subdomains to every available core's IP (via `getAllCoreInfos()`), no `dns.staticEntries` required. Operators still own `sw`, `mail`, etc. via staticEntries; documented in `config/default-config.yml`.
- `components/api-server/src/expressApp.js` — two multi-core-only middleware additions:
  1. `subdomainToPath`'s `ignoredSubdomains` list now includes `reg`, `access`, `mfa`, and every key from `dns.staticEntries`. Without this, `access.pryv.me` (6 chars, matches the username regex) was rewritten to `/access/…` and fell into the username router.
  2. New `regSubdomainPathMap` middleware: when `Host: reg.{domain}` (or `access.` / `mfa.`), prepend `/reg` to `req.url` before route matching. Lets clients use rootless v1-style URLs (`reg.pryv.me/perki/server`, `reg.pryv.me/service/info`) while the internal routing stays under `/reg/*`. Idempotent — skips when the path already starts with `/reg/`.
- `components/api-server/src/routes/register.js` — when `dnsLess.isActive: false`, also expose `GET /service/info` at the root (alias for `/reg/service/info`). Lets SDKs bootstrap from `https://reg.{domain}/service/info` directly.
- `components/api-server/src/routes/reg/legacy.js` — `GET` + `POST /reg/:uid/server` now look up the core via `platform.getUserCore()` (PlatformDB, replicated) instead of `usersRepository.usernameExists()` (per-core SQLite index). Without this, round-robin DNS on reserved subdomains caused 50 % 404s because only the user's home core had them in its local index. `getCoreUrlForUser` returns `null` when no mapping exists so the handler 404s cleanly.

### `/reg/access` (auth popup) shape

- `components/api-server/src/routes/reg/access.js` — POST `/reg/access` response now includes:
  - `authUrl` (primary) — built from `access.defaultAuthUrl` + query params (lang, key, requestingAppId, poll, poll_rate_ms, serviceInfo). SDKs open this URL in the sign-in popup.
  - `url` (deprecated) — same value, kept for v1 SDK compatibility.
  - `poll` — **core-affine URL built from `core.url`**, not the cluster-wide `service.register`. The poll state is in-memory per core, so a poll GET must pin to the same core that served the POST; using `service.register` round-robined across cores and caused `unknown-access-key` on half the polls.
  - `lang`, `returnURL` + `returnUrl` (camelCase lib-js expects), `serviceInfo` (v1-compatible — SDKs re-hydrate from the body).
- GET `/reg/access/:key` NEED_SIGNIN response now mirrors the same fields (poll, authUrl, url, lang, returnUrl/returnURL, serviceInfo) so `app-web-auth3`'s `context.init() → setServiceInfo(accessState.serviceInfo)` doesn't crash with "Cannot read properties of undefined (reading 'name')" and clients re-hydrating state from the poll body see the poll URL.
- `state.pollUrl` + `state.authUrl` are stashed on the in-memory access state at POST time so the subsequent GETs echo them verbatim.

### Multi-core plumbing

- `bin/master.js` — `cluster.setupPrimary({ args: process.argv.slice(2) })` before forking workers. `cluster.fork()` by default runs the worker with only `[node, master.js]` — argv after the script name is silently dropped. Deployments that layered `--config host-config.yml` had their workers fall back to `NODE_ENV`-based config and silently use the wrong storage engine / ports.
- `components/middleware/src/project_version.js` — `process.mainModule || require.main || module` fallback. `process.mainModule` was deprecated and can be `undefined` in Node 22 when the entrypoint is loaded via a wrapper or cluster fork; the old code threw `TypeError: Cannot read properties of undefined (reading 'paths')` which was swallowed by boiler's file logger and surfaced as silent api-server worker crash loops.
- `components/api-server/bin/server` — catch-block mirrors fatal errors to `process.stderr`. Master's `api worker died (code=1, signal=null)` now always has an actionable cause attached instead of being silent.
- `components/business/src/acme/CertRenewer.js` + `AcmeOrchestrator.js` + `bin/master.js` — `PlatformDBDnsWriter` accepts an optional `dnsServer` and calls `dnsServer.refreshFromPlatform()` immediately after writing `_acme-challenge.<zone>` TXT to PlatformDB. Previously relied on the DnsServer's 30 s periodic refresh, so LE's DNS-01 validator often failed with "No TXT records found". `AcmeOrchestrator.build()` threads `dnsServer` through; `bin/master.js` passes it. Real LE wildcard issuance on a fresh cluster now succeeds on the first attempt instead of 15–30 min after rqlite caught up.
- `components/business/src/auth/registration.js::sendWelcomeMail` — guards against missing `services.email` in config (fresh bundle-bootstrapped cores have no default) and against forwarded registrations (target core already sent the mail). Before, a missing `services.email` threw `Cannot read properties of undefined (reading 'enabled')` AFTER `createUser` had already persisted the user, leaking a 500 response to the client even though the registration had technically succeeded.

### systemStreams plugin: sync → pluginAsync

Latent bug since the v2 snapshot — only visible on a cluster that runs under `NODE_ENV=production` with a `production-config.yml` that does not re-declare `custom:systemStreams:account`. On the pryv.me cluster this surfaced as welcome-mail failing with `recipient.email = undefined` despite `POST /users` carrying `email` in the body and returning 201.

Root cause: `@pryv/boiler` loads `default-config.yml` AFTER running **synchronous** plugin extras, but BEFORE awaiting `pluginAsync` extras (via `config.initASync()`). The `systemStreams` plugin reads `config.get('custom:systemStreams:account')` and builds `accountMap` + `accountFields`. When registered as `plugin` (sync), it ran against a config that still had no `custom.*` block, so `accountMap` was missing `:system:email`, `User.loadAccountData` never copied `params.email → user.email`, and `registration.js::sendWelcomeMail` saw `undefined`. In dev/test this was hidden because `{development,test}-config.yml` declare `custom.systemStreams.account` in the base scope (loaded before sync plugins).

Fix: 16 occurrences of `{ plugin: require('.../config/plugins/systemStreams') }` changed to `{ pluginAsync: require(...) }`. `pluginAsync.load(config)` is awaited in `initASync()` (boiler `config.js:220`), after `default-config.yml` loads at line 156. All downstream code that reads `config.get('systemStreams')` (notably `accountStreams.init()` via `await getConfig()` in `components/business/src/system-streams/index.js`) already awaits `configInitialized`, so no race.

Files touched: `bin/{master,bootstrap,migrate,backup,dns-records,integrity-check}.js`, `components/api-server/src/application.js`, `components/webhooks/src/application.js`, `components/hfs-server/src/application.js`, `components/previews-server/src/{server,runCacheCleanup}.js`, `components/api-server/test/helpers/core-process.js`, `components/test-helpers/src/api-server-tests-config.js`, `components/test-helpers/scripts/dump-test-data.js`, `components/webhooks/test/test-helpers.js`, `components/hfs-server/test/acceptance/test-helpers.js`.

Test matrix re-verified after the switch — PG 1654/0, Mongo 1676/0. No test asserts a specific `accountFields` order that would have flipped with the new merge behaviour.

### Config validation: fail fast on unresolved `${VAR}` placeholders

`production-config.yml` uses shell-style `${PRYV_LOGSDIR}` / `${PRYV_DATADIR}` placeholders in path values, but nothing in the boiler/nconf stack actually expands them. When the env var was unset at `NODE_ENV=production` (e.g. a stray `bin/server` run during live debugging), Winston's file transport treated the literal string as a path and created a directory named `${PRYV_LOGSDIR}` on disk.

Fix: `config/plugins/config-validation.js::checkIncompleteFields` now matches `\$\{([A-Z_][A-Z0-9_]*)\}` in every string value alongside the existing `REPLACE` sentinel scan. Unresolved placeholders fail startup with a clear error naming the missing env var. Same `active: false` / `enabled: false` block-skip rules apply. `.gitignore` also picks up the literal `${PRYV_LOGSDIR}` / `${PRYV_DATADIR}` names so an accidental stray dir doesn't pollute `git status`.

### v1→v2 restore: `user-core/*` rows from register/servers.jsonl.gz

- `storages/interfaces/backup/FilesystemBackupReader.js` — new `readServerMappings()` method that streams `{username, server}` rows from `register/servers.jsonl[.gz]`. No-op when the register/ subdir is absent (open-pryv.io v1.9 or v2→v2 backups).
- `storages/interfaces/backup/BackupReader.js` — default `readServerMappings()` on the base interface yields an empty async iterator, so sources without register data (any reader that doesn't override it) inherit a safe default.
- `components/business/src/backup/RestoreOrchestrator.js` — `_restorePlatform` now also iterates `readServerMappings()`; for each mapping, writes a `user-core/<username>` row to PlatformDB. Maps the v1 server hostname (e.g. "co1.pryv.me") to whichever core is the SOLE available core on the destination — the common case for single-core restore. Multi-core destinations with more than one available core are left as a no-op for now; a future pass can accept a `--core-map` option. Previously v1→v2 restores left every user's DNS resolution broken until the operator manually INSERTed `user-core/*` rows.

### Tests

- `components/api-server/test/reg-multicore-dnsless-false-seq.test.js` (new) — regression suite covering the cross-core forward, `/reg/access` POST+GET shape, `/service/info` required fields + version + reserved subdomains, and the v1→v2 register-mappings restore path. Uses a targeted `global.fetch` interceptor (passes through to real `fetch` except for the inter-core forward URL) so the rqlite HTTP client keeps working during the test.
- `components/api-server/test/reg-multicore-seq.test.js` `[MC01A/B]` — rewritten from "must return redirect" to "HTTPS-forwards POST to target + atomic on failure" to match the new behaviour; same targeted-fetch interceptor.
- `components/api-server/test/service-info.test.js` `[FR4K]` — tolerates the new `version` field and the response-envelope `meta` block.
- `components/dns-server/test/dns-server.test.js` `[DN11]` — asserts reserved subdomain `reg.{domain}` resolves to A records (all core IPs), not CNAME.
- `components/cache/test/acceptance/cache.test.js` `[FELT]` — `this.retries(3)` on the 15%-cache-gain timing assertion. The thresholded comparison was flaky under scheduler noise on shared dev VMs (5–15 % gain range); retries turn transient noise into eventual success without weakening the signal.

## Validator + service-info method: fixes unearthed by the full test matrix

Surfaced when running the full matrix against the distribution changes above. Changes are small, isolated, and carry no API behaviour impact.

- `config/plugins/config-validation.js` — `checkIncompleteFields` now skips the `REPLACE` sentinel scan on any block where `active === false` or `enabled === false`. Fixes dead-code `if (obj.active && !obj.active) return` (always false). Unblocks default-config placeholders like `letsEncrypt.email: 'REPLACE ME'` / `letsEncrypt.atRestKey: 'REPLACE ME'` (operators only set these when `letsEncrypt.enabled: true`) from tripping startup in vanilla config.
- `components/api-server/src/application.js` — `config-validation` is now registered as `pluginAsync` (previously `plugin`). Required because `serviceInfo` (scope loaded from `serviceInfoUrl`) is itself async; the validator's required-service-fields check would otherwise fire before `service.*` was populated and always fail-fast with "service fields missing".
- `components/api-server/src/methods/service.js` — removed the first-call `this.serviceInfo` cache. Service info is now read live from config every request. The cache leaked state between tests sharing a single api-server and would also prevent future runtime `service:` updates (e.g. admin-API edits) from being visible without a restart.
- `components/api-server/src/routes/reg/legacy.js` — `getCoreUrlForUser` in single-core mode now verifies the user exists (`usersRepository.usernameExists()`) before returning the core URL. Previously any arbitrary username would resolve to the local URL, shadowing the 404 the `/reg/:uid/server` routes are supposed to emit for unknown users.

## Engine-agnostic schema migration runner

### New primitive
- `storages/interfaces/migrations/` — contracts + conventions for forward-only, timestamp-ordered schema migrations. `migration.d.ts` defines the `{ up, down? }` shape; `MigrationRunner.d.ts` defines the runner + `MigrationCapableEngine` contract; `README.md` captures the model (integer version +1 per migration, `YYYYMMDD_HHMMSS_<slug>.js` filenames, idempotency requirement, per-engine `schema_migrations` storage).
- `storages/interfaces/migrations/MigrationRunner.js` — runtime. `discoverMigrations()` walks an engine's `migrations/` dir and lex-sorts; `status()` reports per-engine `{ currentVersion, pending }`; `runAll({ targetVersion, dryRun })` applies `up()` in order and bumps version via the engine's `setVersion()`. `createMigrationRunner()` auto-wires from the active storages barrel, iterating engines that export `getMigrationsCapability()`.
- Per-engine tracking:
  - `storages/engines/postgresql/src/SchemaMigrations.js` — lazy `CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, updated_at TIMESTAMPTZ ...)`; current version = `MAX(version)`.
  - `storages/engines/rqlite/src/SchemaMigrations.js` — JSON row in the existing `keyValue` table under key `migrations/version`.
  - Mongo does not participate in the v2 scheme — it has no schema evolution pressure in v2.

### Legacy removed
- Deleted `storages/engines/mongodb/src/Versions.js`, the entire `storages/engines/mongodb/src/migrations/` directory (`1.9.0.js`..`1.9.4.js`, `MigrationContext.js`, `index.js`), `storages/engines/mongodb/test/migrations/` (old test fixtures), `storages/engines/postgresql/src/VersionsPG.js`, `storages/interfaces/baseStorage/Versions.{js,d.ts}`, `storages/interfaces/baseStorage/conformance/Versions.test.js`.
- Removed `versions` table DDL from `DatabasePG.js` (it was unused and never populated anyway — `_internals.migrations` was never registered).
- Removed `migrations` / `MigrationContext` / `softwareVersion` from both engine `_internals.js` and the barrel's `registerInternals()`.
- Updated both engine manifests (`storages/engines/{mongodb,postgresql}/manifest.json`) to drop the three dead `requiredInternals`.
- `StorageLayer` no longer carries a `versions` field; `components/test-helpers/src/dependencies.js` + `data.js` + `databaseFixture.js` no longer reference it.
- v1 → v2 migration is now explicitly an export-via-`dev-migrate-v1-v2` → `bin/backup.js --restore` operation. No code path in v2 reads pre-v1.9.3 shapes.

### Wiring
- `bin/master.js` — replaced `storageLayer.versions.migrateIfNeeded()` with `createMigrationRunner().runAll()` gated by `migrations.autoRunOnStart` (default true). Renamed from `cluster.runMigrations` in `config/default-config.yml`.
- `bin/migrate.js` (new) — standalone CLI: `status` / `up [--target N] [--dry-run]`. Opens storages barrel directly; no HTTP; works whether master is running or not.
- Each engine's `index.js` now exports `getMigrationsCapability()` returning `{ id, migrationsDir, getVersion, setVersion, buildContext }` or `null` when the engine is inactive. The runner auto-discovers capabilities across all loaded engines.

### Tests
- `components/api-server/test/migrations-runner-seq.test.js` — `[MIGRUN]` suite (9 cases): fresh state, single migration, ordered multi-migration, dry-run, target version, idempotent re-run, engine-switch independence (two in-memory engines), failure-stops-run, live-barrel wiring.
- Legacy conformance `storages/interfaces/baseStorage/conformance/Versions.test.js` removed.
- All pre-existing suites green in both engines: `storage` 13/13, `business` 126/126, `api-server` 908/908 (+9 new `[MIGRUN]` cases).

## Persistent DNS records — admin surface

- `components/api-server/src/routes/reg/records.js`: added `DELETE /reg/records/:subdomain`. Path refactored to share auth + IPC-nudge helpers with the existing POST handler.
- `bin/dns-records.js` (new): standalone Node CLI — subcommands `list`, `load <file>`, `delete <subdomain>`, `export [file]`. Reads/writes PlatformDB directly via `storages` barrel (no HTTP dependency). Uses `js-yaml` (already transitively present; no new dependency). Parses `--help` before boiler init to avoid boiler's yargs swallowing it.
- `components/api-server/test/dns-records-cli-seq.test.js` (new, `[DNSCLI]`): spawns the CLI as a subprocess and round-trips `list` / `load` (including `--dry-run` and `--replace`) / `export` / `delete`, plus error paths (missing subdomain, malformed file).
- `components/api-server/test/reg-records-seq.test.js`: `[RR10]`-`[RR12]` cover the DELETE route happy path, missing-auth rejection, and unknown-subdomain 404.

Context: end-to-end persistence of runtime DNS records (PlatformDB interface, rqlite backend, `DnsServer` load-on-start + 30 s refresh + write-through, `POST /reg/records` persistence, existing `[RGRC]` test) was shipped earlier in the 2.0.0-pre line. This change adds the DELETE symmetry and the offline-capable admin CLI — the remaining gap for operating DNS records in production without depending on the HTTP API being healthy.

## Auto-renewed public TLS certificates (Let's Encrypt)

Green-field installs previously needed separate DNS + ACME + reverse-proxy setup before serving a single HTTPS request; multi-core wildcards required a DNS plugin plus manual cert copies across every node. Opt-in `letsEncrypt.*` folds all of that into the core: issuance, renewal, cluster-wide distribution, hot-swap on rotation.

### New module `components/business/src/acme/` (8 files)
- `AtRestEncryption.js` — HKDF-SHA256 key derivation + AES-256-GCM envelope. Source-agnostic (caller supplies the byte-string + purpose label). 22 `[ATRENC]` tests.
- `AcmeClient.js` — stateless wrapper over `acme-client@5.4.0`: `createAccount()` + `issueCert()`. Parses leaf-cert validity from the returned PEM so callers get `{certPem, chainPem, keyPem, issuedAt, expiresAt}`. Injectable `acmeLib` for unit tests. 9 `[ACMECLIENT]` tests.
- `certUtils.js` — `splitCertChain(pem)` (leaf vs. chain), `parseValidity(pem)` (via `node:crypto X509Certificate`), `hostnameToDirName('*.x.com')` → `'wildcard.x.com'`. 8 `[CERTUTILS]` tests.
- `CertRenewer.js` — glues AcmeClient + AtRestEncryption + PlatformDB. `ensureAccount()` (idempotent; persists encrypted ACME account), `renew({hostname, dnsWriter})` (issues + encrypts + persists + returns metadata), `getCertificate(hostname)` (decrypted). Strips wildcard prefix in challenge record names. 15 `[CERTRENEWER]` tests.
- `PlatformDBDnsWriter` — default DNS-01 writer for multi-core with embedded DNS. `setDnsRecord` appends to existing TXT values so apex + wildcard challenges coexist; propagation wait default 15 s.
- `FileMaterializer.js` — per-core polling loop. SHA-256 fingerprint-based change detection; atomic disk writes; `onRotate` fire-and-log semantics. `runRotateScript` spawns an operator-supplied absolute-path script with `PRYV_CERT_*` env vars; SIGKILL-timeouts at 30 s with exitCode 124. 11 `[FILEMAT]` tests.
- `deriveHostnames.js` — topology → `{commonName, altNames, challenge}` in priority order: `dnsLess.publicUrl` → HTTP-01 single host · `core.url` → HTTP-01 single host · `dns.domain` → DNS-01 wildcard + apex. Throws on missing with actionable error. Treats `REPLACE ME` placeholder as unset. 8 `[DERIVEHOSTS]` tests.
- `AcmeOrchestrator.js` — intervals and start/stop. Materialize tick (every core, default 60 s) + renew tick (only on the CA-holder core with `letsEncrypt.certRenewer: true`, default 24 h). Both prime on start(). `build({config, platformDB, atRestKey, onRotate})` is the operator-facing factory that `bin/master.js` calls. 10 `[ACMEORCH]` tests.

### PlatformDB primitives
- `storages/interfaces/platformStorage/PlatformDB.{js,d.ts}` — six new methods: `setAcmeAccount/getAcmeAccount` (singleton) + `setCertificate/getCertificate/listCertificates/deleteCertificate` (per hostname, wildcard keys stored as literals e.g. `tls-cert/*.mc.example.com`).
- `storages/engines/rqlite/src/DBrqlite.js` — impl. Keys: `tls-acme-account`, `tls-cert/<hostname>`.
- `components/platform/test/conformance/PlatformDB.test.js` — 9 new cases (`setAcmeAccount` / `getAcmeAccount` singleton + overwrite; `setCertificate` / `getCertificate` round-trip + null + overwrite + wildcard keys; `listCertificates` metadata-only contract; `deleteCertificate`; namespace isolation between tls-cert / dns-record / user-unique).

### Wiring
- `config/default-config.yml` — new `letsEncrypt:` block (9 keys: `enabled`, `email`, `atRestKey`, `renewBeforeDays`, `staging`, `tlsDir`, `certRenewer`, `onRotateScript`, `directoryUrl`). `atRestKey` is operator-sync responsibility (same shape as `auth.adminAccessKey`).
- `bin/master.js` — when `letsEncrypt.enabled`, decode `atRestKey` (base64 → 32 bytes), call `buildAcmeOrchestrator()`, start it. Shutdown path (SIGTERM/SIGINT) calls `.stop()`. Misconfig logs but doesn't take down master. `onRotate` callback broadcasts `acme:rotate` cluster IPC to every live worker.
- `components/api-server/src/server.js` — keeps `this.httpsServer` reference; new `reloadTls()` re-reads `http.ssl.{key,cert,ca}File` from disk and calls `setSecureContext()`. Extracted `buildHttpsOptions()` helper.
- `components/api-server/bin/server` — `process.on('message', {type:'acme:rotate'})` → `server.reloadTls()`. No-op on non-HTTPS workers (hfs, previews, http-only api).
- `components/api-server/src/routes/system.js` — new `GET /system/admin/certs` returning `listCertificates()` metadata + `daysUntilExpiry`. admin-key gated by the existing `checkAuth`.

### Integration test
- `components/business/test/unit/acme-integration.test.js` `[ACMEINT]` — wires real rqlite + mocked acme-client + real FileMaterializer. Three assertions: initial issuance (encrypted in rqlite, decrypted keyPem on disk 0600), no-op on not-yet-due, rotation on forced near-expiry. Raw rqlite row scanned for `BEGIN PRIVATE KEY` marker — guards against plaintext regressions. Skips gracefully when rqlite isn't reachable.

### Real-world validation (outside the CI test suite)
A 3-level spike against Let's Encrypt STAGING in `_plans/35-letsencrypt-integration-atwork/spike/` proved the end-to-end flow: our dns2 authoritative server published `_acme-challenge.test-dns.datasafe.dev` TXT records through the full `. → .dev → datasafe.dev (Infomaniak) → test-dns (us)` delegation chain. LE issued a real staging wildcard cert (`*.test-dns.datasafe.dev + test-dns.datasafe.dev`). **15 distinct validator IPs across 5+ AWS regions** (Frankfurt, Singapore, Stockholm, Oregon, Ohio) all retrieved TXT + CAA correctly — multi-perspective validation fully exercised. Spike also confirmed `https.Server.setSecureContext()` hot-swaps the cert for new TLS connections without breaking in-flight keep-alive HTTP sessions.

### Test totals
- 83 acme-* unit tests + 1 integration test, all green.
- 9 new PlatformDB conformance tests (rqlite: 30 → 39).

## Multi-core bootstrap CLI + rqlite mTLS

Single-to-multi-core upgrade no longer requires hand-editing override YAML on the new host or copying platform secrets across by hand. An operator runs one CLI on the existing core, transfers a sealed bundle to the new core, and starts the new core in `--bootstrap` mode. Raft traffic between cores is mutually-authenticated TLS by default.

### rqlite mTLS argv passthrough
- `storages/engines/rqlite/src/rqliteProcess.js` `buildArgs()` — new `tls: { caFile, certFile, keyFile, verifyClient, verifyServerName }` block translates to rqlited flags `-node-ca-cert`, `-node-cert`, `-node-key`, `-node-verify-client`, `-node-verify-server-name` (rqlited 8.x naming).
- `tls: null` (default) → zero TLS flags emitted → identical pre-upgrade behaviour. No regression risk for single-core or VPN-protected multi-core.
- `[RQARGS]` 14 unit tests cover flag formation across single/multi-core, with/without TLS, `verifyClient` bool, `verifyServerName` override.
- `[RQMTLS]` integration test spins up two `rqlited` processes wired with the same self-signed CA + node certs and asserts the cluster forms + a write replicates within 3 s.

### `components/business/src/bootstrap/` (new, 8 modules)
- `ClusterCA.js` — `ensure()` / `getCACertPem()` / `issueNodeCert({ coreId, ip, hostname })`. Shells out to `openssl` (system dep) for X.509 signing; Node's built-in `crypto` can generate keys but not sign certs. CA private key never leaves `dir` (default `/etc/pryv/ca`, mode 0600); per-issuance temp dir for CSR + node key. EC P-256 keypairs throughout (10y CA / 1y node). 15 `[CLUSTERCA]` tests.
- `Bundle.js` — `assemble(input)` produces the canonical bundle object (version 1); `validate(bundle)` rejects unknown versions, missing fields, malformed PEM. Pure (no I/O). Shape: `{ version, issuedAt, cluster: { domain, ackUrl, joinToken, ca }, node: { id, ip, hosting, url, certPem, keyPem }, platformSecrets: { auth: { adminAccessKey, filesReadTokenSecret } }, rqlite: { raftPort, httpPort } }`. 19 `[BUNDLE]` tests.
- `BundleEncryption.js` — `encrypt/decrypt` using AES-256-GCM keyed off scrypt(passphrase, salt). 16-byte salt, 12-byte nonce, 16-byte tag, base64 + ASCII armor (`-----BEGIN PRYV BOOTSTRAP BUNDLE-----`). Deliberately uses node's built-in `crypto` rather than adding `age-encryption` — the bundle is only ever consumed by `bin/master.js --bootstrap`, never manually inspected, and every dep adds supply-chain surface. `generatePassphrase()` returns 128-bit base64url chunked `AbCd-EfGh-IjKl-MnOp` for operator readability. 22 `[BUNDLEENC]` tests.
- `TokenStore.js` — file-based one-time join-token lifecycle on the issuing core. Sha256-hashed at rest (`{ "<sha256>": { coreId, issuedAt, expiresAt, consumedAt, consumerIp } }`); raw token returned only at mint time. Atomic write (tmp + rename) at mode 0600. `mint` / `verify` / `consume` / `listActive` / `revokeByCoreId` / `purge`. Deliberately NOT in PlatformDB — the token consumer is the same core that issued it (the ack endpoint), so cross-core replication is not needed and we avoid adding methods to the PlatformDB interface + two-engine conformance. 26 `[TOKENSTORE]` tests.
- `DnsRegistration.js` — `registerNewCore({ platformDB, coreId, ip, url, hosting })` calls PlatformDB's existing `setCoreInfo` (with `available:false`) + `setDnsRecord(coreId, { a:[ip] })` + read-merge-write to append `ip` to `lsc.{domain}` (the persistent-DNS API is last-writer-wins per subdomain; we want append). `unregisterNewCore` is the symmetric undo, scoped so it only touches state belonging to this `coreId`+`ip`. Two concurrent bootstrap runs could race on `lsc`; the CLI surfaces a warning that adding cores is a single-operator action. 19 `[DNSREG]` tests.
- `cliOps.js` — orchestrates `newCore` / `listTokens` / `revokeToken` for `bin/bootstrap.js`. Pure: takes `platformDB`, `caDir`, `tokensPath`, `secrets`, `rqlite` ports, output path. Owns the rollback (revoke token + unregister core) on any failure after PlatformDB writes. 7 `[BOOTSTRAPCLI]` tests with a fake PlatformDB and tmp dirs.
- `applyBundle.js` (consumer side) — decrypts + validates a bundle, writes `/etc/pryv/tls/{ca.crt, node.crt, node.key}` with correct modes (key 0600), generates `override-config.yml` mapping the bundle into `core.{id,url,ip}` / `dns.domain` / `dnsLess.isActive:false` / `auth.{adminAccessKey,filesReadTokenSecret}` / `storages.engines.rqlite.{raftPort,url,tls.{caFile,certFile,keyFile,verifyClient:true}}`. `dns` + `dnsLess` are emitted only when `bundle.cluster.domain` is non-empty (DNSless variant skips both). Override file is mode 0600 (carries admin key). Exposes `sha256Fingerprint(certPem)` matching `openssl x509 -fingerprint -sha256` output. 6 `[APPLYBUNDLE]` tests.
- `consumer.js` (consumer-side driver) — reads bundle from disk, resolves passphrase (`passphrase` direct arg or `passphraseFile` with newline-stripping), calls `applyBundle`, POSTs ack to `bundle.cluster.ackUrl` with TLS pinned to the bundled CA (`https.request({ ca, rejectUnauthorized: true })`), deletes bundle on 200, throws on non-200 (bundle is kept so the operator can investigate). `httpClient` injectable for tests. 7 `[BOOTSTRAPCONSUMER]` tests.
- `ackHandler.js` — `makeHandler({ tokenStore, platformDB })` returns a pure `req → { statusCode, body }` function. 200 ok flips `available:true` and returns a cluster snapshot; 400 missing field; 401 token unknown / expired / already-consumed / coreId-mismatch (single status code, reasons differentiated in body but no oracle for guessing); 404 token verifies but no pre-registration row. Token is consumed even on the 404 path so the operator must mint a new one. 9 `[ACKHANDLER]` tests.

### Wiring
- `bin/bootstrap.js` (new) — argparse + boiler init + `cliOps.newCore` / `listTokens` / `revokeToken`. Pulls `core.url` / `dnsLess.publicUrl` for the ack URL base, `auth.adminAccessKey` + `auth.filesReadTokenSecret` for platform secrets (refuses to ship a bundle if either is still on the `REPLACE ME` placeholder), `dns.domain`, rqlite `raftPort` + http port out of `storages.engines.rqlite.url`.
- `bin/master.js` — bootstrap mode runs **before** `@pryv/boiler.init` so the `override-config.yml` it writes lands at the highest precedence in boiler's load order (`override-config.yml` → env → argv → `${NODE_ENV}-config.yml` → extras). Workers (`cluster.fork()`) skip the bootstrap block entirely.
- `components/api-server/src/routes/system.js` — `POST /system/admin/cores/ack` route added. `checkAuth` short-circuits for this single path so the new core can authenticate via the join token instead of the admin key.
- `config/default-config.yml` — adds `cluster.ca.path` (default `/etc/pryv/ca`) and `cluster.tokens.path` (default `/var/lib/pryv/bootstrap-tokens.json`) under the existing `cluster:` block. Both are PER-CORE — only the issuing core uses them.
- `components/business/src/bootstrap/index.js` — barrel exporting all 8 modules.

### End-to-end test
- `components/business/test/unit/bootstrap-e2e.test.js` `[BOOTSTRAPE2E]` (5 tests) — round-trips `cliOps.newCore` → `consumer.consume` → ack route → PlatformDB state with a real `http.createServer` mounting the ack handler and an in-memory PlatformDB shared between issuer and ack endpoint. Cases: happy path (available flips, bundle deleted, token burned), replay (stashed copy fails 401 already-consumed), wrong passphrase (consumer fails before ack POST attempt, token remains active, pre-registration unchanged), expired token (401 expired), revoke-token after issue (401 unknown, pre-registration unwound). Multi-process / real-rqlited e2e (the `reg-2core-seq.test.js` pattern) is deferred — not blocking the v2.0.0-pre publication.

### Test totals
- Bootstrap unit + e2e suite: **135 cases green** across 9 test files.
- Phase 1 (rqlite mTLS argv): **15 cases** in `storages/engines/rqlite/test/`.
- Pre-existing suites unaffected.

## Test hardening + deploy validation

### Dockerfile bundling & external rqlite mode
- `Dockerfile`: rqlite binary now bundled in the Docker image (`/app/var-pryv/rqlite-bin/rqlited`). `master.js` spawns `rqlited` directly — previous images lacked the binary. Also removed `--omit=optional` so `sharp` installs for the previews worker.
- `bin/master.js`: new `rqlite.external` mode — when `storages.engines.rqlite.external: true`, master.js skips spawning rqlited and connects to an already-running external instance (multi-core deployments sharing one rqlited on the host).
- `storages/engines/rqlite/src/rqliteProcess.js`: new `waitForExternal(url, timeoutMs, log)` helper.
- `components/api-server/src/methods/mfa.js`: removed redundant internal docstring header.

### Test data cleanup: `just clean-test-data` resets MongoDB + rqlite
- `justfile` `clean-test-data` recipe updated to drop `pryv-node-test` MongoDB database and wipe the rqlite `keyValue` table, in addition to the SQLite user index + per-user directories it already cleaned.
- Rationale: the rqlite-only platform-engine migration made rqlite authoritative, but `clean-test-data` was still cleaning the obsolete legacy `var-pryv/users/platform-wide.db` SQLite file. As a result, full-suite runs on a previously-used workstation inherited stale `user-*` entries from rqlite and orphaned account-field rows from MongoDB, which caused the `root-seq.test.js [UA7B] beforeEach` integrity check to fail non-deterministically.
- With the fix: `just clean-test-data && just test all` → **1568 / 0** with integrity checks ENABLED. Same for `just test-pg all` → **1543 / 0**. No `DISABLE_INTEGRITY_CHECK=1` workaround needed on sequential runs anymore. Parallel runs still use the workaround because parallel workers share state across processes.

### Backup chunking fix
- `storages/interfaces/backup/FilesystemBackupWriter.js` `writeChunkedJsonlFiles()` — compressed-mode chunking check now also fires when `rawSize >= maxChunkSize`, not only every 100 items. Small datasets (< 100 items) with aggressive `maxChunkSize` previously produced a single chunk regardless of target; they now respect the soft limit. Large datasets are unaffected (100-item batch check still dominates; the raw-bytes trigger is a lower bound).
- Two tests in `components/business/test/unit/backup/filesystem-writer-reader.test.js` were subtly wrong — they used highly compressible payloads (`'Hello world '.repeat(5)`, short fixed strings) that gzip to almost nothing, so the compressed size never reached `maxChunkSize`. Updated to use non-compressible pseudo-random payloads so the chunking assertions are deterministic.
- New regression test `'round-trips a single event larger than maxChunkSize (soft-limit semantics)'` documents that an individual oversized item is written to exactly one chunk — chunks cannot split items.

## Multi-core refinements & platform config model

### DNSless multi-core minimum
- `config/plugins/core-identity.js` now honors an explicit `core.url` YAML override as the highest-priority source for `core:url`. Falls back to id+domain derivation, then to `dnsLess.publicUrl`.
- `Platform.js`:
  - New private `#coreUrlCache: Map<coreId, url>` populated by `_refreshCoreUrlCache()` from PlatformDB on `init()` and on `registerSelf()`. Lets `coreIdToUrl()` stay synchronous (~10 call sites in api-server) while honoring explicit URLs registered by other cores.
  - `registerSelf()` now writes `url: this.coreUrl || null` into the core info row so DNSless multi-core deployments can advertise their externally-correct URL.
  - `coreIdToUrl(coreId)`: cache lookup → derivation from id+domain → self URL fallback. NOTE: cache stays cold for changes made by OTHER cores until the next `init()` — periodic refresh for dynamic cluster membership is a planned follow-up.
- New middleware `components/middleware/src/checkUserCore.js` — wrong-core check on `/:username/*`. Returns HTTP 421 Misdirected Request with `{ error: { id: 'wrong-core', message, coreUrl } }` when `platform.getUserCore(username) !== platform.coreId`. No-op in single-core mode and for unknown users (existing 401/404 paths handle them). Test hook `_resetPlatformCache()` exposed for cross-test isolation.
- `components/middleware/src/index.js` exports the new middleware as `middleware.checkUserCore`.
- `components/api-server/src/routes/root.js` mounts `middleware.checkUserCore` on `Paths.UserRoot + '/*'` BEFORE `getAuth` and `initContextMiddleware` so wrong-core requests don't pay the cost of user/access loading.
- New tests in `components/api-server/test/reg-multicore-seq.test.js`: 5 wrong-core middleware tests `[MC09A..MC09E]` (wrong core, right core, unknown user, /reg bypass, single-core no-op) and 3 explicit-URL tests `[MC10A..MC10C]` (cache hit, derivation fallback, end-to-end through middleware).

### Persistent DNS records via PlatformDB
- `PlatformDB` interface gains `setDnsRecord(subdomain, records)` / `getDnsRecord(subdomain)` / `getAllDnsRecords()` / `deleteDnsRecord(subdomain)`. The rqlite backend (`storages/engines/rqlite/src/DBrqlite.js`) implements them on the existing `keyValue` table using a `dns-record/{subdomain}` key prefix — no schema migration needed.
- `Platform.js` gains delegating methods for the four DNS record operations.
- `DnsServer` (`components/dns-server/src/DnsServer.js`) now loads runtime DNS records from PlatformDB on `start()` and refreshes them every 30s by default (`platformRefreshIntervalMs` constructor option). YAML `dns.staticEntries` are authoritative — admin runtime entries cannot shadow them. `updateStaticEntry()` is now `async` and persists to PlatformDB before updating the in-memory map. New `deleteStaticEntry()` mirror.
- `POST /reg/records` (`components/api-server/src/routes/reg/records.js`) writes to PlatformDB first, then sends an IPC nudge to master so the local DnsServer refreshes immediately. Other cores in a multi-core deployment pick up the change via the periodic refresh.
- `bin/master.js` IPC handler refreshes from PlatformDB on `dns:updateRecords` instead of trusting the IPC payload — single source of truth.
- Multi-core impact: ACME challenges and other runtime DNS entries now survive master restart and propagate across all cores via rqlite RAFT replication.

### Configuration model: platform-wide vs per-core
- `default-config.yml` annotated with `# === PER-CORE / PLATFORM-WIDE / BOOTSTRAP / MIXED ===` section headers for every block.
- New "Configuration model: platform-wide vs per-core" section in `README.md` explaining the three categories and how multi-core operators must respect the split.
- `Platform.registerSelf()` logs a `[platform-config-snapshot]` line on boot with this core's observed values for known platform-wide keys (`dns.domain`, `integrity.algorithm`, `versioning.deletionMode`, `uploads.maxSizeMb`) plus a SHA-256 hash of `auth.adminAccessKey`. Operators can compare these across core logs to detect drift without the admin key value ever appearing in logs. `auth.adminAccessKey` is confirmed YAML-only (BOOTSTRAP, secret, never moves to PlatformDB).
- A full PlatformDB-backed `platform_config` table with live drift warnings and per-key migrations is a planned post-v2 follow-up.

## Multi-factor authentication implementation (merged from service-mfa)

### New business module `components/business/src/mfa/`
- `Profile.js` — per-user MFA state model (content + recovery codes); replaces lodash `_.isEmpty` with native check
- `Service.js` — abstract base for SMS providers. Takes a plain `mfaConfig` object (not boiler) for DI-friendly tests. Static `replaceAll`/`replaceRecursively` helpers (immutable — original mutated input).
- `ChallengeVerifyService.js` — two-endpoint SMS provider (external SMS service generates + validates the code)
- `SingleService.js` — single-endpoint SMS provider (service-core generates the code + validates locally, templates it into an HTTP call that only delivers the SMS)
- `generateCode.js` — drops bluebird, uses `node:util.promisify` + `node:crypto.randomBytes`
- `SessionStore.js` — in-memory `Map<mfaToken, {profile, context, _timeout}>` with TTL via per-session `setTimeout().unref()`. Single-core only; multi-core sharing deferred.
- `index.js` — barrel with `createMFAService(mfaConfig)` factory and `getMFAService`/`getMFASessionStore` process-wide singleton accessors

### API methods `components/api-server/src/methods/mfa.js`
- Registers `mfa.activate`, `mfa.confirm`, `mfa.challenge`, `mfa.verify`, `mfa.deactivate`, `mfa.recover` on the v2 API. Added to `components/audit/src/ApiMethods.js ALL_METHODS` (required for registration). `mfa.recover` is in `WITHOUT_USER_METHODS`.
- Reads `services.mfa` config per-invocation (not module load) so tests can inject config dynamically.
- Uses `errors.factory.apiUnavailable` (HTTP 503) when MFA is disabled server-wide.
- `saveMFAProfile` uses the `Profile` storage's dot-notation converter shape: `{data: {mfa: X}}` for set and `{data: {mfa: null}}` for unset — the converter turns NULL leaves into `$unset['data.mfa']`.

### HTTP routes `components/api-server/src/routes/mfa.js`
- Binds the 6 API methods to `POST /:username/mfa/*` endpoints
- `activate` and `deactivate` use `loadAccessMiddleware` (personal access token required); `confirm`/`challenge`/`verify` extract `mfaToken` from the Authorization header (supports raw token and `Bearer <token>` shapes) and pass it via `params.mfaToken`; `recover` is unauthenticated.
- New `Paths.MFA = /:username/mfa` entry

### Login integration `components/api-server/src/methods/auth/login.js`
- New `mfaCheckIfActive` step appended to the `auth.login` method chain. When MFA is enabled server-wide AND the user has `profile.private.data.mfa` set, it calls `mfaService.challenge()`, stashes the issued `{user, token, apiEndpoint}` in the SessionStore under a fresh `mfaToken`, and replaces the response with `{mfaToken}` — the caller must then call `mfa.verify` to release the real token.
- MFA disabled OR user has no `profile.mfa` → step is a no-op (login response unchanged).

### Config defaults `config/default-config.yml`
- New `services.mfa` block with `mode: disabled` default. SMS endpoints are empty strings; `sessions.ttlSeconds: 1800`. Existing deployments are fully backwards-compatible.

### Tests
- `components/business/test/unit/mfa/` — 23 unit tests across `generateCode` (2), `Profile` (3), `Service` (6), `createMFAService` factory (5), `SessionStore` (7)
- `components/api-server/test/mfa-seq.test.js` — 15 acceptance tests (`[MFAA]`/`[MA*]`) covering the full activate→confirm→login→challenge→verify→deactivate→recover lifecycle with `nock`-mocked SMS endpoints and `nock.disableNetConnect()` for fast failure on missing mocks
- Added `mfa` to the methods list in `components/test-helpers/src/helpers-base.js` AND `helpers-c.js` (the latter hardcodes the list)
- Added `require('api-server/src/methods/mfa')` to `components/api-server/test/helpers/core-process.js` (multi-core tests)

### Dropped
- `service-mfa`'s separate HTTP proxy, Dockerfile, runit lane. Repo is archived (final commit adds README pointer to the merge commit).
- Copied and dropped: `service-mfa/src/business/pryv/Connection.js` (replaced by direct `userProfileStorage` + `usersRepository` calls), its own `middlewares/`, its own `errorsHandling.js` (replaced by the core `errors.factory`).

## rqlite as the only platform engine

### Platform DB
- `storages.platform.engine` default flipped from `sqlite` → `rqlite`. rqlite is now the only supported runtime platform engine in v2.
- SQLite engine no longer advertises `platformStorage`: removed from `storages/engines/sqlite/manifest.json`, dropped `createPlatformDB` export from `storages/engines/sqlite/src/index.js`, deleted `DBsqlite.js` and the `[SQPF]` SQLite PlatformDB conformance test. SQLite remains in use for `baseStorage`, `dataStore`, and `auditStorage`.
- `mongodb` and `postgresql` engines still ship `PlatformDB` implementations for conformance tests, but cannot be selected as the runtime platform engine via config.

### master.js / lifecycle
- `bin/master.js` always spawns and supervises an embedded `rqlited` (no engine guard, no `external` flag check). The `storages.engines.rqlite.external` config (previously available) has been removed — master.js owns the rqlited lifecycle in both single- and multi-core mode.
- Single-core: rqlited runs as a standalone Raft node.
- Multi-core: rqlited uses DNS discovery on `lsc.{dns.domain}` to join peers.

### Migration script moved
- `bin/migrate-platform-to-rqlite.js` moved to `dev-migrate-v1-v2/migrate-platform-to-rqlite.js`. It is no longer needed for in-v2 single→multi-core upgrades (no migration step at all). Retained in the v1→v2 toolkit for the same shape of work, with a header note explaining the rework needed before reuse.

### Test infrastructure
- `storages/engines/rqlite/scripts/setup` — downloads `rqlited` v9.4.5 from GitHub releases (Linux/macOS, amd64/arm64), idempotent, mirrors mongodb pattern
- `storages/engines/rqlite/scripts/start` — single-node foreground/background launcher with pidfile and `/readyz` wait
- `storages/engines/rqlite/manifest.json`: declared `scripts.setup` and `scripts.start`
- `scripts/setup-dev-env`: invokes rqlite setup after mongodb

### Documentation
- `INSTALL.md`: rqlite added to prerequisites; minimal config updated; `data/rqlite-data/` documented
- `SINGLE-TO-MULTIPLE.md`: rewritten — removed manual rqlite install + data migration steps; new flow is DNS → config → restart → deploy second core (224 → 145 lines)
- `README.md`: storage engines table updated (rqlite added, `platform` removed from MongoDB/PostgreSQL/SQLite rows)
- `README-DBs.md`: rewrote "Platform Wide Shared Storage" section to describe the rqlite-everywhere model
- `storages/pluginLoader.js`: stale `platform: engine: sqlite` example updated

### Bug fix discovered during rqlite-engine live test (me-dns1.pryv.io v1.9.0 backup)
- `RestoreOrchestrator._restorePlatform`: v1 backups (and any future raw exports) write platform entries as `{key, value}` straight from the legacy SQLite/MongoDB platform-wide store, but `platformDB.importAll` expects the parsed shape `{username, field, value, isUnique}`. The orchestrator now bridges both shapes via a new `parseRawPlatformEntry` helper, so v1→v2 migrations restore platform data correctly. v2→v2 round-trips still pass entries through unchanged.
- Verified live: me-dns1 backup (14 users, 28064 events, 271 streams, 211 accesses, 63 platform records, 23 password hashes) restores cleanly into a fresh v2 instance with rqlite as platform engine — including end-to-end email lookup `pm@perki.com → perki`.

## Test deploy with Dokku

### Multi-core support
- `storages.engines.rqlite.external` config: skip embedded rqlited, connect to external instance
- `public-url.js` plugin: generate `api`/`register`/`access` service info for multi-core mode
- Config plugin order: `core-identity` runs before `public-url`
- `subdomainToPath` middleware: skip core's own subdomain in multi-core mode
- `/reg/cores`: check shared PlatformDB before local users_index for cross-core lookups

### Deployment tooling
- `INSTALL.md`: standalone HTTPS (backloop.dev / custom certs) + nginx reverse proxy guide
- `SINGLE-TO-MULTIPLE.md`: step-by-step single→multi-core upgrade guide
- `bin/migrate-platform-to-rqlite.js`: reads users from base storage, populates rqlite platform DB
- Dockerfile: `--ignore-scripts` + rebuild native modules, audit syslog `active:false` support

### RestoreOrchestrator
- Ensure default account fields for v1 backups (fixes "Unknown user" after migration)
- Engine-agnostic backup sanitize: `streamId`/`profileId` → `id`

## Migration toolkit v1→v2

### Backup writer: target file size on compressed output
- `FilesystemBackupWriter` `maxChunkSize` now applies to the **compressed** output size (was uncompressed)
- `bin/backup.js` accepts `--target-file-size <MB>` as alias for `--max-chunk-size`
- Soft limit (~10% overshoot acceptable) — checks compressed size every 100 items

## Backup, restore & integrity

### Backup/restore system (`storages/interfaces/backup/`)
- Engine-agnostic backup: JSONL+gzip format, chunked events/audit, flat attachments by fileId
- `BackupWriter`/`BackupReader` interfaces with filesystem implementation
- Data sanitization: strips `_id`/`__v`/`userId`, promotes `_id` to `id` (except streams)
- `BackupOrchestrator`: snapshot consistency (`snapshotBefore`), `--incremental` mode (auto-detects per-user timestamps)
- `RestoreOrchestrator`: conflict detection, `--skip-conflicts`, `--overwrite`, `--verify-integrity` with rollback
- Series data export/import via engine `exportDatabase()`/`importDatabase()`
- Overwrite protection on backup (requires `--incremental` to write to existing path)

### Integrity verification (`components/business/src/integrity/IntegrityCheck.js`)
- Per-user integrity checking: recomputes hashes on events and accesses
- Reusable from CLI and from restore (`--verify-integrity`)

### CLI tools
- `bin/backup.js`: full backup/restore CLI (all-users, single-user, incremental, compressed)
- `bin/integrity-check.js`: standalone per-user integrity verification (`--user`, `--json`, exit code 0/1)

### pryv-datastore v1.0.2
- Added `exportAll`, `importAll`, `clearAll` to `UserStreams` and `UserEvents` interfaces

### Tests
- 22 unit tests: sanitize, filesystem round-trip, chunking, attachments (single/multi/1MB binary), multi-user, unicode

## Test coverage & dead-code removal

### Coverage tooling (`tools/coverage/`)
- V8-native coverage via `NODE_V8_COVERAGE` + `c8 report` (replaces NYC)
- `collect.js`: bypasses `components-run`, runs mocha from project root via `node` directly
- `pg-early-init.js`: fixes barrel init race — injects PG config before `global.test.js` locks to MongoDB
- `run.sh`: orchestrates 3-engine coverage (MongoDB + PG + SQLite), merged HTML report
- Coverage baseline: 80% statements, 83% branches, 77% functions

### Bug fixes
- Previews-server: `DynamicInstanceManager` (random port), fixed cache cleanup config key, async `getFiles()`, test assertion fix — 15/0 (was process crash)
- WebhooksService: null guard in `activateWebhook()` for PG mode
- Consolidated duplicate `encryption.js` — engines now use `require('utils').encryption`

### Dead code removed
- 6 dead files: JSDoc-only barrels, unused Transform stream, old DeletionModesFields location, serializer shim
- 17 dead test data files: followedSlices, migrated data (0.3.0–0.5.0), structure versions (0.7.1–1.7.0)
- Dead functions: `findStreamed`/`findDeletionsStreamed` stubs (MongoDB + PG), `stateToDB`, `LocalTransaction.commit/rollback`, `Database.findStreamed`, `hasStreamPermissions`, `User.getEvents/getUniqueFields`, `MallUserEvents.getStreamed`, `storage.getDatabase/getDatabasePG`, `pluginLoader.getConfigFor`

## Full PostgreSQL backend

### PG as complete single-core engine
- PostgreSQL now implements all 5 storage types: baseStorage, dataStore, platformStorage, seriesStorage, auditStorage
- Series storage on PG replaces InfluxDB with batch INSERT optimization (up to 5000 rows per statement)
- Audit storage on PG replaces SQLite (optional — SQLite recommended for performance)
- PG integrity checking works out of the box — `DISABLE_INTEGRITY_CHECK` removed from test recipes

### Performance
- PG +8.7% avg throughput vs MongoDB+InfluxDB (12/18 benchmarks faster)
- Batch INSERT for series writes: single-row INSERT → multi-row VALUES (batch10: 2x faster than InfluxDB)
- Composite index on `event_streams(user_id, stream_id, event_id)` for stream-parent queries
- 5 new PG indexes: events (trashed, modified, head_id, end_time), streams (trashed)

### Reliability
- Serialized `DatabasePG.ensureConnect()` with promise guard — fixes `pg_type_typname_nsp_index` race condition when multiple callers initialize concurrently
- Schema DDL runs exactly once via `_initSchemaOnce()` with `_schemaReady` flag
- `connected` flag set only after schema is ready (prevents queries against missing tables)
- Dedicated audit connection pool (default 5 connections) — no longer contends with main pool (default 20)

### Engine tests
- 49 PG engine tests: schema conformance, series CRUD, PlatformDB, audit conformance
- lib-js integration tests pass in PG mode (169 passing)

### Config
- `storages.engines.postgresql.auditPoolSize` — configurable audit pool size (default 5)
- `justfile`: removed `DISABLE_INTEGRITY_CHECK=1` from `test-pg` and `test-pg-parallel` recipes

## Performance tracking

### Benchmark tool (`tools/performance/`)
- Reusable performance test suite — measures throughput, latency, resource usage
- 7 scenarios: events-create, events-get (no-filter/stream-parent/time-range × master/restricted auth), streams-create (flat+nested), streams-update, series-write (batch 10/100/1000), series-read (1K/10K points), mixed-workload
- Two seed profiles based on real accounts: "manual" (perki.pryv.me, 100 streams) and "iot" (demo.datasafe.dev, 50 streams)
- Resource monitoring: tracks master + worker PIDs, aggregated RSS/CPU in results
- Concurrency sweep mode: `--sweep 1,5,10,25,50` produces comparison tables
- Results stored as JSON + markdown with system info, server config, latency percentiles (p50/p95/p99)
- Helper scripts: `perf-clean`, `perf-seed`, `perf-run`, `perf-full`
- Comparison tool: `bin/compare.js` for side-by-side result analysis

## Registration service merged into core (from service-register)

### Config & storage
- Unified config at `config/` (merged from per-component configs)
- Storage config restructured: `storages.{base,platform,series,file,audit}.engine` + `storages.engines.<name>`
- PlatformDB `setUserUniqueFieldIfNotExists()` atomic method (all 4 backends)
- rqlite engine (`storages/engines/rqlite/`) for distributed PlatformDB
- PlatformDB invitation token methods (SQLite + rqlite): create, get, getAll, update, delete

### Registration
- Registration pipeline simplified: `validateOnPlatform → createUser → buildResponse`
- `Platform.js`: removed service-register HTTP client, added `validateRegistration()` with invitation tokens, reserved words, atomic unique field reservation
- Invitation tokens now stored in PlatformDB; config `invitationTokens` seeds on first boot; tokens consumed on registration
- Deleted `service_register.js`, `reserved-words.json` (124K words) copied to platform component
- `repository.js`: renamed `updateUserAndForward` → `updateUser`, removed `skipFowardToRegister` parameter
- Removed `testsSkipForwardToRegister` config key, `isDnsLess` conditionals from registration logic
- Register routes always loaded (no `isDnsLess` guard)

### Multi-core
- Core identity model: `core.id` → FQDN, self-registration in PlatformDB
- rqlite process management in master.js (spawn, readyz wait, graceful shutdown, `-http-adv-addr`)
- PlatformDB user-to-core mapping, core registration, load-balanced core selection
- DNS discovery for rqlite cluster peers via `lsc.{domain}`

### DNS server
- `components/dns-server/` — dns2-based DNS server for `{username}.{domain}` resolution
- Supports A, AAAA, CNAME, MX, NS, SOA, TXT, CAA record types
- Master.js integration: start/stop, IPC handler for worker-driven record updates
- `POST /reg/records` admin endpoint for runtime DNS entry updates

### Legacy routes
- `routes/reg/legacy.js` — backward-compatible service-register endpoints
- Email→username lookup, server discovery (redirect + JSON), admin servers, admin invitations

### Tests
- 17 multi-core acceptance tests (`reg-multicore-seq.test.js`)
- 9 two-core integration tests (`reg-2core-seq.test.js`) — real rqlite + 2 child processes + DNS
- 19 DNS server unit tests (`dns-server.test.js`) — `dns.promises.Resolver` + raw dgram
- 16 gap feature tests (`reg-gap-features-seq.test.js`)
- 16 legacy route + invitation tests (`reg-legacy-seq.test.js`)
- `core-process.js` — child process boot script for integration tests
- Removed all nock mocking for service-register

## Replace GraphicsMagick with sharp

- Replaced `gm` (GraphicsMagick wrapper, requires system binary) with `sharp` (npm-native, bundles libvips)
- Removed `apt-get install graphicsmagick` from Dockerfile — no system image dependencies for previews
- Removed GM availability check from `master.js` — previews worker always starts when enabled
- Removed `bluebird` usage from event-previews.js (sharp is Promise-native)

## Integrate lib-js tests

- Added `components/externals/` — runs lib-js test suite (169 tests) via `just test externals`
- HTTPS proxy (backloop.dev) routes API (:3001) and HFS (:4000) through single endpoint (:3000)
- `public-url.js`: preserve `service.assets` and `service.features` from config in dnsLess mode
- Added `libjs-test-config.yml` for dnsLess + HTTPS + pryv.me assets configuration
- Excluded `external-ressources/` from eslint and source-licenser
- New lib-js tests: Streams CRUD, Accesses CRUD, Account/Password (contributed back to lib-js)

## Consolidated master process (single Docker image)

### Quick wins (inlined RPC & webhooks)
- Inlined metadata updater into HFS server — removed TChannel RPC, `metadata` and `tprpc` components, `tchannel`/`protobufjs` dependencies
- Moved webhooks service in-process within API server — removed separate webhooks container and `build/webhooks/` (Dockerfile + runit)

### Cluster master with API + HFS workers
- Created `bin/master.js` — single master process using Node.js cluster module
- TCP pub/sub broker runs in master; workers connect as clients
- N API workers share port :3000 via cluster (config: `cluster:apiWorkers`, default 2)
- M HFS workers share port :4000 via cluster (config: `cluster:hfsWorkers`, default 1, 0 = disabled)
- Workers auto-restart on crash; graceful shutdown on SIGTERM/SIGINT
- Worker log differentiation via `PRYV_BOILER_SUFFIX` (`-wN`, `-hfsN`)

### Previews worker
- Master forks 0 or 1 previews worker on port :3001 (config: `cluster:previewsWorker`, default true)
- GraphicsMagick availability check at startup — gracefully skips if GM not installed

### Single Dockerfile
- Replaced 3 per-component Docker images (core, hfs, preview) with a single image
- Entry point: `node bin/master.js` — replaces runit-based orchestration
- DB migrations run in master before forking workers (config: `cluster:runMigrations`, default true)
- Removed: `build/core/`, `build/hfs/`, `build/preview/` (Dockerfiles + runit scripts), `Dockerfile.component-intermediate`, `Dockerfile.common-intermediate`
- GraphicsMagick installed in unified image for previews support

### Socket.IO cluster compatibility
- Socket.IO uses WebSocket-only transport in cluster mode (no HTTP long-polling)
- Avoids need for sticky sessions — WebSocket connections are long-lived and stay on one worker
- Single-process mode (tests, dev) retains long-polling fallback

## Removed: `openSource:isActive` flag

- Removed `openSource:isActive` config flag and all gated code — features always enabled: webhooks, HFS/series events, distributed cache sync, email check route
- Removed `isOpenSource` fields and constructor logic from Application, Server, Manager, NamespaceContext classes
- Removed `openSourceSettings` config reads and conditional series creation/integrity/notification logic in events.js
- Changed `isSynchroActive` from `!config.get('openSource:isActive')` to `true` in cache
- Removed early-return gate on HFS deletion in business/auth/deletion.js
- Removed `openSource:` config sections from 5 config files (default, development, test, hfs-server, build/test)
- Removed all test skips and conditional logic based on `openSource` (12 test files)
- Deleted dead code: `www`/`register` package requires in application.js that would crash if ever reached
- Cleaned up unused imports across all modified files

## System streams refactor

### Account store architecture
- Extended `UserAccountStorage` with account field CRUD methods (`getAccountFields`, `setAccountField`, `deleteAccountField`, `getAccountFieldHistory`)
- Created `accountStore` adapter implementing pryv-datastore interface, wrapping baseStorage account operations
- Registered `accountStore` in Mall alongside local + audit stores
- Changed `storeDataUtils.js` routing: `:_system:`/`:system:` prefixes → `account` store (was `local`)
- Removed system stream merge from Mall — handled by store routing
- Added migration 1.9.4: copies account events from local store to account-field storage

### Dead-code removal in system streams
- Removed `forbidSystemStreamsActions()` from streams.js — account store handles rejection
- Removed `filterNonePermissionsOnSystemStreams()` from utility.js — standard permissions apply
- Removed 11 dead serializer methods + 5 static properties
- Removed `ForbiddenAccountStreamsModification` error constant
- Removed pre-1.9.0 migrations (1.7.0, 1.7.1, 1.8.0) + their test files
- Removed debug `console.log('XXXXX')` traps from User.js

### Simplify permissions on system streams
- Removed redundant `isAccountStreamId` hard block from AccessLogic — `includedInStarPermissions` handles it
- Simplified `none` prepend from serializer iterator to single `STREAM_ID_ACCOUNT` constant
- Replaced permission-based account exclusion in eventsGetUtils with direct config-based exclusion

### Decouple tests from SystemStreamsSerializer
- Created `systemStreamFilters.js` in test-helpers for test-only prefix helpers
- Removed redundant `init()` calls from hfs-server tests

### Remove active/unique markers
- Removed `:_system:helpers` stream (parent of `active`/`unique` markers)
- Account events: one event per field, no sibling demotion
- Platform coordination moved to events.js middleware
- Default event queries include both local and account stores
- Account store returns `structuredClone()` to prevent readableTree mutation

### Flatten and reduce serializer
- Flattened SystemStreamsSerializer class to plain eager-init module
- Dropped lodash dependency
- Migrated all 16 production callers to direct data access
- Removed all dead getter functions and helpers
- 639 → 154 lines (76% reduction), 20+ → 13 exports

### Rename and finalize system streams module
- Extracted feature constants to `business/src/system-streams/features.js`, then inlined as plain strings
- Renamed: `SystemStreamsSerializer` → `accountStreams`, `forbiddenStreamIds` → `hiddenStreamIds`, `removePrefixFromStreamId` → `toFieldName`, `addCorrectPrefixToAccountStreamId` → `toStreamId`, `indexedFieldsWithoutPrefix` → `indexedFieldNames`, `uniqueFieldsWithoutPrefix` → `uniqueFieldNames`
- Deleted `serializer.js` — content moved to `system-streams/index.js`

## Cleanup NATS/Axon naming remnants

- Renamed all internal `nats`/`NATS` variable names, function names, comments, and config references to generic `transport`/`Transport` terms
- `NATS_MODE_ALL/KEY/NONE` → `TRANSPORT_MODE_ALL/KEY/NONE` (backward compat aliases kept)
- `initNats()` → `initTransport()`, `isNatsEnabled()` → `isTransportEnabled()`, `setTestNatsDeliverHook()` → `setTestDeliverHook()`
- Removed dead code: `NATS_CONNECTION_URI` in webhooks, `axonMessaging` export alias, `nats:uri` compat fallback
- Removed NATS references from CI, README, .gitignore, .dockerignore, .licenser.yml

## Replace NATS with built-in TCP pub/sub

- Replaced NATS server + `nats` npm package with zero-dependency TCP pub/sub broker using Node.js `net` module
- Created `tcp_pubsub.js`: embedded broker/client — first process binds port, others connect as clients
- Protocol: newline-delimited JSON over TCP with noEcho (sender exclusion via client IDs)
- Updated 6 config files: `nats:uri` → `tcpBroker:port`
- Rewrote 3 test files to use raw TCP clients instead of NATS client library
- Removed NATS from Docker build (Dockerfile, runit/gnats, start-core wait loop)
- Removed `nats-server/` binary directory and `scripts/setup-nats-server`
- Removed `nats` npm dependency
- No changes to PubSub class, constants, or any consumer code

## Remove Axon test messaging

- Replaced axon TCP pub/sub with Node.js built-in IPC for test notification forwarding
- Created `test_messaging.js` (IPC-based EventEmitter + `process.send()`), deleted `axon_messaging.js`
- Updated InstanceManager, DynamicInstanceManager, spawner.js to use IPC instead of axon TCP sockets
- Renamed `axon-*` message names to `test-*` across all test files (~20 files)
- Renamed `axonMsgs`/`axonSocket` variables to `testMsgs`/`testNotifier`
- Removed `axon` npm dependency and `axonMessaging` config sections
- No changes to production messaging (NATS) or caching

## Remove FerretDB support

- Removed FerretDB feature entirely — `ferretDB/` directory, `test-ferret` justfile recipe, `isFerret` config/property, FerretDB connection string, `ferretIndexAndOptionsAdaptationsIfNeeded()`, FerretDB duplicate error handling, FerretDB test guards
- Fixed bug in `Database.isDuplicateError()`: FerretDB branch had missing `return`, causing all errors to be reported as duplicates
- Cleaned: Database.js, localDataStore.js, accesses.js, accesses-personal.test.js, result-chunk-streaming-seq.test.js, database-seq.test.js, 4 migration test files, README-DBs.md

## Engine-agnostic series, deletion, and test fixes

### Engine-Agnostic Series Connections for Tests
- Replaced `produceInfluxConnection()` with async `produceSeriesConnection()` factory in hfs-server and api-server test helpers
- Added `getTimeDelta()` helper to normalize time values across InfluxDB (INanoDate) and PG (numeric)
- Renamed `produceMongoConnection` → `produceStorageConnection` globally across 18 test files
- Updated `store_data.test.js`, `batch.test.js`, `deletion-seq.test.js` to use engine-agnostic series queries/assertions

### PG Series Nanosecond Fix
- Fixed `pg_connection.js` `query()`: changed `delta_time * 1000` → `delta_time / 1e6` (delta_time stores nanoseconds via `InfluxDateType.coerce`, not seconds)
- Fixed field ordering: `time` placed before JSONB fields to match InfluxDB column order
- Fixed `exportDatabase()` and `importDatabase()` for consistent nanosecond↔millisecond conversion

### Engine-Agnostic HF Data Deletion
- `deletion.js` `deleteHFData()` now dispatches to PG or InfluxDB based on storage engine (was hardcoded to InfluxDB)

### Test Infrastructure Fixes
- Separated caching disable (`MOCHA_PARALLEL=1`) from integrity check disable (`DISABLE_INTEGRITY_CHECK=1`) in `helpers-base.js` and `helpers-c.js` — fixes cache tests failing under `just test-pg`
- Fixed `Webhook.test.js` user object to include `id` property — PG requires non-NULL `user_id` for SQL equality comparisons (MongoDB was tolerant of `undefined` via collection naming)

## Fix PG tests, remove FollowedSlices, engine-agnostic cleanup

### FollowedSlices Removal
- Removed FollowedSlices feature entirely (storage backends, API methods, routes, schema, tests, audit, pubsub, deletion cascade)
- Deleted: `FollowedSlices.js`, `FollowedSlicesPG.js`, `followedSlices.js` (methods), `followed-slices.js` (routes), schema files, test file
- Cleaned references from: StorageLayer, storage/index, server.js, application.js, Paths.js, constants.js, pubsub.js, ApiMethods.js, deletion.js, AccessLogic.js, databaseFixture.js, dependencies.js, dynData.js, data.js, helpers-c.js, helpers-base.js, validation.js, usersLocalIndex.js, DatabasePG schema, test list files

### Engine-Agnostic Test Helpers
- `dependencies.js` — always reconfigures via `StorageLayer` (removed `STORAGE_ENGINE` guard)
- `parallelTestHelper.js` — always uses `storage.getStorageLayer()` instead of engine switch
- `test-helpers.js` — `produceConnection()` always returns `StorageLayer`
- `profile-personal.test.js` — uses `storageLayer.profile` instead of engine switch
- Removed all `// CLAUDE:` marker comments

### HFS-Server Engine-Agnostic Fixes
- `application.js` — removed unconditional `storage.getDatabase()` call
- `context.js` — removed `mongoConn` property; constructor no longer requires database connection
- `metadata_cache.js` — `MetadataLoader.init()` no longer takes `databaseConn` param (was unused)

### Integrity Checks
- `integrity-final-check.js` — early return for non-MongoDB engines (uses raw MongoDB cursors)

## Dual storage engine — PostgreSQL backend

### Global Storage PG Backends
- `SessionsPG` — callback-based sessions with JSONB containment for `getMatching`
- `PasswordResetRequestsPG` — callback-based password reset with expiration on read
- `VersionsPG` — async versions with migration runner

### User-Scoped Storage PG Backends
- `BaseStoragePG` — base class providing full UserStorage interface with SQL query building:
  camelCase↔snake_case mapping, JSONB serialization, MongoDB-style query→SQL translation
  ($gt, $ne, $in, $or, $type, $set, $unset, $inc, $min, $max, JSONB dot-notation)
- `AccessesPG` — token generation, integrity hash, integrity-aware delete/updateOne
- `WebhooksPG` — aggressive field unsetting on soft-delete
- `ProfilePG` — JSONB data with key-value set updates
- `StreamsPG` — tree build/flatten via treeUtils, cache invalidation

### Account & Index PG Backends
- `userAccountStoragePG` — password history, key-value store (StoreKeyValueData)
- `usersLocalIndexPG` — username↔userId mapping
- `DBpostgresql` — platform unique/indexed fields

### PG DataStore for Mall (Events + Streams)
- `localDataStorePG` — DataStore factory implementing @pryv/datastore interface
- `localUserEventsPG` — full events API with junction table `event_streams` for stream queries,
  intermediate query format→SQL conversion, streaming support
- `localUserStreamsPG` — streams API with tree building, cache integration
- `LocalTransactionPG` — PG transaction wrapper

### PG Series Connection (InfluxDB Replacement)
- `pg_connection.js` — implements InfluxConnection interface using `series_data` table
- Handles writeMeasurement, writePoints, simplified InfluxQL→SQL query parsing
- Full migration support (exportDatabase, importDatabase)

### Schema Update
- Added `stream_ids JSONB` column to events table for denormalized reads

### Wiring
- `StorageLayer._initPostgreSQL` instantiates all PG backends
- All routing points wired: StorageLayer, index.js, mall, platform, hfs-server
- All PG backend TODOs resolved

## Dual storage engine — configuration & abstraction

### Unified Storage Engine Configuration
- Added `storageEngine` config key ('mongodb' | 'sqlite' | 'postgresql') to `default-config.yml`
- When set, overrides all per-component keys (`database:engine`, `storageUserAccount:engine`, etc.)
- Falls back to per-component keys when absent (full backward compatibility)
- Added `postgresql` connection config block (host, port, database, user, password, max)

### Storage Engine Helper
- New `storage/src/getStorageEngine.js` — unified engine resolution with validation
- Used by all routing points: StorageLayer, index.js, mall, platform, hfs-server

### PostgreSQL Connection Wrapper
- New `storage/src/DatabasePG.js` — connection pooling via `pg`, schema DDL for all tables
- Methods: `ensureConnect()`, `waitForConnection()`, `query()`, `getClient()`, `withTransaction()`, `initSchema()`, `close()`
- Full schema: streams, events, event_streams, accesses, webhooks, profile, sessions, password_resets, versions, passwords, store_key_values, users_index, platform tables, series_data
- Static helpers: `isDuplicateError()`, `handleDuplicateError()` (mirrors MongoDB pattern)

### Engine-Aware Routing
- `StorageLayer.js` — refactored to dispatch to `_initMongoDB`/`_initSQLite`/`_initPostgreSQL`
- `storage/src/index.js` — engine routing for `getUserAccountStorage()`, `getStorageLayer()`; exports `DatabasePG`, `getDatabasePG`, `getStorageEngine`
- `usersLocalIndex.js` — engine routing via `getStorageEngine`
- `mall/src/index.js` — datastore selection by engine
- `platform/src/getPlatformDB.js` — PlatformDB selection by engine
- `hfs-server/src/application.js` — series connection selection by engine

### Dependency
- Added `pg` (node-postgres) to root dependencies

## Parallel test migration

### Enforce interface usage
- Replaced `dropCollection()` with `removeAll()` in `business/src/auth/deletion.js` (interface compliance)

### Move verified Pattern C tests to parallel
- Renamed 3 sequential files to parallel: `webhooks`, `acceptance/accesses`, `login-parallel`
- Evaluated 5 additional candidates; confirmed they must stay sequential (`getApplication()` shared state)

### Deduplicate sequential tests
- Extracted `permissions-seq.test.js` sections AP01, AP02, YE49 → new `permissions.test.js` (Pattern C, parallel-safe)
- Removed 19 duplicate tests from `events-seq.test.js` (covered by `events-patternc.test.js`)
- Removed 18+5 duplicate tests from `streams-seq.test.js` (covered by `streams-patternc.test.js`)
- Added defensive assertions to `events-mutiple-streamIds.test.js` for parallel-mode debugging

### Result
- Parallel pool: 13 → 17 files (+4)
- Sequential: 21 → 13 files
- 58 duplicate tests removed, 0 coverage lost

## Formalize storage interfaces

### User-scoped storage interface (Group B)
- New `UserStorage` interface with `validateUserStorage()` in `storage/src/interfaces/`
- Validates all BaseStorage subclasses: Accesses, Profile, FollowedSlices, Streams, Webhooks
- Added migration methods (`exportAll`, `importAll`, `clearAll`) to `BaseStorage`
- Conformance test suite covering full CRUD + migration lifecycle
- StorageLayer validates all user-scoped storages at construction time

### Global storage interfaces (Group C)
- **Sessions**: `validateSessions()` interface, migration methods (`exportAll`, `importAll`)
- **PasswordResetRequests**: `validatePasswordResetRequests()` interface, migration methods (`exportAll`, `importAll`)
- **Versions**: `validateVersions()` interface, migration methods (`exportAll`, `importAll`)
- Conformance test suites for all three
- StorageLayer validates all global storages at construction time

### Dual-engine storage interfaces

### UserAccountStorage Interface (Group D)
- New interface prototype + `createUserAccountStorage()` factory in `storage/src/interfaces/`
- Wrapped Mongo and SQLite implementations with factory
- Added standardized migration methods: `_exportAll`, `_importAll`, `_clearAll`
- Conformance test suite; existing unit test now delegates to it

### UsersLocalIndexDB Interface (Group E)
- New interface prototype + `validateUsersLocalIndexDB()` validation in `storage/src/interfaces/`
- Added migration methods (`exportAll`, `importAll`, `clearAll`) to Mongo and SQLite classes
- Validation called after construction in `usersLocalIndex.js`

### PlatformDB Interface (Group F)
- New interface prototype + `validatePlatformDB()` validation in `platform/src/interfaces/`
- Added migration methods (`exportAll`, `importAll`, `clearAll`) to Mongo and SQLite classes
- Validation called after construction in `getPlatformDB.js`

### EventFiles Interface (Group G)
- New interface prototype + `createEventFiles()` factory + `validateEventFiles()` in `storage/src/interfaces/`
- Validation called after construction in `getEventFiles.js`

### Series / InfluxDB interface (Group I)
- New `InfluxConnection` interface with `validateInfluxConnection()` in `business/src/interfaces/`
- Added migration methods (`exportDatabase`, `importDatabase`) to `InfluxConnection`
- Conformance test suite [IC01]-[IC09] covering full lifecycle
- Exported via `business.series.interfaces.InfluxConnection`

### Audit / UserSQLite interfaces (Group J)
- New `UserSQLiteStorage` interface with `validateUserSQLiteStorage()` in `storage/src/interfaces/`
- New `UserSQLiteDatabase` interface with `validateUserSQLiteDatabase()` in `storage/src/interfaces/`
- Added migration methods (`exportAllEvents`, `importAllEvents`) to `UserDatabase`
- Conformance test suite [SQ01]-[SQ16] covering Storage manager + Database contract
- Exported via `storage.interfaces.UserSQLiteStorage` and `storage.interfaces.UserSQLiteDatabase`

### Exports & Migration Scripts
- `storage/src/index.js` exports all interfaces under `interfaces` key
- Migration scripts (`switchSqliteMongo/`) simplified using standardized `exportAll`/`importAll`/`clearAll`

## Removed deprecated features from v1

### Trivial cleanup
- Removed commented debug code in `components/audit/src/Audit.js`
- Removed unused `factory.periodsOverlap` error and `ErrorIds.PeriodsOverlap`

### Stream ID prefix backward compatibility
- Removed `backwardCompatibility.systemStreams.prefix` config from all config files
- Removed `isStreamIdPrefixBackwardCompatibilityActive` variable and all guarded code in `events.js`, `streams.js`, `accesses.js`, `eventsGetUtils.js`
- Removed prefix conversion functions from `backwardCompatibility.js`
- Deleted `ChangeStreamIdPrefixStream.js`
- Removed `disableBackwardCompatibility` property and `disable-backward-compatibility-prefix` header from `MethodContext.js`
- Removed `PATTERN_C_BACKWARD_COMPAT` env var handling from test helpers
- Removed backward compatibility collision check in system streams config
- Removed prefix-related tests (BW08-BW16, SD02)

### Remove deprecated `/register/create-user` endpoint
- Removed deprecated `POST /register/create-user` route from `system.js`
- Removed backward-compatibility test `[ZG1L]`
- `passwordHash` parameter kept (still used by standard `POST /system/create-user`)

### Remove `streamId` (singular) backward compatibility
- Removed `streamId` property from event JSON schema (`event.js`)
- Changed schema validation from `anyOf` (streamId or streamIds) to `required: ['type', 'streamIds']`
- Simplified `normalizeStreamIdAndStreamIds` in `events.js` — removed `BOTH_STREAMID_STREAMIDS_ERROR` and all `event.streamId = event.streamIds[0]` assignments
- Deleted `SetSingleStreamIdStream.js` (no longer needed to add `streamId` to output)
- Removed `SetSingleStreamIdStream` pipe from `eventsGetUtils.js`
- Removed `event.streamId` assignment from `SetFileReadTokenStream.js`
- Updated tests across api-server and webhooks components

### Remove tags backward compatibility
- Deleted `backwardCompatibility.js`, `AddTagsStream.js`
- Removed `backwardCompatibility.tags` from all config files
- Removed all tag conversion logic from `events.js` (replaceTagsWithStreamIds, putOldTags, createStreamsForTagsIfNeeded, cleanupEventTags, migrateTagsToStreamQueries)
- Removed tag permission methods from `AccessLogic.js`
- Simplified permission checks: removed WithTags variants, callers use stream-only methods
- Removed `tags` from event schema and events.get query params
- Removed tag migration code from `1.7.0.js`
- Fixed `previews-server/event-previews.js` to use `canGetEventsOnStream` instead of removed `canGetEventsOnStreamAndWithTags`
- Deleted tag backward compatibility tests, updated all test files
- Removed `permissions-tags.test.js` from test lists

### Final cleanup
- Removed deprecated `/service/infos` route duplicate
- Cleaned stale deprecated JSDoc from Event typedef (removed streamId, tags)
- Fixed typo: `newSreamIds` → `newStreamIds` in events.js
- Fixed double `await` in repository.js
- Updated stale TODO comments about system.createUser
