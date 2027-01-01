# add node bin script path for recipes
export PATH := "./node_modules/.bin:" + env_var('PATH')

# Default: display available recipes
_help:
    @just --list

# –––––––––––––----------------------------------------------------------------
# Setup
# –––––––––––––----------------------------------------------------------------

# Set up the dev environment on a MacOS or GNU/Linux system
setup-dev-env:
    scripts/setup-dev-env

# Install node modules afresh
# No --omit=optional: sharp ships its native binaries as optional dependencies
# (@img/sharp-<platform>), so omitting them breaks previews-server at load.
install *params: clean
    npm install {{params}}

# Clean up node modules
clean:
    rm -rf node_modules
    rm -rf components/**/node_modules

# Install node modules strictly as specified (typically for CI)
install-stable:
    npm ci

# –––––––––––––----------------------------------------------------------------
# Run
# –––––––––––––----------------------------------------------------------------

# Run optional dependency services (e.g. Influx for HF series)
start-deps:
    DEVELOPMENT=true influxd

# Start the master process (cluster mode with N API workers)
start-master *params:
    NODE_ENV=development node bin/master.js {{params}}

# Start the given server component for dev (expects '{component}/bin/server')
start component *params:
    cd components/{{component}} && \
    NODE_ENV=development bin/server {{params}}

# Start the given server component for dev, automatically restarting on file changes (requires nodemon)
start-mon component:
    cd components/{{component}} && \
    NODE_ENV=development nodemon bin/server

# Run the given component binary for dev (expects '{component}/bin/{bin}')
run component bin:
    cd components/{{component}} && \
    NODE_ENV=development bin/{{bin}}

# –––––––––––––----------------------------------------------------------------
# Test & related
# –––––––––––––----------------------------------------------------------------

# Run code linting on the entire repo (JS style + TS `any` gate + open-type ratchet + createRequire ratchet + event-types fixture)
lint *options: && lint-ts-any lint-open-types lint-create-require lint-prod-deps lint-gcm-tag-length lint-event-types
    eslint {{options}} .

# TypeScript `any` gate: no-explicit-any on TS sources (see eslint.ts-any.config.js)
lint-ts-any:
    eslint --config eslint.ts-any.config.js 'components/**/*.ts' 'storages/**/*.ts'

# Open-index-signature ratchet: `[k: string]: unknown` site count may only go down
lint-open-types:
    ./scripts/open-type-ratchet

# createRequire ratchet: shim-file count may only go down (new files use real import)
lint-create-require:
    ./scripts/create-require-ratchet

# Production-dependency integrity: no runtime TOP-LEVEL require of a dev-only
# package (pruned by `--omit=dev` → crash-loops the production build). #106.
lint-prod-deps:
    ./scripts/prod-dep-integrity

# AEAD tag length: every GCM (or other authenticated mode) cipher/decipher in runtime code passes authTagLength
lint-gcm-tag-length:
    ./scripts/gcm-tag-length-guard

# Event-types catalogue drift: `test/event-types-flat.json` must match the published
# catalogue, and the runtime seed must already contain it merged. Fails on drift,
# SKIPS when the catalogue is unreachable.
lint-event-types:
    ./scripts/event-types-fixture-guard

# Run code linting only on changed files (excludes deleted files)
lint-changes *options:
    eslint {{options}} $(git diff --name-only --diff-filter=d HEAD | grep -E '\.(js|jsx|ts)$' | xargs)

# Tag each test with a unique id if missing
tag-tests:
    scripts/tag-tests

# Run tests on the given component ('all' for all components) with optional extra parameters.
# PostgreSQL is the default baseStorage; SQLite is the alternative — use `test-sqlite`.
# Positional-arguments + "$@" so params reach mocha verbatim — an unquoted
# {{params}} interpolation would hand shell metacharacters in e.g.
# --grep "A|B" to the shell (pipe → command not found) instead of to mocha.
[positional-arguments]
test component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    # Trust backloop.dev's cert for the lib-js integration suite (proxied over
    # HTTPS on l.backloop.dev). Without a backloop secret, backloop serves a
    # self-signed leaf that Node's built-in fetch rejects; warm + trust the
    # bundle. Degrades to no extra CA if backloop can't provision.
    CA="$(scripts/backloop-ca-warm 2>/dev/null || true)"
    if [ -n "$CA" ]; then export NODE_EXTRA_CA_CERTS="$CA"; fi
    STORAGE_ENGINE=postgresql NODE_ENV=test COMPONENT={{component}} scripts/components-run npx mocha "$@"

# One shard of the PostgreSQL matrix as CI runs it (`k/n`, e.g. `just test-ci-shard 2/4`;
# `--check` prints the shard plan). The shards together run what `test all` runs.
test-ci-shard shard:
    scripts/ci-test-shard {{shard}}

# Same as `test` but with the PostgreSQL AUDIT engine.
#
# ⚑ `storages.audit.engine` defaults to sqlite independently of the baseStorage
# engine, so a plain `just test audit` never exercises the PostgreSQL audit code
# — while the install wizard selects that engine for every PostgreSQL platform.
# That gap is how a stream-filter defect that returned audit rows across
# accounts stayed invisible. Run this before touching anything under
# storages/engines/postgresql/src/UserAuditDatabasePG.ts.
[positional-arguments]
test-pg-audit component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    CA="$(scripts/backloop-ca-warm 2>/dev/null || true)"
    if [ -n "$CA" ]; then export NODE_EXTRA_CA_CERTS="$CA"; fi
    STORAGE_ENGINE=postgresql NODE_ENV=test storages__audit__engine=postgresql \
        COMPONENT={{component}} scripts/components-run npx mocha "$@"

# Same as `test` but using the SQLite baseStorage engine
[positional-arguments]
test-sqlite component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    # See `test` — trust backloop.dev's cert for the lib-js integration suite.
    CA="$(scripts/backloop-ca-warm 2>/dev/null || true)"
    if [ -n "$CA" ]; then export NODE_EXTRA_CA_CERTS="$CA"; fi
    STORAGE_ENGINE=sqlite NODE_ENV=test COMPONENT={{component}} scripts/components-run npx mocha "$@"

# Same as `test-sqlite` but with the PostgreSQL AUDIT engine: the one pairing
# where the audit records are in PostgreSQL and the users index is not. Run it
# with `audit` and `api-server` before touching the audit storages or erasure.
[positional-arguments]
test-sqlite-pg-audit component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    CA="$(scripts/backloop-ca-warm 2>/dev/null || true)"
    if [ -n "$CA" ]; then export NODE_EXTRA_CA_CERTS="$CA"; fi
    STORAGE_ENGINE=sqlite storages__audit__engine=postgresql NODE_ENV=test \
        COMPONENT={{component}} scripts/components-run npx mocha "$@"

# Same as `test` (PostgreSQL baseStorage) but with InfluxDB as the seriesStorage.
# Needs a running influxd at storages.engines.influxdb.{host,port}
# (bundled: storages/engines/influxdb/scripts/setup, then .../start).
[positional-arguments]
test-pg-influx component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    CA="$(scripts/backloop-ca-warm 2>/dev/null || true)"
    if [ -n "$CA" ]; then export NODE_EXTRA_CA_CERTS="$CA"; fi
    STORAGE_ENGINE=postgresql storages__series__engine=influxdb NODE_ENV=test \
        COMPONENT={{component}} scripts/components-run npx mocha "$@"

# Same as `test-sqlite` (SQLite baseStorage) but with InfluxDB as the seriesStorage.
# Needs a running influxd, as for `test-pg-influx`.
[positional-arguments]
test-sqlite-influx component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    CA="$(scripts/backloop-ca-warm 2>/dev/null || true)"
    if [ -n "$CA" ]; then export NODE_EXTRA_CA_CERTS="$CA"; fi
    STORAGE_ENGINE=sqlite storages__series__engine=influxdb NODE_ENV=test \
        COMPONENT={{component}} scripts/components-run npx mocha "$@"

# Backup/restore round trip across engines: PG -> SQLite -> PG -> SQLite with
# bin/backup.js, on a fixture covering every collection (events, streams,
# accesses, profile, webhook, attachment, HF series). Compares the four bundles
# on counts AND content. Destructive for local dev data (cleans test data per
# leg); needs PostgreSQL and rqlited. Driver: tools/backup-roundtrip/.
[positional-arguments]
test-backup-roundtrip *params:
    #!/usr/bin/env bash
    set -euo pipefail
    tools/backup-roundtrip/backup-roundtrip.sh "$@"

# The recipes below pass params with positional-arguments + "$@" for the same
# reason as `test` (an unquoted {{params}} hands `--grep "A|B"` to the shell).

# Run tests with detailed output (PG default)
[positional-arguments]
test-detailed component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    STORAGE_ENGINE=postgresql NODE_ENV=test COMPONENT={{component}} scripts/components-run \
        npx mocha --reporter=spec "$@"

# Run tests with detailed output for debugging (PG default)
[positional-arguments]
test-debug component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    STORAGE_ENGINE=postgresql NODE_ENV=test COMPONENT={{component}} scripts/components-run \
        npx mocha --timeout 3600000 --reporter=spec --inspect-brk=40000 "$@"

# Run tests with parallel file execution (PG default; excludes tests that can't parallelize)
# Uses MOCHA_PARALLEL=1 to enable parallel mode in .mocharc.js
[positional-arguments]
test-parallel component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    STORAGE_ENGINE=postgresql NODE_ENV=test MOCHA_PARALLEL=1 COMPONENT={{component}} scripts/components-run \
        npx mocha "$@"

# Run parallel tests first, then sequential tests (PG default)
[positional-arguments]
test-fast component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    STORAGE_ENGINE=postgresql NODE_ENV=test MOCHA_PARALLEL=1 COMPONENT={{component}} scripts/components-run \
        npx mocha "$@"
    STORAGE_ENGINE=postgresql NODE_ENV=test MOCHA_NON_PARALLEL=1 COMPONENT={{component}} scripts/components-run \
        npx mocha "$@"

# Run only non-parallel tests (PG default; use after test-parallel to run the remaining tests sequentially)
[positional-arguments]
test-non-parallel component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    STORAGE_ENGINE=postgresql NODE_ENV=test MOCHA_NON_PARALLEL=1 COMPONENT={{component}} scripts/components-run \
        npx mocha "$@"

# ⚠️  OBSOLETE?: Run tests for profiling (PG default)
[positional-arguments]
test-profile component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    STORAGE_ENGINE=postgresql NODE_ENV=test COMPONENT={{component}} scripts/components-run \
        npx mocha --profile=true "$@"
    tick-processor > profiling-output.txt
    open profiling-output.txt

# Run tests and generate HTML coverage report for a single component (PG default)
[positional-arguments]
test-cover component *params:
    #!/usr/bin/env bash
    set -euo pipefail
    shift
    STORAGE_ENGINE=postgresql NODE_ENV=test COMPONENT={{component}} c8 \
        scripts/components-run npx mocha "$@"

# Run all tests across supported engines (PG + SQLite) and generate coverage report
test-cover-all: test-cover-full

# Full coverage: runs mocha from project root so storages/engines/ files are instrumented
test-cover-full *engines:
    tools/coverage/run.sh {{engines}}

# Run all tests with LCOV output (for CI)
test-cover-lcov:
    tools/coverage/run.sh
    c8 report --reporter=lcov

# Set up test results report generation
test-results-init-repo:
    scripts/test-results/init-repo

# Generate test results report
test-results-generate:
    node scripts/test-results/generate

# Upload test results report
test-results-upload:
    scripts/test-results/upload

# Run tracing service (Jaeger)
trace:
    open http://localhost:16686/
    docker run --rm -p 6831:6831/udp -p 6832:6832/udp -p 16686:16686 jaegertracing/all-in-one:1.7 --log-level=debug

# Dump/restore test data; command must be 'dump' or 'restore'
test-data command version:
    NODE_ENV=development node components/test-helpers/scripts/{{command}}-test-data {{version}}

# Reset test state: SQLite DBs + per-user dirs + PG test databases + rqlite data
# (this checkout's rqlited is stopped and left stopped: a development core can
# start next; the test recipes start it again)
clean-test-data:
    #!/usr/bin/env bash
    set -uo pipefail
    # Resolve PG client binaries: prefer the local from-source install at
    # ./bin-ext/postgresql/bin/ (Linux dev + Darwin dev when the PG setup
    # script ran; ./var-pryv/postgresql-bin/bin/ until setup has moved an
    # older install), fall back to system `dropdb`/`createdb` found on PATH
    # (Darwin operators using Homebrew / Postgres.app / the system PG that
    # ships with macOS).
    if [ -x ./bin-ext/postgresql/bin/dropdb ]; then
      DROPDB=./bin-ext/postgresql/bin/dropdb
      CREATEDB=./bin-ext/postgresql/bin/createdb
    elif [ -x ./var-pryv/postgresql-bin/bin/dropdb ]; then
      DROPDB=./var-pryv/postgresql-bin/bin/dropdb
      CREATEDB=./var-pryv/postgresql-bin/bin/createdb
    else
      DROPDB=$(command -v dropdb || true)
      CREATEDB=$(command -v createdb || true)
    fi
    # SQLite user index + legacy platform-wide.db from before the rqlite platform engine (retained for safety)
    rm -f ./var-pryv/users/user-index.db ./var-pryv/users/user-index.db-wal ./var-pryv/users/user-index.db-shm
    rm -f ./var-pryv/users/platform-wide.db ./var-pryv/users/platform-wide.db-wal ./var-pryv/users/platform-wide.db-shm
    # Core-level SQLite stores next to the user index: external ids, CMC
    # deletion notices and unfinished account erasures.
    rm -f ./var-pryv/users/external-ids.db ./var-pryv/users/external-ids.db-wal ./var-pryv/users/external-ids.db-shm
    rm -f ./var-pryv/users/cmc-deletion-notices.db ./var-pryv/users/cmc-deletion-notices.db-wal ./var-pryv/users/cmc-deletion-notices.db-shm
    rm -f ./var-pryv/users/account-erasures.db ./var-pryv/users/account-erasures.db-wal ./var-pryv/users/account-erasures.db-shm
    # Markers of the one-time passes over the user databases removed below
    # (access tokens at rest, the access integrity recompute). The token
    # marker names the key it was written with: left behind, a development
    # core (another key) refuses to boot with ForeignTokenKeyError.
    rm -f ./var-pryv/users/accesses-token-protected.done ./var-pryv/users/accesses-token-unprotected \
          ./var-pryv/users/accesses-integrity-wire-form.done
    # Per-user directories (each holds the user's audit SQLite + the SQLite
    # baseStorage file when the SQLite engine is in use).
    find ./var-pryv/users -mindepth 1 -maxdepth 1 -type d -exec rm -rf {} + 2>/dev/null || true
    # The two-core suite's per-core user directories (it removes them itself;
    # this catches an interrupted run).
    rm -rf ./var-pryv/users-2core-* 2>/dev/null || true
    # Filesystem-engine storage roots (attachments + previews live at
    # var-pryv/<dir> by default per override-config.yml, NOT under
    # users/, so the find above doesn't touch them).
    rm -rf ./var-pryv/attachments/* ./var-pryv/previews/* 2>/dev/null || true
    # The SQLite managed store's default root (per-account files kept apart
    # from users/, so the find above doesn't touch them either).
    rm -rf ./var-pryv/managed-users 2>/dev/null || true
    # PostgreSQL databases — drop+recreate
    # both pryv-node-test (test harness) AND pryv-node (local dev /
    # bin/master.js). Tests re-run migrations on next startup; the
    # local server runs them on next master boot.
    # Wrap dropdb/createdb in `timeout` (GNU coreutils on Linux; absent on
    # default macOS) so a misbehaving PG (held connections, auth prompt
    # waiting on stdin, …) can't hang the whole recipe — observed on CI
    # runners as 38-minute silent stalls. Darwin operators skip the wrapper
    # since they typically don't share the runner's flakiness profile.
    if command -v timeout >/dev/null 2>&1; then
      TIMEOUT="timeout 30"
    else
      TIMEOUT=""
    fi
    # Engine host/port: env overrides win; otherwise read the test
    # harness's actual source of truth, config/test-config.yml (parallel
    # dev setups run several checkouts against per-checkout PG/rqlite
    # instances on offset ports, and those offsets live in the config
    # file, NOT in the environment). Falling back to the canonical ports
    # from an offset checkout wipes ANOTHER checkout's databases while
    # leaving this one dirty — observed live: a sibling checkout's
    # pryv-node + pryv-node-test dropped and its rqlite keyValue DELETE
    # left hanging for 40 minutes (see the curl --max-time below).
    TCFG=./config/test-config.yml
    PG_HOST_CFG=$(awk '/[[:space:]]postgresql:/{f=1} f&&/host:/{print $2; exit}' "$TCFG" 2>/dev/null)
    PG_PORT_CFG=$(awk '/[[:space:]]postgresql:/{f=1} f&&/port:/{print $2; exit}' "$TCFG" 2>/dev/null)
    RQLITE_URL_CFG=$(awk '/[[:space:]]rqlite:/{f=1} f&&/url:/{print $2; exit}' "$TCFG" 2>/dev/null)
    RQLITE_HOST_CFG=$(echo "$RQLITE_URL_CFG" | sed -nE 's|https?://([^:/]+).*|\1|p')
    RQLITE_PORT_CFG=$(echo "$RQLITE_URL_CFG" | sed -nE 's|.*:([0-9]+).*|\1|p')
    RQLITE_RAFT_CFG=$(awk '/[[:space:]]rqlite:/{f=1} f&&/raftPort:/{print $2; exit}' "$TCFG" 2>/dev/null)
    PG_HOST="${storages__engines__postgresql__host:-${PG_HOST_CFG:-127.0.0.1}}"
    PG_PORT="${storages__engines__postgresql__port:-${PG_PORT_CFG:-5432}}"
    RQLITE_HOST="${storages__engines__rqlite__host:-${RQLITE_HOST_CFG:-localhost}}"
    RQLITE_PORT="${storages__engines__rqlite__port:-${RQLITE_PORT_CFG:-4001}}"
    RQLITE_RAFT_PORT="${storages__engines__rqlite__raftPort:-${RQLITE_RAFT_CFG:-$((RQLITE_PORT + 1))}}"
    # A clean that silently skips an engine is worse than no clean at all:
    # the suite then runs against unreset state and its failures get blamed
    # on whatever code is under test. So an UNREACHABLE engine is a hard
    # error — only a deliberately non-PG setup may skip, via SKIP_PG=1.
    # Drop and recreate one database, a few attempts apart: `dropdb --force`
    # cannot end an autovacuum worker (the test role may not terminate it), so
    # right after a large load the drop is refused until the worker yields.
    reset_pg_db () {
      local attempt
      for attempt in 1 2 3 4 5 6; do
        if $TIMEOUT "$DROPDB" -h "$PG_HOST" -p "$PG_PORT" -U pryv --if-exists --force "$1" 2>/dev/null && \
            $TIMEOUT "$CREATEDB" -h "$PG_HOST" -p "$PG_PORT" -U pryv "$1" 2>/dev/null; then
          return 0
        fi
        [ "$attempt" -lt 6 ] && sleep 5
      done
      return 1
    }
    if [ -n "$DROPDB" ] && [ -n "$CREATEDB" ]; then
      if [ "${SKIP_PG:-}" = "1" ]; then
        echo "SKIP_PG=1 — skipping pg test + dev reset on request"
      else
        reset_pg_db pryv-node-test || \
          { echo "ERROR: could not drop and recreate pryv-node-test at $PG_HOST:$PG_PORT (unreachable, or the"; \
            echo "       database stayed in use, e.g. by autovacuum after a large load) — NOT reset."; \
            echo "       Test data is STALE; a suite run now would report misleading failures."; \
            echo "       Start it (storages/engines/postgresql/scripts/start), or pass SKIP_PG=1 if this setup has no PostgreSQL."; \
            exit 1; }
        reset_pg_db pryv-node || \
          { echo "ERROR: could not drop and recreate pryv-node (dev DB) at $PG_HOST:$PG_PORT — NOT reset."; \
            echo "       The platform DB and the user index can diverge across cleans."; \
            exit 1; }
        # The two-core suite's per-core databases: it creates and drops them
        # itself; dropped here only after an interrupted run, never created.
        for db in pryv-node-test-2core-a pryv-node-test-2core-b pryv-node-test-2core-c; do
          $TIMEOUT "$DROPDB" -h "$PG_HOST" -p "$PG_PORT" -U pryv --if-exists --force "$db" 2>/dev/null || \
            echo "WARN: could not drop $db at $PG_HOST:$PG_PORT"
        done
      fi
    else
      echo "ERROR: dropdb/createdb not found in PATH — cannot reset PostgreSQL."
      echo "       Test data is STALE. Install the client tools or pass SKIP_PG=1."
      exit 1
    fi
    # rqlite PlatformDB — full state reset (rqlite is the only platform
    # engine). Paired with the PG dev-DB drop above so the platform DB
    # and the user index can't diverge across cleans.
    # "DELETE FROM keyValue" alone is NOT enough: the raft log + on-disk
    # db.sqlite retain historical writes that replay on restart, and after
    # many runs the integrity check observes ghost users (api-server
    # matrix degrades from ~1068 passing to ~252). So for a local rqlite:
    # stop this checkout's own instance (the one storages/engines/rqlite/
    # scripts/start launched, whatever its port: offset checkouts run e.g.
    # 4101; never another checkout's) and wipe the raft + db files. It is
    # NOT restarted: a development core started next spawns its own rqlited
    # on these ports and data directory, and the test recipes start this
    # one again (scripts/test-rqlited start). An rqlited this checkout did
    # not start that holds the data directory (a running master's) and a
    # remote one keep the keyValue-only wipe: their files are not ours to
    # touch.
    RQLITE_STOP=1
    if [ "$RQLITE_HOST" = "localhost" ] || [ "$RQLITE_HOST" = "127.0.0.1" ]; then
      storages__engines__rqlite__host="$RQLITE_HOST" storages__engines__rqlite__port="$RQLITE_PORT" \
        storages__engines__rqlite__raftPort="$RQLITE_RAFT_PORT" ./scripts/test-rqlited stop
      RQLITE_STOP=$?
    fi
    if [ "$RQLITE_STOP" = "0" ]; then
      # The snapshot dir is `rsnapshots` with rqlite 9 and `wsnapshots` with
      # rqlite 10 (plus its `wal-staging` dir, and `metrics` since 10.11); wipe them all. Missing one leaves
      # the last snapshot on disk, which rqlite replays on restart: it resurrects
      # the very users this reset is meant to clear, so the platform-integrity
      # check then sees ghost users and later suites fail with "Check should be empty".
      rm -rf ./var-pryv/rqlite-data/db.sqlite* ./var-pryv/rqlite-data/raft ./var-pryv/rqlite-data/raft.db \
             ./var-pryv/rqlite-data/rsnapshots ./var-pryv/rqlite-data/wsnapshots ./var-pryv/rqlite-data/wal-staging \
             ./var-pryv/rqlite-data/clean_snapshot ./var-pryv/rqlite-data/metrics ./var-pryv/rqlite-data/rqlited.pid
    fi
    # Something still answering on the port after that is not this checkout's
    # rqlited (another process, a remote host): its keyValue table is reset.
    if [ "$RQLITE_STOP" = "0" ] && ! curl -fs --max-time 2 "http://${RQLITE_HOST}:${RQLITE_PORT}/readyz" > /dev/null 2>&1; then
      echo "rqlite data wiped; rqlited left stopped (\`just test\` starts it again, scripts/test-rqlited start does it by hand)"
    else
      # --max-time guards against an unresponsive rqlited (a hung HTTP API
      # once stalled this recipe for 40 minutes — same failure mode the PG
      # steps above wrap in `timeout`).
      curl -s --max-time 10 -X POST -H 'Content-Type: application/json' "http://${RQLITE_HOST}:${RQLITE_PORT}/db/execute" -d '[["DELETE FROM keyValue"]]' > /dev/null 2>&1 || echo "rqlite not reachable (skipping rqlite reset)"
      echo "rqlite at ${RQLITE_HOST}:${RQLITE_PORT} (remote, or not started by this checkout's storages/engines/rqlite/scripts/start): wiped keyValue only; for a full raft-state reset stop that rqlited, wipe its data dir, restart it"
    fi
    # Stale customAuthStepFn from a prior aborted permissions-seq test (the [P4OM] invalid-fixture test crashes the api-server bin and leaves the file behind, polluting subsequent matrix runs with [api-server fatal] Not a function (string)). Safe to delete unconditionally — committed file is .gitkeep.
    rm -f ./custom-extensions/customAuthStepFn.js
    echo "Test data cleaned: SQLite + per-user dirs + one-time pass markers + attachments/previews + PG (pryv-node-test + pryv-node) + two-core suite (pryv-node-test-2core-a/b/c DBs + var-pryv/users-2core-* dirs) + rqlite + custom-extensions stale fixture"

# Reset per-worker test state for parallel mode. Wipes worker-private
# PG DBs (pryv-node-test-w0..N), per-worker user
# dirs (var-pryv/users-test-w*/), per-worker previews + rqlite data
# dirs, and kills any lingering rqlited PIDs referenced in worker
# pidfiles.
#
# WORKERS default = empty → auto-derive to match `.mocharc.js`
# `defaultParallelJobs`: `MOCHA_JOBS` env if set, else `max(2, cpus-1)`.
# This keeps the cleanup sized for the actual parallel-mode worker count
# on machines with >8 cores.
#
# The dev-host rqlited is left running on purpose; parallel mode workers use
# their own port band (docs/storage-isolation-for-parallel-tests.md).
clean-test-data-parallel WORKERS='':
    #!/usr/bin/env bash
    set -euo pipefail
    WORKERS='{{WORKERS}}'
    if [ -z "$WORKERS" ]; then
      if [ -n "${MOCHA_JOBS:-}" ]; then
        WORKERS=$MOCHA_JOBS
      else
        if command -v nproc >/dev/null 2>&1; then
          N=$(nproc)
        else
          N=$(sysctl -n hw.ncpu 2>/dev/null || echo 4)
        fi
        WORKERS=$(( N > 2 ? N - 1 : 2 ))
      fi
    fi
    # Resolve PG binaries (mirror of `clean-test-data`): prefer the local
    # from-source install at ./bin-ext/postgresql/bin/ (or its previous
    # place ./var-pryv/postgresql-bin/bin/), fall back to system tooling on
    # PATH (Darwin Homebrew / Postgres.app).
    if [ -x ./bin-ext/postgresql/bin/dropdb ]; then
      DROPDB=./bin-ext/postgresql/bin/dropdb
      CREATEDB=./bin-ext/postgresql/bin/createdb
    elif [ -x ./var-pryv/postgresql-bin/bin/dropdb ]; then
      DROPDB=./var-pryv/postgresql-bin/bin/dropdb
      CREATEDB=./var-pryv/postgresql-bin/bin/createdb
    else
      DROPDB=$(command -v dropdb || true)
      CREATEDB=$(command -v createdb || true)
    fi
    # PG host/port as in `clean-test-data`: env override, then the test
    # config file (parallel checkouts run PG on offset ports), then default.
    # A hardcoded port here dropped another checkout's worker databases.
    TCFG=./config/test-config.yml
    PG_HOST_CFG=$(awk '/[[:space:]]postgresql:/{f=1} f&&/host:/{print $2; exit}' "$TCFG" 2>/dev/null)
    PG_PORT_CFG=$(awk '/[[:space:]]postgresql:/{f=1} f&&/port:/{print $2; exit}' "$TCFG" 2>/dev/null)
    PG_HOST="${storages__engines__postgresql__host:-${PG_HOST_CFG:-127.0.0.1}}"
    PG_PORT="${storages__engines__postgresql__port:-${PG_PORT_CFG:-5432}}"
    # Parallelize the per-worker cleanup. Each iteration is independent
    # (different DB name + dir paths), so they can fan out via background
    # jobs + `wait`. Wall time on the dev box dropped from ~13s to ~3s
    # for 8 workers.
    cleanup_worker () {
      local i=$1
      local DB="pryv-node-test-w$i"
      local USR="./var-pryv/users-test-w$i"
      local PRV="./var-pryv/previews-test-w$i"
      local RQD="./var-pryv/rqlite-data-w$i"
      local CEX="./var-pryv/custom-extensions-w$i"
      local PID="$RQD/rqlited.pid"
      if [ -f "$PID" ]; then
        kill "$(cat "$PID")" 2>/dev/null || true
        sleep 0.2
        kill -KILL "$(cat "$PID")" 2>/dev/null || true
        rm -f "$PID"
      fi
      if [ -n "$DROPDB" ] && [ -n "$CREATEDB" ]; then
        "$DROPDB" -h "$PG_HOST" -p "$PG_PORT" -U pryv --if-exists "$DB" 2>/dev/null || true
        "$CREATEDB" -h "$PG_HOST" -p "$PG_PORT" -U pryv "$DB" 2>/dev/null || true
      fi
      rm -rf "$USR" "$PRV" "$RQD" "$CEX"
    }
    for i in $(seq 0 $(( WORKERS - 1 ))); do
      cleanup_worker "$i" &
    done
    wait
    # Sweep any rqlited processes pointing at the worker data dirs but
    # missing/stale pidfiles (covers SIGKILL'd or crashed workers).
    # Scoped to THIS checkout's path so a parallel checkout's workers survive.
    pkill -f "rqlited.*$(pwd)/var-pryv/rqlite-data-w" 2>/dev/null || true
    echo "Parallel worker test data cleaned (workers 0..$(( WORKERS - 1 )))"

# Cleanup users data in `var-pryv/`
clean-data:
    rm -rf ./var-pryv/users/*

# Run security assessment and output to `security-assessment`
security-assessment:
    rm -rf ./security-assessment/
    mkdir -p ./security-assessment/source-code
    cp -rv justfile ./components package* README.md test scripts build .eslintrc.yml .mocharc.js LICENSE CHANGELOG.md ./security-assessment/source-code/
    cp -rv coverage ./security-assessment/
    npm audit --json > ./security-assessment/npm-audit-result.json

# Run OWASP ZAP, writing output to `security-assessment` (requires OWASP ZAP app)
security-assessment-owasp:
    echo "make sure to start api-server with: just start api-server"
    /Applications/OWASP\ ZAP.app/Contents/Java/zap.sh  -quickurl http://127.0.0.1:3000 -quickout /tmp/owasp-zap-automated-scan.html
    cp /tmp/owasp-zap-automated-scan.html ./security-assessment/

# Run Grype audit, writing output to `security-assessment` (requires Grype and local Docker containers)
security-assessment-grype:
    mkdir -p ./security-assessment/
    grype local/pryvio/open-pryv.io:test  -o template -t build/grype-html.tmpl > ./security-assessment/grype.html

# –––––––––––––----------------------------------------------------------------
# Misc. utils
# –––––––––––––----------------------------------------------------------------

# Re-vendor both copies of the published event-types catalogue (the test
# fixture and the runtime seed), then check them. What `lint-event-types` tells
# you to run when it reports drift. Run the suites afterwards.
update-event-types:
    scripts/update-event-types

# Former name of `update-event-types`, kept so existing notes still work.
update-event-types-fixture: update-event-types

# Run source licensing tool (see 'licensing' folder for details)
license:
    source-licenser --config-file .licenser.yml ./

# Set version on all 'package.json' (root’s and components’)
version version:
    npm version --no-git-tag-version --workspaces --include-workspace-root {{version}}

# –––––––––––––----------------------------------------------------------------
# TypeScript — incremental migration to TS+ESM, currently CJS-emit
# –––––––––––––----------------------------------------------------------------

# Run the TypeScript compiler in check-only mode (no emit)
typecheck:
    tsc --noEmit -p tsconfig.json

# Report TS type coverage (share of expressions with a non-any type).
# Baseline 81.77% (2026-06-11, post interface-IO typing); --at-least guards against regressions.
type-coverage:
    npx type-coverage -p tsconfig.json --at-least 81
