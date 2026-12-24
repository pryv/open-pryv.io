# Upgrading from single-core to multi-core

This guide covers upgrading a running single-core Open Pryv.io deployment to a multi-core setup with shared platform database (rqlite) and mutually-authenticated TLS on the Raft channel.

Since v2 the platform DB defaults to rqlite: `bin/master.js` spawns and supervises an embedded `rqlited` in both single- and multi-core mode. On rqlite, going multi-core requires no platform-data migration; it's a config-only change followed by deploying additional cores. A single-core dnsLess deployment that set `storages.platform.engine: postgresql` (the diskless shape) first moves its platform data back with `node bin/migrate-platform.js --from postgresql --to rqlite` (master stopped, PostgreSQL reachable, an rqlited started by hand on `storages.engines.rqlite.url`; see INSTALL.md, "Diskless"), then flips the engine to `rqlite`.

## Overview

| | Single-core | Multi-core |
|---|---|---|
| Platform DB | rqlite (single node, embedded) or PostgreSQL (dnsLess diskless shape, migrate first) | rqlite (clustered, embedded on every core, joined via DNS discovery) |
| User routing | All users on one instance | Each core hosts a subset of users |
| DNS | dnsLess (path-based) or single domain | `{username}.{domain}` subdomains |
| Raft channel | local only (loopback) | mutually-authenticated TLS between cores |
| Adding a core | n/a | one CLI invocation issues a sealed bundle |

## Prerequisites

- Running single-core deployment with users and data, on rqlite for platform (the default since v2; see above for a deployment on `platform: postgresql`)
- DNS control for the target domain (wildcard A record needed)
- A second machine or Dokku app for the second core (with its own base storage: PostgreSQL by default, or SQLite; engine choice is per core)
- `openssl` available on the existing core (used by `init-ca-holder` to mint the cluster CA, and to sign node certificates)
- A synchronized clock on every host (chronyd / ntpd): the join is refused when the new core's clock differs from the existing core's by more than 30 s

## How adding a core works

The existing core (call it `core-a`) holds a self-signed **cluster CA** in `/etc/pryv/ca/`. To add a new core (`core-b`):

1. On `core-a`, you run `bin/bootstrap.js new-core --id core-b --ip <ip>`. This:
   - checks that this core holds the cluster CA, created by `bin/bootstrap.js init-ca-holder` (back up `/etc/pryv/ca/`), and that it is the CA this core's rqlited trusts (`storages.engines.rqlite.tls.caFile`); it never creates a CA and refuses to issue otherwise, so run it on the CA holder,
   - issues a node cert + key signed by the CA, scoped to `core-b`,
   - mints a one-time join token (24h TTL by default), bound to the fingerprint of that node cert,
   - pre-registers `core-b` in PlatformDB as `available:false` and publishes its DNS records,
   - bundles everything (identity, platform secrets, TLS material, ack URL, token) into a passphrase-encrypted file.
2. You transfer the bundle file and the passphrase to `core-b` on two separate channels. **The bundle and its passphrase together are equivalent to the platform admin key plus a cluster node identity** (see "Cluster security").
3. On `core-b`, you run `bin/master.js --bootstrap <bundle> --bootstrap-passphrase-file <pass>`. This:
   - decrypts and validates the bundle,
   - stages `bootstrap-config.yml` and the TLS files in a private directory (your own `override-config.yml` is never written),
   - POSTs an ack to `core-a` (TLS pinned to the bundled CA),
   - on success, moves the staged files into place and deletes the bundle file (the join token is one-shot); on any failure, removes the staged files, so nothing from the bundle is left on disk,
   - chains into normal startup — joining the rqlite cluster over mTLS.

The ack spends the join token; `core-b` stays `available:false` until it has started (its rqlited joined the cluster) and written its own row in PlatformDB, with `available` from its files. A core whose join fails after the ack is never offered to new accounts. Both cores now serve the cluster.

## Step-by-step

### 1. Set up DNS

Create a wildcard DNS record for the multi-core domain:

```
*.mc.example.com  A  → <host-ip>
mc.example.com    A  → <host-ip>
```

Each core gets a subdomain: `core-a.mc.example.com`, `core-b.mc.example.com`.
Users get subdomains: `{username}.mc.example.com`.

For rqlite peer discovery, the bootstrap CLI also publishes `lsc.{domain}` listing every core's Raft IP — you don't need to maintain it by hand.

### 2. Switch the existing core to multi-core mode

The existing core is in single-core (dnsLess) mode. Edit its config to identify itself in the cluster:

```yaml
# REMOVE these (single-core / dnsLess)
# dnsLess:
#   isActive: true
#   publicUrl: https://old-single-core.example.com

dnsLess:
  isActive: false

core:
  id: core-a              # this core's identifier
  ip: <host-public-ip>
  available: true

dns:
  domain: mc.example.com  # shared domain for all cores
  active: false           # true only if using embedded DNS server
```

With `dns.active: true`, the embedded DNS server answers on `dns.port` over UDP and TCP (open both inbound) and returns RFC 2308 negative answers (NXDOMAIN / NODATA with the apex SOA: from the platform store's `@` row, else `dns.records.root.soa`, else generated), which validating resolvers and Let's Encrypt's CAA check require.

When the cores' embedded DNS servers serve the zone, delegate it to at least two of them (each in the apex NS set, generated from the cores running the DNS server unless the `@` row or `dns.records.root.ns` sets it, and in the parent delegation, with glue), so a rolling deploy never leaves the zone without an authoritative server; see INSTALL.md, "First-boot DNS chain".

With `core.ip` set, the Raft port listens on all interfaces (the HTTP API stays on loopback), so the core refuses to start until `storages.engines.rqlite.tls` is set. Before restarting, generate the cluster CA and this core's own node certificate; this also writes `storages.engines.rqlite.tls` into its `override-config.yml`:

```bash
node bin/bootstrap.js init-ca-holder
```

`node bin/check-config.js <your-config>` reports a config with `core.ip` set and no `tls` as a problem (exit 1). The rule applies to any node with `core.ip` set: a single-core node does not need `core.ip` (its DNS A record falls back to `dns.publicIp`).

Restart the existing core. It will now identify itself as `core-a` and be reachable at `https://core-a.mc.example.com/`, with mutual TLS required on its Raft port. The embedded rqlited continues to run as a single-node cluster — until the first new core joins.

**Verify:**
```bash
curl -s https://core-a.mc.example.com/reg/service/info
# api: https://{username}.mc.example.com/

# Existing users still accessible
curl -s 'https://core-a.mc.example.com/reg/cores?username=<existing-user>'
# → { core: { url: "https://core-a.mc.example.com" } }
```

### 3. Issue a bootstrap bundle for the new core

On `core-a` (the existing core, which holds the cluster CA, generated by `init-ca-holder` in step 2), issue the bundle:

```bash
node bin/bootstrap.js new-core \
    --id core-b \
    --ip 1.2.3.4 \
    --hosting us-east-1 \
    --out /tmp/core-b.bundle.age
```

The CLI prints:

```
Bundle written:
  file       : /tmp/core-b.bundle.age
  passphrase : AbCd-EfGh-IjKl-MnOp
  expires    : 2026-04-18T08:42:00.000Z
  ack URL    : https://core-a.mc.example.com/system/admin/cores/ack

The bundle and its passphrase together are equivalent to the platform
admin key plus a cluster node identity: keep them on separate channels
and delete both once the new core has joined.
```

> **Back up `/etc/pryv/ca/` immediately** after `init-ca-holder` (step 2) created it. The CA private key never leaves this host. If you lose it, you cannot add or rotate cores without a new cluster.

The CLI:
- generated the cluster CA (only on the very first invocation),
- pre-registered `core-b` in PlatformDB as `available:false`,
- appended `1.2.3.4` to the `lsc.mc.example.com` DNS record,
- added a `core-b.mc.example.com` A record,
- minted a one-time, 24h-TTL join token, recorded with the node certificate's fingerprint.

`new-core` refuses an id that is already registered; see "Operations: managing in-flight bundles" for `--replace`.

### 4. Transfer bundle + passphrase to the new core

Send the bundle file and the passphrase **on different channels** (e.g. file via `scp`, passphrase via password manager / Signal / sealed envelope). The bundle is encrypted with AES-256-GCM keyed off the passphrase via scrypt, but the passphrase itself is the only thing standing between an attacker who steals the file and full cluster admin access: together they carry `auth.adminAccessKey` (admin on every core), the other platform secrets and a node certificate + key the cluster accepts for a year. The join token does not protect them, and revoking it does not take them back. Delete both copies once the new core has joined, and if either may have been read by someone else, follow [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed).

The bundle carries the keys pinned with `bin/keys.js pin` (`services.mfa.methods.totp.secretsKey`, `account.autoDeletion.transfer.identitySecretsKey`; see "The key root" in [INSTALL.md](INSTALL.md)) and `auth.keyRootPrevious` when the issuing core has them; the bundle is then version 7, which a new core of an earlier release refuses (issue it from, and join with, this release or a later one). A bundle issued by an earlier release does not carry the pinned keys: copy them into the new core's configuration before its first start (`node bin/keys.js status` on the new core then shows them as `pinned`).

### 5. Boot the new core in `--bootstrap` mode

On `core-b` (a fresh host with a base storage already provisioned and `bin/master.js` installed):

```bash
# write the passphrase to a file readable only by the master process
echo "AbCd-EfGh-IjKl-MnOp" > /root/core-b.pass
chmod 600 /root/core-b.pass

node bin/master.js \
    --bootstrap /root/core-b.bundle.age \
    --bootstrap-passphrase-file /root/core-b.pass
```

> **Join role — a joining core defaults to a non-voter (safe by default).** A non-voting core replicates the platform DB and forwards writes to the leader, but never counts toward Raft quorum — so if it ever becomes unreachable it **cannot** stall the existing core. This keeps a two-core deployment safe (the first core stays a 1-of-1 quorum). Pass `--bootstrap-as-voter` **only** when you are building a **3-or-more-core** cluster and want leader-failover high availability. See "Cluster availability & container orchestrators" below for the full rationale and a preset table.
>
> **If the existing core's API is fronted by a public/ACME certificate** (the normal internet-facing case), also add `--bootstrap-ack-trust-system-ca`. By default the ack POST pins the cluster CA, which fails with `unable to get local issuer certificate` against a public cert. The flag verifies the ack against the system CA store instead (still `rejectUnauthorized`); the one-shot join token remains the authenticator. Omit the flag only when the existing core presents the cluster CA on its API origin (e.g. an internal-only deployment).

So a typical internet-facing second-core join is just (non-voter is the default):

```bash
node bin/master.js \
    --bootstrap /root/core-b.bundle.age \
    --bootstrap-passphrase-file /root/core-b.pass \
    --bootstrap-ack-trust-system-ca
```

For a ≥3-core HA cluster, add `--bootstrap-as-voter` to each core that should vote.

> **Clock check.** Before the ack, the new core reads the existing core's time (`meta.serverTime` of its API root, else the HTTP `Date` header) and refuses the join when the two clocks differ by more than 30 s: the master exits 1, the join token is not used, nothing from the bundle is written to disk and the bundle file is kept, so fix the clock and run the same command again. `--bootstrap-clock-skew-seconds <n>` changes the threshold (`0` disables the check).

The master process:
- decrypts and validates the bundle,
- refuses the join when the core's own `override-config.yml` sets a key the bundle provides (`core.id`, `auth.adminAccessKey`, `storages.engines.rqlite.tls`, ...): that file would keep winning over the bundle. It lists the keys; remove them, or pass `--bootstrap-force` to keep them,
- stages `bootstrap-config.yml` and `{ca,node}.{crt,key}` in a private directory (`.bootstrap-staging-*`, mode 0700) inside its config directory,
- checks its clock against the existing core's and refuses the join on more than 30 s of skew (see above),
- POSTs an ack to the URL embedded in the bundle, with TLS pinned to the bundled CA (or, with `--bootstrap-ack-trust-system-ca`, verified against the system CA store), carrying the node certificate fingerprint the issuing core recorded with the token,
- on success, moves `bootstrap-config.yml` into its config directory and the TLS files into `/etc/pryv/tls/` (mode 0600 for the key and that file), then deletes the bundle file (the token is single-use; replay attempts get a 401 from the ack endpoint); `bootstrap-config.yml` records the bundle file's path, the SHA-256 of its content and the fingerprint of the node certificate it installed,
- on any failure before that (refused ack, network error, clock skew), removes the staged files and exits 1: no platform secret and no node key stay on disk,
- continues into normal startup — `rqlited` joins the cluster over mTLS.

**Restarting with the same command.** A supervisor that restarts the core (its Raft join failed, say) runs `--bootstrap` again. The start finds the bundle it applied and goes on without a second ack, only when it is that bundle:

- the bundle file is gone: the path given must be the one `bootstrap-config.yml` records (give the same path: the same file reached through another path, a symbolic link say, counts as another path), and `node.crt` the certificate it installed. Another path is refused (a new bundle whose path is mistyped is not mistaken for the earlier join): put the file at that path, or start without `--bootstrap` if the earlier join is the one intended;
- the bundle file is still there (it could not be deleted, e.g. a read-only mount): when its content is the one recorded, it is the applied bundle, and the passphrase is not needed (its file can be deleted as the first start asks). Otherwise (another file, or a `bootstrap-config.yml` written by an earlier release, which records no content hash) it is decrypted, so its passphrase is needed, and its node certificate compared with the one in place. The applied bundle: nothing is applied again and the file is deleted if it can be (otherwise a warning: remove it yourself, it holds the platform secrets). A bundle re-issued for the same core (`new-core --replace`) is applied as a new join; a bundle for another core id is refused before the ack (this host already holds the bundle of its first id: the message says how to check whether that core joined and what to clean up before reusing the host).

Once the core has joined, start it without `--bootstrap`: with the bundle on a read-only mount, this is the clean state (the bundle, a credential, then no longer needs to be on the host).

Every refused ack gets the same `401 ack-refused` answer; the issuing core logs the reason (unknown, expired or used token, token issued for another core id, core not pre-registered, certificate fingerprint mismatch). A refused ack does not use up the token.

The ack response includes a snapshot of the cluster's cores so you can sanity-check what you've joined.

### 6. Verify cross-core operation

```bash
# Both cores listed, both available
curl -s https://core-a.mc.example.com/system/admin/cores -H 'Authorization: <admin-key>'
# → { cores: [
#       { id: "core-a", available: true, userCount: N },
#       { id: "core-b", available: true, userCount: 0 }
#   ]}

# Register a user on core-b: `hosting` names core-b's hosting (the --hosting
# of new-core). Without it, the account goes to the available core holding the
# fewest accounts, whichever core received the request: on a fresh pair, core-a.
curl -s https://core-b.mc.example.com/users -X POST \
  -H 'Content-Type: application/json' \
  -d '{"appId":"test","username":"newuser","password":"pass","email":"new@test.com","invitationtoken":"enjoy","languageCode":"en","hosting":"us-east-1"}'

# Discover from core-a → should point to core-b
curl -s 'https://core-a.mc.example.com/reg/cores?username=newuser'
# → { core: { url: "https://core-b.mc.example.com" } }
```

## Hosted sites across cores

`hostedSites` (see INSTALL.md, "Hosted sites") names are platform-wide: list the same names
in every core's `override-config.yml`. Each core advertises the names it serves in its
core-info row; every core refuses all advertised names as usernames, even one missing from
its own config, and the embedded DNS answers `<name>.<dns.domain>` with the cores that
advertise it. A `static` site's folder is per-core: deploy it on every core that lists the
site. A core whose folder is missing does not start, so it never advertises a site it cannot
serve. The names appear in the `[platform-config-snapshot]` boot line (`hostedSites.names`),
so a core with a different name set shows a different hash.

Likewise, each core advertises its own `dns.staticEntries` names and its `oauth.issuer` label
(when the issuer host is `<label>.<dns.domain>`) as `dnsNames` in its core-info row: every core
refuses them as usernames and never reads them as an account's host (nor as an account's
per-user OAuth address). These are per-core names, so they are not in the snapshot line.

## Cluster security

- **Raft channel uses mTLS.** Bootstrap-issued cores ship with `storages.engines.rqlite.tls.{caFile,certFile,keyFile,verifyClient:true}` set in `bootstrap-config.yml`. Both ends of every Raft connection verify the peer's cert against the cluster CA — a stranger on the network cannot join or impersonate a peer.
- **The cluster CA private key lives only on the issuing core**, in `/etc/pryv/ca/ca.key` (mode 0600). Only this host can issue new node certs. Back up this directory off-host.
- **Join tokens are one-shot.** A token verifies exactly once at the ack endpoint and is then burned; replays return 401. Default TTL 24h. The token is bound to the node certificate issued with it: an ack presenting another certificate fingerprint is refused (bundles issued by earlier versions carry no recorded fingerprint and are not checked).
- **Bundles are AES-256-GCM encrypted** with a passphrase derived via scrypt. Tampering breaks GCM auth at decrypt time.
- **Credentials on the rqlite HTTP API.** With `storages.engines.rqlite.auth.password` set (the same on every core), each core sends HTTP basic credentials to its platform database and its `rqlited` refuses a request (`/readyz` excepted) or a joining node without them. A follower forwards a request, with its credentials, to the leader, which checks them: the password must be identical everywhere. A core added with a bundle receives the password (and `enforce`) from the issuing core, so its `rqlited` presents it from its first boot.
- **Signed core-to-core calls.** With `cluster.peerKey` set (the same on every core) and `cluster.peerAuth: signed`, the calls between cores (delegation invite and account creation, the external-id holder check) carry a signature bound to the destination, the route, the body and the time instead of the admin key (replayable for 60 s against the same core), and the forwarded registration is signed with the same key over the sender, the client address, the body and the time (not bound to the destination or the route); with `signed-only` the admin key is refused on those routes and on the forward. A core added with a bundle receives `peerKey` and `peerAuth` from the issuing core. Installs created by `bin/init.js` have both settings on; an existing platform turns them on with the rolling restarts of "Turning on the cluster credentials" in [INSTALL.md](INSTALL.md), and does not add a core while doing so.
- **A bundle plus its passphrase is a credential, not a request to join.** It carries `auth.adminAccessKey`, `auth.filesReadTokenSecret`, `letsEncrypt.atRestKey`, `platform.piiHmacKey`, `storages.engines.rqlite.auth`, `cluster.peerKey`, `accountErasure.ledger.hmacKey`, `auth.keyRoot`, `auth.keyRootPrevious`, `services.mfa.methods.totp.secretsKey` and `account.autoDeletion.transfer.identitySecretsKey` (each when set) and a node certificate + key valid for a year. Whoever decrypts it holds admin access to every core over the public API, and, with network access to the Raft port, a cluster node identity. The join token and the ack only decide whether `--bootstrap` installs the bundle on the new core; they protect none of what the bundle carries (rqlite admits a node on its certificate and the rqlite credentials, both in the bundle). Keep the two halves on separate channels and delete both after the join.
- **The ack endpoint bypasses admin-key auth.** It is gated by the join token (and the certificate fingerprint) instead, because the new core only installs the admin key it received once the ack is accepted. Once acked, every subsequent admin call uses the standard `auth.adminAccessKey`.
- **No certificate revocation.** rqlite has no revocation list: a node certificate stays valid until it expires (one year) or the cluster CA changes. Restrict the Raft port to the known peer IPs in your firewall.
- **The Raft port (default 4002) is no longer required to be VPN-protected** between cores by default. Plain TCP between cores is rejected by `verifyClient: true`.

## Cluster availability & container orchestrators

Read this before adding a core under Dokku, Kubernetes, Docker Compose, or any orchestrator that runs health checks — **adding a core can take a previously-healthy core's control plane offline** if you skip these precautions.

### Quorum: a core that joins as a voter counts immediately

rqlite is a Raft cluster. A core bootstrapped with `--bootstrap-as-voter` counts **as a voter** as soon as it joins (without it, a new core is a non-voter and does not change the quorum), and a Raft cluster needs a **majority** of voters reachable to elect a leader and accept platform writes:

| Voters | Majority needed | Tolerates losing |
|---|---|---|
| 1 | 1 | 0 |
| 2 | 2 | **0** |
| 3 | 2 | 1 |

A **two-core cluster is a trap for availability**: quorum is 2-of-2, so if *either* core becomes unreachable (crash, restart, redeploy, network blip) the survivor loses majority, steps down, and its control plane stalls — platform writes block and API calls that read the platform DB hang. A two-core cluster is *less* resilient to a single-core outage than a lone single core. The moment a brand-new, not-yet-proven core registers and then goes away, it can stall the core you already had.

**Recommendations:**
- Add cores **one at a time**, and confirm each is stable and reachable before adding the next.
- **Extra cores join as non-voters by default** — pass `--bootstrap-as-voter` only when deliberately building a ≥3-voter HA cluster. A non-voter replicates everything and serves its users, but cannot drag the cluster down if it goes away.
- Platform reads of a core that is not the leader (a non-voter, or a voter far from the leader) go to the leader, one network round trip each, except token introspection (`POST /oauth2/introspect`): it reads this core's own copy when it is fresh, see `storages.engines.rqlite.localReadFreshnessMs` (default 1000 ms, 0 = always the leader).
- Keep a recovery runbook ready: if you lose quorum, a surviving core can be forced back to a single-node cluster with an rqlite recovery file, `raft/peers.json` inside its data directory (`storages.engines.rqlite` `dataDir`), which `rqlited` applies when it starts and then renames `raft/peers.info`. See the rqlite recovery docs for the exact file format.

### Presets — which role for which topology

Pick the preset that matches what you're building. The default join role is **non-voter**; pass `--bootstrap-as-voter` to join as a voter (persisted as `core.nonVoter` in the new core's `bootstrap-config.yml`).

| Your goal | First core (`core-a`) | Each additional core | Quorum | Survives a core dying? |
|---|---|---|---|---|
| **Two cores, geo/locality split** (recommended default) | voter | **non-voter** (default) | 1-of-1 on core-a | Yes if a non-voter dies; core-a is the only SPOF (same as single-core) |
| **High availability / leader failover** | voter | **voter** (`--bootstrap-as-voter`) — and run **≥3 voters total** | majority of voters | Yes — 3 voters tolerate losing 1 |
| **Read scaling / many edge cores** | voter | **non-voter** for all edges; keep voters at 1 or 3 | on the voter set | Yes for edge deaths |

**Rules of thumb:**
- **Never run exactly two voters.** 2-of-2 quorum means either core dying is an outage. Use 1 voter + 1 non-voter, or 3 voters.
- A voter count of **1 or an odd number ≥3** is what you want. Even voter counts add no fault tolerance over the next-lower odd number.
- `core.nonVoter: true` in a core's config (written automatically by the default join; `--bootstrap-as-voter` omits it) is the switch. Changing a running core's role is a deliberate remove-and-rejoin operation, not just a config edit — see "Changing a core's role" below.

### Changing a core's role (voter ⇄ non-voter)

The documented procedure, the one `node bin/bootstrap.js promote-core` starts, does not change a role in place: you remove the core from the cluster, then rejoin it with the new role. (rqlite itself can, since 10.6.0: `POST /promote` and `POST /demote` on the leader. Pryv's tools do not use these calls, which make none of the checks below and leave the core's `core.nonVoter` as it is: set it to match.)

```bash
# On the leader: remove the core from the Raft configuration
# (add -u pryv:<password> when storages.engines.rqlite.auth is set)
curl -s -XDELETE "http://127.0.0.1:4001/remove" -d '{"id":"core-b"}'

# On core-b: set core.nonVoter (true to become a non-voter, remove/false for voter),
# clear its stale rqlite Raft data so it rejoins cleanly, and restart.
#   - edit override-config.yml (or host-config.yml) → core.nonVoter
#   - the platform DB re-replicates from the leader on rejoin; user data is untouched
```

A voting core whose Raft data dir is empty (a promoted core, a voter joining with `--bootstrap-as-voter`, a voter whose data dir was cleared) joins the cluster with `-join`, through the other cores' Raft addresses that `lsc.<domain>` lists, and never bootstraps a cluster of its own: when none of them can be reached, rqlited exits after its join attempts and the core does not start (the message says so). Start it once the cluster is reachable through `lsc.<domain>`. Only the first start of a **new** multi-core platform's first core, with an empty data dir, may bootstrap the cluster: set `storages.engines.rqlite.bootstrapCluster: true` on that core for that start, and remove it afterwards (a first core whose data dir is cleared later must join the running cluster, not form a second one). A core moved from single-core to multi-core already holds Raft state and needs nothing.

Before promoting a non-voter to voter, confirm it is reachable (`GET /nodes?nonvoters` on the leader) and fully caught up. `node bin/bootstrap.js promote-core <coreId>` does both checks: run `node bin/bootstrap.js applied-index` on the target first (each core's rqlite HTTP API listens on loopback, so the leader cannot read the target's index), then pass the printed value with `--target-applied-index <n>` on the leader. **Do not promote into a two-voter configuration** — that re-creates the 2-of-2 trap.

### Health checks can strand an unreachable voter

When a core binds privileged ports (443, 53 udp+tcp) **directly** (proxy disabled, master owns the port), an orchestrator's **zero-downtime / rolling health check** can start the new core's container, fail the check during the brief window where the old and new containers coexist (the privileged bind can't succeed twice), and **stop the new container**, but only *after* `--bootstrap` has already acked and joined the cluster as a voter. You're left with a registered-but-unreachable voter, which immediately triggers the quorum problem above.

**Deploy contract for cores that bind privileged ports directly:**
- **Disable zero-downtime / rolling health checks** for the core app (e.g. on Dokku, set `CHECKS` to skip or use `zero-downtime: false`), so the orchestrator does not start-then-stop a container that has already joined the cluster.
- **Or front the core with nginx** terminating TLS on 443 and run master on `http.port: 3000` (see "Nginx notes" and `INSTALL.md`). Then no container needs a privileged direct bind and standard health checks work.
- Either way, ensure a freshly-started core stays up long enough to be reachable before you consider the join complete — verify with step 6 below before adding another core.

## Operations: managing in-flight bundles

```bash
# List active (un-consumed, un-expired) tokens
node bin/bootstrap.js list-tokens
# coreId           expiresAt                  issuedAt
# core-c           2026-04-18T08:42:00.000Z   2026-04-17T08:42:00.000Z

# Operator changes their mind — revoke a token AND undo the pre-registration
node bin/bootstrap.js revoke-token core-c --ip 5.6.7.8
# Revoked 1 active token(s) for core-c.
# Cleaned up DNS/PlatformDB: coreInfoDeleted=true, perCoreDeleted=true, lscIpsAfter=[1.2.3.4]
#
# WARNING: revoking stops the ack and (with --ip) removes the pre-registration. It does NOT
# invalidate what the bundle carries: ...
```

If `--ip` is omitted, only the token is revoked; the DNS / PlatformDB pre-registration stays. Pass `--ip <ip>` to also undo the pre-registration.

`revoke-token <id> --ip <ip>` also removes the row and DNS entries of a core that acked but never started (its row is still unavailable, with no release): a core whose join failed after its ack. Its rqlited may still have joined the Raft cluster (a master that stopped after its rqlited started, before it wrote its row): check `GET /nodes?nonvoters` on the leader and remove the node if it is listed (`curl -s -XDELETE http://127.0.0.1:4001/remove -d '{"id":"<core-id>"}'`, with `-u pryv:<password>` when the rqlite credentials are enforced), as in step 6 of [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed).

**Revoking does not undo a delivered bundle.** It stops the ack, so `--bootstrap` with that bundle fails and installs nothing, but the admin key, the other platform secrets and the node certificate inside the bundle stay valid. If the bundle was only ever on hosts you trust and was deleted, revoking is enough. If the bundle and its passphrase may have been read by someone else, or were delivered to a host you no longer trust, follow [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed).

`new-core` refuses a core id that is already registered (a live core, or an earlier bundle not yet acked): run `revoke-token <id> --ip <ip>` first when the earlier bundle was never used, or pass `--replace` to re-issue for that id (its earlier join tokens are revoked). With `--replace` and another `--ip`, the previous IP is removed from `lsc.<domain>` unless another core has it. If issuing fails, `new-core` restores the rows it changed and revokes only the token it minted: the earlier join tokens `--replace` revoked are not given back (issue again).

## Rotating the admin key

The keys of stored tokens, TOTP secrets, the erasure ledger and the other derived keys come from the key root
`auth.keyRoot` (see "The key root" in [INSTALL.md](INSTALL.md)). While it is not set they come from
`auth.adminAccessKey`, and a core whose admin key changed refuses to start (the key root of the platform's data
would no longer match). So the admin key is rotated in two passes:

Before you start: every core runs a release with `auth.keyRoot`. On a multi-core platform, `cluster.peerKey` set and
`cluster.peerAuth: signed-only` is recommended, so that no call between cores depends on the admin key.

1. On every core, set `auth.keyRoot` to **the current value of `auth.adminAccessKey`**, then restart the cores one by
   one. Nothing is migrated: every derived key stays the same. Check on each core that the `key-root` setup check is
   `warn` with "auth.keyRoot equals auth.adminAccessKey" (not "is not set"), and that the `[platform-config-snapshot]`
   hashes of the cores agree.
2. Generate a new admin key (`openssl rand -base64 32`). On every core, set `auth.adminAccessKey` to it, then restart.
   - With `cluster.peerAuth: signed` or `signed-only` on every core, calls between cores are signed with
     `cluster.peerKey`: the cores may hold different admin keys during the rollout.
   - With `cluster.peerAuth: adminKey` (the default), calls between a core on the old key and one on the new key
     (delegation invites, account creation, the forwarded registration) are refused until both are restarted: do the
     restarts close together.
   - The snapshot line `auth.adminAccessKey.fingerprint` differs between cores during the rollout: expected.
3. Update whatever holds the admin key (operator scripts, monitoring, break-glass notes). Bundles issued from now on
   carry the new admin key and the key root.
4. Nothing else: no `bin/access-tokens.js rekey`, no TOTP enrolment lost, no ledger key to set first, and each core's
   boot cache (`platform-config-cache.json`) stays valid. The `key-root` setup check is now `ok`.

To undo the rotation, put the former value back in `auth.adminAccessKey`: the key root never moved. To go back to a
release without `auth.keyRoot`, put that former value back in `auth.adminAccessKey` first; that release ignores
`auth.keyRoot` and the `key-root/check` row.

`auth.keyRoot` itself changes only through a declared change of root (`node bin/keys.js change-root`, see "Changing the
key root" in [INSTALL.md](INSTALL.md)): a core started with another root refuses to start. Never edit the platform
store row `key-root/check` by hand. Whoever captured the former admin key value before the rotation still holds the
root: change it, or see [Taking the stored data off an exposed root](#taking-the-stored-data-off-an-exposed-root).

### Taking the stored data off an exposed root

When the value of the key root is believed known to someone else (an admin key that travelled before it became the
root, an exposed bundle), either change the root ("Changing the key root" in [INSTALL.md](INSTALL.md): tokens,
platform secrets and telemetry credentials move to the new root; the pinned TOTP, identity and ledger keys stay those
of the exposed root), or give each purpose kept at rest its own new dedicated key, as below (also after a change of
root, for the pinned purposes). The root stays; the stored data no longer depends on it. Generate each value with
`openssl rand -base64 32`, the same on every core unless said otherwise:

1. **Tokens and session ids**: set `auth.accessTokensKey` (may differ per core), then on each core, core stopped, run
   `node bin/access-tokens.js rekey --previous-key-file <file>` where the file holds the key root value; start it.
2. **TOTP secrets**: without losing an enrolment, with `node bin/keys.js rekey-envelopes` ("Moving the TOTP secrets
   and transfer identities to keys of their own" in [INSTALL.md](INSTALL.md)): `prepare` writes a new
   `services.mfa.methods.totp.secretsKey` and the former key in `secretsKeyPrevious`; copy both into every core,
   restart, `rekey-envelopes run` on every core, then remove `secretsKeyPrevious` once `rekey-envelopes status` shows
   every core done. Only when the former key must not be used at all any more: set the new `secretsKey` alone and
   record the loss on each core with `node bin/keys.js rekey-envelopes forget --purpose totp --yes` (a core refuses to
   start on a changed TOTP key otherwise): the enrolled secrets no longer open, those users sign in with their recovery
   codes and enrol again. Either way, a user whose secret was already read with the former key keeps a usable
   authenticator until they enrol again.
3. **Account-transfer identities and links**: the same way, without losing an identity nor a link: `prepare` (with
   steps 2 and 3 together, or `--purposes transfer-identity`) writes a new
   `account.autoDeletion.transfer.identitySecretsKey` (also when it holds a pin: it replaces it) and the former key in
   `identitySecretsKeyPrevious`; copy both into every core, restart, `rekey-envelopes run` on every core. Meanwhile
   the claim and decline links already mailed still verify, and each core's auto-deletion sweep mails every open
   transfer's beneficiary once more with links under the new key; remove `identitySecretsKeyPrevious` once
   `rekey-envelopes status` shows every core done and no transfer waiting for its links. Only when the former key must
   not be used at all any more: set the new `identitySecretsKey` alone and record the loss on each core with `node
   bin/keys.js rekey-envelopes forget --purpose transfer-identity --yes`: stored names and dates of birth read as
   absent, and claim and decline links already mailed stop working until the next re-send.
4. **Erasure ledger**: set `accountErasure.ledger.hmacKey`. Rows written before stay listed but are no longer matched
   by an id or a name (see "The erasure ledger key" in [INSTALL.md](INSTALL.md)).
5. **Telemetry credential**: rotate it at the telemetry backend, then store the new one again
   (`bin/observability.js set-header`).

What stays on the root: the hashed keys of the per-address budgets, email challenges and verification codes, and the
SMS destination counters. They are pseudonyms of addresses and phone numbers, short-lived, holding no secret.

`node bin/keys.js status` shows, per purpose, which key is in use once this is done. `bin/keys.js pin` is not a remedy
here: it freezes TOTP, identity and ledger keys at the keys the root derives today, so a pinned key is as known as the
root (see "The key root" in [INSTALL.md](INSTALL.md)). For the TOTP secrets and the transfer identities,
`bin/keys.js rekey-envelopes` is.

## Rotating `letsEncrypt.atRestKey`

`letsEncrypt.atRestKey` seals, in the platform store, the private key of each certificate (rows
`tls-cert/<hostname>`) and the ACME account keys (row `tls-acme-account`: one key per ACME directory, and at its top
level the account of an earlier release). Every core reads these rows and writes the certificate to its disk; only
the core with `letsEncrypt.certRenewer: true` writes them. A core whose keys do not open a row logs it once, at its
start, as `[acme] ERROR: the certificate row tls-cert/<hostname> of the platform store opens neither under
letsEncrypt.atRestKey nor under letsEncrypt.atRestKeyPrevious ...` (or `the ACME account row tls-acme-account`), with
the fix: it writes no certificate to its disk from that row, and on the renewer nothing is renewed while it stays.
Nothing is removed automatically.

To change the key without a gap:

1. Generate the new key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
2. On every core, set `letsEncrypt.atRestKeyPrevious` to the current value of `letsEncrypt.atRestKey`, and
   `letsEncrypt.atRestKey` to the new key, each copied as is (the drift view of the cores compares the values as
   written: two spellings of the same key show as different); `node bin/check-config.js` checks both, never the rows.
   Restart the cores one by one, **the `certRenewer` core last**. A core with both keys reads the rows under either;
   the `certRenewer` core rewrites them under the new key at its start (every row, whichever hostname or ACME
   directory it is for), which a core still holding the old key alone no longer opens.
3. On the `certRenewer` core, check the log of its start for one line per row rewritten: `[acme] the certificate row
   tls-cert/<hostname> was sealed under letsEncrypt.atRestKeyPrevious: rewritten under letsEncrypt.atRestKey` and,
   when the platform has an ACME account, `[acme] the ACME account row tls-acme-account held <n> key(s) sealed under
   letsEncrypt.atRestKeyPrevious: rewritten under letsEncrypt.atRestKey`. The other cores log `... opens under
   letsEncrypt.atRestKeyPrevious only: the certRenewer core rewrites it` until then.
4. Run `node bin/certificates.js status` (with the core's `--config`, if it is started with one): each row is
   `under letsEncrypt.atRestKey`, and it says when `letsEncrypt.atRestKeyPrevious` can be removed. A row it shows
   under neither key was sealed under another key: see the fix it prints. When only a certificate row is under
   neither key and the ACME account row opens, a forced renewal (`POST /system/admin/certs/force-renew` on the
   `certRenewer` core) replaces it without removing anything.
5. Remove `letsEncrypt.atRestKeyPrevious` from every core; restart when convenient.

Do not add a core during a rotation: the bootstrap bundle carries `letsEncrypt.atRestKey` only, not
`letsEncrypt.atRestKeyPrevious`. Finish the rotation and remove the previous key first; or, if a core must join
meanwhile, set `letsEncrypt.atRestKeyPrevious` by hand in the new core's configuration (`override-config.yml`)
before its first start, and remove it there with the others at step 5. To go back, swap the two values again.

### After an exposure

When the at-rest key may have been read by someone else, so were the private keys sealed under it in any copy of the
platform store (a snapshot, a backup): the private key of each certificate and the ACME account key. Changing the key
changes neither. Whoever holds the account key can order certificates for the platform's names from the CA, without
controlling its DNS, for as long as the CA keeps that account's authorizations valid (Let's Encrypt reuses a valid
authorization for a period it sets; check its current policy, this document does not state it). A certificate whose
private key was read stays valid until it expires (up to 90 days) unless it is revoked.

Do not set the exposed key as `letsEncrypt.atRestKeyPrevious`: while it is set, a row sealed under it is accepted and
sealed again under the new key, so whoever holds it and can write the platform store gets a row of their own taken
in. Instead:

1. **Copy the former certificates aside**, while their files are still on a core's disk: `fullchain.pem` and
   `privkey.pem` under `letsEncrypt.tlsDir` (one folder per hostname). The new issuance replaces them, and step 6
   needs them.
2. **The former ACME account**: this release can neither deactivate it nor export its key, before or after the
   removal below. `drop --account` removes the only copy of that key in the platform store (a backup taken before,
   with the former at-rest key, still holds it): from then on the account stays usable by whoever holds its key until
   the CA's authorizations expire, and no tool of this release can end that earlier.
3. On every core, set `letsEncrypt.atRestKey` to a new key, without `letsEncrypt.atRestKeyPrevious`, and restart
   them. The rows now open under neither key: no core writes a certificate from them, and each core keeps serving the
   certificate already on its disk.
4. Remove the rows, so that the `certRenewer` core issues afresh, with a new private key and a new ACME account:

   ```bash
   node bin/certificates.js drop --yes --account
   ```

   Without `--yes` it lists the rows and removes nothing; without `--account` the ACME account row is kept. The
   removal is recorded in the platform trail (`admin.cli.certificates.delete`).
5. Force the issuance with `POST /system/admin/certs/force-renew` on the `certRenewer` core, once the removal has
   returned (or restart that core); otherwise it issues within a minute when the removed row did not open there,
   else at its next daily check. Until then a core serves the certificate already on its disk; a core started without
   one serves its placeholder certificate.
6. **Revoke the former certificates** at the CA once every core serves the new one, with the files copied at step 1.
   This release has no revocation command: use an ACME client of your own that revokes a certificate with its own
   private key, against the ACME directory it was issued from (`letsEncrypt.directoryUrl`, or Let's Encrypt's staging
   directory when `letsEncrypt.staging` is on). Revoking before the new certificate is served is possible (the key is
   in the copied files either way), but clients that check revocation then refuse the platform until the new
   issuance succeeds, with no way back if it fails: do it first only when the exposed certificates are known to be
   misused, and accept that outage.

When the former key is lost (not exposed) and the rows open under neither key, steps 3 to 5 alone apply.

## If a bundle may have been exposed

A bundle plus its passphrase is equivalent to the platform admin key plus a cluster node identity. When both may have been read by someone else (a lost laptop, a shared channel, a host you no longer trust), or when a joined core is decommissioned because it is no longer trusted, assume the holder has admin access on every core and can present a valid node certificate. Revoking the token does not change that. Rotate everything the bundle carried:

1. **`auth.adminAccessKey`**: rotate it as in [Rotating the admin key](#rotating-the-admin-key) (`auth.keyRoot` first, then the new admin key on every core). With `auth.keyRoot` set no enrolled TOTP secret or stored token is affected. The key root, which a bundle carries too, is exposed with it: change it ("Changing the key root" in [INSTALL.md](INSTALL.md)), or take the stored data off it as in [Taking the stored data off an exposed root](#taking-the-stored-data-off-an-exposed-root). A version 7 bundle also carries the dedicated TOTP and transfer-identity keys (`services.mfa.methods.totp.secretsKey`, `account.autoDeletion.transfer.identitySecretsKey`) when they are set: they are exposed with it, pinned or not; replace them as in that section, steps 2 and 3.
2. **`auth.filesReadTokenSecret`**: set a new value on every core (outstanding file-read tokens stop working).
3. **`letsEncrypt.atRestKey`**: follow "After an exposure" in [Rotating `letsEncrypt.atRestKey`](#rotating-letsencryptatrestkey): copy the former certificate files aside, set a new key without `letsEncrypt.atRestKeyPrevious`, issue the certificates and the ACME account afresh (`node bin/certificates.js drop --yes --account` and a forced renewal), then revoke the former certificates once the new ones are served (this release has no command for it). Their private keys were readable with the old key. The former ACME account stays active at the CA: no command of this release deactivates it.
4. **`platform.piiHmacKey`** (when set): rotate it with `bin/platform-pii-rotate.js` (see [INSTALL.md](INSTALL.md), "Pepper rotation").
5. **The platform database password (`storages.engines.rqlite.auth.password`) and the core-to-core key (`cluster.peerKey`)**, when set: change both on every core, without interruption. For the password: `enforce: false` everywhere (rolling), the new password everywhere (rolling), then remove `enforce: false` (rolling). For the key: `cluster.peerAuth: signed` then `adminKey` everywhere (rolling each), the new key everywhere (rolling), then `signed` and `signed-only` again (rolling each). See "Turning on the cluster credentials" in [INSTALL.md](INSTALL.md).
6. **Raft membership**: remove any node you do not run from the Raft configuration (on the leader: `curl -s -XDELETE http://127.0.0.1:4001/remove -d '{"id":"<core-id>"}'`, with `-u pryv:<password>` when the rqlite credentials are on) and check `GET /nodes?nonvoters` on the leader. Restrict the Raft port (default 4002) in your firewall to the IPs of the cores you run.
7. **Cluster CA and node certificates**: rqlite has no certificate revocation, so a node certificate stays valid until it expires (one year) unless the CA changes. Generate a new cluster CA and give every core a new node certificate: on the CA holder, move `/etc/pryv/ca/` and its TLS directory aside and run `node bin/bootstrap.js init-ca-holder`; then re-join each other core with a fresh bundle (`new-core --id <id> --ip <ip> --replace`, transferred and consumed as in the step-by-step above, after the secrets above were rotated). `--bootstrap` replaces that core's `bootstrap-config.yml` (your `override-config.yml` is kept; on a core that joined with an earlier version, the `override-config.yml` that version wrote is moved to `override-config.yml.bootstrap-<date>.bak`: copy back any setting you added there). Restart every core so all Raft connections use the new CA.

Rotate in that order where you can: the new bundles then carry the new secrets.

## Nginx notes

When running behind nginx (including Dokku), each core needs:

1. **HFS proxy** — route `/{user}/events/{id}/series` to port 4000 with plain IP Host header (see `INSTALL.md`).
2. **Socket.IO** — WebSocket upgrade location for `/socket.io/`.
3. **Upload size** — `client_max_body_size` matching `uploads.maxSizeMb`.

The rqlite Raft port (default 4002) does **not** go through nginx: it's a peer-to-peer mTLS connection between cores. Open it in any firewall between cores, and only to the other cores. rqlite's HTTP port (default 4001) listens on loopback only, also on multi-core: it is plaintext and, without `storages.engines.rqlite.auth.password`, unauthenticated, and cores replicate, forward writes and answer `/nodes` over the Raft port. Keep 4001 closed in your firewall as well. Only `storages.engines.rqlite.httpBindAddr` binds it elsewhere (with a boot warning); no step in this guide needs that.

Core ids (`core.id`, `--id`) are 1 to 63 lowercase letters, digits or `-`. A `core.url` (and `new-core --url`) must be an `https://host[:port]` origin with no path, credentials, query or fragment; `cluster.allowInsecurePeerUrl: true` accepts `http:` on a development or test cluster only. Core-to-core calls carry the admin key (or, with `cluster.peerAuth: signed` or `signed-only`, a signature made with `cluster.peerKey`), time out after 10 s and never follow a redirect.

## Rollback

To revert to single-core:

1. Stop the new core(s).
2. On the original core, run `node bin/bootstrap.js revoke-token <id> --ip <ip>` for each removed core to clean up DNS + PlatformDB. This does not invalidate the secrets and the node certificate the removed cores received: if those hosts are not decommissioned under your control, follow [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed).
3. Change the original core's config back: `dnsLess.isActive: true`, restore `dnsLess.publicUrl`, remove `core.id` / `dns.domain`.
4. Restart — the embedded rqlited will run as a standalone node again with the same data.

No platform data migration is needed in either direction — it stays in rqlite throughout.

## DNSless multi-core (externally managed DNS)

If DNS is managed by an external system (load balancer, Cloudflare, internal DNS server) and FQDNs cannot be derived from `{core.id}.{dns.domain}`, the bootstrap CLI accepts `--url`:

```bash
node bin/bootstrap.js new-core \
    --id core-b \
    --ip 5.6.7.8 \
    --url https://api2.example.com \
    --hosting us-east-1 \
    --out /tmp/core-b.bundle.age
```

The bundle includes the explicit `core.url`, which the new core writes into its `bootstrap-config.yml` and advertises to PlatformDB on startup. Other cores read this via the `Platform.coreIdToUrl()` cache, so the `/reg/cores` discovery route and the wrong-core middleware return the externally-correct URL. A core that has not read the new core's row yet (it re-reads the rows every 30 s, and on a miss) answers 503 rather than a wrong URL: `/reg/cores` for an account of the new core, and a registration for the new core's hosting (`cross-core-registration-failed`), are retried by the client; such a registration is never created on the core that received it.

Each core's service URLs are path-style on its own `core.url`: `service.api` is `<core.url>/{username}/`, `service.register` `<core.url>/reg/` and `service.access` `<core.url>/reg/access/`, unless set under `service:` (or provided by `serviceInfoUrl`).

**How a DNSless core joins the Raft cluster.** Without `dns.domain` there is no DNS discovery (`lsc.<domain>`). The issuing core therefore puts its own Raft address, `core.ip:<raft port>` (`storages.engines.rqlite.raftPort`, 4002 by default), into the bundle, and `--bootstrap` writes it to the new core's `bootstrap-config.yml` as `storages.engines.rqlite.joinAddresses`. At its first start (an empty Raft data dir) the new core's rqlited joins through that address (`-join`, over the same mTLS as any Raft traffic, presenting the cluster credentials when `storages.engines.rqlite.auth` is enforced), as a non-voter unless `--bootstrap-as-voter`; once it holds Raft state it restarts from it and the setting is not used. So:

- the issuing core needs `core.ip` (`new-core` refuses without it on a core with no `dns.domain`), and that address must reach its Raft port from every other core (firewalls, security groups, Docker networks), as each core's own `core.ip` must for the others;
- `--bootstrap` refuses a bundle that gives no way to join (one issued by an earlier release, or without `core.ip`), before the ack, so the token is not spent: issue a new one, or set `storages.engines.rqlite.joinAddresses` yourself in `override-config.yml` (a list of `host:port`, any running core of the platform);
- a non-voter that starts with an empty data dir and no way to join refuses to start and says why;
- a first start whose join fails (issuing core down, Raft port closed, certificate refused) leaves a marker
  (`join-pending`) in the rqlite data dir: the next start removes what that attempt left and joins again, so fix
  the cause and restart (a supervisor restarting the container does the same: re-run with the same `--bootstrap`
  arguments, the start finds the bundle it already applied in place and goes on without a second ack, see
  "Restarting with the same command" above; with the bundle gone and nothing applied it still refuses). A core with `joinAddresses` and
  no `core.ip` refuses to start.

Known limits:

- the bundle carries the **issuing core's** Raft address only: that core must be running and reachable on its
  Raft port when the new core starts for the first time. To give more cores to join through, set
  `storages.engines.rqlite.joinAddresses` in the new core's `override-config.yml` after the join (it then wins
  over `bootstrap-config.yml`; setting it before `--bootstrap` makes the join refuse a key the bundle provides,
  unless `--bootstrap-force`);
- the check `--bootstrap` makes before the ack reads the bundle and `override-config.yml` only: a join path given
  by an environment variable or a `--config` file is not seen, and such a bundle is refused; put the setting in
  `override-config.yml` for the join.

### Discovery preflight (required for client SDKs)

In multi-core mode (with or without DNSless overrides), client SDKs must discover the user's home core URL **before** issuing API requests:

```
1. SDK → GET /reg/cores?username=alice  (load balancer / any core)
   ← 200 { core: { url: "https://api1.example.com" } }

2. SDK → POST https://api1.example.com/alice/auth/login  (direct, no redirect)
   ← 200 { token: "...", apiEndpoint: "https://api1.example.com/alice/" }

3. SDK → GET https://api1.example.com/alice/events  (direct)
```

`api.example.com` (the load-balanced entry point) is for `/reg/*` and `/system/*` only. **User API calls (`/:username/*`) must go directly to the user's home core URL** returned by the discovery route.

### Wrong-core protection (HTTP 421)

If a client mistakenly sends a `/:username/*` request to the wrong core, the server responds with **HTTP 421 Misdirected Request**:

```json
{
  "error": {
    "id": "wrong-core",
    "message": "User \"alice\" is hosted on a different core. Retry the request against the URL in `coreUrl`.",
    "coreUrl": "https://api1.example.com"
  }
}
```

The SDK should retry against `coreUrl`. **There is no HTTP redirect** because:

1. Cross-origin redirects strip the `Authorization` header per the HTTP spec — a 308 to a different host would 401 on the next core.
2. WebSocket upgrades cannot follow HTTP redirects, so Socket.IO would break.
3. Some clients do not reliably resend POST/PUT bodies on redirect.
4. CORS preflight overhead on every misrouted request.

The wrong-core middleware is mounted on `/:username/*` only. `/reg/*` and `/system/*` routes are intentionally load-balanced and bypass it.

In single-core mode the middleware is a no-op.

---

## Appendix — manual bootstrap (no CLI)

The `bin/bootstrap.js` CLI is the recommended path. If you need full control — for example, an offline install where the new core can never reach the existing core to ack — you can stand up a new core entirely by hand. This is intentionally more work because the CLI does six things you'd otherwise do yourself.

### A.1 Generate a cluster CA (if you don't have one)

```bash
mkdir -p /etc/pryv/ca && cd /etc/pryv/ca
openssl ecparam -name prime256v1 -genkey -noout -out ca.key
chmod 600 ca.key
openssl req -x509 -new -key ca.key -days 3650 -out ca.crt -subj '/CN=pryv-cluster-ca'
```

Copy `ca.crt` (only) to every core. Keep `ca.key` on exactly one host.

### A.2 Issue a node cert for the new core

```bash
NODE_DIR=$(mktemp -d)
cd "$NODE_DIR"
openssl ecparam -name prime256v1 -genkey -noout -out node.key
chmod 600 node.key
openssl req -new -key node.key -out node.csr -subj '/CN=core-b'

cat > node.ext <<EOF
subjectAltName = DNS:core-b, DNS:core-b.mc.example.com, IP:1.2.3.4
EOF

openssl x509 -req -in node.csr \
  -CA /etc/pryv/ca/ca.crt -CAkey /etc/pryv/ca/ca.key -CAcreateserial \
  -days 365 -out node.crt -extfile node.ext
```

Transfer `node.crt`, `node.key`, and `ca.crt` to the new core and place them under `/etc/pryv/tls/`.

### A.3 Pre-register the new core in PlatformDB

On the existing core (any one with PlatformDB access):

```bash
node bin/dns-records.js load - <<EOF
records:
  - subdomain: core-b
    records:
      a: ["1.2.3.4"]
EOF
```

Then merge `1.2.3.4` into the `lsc.mc.example.com` record (read it first, append, write back via the same CLI). The bootstrap CLI does this read-merge-write atomically; doing it by hand is racy if two operators add cores at once.

### A.4 Hand-write `override-config.yml` on the new core

Copy the platform-wide secrets from the existing core (`auth.adminAccessKey`, `auth.filesReadTokenSecret`, `platform.piiHmacKey`, and when core-a sets them `auth.keyRoot`, `auth.keyRootPrevious`, `accountErasure.ledger.hmacKey`, the keys pinned with `bin/keys.js pin` (`services.mfa.methods.totp.secretsKey`, `account.autoDeletion.transfer.identitySecretsKey`), `storages.engines.rqlite.auth` and `cluster.peerKey` / `cluster.peerAuth`) and write:

```yaml
core:
  id: core-b
  ip: 1.2.3.4
  # Recommended for a 2-core deployment: join as a non-voter so this core
  # never counts toward Raft quorum (see "Cluster availability" above).
  # Omit / set false only when building a >=3-voter HA cluster.
  nonVoter: true
dns:
  domain: mc.example.com
dnsLess:
  isActive: false
auth:
  adminAccessKey: '<copy from core-a>'
  filesReadTokenSecret: '<copy from core-a>'
  # When core-a sets it: the same value (else this core refuses to start).
  keyRoot: '<copy from core-a>'
platform:
  # Required while PII is hashed (the default); the same value as core-a.
  piiHmacKey: '<copy from core-a>'
cluster:
  # When core-a sets them: the same key and mode (else the core-to-core calls
  # between the two cores are refused).
  peerKey: '<copy from core-a>'
  peerAuth: '<copy from core-a>'
storages:
  engines:
    rqlite:
      raftPort: 4002
      url: http://localhost:4001
      # When core-a sets it: the same password (and enforce). A cluster that
      # requires the credentials refuses a joining node without them.
      auth:
        password: '<copy from core-a>'
      tls:
        caFile: /etc/pryv/tls/ca.crt
        certFile: /etc/pryv/tls/node.crt
        keyFile: /etc/pryv/tls/node.key
        verifyClient: true
```

If core-a runs with `platform.piiMode: cleartext`, set the same mode here: every core must agree on it,
and neither the bootstrap bundle nor this recipe carries the mode, only the key.

`chmod 600 override-config.yml`: it carries the admin key and the other platform secrets.

### A.5 Start the new core

```bash
node bin/master.js
# rqlited joins the cluster over mTLS, master forks workers
# Platform.registerSelf() writes core-b into PlatformDB as available:true
# (default, unless `core.available: false` is set explicitly).
```

Verify on the existing core that `core-b` is listed as `available:true`:

```bash
curl -s https://core-a.mc.example.com/system/admin/cores -H 'Authorization: <admin-key>'
```

The CLI path collapses A.1 through A.5 into two commands and removes the race in A.3 plus the secret-copying mistake in A.4. Use the CLI unless you specifically can't.
