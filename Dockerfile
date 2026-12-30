# Base image digest-pinned for reproducibility + supply-chain integrity.
# The tag is a moving one (Docker Hub republishes it on every Node patch); the
# digest freezes the exact image. Re-pin deliberately (quarterly or on a
# security bump): docker buildx imagetools inspect node:24.<minor>.<patch>-trixie-slim
# (or the registry manifest API) → update the sha256
# below + re-baseline (build with --no-cache locally: the apt upgrade layer is
# otherwise reused from an earlier build).
# Debian 13 (trixie) slim: Debian 12 (bookworm) left its remaining critical /
# high OS-package advisories unfixed (Grype on the 2.0.0-rc.53 image: 2
# critical, 72 high, none fixable), while trixie receives the fixes, which the
# `apt-get upgrade` below applies. Slim still apt-installs the build deps the
# native modules need below.
# Node 24.19.0 to 24.21.x abort the process when better-sqlite3 statements are
# garbage-collected (nodejs/node#65446); the 24.22.1 runtime does not, whichever
# headers the addons were built against. Never pin a 24.x below 24.24.0: the
# Node security release of 2026-12-07 (HTTP/2 file handle use after free, TLS
# renegotiation and IPv6 server identity checks, public PEM parsing) is fixed
# from 24.24.0 on.
# Pinned: node:24.24.0-trixie-slim.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6

WORKDIR /app

# Debian security updates on top of the pinned base (the Node pin above keeps
# the base image itself from moving), then the build deps for the native
# modules (better-sqlite3, sharp) and curl for the rqlite download; all three
# are purged again below. The openssl command stays: the cluster CA holder
# creates the CA and signs node certificates with it, and a joining core
# creates its node key and certificate request with it. Installed by name so
# the autoremove below keeps it whatever the base image or the build tools
# brought in.
RUN apt-get update && \
    apt-get upgrade -y && \
    apt-get install -y python3 build-essential curl openssl && \
    rm -rf /var/lib/apt/lists/*

# rqlite — mandatory (rqlite is the only platform engine in v2).
# master.js spawns rqlited directly; the binary must be inside the image.
# Installed under /app/bin-ext/ (NOT /app/var-pryv/) so operators can bind-mount
# /app/var-pryv/rqlite-data without shadowing the baked-in binary.
# The release tarball is integrity-checked (sha256) before extraction, so a
# tampered or MITM-able download fails the build instead of landing silently.
# Update both checksums when bumping RQLITE_VERSION (they are per-arch):
#   curl -fsSL <url> | sha256sum
ARG RQLITE_VERSION=10.11.1
ARG RQLITE_SHA256_amd64=5a6c6c7a8c7ad4cc11760cf6597497421ddd03fa2f8499162df2482af71e22a2
ARG RQLITE_SHA256_arm64=83ddc20b2c8ee95035ac97f6782fa524d8171cc67ece564d2b1e862c40fa0ce6
RUN ARCH=$(dpkg --print-architecture) && \
    case "$ARCH" in \
      amd64) RQLITE_SHA256="$RQLITE_SHA256_amd64" ;; \
      arm64) RQLITE_SHA256="$RQLITE_SHA256_arm64" ;; \
      *) echo "unsupported architecture for rqlite: $ARCH" >&2; exit 1 ;; \
    esac && \
    curl -fsSL -o /tmp/rqlite.tar.gz \
      "https://github.com/rqlite/rqlite/releases/download/v${RQLITE_VERSION}/rqlite-v${RQLITE_VERSION}-linux-${ARCH}.tar.gz" && \
    echo "${RQLITE_SHA256}  /tmp/rqlite.tar.gz" | sha256sum -c - && \
    mkdir -p /app/bin-ext /app/var-pryv/rqlite-data && \
    chown node:node /app/var-pryv /app/var-pryv/rqlite-data && \
    tar xzf /tmp/rqlite.tar.gz -C /tmp --strip-components=1 && \
    cp /tmp/rqlited /app/bin-ext/ && \
    chmod +x /app/bin-ext/rqlited && \
    rm -rf /tmp/rqlite*

# Declare /app/var-pryv/rqlite-data as a volume — the one and only path docker
# operators need to persist for PlatformDB state. /app/data is the conventional
# user data root (storages.engines.sqlite.path etc. in the operator's override),
# but its layout is deployment-specific so we leave it to the operator to mount
# explicitly.
VOLUME ["/app/var-pryv/rqlite-data"]

# Copy all source (workspaces need component package.json files for install)
COPY . .

# Install with workspaces (links components/* and storages into node_modules)
# --ignore-scripts avoids backloop.dev postinstall cert fetch failing in Docker;
# npm rebuild re-compiles all native addons (better-sqlite3, unix-dgram, etc.).
# --foreground-scripts runs those builds one at a time (and shows their output):
# in parallel, two node-gyp builds copy the Node headers into the same cache
# directory file by file, and a compile can read a half-written header (seen
# once on a tag build: unix-dgram failed with a libuv callback type mismatch).
RUN npm install --omit=dev --ignore-scripts && \
    npm rebuild --foreground-scripts

# Clean up build deps. npm (and npx) are needed only for the install above:
# the server never runs them, and the copy bundled with the Node base image
# carries its own dependencies (tar, undici, ...) with their own advisories.
RUN apt-get -y --purge autoremove python3 build-essential curl && \
    apt-get autoremove -y && apt-get clean && \
    rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm

ENV NODE_ENV=production

# libuv's thread pool (default 4 threads per process) runs the password hashes
# (bcrypt), file system calls (attachments, uploads, SQLite files), DNS lookups
# (webhook targets) and compression. With 4 threads, a burst of logins keeps
# them all busy and every attachment read or webhook call waits behind it.
# 16 leaves threads for the other work; each idle thread costs little memory.
# Override with `-e UV_THREADPOOL_SIZE=<n>` (Node caps it at 1024).
ENV UV_THREADPOOL_SIZE=16

# Self-referential image tag — baked at build time, read at runtime by the
# install wizard so the generated run-pryv.sh / check-config.sh launchers
# default their PRYV_IMAGE to the same tag the container was pulled from.
# CI passes `--build-arg IMAGE_TAG=${{ github.ref_name }}` on tag pushes;
# local `docker build .` falls back to `dev` (a tag that doesn't exist on
# Docker Hub, so a wizard run from a local build surfaces the
# misconfiguration cleanly when the operator runs ./run-pryv.sh and docker
# can't pull it).
ARG IMAGE_TAG=dev
ENV PRYV_IMAGE_TAG=${IMAGE_TAG}

# Stamp the runtime version file from the released tag. `service/info.version`,
# the `API-Version` response header and `meta.apiVersion` all read `.api-version`
# (via components/middleware project_version); the committed file tracks the
# dev line, so without this a released image reports that dev value forever.
# Release builds pass the git tag as IMAGE_TAG and overwrite the file with it
# (leading `v` stripped, no trailing newline to match the checked-in format).
# Local/dev builds keep IMAGE_TAG=dev and leave the checked-in `.api-version`
# untouched, so a git checkout still advertises its honest dev-line value.
RUN if [ "${IMAGE_TAG}" != "dev" ]; then \
      printf '%s' "${IMAGE_TAG#v}" > /app/.api-version; \
    fi

# 3000: API. 4000: HFS (multi-worker). 3001: previews. 443: native HTTPS
# (when http.ssl.* set). 80: ACME HTTP-01 (DNS-01 is the default).
# 53/udp + 53/tcp: embedded DNS (when dns.active; RFC 7766 makes TCP
# mandatory). EXPOSE is informational only: Dokku and similar PaaS use it to
# know which container ports may be published.
EXPOSE 80 443 3000 3001 4000 53/udp 53/tcp

# The server runs as the image's unprivileged `node` user (uid/gid 1000). The
# image itself stays on root (no USER directive) because the entrypoint first
# hands the data directories to `node` (volumes from earlier images were
# written by root), then drops to `node` with only CAP_NET_BIND_SERVICE, via
# util-linux `setpriv`. The writable directories of a mount-less container are
# prepared here so a fresh container has nothing to change.
RUN command -v setpriv && \
    mkdir -p /app/data /etc/pryv/tls /var/lib/pryv && \
    chown -R node:node /app/data /app/var-pryv /etc/pryv/tls /var/lib/pryv

# Entry-point dispatcher: no args → normal master.js boot (as `node`);
# `init <path>` → interactive config wizard; `check-config <path>` → validate
# existing config; anything else → exec passthrough.
ENTRYPOINT ["./scripts/docker-entrypoint.sh"]
CMD []
