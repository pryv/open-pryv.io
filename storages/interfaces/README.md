# Storage interface versions

Each storage type has one integer interface version, in [`versions.ts`](versions.ts). An engine declares the
version it implements per storage type in its `manifest.json` (`interfaceVersions`); a type without a declared
version counts as 1. The server refuses to start when a discovered engine's version differs from its own, lower or
higher, with a message naming the engine, the storage type and both versions.

## When to bump

**Bump the version (+1) when an engine that was correct before the change can be wrong after it:** a new required
export or method, a removed or renamed one, a changed argument list or return shape, a changed meaning (ordering,
atomicity, error contract) of an existing method, a new required internal or a changed call order at init.

**Do not bump** for an optional method the host feature-detects (`typeof x === 'function'`, as for
`reconcileContentIndexes`), a new optional argument with the previous behaviour as default, documentation, or types
that only tighten what the in-tree engines already return.

A bump is one commit that changes `versions.ts`, the manifest of every in-tree engine implementing that type, the
contract pins (next section), the history table below and the changelog. Versions are per storage type: a change to `platformStorage` does not touch
`baseStorage` engines. An engine maintained elsewhere ships a release declaring the new version.

## Contract pins

[`../test/interface-method-pins.test.js`](../test/interface-method-pins.test.js) holds, per storage type, the
version from `versions.ts`, the engine module's required exports (`REQUIRED_EXPORTS` in `../pluginLoader.ts`) and
the required methods of each interface object, read from its validator (`validatePlatformDB`, `validateUserStorage`,
...). The test fails when any of them moves without the table: decide whether the change breaks engines (bump the
version if so), then update the table and the history below in the same commit. Two types have no validator list:
`UserAccountStorage` has none, so its prototype object's own methods are pinned instead; `dataStore` pins the
engine export only, as the DataStore object is defined and versioned by the `@pryv/datastore` SDK. Optional methods
the host feature-detects are in no validator list and need no table change.

## History

| Storage type | Version | Since | What changed |
|---|---|---|---|
| `baseStorage` | 1 | the release introducing interface versions | initial |
| `baseStorage` | 2 | the release storing access tokens at rest | accesses and sessions store a keyed hash plus an encrypted copy through the injected `tokenProtection` (init option), conditions on `token` and session ids go through the hash; new required export `getTokensAtRest()` (probe, protect, status, unprotect, rekey) |
| `baseStorage` | 3 | the release introducing the account limits | new required method `fieldSizes` on every `UserStorage` collection, new required methods `countHeld`, `permissionCounts` and `updateVersioned` (history row and head in one transaction, at a given serial) on the accesses collection (`AccessesStorage`); conformance `[US15]`, `[ASC1]` to `[ASC9]` |
| `baseStorage` | 4 | the release aligning the storage engines on one restore contract | restore imports refuse a conflicting row: `importAll` / `insertMany` of the user collections (accesses with their token and name checks), the account data `_importAll` and the users index `importAll` error on a row already stored or repeated, the whole batch in one transaction; the users index is 1:1 (a user id under one username); `compareAndSetJson` counts an absent or null top-level field as an empty object; conformance `[USIM1]`, `[USIM2]`, `[ASIM1]` to `[ASIM3]`, `[UAIM1]`, `[USCS1]` to `[USCS3]` |
| `baseStorage` | 5 | the release moving the account-transfer identities to a key of their own | new required method `rewriteAccountFieldValue(userId, field, expected, next)` on the account data (`UserAccountStorage`): replaces the current value of a field in place only while it is still `expected` (same time and author, no new version), answers whether it did; conformance `[KRES1]`. Optional since the background passes read in batches (no bump): `getAccountFieldForUsers(userIds, field)` on the account data and `getAllForUsers(userIds)` on its key-value stores (without them the auto-deletion sweep reads account by account); conformance `[UABR1]` to `[UABR3]` |
| `dataStore` | 1 | the release introducing interface versions | initial. Optional since the account limits, on the local store's DataStore object: `getLocalUsage` and `countLocalEvents` (without them the server refuses to start with `limits.account.maxEvents` or `maxAttachmentBytes` set, and runs as before without) and `getLocalSizes` (without it `bin/admin.js limits report` lists the accounts as not readable). Optional since the background passes read in batches: `listUsersWithLapsedEvents(userIds, type, now)` (without it the scrub of expired shared secrets reads every account) |
| `platformStorage` | 1 | the release introducing interface versions | initial |
| `platformStorage` | 2 | the release introducing platform setup and administrators | two new required `PlatformDB` methods: `setPlatformKvIfAbsent` (atomic insert-if-absent) and `replacePlatformKvIfValue` (atomic compare-and-set, or delete); conformance `[PLKV13]`, `[PLKV14]` |
| `platformStorage` | 3 | the release serialising the changes of an account's primary email | two new required `PlatformDB` methods: `deleteAccessStateIfValue` and `extendAccessStateIfValue` (atomic, on an access-state entry whose value names its holder); conformance `[AS19]`, `[AS20]` |
| `seriesStorage` | 1 | the release introducing interface versions | initial |
| `seriesStorage` | 2 | the release aligning the storage engines on one restore contract | `renameDatabase` keeps the target's point on a clash and creates nothing for an absent or empty source; shared conformance [`seriesStorage/conformance`](seriesStorage/conformance/SeriesConnection.test.js) `[SCRN1]` to `[SCRN3]` |
| `fileStorage` | 1 | the release introducing interface versions | initial |
| `fileStorage` | 2 | the release aligning the storage engines on one restore contract | `saveAttachmentFromStream` runs the host's erased-account check first (`userLocalDirectory.refuseErasedAccount`, a new required internal of every file engine) |
| `auditStorage` | 1 | the release introducing interface versions | initial |
| `auditStorage` | 2 | the release aligning the storage engines on one restore contract | `getEventDeletionsStreamed` leaves the contract; `countEvents` counts every row, `getOneEvent` answers the head row only, `updateEvent` answers null when no row has the id, `deleteEvents` answers `{ changes }`, a stream item holding both `any` and `not` is an error; conformance `[AUDP1]` to `[AUDP5]` |
| `managedStorage` | 1 | the release introducing the managed store | initial: export `createManagedDataStore(options)`, a `@pryv/datastore` DataStore plus the `ManagedStorage` methods (see [`managedStorage/ManagedStorage.ts`](managedStorage/ManagedStorage.ts)); conformance `[MGE*]` |


# License

[BSD-3-Clause](https://github.com/pryv/open-pryv.io/blob/master/LICENSE)
