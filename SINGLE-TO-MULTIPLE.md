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
- `openssl` available on the existing core (used by `init-ca-holder` to mint the cluster CA, and to sign node certificates) and on the new core (it creates its own node key and certificate request); the Docker image ships it
- A synchronized clock on every host (chronyd / ntpd): the join is refused when the new core's clock differs from the existing core's by more than 30 s
- The platform store holds the values a core's first boot requires: `service.name`, `service.home`, `service.support`, `service.terms`, `service.eventTypes`, `auth.trustedApps`, and the pages of the mails that are on (`auth.passwordResetPageURL`, `auth.emailVerificationPageURL`). The new core gets none of them from its bundle or its join, and nothing writes them on its host, so without their rows its first boot fails ("Configuration is invalid") once its join token is spent. Seed them from the existing core's files: in the administration portal, Platform configuration, "Take over from the files"; or on the existing core, `node bin/platform-config.js seed`. `new-core` refuses to issue a bundle while one is missing and names it; `--allow-unseeded-store` issues it anyway (with a warning) for a new core whose own `override-config.yml` sets these values. Not checked on a core that ignores the platform store (`platform.configStore.ignore`)

## How adding a core works

The existing core (call it `core-a`) holds a self-signed **cluster CA** in `/etc/pryv/ca/`. To add a new core (`core-b`):

1. On `core-a`, you run `bin/bootstrap.js new-core --id core-b --ip <ip>`. This:
   - checks that this core holds the cluster CA, created by `bin/bootstrap.js init-ca-holder` (back up `/etc/pryv/ca/`), and that it is the CA this core's rqlited trusts (`storages.engines.rqlite.tls.caFile`); it never creates a CA and refuses to issue otherwise, so run it on the CA holder,
   - checks that the platform store holds the values `core-b`'s first boot requires (see [Prerequisites](#prerequisites)), and refuses otherwise,
   - mints a single-use join token (24h TTL by default); the names of `core-b`'s future node certificate are fixed with it,
   - pre-registers `core-b` in PlatformDB as `available:false` and publishes its DNS records,
   - writes a passphrase-encrypted bundle (version 8): the URL of `core-a`'s join route, the cluster CA certificate, `core-b`'s identity and the token. **No platform secret and no node key.**
2. You transfer the bundle file and the passphrase to `core-b` on two separate channels. Until its token is used, revoked or expired, the bundle and its passphrase together let one host join the platform (see "Cluster security").
3. On `core-b`, you run `bin/master.js --bootstrap <bundle> --bootstrap-passphrase-file <pass>`. This:
   - decrypts and validates the bundle,
   - generates `core-b`'s own node key and a certificate request for it, in a private staging directory,
   - sends the certificate request to `core-a`'s join route (`POST /system/admin/cores/join`, TLS pinned to the bundled CA), authenticated by the token (which itself never travels),
   - receives its node certificate and the platform secrets, encrypted to keys only `core-b` holds, checks them (the certificate is for its key, from the cluster CA, for `core-b`), and stages `bootstrap-config.yml` and the TLS files (your own `override-config.yml` is never written),
   - on success, moves the staged files into place and deletes the bundle file (the join token is single-use); on any failure, removes the staged files, so no key and no secret is left on disk,
   - chains into normal startup, joining the rqlite cluster over mTLS.

`core-a` must be running and reachable at its join route while `core-b` joins: it reads the platform secrets it sends at that moment, so a secret rotated after `new-core` is the current one. The join uses the token; `core-b` stays `available:false` until it has started (its rqlited joined the cluster) and written its own row in PlatformDB, with `available` from its files. A core whose join fails after that is never offered to new accounts. Both cores now serve the cluster. Its node certificate lives `cluster.ca.nodeCertDays` (30 days by default) and `core-b` renews it itself through `core-a` (see [Node certificates: lifetime, renewal and reissue](#node-certificates-lifetime-renewal-and-reissue)): `core-a` stays its CA holder.

The new core runs this release or a later one (an earlier release refuses a version 8 bundle). A core of this release still joins with a bundle of the earlier form (version 7 or below, issued by a CA holder of an earlier release): upgrade the CA holder first.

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
  join URL   : https://core-a.mc.example.com/system/admin/cores/join

The bundle carries no platform secret and no node key: the new core
generates its own key and receives its node certificate and the platform
secrets from this core when it joins (this core must be running and
reachable at the join URL). ...
```

> **Back up `/etc/pryv/ca/` immediately** after `init-ca-holder` (step 2) created it, together with the node certificate ledger `node-certs.json` and the join-token store, both in the directory of `cluster.tokens.path` (default `/var/lib/pryv/`); back the ledger up regularly (it changes at each join, renewal and removal). The CA private key never leaves this host. If you lose it, you cannot add or rotate cores without a new cluster. A CA restored without its ledger has forgotten every `remove-core` and which certificate of each core is its live one.

The CLI:
- pre-registered `core-b` in PlatformDB as `available:false`,
- appended `1.2.3.4` to the `lsc.mc.example.com` DNS record,
- added a `core-b.mc.example.com` A record,
- minted a single-use, 24h-TTL join token, with the names of `core-b`'s future node certificate.

`core-a`'s server signs `core-b`'s certificate when `core-b` joins, so it reads the CA directory: run `bin/bootstrap.js` as the server's user. Run as root (in the Docker image, a `docker exec` without `-u node`), `new-core` and `init-ca-holder` hand the CA directory to the owner of the join-token store's directory, the server's user (the CLI says so).

`new-core` refuses an id that is already registered; see "Operations: managing in-flight bundles" for `--replace`. It also refuses while the platform store lacks a value the new core's first boot requires, naming the keys (see [Prerequisites](#prerequisites)): seed them, then run it again.

### 4. Transfer bundle + passphrase to the new core

Send the bundle file and the passphrase **on different channels** (e.g. file via `scp`, passphrase via password manager / Signal / sealed envelope). The bundle is encrypted with AES-256-GCM keyed off the passphrase via scrypt. It holds no secret and no key, but until its token is used, revoked or expired, whoever holds both halves and reaches `core-a`'s join route can join in `core-b`'s place and receive the platform secrets (the real join then normally fails loudly; it can succeed if the same person also controls the path to `core-a`, e.g. a proxy ending TLS in front of it, and relays the answer). Delete both copies once the new core has joined. If either may have been read by someone else before the join, run `bin/bootstrap.js revoke-token core-b` on `core-a`: the bundle is then worth nothing (issue a new one).

The join gives the new core the keys pinned with `bin/keys.js pin` (`services.mfa.methods.totp.secretsKey`, `account.autoDeletion.transfer.identitySecretsKey`; see "The key root" in [INSTALL.md](INSTALL.md)) and `auth.keyRootPrevious` when the issuing core has them. A bundle of version 6 or below (issued by an earlier release) does not carry the pinned keys: copy them into the new core's configuration before its first start (`node bin/keys.js status` on the new core then shows them as `pinned`).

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
> **If the existing core's API is fronted by a public/ACME certificate** (the normal internet-facing case), also add `--bootstrap-ack-trust-system-ca`. By default the join request (the ack, for a bundle of the earlier form) pins the cluster CA, which fails with `unable to get local issuer certificate` against a public cert. The flag verifies the existing core against the system CA store instead (still `rejectUnauthorized`); the single-use join token remains the authenticator, and the answer is encrypted to the new core's keys, so a proxy ending TLS in front of the existing core sees no token and no secret. Omit the flag only when the existing core presents the cluster CA on its API origin (e.g. an internal-only deployment).

So a typical internet-facing second-core join is just (non-voter is the default):

```bash
node bin/master.js \
    --bootstrap /root/core-b.bundle.age \
    --bootstrap-passphrase-file /root/core-b.pass \
    --bootstrap-ack-trust-system-ca
```

For a ≥3-core HA cluster, add `--bootstrap-as-voter` to each core that should vote.

> **Clock check.** Before the join request, the new core reads the existing core's time (`meta.serverTime` of its API root, else the HTTP `Date` header) and refuses the join when the two clocks differ by more than 30 s: the master exits 1, the join token is not used, nothing from the bundle is written to disk and the bundle file is kept, so fix the clock and run the same command again. `--bootstrap-clock-skew-seconds <n>` changes the threshold (`0` disables the check).

The master process:
- decrypts and validates the bundle,
- refuses the join when the core's own `override-config.yml` sets a key the join provides (`core.id`, `auth.adminAccessKey`, `storages.engines.rqlite.tls`, any platform secret the existing core may send, ...): that file would keep winning over the join. It lists the keys; remove them, or pass `--bootstrap-force` to keep them,
- generates its node key (mode 0600) and a certificate request in a private directory (`.bootstrap-staging-*`, mode 0700) inside its config directory,
- checks its clock against the existing core's and refuses the join on more than 30 s of skew (see above),
- POSTs the certificate request to the join URL embedded in the bundle, with TLS pinned to the bundled CA (or, with `--bootstrap-ack-trust-system-ca`, verified against the system CA store), authenticated by the token; after a network error it sends the same request again, up to 3 times (the existing core answers the same request again for 10 minutes),
- opens and checks the answer (its node certificate and the platform secrets), then stages `bootstrap-config.yml` and the TLS files beside the key,
- on success, moves `bootstrap-config.yml` into its config directory and the TLS files into `/etc/pryv/tls/` (mode 0600 for the key and that file), with `renewals.json` (the record of its own key and certificates), then deletes the bundle file (the token is single-use; another request with it gets a 401); `bootstrap-config.yml` records the bundle file's path, the SHA-256 of its content and the fingerprint of the node certificate it installed,
- on any failure before that (refused request, network error, clock skew, an answer that fails the checks), removes the staged files and exits 1: no node key and no platform secret stay on disk. When the existing core answered and the answer was refused (or no answer came back after the retries), the token may be used: issue a new bundle with `new-core --replace`,
- continues into normal startup: `rqlited` joins the cluster over mTLS.

A bundle of the earlier form (version 7 or below) is joined as before: its files are staged and an ack is POSTed to its ack URL, carrying the node certificate fingerprint the issuing core recorded with the token.

**Restarting with the same command.** A supervisor that restarts the core (its Raft join failed, say) runs `--bootstrap` again. The start finds the bundle it applied and goes on without a second request, only when it is that bundle:

- the bundle file is gone: the path given must be the one `bootstrap-config.yml` records (give the same path: the same file reached through another path, a symbolic link say, counts as another path), and `node.crt` the certificate it installed, or one renewed from it (`renewals.json` leads from one to the other). Another path is refused (a new bundle whose path is mistyped is not mistaken for the earlier join): put the file at that path, or start without `--bootstrap` if the earlier join is the one intended;
- the bundle file is still there (it could not be deleted, e.g. a read-only mount): when its content is the one recorded, it is the applied bundle, and the passphrase is not needed (its file can be deleted as the first start asks). Otherwise (another file, or a `bootstrap-config.yml` written by an earlier release, which records no content hash) it is decrypted, so its passphrase is needed: a bundle of the earlier form whose node certificate is the one installed is the applied bundle. The applied bundle: nothing is applied again and the file is deleted if it can be (otherwise a warning: remove it yourself). Another bundle for the same core (`new-core --replace`) is applied as a new join; a bundle for another core id is refused before the join request (this host already holds the bundle of its first id: the message says how to check whether that core joined and what to clean up before reusing the host).

Once the core has joined, start it without `--bootstrap`: with the bundle on a read-only mount, this is the clean state.

Every refused join request gets the same `401 join-refused` answer (`401 ack-refused` for an ack); the existing core logs the reason (unknown, expired, revoked or used token, a request that does not verify, token issued for another core id, core not pre-registered). A refused request does not use up the token. `503 ca-unavailable` means the existing core cannot sign now (its CA directory unreadable by its server, say): the token is not used either.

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
- **The cluster CA private key lives only on the issuing core**, in `/etc/pryv/ca/ca.key` (mode 0600). Only this host can issue new node certs. Back up this directory off-host, with `node-certs.json` and the token store beside `cluster.tokens.path`. Keep one CA holder at a time: a copy of the CA directory on a second core makes it a holder too, with a ledger of its own that does not know the removals done on the first (`remove-core` names such a core; run it there too).
- **Join tokens are single-use.** A token serves one join request (the same request is answered again for 10 minutes, 4 answers in all, so a joining core can retry a lost answer); any other request with it returns 401. Default TTL 24h. The token never travels: it keys a MAC on the request and the encryption of the answer, so whatever sees the exchange (a proxy ending TLS, a log) learns no token and no secret and cannot swap the request. The names in the node certificate are fixed when the token is issued, never taken from the request. (The ack token of a bundle of the earlier form is bound to the node certificate issued with it.)
- **Bundles are AES-256-GCM encrypted** with a passphrase derived via scrypt. Tampering breaks GCM auth at decrypt time.
- **Credentials on the rqlite HTTP API.** With `storages.engines.rqlite.auth.password` set (the same on every core), each core sends HTTP basic credentials to its platform database and its `rqlited` refuses a request (`/readyz` excepted) or a joining node without them. A follower forwards a request, with its credentials, to the leader, which checks them: the password must be identical everywhere. A core added with a bundle receives the password (and `enforce`) from the issuing core, so its `rqlited` presents it from its first boot.
- **Signed core-to-core calls.** With `cluster.peerKey` set (the same on every core) and `cluster.peerAuth: signed`, the calls between cores (delegation invite and account creation, the external-id holder check) carry a signature bound to the destination, the route, the body and the time instead of the admin key (replayable for 60 s against the same core), and the forwarded registration is signed with the same key over the sender, the client address, the body and the time (not bound to the destination or the route); with `signed-only` the admin key is refused on those routes and on the forward. A core added with a bundle receives `peerKey` and `peerAuth` from the issuing core. Installs created by `bin/init.js` have both settings on; an existing platform turns them on with the rolling restarts of "Turning on the cluster credentials" in [INSTALL.md](INSTALL.md), and does not add a core while doing so.
- **A bundle (version 8) is a request ticket, not a credential.** It carries the join URL, the cluster CA certificate (public), the new core's identity and the token: no platform secret, no node key. The new core generates its key where it runs; the existing core signs its certificate request and sends the platform secrets (`auth.adminAccessKey`, `auth.filesReadTokenSecret`, `letsEncrypt.atRestKey`, `letsEncrypt.atRestKeyPrevious`, `platform.piiHmacKey`, `storages.engines.rqlite.auth`, `cluster.peerKey`, `accountErasure.ledger.hmacKey`, `auth.keyRoot`, `auth.keyRootPrevious`, `services.mfa.methods.totp.secretsKey` and `account.autoDeletion.transfer.identitySecretsKey`, each when set) in the answer, encrypted to the new core's keys. Once its token is used, revoked or expired, a bundle is worth nothing. Before that, its two halves together let one host join: keep them on separate channels and delete both after the join. A joined core holds every platform secret: a core that leaves untrusted still means rotation (see [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed)). A bundle of the earlier form (version 7 or below, issued by an earlier release) carries the secrets and a node certificate + key valid for a year itself: it stays a credential whatever happens to its token.
- **The join and ack routes bypass admin-key auth.** They are gated by the join token instead (the new core holds no admin key before it joins). Once joined, every subsequent admin call uses the standard `auth.adminAccessKey`.
- **Short-lived node certificates, no revocation list.** rqlite has no revocation list: a node certificate stays valid until it expires or the cluster CA changes. Certificates of this release live `cluster.ca.nodeCertDays` (30 days by default) and each core renews its own (see [Node certificates: lifetime, renewal and reissue](#node-certificates-lifetime-renewal-and-reissue)); `remove-core` stops a core's renewals. A certificate issued by an earlier release (in a bundle of version 7 or below) stays valid for its year unless the CA changes. Restrict the Raft port to the known peer IPs in your firewall.
- **The Raft port (default 4002) is no longer required to be VPN-protected** between cores by default. Plain TCP between cores is rejected by `verifyClient: true`.

## Node certificates: lifetime, renewal and reissue

Each core's Raft identity is a node certificate from the cluster CA for a key generated on that core (`CN=<core id>`, the names fixed when its join token was issued). The files are `ca.crt`, `node.crt` and `node.key` in `/etc/pryv/tls/` (`storages.engines.rqlite.tls`), with `renewals.json`, the record of this core's key and of its certificates.

- **Lifetime.** `cluster.ca.nodeCertDays` on the CA holder: 30 days by default, a whole number from 1 to 3650. A new value applies to the certificates signed once the CA holder restarted with it; each core moves to it at its next renewal.
- **Renewal, by each core.** The master checks its core's certificate shortly after its start and every 12 hours, and renews it once a third of its lifetime has passed (10 days by default), and at its first start on this release when the key came from the CA holder (a core joined by an earlier release). It generates a new key on the core (`node.key.next`, kept until the renewal is installed, so a lost answer is asked again for the same key), then:
  - the CA holder signs its own, through its node certificate ledger;
  - any other core sends `POST /system/admin/cores/cert` to the CA holder, signed with its current node key: at `cluster.ca.url` (written into `bootstrap-config.yml` at the join), then at each core whose core-info row is marked `caHolder`. The CA holder checks that the current certificate is from the cluster CA, valid now and for that core id, the signature and its time, that the core is registered and not removed, and that this certificate was not already renewed for another key.
- **No restart.** The renewed key and certificate are written new and renamed in place; rqlited loads them at its next TLS handshake, while the Raft connections already open go on. The core then reads back the certificate served on its Raft port: if rqlited still serves the earlier one, it touches the files, reads again, and logs an error naming a restart as the last resort. Never copy renewed files in place with their earlier modification time (`cp -p`, `rsync -t`, an archive): rqlited reloads only files newer than the ones it holds.
- **What you see.** One `[node-cert]` log line per attempt; a warning once a third of the lifetime is left (a failed renewal in that window is a warning too, a refusal at once), an error each day under 7 days. `node bin/check-config.js` warns at the same thresholds and reports an expired certificate, or a key that is not the certificate's, as a problem. `GET /system/admin/cores` lists each core's `nodeCertNotAfter` and marks the CA holder `caHolder: true`. In the CA holder's log, `node-cert-fork` (a second key for one certificate: two hosts hold the same node key, one of them is not the core) and `node-cert-superseded` (a certificate of a line a later join or reissue replaced) are errors to investigate.
- **The CA holder is the single point for renewals.** Down longer than two thirds of the lifetime (20 days by default), the other cores' certificates start to expire: their rqlited can no longer reach the others (user data is untouched). To move the CA, restore the backup of its directory, with `node-certs.json` and the token store, on another core (it becomes the holder), then change or remove `cluster.ca.url` on the cores joined through the former one. Keep one CA holder at a time.
- **An expired certificate, or a renewal refused: `reissue-cert` / `request-cert`**, no new bundle. On the CA holder, `node bin/bootstrap.js reissue-cert core-b` writes `reissue-core-b.json`, a one-hour token in clear: alone, it obtains `core-b`'s node certificate until it is used or expires, so move it on a private channel (`revoke-token core-b` cancels it). On `core-b`, as the server's user, `node bin/bootstrap.js request-cert --token-file reissue-core-b.json` (with `--trust-system-ca` when the CA holder's API has a public certificate) generates a new key, receives a certificate only (no platform secret) through the join route, installs it as a renewal and deletes the file. The certificates issued to `core-b` before it are never renewed again. A removed core gets none.
- **The CA certificate is not reloaded.** rqlited reads `ca.crt` once, at its start: a new cluster CA takes effect on a core only when it restarts, so a CA rotation ends with a restart of every core (step 7 of [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed)).

### Upgrading a multi-core platform to this release

1. Upgrade the CA holder first, then the other cores one at a time. A core of this release asks the CA holder for its renewals: until the CA holder runs this release, those requests get `404` (retried at each run; a warning once inside the warning window).
2. On the CA holder, before the other cores are upgraded, give the CA directory to the server's user: its server now signs every node certificate (the joins and the renewals, its own included). An earlier release ran `bin/bootstrap.js` as root and left the directory to root (mode 0700, `ca.key` 0600), and the Docker image does not hand `/etc/pryv/ca` over at start. As root on that host, with the default `cluster.ca.path`, in the Docker image (the server's user is `node`):
   ```bash
   docker exec <container> chown -R node:node /etc/pryv/ca
   ```
   On a native install, with the user and group the server runs as:
   ```bash
   chown -R <server user>:<its group> /etc/pryv/ca
   ```
   Then check it: `bin/check-config.js` on that core (as root or as the server's user) reports `cluster.ca.path: ... cannot read the cluster CA` as a problem while the server's user cannot read it, and the CA holder logs the same line as an error at each start. Otherwise the CA holder signs nothing: the other cores' renewals get `503 ca-unavailable` or find no CA holder (`[node-cert] renewal failed` in their logs), a joining core gets `503 ca-unavailable`, and no core replaces its one-year certificate. (`new-core`, `reissue-cert` and `init-ca-holder`, run as root, hand the directory over the same way, to the owner of the directory of `cluster.tokens.path`.)
3. The `openssl` command must be on every core: each one creates its own keys and certificate requests with it (the Docker image ships it).
4. Each core joined by an earlier release replaces its key and certificate at its first start on this release; the new certificate lives `cluster.ca.nodeCertDays`. Check `GET /system/admin/cores`: every `nodeCertNotAfter` within that lifetime.
5. The one-year certificates issued before stay valid until their end. To close that window sooner, rotate the cluster CA once every core has renewed (step 7 of [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed)).
6. Back up `node-certs.json` and the token store (the directory of `cluster.tokens.path`) with the CA directory from now on.

New cores join with a bundle of version 8 only (`new-core` writes no other), so they run this release or a later one.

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
# Revoked 1 unused token(s) for core-c.
# Cleaned up DNS/PlatformDB: coreInfoDeleted=true, perCoreDeleted=true, lscIpsAfter=[1.2.3.4]
#
# Back-out complete: the revoked bundle carried no platform secret and no node key, and its join
# token is revoked: it is worth nothing now (delete it anyway).
```

If `--ip` is omitted, only the token is revoked; the DNS / PlatformDB pre-registration stays. Pass `--ip <ip>` to also undo the pre-registration.

`revoke-token <id> --ip <ip>` also removes the row and DNS entries of a core that acked but never started (its row is still unavailable, with no release): a core whose join failed after its ack. Its rqlited may still have joined the Raft cluster (a master that stopped after its rqlited started, before it wrote its row): check `GET /nodes?nonvoters` on the leader and remove the node if it is listed (`curl -s -XDELETE http://127.0.0.1:4001/remove -d '{"id":"<core-id>"}'`, with `-u pryv:<password>` when the rqlite credentials are enforced), as in step 6 of [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed).

**What revoking undoes; it says which case applies.**
- A version 8 bundle whose token was not used: revoking is the whole back-out. The bundle carries nothing else of value.
- A token of that core id already used: revoking does not undo the join. The core that used it holds a node certificate and the platform secrets: take it out with `remove-core` (below), and if its host is not under your control, follow [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed).
- A bundle of the earlier form (version 7 or below, issued by an earlier release): revoking stops its ack, so `--bootstrap` with it fails and installs nothing, but the admin key, the other platform secrets and the node certificate inside it stay valid. If it was only ever on hosts you trust and was deleted, revoking is enough; otherwise follow [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed).

`new-core` refuses a core id that is already registered (a live core, or an earlier bundle not yet used): run `revoke-token <id> --ip <ip>` first when the earlier bundle was never used, or pass `--replace` to re-issue for that id (its earlier join tokens are revoked). With `--replace` and another `--ip`, the previous IP is removed from `lsc.<domain>` unless another core has it. If issuing fails, `new-core` restores the rows it changed and revokes only the token it minted: the earlier join tokens `--replace` revoked are not given back (issue again).

### Removing a core (`remove-core`)

When the host of `core-c` is under your control, stop that core first: a removed rqlited that keeps running stays outside the cluster but holds a valid certificate. Then, on the CA holder, as the server's user, for a core that joined or not:

```bash
node bin/bootstrap.js remove-core core-c
```

Each step is reported, in this order:

1. the node certificate ledger denies `core-c`: no renewal, no reissue, no join request answered again;
2. its unused join tokens are revoked and its used ones closed;
3. its Raft node is removed through this core's rqlite HTTP API; when this core's rqlited is a follower, rqlite passes the removal to the leader. When it cannot be done (rqlite or the leader not reachable, a refusal), the other steps are done all the same, the output names the leader and the removal to ask of its rqlite (`DELETE /remove` with `{"id":"core-c"}`), and the command exits with status 2: run it again (it is idempotent). When the core removed was one of two voters and is down, the cluster has no leader, so neither its Raft node nor its rows can be removed by any run: recover a one-node cluster on the surviving core first ([Cluster availability & container orchestrators](#cluster-availability--container-orchestrators), the recovery runbook), then run the command again;
4. its core-info row, its DNS name and its IP in `lsc` (unless another core's row has that IP) are removed, also for a core that had joined.

The removal is recorded in the platform trail (`admin.cli.cores.removed`, with the core id and what each step did). It is refused for the CA holder itself, for a name the DNS answers itself (`lsc`, `reg`, `access`, `mfa`), and for a core to which accounts are still assigned unless `--force` (for a core no longer trusted, whose accounts' data is on its host: their routing rows and unique fields stay, and a later `new-core` for that id then needs `--keep-accounts`). `--ip <ip>` takes another IP out of `lsc`. The core's per-core configuration rows stay: `node bin/platform-config.js core prune core-c`.

What `remove-core` does not undo (its output says so):

- the removed host received the platform secrets, the admin key among them: unless it is wiped under your control, rotate them ([If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed));
- its node certificate stays valid until its end (printed: at most `cluster.ca.nodeCertDays` for this release's, up to a year for an earlier release's): stop the core and close the Raft port to its address;
- the removal is known to this CA holder's ledger only: run it too on any other core that holds the CA (the output names them; keep one CA holder at a time).

A later `new-core` for the same id adds the core again: its join, with a token minted after the removal, lifts the removal (logged and recorded).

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

A core that joins during a rotation with a bundle of this release (version 8) receives `letsEncrypt.atRestKeyPrevious`
with the other platform secrets when the core that answers its join has it set: let it join once that core holds both
keys (step 2), and remove the key on it too at step 5. A bundle of the earlier form (version 7 or below, issued by an
earlier release) carries `letsEncrypt.atRestKey` only: finish the rotation and remove the previous key first, or set
`letsEncrypt.atRestKeyPrevious` by hand in the new core's configuration (`override-config.yml`) before its first
start, and remove it there with the others at step 5. To go back, swap the two values again.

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
   `privkey.pem` under `letsEncrypt.tlsDir` (one folder per hostname), into a folder only you read, keeping one
   subfolder per hostname (for example `former-certs/`), readable by the OS user the tool runs as (the server's
   user, step 7). The new issuance replaces them, and step 7 needs them.
2. **Deactivate the former ACME account**, now, while the at-rest key in effect still opens its row:

   ```bash
   node bin/certificates.js retire --account
   node bin/certificates.js retire --account <account URL> --yes
   ```

   The first run lists each account of the row (its URL and ACME directory) and does nothing; the second
   deactivates the account named (repeat `--account <URL>` for each one listed: a bare `--account` with `--yes` is
   refused, so that a later run can never deactivate the account registered at step 5 by mistake; a URL that is not
   in the row is refused). The deactivation is for good (RFC 8555, section 7.3.6): the CA then refuses every request
   signed with its key, so whoever holds that key can no longer order certificates with it. **Do not go on to step 4
   until this run reports `Deactivated` or `Already deactivated` for every account (exit code 0):** step 4 removes
   the only copy of the key, and a run that failed (a CA timeout, exit code 1) can no longer be repeated after it.
   It does not touch what the cores serve: the
   certificates already issued stay valid (step 7 revokes them), and the `certRenewer` core cannot issue with that
   account any more, which steps 4 and 5 replace. Deactivating it before the new issuance costs nothing and shortens
   the window. The act is recorded in the platform trail (`admin.cli.certificates.deactivate`); run again, it reports
   the account as already deactivated. If the at-rest key was already changed, run it with `--config` pointing to a
   configuration that holds the former key (an account under neither key is listed as not deactivated, exit code 1).
   Once `drop --account` removed the row (step 4), no tool of this release can deactivate it (a backup of the platform
   store taken before, with the former at-rest key, still holds the key).
3. On every core, set `letsEncrypt.atRestKey` to a new key, without `letsEncrypt.atRestKeyPrevious`, and restart
   them. The rows now open under neither key: no core writes a certificate from them, and each core keeps serving the
   certificate already on its disk.
4. Remove the rows, so that the `certRenewer` core issues afresh, with a new private key and a new ACME account:

   ```bash
   node bin/certificates.js drop --yes --account
   ```

   Without `--yes` it lists the rows and removes nothing; without `--account` the ACME account row is kept. Narrower
   forms: `--hostname '<name>'` removes one certificate row, `--account-only` the ACME account row alone (the
   certificate rows are kept and served; a new account is registered at the next issuance). The removal is recorded
   in the platform trail (`admin.cli.certificates.delete`).
5. Force the issuance with `POST /system/admin/certs/force-renew` on the `certRenewer` core, once the removal has
   returned (or restart that core); otherwise it issues within a minute when the removed row did not open there,
   else at its next daily check. Until then a core serves the certificate already on its disk; a core started without
   one serves its placeholder certificate. The route answers `202` at once; the outcome is in `renewal` of
   `GET /system/admin/certs` (and the core's log). When a CAA record pins the former account, this issuance fails: see
   [Pinning issuance to the platform's ACME account](#pinning-issuance-to-the-platforms-acme-account-caa-accounturi).
6. Check that **every core serves the new certificate**, for example on each core:
   `openssl s_client -connect <core-address>:443 -servername <hostname> </dev/null | openssl x509 -noout -serial -enddate`.
7. **Revoke the former certificates**, with the folder of step 1, on the `certRenewer` core (or any core whose
   configuration names the same ACME directory):

   ```bash
   node bin/certificates.js retire --certificates former-certs
   node bin/certificates.js retire --certificates former-certs --yes
   ```

   The first run prints each certificate (serial, names, end of validity) and does nothing; the second revokes each
   at the ACME directory in use (`letsEncrypt.directoryUrl`, else Let's Encrypt's staging directory when
   `letsEncrypt.staging` is on, else Let's Encrypt's production directory: use the configuration of the directory
   they were issued from), reason `keyCompromise` (their private keys were readable with the exposed key), each
   request signed with the certificate's own private key, so no ACME account is needed (a CA may require that reason
   to be proven with the certificate's key; it may also refuse that key for later issuance, which the new issuance
   does not use). It refuses, and does nothing at all, when a certificate of the folder is the one now stored for its
   hostname, one this core serves (any `fullchain.pem` under `letsEncrypt.tlsDir`, and `http.ssl.certFile`, the copy
   the workers read; a configured file it cannot read refuses too), one whose stored hostname has no served file on
   this core (run it on a core that serves the certificate), or one whose names have no certificate stored yet (the
   new issuance has not happened; for a name the platform no longer has, move its folder out to revoke the others),
   and when a folder's files cannot be used (a `privkey.pem` that is not the certificate's key). A core serves the
   certificate of one hostname: when the folder set aside holds certificates of several hostnames served by
   different cores, split it and run the tool on each core with the folders of the hostname it serves. An expired
   certificate is left out, and so is an entry of the folder without `fullchain.pem`: each is listed. A revocation
   the CA refuses is reported and the others are done (exit code 1): run it again, what is revoked is then reported
   as already revoked. The act is recorded in the platform trail
   (`admin.cli.certificates.revoke`: serials, names, outcomes, never a key). Revoking before every core serves the new
   certificate makes clients that check revocation refuse the platform until the new issuance succeeds, with no way
   back if it fails: the tool does not do it. When the exposed certificates are known to be misused and you accept
   that outage, revoke them at once with an ACME client of your own, with the copied files.
8. Delete the copies of step 1.

When the former key is lost (not exposed) and the rows open under neither key, steps 3 to 5 alone apply.

#### Pinning issuance to the platform's ACME account (CAA `accounturi`)

A CAA record (RFC 8659) names the certificate authorities allowed to issue for a name; its `accounturi` parameter
(RFC 8657) narrows that to one ACME account of that CA. With the platform's account pinned, someone who can pass a
validation for a name of the platform (a forged DNS answer, a core's port 80) but holds another account gets nothing
issued; and once the pin names a new account, a former one cannot issue either, deactivated or not.

- **The account URL**: `node bin/certificates.js status` prints it on each account row of `tls-acme-account`
  (`; account https://acme-v02.api.letsencrypt.org/acme/acct/<n>`), one per ACME directory.
- **The records**: both `issue` and `issuewild` (without any `issuewild`, `issue` governs the wildcard too; publishing
  both means an `issuewild` set added later cannot leave the wildcard unpinned), at the bare domain (the names below
  it use the bare domain's set unless they have one of their own), for example in the platform's DNS:

  ```bash
  curl -X POST "https://<core>.example.com/system/admin/dns/records" \
    -H "Authorization: AdminSession <token>" -H "Content-Type: application/json" \
    -d '{ "subdomain": "@", "records": { "caa": [
      { "flags": 0, "tag": "issue", "value": "letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/<n>" },
      { "flags": 0, "tag": "issuewild", "value": "letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/<n>" }
    ] } }'
  ```

  (a write of `@` replaces the whole row: send every type it keeps; see "The bare domain in the platform store" in
  the DNS documentation), or the same records in the zone of an external DNS provider
  (`example.com. CAA 0 issue "letsencrypt.org; accounturi=..."`). The platform's check of a CAA write in its own DNS
  (`dns-caa-blocks-certificates`, 409 unless acknowledged) refuses a set whose `letsencrypt.org` records all pin
  other accounts than the stored one of the directory in use (`issue` and `issuewild` judged apart); its message names
  the pinned URLs and the stored one. While no account is stored for that directory (before the first issuance, or
  after `drop --account`), it cannot tell which account will issue: it judges the CA name alone, as for an unpinned
  record. A record in an external DNS provider's zone is not checked. When the platform also uses the staging
  directory, pin its account too (one record per account; a CA issues when any record of the set allows it).
- **When the account changes** (after an exposure, `drop --account` or `--account-only`, another `letsEncrypt.staging`
  or `letsEncrypt.directoryUrl`): the new account exists only once the `certRenewer` core registered it, at its first
  issuance with it, and that issuance fails on the pin of the former account. Let it fail once (the account is
  registered and stored; the core's log shows the CAA refusal), read the new URL with `status`, add records with the
  new URL beside the former ones, force the issuance again, then remove the former account's records. The
  platform's check passes each of these writes in its own DNS: the new URL is stored before you add it, and the set
  already stored is not judged again until it is rewritten; once the new account is stored, a set pinning only the
  former account is refused. Replacing the
  pin by `letsencrypt.org` alone for the issuance is shorter, but lets any account issue meanwhile: do not do it after
  an exposure. A resolver may serve the former records until their TTL expires: wait that long before forcing the
  issuance again.

## If a bundle may have been exposed

A version 8 bundle whose token was not used is worth nothing once `revoke-token` revoked it (or once it expired): revoke it and issue a new one; nothing below applies. Follow this section when a bundle of the earlier form (version 7 or below, issued by an earlier release) and its passphrase may have been read by someone else (a lost laptop, a shared channel, a host you no longer trust), when a version 8 bundle's token was used by a host that is not yours (the real join then fails: the token was already used), or when a joined core is decommissioned because it is no longer trusted (take it out with [`remove-core`](#removing-a-core-remove-core) first). Assume the holder has admin access on every core and can present a valid node certificate. Revoking the token does not change that. Rotate every platform secret:

1. **`auth.adminAccessKey`**: rotate it as in [Rotating the admin key](#rotating-the-admin-key) (`auth.keyRoot` first, then the new admin key on every core). With `auth.keyRoot` set no enrolled TOTP secret or stored token is affected. The key root, which a joined core holds and a bundle of the earlier form carries too, is exposed with it: change it ("Changing the key root" in [INSTALL.md](INSTALL.md)), or take the stored data off it as in [Taking the stored data off an exposed root](#taking-the-stored-data-off-an-exposed-root). A version 7 bundle also carries the dedicated TOTP and transfer-identity keys (`services.mfa.methods.totp.secretsKey`, `account.autoDeletion.transfer.identitySecretsKey`) when they are set: they are exposed with it, pinned or not; replace them as in that section, steps 2 and 3.
2. **`auth.filesReadTokenSecret`**: set a new value on every core (outstanding file-read tokens stop working).
3. **`letsEncrypt.atRestKey`**: follow "After an exposure" in [Rotating `letsEncrypt.atRestKey`](#rotating-letsencryptatrestkey): copy the former certificate files aside, deactivate the former ACME account (`node bin/certificates.js retire --account` lists it, `retire --account <URL> --yes` deactivates it; until it reports it deactivated, do not remove its row), set a new key without `letsEncrypt.atRestKeyPrevious`, issue the certificates and the ACME account afresh (`node bin/certificates.js drop --yes --account` and a forced renewal), then revoke the former certificates once every core serves the new ones (`node bin/certificates.js retire --certificates <folder> --yes`). Their private keys were readable with the old key.
4. **`platform.piiHmacKey`** (when set): rotate it with `bin/platform-pii-rotate.js` (see [INSTALL.md](INSTALL.md), "Pepper rotation").
5. **The platform database password (`storages.engines.rqlite.auth.password`) and the core-to-core key (`cluster.peerKey`)**, when set: change both on every core, without interruption. For the password: `enforce: false` everywhere (rolling), the new password everywhere (rolling), then remove `enforce: false` (rolling). For the key: `cluster.peerAuth: signed` then `adminKey` everywhere (rolling each), the new key everywhere (rolling), then `signed` and `signed-only` again (rolling each). See "Turning on the cluster credentials" in [INSTALL.md](INSTALL.md).
6. **Raft membership**: for a core id of this platform, `node bin/bootstrap.js remove-core <core-id>` on the CA holder (it also stops that core's renewals and removes its rows). Remove any other node you do not run from the Raft configuration (on the leader: `curl -s -XDELETE http://127.0.0.1:4001/remove -d '{"id":"<core-id>"}'`, with `-u pryv:<password>` when the rqlite credentials are on) and check `GET /nodes?nonvoters` on the leader. Restrict the Raft port (default 4002) in your firewall to the IPs of the cores you run.
7. **Cluster CA and node certificates**: rqlite has no certificate revocation, so a node certificate stays valid until it expires (at most `cluster.ca.nodeCertDays` for one issued by this release, a year for one in a bundle of the earlier form) unless the CA changes. Generate a new cluster CA and give every core a new node certificate: on the CA holder, move `/etc/pryv/ca/` and its TLS directory aside and run `node bin/bootstrap.js init-ca-holder` (leave `node-certs.json` beside `cluster.tokens.path` in place: `init-ca-holder` records the new certificate there and the removals it holds still apply); then re-join each other core with a fresh bundle (`new-core --id <id> --ip <ip> --replace`, transferred and consumed as in the step-by-step above, after the secrets above were rotated). `--bootstrap` replaces that core's `bootstrap-config.yml` (your `override-config.yml` is kept; on a core that joined with an earlier version, the `override-config.yml` that version wrote is moved to `override-config.yml.bootstrap-<date>.bak`: copy back any setting you added there). Restart every core, the CA holder first: rqlited reads the CA certificate once, at its start (a renewed node certificate is picked up without a restart, a new CA is not), so a core trusts the new CA only once it restarted.

Rotate in that order where you can: the cores joined afterwards then receive the new secrets.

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
2. On the original core (the CA holder), run `node bin/bootstrap.js remove-core <id>` for each removed core: it removes its Raft node, its rows and DNS entries, and stops its certificate renewals. It does not invalidate the secrets and the node certificate the removed cores received: if those hosts are not decommissioned under your control, follow [If a bundle may have been exposed](#if-a-bundle-may-have-been-exposed).
3. Change the original core's config back: `dnsLess.isActive: true`, restore `dnsLess.publicUrl`, remove `core.id` / `dns.domain`.
4. Restart — the embedded rqlited will run as a standalone node again with the same data.

No platform data migration is needed in either direction — it stays in rqlite throughout.

### Rolling back to a release before the join by certificate request

An earlier release reads the token store, runs on the node certificates in place and accepts no bundle of version 8, but renews no certificate: each core's certificate ends at most `cluster.ca.nodeCertDays` (30 days by default) after its last renewal, and a core whose certificate expired can no longer reach the others. Before rolling back for longer than that:

1. On the CA holder, set `cluster.ca.nodeCertDays: 365` and restart it.
2. Give every core a one-year certificate, the CA holder included (with its own core id): `reissue-cert <coreId>` on the CA holder, then `request-cert --token-file <file>` on that core (its own renewal would only come once a third of its current certificate has passed, up to 10 days).
3. Roll back, CA holder last. Join no core meanwhile (an earlier release refuses the bundles `new-core` of this release writes, and writes the earlier form itself).

Upgrading again later: the node certificate ledger (`node-certs.json`) is still there, untouched by the earlier release; a core whose certificate the earlier release issued replaces it at its first start, as at the first upgrade.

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

A certificate made by hand is not in the CA holder's node certificate ledger, and its key was not generated on the new core: once the core runs, its master renews it at its first run (a new key on the core, a certificate of `cluster.ca.nodeCertDays` through the CA holder's `POST /system/admin/cores/cert`, found through its core-info row marked `caHolder`, or `cluster.ca.url`), and the CA holder accepts that first renewal as the start of the core's line. Until then the `-days` above is its lifetime. Better still, generate the key and the request on the new core and carry only the request to the CA holder.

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
