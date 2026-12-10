# AGENTS.md

Welcome, agent. This file is a fast-orientation guide so you don't have to rediscover the repo the hard way. It complements `README.md`, `INSTALL.md`, `README-DBs.md`, `CHANGELOG-v2.md`, and `SINGLE-TO-MULTIPLE.md`; read those for depth; read this one first for shape.

## What this repo is

`open-pryv.io` is the v2 codebase of Pryv.io, a personal-data REST/WebSocket platform. It is a **single Node.js codebase** that produces a single binary (`bin/master.js`) and a single Docker image (`pryvio/open-pryv.io`). Registration, MFA, API, high-frequency series, previews, and the email renderer all run inside that binary as cluster workers.

Some sibling projects live in separate repos and are consumed as dependencies or downloaded as artifacts at deploy time; they are **not** bundled here:

- [`pryv/lib-js`](https://github.com/pryv/lib-js): the `pryv` npm package (JS client lib).
- [`pryv/pryv-datastore`](https://github.com/pryv/pryv-datastore): the datastore interface that custom datastore plugins implement. `events.get` reads a store through `events.getStreamed`, or, for a store that does not implement it, through `events.get` (the mall streams its result sorted by `time`; `components/mall/src/MallUserEvents.ts` `readStoreEventsStreamed`), and merges the stores of one call by time: `getStreamed` (or `get`) must return its events sorted by `time` (a number) in the requested direction (`options.sortAscending`), `skip` and `limit` applied to that order, or the merged list is out of order (and an event without a numeric `time` fails the call). Likewise a store implementing only `getStreamed` is read whole where the mall needs an array.
- [`pryv/app-web-user-account`](https://github.com/pryv/app-web-user-account): the React auth/register/password-reset web app (current reference; replaces the deprecated `app-web-auth3`).

The v1 line (pre-single-binary) is preserved on the [`release/1.9.3`](https://github.com/pryv/open-pryv.io/tree/release/1.9.3) branch and is no longer updated.

## Quick repo map

```
bin/              Entry points and admin CLIs
  master.js         Supervisor, forks cluster workers, runs rqlited, AcmeOrchestrator
  bootstrap.js      Multi-core onboarding (issue/consume sealed bundle)
  backup.js         Engine-agnostic backup + restore (JSONL + gzip; full + incremental chain)
  migrate.js        Schema migration runner (status / up)
  dns-records.js    Persistent DNS record admin
  migrate-platform.js  Move platform data between rqlite and postgresql
  check-config.js / config-to-env.js  Validate a config / convert it to an env file
  integrity-check.js Per-user integrity verification + platform DB check (--platform)
  mail.js           Mail template admin (in-process email)
  oauth-client.js   OAuth2 client registry admin (app-account and registry clients, status, purge)
  observability.js  Optional APM admin (enable / disable / set-license-key)
  admin.js          Platform setup and administrators (setup code, claim codes, roles, sessions; one access of an account revoked; managed-store root access; consent counterparties audit)

components/       Source code split by domain
  api-server/       HTTP REST API (Express), in-process dispatchers (hosted sites, HFS)
  hfs-server/       High-frequency series ingest
  previews-server/  Image preview renderer
  dns-server/       Embedded DNS server for multi-core DNS-based topology
  mail/             In-process email renderer (Pug templates in PlatformDB)
                    templates/ bundled Pug set seeded on first boot
  middleware/       Express middleware (auth, wrong-core, regSubdomainPathMap, ...)
  mall/             Data access layer (events, streams, engine-agnostic)
  cache/            Caching layer
  platform/         PlatformDB interface + config-snapshot hash drift
  storage/          Storage facade, uses the engines selected in config
  audit/            Audit logging (rows in the auditStorage engine: SQLite by default, or PostgreSQL; a row that cannot be written is counted by the audit object, never by its callers)
  business/         Cross-domain logic:
    accesses/  acme/  audit/ (audit.getSummary buckets)  auth/  backup/  bootstrap/  integrity/
    emails/  multi-email container, verification-mail policy, registration email challenge,
             sensitiveTemplates (mail templates that carry a secret). A variable a mail sender
             gives a template is named *_TOKEN, *_CODE, *_LINK, *_SECRET or *_KEY if and only if
             it carries a one-time secret (plain addresses: *_URL): the template rules
             (mail/src/templateSecrets.ts) go by the name, [MSVC] pins every sender
    mfa/  notifications/  observability/  series/  system-streams/  users/  webhooks/
  webhooks/         Outbound event delivery (optional named `scopes` filter)
  cmc/              Cross-account messaging & consent (namespace plugin, `:_cmc:`)
  oauth2/           OAuth2 authorization server (docs/oauth2.md; glue in api-server/src/routes/oauth2*)
  shared-secrets/   One-time secret hand-off by key (namespace plugin, `:_shared-secrets:`)
  errors/ messages/ test-helpers/ tracing/ utils/ externals/

storages/         Plugin tree for storage engines (npm workspace)
  interfaces/
    baseStorage/  dataStore/  platformStorage/  fileStorage/
    seriesStorage/  auditStorage/  managedStorage/  backup/  migrations/
  engines/
    postgresql/     baseStorage, dataStore, seriesStorage, auditStorage, managedStorage, platformStorage, fileStorage (low-volume attachments)
    sqlite/         per-user SQLite (baseStorage, dataStore, seriesStorage, auditStorage, managedStorage)
  shared/managedStore.ts  The `_managed` store's DataStore rules shared by both engines (v1 refusals, root parent)
    rqlite/         distributed SQLite (platformStorage default; required multi-core)
    filesystem/     attachments + previews on disk (fileStorage)
    s3/             attachments on S3-compatible object stores (fileStorage)
    influxdb/       high-frequency series (seriesStorage)
  datastores/       Custom datastore plugins (e.g. `account` for system streams)
  manifest-schema.ts  Schema for engine manifests
  pluginLoader.ts     Checks every engine's interface versions, loads it, reads `storages.<type>.engine`
  interfaces/versions.ts  Interface version per storage type (bump policy: interfaces/README.md)

config/           default-config.yml + plugins
Dockerfile        Canonical container (bundles rqlited, sharp)
test/             Integration test entry, see `just test …` in justfile
```

## Running locally

Prerequisites: Node.js 24.22.3 or later 24.x (see [INSTALL.md](./INSTALL.md): earlier 24.x releases lack the Node.js security fixes of 2026-11-10, and 24.19 to 24.21 abort on SQLite), PostgreSQL 14+ (or SQLite, bundled), [just](https://github.com/casey/just#installation).

```bash
just setup-dev-env     # prepares var-pryv/ layout + launches PG/rqlite binaries
just install           # npm install across workspaces
just start-master      # boot the single-binary cluster
```

**Tests** (from repo root, via `justfile`):

```bash
just test all                      # full suite, PostgreSQL baseStorage (default)
just test <component>              # single component, PostgreSQL baseStorage
just test-sqlite all               # full suite, SQLite baseStorage
just test-sqlite <component>       # single component, SQLite baseStorage
just test-pg-influx <component>    # PostgreSQL base + InfluxDB series (needs a running influxd)
just test-sqlite-influx <component> # SQLite base + InfluxDB series (needs a running influxd)
just test-backup-roundtrip         # bin/backup.js across engines, PG -> SQLite -> PG -> SQLite
just clean-test-data               # reset test DBs + per-user dirs
```

The series engine defaults to the base engine; `storages__series__engine=<engine>` overrides it
in any recipe (the influx recipes set it). `test-backup-roundtrip` seeds a fixture covering every
backed-up collection (events, streams, accesses, profile, webhook, attachment, HF series), then
compares the four bundles on counts and content; run it before a release and after any change to
`components/business/src/backup/` or to an engine's `exportAll` / `importAll` /
`exportDatabase` / `importDatabase`. It cleans the local test data on every leg.

The suites that start their own rqlited (`[RG2C]` two cores in api-server, `[RQMTLS]` in
`storages:rqlite`) need `bin-ext/rqlited` (`./storages/engines/rqlite/scripts/setup`; a git
worktree has no `bin-ext/`: link it from the main checkout). Without it they **fail**; set
`SKIP_2CORE=1` to skip them explicitly (the run then prints a `SKIPPED` line naming the variable).

**Production-ish single node**:

```bash
NODE_ENV=production node bin/master.js --config /path/to/your/override-config.yml
```

`NODE_ENV=test` short-circuits optional integrations (observability providers, strict startup checks). Always honour it in new code; tests must stay hermetic.

## Five architectural truths that aren't obvious from grep

1. **`bin/master.js` owns the lifecycle.** It:
   - Runs a minimal `@pryv/boiler` init to read config,
   - Spawns and supervises an **embedded `rqlited`** in both single- and multi-core mode (no separate DB process to manage; skipped entirely when `storages.platform.engine: postgresql`, the single-core diskless shape),
   - Forks cluster workers: `cluster.apiWorkers` (default 2) API workers, `cluster.hfsWorkers` HFS workers, `cluster.previewsWorker` previews worker,
   - On the CA-holder core only, runs the **AcmeOrchestrator** that polls PlatformDB for cert state (other cores poll + materialize),
   - Handles the `--bootstrap` mode used to add new cores (decrypts a sealed bundle, writes `bootstrap-config.yml` + TLS files, acks the issuer, falls through into normal startup).

   Don't add a PM2 / systemd / Docker-compose-style process supervisor around it. master.js *is* the supervisor.

2. **TLS termination is native.** api-server workers call `https.createServer(buildHttpsOptions(config), requestHandler)` and `setSecureContext()` for **zero-downtime hot-swap** on cert renewal; a certificate outside the local clock's validity window is neither materialized (`business/src/acme/FileMaterializer.ts`) nor hot-swapped (`Server.reloadTls()`), tolerance `cluster.clockSkewSeconds`. The `requestHandler` is a chain of in-process dispatchers, `adapters -> sites -> hfs -> previews -> express`: `components/api-server/src/adapterIngress.ts` forwards the configured `adapterRoutes` (`/adapter/<name>/...` on every host, to a same-host sidecar that authenticates its own traffic; on a per-user host (hosts of the form `<name>.<dns.domain>`) it names the addressed account to the sidecar with `X-Adapter-Name` / `X-Adapter-Base`, client copies in any `-` / `_` spelling always dropped, and answers `421 wrong-core` + `Retry-After` + `coreUrl` (diagnostic: the client retries the same address) for an account of another core, the host read by `addressedAccount.ts` `addressedLabelOf` (also the `/oauth2/token` / `/authorize` wrong-core guard's reader) with the username rewriter's predicate `platformLabels.ts`; see `docs/adapter-routes.md`); `components/api-server/src/hostedSitesIngress.ts` answers the configured `hostedSites` (Host `<name>.<dns.domain>`, or the `/<name>/` prefix in dnsLess) without touching the API middleware; then `components/api-server/src/hfsIngress.ts` routes `^/<user>/events/<id>/series` and `^/<user>/series/batch` to the HFS worker on `localhost:4000` and `previewsIngress.ts` the previews to their worker (both through the proxy core `workerIngress.ts`, which the adapter routes share); everything else falls through to `app.expressApp`. This is the **quick / out-of-the-box** ingress; for high-throughput installs, front with nginx (`docs/nginx-ingress-sample.conf`) and let it do the routing instead; the in-process dispatcher stays present but is bypassed because external traffic doesn't reach it.

   If you must front-proxy, wire the front's reload into `letsEncrypt.onRotateScript` in config so the front picks up new certs within the same renewal cycle.

3. **Wildcard certs are first-class.** `components/business/src/acme/deriveHostnames.ts` returns `{ commonName, altNames, challenge: 'dns-01' | 'http-01' }` from existing topology config:

   | Config | Hosts | Challenge |
   |---|---|---|
   | `dnsLess.isActive: true` + `dnsLess.publicUrl` | the URL's hostname | `http-01` |
   | `dns.active: true` + `dns.domain: X` | `X` + `*.X` | `dns-01` |
   | `core.url: https://Y/` (DNSless multi-core) | `Y` | `http-01` |

   The embedded DNS server answers `_acme-challenge.X` transiently during DNS-01; you don't need to integrate certbot or a third-party DNS API. It serves UDP and TCP on `dns.port` and answers RFC 2308 negative responses (the apex SOA in AUTHORITY on NXDOMAIN / NODATA; REFUSED for names outside `dns.domain`). It supports EDNS(0) (RFC 6891): a query with an OPT record gets an OPT back (UDP payload 1232, no DNSSEC records) and UDP answers up to 1232 octets; any UDP answer above 512 octets counts against the per-network `dns.responseRateLimit`, whatever the name.

4. **Storage engines are pluggable at runtime.** Engine choice is per-core. The config keys in `config/default-config.yml` are:

   ```yaml
   storages:
     base:     { engine: postgresql }   # baseStorage + dataStore, or sqlite
     platform: { engine: rqlite }       # platformStorage, or postgresql (single-core dnsLess only)
     series:   { engine: postgresql }   # seriesStorage, or sqlite, or influxdb
     file:     { engine: filesystem }   # fileStorage, or s3, or postgresql (low-volume attachments)
     audit:    { engine: sqlite }       # auditStorage, or postgresql
     engines:
       postgresql: { host: 127.0.0.1, port: 5432, database: pryv-node, user: pryv, password: '', max: 20 }
       # sqlite, rqlite, influxdb, filesystem, s3 also configurable here
   ```

   The `pluginLoader` reads `storages/engines/<name>/manifest.json` to see which `storageTypes` each engine provides. From code:

   ```js
   const engine = pluginLoader.getEngineModule(pluginLoader.getEngineFor('platformStorage'));
   ```

   Adding an engine = new directory under `storages/engines/` with a `manifest.json` + `src/index.ts`; the manifest declares `interfaceVersions` per storage type (see `storages/README.md`). Changing what an interface asks of engines may need a version bump: `storages/interfaces/README.md` says when. Don't reinvent; the plugin pattern exists.

   PostgreSQL is a first-class production engine for every `storageType`. `platform` defaults to rqlite (Raft consensus is what makes multi-core work); single-core dnsLess deployments in full PG mode may select postgresql instead, the diskless shape, with `storages.file.engine: s3` for attachments and `bin/migrate-platform.js` to move platform data when the topology changes. See `README-DBs.md` for the human-readable DB layout.

5. **Cluster CA lifecycle.** The first `master.js` boot on a fresh box mints a self-signed cluster CA under `/etc/pryv/ca/`. **Back that directory up immediately**; the private key never leaves the host, and losing it means you can't add or rotate cores. `bin/bootstrap.js new-core --id <name> --ip <ip>` issues a sealed AES-256-GCM-encrypted bundle + one-time join token to onboard additional cores. Bundle and passphrase travel **on different channels**. See `SINGLE-TO-MULTIPLE.md`. The bundle (version 4) also carries the two cluster credentials when the issuing core sets them: `storages.engines.rqlite.auth` (HTTP basic credentials on the rqlite HTTP API, `storages/engines/rqlite/src/auth.ts`: any new client of that API sends `basicAuthHeader` or goes through `DBrqlite`, only `/readyz` is open) and `cluster.peerKey` / `cluster.peerAuth` (signed core-to-core calls, `business/src/auth/peerSignature.ts`: a new core-to-core call builds its `Authorization` with `peerCallAuthorization`, never with the admin key directly, and its route accepts `PEER_OR_KEY` in `system-permissions.ts`).

6. **`components/tracing/` is a permanent no-op shim: keep the architectural slot, plug a `DummyTracing` instance.** Jaeger / OpenTracing / cls-hooked were removed during the v2 dependency cleanup. The 6 hot-path consumers (api-server `application.ts` / `Result.ts` / `socket-io/Manager.ts`, business `MethodContext.ts`, middleware `setMethodId.ts` / `setMinimalMethodContext.ts`) still import from `tracing`; every call collapses to a `DummyTracing` no-op (the `dataBaseTracer` export has no caller left). The hfs-server side (`components/hfs-server/src/tracing/`) follows the same pattern: `cls.ts` and `middleware/trace.ts` are no-op pass-throughs. The opt-in observability layer (`components/business/src/observability/`) is the active telemetry path and runs in parallel, *not* through this component. If a future tracer is wanted, replace the body of `components/tracing/src/Tracing.ts` with the real impl; the consumers do not need to change.

7. **External ids live in two stores.** The replicated `ext-id/<nsToken>/<valueToken>` row says
   which core holds an id; only the home core's `external_ids` table says which account. Write
   the platform row first, and treat the local primary key as the uniqueness check (two
   accounts of one core both "win" the platform row). A blinded value is a claim credential
   until linked: never log it (`maskExternalId`), never put it in a URL, never return it from a
   listing. Drift between the stores is healed by `bin/reconcile-user-cores.js --ext-ids`, run
   per core. "Holds" means both: the platform row names the home core AND the local row names
   the account. In forced mode the auth-request accept is the only gate (the page mints the
   access; the server decides whether the app receives it): `routes/reg/externalIdCheck.ts`
   binds the posted token to the posted username through the shared `accessLoader.ts`, then
   asks the home core. Code: `components/platform/src/externalIdIndex.ts`,
   `components/business/src/external-ids/`.

## Common pitfalls for agents

- **Don't assume a single engine.** The engine plugin tree lets operators choose between PostgreSQL (default) and SQLite for `baseStorage` / `dataStore` / `auditStorage`; contributions that hard-code either inside business logic will get rejected. Use `pluginLoader.getEngineModule(pluginLoader.getEngineFor('<storageType>'))`.
- **Don't add an APM agent at `require()` time unconditionally.** Observability (APM) is opt-in via the pluggable provider façade; the agent is bootstrapped by `bin/_observability-boot.js` only when a provider is explicitly enabled (admin CLI: `bin/observability.js`). Always honour `NODE_ENV=test` as a no-op.
- **Don't introduce a second TLS terminator.** See truth #2.
- **Don't hot-wire cert rotation with `fs.watchFile` or cron.** Use the existing `AcmeOrchestrator` → `acme:rotate` IPC → worker `reloadTls()` path.
- **Don't ship multi-process orchestration shims** (PM2, runit, supervisord configs). master.js replaces those. If you need to restart a worker, master.js already does it (see `cluster.on('exit', ...)`).
- **Server-side event writes keep the tracking properties.** An event the server writes outside the events API (a plugin, a tool) gets `created` / `modified` / `createdBy` / `modifiedBy` filled by `mall.events.create` (`system` as the author); an UPDATE does not: set `modified` (write time) and `modifiedBy` (`'system'`, or the acting access) yourself, or `modifiedSince` sync clients never see the change. Remediation tools keep the authors they read (the scrubs and restore keep all four stamps; the HF duration repair refreshes `modified` only). `bin/events-stamp-backfill.js` repairs rows written without them. Streams differ: `mall.streams.create` fills the missing four the same way, `mall.streams.update` fills a missing `modified` / `modifiedBy` (`system`), and local streams stored without them read with the datastore "unknown" defaults (`MallUserStreams.ts`). Streams need no backfill tool: `streams.get` has no `modifiedSince`, so the read-side fill is complete.
- **Release image scan: unblock a gated tag with a fix, not an ignore.** The tag build (`docker-build`) and the manual `docker-build-check` scan the built image with Grype and fail on a critical finding that has a fix. By location: an OS package: re-run the build (no build cache: `apt-get upgrade` picks the fix up) or re-pin the base digest (never below Node 24.22.3, see the `Dockerfile` header); `/app/bin-ext/rqlited`: bump `RQLITE_VERSION` and both sha256 in `Dockerfile` and `storages/engines/rqlite/scripts/setup`; `/app/node_modules`: bump the dependency. Only a finding unreachable in this image goes in `.grype-image.yaml` (id + package + location, with the reason); run `docker-build-check` (workflow_dispatch) before tagging.
- **Don't rename `.github/workflows/ci.yml`.** The images are signed with cosign by that workflow, and the Exoscale Marketplace template ([ops-image-exoscale-open-pryv.io](https://github.com/pryv/ops-image-exoscale-open-pryv.io), `image/opt/pryv/resolve-image.sh`) verifies the signer identity `https://github.com/pryv/open-pryv.io/.github/workflows/ci.yml@refs/tags/<tag>`. A renamed or moved workflow makes every template's first boot refuse the image until the template is rebuilt with the new path.
- **Access tokens and session ids are never stored in clear.** The engine classes (`AccessesPG` / `AccessesSQLite`, `SessionsPG` / `SessionsSQLite`) store a keyed hash (the only lookup key) plus an encrypted copy, and hand items with the clear `token` (and take and return clear session ids) to everything above them; the keys come from `business/src/accesses/tokenProtection.ts` (`auth.accessTokensKey`, else `auth.adminAccessKey`). Query and update accesses by `token` through the storage methods only: never write SQL or JSON paths on the token (the `token` column stays NULL), never compute a token hash elsewhere. A new engine or raw access path must keep that contract. Rows under another key refuse the start; `bin/access-tokens.js` re-keys or rolls back. The engines never store the access `integrity` in clear either (it is an unkeyed hash of the access, token included): it is sealed in its column (`sealed:<kid>.<envelope>`) and opened on read, so never query accesses by an `integrity` value, and never copy that hash anywhere else (the audit record of an access write carries the key only). A deleted access and the history rows of a deleted access hold no token. The endpoint of a pending deletion notice is sealed the same way. The token-bearing endpoints a consent (CMC) relationship calls the other account with are the server-only access property `peerEndpoints` (one sealed value bound to the account and the access row: PostgreSQL column `peer_endpoints`, written by an update by access id only, SQLite key `peerEndpointsEnc`), never part of `clientData` (which names them without their token), never returned by the API (`composeWireAccess` drops it) and not covered by the access integrity; CMC code reads and writes them through `components/cmc/src/peerEndpoints.ts` only. A webhook signing secret is sealed in its column too (`webhook-secret:<userId>`); one that does not open reads as `secret: null` with the webhook `inactive`. The delegation plugin's records keep their credentials (`notifyApiEndpoint`, `controlApiEndpoint`, `capabilityUrl`) sealed in the event content (`components/delegation/src/recordSeal.ts`): read and write them through `components/delegation/src/store.ts` only, never through a raw events read, and hand a deletion the record as stored.
- **Don't write PlatformDB directly.** Go through `components/platform/`: it enforces config-snapshot hashes and cluster-wide semantics. Bypassing it silently desyncs cores.
- **One predicate for "a name the platform answers itself".** `api-server/src/platformLabels.ts` (this core's configured names, then `platform.isNameRoutedByPlatform`, which covers every core's ids, static entries, issuer labels via the advertised `dnsNames`, runtime DNS records and hosted sites) is what the username rewriter skips and what a per-user OAuth audience (`https://{username}.<host>/...`, `components/oauth2/INTERNALS.md` "Per-user audiences") may never bind to. Reuse it; don't build another list. A per-user audience is bound to the signed-in account only at `/offer` and `/accept` (and re-checked on the token exchange's home core): never trust `login_hint` or a request Host for it.
- **The issuer comes from configuration, except one host class.** `oauth2/src/issuer.ts` derives the configured issuer and never reads a header. The one exception is `oauth.perUserIssuer` (opt-in): an account's own host served by this core is its own issuer, decided by `api-server/src/routes/oauth2/perUserIssuer.ts` with `addressedLabelOf` (the adapter ingress's reader) plus the name-to-core row, and handed to the oauth2 routes as `perUserIssuerOf`. Codes, refresh rows and signed states record such an issuer and are redeemed only there. Don't add another host-derived issuer path; introspection, revocation and the token exchange keep the configured issuer in their answers on purpose (their client-assertion audiences follow the request issuer, like `/token`).
- **Don't trust silence from the logs when debugging a test.** Under `NODE_ENV=test` the console is off (`logs:console:active: false`) and the async file transport loses whatever is still buffered when mocha force-exits (`exit: true`), so a server-side error can leave no trace at all: "no log line" does NOT mean "did not happen". Read **`components/<component>/var-pryv/logs/test-sync.log`**: `logs:fileSync` (see `components/boiler/src/logging.ts`) appends synchronously at `warn`+ and survives force-exit. Keep it at `warn`/`error`: sync writes cost an fs call each, and extra I/O can mask the timing bug you are chasing (`LOGS=info` is especially good at hiding races). If you add a new swallow site (`catch { return null }`, a sanitised 500), record the real error on the server trail, never toward the client.
- **CMC access-state-mutating triggers are gated: two distinct gate shapes.** `consent/accept-cmc` (mint) + `consent/scope-update-cmc` (widen) are personal-token-only at `events.create` (`components/cmc/src/cmcAcceptAccessGate.ts`) AND chain-checked in `handleAccept` / `handleSystemScopeUpdate`. `consent/revoke-cmc` (delete) is NOT in the personal-token gate: `handleRevoke` runs `AccessLogic.canDeleteAccess(target)` per delete (honours the `selfRevoke` feature permission so the relationship's data-grant access can self-revoke). Apps without a personal token use `pryv.cmc.requestAccept(...)` (lib-js `@pryv/cmc` ≥ 3.9) or `requestScopeUpdate(...)` to hand off to `app-web-user-account`'s `/cmc-accept` / `/cmc-scope-update` page. There is no `requestRevoke` hand-off; revoke goes through the standard access-permission rule. Don't relax the mint/widen gate to make a test pass; it exists to enforce user-presence at the moment access is created or widened. The plugin-managed access exemption (`clientData.cmc.kind === 'capability'` / `role === 'counterparty'`) is how cross-platform delivery still works; don't widen it. See `components/cmc/INTERNALS.md` "Access-state-mutating triggers: token-class + access-permission gates" for the full story. A relationship's `features` are resolved server-side from the offer (`components/cmc/src/features.ts`; the accept may only narrow them) and decide provisioning: no chat stream or chat permission without chat, and a counterparty's direct chat / alert / ack write is refused with 403 by `createCounterpartyFeatureGateHook`. Don't take `features` from the accept as is.
- **CMC group accounts: the member access mint is synchronous and never retried; every CMC delete is the route deletion.** A membership (`clientData.cmc.role: 'member'`, a peer for protocol deliveries, NOT exempt from the accept gate) writes `consent/member-access-cmc`; the group's core mints a `shared` child on the patient's core through the `app` grant and answers its endpoint once in the `events.create` response (`DispatchResult.response`, never stamped, logged or snapshotted; the type is in `NEVER_ENQUEUE_TYPES`), with idempotency keyed by the hidden ledger `:_cmc:_internal:members` by id, never by name; every way a membership ends goes through `memberSweep.ts`. Plugin deletes go through `mallAccessesAdapter.delete`, wired to `api-server/src/methods/helpers/accessDeletion.ts` (soft delete with every side effect of `accesses.delete`): never remove an access row directly. See `components/cmc/INTERNALS.md` flows 15 and 16.
- **CMC: a counterparty's `user@host` is never taken from content alone.** `handleAccept`, `handleIncomingAccept` and `handleIncomingBackChannel` take a peer's identity only through `deps.verifyCounterparty` (`business/src/outbound/peerIdentity.ts`, wired by `api-server/src/methods/helpers/cmcCounterpartyVerifier.ts`): the endpoint must be `template(username)` of the named host (own `service.api`, a `cmc.trustedPeers` pin, or the host's anchored service information). Without the dep every claim is refused; the cmc unit suites load a stub from `test/_verifier.js`, api-server suites answer remote hosts through the peer transport seam (`setPeerTransportForTests`), never a socket. Don't add a bypass or a warn-only mode: `cmc.trustedPeers` is the only escape hatch. An offer is valid only in its own `:_cmc:_internal:offer:<capabilityId>` stream (no token writes there). On the requester side `deps.confirmGrant` (`access-info` with the granted token) must find a grant minted for this account before any relationship is recorded or re-paired; both deps have test seams active only under `NODE_ENV=test`. `cmc.allowedPeerHosts`: every new CMC delivery or lookup path takes `deps.peerPolicy` and judges the host first (`cmc/src/peerHostGate.ts`); a call that ends a relationship passes `purpose: 'revocation'` and is never judged.

- **Account delegation guards: don't relax them.** A delegate token (and any access created with one) acts on the controlled account, so the delegation plugin (`components/delegation/src/hooks.ts`) keeps a server-owned lineage: `accesses.create` stamps `clientData.delegation = { kind: 'delegated-child', relId, delegate, viaAccessId }` from the authenticated access only; a client-supplied `delegation` key is refused on create and update (also with `delegation:active` off, so nothing written then is trusted once it is on), and the marker is preserved across `clientData` updates. Detach deletes the delegated-child accesses of the relationship; it does not revoke the relationship credentials of other accounts (CMC endpoints in the account's `:_cmc:inbox`, a membership's endpoint included) the delegate already read: the account rotates them by ending the relationship and creating it again. A delegation-derived access may not create a durable grant through a path that records no lineage: OAuth2 consent accept (`routes/oauth2.ts`, `403 access_denied`), CMC `consent/scope-update-cmc` / `consent/request-cmc` (`400`, `delegation-grant-requires-owner`) and the `/reg/access` shared-secret hand-off (`routes/reg/credentialHandoff.ts`, falls back to inline delivery). The CMC `consent/accept-cmc` is the one storage-direct grant path that records lineage, so a delegate may write it: `handleAccept` copies `delegation.lineageOf(triggerAccess)` onto the data grant and checks the relationship before and after the mint, `content.approvedBy` is server-stamped and, with `ownerConfirmedAt` / `withdrawal`, server-owned (`components/cmc/src/acceptServerOwnedFieldsHook.ts`; `withdrawal` is written on every teardown path, `accesses.delete`, `consent/revoke-cmc` by either side and detach, by `components/cmc/src/acceptWithdrawal.ts` and the detach, first writer wins), and detach deletes such grants (or, on the owner's review, keeps them without the marker) and notifies the requester. Lifecycle guards exempt exactly `kind === 'delegated-child'`; don't widen that exemption, and stamp lineage on a new grant path before letting a delegate token use it (see `components/cmc/INTERNALS.md` "Accept by a delegate"). No delegation chains: a delegated session (a personal access with any `clientData.delegation` marker) is refused the acts by which its account would act as a delegate of another account (`delegations.getToken` / `acceptAttach` / `createAccount`, the `CHAIN_REFUSED_METHODS` list in `methods/delegations.ts`, `403 delegation-chain-not-allowed`; every client-facing `delegations.*` method goes through `clientGate`, which refuses at boot an id that is in neither `CHAIN_REFUSED_METHODS` nor `DELEGATED_SESSION_OPEN_METHODS`, so place a new method on purpose), and the plugin-owned marker accesses (control, notify, invite capability, delegate token) are internal credentials: `accesses.get` / `accesses.getOne` (history included) return them without `token` / `apiEndpoint` to every caller but the access itself (`mayShowCredentials` in `methods/accesses.ts`). App ids starting with `delegation:` name delegate tokens (`DELEGATE_APP_ID_PREFIX` in `components/delegation/src/constants.ts`): sign-in and registration refuse them (`commonFns.refuseReservedAppId`), since a session is matched by account and app id; a new method that opens a session named after a client app id needs the same step. Account deletion tears down what the account's relationships left on other accounts before erasing it: plugins register a step with `business/src/auth/deletionTeardown.ts` (delegation: `releaseRelationship` on this core, `controlled-side/release` to another; CMC: the revoke to each counterparty). A new relationship type that leaves a credential on another account needs such a step. A created account its delegate could not record is removed only through `handleUndoCreation` (`components/delegation/src/createAccount.ts`; same core directly, another core through `controlled-side/undo-creation` with the control access), which erases nothing once anyone used the account (a delegate token, any other access ever, a password reset, an address proved by its holder) or after `UNDO_CREATION_WINDOW_SECONDS`, and checks again once the erasure is recorded: keep every such check when touching it. Delegation records are read by status or by relationship id through `components/delegation/src/store.ts` (`readAllStored`, `find*`, the `status` / `relId` options): any account can send another one pending invites, so never add a lookup that reads "the first N records of any status", and never answer "not found" from a read that was cut (`truncated`). The invite handler's deps (with its pending-invite limit) come from `buildSystemInviteDeps` (`methods/helpers/delegationInvites.ts`) only, for the same-core delivery and the core-to-core route alike.
- **Account auto-deletion and transfer: never answer the beneficiary's identity, never store a link.** `account.autoDeletion` (setting: an account field; schedule and transfer record: key-value rows under `:_autoDeletion`; sweep: `business/src/autoDeletion/sweep.ts`) erases or transfers accounts unattended. The transfer beneficiary's name and date of birth live encrypted in their own account field (`autoDeletionTransferIdentity`), are erased with every version (`deleteAccountField`) and are never returned by an API method (the setting carries `identityGiven` only); a reading method for operators is deliberately not built, and the owner notice promises it is logged and reported to the owner when it is. Claim and decline links are HMACs over a per-transfer salt (`business/src/autoDeletion/transfer.ts`): store the salt, never the token. The claim acts on the owner's behalf only through `helpers/transferDelegation.ts` (registered by the delegation methods); setting or changing a transfer needs the account password, like arming a schedule. An administrator stops a pending deletion with `POST /system/admin/auto-deletion/clear` (`system.autoDeletion.reset`, `helpers/autoDeletionAdminReset.ts`): the schedule restarts by default, the holder's own setting goes only with `removeSetting` (their own erasure request). The sweep never writes its schedule row over one changed since it read it (`save` in `processAccount`), reads the setting, the row and the transfer record again right before an erasure, a claim window or its end (`checkUnchanged`), and a last time once the erasure is recorded as in progress (`confirm` of `Deletion.eraseAccount`): keep these checks in front of any new irreversible step.
- **A managed `shared` access never outlives its managing `app` access.** The expiry chain treats a missing expiry as "never": create gives such a shared the app's `expires`, clearing it or narrowing the app over a never-expiring child is refused (`components/api-server/src/methods/accesses.ts`), and `MethodContext.checkManagingAccessExpiry` refuses a never-expiring shared once its app expired; webhooks apply the same rule before firing (`business/src/webhooks/repository.ts` `accessIsUsable`). Resolve the managing access with `managingAccessBase(createdBy)` (`business/src/accesses/refs.ts`): an app authenticated with a caller id records `createdBy` as `<id> <callerId>`.
- **Feature permissions (`{ feature, setting: 'forbidden' | 'allowed' }`, default allow):** `selfRevoke` (cannot delete itself), `secretSharing` (cannot create one-time shared secrets), `webhooks` (cannot create / update / test webhooks; the webhooks it owns stop firing, checked in `accessIsUsable`), `accessCreation` (cannot create accesses nor webhooks; still manages the accesses it created, `AccessLogic.canManageAsChild`), `selfAudit` (no read permission on its own audit stream `:_audit:access-<id>`). The set is closed (`permissionSet.ts` `FEATURE_PERMISSION_NAMES`): an unknown name is refused where permissions are submitted (`normalizePermissions(…, { knownFeaturesOnly: true })`, the access schema at creation, the pre-checks of `accesses.create` / `update` / `checkApp`, the CMC content hook for offers and scope requests / updates unless a peer delivers them), while stored rows are read as they are (`isFeaturePermission` checks the shape only: keep it so, it classifies stored grants in merges). `secretSharing`, `webhooks` and `accessCreation` are handed down to every access the restricted one creates by `AccessLogic.inheritRestrictions` (list in `permissionSet.ts` `INHERITED_RESTRICTION_FEATURES`); `selfRevoke` only refuses a child asking for `allowed`.

- **Every `/system` route goes through one gate and one table.** `middleware/src/adminAuth.ts` authenticates the admin key (subject to `auth.adminAccessKeyScope`), an administrator session (`AdminSession`) or a setup session (`SetupSession`) against the route's entry in `api-server/src/routes/system-permissions.ts`; a refusal answers 404. A new `/system` route needs an entry there (a test fails without it) and its method id in the audit lists (`components/audit/src/ApiMethods.ts`). Administration state (setup state, codes, sessions, `admin-role/<userId>`) lives in `components/business/src/admin/`: codes and tokens are stored by their SHA-256 only, never in clear, and the last lasting `owner` grant is never removed without `force` (`roles.ts` `LastOwnerError`). The built-in setup page (`api-server/src/routes/setup-page/`) is plain files under a strict CSP: no inline script or style, no external resource. See `docs/setup-and-administrators.md`.

- **`:_shared-secrets:` items are ordinary events with server-owned semantics; don't reach them through the plain events/streams API.** The shared-secrets plugin (`components/shared-secrets/`) stores each one-time secret as an event under `:_shared-secrets:<accessId>`; the only supported entry points are `POST /shared-secrets`, `/shared-secrets/retrieve` (unauthenticated, key in the body, NEVER the URL), and `/shared-secrets/status`. Guards refuse creating/updating/moving a `shared-secret/item` or hand-editing the namespace streams; `events.delete` on a pending item discards it, on a terminal item purges it. The consume is a real compare-and-set (`mall.events.update({ onlyIfNotTrashed })`); don't replace it with a read-then-write, one-shot depends on it. The secret + any signature passphrase are scrubbed on transition and kept out of event history (`{ skipVersioning }`); don't add a code path that persists them past `pending`. The namespace is deny-by-default for non-personal accesses across `canGetEventsOnStream` / `canCreateEventsOnStream` / `canListStream` incl. the root; don't add a predicate that lets a `*` grant resolve onto it. See `components/shared-secrets/{README,INTERNALS,IMPLEMENTERS-GUIDE}.md`.

- **A value of the platform store never breaks a core** (`components/business/src/platformConfig/`). A key enters `SCHEMA` with a closed, bounded JSON schema, after a check of every reader (`appliesAt`: read at use, or captured at boot), and is classified `platform` in `effectiveConfig/classification.ts`. What a schema cannot say goes in `crossCheck` (the area's `describe*` function): it refuses a write, and at each load a row it refuses on this core's own values is not applied there (`applyRows`), so no boot check nor reader meets an invalid row. `ownerOnly` for the sign-in settings and pages, the allow-lists and whatever adds an administration origin, `portalOrigin` for what `allowedPortalOrigins` reads (lockout guard). Each new key is added to `config/lockdown-profiles/gitops.yml` (`[LK18]`) and, when a boot check requires a local value, to `BOOT_REQUIRED_KEYS`. `restart` means "read by the workers after their scope load": an API worker loads the scope after `app.initiate()` (storages, the express app), so a value captured there (a module constant of `business/src/integrity`, `storages.contentIndexes`, a parser built in `expressApp.ts`, the mall and its stores, built by the events routes' attachment middleware) never follows a row; build it lazily, read the value at use (the mall hands the stores a `versioning` object read at each access), or leave the key out, and prove it with a test that observes the behaviour in a process built before the row (`[PDX11]`, `[PDX12]`), not only `restartPending`. Keys whose row would let an administration session weaken the record of its own acts or the proof of erasures (`audit.*`, `accountErasure.ledger.enabled`), or open a core's private network (`webhooks.allowedPrivateHosts`), never enter `SCHEMA` (`NOT_IN_STORE`, `[PCD5]`, `[PCD6]`). `accountErasure.ledger.retentionDays` has a `localCheck` relative to each core's files (a row applies there only when it is at least the files' value) and a `lengthenOnly` check on the row in force, run inside the compare-and-set of `setEntry` / `unsetEntry` (a lower value, 0 to days, or a deletion throws `LengthenOnlyError`, API 409 `platform-config-lengthen-only`); keep both: the first covers rows put straight into the store, the second the writes. The only way past it is `WriteOptions.allowShortening`, set by `bin/platform-config.js --shorten-ledger-retention` (a core's shell, recorded in its platform trail as `admin.cli.platformConfig.ledgerRetentionShortened`): never pass it from an API method nor read it from a request. A limit of an unauthenticated path (mail budgets, cool-downs) takes a schema floor in the store and `stepUp`, so a row cannot turn it off. Something the master builds once from store-backed keys follows them through a reload hook (`platformConfig/master.ts` `onLoad`, called after each load of the scope; the certificate orchestrator through `acme/acmeSwitch.ts`, `[PSV6]`, `[PSV10]`): `[PLCS13]` only sees literal reads, so check the master's readers by hand. The HFS and previews workers load the scope before they serve and check it every `platform.configPollSeconds` (a value they capture at boot, `service.eventTypes` for HFS, is still `restart`); a value the storages capture when they start never follows a row (the session and reset lifetimes are handed to the engines as functions read at use). A sign-in policy key carries `floor` (its order): a row laxer than the value this core's operator set (any layer but the store and the shipped defaults, `operatorLocal`) is not applied there (`rowNotApplied` reason `floor`, the list answers `clampedBy`); keep the defaults out of it, and give a key whose "off" value would weaken a protection a schema that refuses that value (the files may still set it); a limiter key's schema stops at the shipped default on the lax side (`SHIPPED_POLICY_DEFAULTS`, the floor is per key, so rows on sibling keys must not add up below the defaults). Rank an operator value as its readers read it (`operatorValue`, `floorRead` when the reader falls back on a default of its own) and fail closed on one without a rank; a files-report line of a `floor` key is `floor`, never `removable`.
- **The managed store (`:_managed:`) is the platform's, not the account holder's: a personal token has no shortcut there.** Built-in store `_managed` (mounted when `managedStorage.active`; storage type `managedStorage`, PG tables `managed_*` or per-account SQLite files under `storages.managed.sqlite.path`, never inside the users directory) holds per-account streams and events the platform owner controls. Rights come from two sources only, both resolved in `components/business/src/accesses/managedStorePolicy.ts` and applied in `AccessLogic` **before** the `isPersonal()` shortcut: **platform accesses** (ordinary accesses with the server-owned marker `clientData.managedStorage`: the root `{ role: 'root' }`, an `app` named `platform:root` minted by `POST /system/admin/managed-storage/accounts/:username/root`, and its `shared` children `{ role: 'child', rootId }` created by the root through `accesses.create`; helpers in `business/src/accesses/platformAccess.ts`) and the **user policy** (`managedStorage.userAccess.permissions`, platform store, read at use, fail closed). Three invariants the tests pin: (1) every non-platform access, personal included, gets at most the narrower of its own grant and the policy, decided at evaluation time whatever path created it; (2) creating or updating an access above the policy is refused, so no access shows a grant it cannot use; (3) a platform access reaches the managed store only (no stream permission outside it, no webhook, shared secret nor `randomAlias`), is invisible to every other access of the account (list, getOne / update / delete answer `unknown-resource`, no `accessesChanged`), and the marker is never taken from a body (refused on create and update, stamped from the authenticated access, kept on update; `platform:` names reserved). The store is not in `*`, never in an implicit `events.get` nor root `streams.get`. **Never add an `isPersonal()` check that can be reached with a `:_managed:` id** (judge `canonicalStreamId`, alias spellings route to the store too); the audit of the existing sites is why every `can*` method tests `isManagedStream` first. At erasure the data outlives the account (`retainManagedData` step in `business/src/auth/deletion.ts`, after `deleteAuditData`, logic in `business/src/managedStorage/retention.ts`; ledger field `managedData`); retained data is reached only through `/system/admin/managed-storage/retained/*` on the core that held it (`api-server/src/methods/systemManagedStorage.ts`, helpers `methods/helpers/managedStorage{Accounts,Retained}.ts`), expired by the pass after the auto-deletion sweep (`autoDeletionSweep.ts`). Each core has its own managed location: liveness is judged on this core only. Backup sections are optional, feature-detected reader / writer methods (`storages/interfaces/backup/`). See `docs/managed-storage.md`.
- **Account limits sit in the API method chains, on what the call sends.** Field sizes (`limits.fields`, `limits.accesses`, `limits.events.maxAttachments` / `maxContentBytes`; `helpers/accountLimits.ts`) and the account quotas (`limits.account`, off by default; `helpers/accountQuotas.ts`) are steps of `events.create` / `update`, `streams.*`, `accesses.create` / `update` / `checkApp` and `profile.update`. What the platform writes itself (mall-direct or storage-direct: consent plugin, delegation, sessions, shared secrets, restores) never passes there: keep it so, with no exemption flag on the context. A new API method that creates events or accesses, or stores a free-form client field, needs the step. Caps apply to new writes only (an update is refused when it grows a field already over the limit); a quota never blocks a read, an update, a deletion, a sign-in, nor the end of a relationship (`passesFullAccount`: a bounded number of small events per relationship, link or writer, counted in the storage, never an allowance on the total, which would block an account far above a lowered quota; `leavesFullAccountClass` keeps an update from turning one into an ordinary event); an OAuth consent is refused before its first write (`requireRoom`); a figure that cannot be counted refuses the creation.
- **The platform trail loses records only as an oldest prefix, and only after the record of the loss is written.** Retention (`audit.platformTrail.retentionDays`, per core, files only) goes through the optional `UserAuditDatabase` methods `pruneRange` (read the prefix first) and `pruneThrough` (remove up to that boundary, order `time, id`); the pass (`audit/src/platformTrailRetention.ts`, wired in `api-server/src/methods/helpers/platformTrailPrune.ts` after the managed-storage retention pass) writes `admin.platformTrail.pruned` before it removes anything and removes nothing when that record cannot be written or would not be kept. Never add a selective delete on the trail, nor reorder record and removal: a future hash chain of the trail is anchored at a prefix cut. `bin/admin.js audit export` is the archive path (JSON Lines + manifest with SHA-256, recorded as `admin.cli.trail.exported`); `deleteUser` on the trail stays refused. Every removal goes through `prunePlatformTrail` (the daily pass with `trigger: 'pass'`, `bin/admin.js audit prune --before` with `trigger: 'cli'`): it refuses a cut later than `latestCutAllowed` (the retention, else 30 days), honours `audit.platformTrail.pruneOnlyExported` (cut no further than the gapless union of the recorded export ranges, `exportedUntil`; a failed read of the exports fails the run, never reads as covered), and takes the run window `trail-prune-run/<coreId>` so the pass and the command never run at once. Do not give the command its own removal path.

## TypeScript conventions

Naming: a bare `Xxx` is a canonical type defined once and imported (`import type`); `XxxLike` is a *local structural* model of just the members a file actually uses; `XxxRow` is a storage-engine row shape (snake_case columns); `Wire`/`Raw` prefixes mark unparsed wire shapes before normalization. Use the **most precise real type available**: `unknown` only for genuinely-opaque pass-through and runtime-validator inputs, never as a shortcut when a real shape exists. Explicit `any` fails lint (`just lint-ts-any`, part of `just lint`); the few legitimate escape hatches carry a justified `eslint-disable` comment in place; read them before adding a new one. Don't add field initializers (`= ''`, `?? 0`) just to satisfy the compiler: they silently change undefined-by-default runtime semantics; use `field!: T`, `field?: T`, or an explicit union instead. Gates: `just typecheck` (tsc, `strict: true`), `just type-coverage` (floor 81%), and the open-index-signature ratchet (`scripts/open-type-ratchet`, part of `just lint`): `[k: string]: unknown` disables typo detection on reads, so the site count may only go down; enumerate a new shape's fields unless the openness is load-bearing (dynamic key access, passthrough, the open event data model).

### Canonical type homes: import, don't redeclare

| You need | Import from |
|---|---|
| `Event`, `Stream`, `Access`, `Permission(Level)`, `StreamPermission`, `FeaturePermission`, `AccessType`, `Webhook`, `UserId`, `HttpHeaders`, `ApiResult`, `StreamQuery` (API/wire shapes) | `business/src/types/public.ts` |
| `StoredEvent`, `StoredStream`, `StoredAccess`, `StoredPermission`, `SessionData` (storage-side shapes) | `storages/interfaces/_shared/domain.ts` |
| `Callback`, `UserOrId`, `StoredItem`, `Query`, `UpdateData`, `FindOptions`, `EventsQueryState` (storage plumbing) | `storages/interfaces/_shared/types.ts` |
| `Mall`, `MallEvents`, `MallStreams`, `MallTransactionLike`, `DataStore`, `StoreSupports` | `components/mall/src/types.ts` |
| `Logger`, `LogFn`, `ConfigLike` | `@pryv/boiler` (components and engines; `storages/interfaces/**` use the mirror pair in `_shared/types.ts`, contract files stay boiler-free) |
| `SqliteDb`, `SqliteStmt<Row>`, `SqlParam` | `storages/engines/sqlite/src/types.ts` |
| CMC views: `MallLike` groups, `CmcAccessLike`, `CmcClientData`, `OutboundDeps`, `FetchLike` | `components/cmc/src/_types.ts` |
| Storage contracts (`UserStorage<T>`, `Sessions`, `UserAccountStorage`, `UserAuditDatabase`+`AuditEvent`, `BackupReader`+`BackupManifest`, …) | the `storages/interfaces/<kind>/` file that defines them |

**Three layers, never merged:** wire (`Event`, what the API returns), stored (`StoredEvent`, what flows through interfaces and the mall, carries `headId`/`deleted`/`endTime`), engine row (`XxxRow`, per-engine, converted at the `toDB`/`fromDB` boundary). If your shape genuinely differs from all three, it's probably a narrow view; name it `XxxLike` and keep it local.

**Lint-enforced, one type name, one meaning:** every noun in this table is guarded by `no-restricted-syntax` in `eslint.ts-any.config.js` (part of `just lint`): declaring a local `type`/`interface` with a canonical name fails lint with a pointer to the canonical home. A local structural view gets its own name (`XxxLike`), an engine row `XxxRow`, a domain-distinct concept a real name of its own (e.g. `SeriesQuery`, not `Query`). When several shapes compete for a bare noun, the API-facing (wire) shape owns it. When adding a row to this table, add the noun to the `CANONICAL_NOUNS` block in the config.

### Patterns

- **Method-context scratch fields**: api-server method chains refine the context as `type MethodContext = BaseMethodContext & { myField?: T }` with *named, typed* fields, never `[key: string]: any`. A field written by one component and read by another belongs on the base `MethodContext` class. Mid-chain reads of step-populated fields use one capture with an invariant comment: `const x = context.x!; // Invariant: <populating step> ran earlier in this chain.`
- **DI-seam narrow views**: modules that receive dependencies for fake-based unit testing (CMC handlers) type them with the shared narrow views (`cmc/src/_types.ts`), not the full interfaces.
- **Typed require handles**: when a `require()`d module erases a useful signature (e.g. a `: never` throw helper), re-bind it: `const m: typeof import('./m.ts') = require('./m.ts');`. This applies to **class extends too**: `class X extends require('./Base.ts').Base` makes the parent `any` and silences ALL override-compatibility checking; re-bind the require (`const { Base } = require('./Base.ts') as typeof import('./Base.ts');`) so the inheritance seam is checked.
- **Generic storage bases**: `BaseStoragePG<T>` / `BaseStorageSQLite<TItem>` are generic over the stored item shape and declare `implements UserStorage<T>`. Collection subclasses bind their item type (`extends BaseStoragePG<StoredAccess>`); free-form collections (profile) stay on the default `StoredItem`. Override callbacks carry `T | null` to match the base contracts; don't strip the `| null`.

## Config precedence

`@pryv/boiler` layers configs (lowest → highest; order set in `components/boiler/src/config.ts`):

1. Hard-coded logging defaults in the boiler
2. `config/default-config.yml` (committed defaults)
3. `config/plugins/*` and the other extras a process registers (derived values like system streams, async sources)
4. `${NODE_ENV}-config.yml` or the file passed via `--config <path>`
5. Environment variables: boiler uses `__` (double underscore) as the nested-key separator (e.g. `auth__adminAccessKey=…` sets `auth.adminAccessKey`). See `@pryv/boiler` for the exact mapping rules.
6. Command-line arguments (argv)
7. The `test` scope: empty outside tests, filled by the test harness (`injectTestConfig`)
8. `bootstrap-config.yml` at the baseConfigDir (written by `master.js --bootstrap` on core join; replaced by a re-join)
9. `override-config.yml` at the baseConfigDir (the operator's; never written by the server). Items 8 and 9 are skipped when `skipOverrideConfig` is set (the default under `NODE_ENV=test`)
10. The `platform-store` scope: platform-wide rows of the platform store, loaded once the storages are ready and replaced on each change. **A row there wins over `override-config.yml`.**
11. The `memory` scope: values set at run time with `config.set()`

Understand this before debugging why a setting "isn't taking effect". `GET /system/admin/config/effective`
(admin key) answers the merged result with each key's source layer, secrets redacted.

**Adding a configuration key:** classify it in `components/business/src/effectiveConfig/classification.ts`
(shown, URL origin only, secret or opaque; scope `platform` or `core`). The unit test `[CFC1]` fails for a
key of `config/default-config.yml` that no rule names; an unclassified key is redacted at runtime.

## Where to read next

**In this repo:**
- `README.md`: project overview + quick-start.
- `INSTALL.md`: operator install steps.
- `README-DBs.md`: storage-by-storage DB layout and engine selection.
- `SINGLE-TO-MULTIPLE.md`: multi-core onboarding, cluster CA, sealed bundle flow.
- `CHANGELOG-v2.md`: API-facing changes; `CHANGELOG-v2-back.md` for internal changes.
- `docs/setup-and-administrators.md`: the setup code, the built-in setup page `/system/setup/`, administrator sessions and roles, claim codes, `auth.adminAccessKeyScope`, `bin/admin.js`.
- `docs/managed-storage.md`: the managed store (`:_managed:`), operator and integrator side: enabling it, where its data lives, the user policy, the root access and the service accesses, what the account holder sees, retention after account erasure and the retained routes, backup and restore, administrator permissions.
- `docs/adapter-routes.md`: adapter routes (`adapterRoutes`), a same-host sidecar served under `/adapter/<name>/` on every host: what is forwarded and stripped, per-user addresses (the addressed account, its two headers, the 421), limits, deployment.
- `docs/oauth2.md`: the OAuth2 authorization server, operator side (endpoints, registry clients and the OAuth extension, consent, token exchange for resource servers, client metadata documents (an https URL as `client_id`, served as a registry client with the operator's template), configuration, the `bin/oauth-client.js` CLI); `components/oauth2/IMPLEMENTERS-GUIDE.md` (writing an OAuth extension, new grants and scopes) and `components/oauth2/INTERNALS.md` (keyspaces, multi-core flow, consent composition, client status, metadata-document clients, purge, per-user audiences).
- `components/business/src/acme/`: ACME orchestrator + cert renewer internals.
- `components/platform/`: PlatformDB interface + rqlite specifics.
- `storages/README.md`, `storages/manifest-schema.ts` + `storages/pluginLoader.ts`: how engines are declared, checked and loaded; `storages/interfaces/README.md`: interface versions and when to bump them.
- `storages/engines/<name>/manifest.json`: what each engine provides.

**External docs (pryv.github.io):**
- [API reference](https://pryv.github.io/): canonical REST/WebSocket reference (full, light, admin, system variants).
- [Concepts](https://pryv.github.io/concepts/): streams, events, accesses, permissions.
- [Data in Pryv](https://pryv.github.io/data-in-pryv/): data model deep-dive.
- [Event types](https://pryv.github.io/event-types/): the curated type catalogue.
- [System streams](https://pryv.github.io/customer-resources/system-streams/): how account fields map to streams.
- [Getting started](https://pryv.github.io/getting-started/): first API calls.
- Guides: [app guidelines](https://pryv.github.io/guides/app-guidelines/), [audit logs](https://pryv.github.io/guides/audit-logs/), [consent](https://pryv.github.io/guides/consent/), [custom auth](https://pryv.github.io/guides/custom-auth/), [data modelling](https://pryv.github.io/guides/data-modelling/), [webhooks](https://pryv.github.io/guides/webhooks/).
- [FAQ API](https://pryv.github.io/faq-api/) and [FAQ Infra](https://pryv.github.io/faq-infra/).

**Operator-facing setup guides (pryv.github.io/customer-resources/):**
- [Infrastructure procurement](https://pryv.github.io/customer-resources/infrastructure-procurement/): topology + sizing.
- [Pryv.io setup](https://pryv.github.io/customer-resources/pryv.io-setup/): single-node topology.
- [Single node to cluster](https://pryv.github.io/customer-resources/single-node-to-cluster/): multi-core upgrade.
- [SSL certificate](https://pryv.github.io/customer-resources/ssl-certificate/): built-in ACME / Let's Encrypt.
- [Backup](https://pryv.github.io/customer-resources/backup/): `bin/backup.js`. A restore refuses an account the erasure ledger records as erased after the backup (`--restore-erased` overrides).
- Erasure ledger (proof of erasure): one platform-KV row per erased account, keyed hashes only (`account-erasure/<HMAC(userId)>`), written by the last erasure step `writeErasureLedger`. Config `accountErasure.ledger.*`; admin routes `GET /system/admin/erasures`, `POST /system/admin/erasures/lookup`; tool `bin/erasures.js` (`--list`, `--check`, `--replay`). Code in `components/business/src/erasureLedger/`. Not the per-core record of an erasure in progress (`business/src/auth/erasures.ts`).
- [Core migration](https://pryv.github.io/customer-resources/core-migration/): moving a core to a new host.
- [MFA](https://pryv.github.io/customer-resources/mfa/): pluggable two-factor via `mfa.*` methods. An in-process authenticator-app factor (TOTP, RFC 6238) is **enabled by default** and works out of the box (no external service); SMS (HTTP provider) stays off until configured. Nothing is forced (login only challenges enrolled users). Config: `services.mfa` (`active` default true / `defaultMethod` / `methods.{totp,sms}`; legacy `mode` takes precedence when set, for byte-identical upgrades). `service.info().features.mfa.methods` advertises the active methods. Code in `components/business/src/mfa/` (`MfaMethod` registry + `TotpService` + `normalizeMfaConfig`), wired at `components/api-server/src/methods/mfa.ts`.
- [Emails setup](https://pryv.github.io/customer-resources/emails-setup/): in-process vs microservice. Templates for welcome, password-reset, verify-email and registration-code mails ship with the server and seed into PlatformDB on first boot. The mail switches are flat booleans: `services.email.enabled` (whole feature, false = no mail) and one `services.email.send<Mail>` per mail (`sendWelcome`, `sendResetPassword`, `sendVerifyEmail`, ...; one reader, `isMailKindSwitchedOn` in `mailCapability.ts`); the former object form under `enabled` refuses the boot (see `MIGRATION-services-email-enabled.md`). `services.email.sendVerifyEmail` is **on by default**: an address added to an account gets a verification link, with a short code (`VERIFY_CODE`, `XXXX-XXXX`) that `POST /<username>/account/verify-email` also accepts (`code`, budgets `account.emailVerification.codeMaxAttempts` / `codeFailuresPerDay`, kept only as a keyed hash in the platform TTL store, `emails/verificationCode.ts`). Soft landing: when `auth.emailVerificationPageURL` or the mail setup is missing AND the flag was never set explicitly, the core boots, warns once per start and keeps the feature off; setting the flag explicitly makes the page URL required at boot. `account.emailVerification.requireAtRegistration` (default false) additionally requires a code-proved address before `POST /users` will create an account, and DOES refuse the boot when mail is incomplete. `service.info().features.emailVerification` advertises both as `{ atRegistration, onAccount }`, and `features.passwordResetByEmail` says whether a password-reset request mails a link (reset mail switched on and mail configured; `isMailKindLive`). Code in `components/business/src/emails/`.
- [Observability](https://pryv.github.io/customer-resources/observability/): opt-in telemetry over OTLP.
- [Healthchecks](https://pryv.github.io/customer-resources/healthchecks/) and [platform validation](https://pryv.github.io/customer-resources/platform-validation/).
- [Change log](https://pryv.github.io/change-log/).

_A few operator pages on pryv.github.io (notably `dns-config`, `audit-setup`, and `system-streams`) still mix v1 and v2 wording; when in doubt, trust this repo's `config/default-config.yml`, `README-DBs.md`, and the `bin/*` admin CLIs over the rendered doc site._

## Where to file issues / PRs

- Bugs + feature requests: [`pryv/open-pryv.io` GitHub Issues](https://github.com/pryv/open-pryv.io/issues).
- Pull requests against `master`. For anything touching the cluster CA, ACME orchestrator, PlatformDB interface, or the storage plugin tree, open a draft PR early and tag a maintainer; those areas have subtle invariants that aren't obvious from a local diff.

## When in doubt

- Read `bin/master.js` top-to-bottom. It's the single entry point and its comments explain more than this file can.
- If a config key feels like it should exist but you can't find it: check `config/default-config.yml`; if it's not there, it probably isn't a thing.
- Test changes against both engines before assuming engine-agnostic behaviour: `just test all` (PostgreSQL default) and `just test-sqlite all`.

Happy hacking.
