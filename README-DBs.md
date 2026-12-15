# Pryv.io Databases

## v2 storage picture

Open Pryv.io v2 runs on two complementary engines for user-data storage:

- **PostgreSQL** — the default. Shared `user_id`-keyed tables. Cheap
  cross-user queries, single `pg_dump` artefact for backup. Deleted-user
  rows linger in historical backups (Art.17 erasure is application-level).
- **SQLite** — the alternative. Per-user files at
  `<userLocalDirectory>/<userId>/baseStorage-<version>.sqlite`. Deletion
  is `unlink(<userId>)`, per-user backups are trivial, clean GDPR
  Art.17 right-to-be-forgotten semantics. Best fit for low-volume /
  single-tenant deployments.

Both engines cover `baseStorage`, `dataStore`, `seriesStorage` (HF
time-series) and `auditStorage`. InfluxDB remains an optional
`seriesStorage` choice.

The **platform DB** is always [`rqlite`](https://rqlite.io/) (distributed
SQLite, embedded — `bin/master.js` spawns and supervises `rqlited`).
Multi-core clusters all share one logical platform DB via Raft.

Engine choice is per `storageType` in `config/default-config.yml`:

```yaml
storages:
  base:     { engine: postgresql }   # or sqlite
  data:     { engine: postgresql }   # or sqlite
  series:   { engine: postgresql }   # or sqlite, influxdb
  audit:    { engine: sqlite }       # or postgresql
  platform: { engine: rqlite }        # or postgresql (single-core dnsLess only)
  file:     { engine: filesystem }   # or s3
```

## List of storage used in Pryv.io

### User local directory

base code: [components/storage/src/userLocalDirectory.ts](components/storage/src/userLocalDirectory.ts)

Localization of user data on the host filesystem, usually under
`var-pryv/users/`. A directory path is constructed using the 3 last
characters of the userId and the userId itself.

Example with userId `c123456789abc`: `var-pryv/users/c/b/a/c123456789abc/`

In this directory, attachments and per-user SQLite databases (including
the SQLite engine's `baseStorage-<version>.sqlite` when SQLite is the
selected engine) are stored.

### User local index

base code: [components/storage/src/usersLocalIndex.ts](components/storage/src/usersLocalIndex.ts)

Per-server index mapping userId ↔ userName. Backed by a single SQLite
file at `var-pryv/user-index.db`. Could be extended in the future to
allow user aliases.

### User account storage

base code: [storages/engines/postgresql/src/userAccountStorage.ts](storages/engines/postgresql/src/userAccountStorage.ts) and [storages/engines/sqlite/src/userAccountStorage.ts](storages/engines/sqlite/src/userAccountStorage.ts)

Per-user password + password history, account fields and per-store
key-value data. PostgreSQL uses shared `user_id`-keyed tables
(`passwords`, `account_fields`, `store_key_values`); SQLite uses the
file `account-1.0.0.sqlite` inside the per-user local directory.

### Platform-wide shared storage

base code: [components/platform](components/platform)

Holds indexed and unique fields for users (emails, custom system-stream
data) plus the user→core mapping in multi-core deployments.

The platform DB defaults to rqlite (distributed SQLite) — the only
option for **multi-core** deployments. `bin/master.js` spawns and
supervises an embedded `rqlited` in single-core mode (one node) and in
multi-core mode (each core runs its own node, joined into one Raft
cluster via DNS discovery on `lsc.{dns.domain}`).

- Data lives in `var-pryv/rqlite-data/` (Raft log + SQLite snapshot)
- HTTP API: `http://localhost:4001` (default), listening on loopback only
  in every mode (peers use the Raft port). See
  `storages.engines.rqlite.httpBindAddr` in `config/default-config.yml`.
  Unauthenticated unless `storages.engines.rqlite.auth.password` is set
  (the same on every core): the core then sends HTTP basic credentials
  and the spawned `rqlited` requires them, `/readyz` excepted (installs
  created by `bin/init.js` set it). With credentials on, a manual `curl`
  to the port takes `-u pryv:<password>`.

**Single-core dnsLess deployments in full PG mode** may set
`storages.platform.engine: postgresql` instead: platform data lives in
a `platform_kv` table in the same PostgreSQL instance as user data, no
rqlited runs, and nothing platform-related touches the local disk (the
diskless shape — see INSTALL.md). `bin/migrate-platform.js` moves
platform data between the two engines in either direction.

### Events, Streams & Attachments storage

base code:  [storages/engines/postgresql/src/dataStore](storages/engines/postgresql/src/dataStore) and [storages/engines/sqlite/src/dataStore](storages/engines/sqlite/src/dataStore)

Main storage for `events`, `streams` & `attachments`. Implementations
follow the modular API of the
[datastore](https://github.com/pryv/pryv-datastore) abstraction.

- **PostgreSQL** — shared `pryv-node` database, tables keyed by
  `user_id`.
- **SQLite** — per-user file
  `<userLocalDirectory>/<userId>/baseStorage-<version>.sqlite`. One
  table per collection inside the file; minimal schema (id / headId
  / deleted as columns + JSON `data` column for the rest).
- Attachments are independent of the dataStore choice: local disk via
  the `filesystem` fileStorage engine (default), or an S3-compatible
  object store via the `s3` engine (`storages.file.engine: s3` +
  `storages.engines.s3.{endpoint,region,bucket,…}`).

### Profile, Accesses & Webhooks storage

base code:  [storages/engines/postgresql/src/user](storages/engines/postgresql/src/user) and [storages/engines/sqlite/src/userBaseStorage](storages/engines/sqlite/src/userBaseStorage)

Per-user `profile`, `accesses`, `webhooks`, `streams` (legacy), plus
shared `sessions` and `passwordResetRequests` collections. Both engines
implement the full surface; the PG version uses shared tables with
`user_id` columns, SQLite uses per-user files (alongside the dataStore
SQLite file).

### High-frequency series storage

base code: [storages/engines/postgresql/src/pg_connection.ts](storages/engines/postgresql/src/pg_connection.ts), [storages/engines/sqlite/src/seriesStorage](storages/engines/sqlite/src/seriesStorage) and [storages/engines/influxdb](storages/engines/influxdb)

Engine choices for `seriesStorage`:

- **PostgreSQL** (default) — same backend as baseStorage; HF points
  stored in a separate table family.
- **SQLite**: per-user file
  `<userLocalDirectory>/<userId>/series-<version>.sqlite`, so a
  SQLite deployment needs no other database for HF series and user
  deletion stays a file removal.
- **InfluxDB** 1.x — kept as alternative for high-throughput HF
  workloads.

### Audit storage

base code: [storages/engines/sqlite/src/userSQLite](storages/engines/sqlite/src/userSQLite) and [storages/engines/postgresql/src/AuditStoragePG.ts](storages/engines/postgresql/src/AuditStoragePG.ts)

Per-user audit trail. SQLite is the default (per-user file via the
`userSQLite/Storage` abstraction). PostgreSQL is supported as an
alternative for deployments standardising on a single relational
backend.

Each trail is hash-chained for tamper evidence (`audit.chain.active`): the
chain rows live in tables beside the records (`audit_chain`,
`audit_chain_head`, `audit_checkpoints`, in each SQLite audit file or in the
PostgreSQL database), are not part of backups, and are verified offline with
`node bin/audit-chain.js verify`. See [docs/audit-chain.md](docs/audit-chain.md),
also for what a restore records in `account.restored`.

### Managed store storage

base code: [storages/engines/postgresql/src/dataStore/managedDataStorePG.ts](storages/engines/postgresql/src/dataStore/managedDataStorePG.ts) and [storages/engines/sqlite/src/dataStore/managedDataStoreSQLite.ts](storages/engines/sqlite/src/dataStore/managedDataStoreSQLite.ts), contract in [storages/interfaces/managedStorage/ManagedStorage.ts](storages/interfaces/managedStorage/ManagedStorage.ts)

The managed store (`:_managed:` streams, storage type `managedStorage`) holds,
per account, streams and events the platform owner controls. It is used only
when `managedStorage.active` is true. Its data lives apart from the account's
own data: an account erasure does not reach it (the platform keeps it until it
purges it), and it is backed up and restored on its own. The engine is
`storages.managed.engine`, the base engine by default.

- **PostgreSQL**: tables `managed_streams`, `managed_events`,
  `managed_event_streams` (same columns as `streams`, `events`,
  `event_streams`), `managed_retained` (one retention record per erased
  account) and `managed_meta` (the id of the core the tables belong to, written
  at the first boot; another core refuses to mount them). They are in the
  engine database, or in another database with a
  pool of its own when `storages.managed.postgresql` is set (the keys of
  `storages.engines.postgresql`, the ones not given taken from there). The
  users-index guard is not installed on them: rows of an erased account are
  expected there. Created at boot when the store is active.
- **SQLite**: one file per account,
  `<storages.managed.sqlite.path>/<userId>/managed-<version>.sqlite`
  (tables `events` and `streams`), with `retained.json` beside it once the
  account is erased, and `.core-id` at the root (the id of the core the root
  belongs to, written at the first boot; another core refuses to mount it).
  Default root `var-pryv/managed-users`; the boot refuses a root inside the
  users directory, or containing it.

Native backup and restore of this store alone:

```bash
# PostgreSQL, store in the engine database (restore: into a database
# where these tables are absent or empty)
pg_dump -t 'managed_*' -Fc pryv-node > managed.dump
pg_restore -d pryv-node managed.dump
# SQLite: copy the root directory while the cores are stopped (or with
# `sqlite3 <file> ".backup <copy>"` per file while running)
cp -a var-pryv/managed-users /backup/managed-users
```

`bin/backup.js` carries it too, engine-agnostic (a PostgreSQL backup restores
into SQLite and back):
- per account, `users/<id>/managed-streams.*` and `users/<id>/managed-events/`
  (every row: trashed, deleted, deletion records), written only for an account
  holding managed data and restored with the account. An incremental run
  writes the rows changed since the previous run, as for the account's own
  data;
- per core (a backup of the whole core, not `--user`), `managed-retained/`:
  `records.*` (every retention record) and `users/<id>/` (the data of each
  record). An incremental run writes every record and the data of the records
  written since the previous whole-core run (`retainedAt`, which the storage
  stamps on each record). The restore puts them back without touching the
  users index and never creates an account; an account the restore refuses
  (erased after the backup) has its retained data restored all the same. An id
  that is an account of the core is skipped, and so is an id the core already
  holds managed data for, unless `--overwrite`.

Data the core retains under a retention record is never cleared by a restore:
an account restored over it (`--restore-erased`) keeps it and the backup's
managed data for that account is not restored (said in the log). A core whose
managed store is not active refuses a backup holding managed data
(`--skip-managed` restores without it). Platform accesses (the accesses of the
managed store) are rows of the account's accesses and travel with them, their
`clientData.managedStorage` marker included.
