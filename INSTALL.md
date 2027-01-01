# Installing Open Pryv.io

## Prerequisites

- **Node.js** 24.x, **24.24.0 or later** (matches `engines.node` in `package.json`; the Docker
  image pins 24.24.0). Earlier 24.x releases carry the vulnerabilities fixed by the Node.js security
  releases of 2026-10-21, 2026-11-10 and 2026-12-07 (among them a remote crash of a TLS server, and
  flaws in the TLS peer authorization and server identity checks). Node
  24.19.0 to 24.21.x also abort the process when a SQLite statement is
  garbage-collected ([nodejs/node#65446](https://github.com/nodejs/node/issues/65446)), and SQLite
  is the default audit engine. After moving a host to 24.24.0, rebuild the native modules
  (`npm rebuild`) so they match the runtime. See "Node major bumps" below.
- **Database**: PostgreSQL 14+ (default) or SQLite (bundled — alternative for low-volume / single-user deployments)
- **rqlite** — distributed SQLite used for the platform DB. The `rqlited` binary is bundled under `bin-ext/` after `just setup-dev-env` (Docker image: `/app/bin-ext/rqlited`). `bin/master.js` spawns and supervises it; no manual install needed in single- or multi-core deployments.
- **openssl** (multi-core only, on every core): the CA holder creates the cluster CA and signs node certificates with it, and each core creates its own node keys and certificate requests with it (at its join and at each renewal). The Docker image ships it; check a host with `command -v openssl`, an image with `docker run --rm --entrypoint openssl <image> version`.
- **InfluxDB** 1.x (optional, for high-throughput HF series; PostgreSQL, the default, and SQLite also serve as series engine)
- **GraphicsMagick** (optional — for image previews): `apt install graphicsmagick`
- [just](https://github.com/casey/just#installation) (task runner)

## Setup

```bash
git clone https://github.com/pryv/open-pryv.io.git && cd open-pryv.io
just setup-dev-env    # local file structure + PostgreSQL + rqlite (dev)
just install          # npm install across all workspaces
```

## Configuration

Configuration layers, in order (last wins):

1. `config/default-config.yml`
2. built-in path defaults (`var-pryv/…` under the install directory)
3. **either** `--config /path/to/config.yml` **or**, when no `--config` is given,
   `config/{NODE_ENV}-config.yml`. `--config` replaces the `NODE_ENV` file, it does not stack on
   it. The Docker image sets `NODE_ENV=production`, so without `--config` it layers
   `config/production-config.yml` under your override.
4. environment variables (`SECTION__KEY=value`)
5. `--key:path=value` on the command line
6. `config/override-config.yml`

Values are taken literally: nothing expands `${VAR}` inside the YAML files.

### Quickest path: `docker run … init` (interactive wizard)

For a fresh single-core install, the docker image ships an interactive wizard that produces a complete `pryv-config.yml` from prompts (DNS topology, storage engine, secrets, TLS strategy, app-web-user-account URL, …) and validates the host environment before writing.

Pick (or create) the host directory where you want your install to live, `cd` into it, and run:

```bash
mkdir -p /opt/pryv && cd /opt/pryv
docker run -it --rm \
  -v "$(pwd):/app/pryv" \
  pryvio/open-pryv.io:2.0.0-rc.2 init
```

After the wizard finishes, `$PWD` contains `pryv-config.yml` + `run-pryv.sh` + a `data/` folder for user data. Then:

1. `./run-pryv.sh` starts the core. Its first boot prints a **one-time setup code** in its log (`docker logs pryvio`) and writes it to `setup-code.txt` next to the config file.
2. Open the administration portal (`<publicUrl>/admin/` in dnsLess, `https://admin.<domain>/` with subdomains) or the built-in setup page of the core (`http://<host IP>:3000/system/setup/`, or `https://<host IP>/system/setup/` with TLS), which works without DNS or outbound access.
3. Enter the setup code, read the checks, sign in with an account of the platform (or create one), finish. That account is the first administrator (role `owner`). See **First boot** below. With the floor config file (`floor`, the interactive default), then set the sign-in pages in the portal (Platform configuration, Sign-in pages and apps): until then apps cannot open the sign-in popup and OAuth authorization is off.

The mount **target** (right of the `:`) must not be `/app/config` — that directory is owned by the image and holds the bundled config plugins (`systemStreams`, `paths-config`, …); a directory mount over it would mask them and master.js would refuse to boot. `/app/pryv` is the conventional non-conflicting choice and is hardcoded in the wizard; no path argument is needed.

The wizard:
- Auto-discovers the host path from `/proc/self/mountinfo` so the generated `run-pryv.sh` carries the operator's real on-disk path. No env-var override needed in the common case.
- Prompts for the deployment-specific choices (about 15 with `--files=full`, fewer with the floor file offered by default, which leaves the sign-in pages, the mail and the workers to the portal); defaults are pre-filled and accepted with enter.
- Auto-derives the user-data folder to `<pwd>/data` (sibling to the config). No prompt.
- Pins `letsEncrypt.tlsDir: <pwd>/data/tls` so the ACME-issued cert lives on the same operator-mounted volume as the workers' `http.ssl.{certFile,keyFile}` paths — survives container restarts cleanly.
- Generates random secrets (`auth.adminAccessKey`, `auth.filesReadTokenSecret`, `letsEncrypt.atRestKey`, `platform.piiHmacKey`): *back these up, losing them locks you out of audit + cert decryption*. An interactive run on a terminal prints their values at the end; when the output is not a terminal (a scripted `--config-from` or `--profile` run in CI, `init | tee …`), under `--non-interactive` and under `--dry-run` only their names are printed, with the path of the config file that holds them. `pryv-config.yml` is written with mode 0600 and, when the wizard runs in the image, owned by uid 1000 (the server's `node` user, see **Container user**). Editing it on the host then needs root (or uid 1000).
- Turns the cluster credentials on (see **Cluster security**), whether the other secrets are generated or typed: a generated `storages.engines.rqlite.auth.password` (the embedded rqlite platform database requires it on its HTTP API) and a generated `cluster.peerKey` with `cluster.peerAuth: signed-only` (calls between cores are signed, the admin key is never sent to another core). Back them up with the others; a core added later receives both in its bootstrap bundle.
- Generates the erasure ledger key (`accountErasure.ledger.hmacKey`) the same way, whatever the secrets answer: back it up with the others; a core added later receives it in its bootstrap bundle (see **The erasure ledger key**).
- Generates the key root (`auth.keyRoot`) the same way: the keys of stored tokens, TOTP secrets and the erasure ledger derive from it, not from the admin key, so `auth.adminAccessKey` can be rotated at any time. Back it up with the others and never change it; a core added later receives it in its bootstrap bundle (see **The key root**).
- For `dnsLess: false` (multi-core / subdomain-per-user), prints a host pre-flight block with the commands to free UDP/53 on the host (disable `systemd-resolved` on Ubuntu 24+ / Fedora / modern Debian).
- Refuses to overwrite an existing `pryv-config.yml`: move the file aside to re-run. `--force` overwrites it and generates every secret anew: never on a live install.
- Writes a sibling `run-pryv.sh` launcher that pins the image, self-locates via `cd "$(dirname "$0")" && pwd`, mounts config + data, publishes the right ports for the configuration you chose, restarts the container after a crash or a host reboot (`--restart unless-stopped`) and gives it 30 s to stop (`--stop-timeout 30`, see the stop note under **Minimal production config**):

```bash
# Inside the install dir created above:
./run-pryv.sh
# Override the host data dir if you want it elsewhere:
PRYV_DATA_DIR=/srv/pryv/data ./run-pryv.sh
```

If you prefer hand-crafting the YAML (or already have one), skip to **Minimal production config** below. The wizard's output with `--files=full` matches that shape exactly (the floor file, `--files=floor`, leaves the sign-in pages, the mail and the workers to the portal, see below).

#### Profiles, checks, clusters, PaaS and the administration portal

`init --help` lists every option. The ones for scripted and special installs:

- `--profile=<name>`: canned answers for a common install, read from `bin/init.profiles/<name>.yml` (`dev`, `ci`, `production-dnsless`, `production-subdomains`; add your own file there). An answer from `--config-from=<file>` or a `PRYV_INIT_<KEY>` variable wins over the profile; what the profile leaves out is prompted, or defaulted under `--non-interactive`. Example: `docker run --rm -v "$(pwd):/app/pryv" pryvio/open-pryv.io init --profile=ci --non-interactive`.
- `--diagnose`: checks the host only and writes nothing: the config and data folders, whether the ports the core needs are free (DNS port, HTTPS / HTTP ports, and port 80 when Let's Encrypt uses the HTTP-01 challenge, i.e. dnsLess), the NS delegation of the domain at its parent zone and UDP/53 reachability. It reads the existing `pryv-config.yml` when there is one, else the answers. Exit 1 when a problem is found. Inside a container the port tests see the container's own ports: add `--network host` to test the host's.
- **Cluster** (subdomain topology only; the wizard's dnsLess answer writes a single core and asks nothing: a DNSless multi-core platform, each core on its own URL, is set up by hand, see `SINGLE-TO-MULTIPLE.md` "DNSless multi-core"): `new` starts a new platform and makes this core the holder of the cluster CA, as `bin/bootstrap.js init-ca-holder` does: the CA, the join-token store and this core's Raft node certificate are written under `data/cluster/` and named in the config (`cluster.ca.path`, `cluster.tokens.path`, `storages.engines.rqlite.tls`). Back up `data/cluster/ca/`: without its private key no further core can join. This core runs without `cluster.discoveryEnabled`: on its first start it bootstraps its own one-node cluster, which the cores added later join, so it needs no `storages.engines.rqlite.bootstrapCluster` (the wizard writes none). `join` writes nothing and prints the procedure: a bundle issued with `bin/bootstrap.js new-core` on the CA holder, then `bin/master.js --bootstrap` on this host (see `SINGLE-TO-MULTIPLE.md`).
- `--inside-paas`, for Dokku and similar platforms that run the container and terminate TLS: dnsLess and TLS `none` (HTTP on port 3000) are imposed (an answer saying otherwise is refused), and when the platform sets `DATABASE_URL` the wizard offers PostgreSQL and writes no connection settings: the core reads `DATABASE_URL` at boot (see **Dokku**). To run with no config file mounted, convert the result with `./config-to-env.sh`. It also writes the `dokku` lockdown profile (below) unless `--lockdown-profile=none`.
- `--lockdown-profile=<name>` (answer key `lockdown.profile`): copies the `admin.lockdown` block of `config/lockdown-profiles/<name>.yml` (`dokku`, `gitops`, `behind-cloudflare`, `air-gap`) into the config, under a comment naming the profile: what this core keeps out of the API (see **Lockdown**). Lockdown is per core: put the same block on every core managed the same way. `none` writes nothing; an unknown name is refused before any prompt.
- **Admin key scope** (answer key `auth.adminAccessKeyScope`): the wizard writes `full` or `break-glass`. With `break-glass` the admin key keeps only the recovery and status routes (setup code, claim codes, role listing and revocation, core-to-core and status routes): creating or deleting accounts, DNS records and configuration need an administrator session (a full account erasure, GDPR Art. 17, is `POST /system/admin/users/erase` by an `owner` with a recent second factor, on the account's home core). Two defaults: an **interactive** run asks "Restrict the admin key to break-glass use?", default yes when the administration portal entry is written (`portal.mode` `pages` or `static`), no with `none`; a **scripted** run (`--non-interactive`, `--config-from`, `--profile`) writes `full` without asking, so CI rigs, images and scripts that provision accounts with the key keep working; set the answer key to `break-glass` there to restrict it. `--dry-run` shows the value. Change it later in `pryv-config.yml` and restart (every core of a platform carries the same value).
- **What the file holds** (`--files=<floor|full>`, answer key `files`): with a portal, an interactive run asks, `floor` by default; a `--non-interactive` run with no `files` answer writes `full`, as before, and the `production-dnsless` and `production-subdomains` profiles set `files: floor` (`--files=full` wins over a profile). With `floor` the file holds what the core needs before the platform store answers (topology, ports, TLS, storages, secrets, cluster credentials, logs, the portal's hosted site) and the values its first boot requires (`service.*`, `auth.trustedApps`, the password-reset and email-verification page URLs). The other settings the wizard knows (`access.defaultAuthUrl`, `oauth.consentUrl`, `service.account`, `service.assets.definitions`, the mail service, the worker counts, `http.trustedProxies`) are neither asked nor written: set them in the portal after setup (Platform configuration; the setup check `sign-in-pages` names the missing pages), where a row applies on every core. An answer given for one of them is still written (an empty value is no answer; `access.defaultAuthUrl` and `service.account` have no answer key: `--files=full` writes them). The wizard's next steps end with "Continue in the portal", with the values your answers suggest. `full` writes them all to the file, as before; it is imposed without a portal and with a lockdown profile under which the portal cannot write one of these settings (`gitops`). The `dev` and `ci` profiles write the full file.
- **Administration portal** (answer key `portal.mode`): `pages` (default) exposes the portal published on GitHub Pages, in the version matching the core, through this core on a reserved name (`portal.site`, default `admin`): `<publicUrl>/admin/` in dnsLess, `https://admin.<domain>/` with subdomains. It writes a `hostedSites.<name>` entry (`proxy:` to the Pages build, plus a Content-Security-Policy the core adds to every answer of the site), `portal.site`, and `pryv-platform-portal@<portal origin>` in `auth.trustedApps` (the portal signs in with that app id). The published build works under any site name. The core then needs outbound HTTPS to `pryv.github.io`. `static` serves a portal build unpacked in a folder (`portal.static`) for custom builds and air-gapped platforms; `none` writes nothing. The site name becomes a reserved username, so on an existing platform add the entry by hand only after making sure no account holds the name.
- `--setup-code-hash=<sha256>` (answer key `setup.codeHash`): for images and CI that generate the setup code themselves (`node bin/admin.js setup-code --hash` prints a code and its hash). Only the hash is written; the first boot accepts that code and prints none.

#### First boot: the setup code and the first administrator

A fresh platform waits for its first administrator. Its first core prints a **one-time setup code** at boot, once, in a marked block of its log (`docker logs pryvio`), and writes it to `setup-code.txt` next to the config file (mode 0600, deleted once setup is done): the folder of the `--config` file (the install folder with `run-pryv.sh`), else the configuration folder of the server. In the Docker image a core started without `--config`, its configuration mounted into `/app/config`, has the code in its log only: that folder belongs to the image and the server (user `node`) cannot write it, which the log says in an info line. Open the **built-in setup page** of the core, `http://<host IP>:3000/system/setup/` (or `https://<host IP>/system/setup/` with TLS, `<publicUrl>/system/setup/` once the address works), or the portal: enter the code, read the checks (what blocks DNS delegation or certificate issuance is listed there), sign in with an account of the platform or create one, enable its second factor when MFA is on, finish. That account then holds the role `owner`. The built-in page needs no hosted site, no DNS and no outbound access; it answers 404 once setup is done.

- **Fresh installs: registration stays closed until setup is finished** (`POST /users` answers 403 meanwhile). An automated install that never opens the setup page finishes it with `docker exec --user node pryvio node bin/admin.js setup finish` (or `POST /system/setup/finish` with the admin key) and gives the first administrator a claim code later; `setup.registrationWhilePending: open` keeps registration open instead.
- The code lives 24 hours (`setup.codeTtlHours`) and survives restarts; it cannot be printed again. A lost or expired code is replaced with `docker exec --user node pryvio node bin/admin.js setup-code --new` (or `POST /system/admin/setup/code` with the admin key). Run `bin/admin.js` and the other writing tools as the server's user `node` (`--user node`, see **Container user**): an act whose platform-trail record the tool cannot write is refused.
- An existing platform upgraded to this release is recorded as set up at its first boot: no code is printed, and the admin key works as before. Its first administrator comes from a claim code: `node bin/admin.js claim-code --role owner`, then sign in and claim it (`POST /system/admin/roles/claim`).
- Details, the administrator sessions and `bin/admin.js`: [docs/setup-and-administrators.md](docs/setup-and-administrators.md).

#### Scripted installs (CI, images, marketplace)

Answers come from a file (`--config-from=<file>`), `PRYV_INIT_<KEY>` variables or a profile, and `--non-interactive` never prompts (a missing required answer is an error naming its variable). Run `init --dry-run` once interactively: every prompt shows its variable name. Example:

```bash
docker run --rm -v "$(pwd):/app/pryv" pryvio/open-pryv.io init \
  --profile=production-dnsless --non-interactive \
  --config-from=/app/pryv/answers.yml --setup-code-hash=<sha256 of your setup code>
```

- The setup code: let the first boot print it (read it from `setup-code.txt`), or generate it yourself with `node bin/admin.js setup-code --hash` and pass only its hash (`--setup-code-hash` / `setup.codeHash`): the core then prints none. An install that never opens the setup page finishes setup with `docker exec --user node pryvio node bin/admin.js setup finish` and gives the first administrator a claim code later.
- The admin key stays `full` unless `auth.adminAccessKeyScope: break-glass` is in the answers.
- Prefer the answers file for secrets: container environment variables are visible to `docker inspect`.

### Validating an existing config

`check-config` runs the boot's configuration checks against a config you already have, without booting: the required service fields and secrets, a `REPLACE` or `${VAR}` placeholder left in a block that is not switched off, the DNS topology, the storage engines, the mail, audit, webhooks, managed storage, OAuth and administration settings, and so on. It cannot run what needs the database, the hosted-site folders or the running container's mounts (the boot checks those). A few of its checks are stricter than the boot (a topology that cannot route, a missing PostgreSQL setting, an `oauth.issuer` that can never work: not a URL, or a host label the core routes elsewhere), and what else the boot only warns about (the Node version, an `oauth.issuer` host that may not resolve or be certified) is a warning here too. Useful for catching half-configured cases (e.g. `access.defaultAuthUrl` missing, which would silently break SDK sign-in) before they hit production.

```bash
docker run --rm \
  -v "$(pwd):/app/pryv" \
  pryvio/open-pryv.io:2.0.0-rc.2 \
  check-config /app/pryv/pryv-config.yml
```

It reads the files boot reads, in boot's order, and prints them. A file named `override-config.yml` is checked as the override file (the image default, no `--config`), with `config/<NODE_ENV>-config.yml` under it. Any other file is checked as the `--config <file>` boot runs with: `config/override-config.yml` and `config/bootstrap-config.yml` are read above it when present, so a core that keeps its secrets in `config/override-config.yml` is checked as it boots. `check-config <config-file> <override-file>` names both files (the second one wins).

Exit 0 = no problem found. Exit 1 = at least one problem (printed). Warnings (e.g. missing `access.defaultAuthUrl`) print but don't fail.

### Minimal production config

```yaml
# override-config.yml
auth:
  adminAccessKey: <random-32-char-string>
  # Root of the derived keys, the same on every core, never changed (see "The key root").
  keyRoot: <random-32-char-string>
  filesReadTokenSecret: <random-32-char-string>
  trustedApps: '*@https://your-domain.com, *@https://your-account-app.example.com'
  passwordResetPageURL: https://your-account-app.example.com/reset-password
  emailVerificationPageURL: https://your-account-app.example.com/verify-email

oauth:
  # Consent page of your account app; GET /oauth2/authorize redirects there.
  # Without it the OAuth authorization flow answers 500.
  consentUrl: https://your-account-app.example.com/oauth2-authorize
  # Signs the consent-flow state; REQUIRED when consentUrl is set (the core refuses
  # to start without it). Per core, distinct from every other key: openssl rand -base64 32
  stateKey: <random-32-char-string>

platform:
  # PlatformDB PII is hashed by default: the core refuses to start without the key.
  # node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  piiHmacKey: <base64-of-32-random-bytes>   # the same value on every core

cluster:
  apiWorkers: 2       # N API workers sharing :3000
  hfsWorkers: 1       # M HFS workers sharing :4000 (0 = disabled)
  previewsWorker: true

dnsLess:
  isActive: true
  publicUrl: https://your-domain.com

http:
  ip: 0.0.0.0
  port: 3000

service:
  # Required fields — master refuses to start with any of these missing.
  name: My Pryv Instance
  serial: "2026042001"                         # platform-specific build tag; bump on config change
  eventTypes: https://pryv.github.io/event-types/flat.json
  home: https://your-domain.com
  support: https://your-domain.com
  terms: https://your-domain.com
  # Optional — SDKs display / fetch these; falls back to sensible defaults.
  account: https://your-account-app.example.com   # app-web-user-account root (access.defaultAuthUrl without /auth)
  assets:
    definitions: https://pryv.github.io/assets-pryv.me/index.json

storages:
  base:
    engine: postgresql    # or sqlite
  platform:
    engine: rqlite        # default; master.js spawns the embedded rqlited (postgresql: single-core dnsLess only, see "Diskless" below)
  file:
    engine: filesystem
  series:
    engine: postgresql    # or sqlite, or influxdb (postgresql requires base on postgresql)
  audit:
    engine: sqlite        # or postgresql
  engines:
    postgresql:
      host: localhost
      port: 5432
      database: pryv_db
      user: pryv                       # a role without superuser, owner of pryv_db: see "The PostgreSQL role" below
      password: <db-password>
      max: 20
    filesystem:
      # attachments co-locate with per-user data under sqlite.path (below); only previews have their own dir,
      # dedicated to them (the previews clean-up removes stale *.tmp files and empty directories below it)
      previewsDirPath: /path/to/data/previews
    sqlite:
      path: /path/to/data/users
    rqlite:
      url: http://localhost:4001
      raftPort: 4002
      dataDir: /path/to/data/rqlite-data
      binPath: /path/to/rqlited        # default: bin-ext/rqlited
      readyTimeoutMs: 30000            # boot budget for rqlited's HTTP API; raise on slow nodes
      readWaitMs: 3000                 # a read without answer (leader change) is retried this long, then 503
      localReadFreshnessMs: 1000       # token introspection reads this core's own copy when in sync and fresh within this; 0 = always the leader
      logFile: null                    # null: rqlited writes to the master's stdout/stderr; or a file it appends to
```

On stop (SIGTERM / SIGINT), the master stops its workers, then stops rqlited and waits for it to exit before exiting itself: rqlited snapshots the platform DB when it closes, and must not be killed during that snapshot. Give the master that time: a supervisor stop timeout of at least 30 s (systemd `TimeoutStopSec=30s`; Docker's default is 10 s: `docker stop -t 30` or `docker run --stop-timeout 30` (the launcher the `init` wizard writes sets it), or `stop_grace_period: 30s` in Compose; the master's own deadline is 28 s, rqlited is killed after 20 s, with an `ERROR` in the log).

`config/production-config.yml` (the layer the Docker image adds) carries only deployment-neutral values. `auth.adminAccessKey`, `auth.filesReadTokenSecret`, `platform.piiHmacKey`, `auth.trustedApps`, `auth.passwordResetPageURL`, `auth.emailVerificationPageURL`, `services.email`, `oauth.stateKey` and `sso.stateKey` must come from your own config: the core refuses to start when the secrets (`platform.piiHmacKey` unless `platform.piiMode: cleartext`; `oauth.stateKey` when `oauth.consentUrl` is set; `sso.stateKey` when `sso.enabled`), `auth.trustedApps` or (with password-reset mail on, the default) `auth.passwordResetPageURL` are missing.

### The PostgreSQL role (least privilege)

The core needs no superuser. Run it as a role that owns its database and the schema its tables go in, and holds
nothing else: `NOSUPERUSER` and `NOBYPASSRLS` (the defaults of `CREATE ROLE`), no `CREATEROLE`, no `CREATEDB`. As a
superuser, once:

```sql
CREATE ROLE pryv LOGIN PASSWORD '<db-password>';
CREATE DATABASE pryv_db OWNER pryv;
```

- **PostgreSQL 15 and later:** the `public` schema of a database belongs to the database's owner
  (`pg_database_owner`): nothing more to do.
- **PostgreSQL 14:** `public` belongs to the bootstrap superuser (with `CREATE` granted to everyone). The core works,
  but give the schema to the role once, as a superuser connected to `pryv_db`: `ALTER SCHEMA public OWNER TO pryv;`.
  (Or create a schema owned by the role and put it first in the role's `search_path`: the core creates its tables in
  the connection's current schema.)
- What the core runs, at boot and in its migrations: `CREATE TABLE` and `CREATE INDEX` (also `CONCURRENTLY`),
  `ALTER TABLE`, PL/pgSQL trigger functions and triggers on its own tables, `TRUNCATE`, `VACUUM` and `ANALYZE` of its
  own tables, advisory locks, and session settings any role may change. No extension, no `ALTER SYSTEM`, no role
  change. The CI runs the PostgreSQL suites as such a role (plus `CREATEDB`, which only the test harness needs, to
  recreate its databases).
- Loading data by hand before its index (a data-only `pg_restore` into an existing schema): pass the guard's escape
  through the environment, `PGOPTIONS='-c pryv.unindexed_writes=allow' pg_restore ...`, which this role may set;
  `pg_restore --disable-triggers` needs a superuser in general.
- `bin/backup.js`, `bin/erasures.js` and the other tools connect with the core's own configuration and role. The
  offline audit-chain verifier needs only `SELECT` on the audit tables ([docs/audit-chain.md](docs/audit-chain.md)).

### Trusted apps

`auth.trustedApps` lists which apps may drive the browser sign-in and password-reset flows, and from which origins: comma-separated `<appId>@<origin>` entries.

- `<appId>`: an exact app id, or `*` for any app id.
- `<origin>`: `*` (any origin, including requests without one), or `<scheme>://<host>[:<port>]`. Scheme, host and port are compared separately; paths never matter (a `Referer` is reduced to its origin).
- The host may start with a whole `*.` label: `https://*.example.com` matches every subdomain of `example.com` (not `example.com` itself, and never `example.com.other.net`). A `*` anywhere else in the host is refused at boot.
- `:*` as the port matches any port on that host, e.g. `http://127.0.0.1:*`.
- Older configs wrote a trailing `*` (`https://*.example.com*`). It is still accepted: right after the host it means any port, after a port or a path it adds nothing. It no longer extends the host name.

### Assets

`service.assets.definitions` points to a JSON file describing UI assets (CSS, icons, login button). If not set, it defaults to the public Pryv assets, `https://pryv.github.io/assets-pryv.me/index.json` (the core serves none by default).

Options:
- Keep the public Pryv assets (the default)
- Host your own and set the URL in config
- Serve them from the core itself with a hosted site (see [Hosted sites](#hosted-sites-static-folder-or-fixed-proxy-on-a-reserved-name)), e.g. a `www` site whose folder holds `assets/index.json`, then set `service.assets.definitions: https://www.<dns.domain>/assets/index.json`

### Invitation tokens

Tokens created from the portal or the API (`/system/admin/invitations`) are kept in the platform store and are single
use; while the store holds any, a registration needs one of them. While it holds none, `invitationTokens` of the
configuration decides: `null` (the default) lets anyone register, `[]` closes registration, a list accepts its tokens
(reusable).

- Keep `invitationTokens` the same on every core: each core decides with its own value, so cores with different values
  answer the same registration differently.
- With `invitationTokens: null` (or a list), removing the last stored token reopens registration (to anyone, or to the
  listed tokens again). The API refuses to delete the last token for that reason (409 `invitations-last-token`);
  other paths (a tool writing the store, a store restored or edited by hand) do not check it. To manage tokens with
  registration closed otherwise, set `invitationTokens: []` on every core.
- At most 10 000 invitation tokens are stored, consumed ones included; delete consumed tokens to make room (a
  creation past it answers 409 `invitations-limit`).
- An account creating a controlled account (`delegations.createAccount`) follows the same rule, on the core that
  creates the account: it passes an `invitationToken` where a registration needs one (a stored token is consumed),
  and is refused while the platform setup is pending, as registration is (checked by the core the request reaches
  and again by the core that creates the account). Set `delegation.accountCreation.followRegistrationPolicy: false`
  to let any account create controlled accounts whatever the registration policy;
  `delegation.accountCreation.maxPerDay` (20) limits how many one account creates a day either way. A creation
  refused for a wrong token or for an email held by another account counts against that limit; other failures do
  not.
- A list in the configuration is copied to the platform store at the first boot that finds it empty. Those tokens
  were chosen by a person, so the administration listing shows a still unused one under an id keyed with this core's
  erasure ledger key (`accountErasure.ledger.hmacKey`, else derived from the key root). On cores with
  different keys, delete such a token through the core that listed it: another core answers 404.

### The key root

`auth.keyRoot` is the root of the keys this platform derives (HKDF, one label per purpose): those of stored access
tokens and session ids, TOTP secrets, the erasure ledger and the account names of the administration trail,
account-transfer identities and links, the hashed budget and challenge keys, the SMS destination counters, the
telemetry credentials and the `mac` of the platform configuration's boot cache. A purpose with its own key set (`auth.accessTokensKey`,
`services.mfa.methods.totp.secretsKey`, `accountErasure.ledger.hmacKey`,
`account.autoDeletion.transfer.identitySecretsKey`) uses that key instead.

- The value is a string used as is (its UTF-8 bytes), never decoded; the same on every core; YAML only. It must
  differ from `auth.filesReadTokenSecret`, `cluster.peerKey` and the rqlite password.
- **It is required since 2.0.0-rc.112: a core without `auth.keyRoot` does not start** (its configuration check
  names the setting and the steps below), `bin/check-config.js` reports it as an error, the `key-root` setup check as
  `blocking`, and the command-line tools that check the root (listed below) refuse to run. Earlier releases derived
  the keys from `auth.adminAccessKey`, which is also sent as a credential. `bin/keys.js status` still runs without it,
  to show the state. Before upgrading a platform that has no `auth.keyRoot` yet, set it as below on the release it
  runs, restart, then upgrade.
- New installs: the wizard generates it; a core that joins later receives it from the CA holder when it joins (the
  answer to its join request, see `SINGLE-TO-MULTIPLE.md`), with the pinned TOTP and transfer-identity keys and
  `auth.keyRootPrevious` when the CA holder has them. The bundle itself (version 8) carries none of them.
- Existing platforms: set `auth.keyRoot` to **the current value of `auth.adminAccessKey`** on every core and restart
  them. Every derived key stays exactly the same: nothing is migrated, no token, TOTP enrolment or ledger row changes,
  and backups restore as before. Then rotate `auth.adminAccessKey` (see "Rotating the admin key" in
  [`SINGLE-TO-MULTIPLE.md`](SINGLE-TO-MULTIPLE.md#rotating-the-admin-key)).
- The platform store records a check value of the root (`key-root/check`, written by the first core that starts with
  this release). A core whose root is not that one refuses to start, with a message saying which setting to fix:
  before, a changed admin key made TOTP codes and the telemetry credentials fail silently. The check value identifies
  the root without giving any key; it is not a secret, but do not publish it while the root is a short legacy admin
  key (it lets a guess be tested offline). Command-line tools never write the row; those that read or write data under
  keys derived from the root (`bin/access-tokens.js`, `bin/admin.js`, `bin/backup.js`, `bin/erasures.js`,
  `bin/migrate.js`, `bin/observability.js`, `bin/platform-config.js`, `bin/integrity-check.js`, `bin/breach-scope.js`,
  `bin/access-scope-audit.js`, `bin/backfill-access-index.js`, `bin/hfs-author-scrub.js`,
  `bin/cmc-scrub-credentials.js`, `bin/reconcile-user-cores.js`, `bin/oauth-client.js`, `bin/mail.js`,
  `bin/keys.js pin`) check it first and refuse to run with a root that is not the platform's, read-only commands
  included (a read under the wrong keys reports wrong things). The way out is the configuration (`--config` of the
  core), never the row. They also refuse to run without `auth.keyRoot`, and with no root at all once the platform
  has recorded one; before any core of this release has started (no row yet) they run and say the root was not
  checked. `bin/platform-config.js
  cache show` is not checked (it works while the store is down). The `key-root` setup check reports the row too:
  matching, not matching (`blocking`), absent (the next core start writes it) or not readable. A release without the
  check ignores the row.
- `bin/keys.js` shows and freezes the derived keys, run with the core's own `--config <file>` when it has one; it never
  prints a key:
  - `node bin/keys.js status [--json] [--pin-file <file>]`: for each purpose, whether its key comes from its dedicated
    setting, from `auth.keyRoot` or from `auth.adminAccessKey` (while `auth.keyRoot` is not set); for a dedicated key,
    whether it is `pinned` (equal to the key the root in effect derives) or "independent of the root in effect" (set by
    hand, or pinned from another root: expected after a change of root, otherwise a pin from another platform or root,
    which makes TOTP codes fail, transfer identities read as absent and ledger rows unmatched); the key ids stored with
    the token and ledger rows; the check value of the root in effect and the state of the `key-root/check` row. With
    `--pin-file`, whether that file was made from the root this platform recorded and which of its settings are in
    effect. Exit code 2 when the root, or the pin file's root, is not the platform's.
  - `node bin/keys.js pin --out <file> [--purposes totp,transfer-identity,erasure-ledger]`: writes to a new file
    (mode 0600, never overwritten, never printed) the dedicated settings `services.mfa.methods.totp.secretsKey`,
    `account.autoDeletion.transfer.identitySecretsKey` and `accountErasure.ledger.hmacKey`, set to the keys the root
    derives today (all three by default; `--include-identity` is still accepted: with `--purposes` it adds the
    identity key, alone it changes nothing). The file names
    the check value of the root it was made from.
    Copy the settings into the configuration file of every core (the same on every core; YAML only, like the other
    secrets; a core joined later receives them in its bootstrap bundle), restart,
    check that `status` shows them as `pinned` (`status --pin-file <file>` before applying them on another core), back
    them up with the other platform secrets (once the root has changed they are the only copy of these keys), then
    delete the file. Nothing stored changes: the same ledger key id, the same TOTP and identity envelopes; a later
    change of the root no longer moves these keys, whose rows cannot be re-keyed (the ledger names erased accounts that
    are gone). A purpose that already has its dedicated key is left out. `pin` is refused unless the platform row
    records the root in effect; with `--unverified-root` it also runs when no core of this release has started yet (no
    row: the keys are checked against nothing). New transfer claim and decline links are then made under a key derived
    from the pinned identity key; the links mailed before the pin keep verifying once every core runs this release
    (apply an identity pin only then: a core of an earlier release refuses them). They are checked against the key the
    root derives only while the identity key equals the key the root derives (a pin): a new identity key of its own
    (see the last point) takes the links mailed before off the root. Stored tokens cannot be pinned (a
    dedicated `auth.accessTokensKey` derives other keys: set it and run `bin/access-tokens.js rekey`). A pin keeps the
    keys of the root it was made from: it prepares a change of root, it does not protect data from someone who knows
    that root (see the next point).
  - `node bin/keys.js rekey-envelopes prepare | status | run | forget`: moves the stored TOTP secrets and
    account-transfer identities to new keys of their own, without losing an enrolment or an identity (see "Moving the
    TOTP secrets and transfer identities to keys of their own" below).
- Back it up with the other platform secrets: losing it is losing the keys of stored tokens and TOTP secrets. It is
  changed only through a declared change (see "Changing the key root" below): a core started with another root
  refuses to start. Never edit the `key-root/check` row by hand (a row holding two roots without a valid declared
  change, which only a hand edit makes, cannot be settled by any tool: restore it from a backup of the platform
  store). `auth.keyRootPrevious` (SECRET, YAML only, empty by default) is the root the platform ran under before
  `auth.keyRoot`, a string used as is: set during a change of
  root, it lets a core under the new root read what is still under the previous one (platform secret rows, telemetry
  headers, its boot cache, transfer links mailed before the pins). Once the platform row no longer records it (after
  `finish`), only the transfer links are still read under it. It is refused without `auth.keyRoot`, equal to it,
  or a placeholder (no length rule: it may be a short legacy admin key); `auth.adminAccessKey` equal to it is a
  warning (rotate it). A core whose `auth.keyRoot` is not a root the platform records refuses to start; when
  `auth.keyRootPrevious` holds the recorded root the message says to run `node bin/keys.js change-root begin` (or to
  put that value back in `auth.keyRoot`). One the platform does not record is warned about at start, by the tools,
  by `bin/keys.js status` and by the `key-root` setup check (remove it once `bin/keys.js change-root status` shows no
  account transfer waiting for its links mailed again). A core start on a platform that has not recorded its key root
  yet (no `key-root/check` row) is refused while `auth.keyRootPrevious` is set: start once without it, `auth.keyRoot`
  set to the root the data is under.
- Each core start also writes a progress row, `key-root/core/<core id>` (`single` on a single core): the check value
  of the root it runs under, that of its `auth.keyRootPrevious` when the platform row records it (else none), its
  release and the time. Tools never write it. `bin/keys.js change-root` reads these rows to follow a change of root
  core by core. During a change (and after it while the core holds `auth.keyRootPrevious`) its auto-deletion sweep
  also writes `key-root/links/<core id>`: the account transfers still waiting for their links mailed again (once the
  change is finished and the core no longer holds `auth.keyRootPrevious`, it marks that row as released). It also
  writes `key-root/envelopes/<core id>`: the check values of the TOTP key and of the transfer-identity key in effect
  at its start and the state of a re-key of each on that core (written by the start and by `bin/keys.js
  rekey-envelopes` only). A start refuses a TOTP or transfer-identity key that changed without its former value in
  `services.mfa.methods.totp.secretsKeyPrevious` or `account.autoDeletion.transfer.identitySecretsKeyPrevious`
  (before, such a core started and every enrolled user's codes failed silently, every stored identity read as none),
  and the removal of that setting before the re-key of that core is recorded done; the message gives the two ways out.
  The other tools only warn about it.
- If the root value is believed known to someone else, give each purpose kept at rest its own new dedicated key
  (`auth.accessTokensKey` with `bin/access-tokens.js rekey`, `services.mfa.methods.totp.secretsKey` and
  `account.autoDeletion.transfer.identitySecretsKey` with `bin/keys.js rekey-envelopes` (no enrolment, identity nor
  transfer link lost), `accountErasure.ledger.hmacKey`, and the telemetry credential rotated and stored again): the
  procedure and its effects are in "Taking the stored data off an exposed root" in
  [`SINGLE-TO-MULTIPLE.md`](SINGLE-TO-MULTIPLE.md#taking-the-stored-data-off-an-exposed-root). Or change the root
  itself, below.

### Changing the key root

A declared change moves the platform from the root in effect (R1) to a new one (R2), core by core, without stopping
the platform. Three kinds of data, three ways:

- **Frozen by the pins, before the change:** the erasure ledger and the account names of the administration trail
  keep the keys R1 derives (their rows cannot be re-keyed); TOTP secrets and transfer identities too, unless they were
  moved to keys of their own first ("Moving the TOTP secrets and transfer identities to keys of their own", below:
  then they need no pin and leave R1 for good). The pins are required: `begin`, and every core under R2, refuse to run
  without them (a purpose holding a key of its own passes as a pin does).
- **Per core, core stopped, at its switch:** stored tokens, session ids, access integrity values and the sealed
  credentials (`bin/access-tokens.js rekey --from-key-root-previous`), unless the core has its own
  `auth.accessTokensKey` (then its switch is a restart).
- **Platform rows, read under both roots, sealed again once every core runs R2:** the platform secret rows and the
  telemetry headers (`bin/platform-config.js secrets rekey --from-key-root-previous`). The boot cache follows on its
  own (a file signed under R1 is used while `auth.keyRootPrevious` is set and the platform row records R1, and signed
  again at the next load). After `finish` no core reads these under R1 any more (from its next load of the platform
  configuration, at the latest its next start), whatever `auth.keyRootPrevious` holds: a start reads its boot cache
  before the platform store, and a file signed under R1 (one restored, or copied) is dropped at the key-root check of
  the start, before the workers start, never signed again under R2. A core's start without the platform store
  ("Starting while the platform store does not answer") needs its key settings unchanged since its last checked
  start: during the change, each switch of a core (a restart after a change of `auth.keyRoot` or
  `auth.keyRootPrevious`) needs the store, and so does its first start once the change is finished.
- Nothing to move: the hashed budgets, challenges and SMS counters start again; during the rollout the cores under R1
  and those under R2 count apart, and a challenge or a code in flight across a core's switch is asked again.

What it does not do: **the pinned keys stay those R1 derives**. After the change, tokens, platform secrets,
telemetry credentials and the ephemeral keys are off R1; pinned TOTP secrets, transfer identities and ledger hashes
are not. Whoever holds R1 and a copy of the data can still read those. TOTP secrets and transfer identities moved to
keys of their own (before the change, recommended, or after it, from the pin) are off R1 too, and so are the transfer
links (derived from the identity key). If R1 may have leaked together with the
stores, also rotate the credentials themselves (mail, SMS, telemetry, sign-in providers) and consider revoking
tokens: a change of root does not undo what was read.

Preparation, any time before:

- P1. Every core on this release; `node bin/keys.js status` shows `match` on each (each start wrote its progress row).
- P2. The pins: on one core `node bin/keys.js pin --out <file>`; copy the settings into every core's configuration,
  rolling restart; `status` shows the three purposes `pinned`. Back them up with the other secrets. Recommended
  first: move the TOTP secrets and transfer identities to keys of their own ("Moving the TOTP secrets and transfer
  identities to keys of their own", below); `pin` then leaves them out (already set), and the beneficiaries of open
  transfers get their mail sent once more by that move only, not again at the change.
- P3 (recommended, per core): give the core its own `auth.accessTokensKey` and run `bin/access-tokens.js rekey
  --previous-key-file <file>` once, core stopped. Its switch then needs no token step.

The change (a single core is the same with one core):

1. Generate R2 (`openssl rand -base64 32`). On one host, prepare a configuration with `auth.keyRoot: R2`,
   `auth.keyRootPrevious: R1` and the pins, and run `node bin/keys.js change-root begin` with it. Refused unless the
   platform records exactly R1 and no change, R2 is a strong secret different from the admin key, the pins are in
   that configuration (and not derived from R2), and every core of the platform (its core-info row) reports R1 on
   this release (`--ignore-core <id>` for a core that is gone). Every core keeps running under R1.
2. Core by core, in any order (the core operators use for platform configuration last): stop it; set `auth.keyRoot:
   R2` and `auth.keyRootPrevious: R1` (the pins stay); unless it has its own `auth.accessTokensKey`, run `node
   bin/access-tokens.js rekey --from-key-root-previous`; start it; check `node bin/keys.js change-root status`. Cores
   under R1 read and write under R1; cores under R2 read both and write under R2. **No platform secret write and no
   telemetry header write until the change is finished**: a secret written through a core under R2 is not applied by
   the cores still under R1. While the change is declared these writes are refused (409
   `platform-config-key-root-change-declared` on the API, an error from `bin/platform-config.js set --secret`, `import`
   of a platform secret, `signing-keys generate` / `promote` / `retire` / `adopt` (the OpenID Connect signing keys
   are a platform secret row; their API acts too) and `bin/observability.js set-header`); `force: true` (`--force`) writes one anyway, recorded
   in the trail. `secrets rekey --old-root-file` is refused while a core does not report the root in effect, as
   `--from-key-root-previous` is (step 3). The rows of a core, sealed under `core.secretsKey`, are not affected.
3. When `change-root status` shows every core under the new root: `node bin/platform-config.js secrets rekey
   --from-key-root-previous --dry-run`, then without `--dry-run`, on one core. The fingerprints shown for the
   platform secrets change (the value is the same; the re-key is in the platform trail). Refused while a core does
   not report R2 (each one would stop applying the platform secrets and the telemetry headers until switched; the
   dry run names them); `--force` for a core that is gone, with a warning, recorded in the trail.
4. `node bin/keys.js change-root finish` on a core under R2, its configuration still holding `auth.keyRootPrevious:
   R1` (the check of the platform rows runs from it). Refused while a core runs under R1 or has not reported
   (`--force --ignore-core <id>` passes a named core, which is then refused at its next start until switched), and
   while a platform secret row or the telemetry headers are still under R1.
5. From `finish` on, the cores no longer read platform secret rows, telemetry headers nor their boot cache under
   R1 (from their next load of the platform configuration, at the latest their next start): a row someone seals
   under R1 afterwards is not applied. `auth.keyRootPrevious` then only verifies the account-transfer links made
   under R1. From `begin` on, each core's auto-deletion sweep mails once more, under the link key in effect (the one
   the pinned identity key derives), the beneficiary mail of every open transfer whose links were made under another
   key: the claim mail of an open or claimed transfer, the notice at setup of one not open yet (a record written by an
   earlier release counts as made under R1). Once per transfer: the re-sends of day 30 and 60 and the claim window
   are unchanged. It goes on after `finish` while the core still holds `auth.keyRootPrevious`, and `change-root
   status` (and the output of `finish`) shows, per core, the transfers still waiting for it. Each count is that of
   the core's last sweep pass: the first pass comes about 10 minutes after the core starts, then one every
   `account.autoDeletion.sweepIntervalMs` (6 hours by default); a count made before the core's last start (under
   its former configuration, or during an earlier change) is not counted: status shows "no sweep pass since its
   last start". Wait for a pass made after each core's last restart. A count is also judged against the times
   `begin` and `finish` recorded, taken from the clock of the host where they ran, so keep the clocks of the cores
   and of that host in sync (NTP): a core whose clock is behind shows no counted pass for that long. On every core:
   remove `auth.keyRootPrevious`
   once `change-root status` shows every core with 0 waiting and says "the case now", then restart when convenient
   (`finish` does not wait for it). Status names what keeps that from being true: a core with no pass since its
   last start (a warning), a core without the pinned identity key (it cannot mail links again: its link key comes
   from the root, so every live link there depends on R1), a core in a dry run (`account.autoDeletion.dryRun`:
   it counts, mails nothing), accounts a pass did not get through (an error, or a change meanwhile: retried at the
   next pass), and transfers whose mail kind is switched off (`services.email.sendAccountTransferClaim`,
   `sendAccountTransferNamed`: switch it on for the renewal). A core with the auto-deletion off counts as done (no
   transfer runs and a claim is refused while it is off); a transfer still open there when the feature is switched
   on again after `auth.keyRootPrevious` was removed holds links that no longer verify. A core where
   `auth.keyRootPrevious` is removed while its last count still had transfers waiting keeps them in status ("were still
   waiting when it was removed", never done) and logs a warning: they are not mailed again, and a link made under the
   removed root no longer verifies (after an aborted change, one made under the root in effect still does). After a
   later change, the release a core wrote for an earlier one is not counted. A recipient the mail server
   refuses is tried again a day later; a mail that did not go out (transport down, no template, kind off) at the
   next pass. Rotate `auth.adminAccessKey` if it held R1. Archive R1 offline with the backups made
   under it: a restore of the platform store from before the change needs it (then configuration with
   `auth.keyRootPrevious`, `begin`, `secrets rekey`, `finish` again).

`node bin/keys.js change-root abort`, run with `auth.keyRoot: R1` and `auth.keyRootPrevious: R2`, abandons a change:
the same conditions mirrored (every core back under R1: a switched core is stopped, given that configuration, its
tokens re-keyed with `rekey --from-key-root-previous`; no platform row left under R2: `secrets rekey
--from-key-root-previous` from such a core seals them back). When R2 is lost before any core ran under it,
`change-root abort --force` with `auth.keyRoot: R1` and no `auth.keyRootPrevious` settles the row without checking
the platform rows (they cannot be: a row sealed under R2 meanwhile opens nowhere, `secrets status` lists it); it is
refused while any core reports R2, and recorded as forced. `begin`, `finish` and `abort` are recorded in the
platform trail (`admin.cli.keyRoot.change`: the step and the two check values, never a key); a refused step exits
with code 2 and writes nothing (also when its record cannot be planned), a step applied whose record could not be
written exits with code 3, a step applied and recorded whose row could not be read back exits with code 4 (the
record says `readBack: false`; check `change-root status` first).

During a change, `bin/keys.js status` adds the change (its two check values, where each core runs and on which
release, the platform rows still under the previous root) and, for each pin, whether it equals the key of the root
in effect, of the previous root, or neither. `pin` is refused while `auth.keyRootPrevious` is set (its keys would be
R2's, under which none of that data was written), unless `--from-previous-root` (the keys R1 derives: the same as a
pin made before the change); once a change is declared or finished it is refused on a configuration under R2, and
`--from-previous-root` needs `auth.keyRootPrevious` to hold the root the pinned data was written under (R1, also
after `finish`; after more than one change, the root before the first one: keep the pin file made then). The pins
stay required for good, through later changes and their abort. The `key-root` setup check says a change is
declared and which root the core runs under. The `[platform-config-snapshot]` line of each core then differs on
`auth.keyRoot.fingerprint` between the cores switched and the others: expected until every core runs R2. Where a
core runs, in `change-root status`, is what passed the key-root check at its last start (its progress row), not
proof that it serves.

Rollback: a core is rolled back to an earlier release only under R1 (switch it back first, as for `abort`). After
`finish`, the earlier releases that read `auth.keyRoot` (from 2.0.0-rc.108) run with `auth.keyRoot: R2` and the
pins (an earlier release does not refuse a start without them: keep them in its configuration); a release before
that cannot run on the platform any more.

### Moving the TOTP secrets and transfer identities to keys of their own

Two purposes keep values the core must open again, stored sealed (AES-256-GCM): the TOTP secrets of enrolled users
(purpose `totp`, under `services.mfa.methods.totp.secretsKey`, else the key the root derives) and the name and date
of birth of account-transfer beneficiaries (purpose `transfer-identity`, under
`account.autoDeletion.transfer.identitySecretsKey`, else the key the root derives; each identity is bound to its
account id). `bin/keys.js rekey-envelopes` moves either, or both, to a new random key of their own, core running,
without losing an enrolment or an identity: each value is opened under the former key and sealed under the new one
inside the tool's process, on the core's host; the clear value is never written nor printed. Use it as a preparation
of a change of the key root (these purposes then need no pin and leave the former root for good), on a platform that
already changed its root (to take them off the pins of the former root), or to take them off a root or a key believed
exposed without changing the root. It does not touch the erasure ledger: its rows are keyed hashes of erased
accounts and cannot be moved (its pin stays for good).

`services.mfa.methods.totp.secretsKeyPrevious` and `account.autoDeletion.transfer.identitySecretsKeyPrevious`
(SECRET, YAML only, platform-wide, empty by default; base64 of 32 bytes) hold the former key of their purpose while
its values move: a core reads each value under the key in effect, then under the previous one, and always writes
under the key in effect. Each is refused without its sibling (`secretsKey`, `identitySecretsKey`: the target must be
a key of its own), equal to it, or of another length. The claim and decline links of account transfers are derived
from the identity key, so a new identity key is also a new link key: while `identitySecretsKeyPrevious` is set, a
link made under the former link key still verifies, and each core's auto-deletion sweep sends the beneficiary of
every open transfer its mail once more with links under the new link key (the claim mail of an open or claimed
transfer, the notice at setup of one not open yet; once per transfer, the re-sends of day 30 and 60 and the claim
window unchanged; as after a change of the key root, see "Changing the key root", step 5). This also takes the links
off the root: with an identity key pinned from a root, whoever holds that root and a copy of a transfer record could
make a valid claim link. The procedure (`--purposes totp` or `--purposes transfer-identity` to move one only):

1. Every core on this release. On one core: `node bin/keys.js rekey-envelopes prepare --out <file>`. It writes to a
   new file (mode 0600, never printed), per purpose, its setting with a new random key and its `...Previous` setting
   with the key in effect today (its dedicated value, or the key the root derives), and names their check values (not
   keys). It is refused while the `...Previous` setting of a purpose asked for is set (one re-key at a time per
   purpose) and unless the platform row records the root in effect. Do not change the TOTP or identity key (nor the
   root they are derived from) in the restart that brings this release: its first start records the keys it finds as
   the ones the values are under, and is not refused then.
2. Copy the settings into every core's configuration, the same on every core, and restart the cores in any order.
   From its restart a core reads under both keys and writes new values under the new key; its start records the
   re-key as open in `key-root/envelopes/<core id>` (`bin/keys.js status` and the `key-root` setup check show it).
   No core reads another core's TOTP secrets or identities, so the cores need no order. A core added to the platform
   while a re-key is open gets both settings by hand too, before its first start (its bootstrap bundle carries the key
   in effect only; set later, its start warns that no re-key is recorded under the previous key there, which can be
   ignored until step 5): without the `...Previous` identity setting its sweep never reports, and step 4 never reads
   the identities as done.
3. On every core: `node bin/keys.js rekey-envelopes run --dry-run`, then `run` (any time, core running; run it again
   at will, the rows already moved are skipped; without `--purposes` it moves the purposes whose `...Previous`
   setting is set). Each value found under the previous key is sealed under the new one, opened again before it is
   written, and written only if the stored value is still the one read (a re-enrolment, an identity given again
   meanwhile is kept); only that value changes (the replay guard and the recovery codes do not; an identity keeps its
   time and author, no version is added). Then it counts what is left and records the re-key done on that core when
   nothing is left. A sign-in in progress when its TOTP row moves (password given, code not yet) is started again
   ("enrolment changed", sign in again), for as long as a pending sign-in lives (`services.mfa.sessions.ttlSeconds`);
   a code checked at that instant is refused once. Every run but a dry run is recorded in the trail, also one that
   moved nothing.
4. `node bin/keys.js rekey-envelopes status` on any core: per purpose, this core's values under each key, those
   opening under neither (listed by account id, exit code 2), each core's state, and whether the `...Previous` setting
   "can be removed from every core: the case now". Rows opening under neither key, once accepted with `run
   --accept-unopened`, are still listed (exit code 2) but do not hold the removal: the previous key does not open them
   either. For the identities it also waits for the links: every core must report, from a sweep pass made after its
   last start, no open transfer still waiting for its mail sent once more (the first pass comes about 10 minutes after
   a start, then one every `account.autoDeletion.sweepIntervalMs`; a core with the auto-deletion off counts as done).
5. Remove the `...Previous` settings from every core, restart when convenient: from then on a link made under the
   former link key no longer verifies, and nothing mails a transfer still waiting for its links again (a claim mail's
   re-sends of day 30 and 60 carry links under the key in effect): the `status` sentence of step 4 is the only check
   before this step. A core whose last sweep count still found transfers waiting says so in its log at its first pass
   after the removal. Back the new keys up with the other secrets; archive the former keys offline with the backups
   made under them, then delete the prepare file. Remove the previous key before the next re-key of the same purpose
   (`prepare` refuses while it is set): a hand edit that chains a third key drops the links made under the first one.

A core start refuses a `...Previous` setting removed before its re-key is recorded done ("put the former key back
... and run `rekey-envelopes run`"), a TOTP or identity key changed without its former value in its `...Previous`
setting (the values stored on that core would not open), and, while a re-key is open, any key replacement but the way
back to the key it started from (another key would leave the rows still under that one unreadable). A row that opens
under neither key (damaged, or sealed under a key nobody holds) is left as it is and listed; `run --accept-unopened`
records the re-key done with them (counted). For a key that was replaced and whose former value is lost, `node
bin/keys.js rekey-envelopes forget --purpose totp` (or `--purpose transfer-identity`) counts the values of that core
that do not open under the key in effect and, with `--yes`, records that key as the key of the purpose on the core:
those TOTP users sign in with a recovery code and enrol again; those identities read as none (the mails name the
beneficiary by address only until the holder gives the name again), and the links mailed under the former link key
no longer verify. With the `...Previous` setting in the configuration (a re-key in progress), the values it opens
are named apart, since `run` moves them without loss, and `forget` refuses to record them as lost unless
`--lose-previous` is added. Accounts that cannot be read (a damaged account file, a
storage error) are listed and recorded as not read, so `forget` always lets the core start. The core refused at its
start has stopped its rqlited as it exited: on a core that spawns its own (`storages.engines.rqlite.external` not
set), `bin/keys.js rekey-envelopes` starts it for the command when nothing answers at `storages.engines.rqlite.url`
nor on `storages.engines.rqlite.raftPort`, and stops it after, also on SIGINT, SIGTERM, SIGHUP or SIGQUIT (exit code
128 + the signal's number, once rqlited has stopped). That rqlited's output is appended to
`storages.engines.rqlite.logFile` when set, else to `<dataDir>.keys-tool.log` next to the data dir (the path is said
on stderr), never to the tool's own output: piping the command into `head` or `less` is safe. Run it with the
core's configuration, the core not running (stop the unit or container that restarts it first), and as the user the
core runs as: it refuses when another user owns the rqlite data dir (an rqlited started as root would leave files the
core cannot open). It also refuses on a core that never completed a start (no Raft state in the data dir, or a join
left pending): start the core first. On a multi-core node, the rqlited it starts takes part in the platform's cluster
for the command. The other `bin/keys.js` commands never start it: they fail when the store does not answer. `run`
and `forget` are recorded in the platform trail (`admin.cli.keys.envelopesRekeyed`: the check values of the two keys
and counts, never a key, a secret, an identity nor an account id); exit code 2 when refused or not done, 3 when done
but its record could not be written.

A backup made before the re-key holds the values under the former key. `bin/backup.js --restore` run with the
`...Previous` setting set seals them under the key in effect as it imports them (an identity restored under another
account id is also bound to that id); without it, a value that opens under neither key is restored as it is and
named in the log (that TOTP user signs in with a recovery code and enrols again; that identity reads as none): set
the key the backup was made under in the `...Previous` setting and restore again. Keep each former key as long as a
backup made under it is kept.

Before or after a change of the key root, not during one: the pins rule accepts a TOTP or identity key of its own as
it accepts a pin, and `pin` leaves it out ("already set"). Done before the change, the beneficiaries of open
transfers get one mail (from this move), not a second one at the change. A re-key does not undo what someone holding
the former key and a copy of the data already read: only a new enrolment of each user cures that for TOTP. Rollback:
an earlier release reads each purpose under the key in its `secretsKey` / `identitySecretsKey` and ignores the
`...Previous` settings: roll back before step 2 or once every core's `run` is done (with the new keys in place), or
go back the other way first (swap the two values on every core, restart, `run`). An earlier release also does not
verify a link made under the former link key, nor mail it again: roll back once `rekey-envelopes status` shows no
transfer waiting for its links, or accept that those links stop working until the re-sends of day 30 and 60.

### The erasure ledger key

The erasure ledger (the record kept of each erased account) and the administration trail name accounts by keyed
hashes (HMAC-SHA256) of their id and name. The key is `accountErasure.ledger.hmacKey` (base64 of 32 random bytes,
the same on every core); when it is empty, it is derived from the key root (`auth.keyRoot`, else
`auth.adminAccessKey`).

- New installs: the wizard generates it on the first core (a single core, or a new platform); a core that joins later
  receives it in its bootstrap bundle (version 5, issued and consumed with this release or a later one).
  `check-config` warns only on a core where it is missing.
- Existing platforms keep what they have: nothing is written at upgrade. To set a key on a platform that runs with
  the derived one, set the same value on every core in one maintenance window, after reading what a key change does
  (below). Left empty, the key follows the key root: set `auth.keyRoot` before rotating the admin key (a core whose
  root changed refuses to start).
- A key change (a new value, or a value set where the key was derived):
  the ledger rows are kept and still listed (`GET /system/admin/erasures`, `bin/erasures.js`), but rows written under
  the earlier key are no longer matched by an account id or a name: a lookup does not find them, a restore
  (`bin/backup.js --restore`) no longer refuses those accounts, a replay of the erasures does not find them; the
  readers warn with the count of such rows. Trail records made under the earlier key are no longer found by a search
  by name (their `hashKeyId` names the key), and the listed id of a still unused invitation token seeded from the
  configuration changes. Back on the earlier key, they match again: keep the earlier value with your backups.
- Cores with different keys each match only the rows their own key wrote.

### Secrets in the platform store and `core.secretsKey`

Some credentials can be held in the platform store instead of each core's files: a core's mail transport
(`services.email.smtp.auth`, `services.email.key`, rows of that core), its third-party sign-in providers
(`sso.providers`, a row of that core, with `sso.enabled`, `sso.landingPageURL`, `sso.callbackBaseURL`; applied at the
next start of its workers) and the SMS provider's endpoints (`services.mfa.methods.sms.endpoints`, a platform row or
a row of one core), the OpenID Connect signing keys (`oauth.signingKeys`, one platform row: generated on a core and
rotated by the portal's wizard or `node bin/platform-config.js signing-keys`, read at each use; the first key turns
OpenID Connect on on every core, a core keeping its own file keys pins the key; file keys move in with `signing-keys
adopt` on each core that has some) and the OAuth extension's options (`oauth.extensionOptions`, a platform row,
applied at the next start of the workers). The telemetry backend's headers have a row of their own, sealed under the key root and bound to
the stored endpoint (`PUT /system/admin/observability/headers`, or `bin/observability.js set-header`). They are stored sealed, never shown back
(a fingerprint instead), written by an owner with a recent second factor (the portal), or from a core's shell with
`node bin/platform-config.js set --secret <key>` / `core set --secret <key>` (the value from stdin or `--value-file`).

- A secret of the whole platform is sealed under the key root: `auth.keyRoot` must be set on the core that writes it.
- A secret of one core is sealed under that core's **`core.secretsKey`**, a random value of at least 32 characters in
  its files (used as is): no other core can open it. The wizard generates it, and so does the join of a core (it is
  never in a bootstrap bundle). An existing core runs as before without it; to set its own secrets, add a line (e.g.
  `openssl rand -base64 48`) and restart it. It must differ from `auth.keyRoot` and `auth.adminAccessKey`, and from
  every other core's: **never copy it with a configuration file** when adding or rebuilding a core (two cores with the
  same key open each other's secrets; the core warns at its start and `secrets status` names the other core).
- **A copy of a platform** (a staging platform cloned from production) with the same `auth.keyRoot` opens and applies
  the platform's secrets, the SMS provider's credential among them, at its first load. Clone it with another key
  root, or move the configuration with `bin/platform-config.js export --no-secrets`.
- **Back up `auth.keyRoot` and each core's `core.secretsKey` with the other secrets of the files**, next to any export
  of the platform configuration (`bin/platform-config.js export` writes the secrets sealed, `--no-secrets` leaves them
  out). Restored onto a platform with the same keys, the secrets open again; otherwise each is reported
  (`node bin/platform-config.js secrets status`) and set again: they are third-party credentials, re-entered from
  their provider (the signing keys are not: generate new ones, which relying parties pick up from the JWK Set). After a change of a key, keep the former one in a file only its owner may read and seal the rows
  again under the new one: `node bin/platform-config.js core secrets rekey --old-key-file <file>` on the core whose
  `core.secretsKey` changed, `node bin/platform-config.js secrets rekey --old-root-file <file>` on one core once every
  core runs the new `auth.keyRoot` (the platform rows and the telemetry headers; `--dry-run` first; refused while a
  declared change has a core not under the root in effect, `--force` for a core that is gone). Restart
  nothing: the cores follow at their next poll. Rows that open under neither key are listed and left (exit code 2).
- A core that keeps its own credential pins the key (`platform.configStore.localOnly`), or takes no secret from the
  store at all with `platform.configStore.secrets: false`.
- Keep the file lines of a credential set in the store until no core can be rolled back to a release that predates
  secrets in the store (it reads the lines, not the rows). `files-report` says when a line equals its sealed row.

### Platform-wide settings held in the platform store

The service information (`service.name`, `home`, `support`, `terms`, `eventTypes`, `assets.definitions`, `account`),
the sign-in pages and the lists of access requests (`auth.passwordResetPageURL`, `auth.emailVerificationPageURL`,
`access.defaultAuthUrl`, `trustedAuthUrls`, `returnOrigins`, `logoHosts`), `oauth.consentUrl` and `oauth.logoHosts`,
the portal (`portal.*`), the registration policy below and the data policy (`versioning.*`, `uploads.*`, the webhook
limits and call timeout, `accessTracking.isActive`, `user-account.delete`,
`updates.ignoreProtectedFields`, `auth.usernameChangeLimit`, the account policy `account.*` one key per setting,
`managedStorage.onUserDelete` and `retentionDays`, `accountErasure.ledger.retentionDays`) and the services (the mail
switches, template names and sender, Let's Encrypt, the OAuth lifetimes, developer space and client metadata documents,
the cross-account messaging peers and budgets, the delegation limits, shared secrets, the setup), the proxied hosted
sites and the adapter routes' names and paths (`hostedSites`, `adapterRoutes`: see
[Hosted sites](#proxied-sites-for-the-whole-platform-platform-store) and [Adapter routes](#adapter-routes-a-sidecar-under-adaptername)) can be set once for
the whole platform, through the API (`/system/admin/platform-config`, the portal) or from a core's shell:

```
node bin/platform-config.js list
node bin/platform-config.js set service.name "My Platform"
node bin/platform-config.js unset service.name
node bin/platform-config.js seed
```

- A value written to the platform store replaces the configuration file's on every core (within
  `platform.configPollSeconds`, default 15; `service.eventTypes` at the next start). `unset` gives each core its
  own value back. Nothing is written at upgrade: until a key is set, the files and the environment are read as
  before.
- `seed` copies this core's current values where the store has none (not the defaults of the release: as a row, one
  would replace what another core's files set; write it if you want it). `export` prints the rows as JSON, `import
  <file>` sets them (every key checked first, then written one by one; a failure part way lists what was written).
  `POST /system/admin/platform-config/seed` with `{ "keys": [...] }` does the same through the API (the portal's
  "Take over from the files"), for the keys named, under the lockdown, permission, owner and pin refusals of a write
  of each and always a recent second factor. What the core seeded reads does not change; the other cores then read
  its values, and neither the checks across keys nor the guard below look at them: compare the cores' values first.
- Keep the `service.*` values in the configuration file anyway (and `auth.passwordResetPageURL`,
  `auth.emailVerificationPageURL` while their mails are on): a core checks them at boot, before it reads the store.
- A row never makes a core's configuration invalid: one this core cannot apply (a `portal.site` it does not list in
  `hostedSites`, `portal.site` and `portal.url` both set, `oauth.consentUrl` without its `oauth.stateKey`, a value the
  boot checks of the area refuse) is not loaded there, the core keeps its own value, and its list route says why
  (`notApplied`).
- The portal's address and origins (`portal.site`, `portal.url`, `portal.cors.allowedOrigins`): a write, or the
  removal of a value, after which the core would refuse the origin the request comes from answers 409
  `would-lock-out`. First add that origin to `portal.cors.allowedOrigins`, or open the portal from an address that
  stays accepted. To move the portal: add the new origin, open the portal there, then change the address. The guard
  speaks for the core asked (another core accepts by its own files and the same rows), and does not bind the admin
  key nor `bin/platform-config.js` (`unset <key>` from a core's shell gives the files back). To know before a change,
  send the same request with `validateOnly: true` to every core. A core with `platform.configStore.ignore: true`
  judges by its files only (guard and checks across keys): use it to remove values, not to write them.
- `bin/platform-config.js` talks to the store directly: lockdown (below) does not apply to it.
- A core can refuse the store with `platform.configStore`: `ignore: true` (escape hatch for a harmful value) or
  `localOnly: [keys or key prefixes]`, e.g. `oauth.clientRegistration` for a core under a stricter regulation.
  Removing a value stays possible through any core, the pinning one included: it gives no added power, and the pin
  still protects what that core reads. A removal sends the other cores back to their own files, which may be laxer
  than the removed value.
- The registration-policy keys (`oauth.clientRegistration.*`) need an owner (or `oauthClients:write` +
  `config:write` from grants at scope platform; a region grant does not count) and a recent second factor.
  `delegated` applies only on cores with an OAuth extension.
- In mode `delegated`, set `oauth.clientRegistration.audiences` to the resource URLs developers may ask tokens for
  (absolute https URLs, or the per-account `https://{username}.<host>/...` form). While it is empty no developer can
  register an application, and the boot warns about it.
- `coresBehind` says which cores did not load the current revision yet, from the last record any process of each
  core wrote; not proof that every process reloaded. A core with `ignore` or `localOnly` is not listed behind
  although it does not apply those keys: read that core's own list route (`configStore`, `pinnedLocal`,
  `notApplied`).
- Keys read at boot: `restartPending` (in the list) names the cores whose workers started before the last change of
  a key read by the workers at boot (`appliesAt: restart`, e.g. `service.eventTypes`); `hostRestartPending` the
  cores whose master process started before the last change of a key it reads itself (`appliesAt: host-restart`,
  per-core keys only, below): restart the service on that host (systemd, Docker, Dokku). The master process loads the store's
  values too, right after it reaches the store (what it reads before, how to reach the store and the core's
  identity, stays in the files).
- Restart a core's workers without stopping it: `POST /system/admin/core/restart-workers` on that core (permission
  `cores:write` at scope platform, a recent second factor; the lockdown of `cores` refuses it; the portal's "Apply
  on all cores"). The master replaces its API and HFS workers one at a time, each once its replacement listens, so
  the core keeps answering (two API workers or more: no request is refused; with one, the port is shared by the
  old and the new worker during the swap). The answer comes at once; `GET /system/admin/core/restart-workers`
  gives the state (`running`, `done`, or `failed` with the reason: a replacement that dies or does not listen
  within 2 minutes stops the run, the old worker keeps serving; after a start the state is never `idle` again
  unless the service restarted, which `masterStartedAt` tells). Each old worker stops taking connections once its
  replacement listens, gets 10 seconds to finish its requests, then is ended (a request still running then is
  cut; live socket connections drop and reconnect). The worker running the webhooks service and the CMC retry loop
  hands them to its replacement: both run the webhooks service for at most about 10 seconds, so in that window a
  webhook can be called twice; the replacement starts the CMC retry loop once the old worker ended, so no CMC message
  is resent twice. A planned replacement is not counted as a crash by the restart back-off. A replacement that
  fails gives the roles back to the worker it replaced. A service stop during a run ends the run and every worker,
  the ones still finishing their requests included.
- History: the last 100 changes (`GET /system/admin/platform-config/history`, `node bin/platform-config.js
  history`), each with the values before and after (a sensitive value as a fingerprint). A change is reverted by
  writing its `before` value back (the portal's "Revert", through the normal write and its checks; or `node
  bin/platform-config.js revert <rev>`, refused when the row changed since or for a sensitive value).
- `PUT /system/admin/platform-config/<key>` with `{ "value": ..., "validateOnly": true }` (or
  `?validateOnly=true`) runs every check of a write (schema, permissions, lockdown, pin, the boot checks of the
  key's area with the value applied) and writes nothing; it asks no second factor (`stepUp` in the answer says
  whether the write will) and is not recorded in the trail. Put it in the body: a core of an earlier release
  refuses the unknown body parameter, where it would ignore the query parameter and write. A value the boot checks
  of its area refuse is refused at write (400 `platform-config-cross-check`, with the problems), also by `node
  bin/platform-config.js set`, `import` and `revert` unless `--force`.
- Keys marked `ownerOnly` (in the list) also need the permission `config:security` (owner only, at scope platform):
  where users sign in, grant or follow a mailed link (`service.account`, `auth.*`, `access.defaultAuthUrl`,
  `oauth.consentUrl`), the allow-lists (`access.trustedAuthUrls`, `returnOrigins`, `logoHosts`, `oauth.logoHosts`) and
  the portal's address and origins (`portal.site`, `portal.url`, `portal.cors.allowedOrigins`), what a deletion keeps
  (`versioning.*`), who may delete an account (`user-account.delete`), whether account use is recorded
  (`accessTracking.isActive`), the auto-deletion settings (`account.autoDeletion.*`), what becomes of the managed data of an erased account (`managedStorage.onUserDelete`,
  `retentionDays`), the erasure ledger's retention and `auth.usernameChangeLimit`. A core that keeps its own value pins
  the key (`localOnly`).
- The limits of the unauthenticated mail paths (`account.emailVerification.registrationCodesPerIpPerHour`,
  `addressesPerAccountPerDay`, `resendCooldownMs`, `registrationCodeResendCooldownMs`) need a recent second factor,
  and a row cannot turn them off: at least 1 (the two budgets) and 10000 ms (the two cool-downs) in the store; a row
  of 0 is refused, and not loaded if put straight into the store. The files can still set 0.
- Data policy keys read when the workers start (`appliesAt: restart`): `uploads.*`, `accessTracking.isActive` (fully
  after the restart; the sign-in recording and the auto-deletion triggers follow the row at once),
  `account.storageUsed.intervalHours`, `account.autoDeletion.sweepIntervalMs`. The others apply at once (`versioning.*`
  to the next update or deletion, `versioning.deletionRecords.retentionDays` to the next pass of its purge,
  `webhooks.minIntervalMs` and `maxRetries` to the webhooks created after the change).
  A webhooks service run on its own (`webhooks.inProcess: false`) reads its files only.
- `versioning.deletionRecords.retentionDays` (default 0, kept until the account is deleted; a whole number of days,
  at most 36500): the event deletion records (what `events.get` with `modifiedSince` and `includeDeletions` returns
  to syncing clients) deleted more than that many days ago are removed, with the event's earlier versions and the
  files a record still has attached (`keep-everything`), by a pass once a day in the worker that runs the account
  auto-deletion sweep (after a sweep pass; the first one after a start runs it). It logs `[event-deletions-purge]
  removed N event deletion record(s) ...` when it removed something. A value the boot cannot read as a whole number
  of days refuses the boot.
  - Turning it on or shortening it is a line of each core's files. A row of the platform store only keeps the records
    at least as long as the core's own value (0, forever, the longest): it may lengthen the retention or turn the
    purge off (0); a write that would shorten it on the core it goes through is refused (409
    `platform-config-lengthen-only`, `bin/platform-config.js set` too unless `--force`), and another core whose files
    keep them longer does not load it.
  - A client syncing with a `modifiedSince` older than the retention misses those deletions and must read its data
    again in full. The id of a removed record is free again: an offline client that retries an old `events.create`
    with its own id re-creates the event (while the record is kept, the create is refused with 409).
  - Only the local store is purged; the managed store keeps its deletion records (its own retention applies). A
    backup restored later brings its records back, and the next pass removes them again.
  - Series points: `events.delete` drops a series event's points through a message to the HF server; when that
    drop was missed (the HF server down, logged there as `Could not drop the series of a deleted event`), the points
    stay, and a series event created later at the same id shows them. The purge does not drop them (a deletion
    record keeps its type only under `keep-everything`). Cached previews are checked against the attachment they
    were made from, so a new event at the same id never shows an old one.
- `accountErasure.ledger.retentionDays` in the store only lengthens the retention: a write that lowers the row in
  force, or deletes it, is refused (409 `platform-config-lengthen-only`, the API and the portal alike;
  `bin/platform-config.js` too, `--force` or not). 0 is forever, so from 0 to a number of days is a lowering. To
  shorten it, from a core's shell: `node bin/platform-config.js set accountErasure.ledger.retentionDays <days>
  --shorten-ledger-retention` (or `unset accountErasure.ledger.retentionDays --shorten-ledger-retention`), run as the
  OS user the server runs as. The write is recorded in this core's platform trail
  (`admin.cli.platformConfig.ledgerRetentionShortened`), and the next pass of the sweep purges the erasure records
  past the shorter retention. A row applies on a core only when it keeps the records at least as long as that core's own
  value (its files, or the default of 1825 days); otherwise the core keeps its value (`notApplied`). `inactivity.defaultDays`
  and `managedStorage.retentionDays` take a number of days in the store: "none" is the removal of the row (the files'
  value).
- The services settings (the comments of `config/default-config.yml` name each key and its gate):
  - mail (`services.email`): `enabled` and the `send...` switches (a recent second factor; a switch whose mail needs a
    page this core lacks, or mail off under the registration gate or auto-deletion, is refused), `maxPerHour` (at
    least 1), the `...Template` names, `templateLinkHosts` and `from.*` (owner only: they decide where the one-time
    secrets the mails carry go; `from.*` after a restart of the workers);
  - Let's Encrypt: `enabled` and `staging` (owner only), `email`, `renewBeforeDays` (7 to 60). They need no restart:
    the master starts, stops or rebuilds its certificate orchestrator at its next check of the store. The files are a
    floor for `enabled`: `true` does not apply on a core whose files hold no usable `letsEncrypt.atRestKey`, and
    `false` does not apply on a core whose files say `true` (that core keeps renewing; its platform-config view shows
    the files' value as effective and why the row is not applied). `enabled: true` issues nothing unless one core's
    files set `letsEncrypt.certRenewer: true`. The CA account is kept per ACME directory: staging and production each
    have their own (an account created by an earlier release stays with the directory its URL belongs to, production
    when that cannot be told), so flipping `staging` needs no clean-up; a change of `email` updates the account's
    contact at the CA when the orchestrator restarts on the `certRenewer` core. `staging: true` replaces trusted
    certificates with untrusted ones at their next renewal, and `staging: false` keeps a staging certificate until
    its renewal window: force a renewal (`POST /system/admin/certs/force-renew`) to replace it at once (the route
    answers `202` and renews in the background; `GET /system/admin/certs` gives the outcome in `renewal`, the core's
    log the details, and the list the new dates);
  - OAuth: the access and refresh token lifetimes (owner only), the refresh graces, `idTokenTTL`, `developerTerms` (one
    value `{ url, version }`), the developer limits and `clientRegistration.audiences` (owner only), every
    `clientMetadataDocuments` setting but `client.scope` and `client.allowedAudiences` (owner only);
  - `cmc.trustedPeers` and `cmc.allowedPeerHosts` (owner only), the member access budgets, and the member access
    lifetimes and `allowNameOnly` (after a restart of the workers; `minTtl`, `maxTtl` and `allowNameOnly` with a recent
    second factor; a `minTtl` above the `maxTtl` in force is refused);
  - the delegation limits (`accountCreation.followRegistrationPolicy` owner only), `sharedSecrets.*` (`enabled` owner
    only, refused while SSO is on), `setup.codeTtlHours` and `setup.registrationWhilePending` (owner only).
- Never in the store, whatever the API: `audit.*` (the platform trail's retention and `pruneOnlyExported` included,
  `audit.active`, `audit.onUserDelete`) and `accountErasure.ledger.enabled`, so that an administration session cannot
  weaken the record of its own acts nor the proof of its erasures; `webhooks.allowedPrivateHosts`, which opens a core's
  private network (instance metadata included) to webhook calls and differs from core to core; `integrity.algorithm`
  (a change re-hashes every checksum) and `storages.contentIndexes` (reconciled when the storages start, before the
  store answers; not in this release); the mail transport and its
  credentials (`services.email.method`, `url`, `key`, `smtp.*`, `mergeLanguage`), `services.email.defaultLang` and
  `templatesRootDir`; `letsEncrypt.atRestKey`, `letsEncrypt.atRestKeyPrevious` and the per-core certificate settings; `oauth.issuer`, `perUserIssuer`,
  `refreshTokenAbsoluteTTL`, `dpop.*`, `clientRevokeCheckSeconds`, `extensionHookTimeoutMs`, `grantTypesSupported`,
  `audienceBoundSessions` and the OAuth keys; `cmc.allowedPrivateHosts` (as for webhooks) and `cmc.retryLoop.*`;
  `delegation.active` (it wires the delegation guards when the workers start). Set them in each core's files.
- Slimming a core's files: `node bin/platform-config.js files-report` lists every key set in this core's files,
  environment or command line, with `removable` (its value is the default, or the store value this core applies:
  remove the line), `movable` (the store can hold it: `seed` or the portal, then remove the line) or `floor` (it
  stays, with the reason: how to reach the store, this core's secrets, its listening sockets, a key the store does
  not hold yet, a value the boot checks require locally). No value is printed. `GET /system/admin/config/effective`
  gives the same beside `keys`, as `files: { <key>: { status, reason, layers } }`.
- Secrets drift: each core publishes on its platform row the fingerprints of the secrets of its files that every
  core must share (`auth.adminAccessKey`, `auth.filesReadTokenSecret`, `platform.piiHmacKey`, `letsEncrypt.atRestKey`,
  `letsEncrypt.atRestKeyPrevious` while it is set, `cluster.peerKey`, `accountErasure.ledger.hmacKey`, the rqlite
  password): 8 hex characters of an HMAC keyed by
  the secret itself, equal on two cores holding the same secret, no value leaves the core.
  `GET /system/admin/cores` lists them per core (`secretFingerprints`), with the core's `release`.
- Per-core rows: the platform store also holds values of ONE core, for the per-core keys (`core.hosting`, the access
  cache, the call, JSON, stream, audit-read and routing limits, the socket.io budgets, some access request settings,
  `accesses.*`, the DNS server's TTL and rate limits, the number of workers, `http.trustedProxies`,
  `http.responseIdleTimeoutMs`, the password-check slots, the previews limits, `oauth.audienceBoundSessions`) and
  `services.email.from.*`; the comments of `config/default-config.yml` say which keys and their bounds. A core reads
  its own row over the platform row, which it reads over its files; `platform.configStore` (`ignore`, `localOnly`)
  covers both. Written through that core only (`/system/admin/core-config/<coreId>/<key>` on that core; another core
  answers 409 `core-config-wrong-core`), or from its shell: `node bin/platform-config.js core list | get <key> | set
  <key> <value> | unset <key> | history`, and `core prune <coreId>` for a core that left the platform. Run the tool as
  the server's user (`docker exec --user node ...`): a write recorded in the core's platform trail (a row of a core, a
  secret, a re-key, a signing-key act) is refused, nothing written, when the tool cannot write that record (run as
  root, the trail file owned by `node`); `--force` writes it anyway, without its record (exit 3). Permissions
  `coreConfig:write` (owner, operator) and `coreConfig:security` (owner, for the keys marked `ownerOnly`), given by a
  grant scoped to the core too; `core.hosting` needs `config:security` from a grant at scope platform and a recent
  second factor, and must name a hosting of the hierarchy (409 `core-hosting-unknown`). A row cannot turn a limit off
  (0 stays a file line), and a row of `accesses.deletionRecords.retentionDays` only keeps the records at least as long
  as the core's own value (409 `platform-config-lengthen-only`). That purge keeps, past the retention, the record of
  an access a live shared access still names as its creator (with `accesses.childClip: enforce` the record is what
  refuses that shared access). Nothing is written at upgrade. A rollback to an
  earlier release ignores the per-core rows: they stay in the store, unread, and the core runs on its files.
- Boot cache: the master of each core keeps a copy of the store values the core applied (both kinds of rows,
  never a secret nor a key marked sensitive) in `platform-config-cache.json` beside the user data root (the
  parent folder of `storages.engines.sqlite.path`; `platform.configStore.cacheFile` sets another absolute path, a
  relative one stops the boot, `false` turns it off). Every process of the core reads it when it starts, before the
  store answers: the keys read that early follow their row (`integrity.isActive.*` from the platform store, the
  per-core `logs.console.level` / `logs.file.level`, which a row holds at `warn`, `info` or `debug` only: a level
  that hides warnings, `error`, stays a line of the files), and a core restarted while the store does not answer runs
  on the configuration it last applied (one warning) instead of its files alone, however old the file is (there is no
  maximum age): its worker processes, and the core as a whole (see "Starting while the platform store does not
  answer" just below). A core without a cache (`cacheFile: false`) does not apply the rows of the keys read that early
  (listed as not applied there), and never starts without the store.
- Starting while the platform store does not answer (rqlite platform engine: the other cores out of reach, or the
  external rqlited down): the master waits for the store for `storages.engines.rqlite.readyTimeoutMs` (30 s), then
  starts on its boot cache when all of these hold: the file is usable (every check above), it is signed under
  `auth.keyRoot` (not `auth.keyRootPrevious`: the first start under a new key root needs the store), and it holds the
  mark of a start of this same release checked against the store with the same key settings (`auth.keyRoot`,
  `auth.keyRootPrevious`, `auth.accessTokensKey`, the keys of the TOTP secrets, of the transfer identities and of the
  erasure ledger, `core.id`). The master writes that mark once a start whose key-root check matched has completed,
  and removes it when the key-root check refuses a start. So after an upgrade (and after a change of a key setting),
  each core needs one start with the store before it can start without it. A spawned rqlited that holds no Raft state
  (a core that never joined), that joins, or that exits at start is fatal as before; the PostgreSQL platform engine
  always needs its store. Such a start logs `[key-root] KEY ROOT NOT CHECKED` (repeated every hour, with the time
  since the key root was last checked), and the setup checks show the key root `blocking`; it skips the schema
  migrations, the token conversion (rows still in clear refuse the start), the OAuth row conversions, the setup step,
  the mail template seed and the DNS bootstrap (the last checked start of this release ran them); its workers serve
  no hosted site nor adapter route (their name checks need the store) and calls that need the store fail as during
  any outage. The key root is checked again every 5 seconds and at the first load of the store's configuration: on
  a match the core registers itself, runs the deferred site and route checks and the DNS bootstrap, then restarts
  its workers once; on a mismatch it logs `FATAL: key root: the key root of this core is not the one this platform's
  data was written under. ... This core had started while the platform store did not answer and served <time>
  without the check. Stopping.`, removes the mark, stops in order and exits with code 1 (the service manager's next
  start then meets the store and refuses as any core whose root is not the platform's). When the store answers but
  the root cannot be compared (a key-root row this release does not read), the core goes on as a start with the store
  would, without the mark. A check that fails without a verdict (credentials refused by the store, for example) is
  tried again with a growing pause and logged at error level at least every hour. There is no limit on the time spent
  unchecked. While unchecked, every OAuth session and every DPoP-bound access is refused (503): the workers never
  read the revoked clients and keys, so they refuse rather than accept a revoked one; personal, app and shared
  accesses are served. On a platform of several cores, where each account call first reads the account's placement
  in the platform store, a worker of such a start serves the accounts of this core's own users index, addressed by
  their username, without that read (one `[check-user-core]` warning per worker), until the store first answers that
  worker; any other name, and an alias, answers 503 meanwhile. On such a platform, never start a core whose database
  or data directory was brought back from an older copy while the platform store does not answer (set
  `platform.configStore.startWithoutStore: false` on it first, or start it with the store): accounts removed from that
  core since the copy, whose names another core holds now, would be served from the old copy, with the accesses of
  that copy, until the store answers. After a period unchecked on a multi-core platform, run
  `node bin/reconcile-user-cores.js --dry-run` on the core and read its conflicts (names of its users index that the
  platform routes to another core).
  An external rqlited whose URL is wrong also gives a core that starts and stays unchecked (the URL is not one of
  the key settings): the hourly warning says so. `platform.configStore.startWithoutStore: false` keeps the former
  behaviour of the master on a core: it waits for the store, then stops, until it answers. The switch governs the
  master's start only: a worker process restarted while the store does not answer starts without it on every core.
  During a declared change of the key root, a restart after a change of `auth.keyRoot` or `auth.keyRootPrevious` needs
  the store (the key settings changed, and a file signed under `auth.keyRootPrevious` is not accepted). The boot cache's
  protection is the file-system permissions of the data directory together with the key root: whoever can write
  the file as the service's user can also read the core's configuration files. A worker process restarted while
  the store does not answer, under a master that had checked its start, serves on the same terms and the workers
  are restarted once the store answers.
- Boot cache checks: each value is checked again against the core's files at each start (a file line
  tightened since wins); a value a boot check refuses is dropped (`[platform-config-cache-dropped]`), never stops a
  boot, and the master then writes the file again without it before it starts its workers; a file edited,
  truncated, written for another core or platform, or writable by other users is ignored
  (`[platform-config-cache-invalid]`). The file is written by the core with mode 600; its `mac` (keyed from the key
  root: `auth.keyRoot`, else `auth.adminAccessKey`) detects accidents and, with the mark it covers, conditions a start
  without the store (above); it is not a boundary against whoever can write the data directory. With
  `auth.keyRoot` set, a rotation of `auth.adminAccessKey` keeps the file valid. Without it, after a change of
  `auth.adminAccessKey`, and once after an upgrade from 2.0.0-rc.108 or earlier (whose files were keyed from the
  admin key), the file is ignored until the next load rewrites it: worker processes restarted then while the store
  does not answer run on their files, so the core needs the lines the boot requires (below). The account quotas `limits.account.maxEvents` and
  `maxAttachmentBytes` apply from the cache once the core's data store is started; while the store does not answer
  they hold the cached value. Keep the file with the data volume (it is recreated at the next load otherwise; in the
  Docker image a boot warning says when its folder is not on a mounted volume), and never copy it to another core
  (it is refused there). `platform.configStore.ignore: true` removes it at the master's start; `node
  bin/platform-config.js cache show | clear` reads or removes it (works while the store is down); `unset` / `core
  unset` on a core's shell also remove the key from that core's cache (run them as the user the service runs as:
  the file of another user is not touched, and the command says so). A key read early changed while the core was
  down: the master logs `[platform-config-early]` and the core is listed for a restart of the service once more;
  when the master cannot write the file, it logs an error and the restart flags stay up.
- Values the boot requires (`service.name`, `home`, `support`, `terms`, `eventTypes`, `auth.trustedApps`, the
  password-reset and verification pages): a core whose files do not hold one boots on the value of its boot cache,
  or waits for the store's load and stops then if the store holds none either (the boot check's own message); a
  value the boot cache gave is checked again once the store answered, so a row removed while the core was down stops
  that boot the same way. `bin/check-config.js` notes such a key instead of reporting it. Keep these lines on a core
  that may be rolled back to an earlier release, or whose cache may be cleared while the store does not answer: an
  earlier release reads neither the cache nor the store at that point. Removing the row of one of these keys is
  refused (409 `core-config-boot-required`; `bin/platform-config.js unset` exits 1) unless forced (`?force=true`,
  `--force`): the cores whose files lack the line lose the value at once, and their sign-ins or password resets
  may break (a core's own row: only when no platform row would give that core a value). A forced removal says
  `force: true` in its audit record (from the shell: in the platform-trail record of `core unset`, and in the
  tool's log line of `unset` and `revert`).
- Observability settings (enabled, endpoint, reporting interval, application name, log level) can also be changed
  from the administration portal (platform scope, recent second factor); the OTLP headers by an owner
  (`PUT /system/admin/observability/headers`) or with `bin/observability.js set-header`. The stored headers are bound
  to the stored endpoint: after a change of endpoint, set again each header the new backend needs (`set-header` keeps
  only the headers entered for the stored endpoint and drops the others). A new endpoint is used by every core at its
  next restart with the headers that core resolves. If a core sets OTLP headers in its own files without an endpoint, set the endpoint there too:
  otherwise its headers go to whatever endpoint the platform store holds.

### Lockdown: administration managed outside the API

When a part of the administration is managed elsewhere (a PaaS, a GitOps repository, a front proxy), mark it in
the core's configuration file so the API (and the portal) cannot change it:

```yaml
admin:
  lockdown:
    capabilities:
      certs: readonly        # editable (default) | readonly | hidden
      dns: hidden
    platformConfig:
      readonly: [service.name]
    permissions:
      refused: ['dns:zone']
```

- `readonly` and `hidden` refuse the capability's writes (403 `admin-lockdown-capability`), for administrators and
  the admin key alike; `hidden` also takes the module out of the portal. Reads keep working. Setup, administrator
  roles and claim codes are never locked.
- `platformConfig.readonly` keys cannot be written to the platform store through the API (403 `admin-lockdown-key`),
  as a platform row nor as this core's per-core row. A key the core's release does not know stops it at boot: a list
  written for a newer release stops an older core (on a rollback, remove the newer keys).
- The capability `coreConfig` (the per-core rows of this core; the `gitops` profile sets it `readonly`) is known from
  this release only: a core of an earlier release refuses to start with a lockdown naming it. Add it (or copy the
  `gitops` profile of this release) only once every core runs this release, and remove it before a rollback.
  `hidden` refuses the writes as `readonly` does; the reads are gated by `config:read`, so they still answer.
- `permissions.refused` refuses the acts only that permission allows, the rest of its capability staying editable
  (403 `admin-lockdown-permission`). This release knows two. `cores:availability`: a core opened or closed to new
  accounts (`PUT /system/admin/cores/:coreId/availability`), the restart of a core's workers staying allowed; the
  `gitops` profile refuses it (`core.available` in each core's files decides). `dns:zone`: the bare domain's row `@` written or
  deleted, a static entry of the files moved to the store; ordinary runtime records stay writable. While it is
  refused, `/reg/records` (admin key) also refuses a new row under a name the platform answers itself (a core id,
  `reg`, `access`, `mfa`, `lsc`, a hosted site, the issuer label), which the administration routes refuse to
  everyone. The `gitops` profile refuses it. `bin/dns-records.js` on a core's shell is not bound by lockdown. The
  `@` row is platform-wide: a core without the block still writes it for every core. Rows already in the store
  are kept and `@` can no longer be removed through the API: remove it from a core's shell with
  `bin/dns-records.js delete @` (likewise a row under a static entry), before or after applying the block; the
  core warns at boot (`[admin-lockdown-permission]`) while such a row exists.
- `users` or `delegation` locked (`readonly` or `hidden`) also refuses the calls other cores make to this core's
  `/system` routes for those writes (account creation, delegations): a flow started on another core then fails
  here. No ready-made block locks them.
- Ready-made blocks: `config/lockdown-profiles/` (`dokku`, `gitops`, `behind-cloudflare`, `air-gap`), each with a
  header saying what it assumes. Lockdown is per core: put the same block on every core (a core logs
  `[admin-lockdown-drift]` when another one differs). `bin/check-config.js` validates it.

### Email

Transactional mails (password reset, welcome, email verification, registration
code) are rendered in-process and sent over your SMTP relay. Point the server at
a relay and a sender address:

```yaml
services:
  email:
    enabled: true               # false: no mail of any kind
    sendResetPassword: true     # one switch per mail, all on by default
    sendWelcome: true
    # sendVerifyEmail is ON by default, see below. Set false to turn it off.
    method: in-process
    defaultLang: en
    from: { name: 'Example', address: 'no-reply@example.com' }
    smtp: { host: smtp.example.com, port: 587, auth: { user: '...', pass: '...' } }
auth:
  # Where the verification link lands: the /verify-email page of your account app.
  emailVerificationPageURL: https://account.example.com/verify-email
```

**Email verification is on by default.** An address added to an account is sent a
verification link, so the server needs `auth.emailVerificationPageURL` and a
working mail setup. If either is missing the server still starts — it logs one
warning per boot and keeps verification off until you fill them in. Set
`services.email.sendVerifyEmail: false` to turn the feature off without the
warning; set it to `true` explicitly and the page URL becomes required at boot.

Each mail has its own switch, `services.email.send<Mail>` (`sendWelcome`,
`sendResetPassword`, `sendVerifyEmail`, `sendMfaChange`, `sendExternalIdReleased`,
`sendOauthReviewDecision`, the `sendAccountDeletion...` and `sendAccountTransfer...` ones), all `true` by
default; `services.email.enabled: false` turns every mail off whatever they say.
The list with each mail's meaning is in `config/default-config.yml`. Earlier
releases kept the switches as sub-keys of `services.email.enabled`: a
configuration still written that way refuses the boot, see
[MIGRATION-services-email-enabled.md](./MIGRATION-services-email-enabled.md).

"A working mail setup" means: for `in-process`, `services.email.smtp.host`; for
`microservice` or `mandrill`, `services.email.url` and `key`. The sender
(`services.email.from`) is recommended for deliverability but is not required
for the server to consider mail configured.

With `mandrill`, set `services.email.mergeLanguage: handlebars` and write your
Mandrill templates with `{{VAR}}`: Mandrill HTML-escapes those values (names,
links, an administrator's reason). Unset, Mandrill uses its account default
(Mailchimp `*|VAR|*` tags, whose escaping it does not document) and the server
logs a warning at boot; `mailchimp` keeps `*|VAR|*` templates without the
warning.

Run `node bin/check-config.js <your-config.yml>` to see both as warnings before
you boot.

Templates for every mail type ship with the server (English and French, in
`components/mail/templates/`) and are seeded into PlatformDB the first time a
core boots with an empty template set. A mail type added by a later release is
not seeded on an existing deployment: until you store your own, a mail type the
platform store holds no template for at all is sent from the templates shipped
with the release, in every language they come in, as a seed would have given. A
type stored in some languages only keeps them; when the default language
(`defaultLang`) is not among them, the shipped template of that language fills
it, and the other missing languages fall back to it. A default language the
release does not ship gets the English text. The same holds for a type whose
templates were deleted: to stop a mail, switch it off with its
`services.email.send<Kind>` setting. The core lists the ones switched on once at
start (a warning), and `node bin/mail.js templates validate` lists them all
(`SHIPPED-FALLBACK`). A stored
template always wins over the shipped one. To send your own text, store it with
`bin/mail.js templates set`, or point `services.email.templatesRootDir` at your
own Pug directory to seed that instead (`bin/mail.js templates seed --from <dir>`
on an existing deployment: it overwrites only the types found in that
directory). Storing one language of a type that had none switches it to the
partly stored rule above: store every language you send, or seed from a
directory that holds them all. A mail switched on that is left without any
template in the default language (neither stored nor shipped) fails at every
send; the core says so at start.

**Templates that carry a one-time secret.** The password reset, address
verification, welcome, registration code and account transfer (named, claim) mails
hand a secret to the account holder. Through the admin API, their templates (under
the configured and the default names) and any template that prints a secret
variable are written or removed only by an administrator holding `config:security`
(`owner`), with a recent second factor; `mail:write` alone (`operator`) keeps the
other notices. A variable is a secret one by its name: `*_TOKEN`, `*_CODE`,
`*_LINK`, `*_SECRET`, `*_KEY`, or the suffix alone (`CODE`). In a template that prints one, on every path (admin API,
`bin/mail.js`, seeding, sending):

- a secret variable is printed as text standing alone (white space, or the start or
  end of a block, around it; closing punctuation may follow), never in the subject;
  a `*_LINK` or `*_URL` variable may also be the whole `href` of an `a`; no other
  variable is an attribute value. The address of a link counts as printed at its end
  (the text version of the mail shows it there): leave white space after a link before
  a secret, and around a link without text;
- no raw HTML (`<` in text), `style`, form or media tag: Pug tags and inline
  `style` attributes that load nothing;
- literal links are `https:` / `http:` on the platform's own hosts (those of
  `auth.passwordResetPageURL`, `auth.emailVerificationPageURL`, `service.account`,
  `portal.url`, `dnsLess.publicUrl`, `dns.domain` and its subdomains) or
  `mailto:` followed by an address alone, images on the same hosts or `cid:`. List
  other hosts (the one of a logo, for example) in
  `services.email.templateLinkHosts`, on every core: host names, or `*.example.com`
  for any one label under a domain. `*` alone, and a wildcard on a top-level domain,
  a common second-level one (`*.com`, `*.co.uk`), a well-known hosting domain
  (`*.github.io`) or an IP address refuse the boot and `check-config`: a guard against
  a slip, not a full list of the domains where others get names. List `*.domain` only
  for a domain whose every name is yours: it allows every host one label under it,
  literal links included, and the label `USERNAME` gives is chosen by the account
  holder. The account-transfer mails go to a beneficiary with the holder's name in
  such a host: under `dns.domain` the platform answers that host, under another
  domain it is safe only if no user can get `<their username>.<domain>` there. An
  administrator holding `dns:write` (`operator`) can create a host under
  `dns.domain`: review what an `owner` links to there;
- a templated address is an `href` of an `a` or a `src` of an `img` written as a
  backtick literal, `` a(href=`https://${USERNAME}.pryv.me/`) ``: Pug does not
  replace `#{...}` (nor `${...}` in quotes) in an attribute. `https://` (or
  `http://`) is written out (a backtick `mailto:` or `cid:` is refused); in the
  host, a variable is a whole label and only `USERNAME` (always one DNS label), and
  the host with each such label read as `*` must be allowed as above (under
  `dns.domain`, `www.${USERNAME}.<domain>` too; a `*.domain` entry allows the first
  label only: on a core without `dns.domain`, `https://${USERNAME}.<domain>` needs
  that entry); any other variable but a secret one may follow in the path, the query
  or the fragment. No user part, port, encoded or non-ASCII character in the host,
  and never a secret variable in such an address. A link that must carry a
  credential carries a one-time shared-secret key (`POST /shared-secrets`), never a
  long-lived token: the secrets of these mails stay limited to the shipped link
  forms above;
- a variable the mail is not given prints `undefined` in a templated address.
  `USERNAME` is given to every mail of an account (welcome, email verification,
  password reset, MFA change, external id release, auto-deletion and transfer
  mails, OAuth review decision) and not to the email-challenge one (no account
  exists yet when it is sent). A test mail (`send-test`) gives `USERNAME` the fixed
  name `sample`, which no account can take, and `EMAIL` the recipient's address.

In every template, the tags that load or run something (`script`, `link`,
`iframe`, `form`, `meta`...) and `on...` attributes are refused, written in Pug or as
raw HTML, as are dotted variables (`#{USERNAME.x}`), a void tag (`br`, `img`...) with
content and a source above 65536 characters. A stored template that is not allowed is
not used. For the mails the release ships, none is lost: the subject and body shipped
with the release are sent in its place (a language the release does not ship falls back
to the default one); a template of a type of your own has no replacement: its mail uses
the one of the default language, or is not sent. The core says so at start, and the row
stays as it is. `node bin/mail.js templates validate` lists the refused rows
(`INVALID`, exit code 2), what is sent instead (`REPLACED`), the types sent from the
shipped set because the store has none for them (`SHIPPED-FALLBACK`), the templates of these
mails that are not the shipped ones (`DIFFERS`: review them) and the addresses of other hosts in
their text (`HOST`). Run it after an upgrade, once every core runs the new release:
a core of an earlier release still accepts an `operator`'s edit. Templates held by
an external mail service or by Mandrill are not covered.

**Review decisions for developers (`oauth-review-decision`).** With the
developer API on (`oauth.clientRegistration.mode: delegated`), a reviewer's
decision about a developer's application, or about a publisher account that
entered the developer space, is mailed to the account (switch
`services.email.sendOauthReviewDecision`, on by default; template name
`services.email.oauthReviewDecisionTemplate`). A deployment whose templates
were seeded before it was added sends the shipped templates; to send your own
text, add it with
`bin/mail.js templates set` (from `components/mail/templates/oauth-review-decision/`,
`en` and `fr`). With `mandrill`, create a template of that name in your
Mandrill account; its merge variables are listed in `config/default-config.yml`
(`APP_NAME` and `REASON` are free text: let Mandrill escape them). The mail and
the notice event in the account are written by the account's home core only:
take review decisions there (the portal sends the read and the approval of a
submission there anyway). A platform that ran a development build of the
developer API before this release may hold client or publisher rows whose
`by` names a delegate as `delegate:<username>@<host>`; later acts write
`delegate:<relationship id>`, the older entries stay as they are.

Legacy alternative: the external `service-mail` process.

```yaml
services:
  email:
    sendResetPassword: true
    sendWelcome: true
    method: microservice
    url: http://service-mail-host:9000/sendmail/
    key: <shared-secret>
```

### Access cache

Each API worker caches accesses, stream trees and username lookups, and the
workers tell each other when one of them changes. Every cached entry also has a
maximum age, so a worker that missed such a message (broker restart, race) stops
using a deleted or changed access after at most that long:

```yaml
caching:
  accessMaxAgeSeconds: 60   # default; must be > 0
```

Lower values shorten that bound at the cost of more storage reads (about one per
active user per worker per period).

### Shared accesses held to their managing access (`accesses.childClip`)

A shared access created by an app access (or through an OAuth session: by that
session's consent grant) can be held, at each call, to what that app access
holds at that moment, whatever its own stored permissions say:

```yaml
accesses:
  childClip: 'off'   # default; 'enforce' turns it on
```

With `enforce`, per stream the shared access gets the narrower of its own level
and the app access's (`create-only` and `read` together give nothing), the app
access's `none` and `create-only` entries and forced streams, and its
`webhooks`, `secretSharing` and `accessCreation` restrictions; it is refused
("Access has expired.") once the app access has expired or was deleted. This
covers shared accesses whose stored permissions were never narrowed (created by
earlier releases, or before a stream was moved under a shared stream), its
webhooks (one tried while the app access forbids `webhooks` or is gone goes
`inactive` and stays so: it is reactivated through the API once the app access
allows it), a token exchange of it (the session is minted within the app
access, its forced streams included, and expires no later than it) and the
relationship reach methods (only the scopes the app access itself anchors).
`off` is planned to stop being the default in a later release. Stored
permissions are unchanged (`accesses.get` and `access-info` return them), shared
accesses created by the account owner are not concerned, and one whose creator
left no trace at all keeps working unlimited (`bin/access-scope-audit.js` lists
it). Two things are not re-cut when the setting is turned on or the app access
narrowed outside the API (written storage-direct, or a stream moved): sessions
already obtained by exchanging a shared access keep the reach they were minted
with until they expire or are exchanged again; and the scopes of a webhook of
the shared access stay as prepared, so it still signals a change in a stream
the app access no longer holds (no data is read with it). The remedy for both:
an `accesses.update` of the app access with its own permissions rewrites the
stored permissions of the shared accesses that reach further, which re-scopes
their webhooks and ends the sessions exchanged from them. A shared access
holding `relationshipReach: allowed` on a relationship scope its app access
does not anchor itself (created before such an access was refused at creation)
keeps that reach with `off` until it is re-created within the app access's
scopes; `enforce` drops it at use time. Before turning it on, run `node bin/access-scope-audit.js` (read only)
on the core: it lists those too ("reaching unanchored scopes"). A per-core row of the platform store can only set `enforce`
(applied by each worker within the store's polling period); to turn it off,
remove the row (the files then decide). Cost: one cached read of the managing
access per worker per `caching.accessMaxAgeSeconds`.

### Storage used per account

`account.get` answers each account's `storageUsed` (`dbDocuments`, `attachedFiles` in
bytes). The core recomputes it for its own accounts in one API worker: a first pass about
15 minutes after boot, then every `account.storageUsed.intervalHours` (about 2 minutes for
17,000 accounts). The end of each complete pass is recorded per core in the platform store:
a restart less than `intervalHours` after it runs no pass at boot (the log says when the next
one runs), so the figures are refreshed `intervalHours` after the last complete pass, not
15 minutes after each restart. Each pass logs a start line and an end line with its duration:

```yaml
account:
  storageUsed:
    intervalHours: 24   # default; 0 turns the job off
```

With the job off, the figures stay as last computed; run
`node components/api-server/bin/nightly` yourself (for example from cron, or
`docker exec --user node <container> node components/api-server/bin/nightly`) to recompute them once.

### Platform trail: retention and export

Each core keeps a platform trail: the records of the administration acts without an account
of the core (`GET /system/admin/audit`, `node bin/admin.js audit tail`). It is kept until you
set a retention, per core, in the configuration files (never through
`/system/admin/platform-config`, so that an administration session cannot shorten the record
of its own acts):

```yaml
audit:
  platformTrail:
    retentionDays: null   # default: kept. Else a whole number of days from 30 to 36500
```

The boot and `bin/check-config.js` refuse any other value (`0` included: `null` is the only way
to say "keep"), and warn under 365 days, and when the retention can never apply (audit off, or
audit filters that do not keep `admin.platformTrail.pruned`). Choose the period with your
obligations: **2190** (six years) for a HIPAA-regulated core or when unsure, **1095** otherwise;
below 365, write down why. With a retention, the pass that follows each account auto-deletion
sweep removes, at most once a day per core, the records older than that, oldest first (up to
50,000 per pass; a larger backlog goes over the next sweeps, every
`account.autoDeletion.sweepIntervalMs`, 6 hours by default: about 200,000 records a day, so a
trail that grows faster than that, with public calls opted in, needs a shorter interval or
fewer calls kept). Before removing anything it writes the record of the removal in the trail
(`admin.platformTrail.pruned`: the cut-off, how many, the first and last record removed, and in
`exportRef` the latest recorded export whose range covers them, or `null`), reads it back, and
sends it through syslog when `audit.syslog.active` is on; when that record cannot be written or
read back, nothing is removed and the log says why. The accounts' own audit trails have a
retention of their own ([Account trails: retention](#account-trails-retention)).
With the audit chain on, the cut stops below the first record not old enough yet in chain order,
an anchor (a checkpoint at the cut) goes in the record of the removal, and a trail that fails its
own verification is not pruned (an ERROR at each sweep): see
[docs/audit-chain.md](docs/audit-chain.md#retention-with-the-chain).

The removed records go nowhere. Export what must be kept before the retention reaches it:

```
node bin/admin.js audit export --out /backups/trail-2026-11.jsonl --since 2026-11-01T00:00:00Z --until 2026-12-01T00:00:00Z
```

The file holds one record per line, oldest first; `<file>.manifest.json` beside it holds the
range, the count and the SHA-256 of the file, which the command also prints and records in the
trail (`admin.cli.trail.exported`). `--since` is included and `--until` excluded, so monthly
exports from a cron job tile without overlap; run them at a shorter period than the retention.
`--until` must be at least 60 seconds ago, and defaults to 60 seconds ago: a record takes its time
before its write commits, so the last minute is left to the next export, which starts at the
previous `--until`. Both files are mode 0600 and never overwritten, even by an export of the same
name running at the same time; temporary files a stopped export left beside them are removed by the
next one. The command exits with status 1 when the files are complete but the record of the export
could not be written; when the audit filters do not keep `admin.cli.trail.exported`, it says the
export is not recorded. In a container, run the command as the
server's user (`docker exec --user node <container> node bin/admin.js audit export ...`): with
SQLite audit storage, a trail file of another OS user is refused. To make the archive tamper-evident,
sign the manifest with your own tool (minisign, gpg, cosign) and keep both on write-once storage.
The archive is personal data too (account ids, keyed name hashes, IP addresses of opted-in public
calls): keep it under the same retention policy as the trail. With SQLite audit storage the trail's
file does not shrink after a removal (its free pages are reused); if the space matters, run `VACUUM`
on it with the core stopped, as described in
[docs/audit-chain.md](docs/audit-chain.md#sqlite-disk-space-and-trails-stored-out-of-time-order).

To remove nothing that is not in an export ("archive six years, keep one year online"), turn on
the export watermark:

```yaml
audit:
  platformTrail:
    retentionDays: 365
    pruneOnlyExported: true   # default false
```

A removal then goes no further than the range the recorded exports (`admin.cli.trail.exported`)
cover without a gap from the oldest record, and never past the retention. An export without
`--since` covers everything before its `--until`; exports that tile (`--since` of one is the
`--until` of the previous) join; a missing month stops the cut at its start until an export of it
is recorded. **Make the first export without `--since`**: coverage starts at the oldest record of
the trail, so a first export that starts later covers nothing and the watermark holds everything
back. With no such export, nothing is removed and the log says how many records wait. The
removal record then holds `pruneOnlyExported: true` and `exportedUntil`. The watermark proves an
export was made and recorded, not that the file is still kept or readable: that stays yours.
`bin/check-config.js` warns when it is on with no retention (the daily pass removes nothing; the
command below still honours it) or when the audit filters drop `admin.cli.trail.exported`.

To remove by hand (with no retention set, or to drain a backlog without waiting for the next
pass):

```
node bin/admin.js audit prune --before 2025-01-01T00:00:00Z --dry-run
node bin/admin.js audit prune --before 2025-01-01T00:00:00Z --yes
```

`--before` takes a duration (`400d`), a date (`2025-01-01`, read as 00:00 UTC) or an ISO 8601
date-time with its zone (`2025-01-01T00:00:00Z`, `...+01:00`); anything else is refused, as for the
`--since` and `--until` of `audit tail` and `audit export`. The records strictly older go,
oldest first. The rules are the daily pass's: at most 50,000 records a run (the command says when
more are due: run it again), the record of the removal written and read back first
(`admin.platformTrail.pruned`, `trigger: 'cli'`, subject `cli` with the OS user, `before` in its
`diff`), the watermark honoured. It is refused when `--before` is later than the retention allows
(with `retentionDays: null`, later than 30 days ago), when the record cannot be written or the
audit filters would not keep it, and while another removal of the core runs (the daily pass or
another `audit prune`: they share a window in the platform store; a run that was stopped before its
end leaves that window for at most one hour). `--dry-run` shows the cut, the count, the first and
last record and what the watermark holds back, and writes nothing. Run it as the server's user,
like the export.

This is a deletion path that exists with no key set. The command applies the configuration it is
started with, so whoever runs it as the server's user can lower a configured retention down to the
30-day floor, or turn the watermark off, for that run (a `--config` file, an environment override).
What holds whatever the files say: never a record younger than 30 days, only an oldest prefix, and
never without the record of the removal written first (holding the `retentionDays` and
`pruneOnlyExported` the run used). Restrict shell access accordingly, and forward the audit syslog
channel off the host if the record of a removal must survive a later removal.

### Account trails: retention

Each account has its own audit trail: the record of who did what to its data (accesses, calls,
administrators' acts on it). It is kept, as in earlier releases, until you set a retention, per
core, in the configuration files only (never through `/system/admin/platform-config`, so that an
administration session cannot shorten the record of its own acts):

```yaml
audit:
  accountTrails:
    retentionDays: null   # default: kept. Else a whole number of days from 30 to 36500
```

Nothing is removed on an upgrade. The boot and `bin/check-config.js` refuse any other value (`0`
included), and warn under 365 days, when nothing could be removed (audit off, or
`audit.storage.filter` dropping `account.auditPruned`, the record each removal writes first), when
`audit.chain.active` is `false` (nothing is removed from a chained trail, and each attempt writes
one record outside the chain), and when `audit.onUserDelete` is `keep` (the kept trails of erased accounts are cut too: "keep" then
means "kept `retentionDays` after each record"). The boot logs `Audit retention: account trails cut
at N days`. Choose the period with your obligations, and write it in your retention policy: a long
one serves accountability (HIPAA 164.312(b) and 164.316(b)(2), whose six years are commonly applied
to audit records; the accounting of disclosures of 164.528, which reaches back six years; ISO 27001
A.8.15), a short one storage limitation (GDPR Art.5(1)(e)): **2190** (six years) for a
HIPAA-regulated core or when unsure. A core that serves an accounting of disclosures from the audit
trail cannot answer for a period it has removed, and the retention does not reach your backups:
keep them as long as your policy says.

With a retention, the pass that follows the platform trail's (after each account auto-deletion
sweep) visits, once a day per core, every account trail whose oldest record is older than the
retention plus 7 days, and cuts it down to the retention: a record leaves 0 to 7 days after it
reached the retention. In each trail it first writes the record of the removal
(`account.auditPruned`, readable by the account holder with the rest of the trail: when, how many,
under which retention) and, with the audit chain on, a prune anchor at the cut, then removes the
oldest records. At most 20,000 records per trail and per pass and 5 minutes of work per sweep (the
walk goes on at the next sweep): enough for the records of a day, not for a backlog. A pass that
removed something writes `admin.accountTrails.pruned` in the platform trail (counts only). What a
cut proves and what it gives up, the auditor's side (`verify`, `--no-account-cuts`) and the details:
[docs/audit-chain.md](docs/audit-chain.md#the-accounts-trails).

**The first backlog, by hand.** When you set the key on a core that has kept years of records,
remove what is due first with the command, in a process of its own, as the server's user:

```
node bin/admin.js audit prune-users --days 2190 --dry-run
node bin/admin.js audit prune-users --days 2190 --yes
```

(in a container: `docker exec --user node <container> node bin/admin.js audit prune-users ...`).
`--days n` cuts at n days ago, `--before <when>` at a date (as for `audit prune`); never later than
the retention allows (with `retentionDays: null`, never later than 30 days ago). `--user <id>`
(repeatable) takes those accounts only; without it, every due trail in id order. `--dry-run`
writes nothing and prints, counted by time, "at most N records in K trails" with the largest ones.
`--yes` cuts each trail in cuts of at most 100,000 records until nothing more is due, each recorded
in the account's trail first (`trigger: 'cli'`), and stops between cuts after `--max-minutes`
(default and at most 50): it then says so, exit 0, run it again. It never runs at the same time as
the daily pass (they share a window in the platform store: exit 2 while the other holds it). With
SQLite audit storage it never opens an audit file of another OS user (it names it: run it as that
user, exit 1, or exit 2 when it is the case of every file it meets first), and its summary ends with
`the audit files keep their size`. `--json` prints one object. Exit 0: done, nothing due, or
stopped on its time; 1: a trail refused, failed or not opened (the others were handled); 2: not
started. Measured on a laptop: about 18,000 records a second on PostgreSQL, 21,000 on SQLite.

**A trail whose records were removed by other means is never cut.** If records of an account's
chained trail were removed without a prune anchor (by hand, by SQL, or by a script calling the
audit storage's `pruneRange` / `pruneThrough` without the seq ceiling), that trail fails `verify`
for good (`seq-gap`), and the retention refuses it, on every core, with or without a checkpoint
key: nothing is removed from it and it keeps growing. The pass logs one ERROR per pass with the
count and the first ten ids; `verify --user <id>` reads it, and `prune-users --user <id> --yes`
refuses it with the first missing position.
A script of your own that removes old audit records must pass the ceiling `0` as third argument
to **both** calls (`pruneRange(before, max, 0)`, `pruneThrough(boundary, limit, 0)`): only records
outside the chain then go. Once the key is set, stop such a script.

**Disk space.** With SQLite audit storage the files keep their size after a removal (the freed
pages are reused, so they stop growing): to give the space back, see the `VACUUM` procedure in
[docs/audit-chain.md](docs/audit-chain.md#sqlite-disk-space-and-trails-stored-out-of-time-order)
(core stopped: required for a file of 1 GB or more). On SQLite the daily removal runs inside the API
process, in steps sized to hold it for a few tens of milliseconds. One case goes over: an account
restored from a backup whose records were not written in the order they were stored (a backup
reordered by another tool). Each record of such a trail sits on a disk page of its own, a step
reads up to 5,000 of them, and when they are not in memory the process waits for the disk
(measured from 0.03 to 0.6 s per step on a laptop, more on a slow disk). Cut such a trail with
`bin/admin.js audit prune-users --user <id>`, which runs in a process of its own. A backup made by
`bin/backup.js` is not this case: it lists the records in the order they are stored.

With PostgreSQL audit storage, keep autovacuum on for the audit tables (`audit_events`,
`audit_chain`); after a bulk load made with it off, run `ANALYZE audit_events, audit_chain;`: on
tables never analysed, the read of the oldest records of a trail sorts every due record of it
(hundreds of milliseconds per read on a trail of a million records, measured on a laptop).


## Running — standalone with HTTPS

master.js supports built-in SSL — no reverse proxy needed.

### Option A: backloop.dev (development)

```yaml
http:
  ssl:
    backloop.dev: true
dnsLess:
  isActive: true
  publicUrl: https://my-computer.backloop.dev:3000
```

```bash
NODE_ENV=development node bin/master.js --config override.yml
```

### Option B: custom certificates (production)

```yaml
http:
  ip: 0.0.0.0
  port: 443
  ssl:
    keyFile: /path/to/privkey.pem
    certFile: /path/to/fullchain.pem
    caFile: /path/to/chain.pem       # optional
dnsLess:
  isActive: true
  publicUrl: https://your-domain.com
```

```bash
NODE_ENV=production node bin/master.js --config override.yml
```

At boot, a certificate whose validity window does not contain the host's clock is reported with a warning (`TLS certificate at http.ssl.certFile: local clock ... is outside the certificate validity window ...`): either the host clock is wrong or the certificate is stale. Tolerance on `notBefore`: `cluster.clockSkewSeconds` (default 30 s, `0` disables).

**Note**: When using built-in HTTPS, the public API port also routes HFS series traffic in-process: clients only need access to the configured `http.port` (typically `:443`), and HFS stays on its internal port (`:4000`), reached through a dispatcher in front of the api-server. Image previews are routed the same way: `/{user}/previews/events/{id}` (or `/previews/events/{id}` with the username in the host) goes to the previews worker on its internal port (`:3001`).

> **HFS in standalone mode**: high-frequency series endpoints (`/{user}/events/{id}/series`, `/{user}/series/batch`) are routed from the public port to the HFS worker on `:4000` by an in-process dispatcher in api-server. Set `cluster.hfsWorkers: 1` (or more) to enable HFS; SDKs read `features.noHF` on `/service/info` to know whether the cluster serves HFS (auto-derived from `cluster.hfsWorkers` — explicit `service.features.noHF` in config takes precedence).
>
> The in-process dispatcher is the **quick / out-of-the-box** path. For long-term high-throughput installs, front the cluster with nginx — see `docs/nginx-ingress-sample.conf` for the reference vhost. nginx is more efficient at proxying and unlocks edge features (rate-limiting, header munging, static assets).

### Option C: built-in HTTPS with auto-renewed Let's Encrypt certificate

You can skip the manual certbot step entirely. Add the `letsEncrypt` block and leave `http.ssl.certFile` / `keyFile` pointing at the managed paths:

```yaml
http:
  ip: 0.0.0.0
  port: 443
  ssl:
    keyFile: var-pryv/tls/your-domain.com/privkey.pem
    certFile: var-pryv/tls/your-domain.com/fullchain.pem
dnsLess:
  isActive: true
  publicUrl: https://your-domain.com
letsEncrypt:
  enabled: true
  email: ops@your-domain.com                # optional ACME account contact; omit for none
  atRestKey: '<base64 of 32 random bytes>'   # see below
  certRenewer: true                          # single-core → this IS the renewer
```

Generate the `atRestKey` once:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Paste the resulting string into the YAML (mode 0600 on the override file — it carries admin-level material). In a multi-core deployment every core must have the **same** `atRestKey`; `certRenewer: true` is set on exactly one core (usually the cluster CA holder).

`letsEncrypt.atRestKeyPrevious` (optional, empty by default, a secret like `atRestKey`: base64 of 32 bytes, the same on every core, different from `atRestKey`) holds the former key while `atRestKey` is changed: a platform store row that `atRestKey` does not open (`tls-cert/<hostname>`, `tls-acme-account`) is opened with it and rewritten under `atRestKey` by the `certRenewer` core. A core whose keys open neither logs the row once at its start, with the fix, and leaves it in place. `node bin/certificates.js status` says under which key each row opens (with the fingerprint of each key, computed on the decoded key, and the URL of each ACME account); `node bin/certificates.js drop --yes [--account | --account-only | --hostname <name>]` removes the rows so that the renewer issues afresh (after an exposure of the key, or when the former key is lost). After an exposure, do not set the exposed key as `atRestKeyPrevious`, and removing the rows is not the whole response: the former certificates stay valid until revoked and the former ACME account stays active at the CA. `node bin/certificates.js retire --account <URL> --yes` deactivates the stored ACME account named (`retire --account` lists them; before `drop --account` removes their keys) and `node bin/certificates.js retire --certificates <folder> --yes` revokes the former certificates copied aside (once every core serves the new one; never the one stored as live). The procedure, and pinning issuance to the platform's ACME account with a CAA `accounturi` record: "Rotating `letsEncrypt.atRestKey`" and "After an exposure" in [SINGLE-TO-MULTIPLE.md](SINGLE-TO-MULTIPLE.md#rotating-letsencryptatrestkey).

The core derives hostnames from your topology — wildcards for `dns.domain`, single host for `dnsLess.publicUrl` or `core.url` — so there is no separate `hostnames` list to keep in sync. The renewer handles initial issuance, renewal (default 30 days before expiry), and cluster-wide replication via rqlite. Cert files land at `var-pryv/tls/<hostname>/{fullchain.pem,privkey.pem}` (wildcards become `wildcard.<apex>`). Operators with a reverse proxy can point `letsEncrypt.onRotateScript` at a script (`nginx -s reload`, `systemctl reload caddy`, …) — see `SINGLE-TO-MULTIPLE.md` for the multi-core walkthrough and the Cluster security section below.

A renewed certificate is written to disk and hot-swapped only when the host's clock falls inside its validity window (tolerance `cluster.clockSkewSeconds`, default 30 s, `0` disables). Otherwise the core logs `refusing to materialize <hostname>: ...`, keeps serving the previous certificate and retries every minute, so fixing the clock (chronyd / ntpd) is enough to recover.

When `letsEncrypt.enabled: false` (the default), everything in Options A and B works exactly as before.


## Running — behind nginx

Use nginx for SSL termination and multi-port routing.

```yaml
# override-config.yml — no SSL, nginx handles it
http:
  ip: 0.0.0.0
  port: 3000
dnsLess:
  isActive: true
  publicUrl: https://your-domain.com
```

```bash
NODE_ENV=production node bin/master.js --config override.yml
```

### Client addresses behind a proxy (`http.trustedProxies`)

The client address recorded in the audit log (`source.ip`), and the host a DPoP proof is
checked against, come from `X-Forwarded-For` / `X-Forwarded-Host` / `X-Forwarded-Proto` only
when the request arrives from a proxy listed in `http.trustedProxies` (IPs, CIDRs, or the names
`loopback`, `linklocal`, `uniquelocal`). The default, `['loopback']`, covers nginx on the same
host and the core's own HFS dispatcher: nothing to configure. A proxy on another host, or one
reaching the core over a Docker bridge (Dokku's nginx, for instance, arrives from `172.17.0.1`),
must be listed, or every request is recorded with the proxy's address:

```yaml
http:
  trustedProxies: ['loopback', '172.17.0.1']
```

Make the proxy overwrite all three headers with what it sees, never append to them or pass the
client's own through: `proxy_set_header X-Forwarded-For $remote_addr;`, `proxy_set_header
X-Forwarded-Host $http_host;`, `proxy_set_header X-Forwarded-Proto $scheme;` (a trusted proxy
that forwards a client-sent `X-Forwarded-Host` lets that client pick the host a DPoP proof is
checked against). When `X-Forwarded-Host` or `X-Forwarded-Proto` holds several values, the
core reads the last one, the value the proxy facing it wrote. With proxies chained in front of
the core (an edge TLS proxy, then an inner one), one proxy sets these two headers: the edge one
overwrites them with the public host and scheme, every proxy after it passes them on unchanged,
and none appends. A chain where each hop appends ends with the inner hop's view (`http`, an
internal name): DPoP proofs, which are signed for the public URL, then fail. A core exposed
directly (Options B and C)
keeps the default: clients cannot choose the address recorded for them. The boot log names the
list in use (`client address attribution: X-Forwarded-For trusted from [...]`).

### Ports exposed by master.js

| Port | Service | Description |
|------|---------|-------------|
| 3000 | API (N workers) | REST endpoints, Socket.IO, registration |
| 4000 | HFS (M workers) | `/{user}/events/{id}/series`, `/{user}/series/batch` |
| 3001 | Previews (0-1) | `/{user}/previews/events/{id}` on the public port, served as `/{user}/events/{id}` |

### nginx configuration

```nginx
upstream api_backend {
    server 127.0.0.1:3000;
}

upstream hfs_backend {
    server 127.0.0.1:4000;
}

upstream previews_backend {
    server 127.0.0.1:3001;
}

server {
    listen 443 ssl;
    server_name core.example.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    client_max_body_size 50m;  # match config uploads.maxSizeMb

    # Default — API server
    location / {
        proxy_pass http://api_backend;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Socket.IO — WebSocket upgrade
    location /socket.io/ {
        proxy_pass http://api_backend;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }

    # HFS — high-frequency series
    location ~ ^/[^/]+/events/[^/]+/series {
        proxy_pass http://hfs_backend;
        proxy_http_version 1.1;
        proxy_set_header Host 127.0.0.1:4000;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location ~ ^/[^/]+/series/batch {
        proxy_pass http://hfs_backend;
        proxy_http_version 1.1;
        proxy_set_header Host 127.0.0.1:4000;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Image previews: the worker expects the URL without `previews/`; keep the
    # client Host (with the username in the host, the worker reads it there)
    location ~ ^/(?:[^/]+/)?previews/events/ {
        rewrite ^/((?:[^/]+/)?)previews/(events/.*)$ /$1$2 break;
        proxy_pass http://previews_backend;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}

server {
    listen 80;
    server_name core.example.com;
    return 301 https://$host$request_uri;
}
```

### Important nginx notes

**HFS Host header**: the `proxy_set_header Host` for the path-style HFS locations should be a plain IP:port (e.g. `127.0.0.1:4000`). With the username in the host (`dns.domain` set), the HFS worker moves the host's first label into the URL path, so a public host name there would corrupt the route. In dnsLess mode the HFS worker leaves the host alone, as the api-server does, so the plain IP:port is harmless and keeps the same config valid in both modes.

**Previews Host header**: the previews location keeps the client Host (`$http_host`), unlike HFS. With the username in the host, the URL the worker receives (`/events/{id}`) carries no username, and the worker takes it from the Host. In dnsLess mode the user is in the path and the Host is not read.

**Socket.IO in cluster mode** — When `apiWorkers > 1`, the server only accepts WebSocket transport (no HTTP long-polling). This is because cluster round-robin scheduling breaks polling session state across workers. Clients must connect with `transports: ['websocket']`.

**Hosted sites behind nginx** - the in-process dispatcher recognises a hosted site by the `Host` header, so the `location /` block must keep `proxy_set_header Host $http_host;` (as in the sample). nginx terminates TLS there, so a site sends HSTS only with `hsts: always` (see [Hosted sites](#hosted-sites-static-folder-or-fixed-proxy-on-a-reserved-name)). Alternatively serve the folder from nginx with its own `server` block and leave `hostedSites` for the name reservation and the DNS answer.

**Rate limiting** - the sample vhost only rate limits OAuth2. For per-route and per-token limits, fail2ban jails, and the list of limits the core already applies in-process, see [Rate limiting and DoS protection](https://pryv.github.io/customer-resources/rate-limiting/).

## Hosted sites (static folder or fixed proxy on a reserved name)

A platform name can serve a web site instead of a user account: a folder of static files
(an auth / account UI bundle, a landing page, `assets/index.json`) or a fixed upstream that
the core proxies. The name becomes a reserved username on every core.

```yaml
# override-config.yml
hostedSites:
  account:
    static: /srv/pryv/sites/account         # absolute folder holding index.html (404.html optional)
  docs:
    proxy: https://example.github.io/docs/  # fixed upstream; the request path and query are appended
    forwardQuery: true                       # optional, proxy only: false sends the path alone upstream
    headers:                                 # optional, added to every response of this site
      content-security-policy: "default-src 'self'"
    frameAncestors: ["'self'", "https://app.example.com"]  # optional, who may frame the site
    hsts: auto                               # optional: auto (default), always or never
```

Where the site answers:

| Topology | URL of site `account` | Origin |
|---|---|---|
| DNS (`dns.domain` set, `dnsLess.isActive: false`) | `https://account.<dns.domain>/` | its own origin, covered by the `*.<dns.domain>` certificate |
| dnsLess (`dnsLess.isActive: true`) | `<dnsLess.publicUrl>/account/` | **the same origin as the API**, not a separate one |

In dnsLess mode the site shares the API's origin (one host name, one certificate): build a
bundle for that base (e.g. Vite `--base=/account/`), and prefer the DNS topology for
anything that must not share an origin with the API. A site name cannot shadow an API route
there (`reg`, `system`, `www`, `auth`, `users`, `oauth2`, `service`, `apps` are refused; `access` is refused in every topology).
Without `dns.domain` and without dnsLess there is no host name to match, and the boot is
refused.

Static sites behave like GitHub Pages: `index.html` for a folder (a folder without its
trailing slash redirects), `/page` serves `page.html`, a miss serves `404.html` with status
404 (or a plain-text 404), `ETag` / `Last-Modified` with `304`, `Range`, `HEAD`,
`Cache-Control: public, max-age=0`. Dotfiles (e.g. a `.git` folder) and anything resolving
outside the folder (a symlink pointing out) answer 404. No compression: put nginx in front
for that. Files can be replaced at any time without a restart (writing in place, or swapping
in a new folder by rename at the same path). The folder's real path is resolved at boot, so if `static` is itself
a symlink that you re-point at a new release folder, restart the core afterwards.

Proxy sites forward `GET` and `HEAD` only. Request headers are forwarded by allow-list
(`accept`, `accept-encoding`, `accept-language`, `if-none-match`, `if-modified-since`,
`range`, `user-agent`): cookies, `Authorization` and the client address never reach the
upstream. Response headers are passed by allow-list too (content, caching and `location`
headers); `set-cookie` and `strict-transport-security` from the upstream are dropped. The
upstream's `Content-Security-Policy` is kept as a further policy after the site's own (see the
anti-framing paragraph below: it can tighten, never relax framing), and its `Permissions-Policy`
is kept unless the site's `headers` set one. The upstream policy applies as written, under the
site's origin: its `'self'` means the site, so absolute references back to the upstream's own
host are blocked unless the policy lists that host. The site's `headers` cannot remove it (they
only add policies), so a policy that breaks the page behind the core must be fixed on the
upstream. A redirect inside the upstream base is rewritten to the site. An unreachable upstream
answers 502, a silent one 504 after 30 s. An `http://` upstream is accepted with a boot
warning (the content travels in clear between the core and the upstream). An upstream on
this platform's own domain is refused (it would loop).

The page's query is appended to the upstream request unless the site sets `forwardQuery: false`
(proxy sites only, default `true`): the upstream then gets the path alone. The wizard writes
`forwardQuery: false` for the administration portal proxied from GitHub Pages, so the portal's
sections, filters and searched names stay out of the Pages logs. An install made with an
earlier wizard adds that line to its portal entry by hand.

Every site answer carries `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin`, `Strict-Transport-Security:
max-age=31536000` when served over TLS (by default, see `hsts` below; this host only, no
`includeSubDomains`) and the site's `headers`. The API's CORS, JSON and `api-version` headers are never added, and the
core never sets a cookie for a site.

Whether an answer carries HSTS is set per site with `hsts`, from the configuration only (no
request header such as `X-Forwarded-Proto` is trusted):

- `auto` (default): only when the request reached this core over TLS. Behind a proxy that
  terminates TLS (nginx, a load balancer, Dokku) the core sees plain HTTP and sends none.
- `always`: on every answer. Set it when a proxy in front terminates TLS and the site is
  reachable over HTTPS only (plain HTTP redirected or closed): browsers then refuse plain
  HTTP to that host for a year. In dnsLess mode the site shares the API's host, so this
  applies to that whole host. The header only takes effect when the browser received it over
  HTTPS (RFC 6797): on a site reachable over plain HTTP only it does nothing.
- `never`: never, even over TLS.

A `strict-transport-security` in the site's `headers` is sent as written and replaces the
built-in value, whatever `hsts` says (e.g. to add `includeSubDomains` or `preload`).

Every site answer (any status, including 404 and the redirects) also refuses to be framed,
against clickjacking: `Content-Security-Policy: frame-ancestors 'none'` and
`X-Frame-Options: DENY`. To let other pages frame a site, list them in `frameAncestors`
(CSP source expressions, e.g. `"'self'"` or `"https://app.example.com"`; no spaces, `;` or
`,`): the answers then carry `frame-ancestors <the list>`, plus `X-Frame-Options:
SAMEORIGIN` when the list is `["'self'"]` alone (X-Frame-Options cannot express a list, so it
is omitted otherwise). Write the keywords with their single quotes (`"'self'"`, `"'none'"`;
unquoted, browsers read a host name), and `'none'` only alone. A `content-security-policy` in the
site's `headers` is sent as a second policy next to the anti-framing one (a proxy upstream's CSP
as a third): browsers enforce all of them, so each can tighten framing but not relax it. `x-frame-options` cannot be set in `headers`: use
`frameAncestors`.

Boot checks (the core refuses to start, with a message naming the site):

- a `static` folder that does not exist or holds no `index.html`;
- an existing user whose username is a site name (rename the user, or pick another name);
- a site name equal to the id of any core of the platform;
- a name that clashes with `reg`, `access`, `mfa`, `lsc`, `core.id` or a
  `dns.staticEntries` key, or any other shape error (`bin/check-config.js` reports these
  too, without a database).

With the embedded DNS (`dns.active: true`), `<name>.<dns.domain>` answers the A / AAAA of
the cores that serve the site. With an external DNS, point the name at those cores
yourself.

Known limitation: `/socket.io/` on a site host is still answered by the API's Socket.IO
endpoint, which takes that path before any other handler.

### Proxied sites for the whole platform (platform store)

The platform store can hold proxied sites for every core: `node bin/platform-config.js set hostedSites
'{"portal":{"proxy":"https://pryv.github.io/app-web-platform-portal/"}}'`, or the API / portal (owner, with a recent
second factor). The row adds sites to each core's own `hostedSites` (a core keeps the sites of its files) and is served
after a restart of the workers (`POST /system/admin/core/restart-workers`); the master of each core lists the new names
on its core-info row at its next load of the store (within `platform.configPollSeconds`), so they are reserved as
usernames and answered by the embedded DNS before the workers restart. A row only adds sites: it never changes a site
of a core's files (static or proxy), which is changed in those files. A row is narrower than the files:

- no `static` (a folder is one core's disk): proxied sites only, `https://` to a public host name (no IP address, no
  one-label name, no `localhost`, `.local`, `.internal`, `.lan`, `home.arpa` or other private or reserved domain). The
  core connects to it through the same guard as a platform-store event types source: a name that resolves to a
  private, loopback or link-local address is refused at connection (502).
- `headers` limited to `cache-control`, `content-security-policy`, `cross-origin-embedder-policy`,
  `cross-origin-opener-policy`, `cross-origin-resource-policy`, `permissions-policy` and `x-robots-tag`;
  `frameAncestors` limited to `'self'`, `'none'` (alone) and `https://` origins without wildcard; `hsts` `auto` or
  `always` (never `never`); at most 20 sites. A `content-security-policy` may carry `report-uri` / `report-to`: the
  browsers of the site's visitors then send their violation reports where the row says.
- A site name already held by an account, a core id, a static DNS entry or OAuth issuer label of a core, or a DNS
  record is refused at write (409 `hosted-site-name-in-use`, through the API and `bin/platform-config.js` `set`,
  `import` and `revert`, whose `--force` writes it anyway and says so in the tool's log line).
- **The whole row** is not applied on a core whose files hold a site under one of its names (static or proxy), or
  where its sites cannot be served (no `dns.domain` nor dnsLess, a name of that core, an API route in dnsLess): one
  name in conflict keeps all the row's sites off that core. The list route says why (`notApplied`); the write through
  that core is refused (400 `platform-config-cross-check`).
- **One site** of an applied row is left out on a core whose boot checks refuse it (an account or a core id holding
  its name, for instance an account created between the write and the restart): the other sites are served, the boot
  goes on, the boot logs name the site, and that core does not advertise the name (the account keeps its host: the
  API, HFS and previews workers all read `<name>.<domain>` as the account's). An operator tool run on the core that
  initialises the platform does not advertise the name again either.

Removing the row gives each core its files' sites back (after a restart of the workers). A core that must keep its own
sites pins the key (`platform.configStore.localOnly: [hostedSites]`).


## Adapter routes (a sidecar under `/adapter/<name>/`)

`adapterRoutes` exposes a sidecar container on the same host (a resource server for this core's
accounts) under `/adapter/<name>/` (and optional `/.well-known/<label>/adapter/<name>/` prefixes) on
every host the core serves, in both topologies, without an nginx in front. The core forwards every
method, header and body, streamed, and **authenticates nothing on those paths: the sidecar must**
(no core CORS, audit or rate limit there either). `adapter` is a reserved username; a core with a
route refuses to boot while an account named `adapter` exists.

```yaml
adapterRoutes:
  calendar:
    upstream: http://172.17.0.1:7450   # the sidecar's origin (bridge gateway or a container name)
    paths: ['/adapter/calendar/', '/.well-known/oauth-protected-resource/adapter/calendar/']
```

Keys, forwarded and stripped headers, the 400 / 413 / 502 / 504 answers, a Docker example and
troubleshooting: [docs/adapter-routes.md](docs/adapter-routes.md).

The platform store can hold the route names and their `paths` for every core (`bin/platform-config.js set
adapterRoutes '{"calendar":{"paths":["/adapter/calendar/"]}}'`, or the API / portal: owner, with a recent second
factor; at most 50 routes). `upstream`, `maxBodyBytes` and `idleTimeoutMs` stay in each core's files (the sidecar is
an address of the core's own network): the row merges by name with the files' routes, a route it names that a core's
files give no upstream is not served on that core (a warning at boot), and a row none of whose routes has an upstream
there is not applied there (`notApplied`). Applied at a restart of the workers.

## Data directories

| Path | Content |
|------|---------|
| `data/users/` | SQLite DBs (audit, user index, per-user account) |
| `data/users/{userId}/` | Per-user file attachments |
| `data/previews/` | Generated image previews |
| `data/rqlite-data/` | Platform DB (rqlite Raft log + SQLite snapshot) |
| `data/platform-config-cache.json` | Boot cache of the platform configuration (beside the user data root; `platform.configStore.cacheFile`); rebuilt at the next load of the platform store when lost |
| `var-pryv/managed-users/` | Managed store, SQLite engine (`storages.managed.sqlite.path`), only when `managedStorage.active`; see [docs/managed-storage.md](docs/managed-storage.md) |

## Encryption at rest (optional)

By default the data directories above are stored as plaintext on disk; encrypting
the underlying volume is the operator's responsibility (host full-disk encryption,
cloud-disk encryption, or PostgreSQL TDE for external PG). Platform *secrets*
(Let's Encrypt account keys, observability tokens, cluster bootstrap bundles) are
always encrypted at rest (AES-256-GCM).

For a turnkey option, a separately published image variant
**`pryvio/open-pryv.io-encrypted`** layers the
[`container-encrypted-volume`](https://github.com/pryv/container-encrypted-volume)
facility onto the stock image. It provisions and mounts an encrypted volume inside
the container on boot, so the data directories sit on ciphertext at rest. It is
**off by default** (`CEV_ENABLED=false`) — the variant boots exactly like the stock
image until you opt in — and the stock `pryvio/open-pryv.io` image is unchanged.

What it protects: stolen / decommissioned disks, off-host volume backups,
snapshots. It does **not** protect a running container (that is access control's
job). It satisfies the encryption-at-rest expectations of HIPAA §164.312(a)(2)(iv)
and GDPR Art.32(1)(a).

To enable (LUKS backend shown):

```bash
docker run --privileged \
  -e CEV_ENABLED=true \
  -e CEV_KEY_PROVIDER=aws-kms -e CEV_KMS_BLOB=/run/secrets/cev.blob -e CEV_AWS_REGION=eu-central-2 \
  -v pryv-encrypted:/app/var-pryv/encrypted \
  -v "$PWD/override-config.yml":/app/config/override-config.yml:ro \
  -p 3000:3000 \
  pryvio/open-pryv.io-encrypted:<tag>
```

Then relocate the data roots onto the encrypted mount in your `override-config.yml`
(absolute paths, no variable expansion; do **not** reuse `/app/var-pryv/rqlite-data`,
which is a declared `VOLUME`):

```yaml
storages:
  base:   { engine: sqlite }      # SQLite base storage lands on the mount
  series: { engine: sqlite }      # series on PostgreSQL requires base on PostgreSQL
  engines:
    sqlite:     { path: /app/var-pryv/encrypted/mnt/users }   # attachments co-locate here → already on the encrypted mount
    rqlite:     { dataDir: /app/var-pryv/encrypted/mnt/rqlite-data }
```

Notes:
- LUKS needs `--privileged` (or `--cap-add SYS_ADMIN` + device mappings); restricted
  Kubernetes Pod Security profiles may forbid it — use host-side FDE there instead.
- An **external** PostgreSQL data dir and remote S3 attachments are outside this
  mount — encrypt those operator-side / with bucket SSE.
- Key custody, rotation, and disaster recovery (key lost = data lost) are covered in
  the companion's [`docs/OPERATING.md`](https://github.com/pryv/container-encrypted-volume/blob/master/docs/OPERATING.md).
- The volume is unlocked and mounted as root; the server then runs as `node` like the
  stock image (see **Container user**), and the mount, under `/app/var-pryv`, is
  handed to `node` at each start.

## Docker / Dokku deployment

### What to persist

The container writes to two distinct roots. Only these need to survive restart:

| Container path | Purpose | Must persist? |
|---|---|---|
| `/app/data` | Your data root: per-user SQLite databases, attachments and SQLite audit / series (`storages.engines.sqlite.path`), previews (`storages.engines.filesystem.previewsDirPath`), and the error log if you want it kept (`logs.file.path`). **The server does not use `/app/data` unless your `override-config.yml` says so** (snippet under "Docker (plain)" below). | **YES** |
| `/app/var-pryv/rqlite-data` | PlatformDB — rqlite Raft log + SQLite snapshot | **YES** |
| `storages.managed.sqlite.path` | Managed store files (SQLite engine, `managedStorage.active` only). The default `/app/var-pryv/managed-users` is not on a volume and the boot check below does not look at it: set it to a mounted path beside the users directory, e.g. `/app/data/managed-users` | **YES** when used |
| `/app/bin-ext/rqlited` | rqlited binary baked into the image | **NO** — never mount over |
| `/app/config/override-config.yml` | Operator-owned overrides (never written by the server) | YES (or bake into image) |
| `/app/config/bootstrap-config.yml` | Written by `--bootstrap` when the core joins a cluster (cluster identity, platform secrets, mode 0600); below `override-config.yml` | YES on joined cores |

Inside the image the server refuses to start when `storages.engines.sqlite.path` would sit on the container's own filesystem (or on a tmpfs) while an engine writes durable data there (SQLite base, audit or series storage, or the filesystem attachment store); `PRYV_EPHEMERAL_DATA_OK=true` lifts this for a throwaway container. The same applies to a configuration passed as environment variables (`--env-file`, e.g. from `config-to-env`): set `storages__engines__sqlite__path` to a mounted path. The check only sees whether the path is on a mount: it cannot tell a named volume from an anonymous one or a Kubernetes `emptyDir`, so choose durable storage yourself.

The Dockerfile declares `VOLUME ["/app/var-pryv/rqlite-data"]` so this is the default persistent path for docker operators. **Do NOT bind-mount `/app/var-pryv` wholesale** — earlier image builds placed the rqlited binary at `/app/var-pryv/rqlite-bin/rqlited`, and a stray broad mount used to shadow it. The binary is now at `/app/bin-ext/rqlited`, outside any data path, so the trap is avoided by default.

### Diskless (PostgreSQL + S3, or PostgreSQL only) — nothing to persist on the app host

Single-core **dnsLess** deployments in full PostgreSQL mode can run with **no persistent filesystem at all** on the app container: every durable byte lives in PostgreSQL and an S3-compatible object store. This suits hosts with ephemeral disks and storage backends (SMB/NFS) that embedded databases can't run on.

When **low attachment volume** is foreseen, the S3 store can be dropped entirely: `storages.file.engine: postgresql` keeps attachments as chunked rows inside PostgreSQL — one durable service, one `pg_dump` covering everything. ⚠ Attachment bytes then inflate the database, its WAL and every backup; the server logs a warning at boot to that effect. Pick S3 for anything attachment-heavy.

Config recipe (the `init` wizard offers all of this when you pick dnsLess + postgresql):

```yaml
storages:
  base:     { engine: postgresql }
  platform: { engine: postgresql }   # no rqlite process, no Raft ports
  series:   { engine: postgresql }
  audit:    { engine: postgresql }
  file:     { engine: s3 }             # or: postgresql (LOW attachment volume only)
  engines:
    postgresql:
      host: <pg-host>
      database: pryv_db
      user: pryv
      password: <password>
    s3:
      endpoint: https://s3.example.com   # omit for AWS (region-derived)
      region: us-east-1
      bucket: pryv-attachments
      accessKeyId: null                  # null = AWS credential chain / IAM
      secretAccessKey: null
      forcePathStyle: true               # MinIO / most self-hosted stores
      keyPrefix: ''
    # The remaining paths are caches / unused placeholders — point them at
    # ephemeral storage (tmpfs). Nothing durable is written there.
    filesystem:
      previewsDirPath: /tmp/pryv/previews         # preview cache — rebuilt on demand
    sqlite:
      path: /tmp/pryv/users                       # unused in full PG mode
logs:
  file: { active: false }                         # console logging only
# letsEncrypt.tlsDir (when TLS is enabled) is also ephemeral-safe: certs are
# authoritative in the platform DB and re-materialized at boot.
# letsEncrypt:
#   tlsDir: /tmp/pryv/tls
```

Constraints (enforced at boot): `dnsLess.isActive: true`, `storages.base.engine: postgresql`, no embedded DNS (`dns.active`), no rqlite cluster discovery. Going **multi-core** later requires moving platform data back to rqlite first:

```bash
# master stopped; PostgreSQL reachable; rqlited started
node bin/migrate-platform.js --from postgresql --to rqlite
# then set storages.platform.engine: rqlite and restart
```

The same CLI migrates the other way (`--from rqlite --to postgresql`) when adopting the diskless shape on an existing deployment.

The shape is verifiable: the app container runs with `--read-only` rootfs + tmpfs mounts, e.g.

```bash
docker run -d --name pryvio --restart unless-stopped --stop-timeout 30 --read-only \
  --tmpfs /tmp --tmpfs /app/var-pryv \
  -v /host/config:/app/pryv:ro \
  -p 3000:3000 \
  pryvio/open-pryv.io \
  node bin/master.js --config /app/pryv/pryv-config.yml
```

### Docker (plain)

If you generated the config + launcher via the wizard (see **Configuration → Quickest path** above), just run the sibling `run-pryv.sh`. Otherwise, the manual form. The image sets `NODE_ENV=production` itself; the mounts below only hold data once your `override-config.yml` points the data paths at them:

```yaml
# override-config.yml (in addition to the minimal production config above)
storages:
  engines:
    sqlite:     { path: /app/data/users }            # per-user DBs, attachments, SQLite audit + series
    filesystem: { previewsDirPath: /app/data/previews }
logs:
  file: { active: false }     # console only; or: { path: /app/data/logs/api-server.errors.log }
```

(`rqlite.dataDir` keeps its default, `/app/var-pryv/rqlite-data`, the declared `VOLUME` mounted below.)

```bash
docker run -d --name pryvio --restart unless-stopped --stop-timeout 30 \
  -v /host/pryv/data:/app/data \
  -v /host/pryv/rqlite-data:/app/var-pryv/rqlite-data \
  -v /host/pryv/override-config.yml:/app/config/override-config.yml:ro \
  -p 3000:3000 \
  pryvio/open-pryv.io:2.0.0-rc.2
```

The default entrypoint dispatches on the first arg: no args boots `bin/master.js` (the normal server); `init <path>` runs the wizard; `check-config <path>` runs the validator; anything else passes through (e.g. `docker run pryvio/open-pryv.io node --version`).

The image is published for `linux/amd64` and `linux/arm64` under the same tag; `docker pull` picks the host's architecture. The encryption-at-rest variant (`pryvio/open-pryv.io-encrypted`) is published for both architectures as well.

#### Container user

The server runs as the image's unprivileged `node` user (uid/gid 1000), not as root. The container still starts as root: the entrypoint first hands the data directories to `node`, then drops to `node`, keeping only `CAP_NET_BIND_SERVICE` so ports 53, 80 and 443 still bind. This covers the normal boot (no arguments) and `node bin/master.js …` (the form the wizard's `run-pryv.sh` uses); `init`, `check-config`, `config-to-env` and other pass-through commands keep running as root, because they write into operator mounts.

- **Data directories handed to `node`** at each start: `/app/var-pryv`, `/app/data`, `/app/pryv/data`, `/etc/pryv/tls` and `/var/lib/pryv` (each only if present), plus any directory listed in `PRYV_OWNED_DIRS` (space-separated). Only entries not already owned by `node` change, so after the first start this is a walk of the trees (an inode walk, proportional to the number of files; start with `--user 1000:1000` to skip it once everything belongs to uid 1000, or see `PRYV_DATA_OWNERSHIP` below). Symbolic links inside them are changed, never followed. Set `PRYV_OWNED_DIRS` (directories holding only Pryv data: never `/` or a system directory) when `override-config.yml` puts data (`storages.engines.*` paths, `letsEncrypt.tlsDir`, `http.ssl.*`, `logs.*.path`, `cluster.tokens.path`) anywhere else. The cluster CA (`/etc/pryv/ca`) is not handed over at start: `bin/bootstrap.js new-core` and `init-ca-holder` hand it to the owner of the join-token store's directory (`node` with the default paths) when run as root, because the server of the CA holder signs node certificates with it when a core joins. A CA holder upgraded from a release before the join by certificate request has it root's: hand it over once (`docker exec <container> chown -R node:node /etc/pryv/ca`, see `SINGLE-TO-MULTIPLE.md` "Upgrading a multi-core platform to this release"); until then the core logs an error at each start and `bin/check-config.js` reports a problem.
- **Files the server only reads** must be readable by uid 1000: `override-config.yml` and a custom `http.ssl.keyFile` mounted from the host with mode 0600 and a root owner are not. Make them readable (or list their directory in `PRYV_OWNED_DIRS`). The `pryv-config.yml` written by the `init` wizard already belongs to uid 1000 (mode 0600).
- **Upgrading** from an image that ran as root needs no action for the layouts above: files written by the earlier image are root-owned, and the first start of the new image hands them to `node` (the boot log reports `docker-entrypoint: N path(s) under <dir> handed to user node`). Back up the data directories before the upgrade as usual. On the host, the files then belong to uid 1000. `letsEncrypt.onRotateScript` now runs as `node` too.
- **One-shot tools in a running container** (`docker exec … node bin/backup.js`, `bin/hfs-author-scrub.js`, `bin/hfs-duration-repair.js`, …): run them as `node` (`docker exec -u node …`) so the files they write stay readable by the server. A file a root `docker exec` leaves in a data directory is handed back to `node` at the next start. `bin/bootstrap.js` may run as root (except `remove-core`, see the next point): the join tokens it writes are handed to the owner of their directory, and the CA directory to that same owner, so the running server can use the tokens and sign the joining cores' certificates.
- **Tools that record their act in the platform trail** (`bin/admin.js`, `bin/certificates.js`, `bin/dns-records.js`, `bin/platform-config.js`, `bin/keys.js`, `bin/observability.js`, `bin/bootstrap.js remove-core`) must run as `node`: `docker exec -u node <container> node bin/<tool> ...`. Run as root, such an act is refused before anything is done ("this process cannot write it ... Run this tool as the OS user the server runs as"), because the trail belongs to `node`. The commands of this guide and of `SINGLE-TO-MULTIPLE.md` are written `node bin/<tool> ...`, as on a host install: in a container, run them this way.
- **`PRYV_DATA_OWNERSHIP`** sets how much of the data directories each start walks. `walk` (default) walks every tree, as described above. `root-only` walks a tree only when its root directory does not belong to `node` (the first start on a volume written by root), so a start no longer pays one inode walk per file: use it on large data directories once the first start has handed them over, and run one-shot tools as `node` (`docker exec -u node …`), because a file a root `docker exec` leaves deeper in a tree is then not handed back (start once with `walk` to repair). `off` walks nothing. The boot log names the mode when it is not `walk`.
- **Joining a cluster** (`node bin/master.js --bootstrap …`): the entrypoint prepares `/app/config/bootstrap-config.yml` for the server to write (your `override-config.yml` is never written; the join is refused while it sets a key the bundle provides, unless `--bootstrap-force`). `--bootstrap-config-dir` can only name that configuration directory (`/app/config`): the server reads `bootstrap-config.yml` and `override-config.yml` there only, so another directory is refused before the bundle is read (the join token stays unused). With `--bootstrap-tls-dir` pointing elsewhere, that directory must be writable by uid 1000.
- **Started through a shell** (`sh -c "node bin/master.js …"`, as some PaaS start commands do), the entrypoint cannot recognise the server and it keeps running as root; the boot log then shows `docker-entrypoint: WARNING …`. Start it as `node bin/master.js …`.
- **Kubernetes:** `runAsNonRoot: true` refuses the image (it starts as root); either set `runAsUser: 1000`, `runAsGroup: 1000` and `fsGroup: 1000` (the entrypoint then changes nothing), or keep the default user with `allowPrivilegeEscalation: false`, which works with the drop.
- **`--user 1000:1000`** starts the server as `node` directly; the entrypoint then changes nothing, so the data directories must already belong to uid 1000.
- **`--cap-drop ALL`**: the entrypoint needs `CHOWN`, `DAC_OVERRIDE` (to walk directories that `node` created with mode 0700), `SETUID` and `SETGID` to prepare and drop; add `NET_BIND_SERVICE` too when the server binds a port below 1024 (Docker lets unprivileged users bind low ports by default, through `net.ipv4.ip_unprivileged_port_start=0`, except with `--network host`).
- **`--read-only`** root filesystem: a `--tmpfs /app/var-pryv` mount is root-owned when created and is handed to `node` at start like the other directories; keep `--tmpfs /tmp` too (uploads and mail templates are staged there).
- `PRYV_RUN_AS_ROOT=true` keeps the server on root, as images before this change did. Not recommended: it exists for setups not yet adapted.

When running with `letsEncrypt.enabled: true` (master serves HTTPS itself
instead of being fronted by a reverse proxy), publish 443 (HTTP-01 also
needs 80, DNS-01 doesn't):

```bash
docker run \
  ... \
  -p 443:443/tcp \
  -p 80:80/tcp \
  pryvio/open-pryv.io:2.0.0-rc.2
```

The Dockerfile already declares `EXPOSE 80 443 3000 3001 4000 53/udp 53/tcp`; the
`-p` flags above publish the relevant ones to the host. For DNS-active mode
add `-p 53:53/udp -p 53:53/tcp`: the embedded DNS server answers over UDP and
TCP (RFC 7766 makes TCP mandatory), so the host firewall / cloud security group
must allow **both UDP and TCP 53 inbound**.

### Dokku

```bash
dokku apps:create open-pryv-io

# Persistent mounts — data + PlatformDB only
dokku storage:mount open-pryv-io \
  /var/lib/dokku/data/storage/open-pryv-io/data:/app/data
dokku storage:mount open-pryv-io \
  /var/lib/dokku/data/storage/open-pryv-io/rqlite-data:/app/var-pryv/rqlite-data
dokku storage:mount open-pryv-io \
  /var/lib/dokku/data/storage/open-pryv-io/config/override-config.yml:/app/config/override-config.yml

# Deploy the published image (no build on the host)
dokku git:from-image open-pryv-io pryvio/open-pryv.io:<version>
```

To upgrade, run `dokku git:from-image` again with the new version tag: the same tag a second time is a no-op. Pin a
version tag rather than the rolling `2.0.0-pre` pointer, so every host runs the same image.

The image sets `NODE_ENV=production`; the override must point the data paths at `/app/data` with the snippet shown under "Docker (plain)" above.

**After `dokku ps:restart`**, always run `dokku proxy:build-config <app>`. Dokku's nginx upstream list does not refresh on container restart; without rebuilding the proxy config, the public URL will 502 even though the container is healthy. A request from inside the container (`docker exec <container> node -e "fetch('http://127.0.0.1:3000/reg/service/info').then(r => console.log(r.status))"`) succeeds throughout — the symptom is only visible externally.

**PostgreSQL via `dokku postgres:link`** exports `DATABASE_URL` into the container environment, and Open-Pryv.io uses it: each of `storages.engines.postgresql.{host,port,database,user,password}` still at its `default-config.yml` value takes the value of the URL, while a value set in your override-config (or by an environment variable) wins. Boot logs which fields came from `DATABASE_URL`, never their values. Query parameters (`sslmode`, ...) are not read.

**Port 53 (UDP and TCP)** for DNS-active mode (`dns.active: true` + embedded DNS server) is not supported by `dokku ports:set`. Workaround:

```bash
dokku docker-options:add <app> deploy,run "-p 53:5353/udp"
dokku docker-options:add <app> deploy,run "-p 53:5353/tcp"
```

For most Dokku deployments the simpler path is **dnsLess mode** — set `dnsLess.isActive: true` + `dnsLess.publicUrl: https://<reg-fqdn>` in `override-config.yml` and let the reverse proxy terminate TLS as usual.

**TCP port 443 in `proxy:disable` mode** (Option C — `master.js` terminates TLS via `letsEncrypt.*` / `http.ssl.*`). `dokku-nginx` is what normally bridges Dokku's port map to Docker `-p` flags; with the proxy disabled, `dokku ports:add https:443:443` shows the mapping but no host port is published. Add the binding explicitly, same shape as the UDP/53 workaround above:

```bash
dokku docker-options:add <app> deploy,run "-p 443:443/tcp"
```

Without this, clients hit `ECONNREFUSED` on 443 even though the container is healthy and a request to `https://127.0.0.1:443` from inside it succeeds (the image ships neither `curl` nor `wget`; use `node -e "fetch(…)"`).

**Bare-metal embedded DNS (non-Docker)**: when `bin/master.js` runs as a non-root user (typical) and `dns.port: 53`, Linux refuses the bind (UDP and TCP alike) unless the `node` binary carries `cap_net_bind_service`. Grant it once per host (and **after every Node upgrade: `apt install nodejs` wipes file capabilities**):

```bash
sudo setcap 'cap_net_bind_service=+ep' "$(which node)"
sudo getcap "$(which node)"   # expect: cap_net_bind_service=ep
```

Without the cap, the embedded DNS server cannot bind and `master.js` fails fast: it exits with `Master startup failed: Error: DNS server failed to bind udp <ip>:53: …` (the same happens when another process already holds UDP or TCP 53). The cap covers both the UDP and the TCP listener. (Docker images don't need this: the entrypoint keeps `CAP_NET_BIND_SERVICE` when it drops to the `node` user, see **Container user** below.)

**Native HTTPS (ports 80 / 443)** when running ACME directly inside the
container (`letsEncrypt.enabled: true`) needs the same publishing dance —
`dokku ports:add` only exposes ports declared in the Dockerfile's `EXPOSE`.
Open-Pryv.io declares 80, 443, 3000, 3001, 4000, 53/udp and 53/tcp, so:

```bash
dokku ports:add <app> http:80:80
dokku ports:add <app> https:443:443
```

…will work. If you front the container with Dokku's built-in nginx instead
(reverse-proxy mode), leave LE off, set `http.ssl.*` to nothing, and let
Dokku terminate TLS — `letsEncrypt.enabled` is purely opt-in.


## Upgrades

### Node major bumps (v2 → v2)

When a release ticks the `engines.node` major (e.g. 22.x → 24.x), upgrade
the runtime on every host **before** restarting the new code. On
NodeSource-based installs:

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
```

`setup_24.x` installs the LATEST 24.x, which must be 24.24.0 or later. A host held on an earlier
24.x (the previous advice was to hold 24.18.1) has to be released and upgraded, then its native
modules rebuilt (check `node -v` on every host):

```bash
sudo apt-mark unhold nodejs
sudo apt-get update
sudo apt-get install -y nodejs
node -v
npm rebuild
```

`node -v` must print v24.24.0 or later. Run `npm rebuild` in the install directory, as the user
that owns it, so the native modules match the new runtime. You may hold the package again
(`sudo apt-mark hold nodejs`) to control when Node moves; never move to an earlier 24.x.

If you're running native HTTPS or the embedded DNS as non-root, also
re-grant `cap_net_bind_service` on the new binary — `apt install nodejs`
clears file capabilities (see the embedded-DNS note in the Dokku section
above for the full failure mode and command).

### From v1.x

V1 → v2 is **not** an in-place upgrade. Steps:

1. Bring the v1 install up to **v1.9.3** using the code on the `release/1.9.3` branch. Its MongoDB migrations handle that hop in place.
2. Export v1.9.3 data with **`dev-migrate-v1-v2`** (see that repo's `README.md`). Produces a v2-compatible backup archive.
3. Restore into v2:
   ```bash
   node bin/backup.js --restore /path/to/archive
   ```

Attempting `git pull + npm install` from a v1 data directory directly into v2 will leave orphaned data that v2 does not understand.

### Within v2

v2 uses a forward-only, engine-agnostic schema migration runner (see `storages/interfaces/migrations/README.md`). By default `bin/master.js` applies pending migrations before forking workers (`migrations.autoRunOnStart: true`).

To operate migrations manually:

```bash
node bin/migrate.js status             # per-engine current version + pending
node bin/migrate.js up                 # apply all pending
node bin/migrate.js up --dry-run       # preview
node bin/migrate.js up --target 3      # stop per-engine at version 3
```

Set `migrations.autoRunOnStart: false` in config to disable auto-run at startup and rely on the CLI only.

With `autoRunOnStart: false`, a core whose schema is behind its code still boots and serves (it logs a warning
naming the pending migrations), but the methods that need the new schema fail until the migrations are applied
(after 2.0.0-rc.70, password sign-in answers 500). A deploy check can read the state in one call, with the admin key:

```bash
curl -fsS -H "Authorization: $ADMIN_KEY" https://core.example.com/system/migrations-status | jq -e '.migrations.upToDate'
```

**Adding the administration portal to an existing platform.** `init` writes the portal entry on new installs only. On an existing platform:

1. Make sure no account holds the name (default `admin`): the core refuses to boot when an account holds a hosted site's name (`bin/master.js` checks the usernames at boot; `check-config` checks the shape only).
2. Add to every core's configuration (same entry everywhere):
   ```yaml
   hostedSites:
     admin:
       proxy: https://pryv.github.io/app-web-platform-portal/<portal version of this core release>/
       forwardQuery: false
       headers:
         content-security-policy: "default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'"
   portal:
     site: admin
   ```
   With subdomains, the `connect-src` part is `connect-src 'self' https://*.<domain>`. Add `pryv-platform-portal@<portal origin>` to `auth.trustedApps` (the `<publicUrl>` origin in dnsLess, `https://admin.<domain>` with subdomains).
3. Restart. An upgraded platform is recorded as set up: its first administrator comes from a claim code (`node bin/admin.js claim-code --role owner`). Its admin key stays `full`; set `auth.adminAccessKeyScope: break-glass` once administrators are in place and no script needs the key (a script that reads the account list, `GET /system/admin/users`, runs `node bin/admin.js users list --json` on each core instead, or calls that route with a script token on the cores whose files set `admin.scriptTokens.accept: true`: see `docs/setup-and-administrators.md`, "Script tokens").

**Content-query indexes (`storages.contentIndexes`): the per-account shape.** On a PostgreSQL platform that declares
paths, the first start of a core of the release that brings it (CHANGELOG-v2.md, issue 188) builds the new indexes of
each declared path (two indexes led by the account, plus a statistics object), then drops the earlier ones. The build
runs concurrently (writes go on) and the start waits for it: about 5 to 7 s per million events and per declared path
on a development machine, more on a loaded or cold database; measure it with `\timing` on a copy of the database when
the table is large. An interrupted build leaves an invalid index that the next start drops and rebuilds. Disk: about
70 MB per million events carrying the path (keys of about 40 characters), and about as much again for the prefix
index. Platforms without a declaration build nothing.

Upgrade every process that uses the database together: a process of an earlier release that starts on the same
database drops the new indexes and builds its own again (the next start of this release reverses it). To go back to
an earlier release, remove the declaration first, then restart. With the declaration kept, the earlier release
rebuilds its indexes at start, and if an event with a large value at a declared path was written meanwhile, that
build fails and the core does not start (`index row requires ... bytes` in the log).

Declare paths whose values are selective within an account (import keys, external ids): on a path with few distinct
values, a small page can read slower with the declaration than without. To speed up lookups by a key (an import that
de-duplicates on `clientData.sourceKey`, for instance), declare the path the same way on every core, then restart:
```yaml
storages:
  contentIndexes:
    - field: clientData
      path: sourceKey
```

**Portal entry written by the 2.0.0-rc.91 to 2.0.0-rc.93 wizard.** It names portal `0.1.0/`, a version that was never published, so the site answers 404. Change the version in the `proxy:` address to the one of your core release (0.4.0 from 2.0.0-rc.96) on every core, then restart. On every core upgrade, check that address: the wizard pins a version and nothing moves it later.

`GET /system/migrations-status` answers 200 with `{ migrations: { autoRunOnStart, upToDate, pending, engines: [{ id,
currentVersion, targetVersion, pending: [filenames] }] } }`; the state is read on every call, so it follows a
`bin/migrate.js up` run from another process. Without the admin key it answers 404, as does a core older than this
route. A roll with `autoRunOnStart: false`: start the new code, run `node bin/migrate.js up`, wait until `upToDate`
is `true`, then switch traffic. With `autoRunOnStart: true`, `upToDate: false` means the boot-time run failed or was
interrupted: check the master log.

#### Rolling back after a migration

Migrations run forward only. An earlier release starts on a database whose recorded version is ahead of its own
migrations (it has nothing to apply), but only if the schema still holds what its code uses: check the release notes
of the release you leave before rolling back.

**PostgreSQL migration `drop_stream_paths` (2.0.0-rc.103, version 20).** It drops the stream path columns
`streams.path` and `event_streams.stream_path` (and `managed_streams.path`, `managed_event_streams.stream_path` where
the managed store's tables exist). An earlier release does not start on the migrated database: its schema step at
start creates an index on `streams.path` and fails on the missing column. To go back, on each core's database, with the
core stopped and a backup taken, first add the columns back, nullable, and fill them the way 2.0.0-rc.102 writes them
(a stream's path is its ancestors' ids then its own, each followed by `/`; an event's stream link takes its stream's
path), in one transaction; then install the earlier release:

```sql
BEGIN;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS path TEXT;
ALTER TABLE event_streams ADD COLUMN IF NOT EXISTS stream_path TEXT;
WITH RECURSIVE p (user_id, id, path, depth) AS (
    SELECT user_id, id, id || '/', 1 FROM streams WHERE parent_id IS NULL
  UNION ALL
    SELECT s.user_id, s.id, p.path || s.id || '/', p.depth + 1 FROM streams s
      JOIN p ON s.user_id = p.user_id AND s.parent_id = p.id WHERE p.depth < 200)
UPDATE streams s SET path = p.path FROM p WHERE s.user_id = p.user_id AND s.id = p.id AND s.path IS NULL;
UPDATE streams SET path = id || '/' WHERE path IS NULL;
UPDATE event_streams l SET stream_path = s.path FROM streams s
  WHERE l.user_id = s.user_id AND l.stream_id = s.id AND l.stream_path IS NULL;
UPDATE event_streams SET stream_path = stream_id || '/' WHERE stream_path IS NULL;
COMMIT;
```

Where `managed_streams` and `managed_event_streams` exist, run the same statements on them in the same transaction
(`managed_streams` for `streams`, `managed_event_streams` for `event_streams`). A stream whose parent row is gone gets
its own id and `/`, an event linked to a stream with no row gets the stream id and `/`, as 2.0.0-rc.102 does; nothing
reads these values except to write a new child stream's path. `schema_migrations` keeps version 20. Before upgrading
again to 2.0.0-rc.103 or later, drop the columns with the migration's statements (`ALTER TABLE streams DROP COLUMN IF
EXISTS path`, `ALTER TABLE event_streams DROP COLUMN IF EXISTS stream_path`, and the managed twins): version 20 is
already recorded, so the release does not run it again.

### Turning on the cluster credentials (existing platforms)

Two settings close the remaining cluster trust gaps (see **Cluster security**): credentials on the rqlite HTTP API
(`storages.engines.rqlite.auth`) and signed core-to-core calls (`cluster.peerKey`, `cluster.peerAuth`). Installs
created by `bin/init.js` have both; on a platform created earlier nothing changes until you set them.

**Single core:** set `storages.engines.rqlite.auth.password` to a long random value (`openssl rand -base64 32`),
restart. Setting `cluster.peerKey` (another random value) and `cluster.peerAuth: signed-only` too costs nothing and
is carried to a core added later. With `storages.engines.rqlite.external: true`, start your own `rqlited` with a
matching `-auth` file: the core only sends the credentials. Its user needs the permissions `query`, `execute` and
`status` (or `all`); without `status`, token introspection on a core whose node is not the leader keeps reading the
leader (one warning in the log, see `localReadFreshnessMs`). With several external nodes behind a load balancer, set
`storages.engines.rqlite.localReadFreshnessMs: 0`: the core could check one node and read another.

**Multi-core (rolling restarts, no interruption):**

1. Upgrade every core to this release.
2. On every core, set the same two secrets and keep rqlite enforcement off, then restart the cores one at a time:

   ```yaml
   storages:
     engines:
       rqlite:
         auth:
           password: <the same long random value on every core>
           enforce: false
   cluster:
     peerKey: <another long random value, the same on every core>
   ```

3. Compare the `[platform-config-snapshot]` log line of each core: `storages.engines.rqlite.auth.fingerprint` and
   `cluster.peerKey.fingerprint` must be equal everywhere (the snapshot hashes differ while the cores are restarted
   one by one; that is the drift signal working).
4. On every core, remove `enforce: false` and set `cluster.peerAuth: signed`, then restart the cores one at a time.
   From here the admin key is no longer sent to another core.
5. Recommended: on every core, set `cluster.peerAuth: signed-only`, then restart the cores one at a time. The admin
   key is then refused on the core-to-core routes. Not in the same pass as step 4: a core already on `signed-only`
   would refuse the admin key that a core not yet restarted still sends.
6. Do not add a core between steps 2 and 5. A core added afterwards receives both secrets in its bootstrap bundle
   (version 4), which must be issued and consumed with this release or a later one.

Why several passes: a follower forwards a request, with its credentials, to the leader, which checks them; a core
that sends signed calls needs every target to hold the key; a core that refuses the admin key needs every caller to
sign. Every core therefore sends before any core requires. Skipping step 2 on a core makes it fail once another core
requires the credentials: its platform reads and writes are refused (`rqlite refused the credentials`, HTTP 401, in
its log; the API answers 500 on those calls), and its core-to-core calls get `404`. `node bin/check-config.js` warns
on a multi-core node that enforces credentials, and on `enforce: false` left in place.

**Rollback:** set `enforce: false` on every core (rolling); only then, if wanted, empty the password on every core
(rolling, a separate pass: a core that sends no credentials while another still requires them gets its platform reads
and writes refused). For the core-to-core calls, back the same steps: `signed` on every core (rolling), then
`adminKey` (rolling). Nothing is stored in the database.
**Changing the rqlite password:** `enforce: false` on every core (rolling), the new password on every core
(rolling), then remove `enforce: false` (rolling). **Changing `cluster.peerKey`:** `cluster.peerAuth: signed` then
`adminKey` on every core (rolling each), the new key on every core (rolling), then `signed` and `signed-only` again
(rolling each).

With credentials on, a `curl` to the rqlite HTTP port in this guide takes `-u pryv:<password>` (the `username`
and `password` of `storages.engines.rqlite.auth`); only `/readyz` answers without them.

**Where the password is on disk.** The embedded `rqlited` reads the credentials from `<dataDir>.auth.json` (mode
0600), a sibling of `storages.engines.rqlite.dataDir` (default `var-pryv/rqlite-data.auth.json`), rewritten at each
start. Its parent directory must be writable by the core: a deployment that mounts a volume exactly at the data
directory, with a parent the core cannot write, fails at boot (`cannot write the rqlite credentials file`); mount the
parent instead, as the layout of `bin/init.js` does (`<data>/rqlite-data`). That file sits on the data volume, so
volume snapshots and copies hold the password: protect them as the configuration itself. The core removes it when
it spawns no `rqlited` (`external: true`, PostgreSQL platform engine): an external `rqlited` reads its own `-auth`
file, kept elsewhere. With `storages.engines.rqlite.url` on plain `http:` to a host that is not this machine, the
credentials cross the network in clear on every platform call: the core and `bin/check-config.js` warn.

### Mail switches: from `services.email.enabled.*` to `services.email.send*`

The per-mail switches that were sub-keys of `services.email.enabled` (`welcome`, `resetPassword`, `verifyEmail`, ...)
are now flat booleans of `services.email` named `send` + the former name (`sendWelcome`, `sendResetPassword`,
`sendVerifyEmail`, ...), and `services.email.enabled` is a boolean whole-feature switch. A core whose configuration
still holds the object form, in any source (override file, bootstrap file, environment variable), refuses to boot and
names each key with its replacement. A configuration generated by the install wizard with mail configured holds the
object form too. Run `node bin/check-config.js <your-config.yml>` before you deploy. To roll back, roll the
configuration back with the image: a former release ignores the `send...` keys and reads `enabled: true` as "every
mail on". The full guide, with the before/after example and the table of the 14 keys:
[MIGRATION-services-email-enabled.md](./MIGRATION-services-email-enabled.md).

### Upgrading the bundled rqlite (9.x to 10.x)

The Docker image and `storages/engines/rqlite/scripts/setup` bundle rqlite **10.11.1** (10.7.5 from 2.0.0-rc.90 to rc.113, 10.6.0 from 2.0.0-rc.55 to rc.87, 10.5.1 from rc.34 to rc.54, 9.4.5 before rc.34).

#### From 10.7.5 to 10.11.1

No data-directory step, in either direction: a core is upgraded (or rolled back) by restarting it on the other binary. 10.11.1 is built with Go 1.27.5 (10.7.5: Go 1.27.4). In a cluster, 10.7.5 and 10.11.1 nodes replicate, forward writes and reads to each other and send each other snapshots, so the platform keeps working while its cores are upgraded one at a time. Checked on a cluster of three voters and a non-voter with Raft mutual TLS and enforced credentials: each step below, the leader last, then the rollback in the same order (a 10.7.5 node under a 10.11.1 leader, a snapshot sent by 10.11.1 to 10.7.5, the 10.11.1 leader rolled back last), then a 10.7.5 node killed and restarted; and a single node restarted from 10.11.1 to 10.7.5 after a clean stop and after a kill. Rows, `integrity_check` and every node's role and reachability were intact at each step.

What changes for an operator with 10.11.1 (nothing the core uses changes: its flags, endpoints, SQL and credentials file are the same):

- The leader runs SQLite's `ANALYZE` every 24 hours when SQLite recommends it, sent through the Raft log as an ordinary write, so every node, a 10.7.5 one included, applies the same statistics.
- The data directory holds one more entry, `metrics` (node metrics kept across restarts, shown in the web console's Monitoring tab on the HTTP port). 10.7.5 ignores it; it can stay after a rollback.
- The HTTP API refuses `ATTACH`, `VACUUM INTO`, `PRAGMA optimize` and a change of `query_only`, and no longer serves `/debug/pprof` (it needs `-http-pprof`). A backup taken by hand goes through `/db/backup` as before.
- `rqlited` checks at start that every file it is given exists and that the node certificate and key are a pair: a core whose Raft TLS files are missing or mismatched now stops at once with that message, instead of failing at the first handshake.

Steps for a multi-core platform, one core at a time. On Docker the rqlite version comes with the image: "start the core on the new version" is deploying the release that bundles 10.11.1 on that core, "on the previous version" is deploying the previous release (rc.113 or earlier bundles 10.7.5). On a native install it is replacing `bin-ext/rqlited` (or `storages.engines.rqlite.binPath`) while the core is stopped, as described in the next paragraphs. Run the `curl` commands on the core they check (the HTTP API listens on loopback); when `storages.engines.rqlite.auth.password` is set, add `-u <username>:<password>` (user `pryv` unless `auth.username` says otherwise) to every command but `/readyz`.

1. **Before the first core.** Note the release (or binary) each core runs now, for the rollback. On every core, record its role and version (`curl -s http://localhost:4001/status`: `store.raft.state` and `build.version`) and on the leader the member list (`curl -s 'http://localhost:4001/nodes?nonvoters'`: every node `reachable: true`, each with its `voter` role). Take a backup on the leader: `curl -s 'http://localhost:4001/db/backup' -o platform-backup-before-10.11.1.sqlite`. Do not join, remove or re-role a core until the last step is done (not checked with mixed versions).
2. **Order:** the non-voters first, then the voting followers, the leader last. Upgrading a non-voter first makes it a canary that never touches the quorum.
3. **For each core in that order:** stop it, start it on the new version, wait for `curl -s -o /dev/null -w '%{http_code}' http://localhost:4001/readyz` to print `200`, then check, before going to the next core:
   - `curl -s http://localhost:4001/status`: `build.version` is `v10.11.1`, `store.raft.state` is `Follower` (for the leader of step 4: `Follower` too, another voter has taken over).
   - On the current leader (`/status` on each core says which): `curl -s 'http://localhost:4001/nodes?nonvoters'` lists every core `reachable: true` with its role unchanged.
   - On the upgraded core, its own copy (`level=none`): `curl -s -G http://localhost:4001/db/query --data-urlencode 'q=PRAGMA integrity_check' --data-urlencode level=none` answers `ok`, and `curl -s -G http://localhost:4001/db/query --data-urlencode 'q=SELECT COUNT(*) FROM keyValue' --data-urlencode level=none` gives the same count as the leader's (`level=strong`); with live traffic, read both again a few seconds apart until they match.
   - The core's own API answers (e.g. `GET /reg/service/info`) and its log holds no new `rqlite` error.
4. **The leader last.** Stopping it makes another voter (already on 10.11.1) leader within seconds; writes on the platform pause during that election only. Start it on the new version and run the checks of step 3; on a platform with a single voter (one voter and non-voters), platform writes pause until that core is back.
5. **After the last core:** every `/status` prints `v10.11.1`, the leader's `/nodes?nonvoters` lists every core reachable, and `node bin/integrity-check.js --platform` (with the core's `--config <file>` when it was started with one) passes on every core.

**Rolling back** (all cores, or only those already upgraded): the same procedure in the same order, the non-voters first and the leader last, each core stopped and started on the previous version (10.7.5), with the checks of step 3 after each (`build.version` is then `v10.7.5`). The data directory is kept as it is: 10.7.5 opens a directory written by 10.11.1, after a clean stop or a kill, and a 10.7.5 node under a 10.11.1 leader receives its log and snapshots. A platform may stay mixed while a rollback is decided, but not for a join or a removal (step 1). Restore the backup of step 1 only if a check fails on the rolled-back cores too (see "Platform DB integrity" for a single damaged follower).

**Earlier 10.x steps** (10.5.1 or 10.6.0 to 10.7.5): no data-directory step. Back up as below, then replace the binary while the core is stopped; in a cluster, upgrade the followers first and the leader last. 10.7.5 nodes replicate with 10.6.0 or 10.5.1 nodes, forward writes and reads to each other and send each other snapshots in both directions (checked on a three-node cluster, either version leading, and on a voter with a non-voter, with and without Raft TLS), so the cluster keeps working while the cores are upgraded one by one.

**Going back from 10.7.5 to 10.6.0 or 10.5.1** needs no data-directory step either: stop the core, put the previous binary (or image) back, start. Checked on a data directory written by 10.7.5 with its own snapshots: a single node, a follower that then led, and a non-voter after a clean stop; a single node and a follower after a kill; and a single node whose database the older version rebuilt from the snapshot store written by 10.7.5. `integrity_check` and the rows were intact each time.

**What changes with 10.7.5 in a cluster:** a request a follower forwards to the leader is sent once (earlier versions sent it again on a new connection after a failure, so a write whose answer was lost could be applied twice); a connection the leader closed while idle is still replaced. The leader refuses a join that would replace a member by one of the other role (a non-voter rejoining as a voter under the same id and another address, or the reverse): `rqlited` on the joining core stops with `join would replace node of different suffrage`. Remove the core first, as in [`SINGLE-TO-MULTIPLE.md`](SINGLE-TO-MULTIPLE.md) ("Changing a core's role"); a core that changes address and keeps its role still rejoins without a removal.

Prepare and check the new binary while the core still runs, so a wrong file never meets the data directory: download the pinned tarball (`RQLITE_VERSION` in `storages/engines/rqlite/scripts/setup`), check its sha256 against `RQLITE_SHA256_<arch>` in the same script, and check that `rqlited -version` prints the pinned version. Then stop the core, archive the rqlite data directory, install the binary at the path the core uses (`bin-ext/rqlited`, or `storages.engines.rqlite.binPath` when set), start, and check the node (`curl -s http://localhost:4001/status`: its Raft state) and the platform DB (`PRAGMA integrity_check` and `SELECT COUNT(*) FROM keyValue` through `http://localhost:4001/db/query?level=none`, the same count as before the stop).

Re-running the setup script after removing `bin-ext/rqlited` also installs the pinned version. Up to 2.0.0-rc.58 it first moved any binary left at `var-pryv/rqlite-bin/rqlited` (installs that predate 2.0.0-rc.1, when the binary lived there) into place instead, whatever its version, and an rqlite 9 binary cannot open a 10.x data directory: with those releases, check that old path first.

**From 9.x to 10.x:** rqlite 10 makes its snapshot store crash-safe at the point where a node killed during a snapshot could later restore stale pages into its copy of the platform DB under 9.x, checksums its snapshot files, and stops a node on a node-local SQLite error instead of letting it diverge silently. The flags and HTTP endpoints the core uses are unchanged.

- **The data directory is upgraded in place, one way.** At its first start, rqlite 10 converts the directory (log line `upgraded v8 snapshot directory …/rsnapshots to …/wsnapshots`) and rebuilds the node's database from its snapshot store (`clean snapshot predates recording of snapshot index and term, full restore needed`, then `node restored`). rqlite 9 cannot open the directory afterwards: it stops with `panic: log not found`. Going back to an older release therefore needs the data directory restored from a backup (below).
- **Back up every node first:** `curl -s 'http://localhost:4001/db/backup' -o platform-backup.sqlite` on the leader (`?noleader` on a follower for its own copy), and an archive of the rqlite data directory taken while the core is stopped.
- **Upgrade from 2.0.0-rc.33 or later.** Up to rc.32 the master could exit before rqlited finished its snapshot on close, which is exactly what leaves the snapshot store inconsistent. Stopping an older release for this upgrade (including replacing its container by the new image) risks the damage this upgrade then restores. Move to rc.33 first, still on rqlite 9, or stop an older core as described in "Platform DB integrity" (rqlited first, then the master).
- **Check the snapshot store before the first rqlite 10 start.** That start replaces the database with the content of the snapshot store, so a store left inconsistent by an earlier interrupted snapshot would replace a healthy database. Stop the core cleanly (the stop leaves a `clean_snapshot` file and an empty `db.sqlite-wal` in the data directory), then compare the database with the newest snapshot. Run the commands below on the host, in bash, with the `sqlite3` client installed (the image ships neither; with Docker, `cd` into the volume that holds the rqlite data); a host without `sqlite3` can run the content check in the core's image instead (below). Only the newest snapshot matters: rqlite 10 converts that one (its `<id>.db` file and `<id>/meta.json`) and deletes the rest of the store. An empty `<id>.data` file inside a snapshot's directory is normal (rqlite 9 leaves one when a snapshot found no change), while a `*.tmp` entry in `rsnapshots/` or a non-empty extra file inside the newest snapshot's directory means the last snapshot did not complete: start the core again on the old version, stop it cleanly, and check again.

  ```bash
  cd var-pryv/rqlite-data
  test -f clean_snapshot && test ! -s db.sqlite-wal && echo "clean stop"
  ls -laR rsnapshots/
  N="rsnapshots/$(ls rsnapshots | grep '\.db$' | sort -t- -k2,2n | tail -1)"
  cmp db.sqlite "$N" && echo "store matches (identical files)"
  ```

  Identical files settle it. The two files can also differ in a few bytes of page layout while holding the same rows (most likely a row rewritten with the same value, which moves free space inside a page; seen on a production leader). Then compare the content: both must pass `integrity_check`, and their schema and rows must be identical. `immutable=1` reads each file on its own, as rqlite 10 copies it, so a leftover `-wal` file is not folded in:

  ```bash
  for f in db.sqlite "$N"; do
    echo "$f:"
    sqlite3 "file:$f?mode=ro&immutable=1" "PRAGMA integrity_check; SELECT COUNT(*) FROM keyValue; SELECT COUNT(*) FROM keyValue NOT INDEXED;"
  done
  q="SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name; SELECT key, value FROM keyValue ORDER BY key;"
  diff <(sqlite3 "file:db.sqlite?mode=ro&immutable=1" "$q") <(sqlite3 "file:$N?mode=ro&immutable=1" "$q") \
    && echo "store matches (same schema and rows)"
  ```

  Without the `sqlite3` client on the host (common on Dokku hosts), run the same content check with the SQLite module built into Node, inside the core's own image, the core still stopped. The data directory is mounted read-only and each file is opened with the same `mode=ro&immutable=1` URI as above. Set `DATA` to the host directory that holds the rqlite data (on Dokku `/var/lib/dokku/data/storage/<app>/rqlite-data`) and `IMAGE` to the image the core runs (on Dokku `dokku/<app>:latest`). `--entrypoint node` is needed with `-w`: the image's entrypoint script is found relative to its own working directory:

  ```bash
  docker run --rm -i --entrypoint node -v "$DATA":/data:ro -w /data "$IMAGE" - <<'EOF'
  const { DatabaseSync } = require('node:sqlite');
  const fs = require('node:fs');
  const index = (f) => Number(f.split('-')[1]);
  const newest = fs.readdirSync('rsnapshots').filter((f) => f.endsWith('.db'))
    .sort((a, b) => index(a) - index(b)).pop();
  const content = [];
  for (const f of ['db.sqlite', 'rsnapshots/' + newest]) {
    const db = new DatabaseSync('file:' + f + '?mode=ro&immutable=1', { readOnly: true });
    const all = (sql) => db.prepare(sql).all();
    console.log(f + ':', all('PRAGMA integrity_check').map((r) => r.integrity_check).join(' '),
      all('SELECT COUNT(*) AS n FROM keyValue')[0].n, all('SELECT COUNT(*) AS n FROM keyValue NOT INDEXED')[0].n);
    content.push(JSON.stringify([
      all('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name'),
      all('SELECT key, value FROM keyValue ORDER BY key')
    ]));
    db.close();
  }
  console.log(content[0] === content[1] ? 'store matches (same schema and rows)' : 'store does NOT match');
  EOF
  ```

  It picks the newest snapshot the same way as `$N` above and prints, for each file, the `integrity_check` answer, the row count and the row count read without the index, then whether schema and rows are identical.

  Each file must answer `ok` and the same count twice (rows equal to rows read without the index). Any other result means the store does not match. Different rows do not necessarily mean corruption (the Raft log can hold writes made after the snapshot), but the remedy is the same: start the core again on the old version, stop it cleanly, and check again.

  If the stop was not clean (no `clean_snapshot`, or a non-empty `db.sqlite-wal`), start the core again on the OLD binary or image, stop it cleanly, and repeat the check. On a follower whose store still does not match, move its data directory aside and start it again so it rejoins and receives a fresh snapshot from the leader (with the same rqlite version as the leader: a node cannot join a cluster of an older major), then repeat the check. On the leader, do not upgrade: back up with `/db/backup` and rebuild the platform DB from that backup (`/db/load` on a fresh leader, followers rejoined from scratch).
- **Clusters: upgrade every node back to back, and never add or re-add a node while versions are mixed.** A node on 10 and a node on 9 replicate through the Raft log, but a snapshot transfer between the two majors fails in both directions, so a follower that falls behind the leader's log cannot catch up until both run 10, and a node on 10 cannot join a cluster still led by 9. Upgrading the non-voting followers first lets each one act as a canary for the leader and keeps a simple rollback for it (move its directory aside and rejoin with the old binary). Upgrade the leader right after.
- **Verify every node** after its restart, each on its own copy (`level=none`, see "Platform DB integrity"): `PRAGMA integrity_check` returns `ok`, the same `keyValue` row count on every node, and `/status` reports the new version.
- **Native installs:** `scripts/setup` never replaces an existing `bin-ext/rqlited` (it warns when the version differs from the pinned one). Replace the binary while the core is stopped, after the backup and the check above, and keep the old one next to it for a rollback. The release tarballs are at `https://github.com/rqlite/rqlite/releases/tag/v10.11.1` (the previous pin, for a rollback: `v10.7.5`; Linux only; on macOS `scripts/setup` uses Homebrew's `rqlite`); `scripts/setup` checks the tarball's sha256 before installing it.
- **Rollback:** stop the core, restore the archived data directory and the previous binary (writes made since the upgrade are lost; compare with a `/db/backup` taken from the upgraded node before stopping it), or start a fresh 9.x node and `/db/load` a backup taken from the upgraded node. In a cluster, once the leader is back on 9, wipe and rejoin every follower with the old binary: a follower holds log entries the restored leader never had, no snapshot crosses the two majors, and rqlite 9 never opens a converted directory.
- **The HTTP port (default 4001) listens on loopback only**, on single-core and multi-core alike. Without `storages.engines.rqlite.auth.password` it is unauthenticated (rqlite 10 also serves a web console there); with it, every request but `/readyz` needs the credentials (see "Turning on the cluster credentials"). No peer needs it: cores replicate, forward writes and report cluster membership (`/nodes`) over the Raft port (4002, mutual TLS). Run admin tools (`curl`, `bin/bootstrap.js`, `bin/mail.js`) on the core whose rqlite they address. `storages.engines.rqlite.httpBindAddr` binds it to another address (e.g. `0.0.0.0`) when something off the host must reach it; the core logs a warning at every boot, and that port must then be firewalled to the hosts that need it. Keep 4001 closed in your firewall or security group in any case. A node with `core.ip` set and without `storages.engines.rqlite.tls` refuses to start, single-core included (with `core.ip` set its Raft port listens on all interfaces): on a multi-core platform run `node bin/bootstrap.js init-ca-holder` on the CA-holder core, see [`SINGLE-TO-MULTIPLE.md`](SINGLE-TO-MULTIPLE.md); on a single-core dns-active node that set `core.ip` for its A record, remove `core.ip` and set `dns.publicIp` instead (the core's A record falls back to it). `bin/check-config.js` reports it as a problem (exit 1): run it on every core before restarting on a new version.

## First-boot DNS chain (dns-active mode)

Before a dns-active deployment can issue a wildcard cert via Let's Encrypt DNS-01, the embedded DNS server must answer authoritatively for the zone: SOA + NS for the apex (`<domain>`), and an A record for `core.<domain>` (the canonical API hostname). Public recursors discard delegated answers when no SOA is present, so `acme-client`'s DNS-01 preflight errors with `No TXT records found for name: _acme-challenge.<domain>` before the LE round-trip even starts.

With `dns.active: true` + `dns.domain` set:

1. `bin/master.js` reads `dns.publicIp` from the YAML (the wizard prompts for it, auto-detected via `checkip.amazonaws.com`; set it by hand for hand-written configs) and writes `A core.<domain> -> publicIp` to PlatformDB via `setDnsRecord('core', ...)` **only if no record under that subdomain exists**. The core's core-info row carries the same address and `dns: true`.
2. The DNS server generates the apex NS and SOA when neither the platform store's bare-domain row (`@`, see "Managing persistent DNS records") nor `dns.records.root` gives them: NS `<coreId>.<domain>` for every core running the DNS server and not marked unavailable (in core-id order; a core joining the platform enters the set without an edit), SOA with primary the first of them, admin from `letsEncrypt.email` or `hostmaster@<domain>`, RFC 1912 timing, serial the time of the last write of `@` (1 until then). The set follows the core-info rows: a core that no longer runs stays in it while its row says it runs a DNS server (no tool removes a core-info row yet), and resolvers then meet a nameserver that does not answer. Set `ns` in the `@` row to pin the set to the cores you keep.

The bare domain is resolved type by type: the `@` row's value when it carries the type, else `dns.records.root.<type>` of this core's files, else (NS, SOA) generated. Records loaded via `bin/dns-records.js load` (see below) are left untouched.

Earlier releases seeded `core.<domain>.` as the apex NS. If your registrar's delegation names `core.<domain>`, keep it in `dns.records.root.ns` or write it to the `@` row (`ns: ["core.<domain>"]`): the name resolves through the `core` record above.

You still need the **parent zone NS delegation** in your registrar / parent DNS provider (Infomaniak, Route 53, Cloudflare, …):

```
<domain>.          IN NS  <coreId>.<domain>.    ; or your designated NS hostname
<coreId>.<domain>. IN A   <publicIp>            ; glue record at the parent
```

The glue record at the parent is what lets recursors find the nameserver before they've ever talked to your authoritative server. Without it, NS chains break on the first lookup.

**Delegate the zone to at least two nameservers.** With a single nameserver, every restart of the core that runs it (a deploy, an upgrade, a crash) leaves the zone with no authoritative server: resolvers answer `SERVFAIL` for every name in it (the API host, every `{username}.<domain>`, anything else the zone serves) until that core answers again, typically a minute or two. Services that resolve those names, including other services on the same host, fail for that time. On a multi-core platform, run the embedded DNS server (`dns.active: true`) on two or more cores (the generated NS set then lists each of them; or set `ns` in the `@` row), add each one to the parent delegation with its glue record, and restart those cores one at a time. Every core answers for users, cores and runtime DNS records from the replicated platform DB, so any of them can serve as nameserver. Keep what still comes from each core's files (`dns.records.root` types the `@` row does not carry, `dns.staticEntries`) identical on those cores, or move it to the store. The embedded server does not do zone transfers (AXFR), so a secondary at an external DNS provider cannot copy the zone. A single-core dns-active deployment therefore has one nameserver and goes dark for the length of each restart: keep restarts short, or let an external DNS provider serve the zone instead.

If `dns.publicIp` is unset on boot, master logs `FATAL: dns.publicIp is unset …` and **skips** the ACME orchestrator start (which would otherwise burn the LE rate limit on a guaranteed-fail issuance). Set the field and restart.

## Managing persistent DNS records

When the embedded DNS server is active (`dns.active: true`), runtime DNS entries (ACME challenges, admin-managed subdomains) are persisted in PlatformDB so they survive restart and replicate across cores. Two ways to manage them:

From the administration portal (`/system/admin/dns/records`), records under names the platform answers itself (core
ids, service and hosted-site names, the issuer label) and ACME challenge records cannot be written; use
`bin/dns-records.js` or `/reg/records` with the admin key (the latter not while the core's lockdown refuses
`dns:zone`). A name of a core's `dns.staticEntries` can be: an owner
(permission `dns:zone`) moves it to the store, the other cores serve it within their refresh, and the file entry
still wins on the core that has it until you remove it there.

Records hold `a`, `aaaa`, `cname`, `txt`, `mx` (`[{ priority, exchange }]`, or the null MX `[{ priority: 0, exchange:
"." }]`) and `caa` (`[{ flags, tag, value }]`). The bare domain is the reserved name `@` (`a`, `aaaa`, `txt`, `mx`,
`caa`, `ns`, `soa` with `admin`, `refresh`, `retry`, `expiration`, `minimum`): it replaces `dns.records.root` type by
type on every core; deleting it gives the files back (each core reads a change at once when it handled the request,
else within its 30 s refresh, or at once after `POST /system/admin/dns/refresh` on it). From the portal it needs
`dns:zone` (owner) and a recent second factor. Writes using `@`, MX or CAA are refused while a core-info row has no
`release` (`dns-cores-not-ready`: a core of an earlier release would drop the `@` row and any row holding MX or CAA;
a core that has not started since the upgrade, was pre-registered and never joined, or no longer exists has no
`release` either: no tool removes such a row yet, `bin/dns-records.js load <file> --force` writes anyway), and,
unless acknowledged, when a write changes the CAA set of `@` or of a name the platform serves over TLS (a core id,
`reg`, `access`, `mfa`, a hosted site, the issuer label) to one that stops the platform's Let's Encrypt renewal
(`acknowledge: ["caa-blocks-certificates"]`) or an `@` NS set reaches no core running the DNS server
(`acknowledge: ["ns-delegates-away"]`). `GET /system/admin/dns/zone` shows what a core serves (each type with its
source, the static entries against the store, a digest of the store rows it loaded; `dnsServer: false` with
`noAnswer: true` when the core's DNS server did not answer in time, so the view is computed and confirms nothing);
`POST /system/admin/dns/refresh` makes it reload first.

A `dns.records.root.caa` record of a tag or flags the store refuses (`issuemail`, `contactemail`, a flags octet other
than 0 or 128) is still served from the files, with a warning at boot: the bare domain's CAA cannot be moved to `@`
with it as is.

### HTTP (admin-key)

```bash
# Upsert
curl -X POST https://api.example.com/reg/records \
  -H "Authorization: $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"subdomain": "_acme-challenge", "records": {"txt": ["token"]}}'

# Delete
curl -X DELETE https://api.example.com/reg/records/_acme-challenge \
  -H "Authorization: $ADMIN_KEY"
```

### CLI (`bin/dns-records.js`)

Useful during bootstrap, disaster recovery, or when the HTTP API is unreachable. The CLI writes directly to PlatformDB; a running master picks up changes within its refresh interval (default 30 s). Run it as the server's OS user (in the Docker image: `docker exec -u node <container> node bin/dns-records.js ...`, see [Container user](#container-user)): run as root, a write is refused.

```bash
node bin/dns-records.js list                        # print all records (YAML)
node bin/dns-records.js load records.yaml           # upsert from file
node bin/dns-records.js load records.yaml --dry-run # preview only
node bin/dns-records.js load records.yaml --replace # also delete records absent from file, "@" kept
node bin/dns-records.js load records.yaml --replace --replace-apex # "@" deleted too when absent
node bin/dns-records.js delete _acme-challenge
node bin/dns-records.js delete @                    # the bare domain back to the files (within 30 s)
node bin/dns-records.js export backup.yaml          # the zone the platform does not generate
```

File format:
```yaml
records:
  - subdomain: "@"
    records:
      mx: [{ priority: 10, exchange: mail.example.net }]
      caa: [{ flags: 0, tag: issue, value: letsencrypt.org }]
  - subdomain: _acme-challenge
    records:
      txt: ["validation-token"]
  - subdomain: www
    records:
      a: ["1.2.3.4"]
  - subdomain: reg
    records:
      cname: core-a.example.com
```

Static entries declared in `dns.staticEntries` config are authoritative on the core that has them: a PlatformDB record of the same name is served by the other cores only.

A runtime record name is never read as a username: like a static entry, it is refused at registration, and the api-server does not rewrite `<record>.<domain>/…` into `/<record>/…`, so a host pointed at a core with a runtime record serves the same paths as the core's own host (the api-server re-reads the names every 30 s, and at once after a `/reg/records` change on that core). The HFS and previews workers still skip only the names from the configuration (core id, `reg`/`access`/`mfa`, `dns.staticEntries`, hosted sites).

The first-boot bootstrap (above) also writes through `bin/dns-records.js`-equivalent paths (`setDnsRecord('core', ...)`). It only fills a record that is missing: any subdomain you `load` via this CLI is left in place across restarts. To take ownership of the `core` A record (e.g. to point it at multiple IPs), `node bin/dns-records.js load core-override.yaml` once; the bootstrap will see it on the next boot and not overwrite.

### Backups of the DNS records

A whole-core `bin/backup.js` run (without `--user`) carries these records with the platform rows, the bare domain's `@` included; the ACME challenge records (`_acme-challenge`, `_acme-challenge.<name>`) are left out, as they only live for one certificate order. A restore of a whole backup (`--restore` without `--user`) writes the records the platform store does not hold, `@` with the time of the restore (its SOA serial); a record the store holds is kept, also when its value differs (the restore report lists it: `node bin/dns-records.js load` replaces it). A record the embedded DNS would not serve, or under a name an account now holds, is skipped and listed. A restore with `--user` writes no DNS record.

Backups taken by releases before this one hold no DNS records. Keep an export next to them (`node bin/dns-records.js export dns-records.yaml`, restored with `node bin/dns-records.js load dns-records.yaml`), or take a new whole-core backup.

## Cluster security

When you go multi-core, the Raft channel between cores carries replicated PlatformDB writes (registrations, DNS records, core-info). It must be authenticated. Open Pryv.io ships with a self-managed cluster CA model and bootstrap CLI that automates the setup — see [`SINGLE-TO-MULTIPLE.md`](SINGLE-TO-MULTIPLE.md) for the operator walkthrough. The security guarantees:

- **mTLS on Raft.** With `storages.engines.rqlite.tls.{caFile,certFile,keyFile,verifyClient}` set, both ends of every Raft connection verify the peer's cert against the cluster CA. Unauthenticated TCP on port 4002 is rejected.
- **Credentials on the rqlite HTTP API.** With `storages.engines.rqlite.auth.password` set (the same on every core), the core sends HTTP basic credentials on every call to its platform database and starts the embedded `rqlited` with an authentication file (`-auth`, written 0600 next to the data directory at each start, and `-join-as`): a request without the credentials gets `401`, `/readyz` stays open, and a node without them cannot join. This stops other local users and requests a server-side bug could aim at the loopback port. The credentials travel in clear on that port (no TLS on the HTTP API): keep it on loopback (a plain `http:` `storages.engines.rqlite.url` to another host is warned at boot and by `bin/check-config.js`). The file is on the data volume: its copies hold the password (see "Where the password is on disk"). Installs created by `bin/init.js` have it; existing platforms turn it on as described in "Turning on the cluster credentials".
- **Signed core-to-core calls.** The calls one core makes to another (`POST /system/delegation/invite`, `POST /system/delegation/create-account`, `POST /system/ext-id/holds`, and the forwarded registration) authenticate with the admin key by default. With `cluster.peerKey` set (the same random key on every core, distinct from the admin key, `auth.filesReadTokenSecret` and the rqlite password: the boot refuses an equal one) and `cluster.peerAuth: signed`, the calls to the three routes carry instead a signature (`Authorization: CorePeer v1;...`, HMAC-SHA256) bound to the destination host, the route, the body and the time: the key itself never travels, so a wrong or planted core URL receives one signature useless against any real core. There is no nonce: a captured call is replayable for 60 s against the same core (the invite is idempotent, the account creation conflicts on the name, the holder check is a read). The receiver checks the destination against its own configured URLs, never the `Host` header (`dnsLess.publicUrl` counts on a single core only), refuses a call with a query string, and admits the call on those routes only. The forwarded registration is signed with the same key over the sender, the client address, the body and the time; it is not bound to the destination or the route (a forward that reached a wrong core URL can be replayed to a real core for 60 s; its body had already reached that host). With `cluster.peerAuth: signed-only` the admin key is refused there. A refused signed call is never retried with the admin key. Installs created by `bin/init.js` use `signed-only`.
- **CA-holder model.** The cluster CA's private key (`/etc/pryv/ca/ca.key`, mode 0600) lives on **exactly one** host: the core that runs `bin/bootstrap.js new-core`. Only this host can issue node certs; its server signs them when a core joins, so the CA directory belongs to the server's user. Run as root, `bin/bootstrap.js` gives the CA directory to the owner of the directory that holds `cluster.tokens.path` (default `/var/lib/pryv`): keep that path in a directory owned by the server's user only, never by another account. The join route answers `429` to an address after 20 refused join requests in 10 minutes; a reverse proxy in front of the CA holder must be listed in `http.trustedProxies`, or every joining core is counted as the proxy's address and 20 refusals from anyone hold them all. Back up `/etc/pryv/ca/` off-host: losing the key means you cannot add or rotate cores without standing up a new cluster.
- **Bundles are request tickets.** The CLI emits a passphrase-encrypted file (AES-256-GCM, scrypt KDF, version 8) carrying the new core's identity, the CA certificate, the join URL and a single-use join token: no platform secret, no node key. The new core consumes it via `bin/master.js --bootstrap <file> --bootstrap-passphrase-file <pass>`: it generates its node key, sends a certificate request to the CA holder's `POST /system/admin/cores/join`, and receives its node certificate and the platform secrets encrypted to its own keys.
- **Single-use join tokens.** Each bundle contains a token that serves one join request (the same request is answered again for 10 minutes, so a lost answer can be retried). Default TTL 24h. Any other request with it returns HTTP 401. The token never travels: it keys a MAC on the request and the encryption of the answer. The join route deliberately bypasses admin-key auth: the new core authenticates via the token, not the admin key. The joining core keeps its key and the answer's files in a staging directory until the answer passed its checks; a refused or failed join leaves no secret and no node key on disk.
- **Revoking an unused bundle is a back-out.** Once its token is used, revoked (`bin/bootstrap.js revoke-token`) or expired, a bundle is worth nothing. A joined core holds every platform secret (and a node certificate valid for `cluster.ca.nodeCertDays`): a core that leaves untrusted still means rotation, and rqlite has no certificate revocation. A bundle of the earlier form (version 7 or below, issued by an earlier release) carries the platform secrets and a node certificate + key valid for a year itself: revoking its token does not invalidate them.
- **Short-lived node certificates, renewed by each core.** `cluster.ca.nodeCertDays` (default 30) on the CA holder sets their lifetime. Each core's master renews its own once a third of it has passed, with a new key generated on the core, through the CA holder's `POST /system/admin/cores/cert` (signed with the current key; a certificate already renewed for another key is refused and logged as `node-cert-fork`); the CA holder renews its own locally. rqlited loads the renewed files without a restart. A core whose key came from the CA holder (joined before the join by certificate request) gets a new key at its first start on this release. Upgrade the CA holder first. A certificate that expired anyway (the CA holder unreachable for 2/3 of the lifetime, a core down past its end) is replaced with `bin/bootstrap.js reissue-cert <coreId>` on the CA holder and `request-cert --token-file <file>` on the core. The file `reissue-cert` writes is not encrypted: alone, it obtains that core's node certificate until it is used or expires (one hour); move it on a private channel, and `revoke-token <coreId>` cancels it. After a join or a reissue, the certificates issued to that core id before it are never renewed again (`node-cert-superseded` in the CA holder's log). Only the bootstrap layout is renewed (`ca.crt`, `node.crt`, `node.key` of one directory in `storages.engines.rqlite.tls`). A core renews at `cluster.ca.url` (written at the join), then at each core whose core-info row is marked `caHolder`: that URL's host and port must be those of the CA holder's `core.url`, `dnsLess.publicUrl` or `<core.id>.<dns.domain>`, since a renewal is signed for that host. After moving the CA directory to another core, change or remove `cluster.ca.url` in `bootstrap-config.yml` of the cores joined through the former holder. rqlited reads the CA certificate (`ca.crt`) only at its start: a CA rotation takes effect on each core at its restart. Rollback to a release before this one: it renews nothing, so give the cores long certificates first ("Rolling back to a release before the join by certificate request" in [`SINGLE-TO-MULTIPLE.md`](SINGLE-TO-MULTIPLE.md)).
- **Removing a core.** `bin/bootstrap.js remove-core <coreId>` on the CA holder denies the core in the node certificate ledger (no renewal, no reissue), revokes or closes its join tokens, removes its Raft node (through this core's rqlite, which passes it to the leader) and its core-info row, DNS name and IP in `lsc`, and records the act in the platform trail. It does not undo what the host holds: the platform secrets (rotate them unless the host is wiped under your control) and its node certificate until its end. See "Removing a core" in [`SINGLE-TO-MULTIPLE.md`](SINGLE-TO-MULTIPLE.md#removing-a-core-remove-core).
- **Back up the ledger with the CA.** `node-certs.json` (the node certificate ledger: each core's certificates, its live line, its removal) and the join-token store live in the directory of `cluster.tokens.path` (default `/var/lib/pryv`): back them up with `/etc/pryv/ca/`. A CA restored without its ledger has forgotten every removal.
- **Bundle/passphrase split.** Transfer the bundle file and the passphrase on different channels (e.g. file via `scp`, passphrase via password manager), and delete both after the join. Either half alone reveals nothing; both together let one host join while the token is unused. If a bundle of the earlier form and its passphrase may have been read by someone else, or a joined core is no longer trusted, follow "If a bundle may have been exposed" in [`SINGLE-TO-MULTIPLE.md`](SINGLE-TO-MULTIPLE.md#if-a-bundle-may-have-been-exposed): rotate `auth.adminAccessKey` on every core (set `auth.keyRoot` first, see there; the root, which the bundle carries too, is exposed with it: change it as in "Changing the key root" above, or take the stored data off it as described there), `auth.filesReadTokenSecret`, `letsEncrypt.atRestKey`, `platform.piiHmacKey`, `storages.engines.rqlite.auth.password` and `cluster.peerKey`; remove unknown nodes from Raft and restrict the Raft port to the known peers; re-issue the cluster CA and every node certificate.

Single-core deployments do not need any of this — `tls: null` (the default) leaves the Raft setup at plain loopback TCP, which is fine for a single host. A node with `core.ip` set (multi-core) and `tls: null` refuses to start.

## PlatformDB PII hashing (default since 2.0.0-rc.3)

PlatformDB rows are stored as deterministic HMAC-SHA-256 tokens (not cleartext) by default since 2.0.0-rc.3. In multi-region clusters every PlatformDB row crosses every region's Raft ring: without hashing, plaintext usernames + `isUnique` system-stream values (default: `email`) would transit jurisdictions purely as a side effect of the routing/uniqueness index. The persistent DNS records (`bin/dns-records.js`) are keyed by their name in clear in both modes: they are operator infrastructure names (`www`, `@`, `_acme-challenge`), not account data.

`platform.piiMode: hashed` (the default) swaps those columns to opaque, deterministic tokens derived from a cluster-wide pepper. Equality lookups still work; the inverse is infeasible without the pepper. The mode is pseudonymisation under EDPB / WP29 Opinion 05/2014 — strengthens Art.32(1)(a) evidence + defence-in-depth; **does NOT** lift the requirement for an Art.46 mechanism (SCCs / BCRs) for cross-border replication. Recital 26 still applies to HMAC'd PII.

Legacy single-region deployments that prefer plaintext can opt out by setting `platform.piiMode: cleartext` in `override-config.yml`.

### Configuration

```yaml
platform:
  piiMode: hashed                                 # hashed (default) | cleartext
  piiHmacKey: <BASE64-32-BYTES>                   # MUST be identical on every core
```

With `piiMode: hashed`, a core refuses to start when `piiHmacKey` is missing, empty or a
placeholder (`bin/check-config.js` reports it too). The install wizard (`bin/init.js`) generates it.

Generate the pepper with:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Paste the same value into every core's `override-config.yml`. The bootstrap bundle (`bin/bootstrap.js new-core`) propagates `platform.piiHmacKey` to joiners alongside `letsEncrypt.atRestKey` (bundle v3), so a newly-joined core comes up agreeing on the pepper.

**Loss of the pepper strands every hashed row** — there is no way to derive usernames/emails from PlatformDB without both the pepper and the home core's user-account storage. Back the key up alongside the cluster CA (`/etc/pryv/ca/`).

### Initial cutover (cleartext → hashed)

For a deployment that has been running in cleartext mode under an earlier release and is switching to hashed (now the default):

```sh
# 1. Pause writers (or take the cluster offline) and back up.
bin/backup.js --output /tmp/backup-pre-pii-rehash

# 2. Set platform.piiMode: hashed + platform.piiHmacKey in EVERY core's override-config.yml.

# 3. From any single core: report what will change.
node bin/platform-pii-migrate.js status

# 4. Apply.
node bin/platform-pii-migrate.js up

# 5. Restart the cluster so all workers boot with the new mode.

# 6. With external ids in use: on EVERY core, move that core's ids to the hashed tokens.
node bin/reconcile-user-cores.js --ext-ids
```

The tool is idempotent: partial runs continue safely. It touches `user-core/*`, `user-unique/*`, and `user-indexed/*` rows only. Persistent DNS records (`dns-record/*`) stay cleartext (operator infrastructure names, not user PII). External ids (`ext-id/*`) are left to each core (step 6): the blinded values are in each home core's local table, which this tool, running on one core, cannot reach. Until a core has run step 6, its external ids do not resolve. For the reverse switch (hashed to cleartext), step 6 takes the retired pepper: `--ext-ids --old-pepper <BASE64>`.

### Pepper rotation

Use `bin/platform-pii-rotate.js` (see `--help` for the full procedure). Single-core: one invocation. Multi-core: run on each core in turn, after distributing the new pepper to every core's config (a joiner started with `--config <host-config file>` passes the same `--config`). Run `status --old-pepper <BASE64>` (or `up --dry-run`) first: it counts what `up` will re-key and writes nothing. When an account of the core holds no platform row under the given `--old-pepper` nor under the new pepper (a wrong `--old-pepper`), every command stops with exit 3 and writes nothing. Keep the API stopped (or writers paused) on every core until the restart. For every account the core hosts, the tool re-keys each platform row the account owns under its old username token, from the values the home core holds in clear: the name -> core rows of the username and of each alias (former usernames, minted aliases), the unique rows of the account fields, of every address of its emails container and of its aliases, and the indexed rows. It also re-keys the account's breach-scope index rows (`access-index/*`), the username tokens in the invitation rows' `consumedBy`, and the core's external ids from the blinded values in its local table. Third-party sign-in bindings (`sso-<provider>` rows) cannot be re-derived, since the subject is not stored in clear: they are deleted. A user links again at the next sign-in when the provider's address is a proved address of the account; otherwise that sign-in is refused until the user adds and proves that address on the account. Rotating back to the old pepper does not bring deleted bindings back. A backup taken before the rotation holds the platform rows (and, for a single-account backup, its sign-in bindings) under the old pepper: a restore of it writes those rows under the old pepper, so take a new backup right after the rotation. A unique row with no value in clear on the core is moved to the new username token as it is (`reconcile-user-cores.js --fields` lists it as stale), and a value another account already holds under the new pepper is reported and left on the old one. A re-run finishes what an interrupted run left. Persistent DNS records are unaffected: their subdomains are stored cleartext (operator infrastructure names, not user PII).

### External ids (operators)

External ids map a caller-blinded record id to the core of the one account holding it. Namespaces are created with the admin key: `PUT /system/admin/ext-id-ns/<namespace>` (body `{ label, defaultMode }`). Their rows, with the server-generated salt, are part of the platform backup: losing a namespace's salt orphans every id of that namespace, and a restore never overwrites a live namespace whose salt differs (it reports it).

The per-user backup (`bin/backup.js`) carries each account's ids (`users/<userId>/external-ids.jsonl[.gz]`: namespace, blinded value, claim date). A blinded value is a claim credential: keep the backup as protected as the rest of it. The restore links them to the account again with this platform's tokens, after the platform rows (so a namespace restored with them is known). An id held meanwhile by another account or another core stays with its holder; an id whose namespace does not exist here is skipped. The restore report counts both (`External ids: … restored, … lost, … skipped`). A backup written before this section restores without ids, as before. An account rolled back by `--verify-integrity` keeps its restored ids (the rollback clears its data, the account stays): release them with the admin release below if the account is to be dropped.

An administrator releases an id claimed by the wrong account with `POST /system/admin/ext-id/release` (admin key, or an administrator session holding `extId:release`; body `{ namespace, blindedValue, reason }`): the account that held it is told by the `external-id-released` mail (when mail is configured) and gets an entry in its audit trail; the answer never names it. A core that does not hold the id answers `307` to the one that does. An administrator session gets `400 invalid-operation` with `data.homeCoreUrl` instead (a browser drops the session header on a cross-origin redirect): send the request to that core. Deployments whose mail templates were seeded before this release add the template with `bin/mail.js templates set`. A core rename (`/reg/admin/servers/<old>/rename/<new>`) moves the core's index rows too: run it with the renamed core stopped.

Run `node bin/reconcile-user-cores.js --ext-ids` (add `--dry-run` to only report) on a core after a restore, after a crash during a claim, before moving the core, and after a PII mode switch (above). A crash during a registration in forced mode, between the link of the id and the write of the account, leaves the id claimed by an account that does not exist: every forced registration with that id answers `409 external-id-already-claimed` (read as "this person already has an account") until the reconcile releases it. It brings the core's ids to the current tokens, deletes the platform rows of this core that no account holds, re-claims the ids its accounts hold, releases the ids of deleted accounts, and reports (never deletes) ids whose namespace is gone. Run it per core (it never touches another core's rows) and with that core's API stopped: a claim or release in flight during the run can be undone by it. When the core's local table is empty while the platform holds ids for the core, it refuses to delete them (exit 3): that usually means the table was lost, and deleting would free every id of the core. Restore the table, or pass `--force-empty-local` if it is really meant to be empty.

### Hashed-mode caveats

- `GET /reg/:email/username` and `GET /reg/:email/uid` (legacy v1 email→username recovery) return **410 Gone** in hashed mode. Recovery flows must accept the username as user input instead; full two-hop recovery (hash email → identify home core → fetch cleartext username) is on the backlog.
- `GET /reg/cores?email=` answers a core URL only, in both modes: the core of the account holding the address on a multi-core platform, this core otherwise (a single core, an unknown address). It never names the account.
- Admin endpoints under `/reg/admin/servers/:server/users` return `username` fields as HMAC tokens — clients consuming these need to recognise the hashed shape.

## Unfinished registrations

A registration whose process dies midway, or (before this release, on PostgreSQL) one that failed after its local writes, can leave rows no finished account owns. Each core checks its own, with `node bin/reconcile-user-cores.js --registrations` (add `--config <file>` on a core started with one). It writes nothing unless given `--apply`, and lists:

- **Account-store rows under an id the users index does not hold** (PostgreSQL only: `account_fields`, `passwords`, `store_key_values`; ids, row counts and the age of the newest field, never a value). With `--apply`, an id is cleared only when it holds account fields and nothing else (no password, no store key-value, no event, stream, access, profile or webhook, no unfinished erasure) and its newest field is older than the grace (`--grace <hours>`, default 24). Any other is listed, to resolve by hand: one with a password is a finished account whose index row is missing.
- **Indexed accounts with no password** (both engines), with their username so you can recognise them. One is erased only when you name it, `--apply --user-id <id>` (repeatable), and it still passes every check after the settle delay (`--settle <seconds>`, default 60 here, 10 at least with `--user-id`): no password, nothing but account fields and at most one access (a deleted stream counts as data), no unfinished erasure, newest field older than the grace. A restore in flight looks like this case until it writes the password; it holds streams or events, which the check refuses. The report counts these accounts against the whole index (`N of M`); when most of the index has no password it warns that the run probably cannot read the account storage (a wrong storage path, an unmounted user directory, a wrong `--config`): fix that before naming any account. The erasure is the account deletion's (recorded and resumable), and it keeps the platform rows of a name another core holds now. When the core's API runs, restart it after an erasure: its workers may keep the name cached as taken until the entry ages out.

When the users index is empty while the account store holds rows, the pass refuses (exit 3, nothing deleted), as the username pass does. The routing rows of a registration that died before it indexed its user are the username pass's (`node bin/reconcile-user-cores.js`): it now also releases the unique and indexed values (an email) such a name held, before its routing row, and counts them (`platform rows released`; `platform rows to release` in a dry run). Run both on every core after upgrading to this release, each first as a dry run (the username pass applies by default, so give it `--dry-run`): read the `platform rows to release` count and the listed names before applying, because a name routed to this core whose account is missing for another reason (a partly lost users index, an account that lives on another core) loses its reserved email and indexed values too. An erasure of an indexed account with no password that stops midway keeps its record of the erasure in progress; a running core completes it (its account auto-deletion sweep, which runs even with auto-deletion off, resumes erasures 15 min after they stop).

## Platform DB integrity

A corrupted primary-key index on the platform DB raises no error by itself: upserts then store a key twice and lookups miss rows (user-to-core mappings, unique-field reservations, DNS records). Each core checks its own copy, read-only:

- **At every boot**, `master.js` runs the check once and logs an `ERROR` naming the duplicated keys when it fails. It never blocks the boot.
- **Periodically while the core runs**, `master.js` repeats the same check every `storages.platform.integrityCheckIntervalMs` (default `3600000`, one hour; `0` disables it). It logs an `ERROR` at every failed check, an `INFO` line once when the check passes again, and a `WARNING` when the check cannot run (e.g. rqlited unreachable).
- **On demand**, `node bin/integrity-check.js --platform` (exit code `1` on failure or when the platform DB cannot be reached, `--json` for the report). A run without `--user` checks the platform DB after the users. On a core started with `--config <file>` (e.g. a multi-core joiner's host-config), pass the same `--config <file>` so the tool reads that core's storage and rqlite URL. Run it where the core's rqlited is reachable (e.g. inside the core's running container, not a one-off container where no rqlited runs).

With rqlite, each node holds its own SQLite file, so run the check on every core (it reads the node the core talks to: with `storages.engines.rqlite.external` behind a load balancer, that is whichever node answered). It runs `PRAGMA integrity_check` and a duplicate-key scan that bypasses the index (`NOT INDEXED`). With PostgreSQL it runs the duplicate-key scan only (index scans disabled).

**Repair (rqlite).** `REINDEX` and `DELETE … WHERE rowid = …` are refused on a corrupted table: rebuild it from its rows instead.

1. Back up the node that failed the check, its own copy: `curl -s 'http://localhost:4001/db/backup?noleader' -o platform-backup.sqlite`.
2. Inspect each duplicated key on that node: `POST /db/query?level=none` with `SELECT rowid, key, value FROM keyValue NOT INDEXED WHERE key = '<key>'` (at the default level a follower forwards the query to the leader, which shows the leader's rows). A write that missed the corrupted index inserted a new row, so the highest `rowid` is usually the latest value, but check before choosing.
3. Rehearse on a copy of the backup with `sqlite3`, then send the rebuild as ONE transaction to the leader: it replays on every node, each rebuilding from its own rows. Rowids differ between nodes, so express a different choice by key and value, never by rowid, e.g. `WHERE (rowid IN (SELECT MAX(rowid) FROM keyValue NOT INDEXED GROUP BY key) AND key <> '<key>') OR (key = '<key>' AND value = '<chosen value>')`. The default keeps the newest row of each key:

   ```bash
   curl -s -XPOST 'http://localhost:4001/db/execute?transaction' -H 'Content-Type: application/json' -d '[
     "CREATE TABLE keyValue_new (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
     "INSERT INTO keyValue_new (key, value) SELECT key, value FROM keyValue NOT INDEXED WHERE rowid IN (SELECT MAX(rowid) FROM keyValue NOT INDEXED GROUP BY key)",
     "DROP TABLE keyValue",
     "ALTER TABLE keyValue_new RENAME TO keyValue"
   ]'
   ```
4. Verify EVERY node, each on its own copy: re-run `node bin/integrity-check.js --platform` on every core (adding `--config <file>` on a core started with one; it reads with `level=none`), and check the rebuild itself with `level=none` reads on each node, because at the default level a follower forwards the read to the leader and answers with the leader's copy. A rebuild can fail on a follower alone (e.g. its copy holds a duplicate that the new table's primary key refuses) and leave that node's old table in place without any error on the leader. Right after the rebuild, on each node:

   ```bash
   curl -s -XPOST 'http://localhost:4001/db/query?level=none' -H 'Content-Type: application/json' --data-binary @- <<'EOF'
   ["SELECT sql FROM sqlite_master WHERE name = 'keyValue'", "SELECT MIN(rowid), COUNT(*) FROM keyValue"]
   EOF
   ```

   A rebuilt table reads `CREATE TABLE "keyValue" …` (quoted name, from the rename) and its rowids start at `1`; the same row count on every node. No restart is needed.

If the rehearsal fails (e.g. `DROP TABLE` reports "database disk image is malformed": the damage is structural, not a missing index entry), do not send it to the cluster. If the damaged node is a follower and a healthy voter holds the data, recover it from that peer: stop that core, remove its rqlite data directory, and start it again so it rejoins and receives a fresh snapshot. Never do this on the only voter (a two-core setup with one voter and one non-voter has a single copy that counts): restore it instead from a healthy node's backup (`/db/backup?noleader` on that node, then `/db/load` on the leader).

**Repair (PostgreSQL).** Delete the unwanted duplicates by `ctid` (`SELECT ctid, key, value FROM platform_kv WHERE key = '<key>'`, after `SET enable_indexscan = off; SET enable_bitmapscan = off;` in the same `psql` session), then `REINDEX TABLE platform_kv`.

## Platform DB lost or partly restored (single core)

The platform store holds what the accounts' own stores rebuild, and what nothing but a copy of the store brings back. On a single core whose platform store was lost, or restored from a copy older than its accounts:

1. **Stop the core's API.** Every pass below can run with it up, but with it stopped no registration, update, rename or deletion races them.
2. **Restore the platform store from its latest copy** when there is one: an rqlite backup (`/db/backup`, loaded with `/db/load` on the leader), or the platform part of a whole-core `bin/backup.js` run (a restore without `--user`). It is the only source of the data listed below. The platform part of `bin/backup.js` holds the account rows (third-party sign-in bindings included), the erasure ledger, the external-id namespaces and the operator DNS records (see "Backups of the DNS records"); the other items of the list come back from a copy of the store only.
3. **Start the core once, then stop it again**: its boot rewrites the rows derived from its configuration (its own core entry, the setup state, the lockdown hash) and seeds the mail templates when none are stored.
4. **Rebuild what the accounts' stores hold**, each pass first as a report, read before writing:
   - `node bin/reconcile-user-cores.js --dry-run`, then without `--dry-run`: the routing rows of the usernames and aliases.
   - `node bin/reconcile-user-cores.js --fields`, then `--fields --apply`: the unique rows (unique account fields, primary and extra emails that are not pending, aliases) and the indexed rows of every account. It claims, never writes over another holder: resolve the conflicts it lists by hand (exit 2 while any remains). It deletes nothing; rows an account owns but no longer holds are listed. When it lists most accounts as unreadable, it writes nothing: check the storage path and `--config` first.
   - `node bin/reconcile-user-cores.js --ext-ids --dry-run`, then without `--dry-run`: the external ids. It needs the namespace rows (with their salts) from a copy of the store; without them the ids are reported under "namespace missing".
   - `node bin/backfill-access-index.js --resync`: the breach-scope index of the accesses.
   - `node bin/platform-config.js import <file>` with an export taken before (`node bin/platform-config.js export`), or `seed` to copy this core's configuration where no row exists. The configuration rows of the platform store (the platform's and each core's) are not part of the platform backup of `bin/backup.js`: keep an export with your backups. An export holds the rows of every core (`cores`); `import --with-core-rows` writes the rows of the core it runs on, so import it on each core.
5. **Check**: `node bin/integrity-check.js --platform`, and once the API runs again `GET /system/check-platform-integrity` (it compares the whole platform store with this core's accounts, so it is meaningful on a single core only); a second `--fields` report finds nothing to heal.

Only a copy of the platform store restores, otherwise they are lost:

- **Third-party sign-in bindings** (`sso-*`, the link from a provider's subject to its account): a sign-in through the provider no longer finds the account, and no tool writes a binding back.
- **Administrator roles**: grant them again (`node bin/admin.js roles grant <userId | username> --role <role> --scope <scope>`).
- **OAuth clients** and their revocations, developer apps and publisher decisions, revoked DPoP keys: register the clients again (`bin/oauth-client.js`); tokens and codes in flight are lost too, so apps sign in again.
- **Platform-wide and per-core settings** set through the API or the CLI and never exported (`bin/platform-config.js export`).
- **The erasure ledger**: without it a later restore of an older backup no longer knows which of its accounts were erased since.
- **External-id namespace salts**: the ids of a namespace whose salt is lost cannot be matched again.
- **Operator DNS records** (`bin/dns-records.js`, the bare domain's `@` included: without it every core serves its own files for the bare domain) and the consumed state of invitation tokens.

Rebuilt on their own: TLS certificates are issued again by the ACME client (mind the certificate authority's rate limits when many names are issued again at once); throttles, counters and sessions in flight start from zero.

## Troubleshooting

### Socket.IO: "Transport unknown" or "xhr poll error"

In cluster mode (`apiWorkers > 1`), HTTP long-polling is disabled. Clients must use:
```js
io(endpoint, { transports: ['websocket'] });
```
**Workaround**: set `cluster.apiWorkers: 1` (not recommended for production).

### HFS: "Unknown resource" on series endpoints

The HFS runs on port 4000. If your reverse proxy only forwards to 3000, series endpoints return 404. Add the HFS nginx locations shown above.

The `Host` header sent to HFS must be a plain IP:port — see "HFS Host header" above.

### Previews: 404 on `/previews/events/...`

Previews are served by the previews worker on port 3001 (`cluster.previewsWorker`, on by default). With built-in HTTPS the public port routes `/{user}/previews/events/{id}` to it; behind your own proxy, add the previews location shown above. The previews cache clean-up is an internal maintenance call on the worker port only (`POST /clean-up-cache` or `POST /{username}/clean-up-cache` on port 3001, with `Authorization: <auth.adminAccessKey>`; the nightly clean-up does not need it): `/previews/clean-up-cache` on the public port is deliberately not routed. A client URL without the `previews/` segment (`/{user}/events/{id}.jpg`) is an event lookup, not a preview, and answers 404.

### Previews: "Could not load the sharp module"

On a native install (the Docker image builds sharp during its own build and ships no `npm`):

```bash
npm install --os=linux --cpu=x64 sharp
```
Or disable: `cluster.previewsWorker: false`.
