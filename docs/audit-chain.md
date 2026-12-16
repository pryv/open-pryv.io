# The audit chain: tamper evidence for the audit log

The audit chain links every stored audit record to the record before it with a SHA-256 hash, so that a
change made to the stored records afterwards can be found offline. Optional signed checkpoints and an
optional copy of them kept outside the store (the anchor) make a rewrite of the chain itself detectable.
This page is for the operator who runs a core and for the auditor who checks its audit log.

- [How it works](#how-it-works)
- [What the chain proves, and what it does not](#what-the-chain-proves-and-what-it-does-not)
- [Configuration](#configuration)
- [Key custody and rotation](#key-custody-and-rotation)
- [The anchor](#the-anchor)
- [Idle trails: the `checkpoint` command](#idle-trails-the-checkpoint-command)
- [The auditor's runbook: `verify`](#the-auditors-runbook-verify)
- [Findings](#findings)
- [Findings that are permanent and explained once](#findings-that-are-permanent-and-explained-once)
- [Upgrading, rolling back, turning the chain off](#upgrading-rolling-back-turning-the-chain-off)
- [Retention with the chain](#retention-with-the-chain): what every cut does, the platform trail, the accounts'
  trails, verifying a cut account trail, SQLite disk space
- [Backup and restore](#backup-and-restore)

## How it works

Each account's audit trail, and the platform trail of each core (the records without an account of the core), is a
chain. When a record is stored, the same transaction reads the head of its trail, computes the next position
(`seq`, from 1), hashes every stored field of the record together with the position, its origin and the hash of
the record before it, and writes the record, its chain row and the new head. The first chained record of a trail
starts from a genesis hash that binds the trail's id, the number of records the trail already held, and the
time the chain started. The chain rows live in tables beside the records (`audit_chain`, `audit_chain_head`,
`audit_checkpoints`); the records themselves and the audit read API (`:_audit:` streams) are unchanged.

Origins of a chained record: `live` (written by the server), `restore` (imported by a restore), `restart` (the
chain could not continue and was restarted at that position).

A signed checkpoint is the head of a trail (`seq` and row hash) signed with the core's Ed25519 key. With a key
configured, the server writes one after a chained write once 1000 records were chained since the last
checkpoint, or one hour passed with a record chained since then. Each signed checkpoint can also be copied to an
anchor: a file and/or a command of your choice.

`bin/audit-chain.js verify` reads the store, opened read-only, and checks every record against its hash, every
link, the head, every stored checkpoint (and its signature, with the public keys given), every anchor line given,
and lists the records outside the chain.

## What the chain proves, and what it does not

**What it finds:**

- An edit, a deletion, an insertion, a reordering or a hiding (`deleted`, `headId`, `trashed`) of stored records
  made by anyone who does not also recompute the chain after it: the verifier names the class and the position.
  This covers SQL run on the audit tables, a bug, or a restore gone wrong.
- A rewrite of the chain itself (records changed and every hash after them recomputed) below a signed checkpoint,
  by someone who does not hold the checkpoint key: the stored checkpoint no longer matches the chain
  (`checkpoint-mismatch`), and a forged signature does not verify (`checkpoint-bad-signature`).
- A rewrite that also removed or replaced the stored checkpoints, and a cut of the most recent records: only
  against the anchor copy (`verify --anchors`), when that copy is out of the attacker's reach.
- Records of one account's trail grafted into another: the genesis and the checkpoint signatures are bound to the
  trail's id.

**What it does not find (the limits):**

- **No secret enters a hash.** Whoever can write the store can recompute the whole chain from any position to the
  head, remove the last records and move the head back, rebuild a trail with a new genesis, or drop the chain's
  tables (the trail then reads `no-chain`, a warning). Without checkpoints, `verify` proves only that no change
  was made that did not also rewrite everything after it.
- **Signed checkpoints without the anchor copy.** `verify --pubkey` passing does not exclude a rewrite that also
  deleted or replaced the stored checkpoints: such a rewrite gives warnings at most (`no-checkpoint`,
  `tail-unsigned`), and nothing at all once the server has signed the rewritten chain again within the checkpoint
  period. A checkpoint "signed" by an invented key id reads `unknown-key` (a warning). Only `--anchors` finds
  these.
- **The anchor is optional, and the second layer is only as strong as where its copy lives.** A copy on the same
  volume, or writable by the same administrator, protects nothing against that administrator. Keep it on another
  host or a write-once store (see [The anchor](#the-anchor)).
- **Someone holding both the store and the checkpoint key** can rewrite and re-sign; only an anchor copy out of
  their reach shows it.
- **The most recent records**, since the last signed checkpoint (at most 1000 records or one hour while the trail
  is written to; an idle trail's tail stays unsigned until its next record or the next `checkpoint` run), are
  protected by the hash chain only.
- **Records written before the chain started** for a trail (history before the upgrade) are counted, not
  protected: the genesis records how many there were, so one more than counted is found (`unchained-row`), but
  one fewer is not (the report only shows a lower count of rows before the chain), nor one removed and one
  inserted.
- **What a retention removed** is gone: a prune anchor proves that the range verified when it was cut and how many
  records went, not what they said. Without the public keys (`--pubkey`), a deletion of an account's oldest records
  dressed as a cut reads as a warning only. See [Retention with the chain](#retention-with-the-chain).
- **Records suppressed before they are written** (a patched server, a process that does not chain) are outside
  what the chain can show, except as records outside the chain when they do get stored.
- **Clocks are not checked.** A record's `time` is data like any other field; the chain's order is carried by the
  links. The verifier makes no check of record times along the chain.
- **A whole trail removed with its chain and its checkpoints** leaves nothing in the store for `verify` to read.
  Only the anchor copy keeps a trace of it: with `--anchors` on the whole store, its lines read as the
  `anchored-trail-absent` warning, which the operator matches with the erasure ledger (an erased account); a trail
  that is absent with no erasure recorded is an incident. Without an anchor copy nothing shows it.

## Configuration

All keys are under `audit.chain`, in the configuration files only: the platform-configuration API
(`/system/admin/platform-config`) cannot change any of them, so that an administration session cannot
weaken the evidence of its own acts.

| Key | Scope | Default | Meaning |
|---|---|---|---|
| `audit.chain.active` | platform-wide | `true` | chain every stored audit record |
| `audit.chain.checkpoint.everyRows` | platform-wide | `1000` | a checkpoint after this many chained records of a trail (1 to 100 000 000) |
| `audit.chain.checkpoint.everySeconds` | platform-wide | `3600` | or after this many seconds with a record chained since the last one (1 to 31 622 400) |
| `audit.chain.checkpoint.privateKeyFile` | per core | `null` | the Ed25519 private key (PEM); `null`: the chain runs hash-only, no checkpoint is signed |
| `audit.chain.checkpoint.keyId` | per core | `null` | when set, the key id the key file must have (`sha256:<hex>`): the boot refuses another key |
| `audit.chain.checkpoint.anchorFile` | per core | `null` | a file each signed checkpoint is appended to (one JSON line) |
| `audit.chain.checkpoint.anchorCommand` | per core | `null` | a command each signed checkpoint is written to (standard input), as a list: program, then arguments; no shell |

"Platform-wide" keys must be the same on every core of a platform, so that one statement of what the chain proves
holds for the whole platform. "Per core" keys are paths, a key and a command of each host: each core may sign with
its own key (the verifier takes several public keys).

The boot and `bin/check-config.js` check these keys: the periods in range; the key file readable and an Ed25519
private key (its content is never printed); `keyId` equal to the key's id; `keyId`, `anchorFile` or
`anchorCommand` without a key file refused (only signed checkpoints are anchored); a warning when the key file can
be read or written by other users than its owner, or sits in a directory others can write, and when the directory
of `anchorFile` does not exist.

The boot logs one line:

- `Audit chain: on, hash-only (no checkpoint key)`
- `Audit chain: on, checkpoints signed by sha256:<hex>`
- `Audit chain: off`

**A failure of the chain never loses a record and never fails a call.** When the chain step fails (the trail's lock
not obtained in time, 5 seconds per record on PostgreSQL, queue wait included; a damaged or missing chain table;
on PostgreSQL a trail's queue of 1000 waiting writes full in one process), the record is written once outside the
chain, and an ERROR is logged (at most once a minute, with the count since the process started); the verifier
then reports that record (`unchained-row`). When the head of a
trail is missing while chain rows exist, or the next position is already taken, the server writes a `restart`
row and goes on; the verifier reports it (`restart`). The trail chains again by itself from the next record.

**Cost**, measured on a laptop (PostgreSQL and SQLite on the same machine): about 200 bytes of storage per audit
record; about 0.4 to 0.5 ms more per stored record on PostgreSQL (a short transaction in place of one statement),
about 0.05 ms on SQLite; a signed checkpoint, when one is due, about 0.4 ms on PostgreSQL (one Ed25519 signature
takes about 0.02 ms), which at 1000 records per checkpoint is under a microsecond per record on average; the first
chained write of a trail of 200 000 earlier records, about 19 ms on PostgreSQL and 0.5 ms on SQLite (it counts
them).

## Key custody and rotation

```
node bin/audit-chain.js keygen --out /etc/pryv/audit-chain-key.pem
```

writes a new Ed25519 private key (mode 600; an existing file is never replaced), prints its public key on
standard output and its key id on standard error.

- Keep the key file **off the database volume**, readable by the core's OS user only, in a directory only that
  user can write (the boot warns otherwise: whoever can replace the file signs with a key no auditor knows).
- Set `audit.chain.checkpoint.keyId` to the printed key id (recommended): the core then refuses to start with any
  other key file.
- The key file is not derived from any other secret of the core and is not in backups: keep a copy where you
  keep your other keys if you want to go on signing with it after a host is lost (a lost key is not a lost
  chain: the next key simply signs from then on).
- **Rotation:** write a new key, point `privateKeyFile` (and `keyId`) at it, restart. Checkpoints already stored
  keep the old key's signature.
- **Give the auditor every public key the core ever signed with**, the old ones included. A verifier given only
  the new key does not count the old checkpoints as signed (`unknown-key`), and on a trail cut by a retention (the
  platform trail's or the accounts') a prune anchor signed by a key not given is not a starting point: the report
  says `a prune anchor at seq N is not signed by a key given: give every public key the core signed with` before a
  `seq-gap` it would otherwise read as a deletion.
- **The auditor needs the public keys only, never a private key.** `verify --pubkey` accepts a private key file
  too, but uses its public half only.

## The anchor

The anchor is a copy of each signed checkpoint kept outside the store: one JSON line per checkpoint,

```
{"v":1,"userId":"...","seq":1234,"rowHash":"<64 hex>","timeMs":1765000000000,"reason":"periodic","keyId":"sha256:<hex>","signature":"<base64>"}
```

appended to `anchorFile` (one write per line, in append mode) and/or written to the standard input of
`anchorCommand` (the command is run once per line). `reason` is `periodic`, `manual` (the `checkpoint` command),
`restore` or `prune`. Read the lines as JSON; do not rely on the order of the keys.

- **It never blocks or fails a write.** Lines wait in a queue of at most 1000 per destination; one command runs at
  a time and is killed after 10 seconds; a failed line, or one dropped because the queue is full, is counted and
  logged as an ERROR (at most once a minute).
- **The copy can therefore have holes**: after the anchor was unreachable, run
  `node bin/audit-chain.js checkpoint --reanchor` (below), which sends every signed checkpoint stored for the
  trails again. The copy then holds duplicates, which `verify` accepts.
- **A restore of many accounts with a slow command** may fill the queue (one `restore` checkpoint per account):
  the dropped lines are counted, `bin/backup.js --restore` waits for the anchor before it exits and prints
  `WARNING: N audit checkpoint anchor line(s) could not be written ...`; the remedy is the same `--reanchor` run.
- **Never edit the anchors file.** A line that does not match is a finding (`anchor-mismatch`), not something to
  correct.
- **The command:** give the program as an absolute path (it is otherwise looked up in the server's `PATH`). It is
  started without a shell, with the server's whole environment, and its output is discarded. It must take its
  credentials from its own environment or files, **never from its arguments**: the arguments sit in the
  configuration file. It must exit 0 once the line is stored; any other exit counts as a failure.

### Recipe: S3 Object Lock through the command

A bucket created with Object Lock in compliance mode keeps each object for a retention period during which nobody,
the account owner included, can delete or overwrite it. One object per line:

```sh
#!/bin/sh
# /usr/local/bin/pryv-audit-anchor: one anchor line on stdin, stored as one locked object.
set -eu
line=$(cat)
key="audit-anchors/$(date -u +%Y/%m/%d)/$(printf '%s' "$line" | sha256sum | cut -c1-64).json"
until=$(date -u -d '+7 years' +%Y-%m-%dT%H:%M:%SZ)
printf '%s\n' "$line" > /tmp/pryv-anchor.$$
aws s3api put-object --bucket my-audit-anchors --key "$key" --body /tmp/pryv-anchor.$$ \
  --object-lock-mode COMPLIANCE --object-lock-retain-until-date "$until" > /dev/null
rm -f /tmp/pryv-anchor.$$
```

```yaml
audit:
  chain:
    checkpoint:
      privateKeyFile: /etc/pryv/audit-chain-key.pem
      keyId: sha256:<hex printed by keygen>
      anchorCommand: ['/usr/local/bin/pryv-audit-anchor']
```

The script's AWS credentials come from the server user's own profile or environment (an IAM role of the host is
best), with `s3:PutObject` on that bucket and nothing else: no delete, no change of the bucket's lock settings.
Choose the retention with your obligations (six years for HIPAA). To verify, concatenate the objects into one file
of lines (`aws s3 cp --recursive`, then `cat`) and give it to `verify --anchors`.

## Idle trails: the `checkpoint` command

The server signs a trail only when a record is written to it, so the most recent records of a trail nobody writes
to stay unsigned. `checkpoint` signs the head of every trail that has records chained since its last checkpoint
(reason `manual`) and anchors it as the server does. Run it from cron, as the server's OS user, for example every
hour:

```
0 * * * * docker exec --user node <container> node bin/audit-chain.js checkpoint
```

(on a native install: `cd <install dir> && node bin/audit-chain.js checkpoint --config <your config file>`, as the
server's user). It opens the whole storage layer as `bin/admin.js` does, so it needs the core's configuration and
its platform store; with SQLite it refuses a trail file that belongs to another OS user rather than leave files
the server cannot write. `--user <id>` (repeatable) signs some trails only; `--reanchor` also sends every signed
checkpoint stored for those trails to the anchor again. Exit 0: done; 1: a trail could not be signed or an anchor
line failed; 2: the run could not start (no key configured, a bad configuration, an unknown trail).

## The auditor's runbook: `verify`

```
node bin/audit-chain.js verify --config verify.yml \
  --pubkey core-key-2026.pub --pubkey core-key-2027.pub \
  --anchors anchors.jsonl --chain-since 2026-12-20T00:00:00Z --json > report.json
```

1. **Work on a copy.** `verify` opens the store read-only and creates or changes nothing (no table, no migration,
   no scrub); the report says so (`store opened read-only: nothing created or changed`, json `readOnly: true`).
   Even so, verify a copy, not the production store.
   - **SQLite:** copy the audit files (each with its `-wal` and `-shm` files when they exist), or take
     `sqlite3 <file> ".backup <copy>"` per file. A copy in a writable directory verifies; SQLite may leave empty
     `-wal` / `-shm` files next to a file there. A cleanly closed file in a read-only directory cannot be opened
     read-only by SQLite: that trail is reported `store-unreadable` (exit 2) with the remedy, verify a copy in a
     writable scratch directory.
   - **PostgreSQL:** a database role holding `SELECT` on `audit_events`, `audit_chain`, `audit_chain_head` and
     `audit_checkpoints` (plus `CONNECT` and `USAGE` on the schema) is enough; use one. Each trail is read inside
     one `REPEATABLE READ READ ONLY` transaction, in pages: a snapshot is held for the whole verification of a
     trail. `verify` sets no statement timeout of its own: the role's or the server's applies, so a large trail
     needs a timeout that allows its pages to be read.
2. **The configuration** names only the audit storage, e.g.
   `{"storages": {"audit": {"engine": "sqlite"}, "engines": {"sqlite": {"path": "/scratch/users"}}}}` (JSON is
   YAML), or the PostgreSQL connection settings under `storages.engines.postgresql`. The trails are read from the
   store itself: no users index and no platform store are needed.
3. **Options:**
   - `--user <id>` (repeatable): these trails only (the platform trail is `platform-trail`); an id the store does
     not hold is exit 2.
   - `--pubkey <file>` (repeatable): every public key the core signed with.
   - `--anchors <file>`: the anchor copy. It is read line by line; with `--user` only the lines of those trails are
     kept, else every line, so memory grows with the lines kept: verify a very large copy per `--user`, or split it
     by period. A line that is not an anchor line (a truncated last line included) refuses the run (exit 2).
   - `--chain-since <time>`: the time (with its zone, `Z` or an offset) from which every process of the platform
     chained, i.e. the upgrade of the platform to a release with the chain on. Any record outside the chain with
     a later time, or with no time, is then a failure, also in a trail that has no chain at all. **Its limit:** it
     reads the record's own `time`, which whoever can write the store chooses; it finds the records of a process
     that did not chain, not a record inserted with an earlier time into a trail that has no chain.
   - `--no-account-cuts`: for a platform whose policy is to keep the accounts' trails (no
     `audit.accountTrails.retentionDays` on any core, ever): a prune anchor stored on an account's trail is a
     failure (`unexpected-cut`, one per trail) and that trail is verified from seq 1. The platform trail is not
     concerned. See [Verifying a cut account trail](#verifying-a-cut-account-trail).
   - `--json`: the report as JSON on standard output (text otherwise).
4. **Read the result.**
   - Exit 0: nothing failed; 1: a failure was found (even if another trail could not be read); 2: nothing failed
     but the run is incomplete (a trail unreadable), or it could not run.
   - `result: PASS`: at least one chained trail was verified and none failed (the line says how many trails were not
     chained beside it); `FAIL`; `INCOMPLETE`; `NOTHING VERIFIED`: no trail is chained (exit 0, never a pass).
   - Per trail: `PASS` or `FAIL` with its counts, or `NOT CHAINED: n rows, none protected` (a trail with no chain:
     never called verified), or `COULD NOT BE READ`.
   - Information lines: the rows before the chain (counted), the restored rows and where they are
     (`restore rows: N in K range(s) (seqs a-b, ...)`; the json `restoreRanges` lists each run of consecutive
     `restore` seqs with the id and time of its first and last record, at most 1000 runs, then
     `restoreRangesTruncated`), the checkpoints stored and how many signatures were verified, the anchor lines
     checked, and on a trail cut by a retention the prune anchor the walk started from (`verified from the prune
     anchor at seq N (the records before it were removed by the retention)`). The summary adds `trails verified from
     a prune anchor: K (signed by a key given: a, unsigned or unknown key: b)` when there is one (json `cutTrails`).
     Information changes no result.
   - Output is bounded: lists of ids are capped at 1000 per finding (the counts stay exact), and findings of one
     class in one trail at 1000 (then one line `... and K more of this class`).

## Findings

**FAIL** (exit 1):

| Class | Meaning | What the operator does |
|---|---|---|
| `row-mismatch` | the stored record no longer hashes to its chain row: an edit | treat as an incident: the record at that seq was changed |
| `row-missing` | a chain row whose record is gone: a deletion | incident |
| `link-broken` | a row does not link to the one before it, or a seq repeated, out of order, below 1; with two rows at one seq, the one named is the one read second, not necessarily the one inserted | incident (rows inserted or reordered) |
| `seq-gap` | positions missing from the chain: records and chain rows deleted | incident; a removal made without a prune anchor (by hand, SQL, a script) is one too, see [retention](#retention-with-the-chain) |
| `genesis-mismatch` | the first row does not start from this trail's genesis: a rebuilt or grafted trail | incident |
| `genesis-unverifiable` | the chain's start values were lost with its head | permanent, see below |
| `head-mismatch` | the head does not match the last row, or a head without chain rows | incident (a tail cut, the head moved) |
| `restart` | the chain was restarted at that seq | permanent, see below |
| `unchained-row` | records outside the chain that cannot be excused: written after the chain started (or after `--chain-since`), more records before the chain than the genesis counted, all of them when the start is unknown, or records reached by neither read | find which process wrote them (an older image, the chain switched off, chain trouble in the log); explain or treat as an incident |
| `checkpoint-mismatch` | a stored checkpoint does not name the chain's row at its seq: the chain was rewritten after it was signed | incident |
| `checkpoint-bad-signature` | a checkpoint's signature does not verify with the key it names | incident |
| `anchor-mismatch` | an anchor line has no matching chain row or stored checkpoint | incident, unless explained (an overwrite restore, see below) |
| `unexpected-cut` | (with `--no-account-cuts` only) a prune anchor stored on an account's trail, on a platform whose policy is to keep them | incident, or a retention set on a core against the stated policy |

**WARN** (exit 0):

| Class | Meaning |
|---|---|
| `no-chain` | the trail has no chain (tables absent or empty): written before the upgrade or with the chain off; also what dropping the tables gives |
| `row-hidden` | a chained record carries `deleted`, `headId` or `trashed`: hidden from the read API (no product path sets them) |
| `unsigned-cut` | a prune anchor written without a key (hash-only). On an account's trail: a cut nobody signed; every cut of a core without a checkpoint key reads so, and so does a deletion made to look like a cut; it proves neither (see [Verifying a cut account trail](#verifying-a-cut-account-trail)) |
| `unsigned-checkpoint` | an unsigned checkpoint (a `restore` checkpoint of a hash-only core) |
| `unknown-key` | signed checkpoints whose key was not given |
| `no-checkpoint` | (with `--pubkey`) no checkpoint of the trail signed by a key given |
| `tail-unsigned` | (with `--pubkey`) records after the last signed checkpoint |
| `below-cut` | chain rows left at or below a trail's prune anchor: the rest of an interrupted removal |
| `anchored-trail-absent` | anchor lines of a trail the store no longer holds (only when the whole store is verified): an erased account; match it with the erasure ledger |

**ERROR:** `store-unreadable`, a trail that could not be opened read-only or read to its end (exit 2 unless a
failure was found elsewhere).

## Findings that are permanent and explained once

Nothing repairs these; the operator explains each once, in writing, to whoever audits:

- **`restart`**: the head of a trail was lost (then `genesis-unverifiable` too, and every record outside the chain
  is `unchained-row`: none can be shown to predate the chain), or its next position was taken. A signed checkpoint
  taken before the restart still proves the records up to its seq.
- **`genesis-unverifiable`**: as above; the chain's start values went with the head.
- **A trail whose chained records were removed without a prune anchor** (by hand, by SQL, by a script calling the
  audit storage's removal methods, or on the platform trail by a build that predates prune anchors; no release
  does this): `seq-gap` for good, since nothing vouches for the cut. Records removed before the trail was chained
  are not this case: they predate the chain. On an account's trail the retention never cuts such a trail again
  (see [The accounts' trails](#the-accounts-trails)).
- **A prune anchor no key vouches for** (`seq-gap` with keys given, "rests on a prune anchor no key given vouches
  for"): signing was turned on after hash-only prunes, or an old key is lost. Without keys it reads as the
  `unsigned-cut` / `unknown-key` warning.
- **The earlier anchor lines of a trail after an overwrite restore** (`anchor-mismatch`): see
  [Backup and restore](#backup-and-restore).

## Upgrading, rolling back, turning the chain off

- **Upgrade every process of a core together, and every core of a platform.** A process of an older image writes
  records outside the chain; once the trail has a chain, each of them is `unchained-row` (FAIL), never a pass.
- **Records written before the upgrade** are "before the chain": the first chained record of each trail counts
  them, `verify` reports them as information (`rows before the chain`) and fails nothing. Run the auditor's
  `--chain-since` with the time the last process of the platform was upgraded.
- **Rollback to a release without the chain:** its records are outside the chain; after upgrading again they are
  `unchained-row` in every trail that was chained, and the chain continues from its head. **With a platform-trail
  retention set** (`audit.platformTrail.retentionDays`), such a release's retention pass removes records and leaves
  their chain rows (it does not know the chain's tables): after upgrading again, each is `row-missing` (FAIL) for
  good, and no later cut passes the first of them, so the retention stops there (the WARN of
  [Retention with the chain](#retention-with-the-chain)). Set `retentionDays` to
  `null` before rolling back, and set it again after the upgrade; if that was not done, explain the `row-missing`
  findings once, as a permanent finding.
- **Rollback to a release without the accounts' retention** (`audit.accountTrails.retentionDays`): such a
  release does not cut the accounts' trails, and its `verify` reads an account's trail cut by a later release as a
  `seq-gap` (it starts only the platform trail from a prune anchor). **Verify a store with the release that wrote
  it, or a newer one.**
- **Turning the chain off** (`audit.chain.active: false` in every process, then a restart): records are written
  without chain rows. In a trail that was chained, each record written while it was off is `unchained-row`; a
  trail never chained stays `no-chain` (a warning). Turned on again, the chain continues from its head; the
  records of the off period stay findings, to be explained. A retention does not cut a chained trail while the
  chain is off: the record of a cut would be written outside the chain, where it vouches for nothing, so nothing is
  removed (an ERROR, counted `not recorded`), and that record stays in the trail as one more `unchained-row` at each
  attempt. Set the retentions (`audit.platformTrail.retentionDays`, `audit.accountTrails.retentionDays`) to `null`
  while the chain is off (the boot and `bin/check-config.js` warn when `audit.accountTrails.retentionDays` is set
  with the chain off).

## Retention with the chain

Two retentions remove the oldest records of audit trails, each per core and in the configuration files only (never
through `/system/admin/platform-config`, so that an administration session cannot shorten the record of its own
acts), both `null` (kept) by default:

- `audit.platformTrail.retentionDays`, the platform trail (INSTALL.md, "Platform trail: retention and export");
- `audit.accountTrails.retentionDays`, the accounts' own trails (INSTALL.md, "Account trails: retention").

Both remove through the same code. With the chain, each removal leaves a prune anchor at its cut, from which
`verify` starts that trail's chain. There is no selective deletion of audit records: only an oldest prefix, behind
its anchor.

### What every cut does

Signed, the anchor vouches for the cut to whoever holds the core's public key; unsigned (hash-only) it does not
(`unsigned-cut`). In both cases, a rewrite of the removed range that also removed its stored checkpoints is found
only against the anchor copy (`anchor-mismatch` on the anchor lines below the cut whose stored checkpoint is gone):
the removal checks the range as the verifier would without `--anchors`, no more, so it signs over such a rewrite and
removes the evidence of it from the store.

- **The cut is a seq ceiling.** The records older than the retention are the candidates. From the previous anchor
  the chain is read in seq order as long as every chained record is old enough; the chained records up to there go,
  with the old records outside the chain. No chained record is ever kept below a cut. **A chained record leaves once
  every record chained before it, back to the previous cut, is older than the retention**: a record with an old time
  chained after a younger one waits until the cut reaches it.
- **What goes is checked before anything is signed.** Every record from the previous anchor up to the cut is
  checked against its hash and its link, and every stored checkpoint of the range. A record left at or below the
  previous anchor (the rest of a removal stopped before its end, or whatever someone who planted an anchor put
  there) goes too: it is checked against its own hash only, since nothing links it to what was removed before (the
  verifier reports such rows as `below-cut`, and with keys an anchor no key vouches for as a `seq-gap`). Then the
  removal writes a `prune` checkpoint at the cut (signed with the core's key, unsigned in hash-only mode:
  `unsigned-cut`), puts it in the record of the removal (`admin.platformTrail.pruned` in the platform trail,
  `account.auditPruned` in an account's trail, `result.anchor`), stores it, signs the head at once when it has a
  key, and only then removes. The verifier starts the trail's chain from the latest prune anchor (with keys given,
  the latest one they signed), and takes as the record of that anchor only a record of the trail's own kind.
- **A failure of that check removes nothing**: no record, no anchor, an ERROR naming the trail, the seq and the
  class of the first failure (for the accounts' trails refused for missing records, one line per pass, below). What
  the check does not cover, the links below the previous anchor and the anchor itself, stays the verifier's to
  report.
- **A record dated in the future**, or **a chain row whose record is gone**, holds the retention back from that seq
  (a future date passes with time; a missing record is a `row-missing` finding to deal with as an incident).
- The record's `anchor.from` says what the anchor vouches for below it: `genesis` or `prune-anchor` when the chain
  was whole, `gap` when it was not (on the platform trail: missing seqs, a `restart` inside the range, a genesis
  whose start values were lost, or a record of the previous anchor that could not be found among the records of
  removals). Anchors the removing process could not verify with its own key are listed in `anchor.unverified` (see
  the permanent findings).
- The records outside the chain older than the retention (the history before the upgrade, records of chain
  trouble) go with the cut; the record of an account trail's cut counts them (`unchained`). Stored checkpoints are
  never removed: they outlive the records (below).
- `--dry-run` of the hand commands counts by time only and says "at most": the run itself may remove fewer.

### The platform trail

- The pass and `bin/admin.js audit prune` log a refusal as an ERROR with `prune refused: <class>; N refused since
  start`, at every sweep until the finding is dealt with; the command prints the class and the seq on standard
  error and exits 1. Run `verify --user platform-trail` to read it.
- A wait is logged as `... wait: chained above the cut (seq S), after the record at seq N dated <time>, not old
  enough yet` (INFO), or `... the chain row at seq N has no record (gone): no cut passes it; verify the trail`
  (WARN); `bin/admin.js audit prune` says how many records wait and why.
- A range with chained records missing is still cut, its anchor `from: gap`: a `seq-gap` for good, explained once
  (it is one trail, and its ERROR says so).
- **Cost on PostgreSQL (known, accepted).** A pass that has records due reads the platform trail's records to find
  the record of the previous cut, and a pass that removes records reads them again to find the recorded exports (a
  third time with `audit.platformTrail.pruneOnlyExported`): about 0.1 to 0.8 s per million records each, on the
  read pool, never in the way of a write. A platform trail on the shipped filter (administration acts only) is far
  smaller than that. SQLite is not concerned.

### The accounts' trails

With `audit.accountTrails.retentionDays` set (INSTALL.md, "Account trails: retention"), every account trail the
store of the core holds is cut, the kept trails of erased accounts (`audit.onUserDelete: keep`) included; never the
platform trail. The pass runs after the platform trail's, after each account auto-deletion sweep
(`account.autoDeletion.sweepIntervalMs`, 6 hours by default), in one API process of the core, at most one full walk
a day per core:

- **When a record leaves.** A trail is cut once its oldest record is older than the retention plus 7 days, and the
  cut then takes everything older than the retention: a record leaves between `retentionDays` and `retentionDays +
  7` days after it was written, later when it waits (above). The hand command has no such delay.
- **How much per pass.** At most 5 minutes of work per sweep (the walk resumes where it stopped at the next sweep),
  and at most 20 000 records per trail and per pass, in cuts of at most 5 000 (one record and one anchor each),
  then the next trail. That is sized for the records of a day, not for a first backlog: remove the backlog by hand
  first with `bin/admin.js audit prune-users` (INSTALL.md), a process of its own (measured on a laptop: about
  18 000 records a second on PostgreSQL, 21 000 on SQLite).
- **The record of each cut** is `account.auditPruned`, written in the account's own trail by the server (type
  `audit-log/account`, `createdBy: system`) before anything goes, and read back: no record, no removal. It holds
  `record.diff.retentionDays` (and `before` for a run by hand) and `record.result`: `cutoffTime`, `removed`,
  `unchained`, `first` and `last`, `capped`, `trigger` (`pass` or `cli`) and `anchor`. The account holder reads it
  with the rest of the trail (audit read API): that part of the trail was removed, when, and under which
  retention. A pass that removed something also writes `admin.accountTrails.pruned` in the platform trail, with
  counts only (trails cut, records removed, refused, failed, waiting), no account id.
- **A trail whose chained records were removed by other means is never cut.** When chained records are missing
  between the previous anchor (or seq 1) and the cut, with or without a checkpoint key, the trail is refused:
  nothing written, nothing signed, nothing removed (its records outside the chain included), and the pass logs
  one ERROR per pass with the count of such trails and the first ten ids. Such a trail keeps its `seq-gap` for
  good and keeps growing; `verify --user <id>` reads it, and `bin/admin.js audit prune-users --user <id> --yes`
  refuses it with the first missing position. A gap above the cut does not stop the cuts below it until they reach
  it. Nothing in this release cuts such a trail; an overwrite restore under `audit.onUserDelete: erase` replaces it
  (a new chain from seq 1).
- **A script that removes records itself.** The audit storage's removal methods (`pruneRange`, `pruneThrough`)
  called on an account's trail without the seq ceiling remove chained records with no anchor: that trail then
  FAILs `verify` for good (`seq-gap`, plus `checkpoint-mismatch` and, with `--anchors`, `anchor-mismatch` for each
  stored checkpoint whose record went), at once for a restored account (its imported records are chained with their old times),
  and the retention never cuts it again. Such a script must pass the ceiling `0` as third argument to **both**
  calls (`pruneRange(before, max, 0)`, `pruneThrough(boundary, limit, 0)`): only records outside the chain then go,
  and a loop that counts without it never ends. Better: set the key and stop the script the same day.
- **Restored records.** A restore chains the imported records after the trail's own, with their old times
  ([Backup and restore](#backup-and-restore)), so they wait for the records chained before them: a restored record
  is kept until the youngest record chained before it is older than the retention, at the latest `retentionDays +
  7` days after the restore, plus one pass per 20 000 records once due (or one run of the hand command). A record
  restored from a backup can thus stay up to one retention period longer than its own age says, and old records
  outside the chain may wait with them for as long.
- **An idle trail ends as one record.** When everything else is gone, the last `account.auditPruned` record ages
  and is cut in turn, which writes a new one: one cut every `retentionDays + 7` days, for good. It is not activity
  on the account.
- **Checkpoints outlive the records.** Stored checkpoints are never removed by a cut (the anchor copy is checked
  against them, and they are what shows a rewrite made before the cut). They hold a position, a hash, a time and a
  signature, up to one an hour while an account is written to: an activity trace that outlives `retentionDays`.
- **What the retention gives up**, for the operator and the auditor:
  - The removed records are gone from the core. Nothing in the trail proves what they said, only that the range
    verified when it was cut and how many went. Backups keep what they held: a retention on the core does not
    reach them, and an operator who must keep the records longer keeps backups longer.
  - A rewrite of the range that also removed its stored checkpoints, made before the cut, is signed over by the cut
    and found only against the anchor copy.
  - On a core without a checkpoint key every cut is `unsigned-cut`: it vouches for nothing against someone who can
    write the store, which is what hash-only means.
  - Whoever can edit the configuration files of a core can shorten the retention and let time remove evidence.
    The trace is the `account.auditPruned` record of each cut (it states `retentionDays`), the pass's record in
    the platform trail, the boot log line `Audit retention: account trails cut at N days`, and the floor of 30
    days. This is why the key is in the files only.
  - During the first `retentionDays` after a trail's chain started, removing records written before the chain
    lowers their number below what the genesis counted, so that as many backdated records could be inserted
    outside the chain unseen until the cutoff passes the chain's start. Such records were counted, not protected,
    already, and the next cut removes them.
- **Choosing the period.** A long retention serves accountability (HIPAA 164.312(b) and 164.316(b)(2), whose six
  years are commonly applied to audit records; the accounting of disclosures of 164.528, which reaches back six
  years; ISO 27001 A.8.15); a short one serves storage limitation (GDPR Art.5(1)(e)). The choice is the
  controller's, to be written in its retention policy. A core that serves an accounting of disclosures from the
  audit trail cannot answer for a period it has removed. The boot warns under 365 days.

### Verifying a cut account trail

`verify` reads an account's trail from its latest prune anchor, as the platform trail's (with keys given, the latest
one they signed; an anchor they did not sign is skipped and named). A verifier of a release without the accounts'
retention reads such a trail as `seq-gap`: verify a store with the release that wrote it, or a newer one.

On a platform that never set `audit.accountTrails.retentionDays`, a `prune` checkpoint on an account's trail can
only have been planted:

- **With the keys given (`--pubkey`), a planted anchor never gives a pass.** An anchor the keys did not sign is
  skipped and named, the walk starts at seq 1 (or at the latest anchor they did sign), and the deleted records are a
  FAIL: `seq-gap`, plus `checkpoint-mismatch` and, with `--anchors`, `anchor-mismatch` for the stored checkpoints
  and anchor lines whose rows went.
- **A verification without `--pubkey` does not protect an account's trail against a planted cut: give the keys.**
  Whoever can write the store can delete the oldest records and plant an unsigned `prune` checkpoint and a record
  `account.auditPruned` that carries it: without keys `verify` reads the trail from that anchor and reports
  `unsigned-cut`, a WARN, and the anchor lines below the planted cut are counted, not checked. Releases before this
  one read the same deletion as `seq-gap` (a FAIL) with or without keys.
- **A core that keeps its accounts' trails is verified with `--no-account-cuts` and `--anchors`**: any cut is then a
  FAIL (`unexpected-cut`, and the `seq-gap`, `checkpoint-mismatch` and `anchor-mismatch` of the rows that went), with
  or without keys.
- **A WARN leaves the exit code of a pass** (0). An auditor of a keep-policy core who cannot give
  `--no-account-cuts` treats any `unsigned-cut` on an account's trail as a finding.
- On a hash-only core with a retention every true cut is `unsigned-cut` too: there `verify` cannot tell a cut from a
  deletion dressed as one.

### SQLite: disk space, and trails stored out of time order

**The files do not shrink.** On SQLite each account's trail is one file, `audit-1.0.0.sqlite` in the account's
directory under `storages.engines.sqlite.path` (`<path>/<c1>/<c2>/<c3>/<accountId>/`, the last three characters of
the id, last first). A removal frees pages inside the file, which later records reuse: the growth stops, the file
keeps its size. `bin/admin.js audit prune-users` ends its summary with `the audit files keep their size: see the
documentation to reclaim the disk`. To give the space back to the disk, rewrite the file with SQLite's `VACUUM`,
**with the core stopped** (every process of the core that writes audit records): this is required for a file of
1 GB or more, and recommended for any file.

Why: during a `VACUUM` reads go on, but every audit write to that account waits for the whole of it. The server
waits about 9 s for a write and then stores the record outside the chain (an `unchained-row` finding at `verify`,
for good), then about 9 s more before it gives the record up (lost, counted in `GET /system/audit-status`):
measured by holding a file's write lock for 6, 12 and 22 s. A `VACUUM` takes about 6 s per GB on a laptop with a
fast disk (a 1.1 GB file with 43 % of its pages free went to 611 MB in 6.5 s), so a file above about 1.5 GB
outlasts the first wait there, and an 8.4 GB file would hold its account's writes for about 50 s (extrapolated,
not run). The threshold of 1 GB stays under that because the rate is the machine's.

The procedure, per file:

1. Stop the core.
2. Check the free disk: the rewrite needs room for a second copy of the file's content (measured: the size of the
   compacted file, at most the file's size; the SQLite documentation states up to twice the file's size in all).
3. As the OS user that owns the file (the server's user, `node` in the Docker image), from the install directory
   (it uses the server's own SQLite module):

   ```
   node -e "const D = require('better-sqlite3'); const db = new D(process.argv[1]); db.exec('VACUUM'); db.pragma('wal_checkpoint(TRUNCATE)'); db.close()" <path>/audit-1.0.0.sqlite
   ```

   or, with the `sqlite3` command-line tool:

   ```
   sqlite3 <path>/audit-1.0.0.sqlite 'VACUUM;' 'PRAGMA wal_checkpoint(TRUNCATE);'
   ```

   (it prints `0|0|0`, the checkpoint's answer). In a Docker install, run the same `node` command in a one-off
   container of the same image, as user `node`, with the core's data volume mounted, while the core's container is
   stopped.
4. Start the core.

Run on a generated file (a trail of 300 000 records, 199.6 MB, after a cut that left 89 % of its pages free): both
commands took 0.2 s and left a 22 MB file, `PRAGMA integrity_check` `ok`, every remaining record there. Run them as
the file's owner: a `-wal` or `-shm` file left beside it by another OS user may stop the server from writing that
trail.

On PostgreSQL the space of removed records is reused by the tables once autovacuum has visited them; the files do
not shrink either (`VACUUM FULL` would rewrite the audit tables of every account under an exclusive lock: not on a
running core).

**Trails stored out of time order.** On SQLite the daily removal runs inside the API process, in steps sized to
hold it for a few tens of milliseconds. One case goes over: an account restored from a backup whose records were
not written in the order they were stored (a backup reordered by another tool). Each record of such a trail sits on
a disk page of its own, a step reads up to 5 000 of them, and when they are not in memory the process waits for the
disk (measured from 0.03 to 0.6 s per step on a laptop, more on a slow disk). Cut such a trail with
`bin/admin.js audit prune-users --user <id>`, which runs in a process of its own. A backup made by this software
(`bin/backup.js`) lists an account's records in the order they are stored, and a restore imports them in that
order: on SQLite the order they were written, which is their time order; on PostgreSQL the same, or a few runs of
it once the space of removed records was reused (measured: a trail written in time order, cut twice and written
again after each cut, exported on PostgreSQL, the table vacuumed after each cut, as two runs in time order; on
SQLite as one). Restoring such a backup is not this case.

## Backup and restore

- **The chain tables are not in backups.** A backup run records, per account, a summary of the chain at backup
  time (`auditChain: { headSeq, headHash, lastCheckpoint }`) in the run's manifest (covered by the run's signature
  when backups are signed). Old backups without it restore as before.
- **A restore links what it imports**: with the chain on, each imported record is chained with origin `restore`,
  in batches (500 records, and a batch stops once it has held the trail's lock for 250 ms, so live writes of the
  account go between batches and stay chained). Records already present are skipped and left as they are. Then the
  restore writes `account.restored` in the account's trail, with `record.auditChain = { imported, linked,
  firstSeq, lastSeq, failed?, source? }`, and a `restore` checkpoint of the head after it.
- **`restore` records are history the chain did not witness.** They are protected from the restore onward; a signed
  `restore` checkpoint says these records were there after the restore, not that they are what was first recorded.
  `verify` lists where they are (`restoreRanges`): the read API shows neither seq nor origin.
- **`record.auditChain.source` is the backup's claim** (the summary of the backup run), copied after a shape check,
  verified by nobody. Under another account id, its `lastCheckpoint` can only be checked by whoever knows the
  source account's id (the signature is bound to it). Under `keep`, when an account is restored under its own id
  onto a trail that was there, the restore compares that claim with the kept chain and logs a WARN when the chain
  has another record at that seq or ends below it. The record is the same either way, and the restore is never
  stopped.
- **Under `audit.onUserDelete: erase` (the default), an overwrite restore**, or a restore after an erasure, removes
  the trail, its chain and its checkpoints, and starts a new chain at seq 1, signed when the restoring process has
  the key. (Under `keep`, an overwrite restore keeps the trail: its chain continues and the imported records are
  linked after it.) It
  passes `verify --pubkey`; with `--anchors`, the earlier anchor lines of that trail FAIL for good
  (`anchor-mismatch`), explained by the `account.restored` record: note its time and the backup it came from with
  the anchors, for the auditor. Never edit the anchors file.
- **The restoring process signs only with the key**: run `bin/backup.js --restore` with the core's configuration
  (checkpoint key and anchor settings); without the key the `restore` checkpoint is unsigned
  (`unsigned-checkpoint`).
- **An import whose chain step failed** writes its batch outside the chain (never lost): on a trail that already
  had a chain these records are `unchained-row` (FAIL); on a fresh trail whose first batches fell back, the later
  genesis counts them as records before the chain (information only). `linked < imported` in the record tells
  which happened, and the restore warns. The same holds for the `account.restored` record itself: the `restore`
  checkpoint then does not cover it, the restore logs an ERROR naming the account, and `verify` reports the record.
- **An import that failed part way** states `failed: true` with the counts of what was done before; an unknown
  count is absent, never 0. The account's data is restored all the same.
- **Backups and the accounts' retention.** A backup holds the records present when it was taken: one taken before a
  cut still holds what the cut removed. The retention of backups is the operator's; a retention on the core does not
  reach them.
- **A backup older than a cut, restored into a trail that was kept**: the records the cut removed are imported again
  as `restore` records and leave again by the retention, at the latest `retentionDays + 7` days after the restore,
  plus one pass per 20 000 records (see [The accounts' trails](#the-accounts-trails)). The prune anchors and the
  records of the cuts stay in the trail; the chain stays whole. An overwrite restore under `erase` replaces the
  trail with its prune anchors, as above.
