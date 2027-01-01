# Security Audit Report: open-pryv.io

**Report revision:** 52 (2027-01-01), covering releases 2.0.0-rc.40 to 2.0.0-rc.115.
**Refresh:** this report is revised with every release that carries a security fix, once that
release is deployed on the platforms the maintainers operate (section 7 has the procedure and the
revision table).
**Audience:** operators running open-pryv.io, implementers building on its API, and auditors
evaluating it.
**Reporting a vulnerability:** see [SECURITY.md](SECURITY.md); please do not open a public issue
for a vulnerability.

This report describes a code-level security review of open-pryv.io carried out by its maintainers,
what it found, what was changed, and what operators need to do. It is a first-party audit: the
people who reviewed the code also maintain it. It is not a certification and does not replace an
independent assessment.

**Publication rule.** A defect with practical impact is described here only once its fix is
released **and** deployed on the platforms the maintainers operate (pryv.me included). Until then,
the release's `CHANGELOG-v2.md` entry carries the operator instructions in neutral wording, and this
report describes the fix at a later revision. Methodology, scope, the surface inventory and the
areas where no defect was found are published without delay. At this revision every finding counted
in section 1 is fixed, released and deployed, so none is withheld under this rule; section 5 says
what remains open.

---

## 1. Summary

**What was audited.** The open-pryv.io server source code: the API server (HTTP, batch calls and
socket.io), the high-frequency series and previews servers, the embedded DNS server, the
registration, administration and multi-core planes, the storage engines, and the operator tools
shipped in the Docker image.

**When.** June to October 2026. The work started in June 2026 with the attack-surface inventory and
ran in full from 7 to 14 October 2026, release by release. A follow-up review of the consent (CMC)
plugin, of delegation and of access teardown, made in October 2026 alongside the work on group
accounts in consent, added the findings fixed in 2.0.0-rc.52 and rc.53, and a further review of
how stream ids are compared by the access guards, together with the server's calls to consent
counterparties, added those fixed in 2.0.0-rc.56, and a review of the OAuth2 consent and session
lifecycle and of event history reads, made in October 2026 alongside work on OAuth2 extensions,
added those fixed in 2.0.0-rc.64, and a review of the permissions that consents and app accesses
can carry on account fields, of the consent retry path and of deletion listings, made in October
2026, added those fixed in 2.0.0-rc.65, and a review of access aliases and username changes, and
of how consent grants and refreshed OAuth2 sessions combine permissions, made in October 2026,
added those fixed in 2.0.0-rc.66, and a review of the OAuth2 consent flow, made in October 2026
alongside the work on OAuth2 clients registered by the operator, added the lower-severity fixes of
2.0.0-rc.68, and a review of the OAuth2 refresh chain and of pseudonymous access aliases, made in
October and November 2026 alongside the work on token introspection, revocation and pseudonymous
OAuth2 subjects, added those fixed in 2.0.0-rc.69, and a review of OAuth2 client authentication,
of what an OAuth2 session may create and of the authorization request's audience, made in November
2026 alongside the work on client key sets, grant state and resource indicators, added those fixed
in 2.0.0-rc.70, and a review of the suspension and lifecycle of OAuth2 clients, made in November
2026 alongside the work on the vetting status of clients registered by the operator, added those
fixed in 2.0.0-rc.71, and a review of backup restore on multi-core platforms, of the mails sent to
an account's stored address and of the background work of an account being erased, made in November
2026, added those fixed in 2.0.0-rc.72, and a follow-up review of email uniqueness in cleartext PII
mode and of backup restore, made in November 2026, added the one fixed in 2.0.0-rc.73, and a
review of the OAuth2 client revoke, made in November 2026 alongside the work on client metadata
documents, added the one fixed in 2.0.0-rc.74, and a review of how the SQLite storage engine builds
its queries and matches stream ids, made in November 2026 alongside the planned move of that engine
to bound values, added those fixed in 2.0.0-rc.85, and the independent review of the fix of a
consent issue reported through the public issue tracker, made in November 2026, added the one fixed
in 2.0.0-rc.90, and a review of the administrator routes' handling of delegate tokens and of
delegate token renewal, made in December 2026, added the one fixed in 2.0.0-rc.95, and an
investigation of the cross-account messaging revoke path, a review of the storage engines' SQL
building and a review of the OAuth review routes, made in December 2026, added the three fixed in
2.0.0-rc.96, and a dependency advisory published on 2026-12-01 and a review of the consent check on
access requests, made in December 2026, added the two fixed in 2.0.0-rc.97, and a review of account
delegation (chains of delegates and the credentials delegation keeps), made in December 2026, added
the four fixed in 2.0.0-rc.98, and a review of how the consent handshake establishes a
counterparty's identity, and of the limits of delegation invites and of controlled-account
creation, made in December 2026, added the seven fixed in 2.0.0-rc.99, and a review of the
platform configuration keys that hold the sign-in pages and the portal's address, and a review of
how consent and delegation methods name an access once it has been updated, and a check of the
methods' documentation against the code and the review of its fixes, made in December 2026,
added the six fixed in 2.0.0-rc.100, and a check of the documentation of the account delegation,
consent, OAuth2, platform and other components against the code, with the reviews of its fixes,
made in December 2026, added the four fixed in 2.0.0-rc.102, and a check of the documentation of the
command-line tools against the code, with the review of its fixes, made in December 2026, added the
two fixed in 2.0.0-rc.103, and a review of how an administrator session records a second factor, made in
December 2026 alongside the work on the sign-in policy settings, added the one fixed in 2.0.0-rc.104, and the
independent review of a fix to how scoped notifications follow stream changes, made in December 2026, added the
one fixed in 2.0.0-rc.105, and a review of the plugins' internal streams, made in December 2026 alongside the
work on one rule for those streams on every read and write path, added the one fixed in 2.0.0-rc.110, and the work
on starting a core while the platform store does not answer, and a write of a core's setting on a platform the
maintainers operate, left without its platform-trail record, both in December 2026, added the two fixed in
2.0.0-rc.113, and a review of the identifiers a caller can compute in the consent plugin, made in December 2026,
added the one fixed in 2.0.0-rc.115; they were
fixed under the same rules (tests that fail without the fix, independent
review before merge).

**How.** A staged, read-first code review (section 2): inventory, then focused review stages, each
candidate finding re-examined by a second reviewer whose task was to refute it, then fixes with
tests on both storage engines and an independent review before every merge.

**Outcome.** The review recorded findings rated from Low to Critical, plus about 150 lower-severity
observations triaged at the end (section 4.2). Every finding has a released fix, and every fix is
deployed on the platforms the maintainers operate.

The review and its follow-ups recorded 109 findings, each rated and described individually in
section 4 and counted below; the further lower-severity fixes listed under each release, and the
items reported through the public issue tracker or privately, are described but not counted:

| Severity | Fixed | Open | Accepted |
|---|---|---|---|
| Critical | 6 | 0 | 0 |
| High | 31 | 0 | 0 |
| Medium | 55 | 0 | 0 |
| Low | 17 | 0 | 0 |
| **Total** | **109** | **0** | **0** |

Five of the fixed findings have a second, longer-term step planned for a later major version
(section 5); the second steps of two others shipped: the 2.0.0-rc.51 backup finding in
2.0.0-rc.86, the 2.0.0-rc.43 join bundle finding in 2.0.0-rc.114.

**Severity scale.** *Critical*: account takeover, data of another account, or a server-side file or
process compromised, by a caller with little or no privilege. *High*: the same class with a
significant precondition, or an unauthenticated loss of availability. *Medium*: a bounded
disclosure, an integrity or erasure gap, or a loss of availability that needs a valid credential.
*Low*: hardening with a narrow or theoretical impact. Several findings only apply to some
configurations; each is rated at the highest severity it reaches in a supported configuration, and
its applicability is stated with it.

**Releases carrying the fixes.**

| Release | Date | Findings fixed (by severity) | Deployed on the maintainers' platforms |
|---|---|---|---|
| 2.0.0-rc.40 | 2026-10-07 | 2 Critical, 3 High | yes (2026-10-07) |
| 2.0.0-rc.41 | 2026-10-07 | 2 Critical, 3 High, 2 Medium | yes (2026-10-07) |
| 2.0.0-rc.42 | 2026-10-07 | none (not an audit release) | yes (with rc.43) |
| 2.0.0-rc.43 | 2026-10-07 | 2 High, 8 Medium | yes (2026-10-07) |
| 2.0.0-rc.44 | 2026-10-08 | 2 High, 5 Medium | yes (2026-10-08) |
| 2.0.0-rc.45 | 2026-10-09 | completion steps of earlier findings, lower-severity fixes | yes (2026-10-14) |
| 2.0.0-rc.46 | 2026-10-10 | 2 Critical, 2 High | yes (2026-10-14) |
| 2.0.0-rc.47 | 2026-10-10 | 6 High, 5 Medium | yes (2026-10-14) |
| 2.0.0-rc.48 | 2026-10-11 | 1 Low | yes (2026-10-14) |
| 2.0.0-rc.49 | 2026-10-12 | 1 Medium, lower-severity fixes | yes (2026-10-14) |
| 2.0.0-rc.50 | 2026-10-13 | lower-severity fixes | yes (2026-10-14) |
| 2.0.0-rc.51 | 2026-10-13 | 1 High, lower-severity fixes | yes (2026-10-14) |
| 2.0.0-rc.52 | 2026-10-14 | 1 High, 2 Medium, lower-severity fixes | yes (2026-10-15) |
| 2.0.0-rc.53 | 2026-10-15 | completion steps of earlier findings, lower-severity fixes | yes (2026-10-15) |
| 2.0.0-rc.54 | 2026-10-15 | none (not an audit release) | yes (with rc.56) |
| 2.0.0-rc.55 | 2026-10-15 | lower-severity fixes | yes (with rc.56) |
| 2.0.0-rc.56 | 2026-10-16 | 2 High, lower-severity fixes | yes (2026-10-16 to 2026-10-23) |
| 2.0.0-rc.57 | 2026-10-23 | runtime update, not an audit finding: Node.js 24.22.1 for the Node.js security release of 2026-10-21 (Brotli decoder out-of-bounds write reachable through outbound HTTP response decoding; TLS hostname-check bypasses); operator action: pull the new image, or upgrade Node.js to 24.22.1 and run `npm rebuild` on a native install | yes (2026-10-23) |
| 2.0.0-rc.58 | 2026-10-26 | dependency updates, not audit findings: `body-parser` 1.20.9 (GHSA-27r3-jxmh-p828, denial of service through trailing bytes after a compressed request body), `multer` 2.5.0 (GHSA-q7qp-rjg7-q26m, denial of service through a pending upload filter), `undici` 6.29.1 (GHSA-4qv8-2p9j-2685, GHSA-xjj6-f33q-929c, denial of service), `fast-uri` 3.1.9 (moderate URI parsing advisories); operator action: pull the new image, or `npm install` on a native install | yes (2026-10-26) |
| 2.0.0-rc.59 | 2026-10-26 | dependency update, not an audit finding: `nodemailer` 10.2.1 (GHSA-8c8m-p3m8-cjg8, GHSA-m943-m63m-w62w, GHSA-85x2-q946-cp5h, moderate: address-parser flaws that could turn display text into a recipient); operator action: pull the new image, or `npm install` on a native install | yes (2026-10-26) |
| 2.0.0-rc.63 | 2026-10-28 | dependency updates, not audit findings: `node-forge` 1.4.2 (GHSA-86w9-cpqp-85rv, high: RSA PKCS#1 v1.5 signature verification; no patched release existed before 1.4.2), `qs` 6.16.1 (GHSA-6pq8-jhm2-2vcw, moderate: denial of service in `qs.stringify` with `arrayFormat: 'comma'`, a function the server does not call at runtime); operator action: pull the new image, or `npm install` on a native install | yes (2026-10-28) |
| 2.0.0-rc.64 | 2026-10-29 | 2 Medium | yes (2026-10-29) |
| 2.0.0-rc.65 | 2026-10-29 | 3 Medium, lower-severity fixes | yes (2026-10-29) |
| 2.0.0-rc.66 | 2026-10-30 | 3 Medium, lower-severity fixes, completion step of an earlier finding | yes (2026-10-30) |
| 2.0.0-rc.67 | 2026-10-30 | none (not an audit release: the 2.0.0-rc.66 server, with the Docker image that release lacked) | yes (with rc.68) |
| 2.0.0-rc.68 | 2026-10-30 | lower-severity fixes, completion steps of earlier findings | yes (2026-10-30) |
| 2.0.0-rc.69 | 2026-11-02 | 2 Medium, lower-severity fixes; dependency update, not an audit finding: `follow-redirects` 1.16.2 (GHSA-mrwp-f3q8-3g9p, high: a custom credential header could follow a cross-origin redirect; reached through the ACME certificate client); operator action: set the two new per-core state keys (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-02) |
| 2.0.0-rc.70 | 2026-11-02 | 2 Medium, lower-severity fixes, completion step of an earlier finding (the state keys are required; the admin-key fallback is removed); operator action: set both state keys where their feature is on, allow `accessCreation` on the registry OAuth2 clients whose sessions create accesses, webhooks or CMC capability requests, give a distinct `kid` to every key of a multi-key inline client key set (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-02) |
| 2.0.0-rc.71 | 2026-11-03 | 1 Low, lower-severity fixes, completion step of an earlier hardening (a client's suspension reaches the data API); operator action: set `oauth.logoHosts` before upgrading where registry OAuth2 clients have logos, approve vetted client changes with `update --approve`, run `purge-grants` after a revoke (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-03) |
| 2.0.0-rc.72 | 2026-11-04 | 2 Medium, 1 Low, lower-severity fixes; operator action: run `bin/reconcile-user-cores.js --emails` on each core where accounts were restored with `--user` by an earlier release, look for leftover records with the queries of that release (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-04) |
| 2.0.0-rc.73 | 2026-11-05 | 1 Medium, lower-severity fixes; operator action: on a platform run with `platform.piiMode: cleartext`, run `bin/reconcile-user-cores.js --emails --dry-run` on each core and resolve the pairs of accounts it lists (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-05) |
| 2.0.0-rc.74 | 2026-11-06 | 1 Low, lower-severity fixes; operator action: none beyond the upgrade for the fixes; keep the host that runs `bin/oauth-client.js` and the cores NTP-synced; before turning on `oauth.clientMetadataDocuments`, read `docs/oauth2.md` (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-06) |
| 2.0.0-rc.75 | 2026-11-06 | lower-severity fixes; operator action: on a platform with several cores, upgrade every core before adding per-user audience entries to OAuth2 clients, and each core before the adapter sidecar next to it reads the addressed-account headers; route adapter paths through the core where per-user addresses are wanted (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-07) |
| 2.0.0-rc.76 | 2026-11-08 | no finding (new surface: address aliases); dependency update, not an audit finding: `html-to-text` 10 under `email-templates`, which drops `deepmerge` 4.3.1 (GHSA-gcqx-w48m-w2h4, low: prototype poisoning in `mergeObject()`); operator action: right after the upgrade, run `bin/reconcile-user-cores.js --address-alias-shape` on each core and look at any account it lists (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-08) |
| 2.0.0-rc.77 | 2026-11-09 | no finding (new opt-in surface: a per-user OAuth2 issuer, off by default); lower-severity fix: a streamed call the client cut short was audited as a success; operator action: none beyond the upgrade; before turning `oauth.perUserIssuer` on, read `docs/oauth2.md` (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-09) |
| 2.0.0-rc.78 | 2026-11-09 | lower-severity fixes: public email lookups were not limited per client address; a single-use consent link could be accepted by two people writing at once; operator action: a client that tests many addresses in a burst must throttle or handle the `429` (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-11) |
| 2.0.0-rc.79 | 2026-11-11 | no finding (changed limit: the group-account member access budgets); lower-severity fix: a failed member access request held its patient's in-flight lock for a minute; operator action: where `cmc.memberAccess.ratePerMinute` was tuned to be strict, set `mintBurst` too (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-11) |
| 2.0.0-rc.80 | 2026-11-11 | none (not an audit release) | yes (2026-11-11) |
| 2.0.0-rc.81 | 2026-11-11 | none (not an audit release) | yes (2026-11-11) |
| 2.0.0-rc.82 | 2026-11-12 | no finding; default change: `oauth.audienceBoundSessions` is `true`; operator action: set it to `false` explicitly on a core whose resource servers do not exchange yet (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-12) |
| 2.0.0-rc.83 | 2026-11-12 | none (not an audit release) | yes (2026-11-12) |
| 2.0.0-rc.84 | 2026-11-13 | none (not an audit release); lower-severity fixes: the `integrity` of an updated access verifies on the form the API returns (stored hashes recomputed once at upgrade, no operator action beyond the migration run at boot), history snapshots of an access no longer carry its internal call counters | yes (2026-11-13) |
| 2.0.0-rc.85 | 2026-11-17 | 1 High, 2 Medium (SQLite storage engine), lower-severity fixes; operator action: none beyond the upgrade for the fixes; before upgrading a SQLite core, look for access permissions on lower-cased `:_audit:action-` ids and for stream ids holding whitespace or equal to `..` (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-17) |
| 2.0.0-rc.86 | 2026-11-17 | no new finding; completion steps of earlier findings (every file of a backup run authenticated and runs signed, planned in section 5 since the first revision; cache invalidation between the processes of a core), lower-severity fixes (among them a `custom.dataStores` entry named after a built-in store, which came within reach of `*` permissions); operator action: a backup written by this release restores with this release or later, keep the backup directory for the backup only, sign backups taken with a recipient public key (`--signing-key`, `--signing-pubkey`); on a multi-core platform a new core joins with a bootstrap bundle only on this release or later; a `custom.dataStores` entry named `local`, `account` or `_audit` is no longer loaded without `override: true` (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-17) |
| 2.0.0-rc.87 | 2026-11-18 | no new finding; two items of the limits work planned in section 5 since the first revision (a time limit on the PostgreSQL work of API requests, on by default; a bound on the password checks running at once in each API worker), lower-severity fix reported through the public issue tracker (the session of a composed OAuth2 re-consent holds the request only); operator action: behind a PostgreSQL connection pooler, let it pass the two new connection parameters or set both keys to `0` and the limits on the database role, leave 2 more connections per pool in `max_connections`; clients handle the new `429` and `503` answers of password checks (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-18) |
| 2.0.0-rc.88 | 2026-11-25 | runtime update, not an audit finding: Node.js 24.22.3 for the Node.js security release of 2026-11-10 (seven high-severity fixes, among them disclosure of process memory to an HTTP peer and an uncaught exception a remote client can trigger in a TLS server, so a core that terminates TLS itself, the default, was directly exposed), with Debian's fixed glibc in the image; the CI actions are pinned to commits; no finding (new: a consent offer can require a verified email address); operator action: pull the new image, or upgrade Node.js to 24.22.3 and run `npm rebuild` on a native install | yes (2026-11-25) |
| 2.0.0-rc.89 | 2026-11-26 | none (not an audit release: the erasure ledger, a durable record of each erased account, and a restore that refuses an account erased after its backup was taken); operator action: set the same `accountErasure.ledger.retentionDays` on every core, at least as long as the longest backup retention; scripts that check the exit code of `bin/backup.js --restore` handle the new codes `3` and `4` (see `CHANGELOG-v2.md`), pull the new image, or `npm install` on a native install | yes (with rc.90) |
| 2.0.0-rc.90 | 2026-11-26 | 1 High, lower-severity fixes (two rated Medium and not counted: a second consent accept on the same scope left the first working; platform writes lost during a leader change), completion steps of earlier findings, and most of the limits and token work planned in section 5 since the first revision (per-account, per-access and per-connection limits; cached routing lookups with a DNS response rate limit; a floor on chosen tokens; keyed store hashes; signed webhook calls; the authenticated at-rest envelope written; feature permission names a closed set); dependency update, not an audit finding: rqlite 10.7.5 (GHSA-f4f3-px5g-gm4x, GHSA-j62w-8865-2h7x, `x/net` 0.63.0); operator action: every core of a platform on 2.0.0-rc.86 or later before deploying this release on any of them, and every process of a core on this release together; deploy an auth page that takes 10-symbol registration codes first; a production core refuses the published development admin key and files-read secret (run `bin/check-config.js` before); upgrade the rqlite followers first and the leader last, native installs replace `bin-ext/rqlited`; audit filters that list methods one by one add the new record names; clients handle the new `429`, `400` and `503` answers (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-26) |
| 2.0.0-rc.91 | 2026-11-27 | no new finding; new administration surface, reviewed before merge (platform setup with a one-time code, administrator sessions with step-up and roles on every `/system` route, an origin rule on `/system`, an opt-in break-glass scope for the admin key) and OAuth2 client validation levels; hardening: a fresh install keeps registration closed until its setup is finished, MFA confirmation and sign-in sessions are checked by kind, storage engines' interface versions are checked at boot; lower-severity fixes (the reference nginx sample's OAuth2 locations missed other spellings of the routes; the audit trail kept under `audit.onUserDelete: keep` records deletions and restores, keeps no username and is no longer removed by a restore; `bin/migrate-platform.js` copies every platform row; a mail switch that is not a boolean is refused); operator action: replace a `services.email.enabled` object with the flat `services.email.send...` switches before upgrading (the core refuses to start otherwise; `bin/check-config.js` reports it); an existing platform is recorded as set up at its first boot, with nothing to do; update a copy of `docs/nginx-ingress-sample.conf`; update or remove engine folders under `storages/engines/` that this release does not ship; audit filters that list methods one by one add `account.deleted` and `account.restored`; scripts that parse `bin/oauth-client.js list` handle two more columns (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-27) |
| 2.0.0-rc.92 | 2026-11-28 | no new counted finding; two fixes rated Medium and not counted (the event write methods ignored the read-hiding rule of stream permissions, reported privately by an implementer, advisory GHSA-8h6c-499p-m7mv; a restore on the PostgreSQL audit engine wrote a backup's audit records under the account ids stored in the backup); the hashed token storage planned in section 5 since the first revision (access tokens and personal session ids stored as a keyed hash and an encrypted copy, the stored access `integrity` sealed, audit records of access writes without the integrity hash, no token kept for deleted accesses, pending deletion notices sealed); new administration surface, reviewed before merge (six administrator roles with grant scopes, a per-core local policy, the platform trail of administration acts, platform-wide configuration in the platform store with a per-core lockdown, OAuth2 app review over HTTP, public portal settings); lower-severity fixes (a restore into a running core left its caches stale; audit filters `include: ['all']` with an `exclude` selected nothing; PostgreSQL migrations run one at a time, and a starting process no longer breaks a concurrent index build; hosted-site proxies no longer pass a redirect off the upstream); port 80 bound only for the http-01 challenge; operator action: nothing to configure for the token storage; with `migrations.autoRunOnStart: false` run `node bin/migrate.js up` before starting; before rolling back to an earlier image run `node bin/access-tokens.js unprotect --yes` with this image and the core stopped; changing `auth.accessTokensKey` (or `auth.adminAccessKey` while it is unset) needs `bin/access-tokens.js rekey`; a core that never ran `bin/hfs-author-scrub.js` runs it with this image before the first start; treat earlier dumps and `bin/backup.js` output as credential stores; rename duplicate zone or hosting keys in `hostings`; check hosted sites whose `proxy:` upstream redirects elsewhere; on a large PostgreSQL database allow for the index builds of the first start (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-28) |
| 2.0.0-rc.93 | 2026-11-30 | no new counted finding; one fix rated Medium and not counted (telemetry sends followed HTTP redirects with the backend's credential headers, which could relay them past the endpoint policy); hardening of the platform trail and administrator sessions (request logs no longer name the account an administrator reads or searches for; `bin/admin.js` refuses an act whose platform-trail record it cannot write; a trail search by account name also needs `users:read`; refused administrator session requests make no platform write); new administration surface, reviewed before merge (administrator-session routes for invitation tokens, observability settings and DNS records, an ACME challenge name refused before the second factor is asked for); lower-severity hardening (the consent plugin's accesses adapter never writes a token, id or integrity through its update path; the private-host check of the event types download made on the connection's own address); operator action: run `bin/admin.js` as the server's user (`docker exec -u node` in the image); search the platform trail by account id where a local policy withholds `users:read`; give a telemetry endpoint that redirects its final address; set the endpoint in the files of a core whose files set OTLP headers without one before setting an endpoint through the new route (see that release below), pull the new image, or `npm install` on a native install | yes (2026-11-30) |
| 2.0.0-rc.94 | 2026-12-01 | no new counted finding; the credentials listed in section 5 as still in clear sealed at rest (the peer credentials of consent relationships, moved out of the access's `clientData` into a server-only property bound to its access; the consent retry queue), with webhook signing secrets and the credentials of delegation records; expired shared secrets scrubbed, and event reads no longer return a pending shared secret's payload nor accept a content condition that could test it; new opt-in surface (OAuth applications registered by developers, off unless `oauth.clientRegistration.mode: delegated`); lower-severity hardening (the error log of administration routes no longer names an account that does not exist; the optional requester name, logo and purpose of access requests shown as self-declared, logos only from `access:logoHosts`; mail subjects in plain text); dependency updates, not audit findings: `engine.io` 6.6.13 (GHSA-v775-f652-7rv6, high, runtime: the socket.io server) and `cross-spawn` 7.1.2 (GHSA-ghv9-86vm-4v8m, critical, Windows only, no runtime exposure: development tools and an e-mail preview module the server turns off); operator action: run `node bin/access-tokens.js seal-records` once after the upgrade, then check `status`; before rolling back to an earlier image run `node bin/access-tokens.js unprotect --yes` with this image; roll back, or change the token key, while the consent retry queue is quiet; an app that read a peer token from `clientData.cmc` takes it from the accept in its `:_cmc:inbox`; a backup taken by this release does not restore on an earlier one (see that release below), pull the new image, or `npm install` on a native install | yes (2026-12-01) |
| 2.0.0-rc.95 | 2026-12-01 | 1 High (a delegate token was accepted as the account's own sign-in by the administrator routes); lower-severity fixes (a renewed delegate token was unusable, rated Medium and not counted, availability only; a role could be granted to an id that is no account, rated Low and not counted); new rule: an account that has a delegate is not used for administration, and an account holding an administrator role takes no delegate; operator action: an administrator account that has a delegate detaches it, or cancels the pending request, before its next administrator session; revoke any role grant listed as not an account of this core that no core holds (`node bin/admin.js roles list`); on a multi-core platform, use the platform portal 0.3.1 (the default entry of this release) or send role grants to the account's home core (see that release below), pull the new image, or `npm install` on a native install | yes (2026-12-01) |
| 2.0.0-rc.96 | 2026-12-01 | 1 Medium (a refused relationship revoke was carried out by the retry loop), 2 Low (PostgreSQL restore: item keys of a backup file reached the SQL text; an administrator could review its own account's OAuth applications); hardening (delegation failure answers without their internal detail, account erasure by an administrator with strict guards, platform trail reads recorded, no `username` in administration error logs, hosted-site `forwardQuery`); operator action: check past revokes in the retry records (see that release below), check a PostgreSQL core where an untrusted backup was restored, on a multi-core platform use the platform portal 0.4.0 (the default entry of this release), add `forwardQuery: false` to the portal's hosted site by hand, pull the new image, or `npm install` on a native install | yes (2026-12-01) |
| 2.0.0-rc.97 | 2026-12-02 | 1 High (dependency `ws`: unbounded automatic pong replies could exhaust the server's memory, reachable without credential through the socket.io endpoint), 1 Low (the consent check on an access request read a cached copy of the access); hardening (`node-forge` 1.4.4, not reachable; managed user storage, off by default; auto-deletion sweep strict guards; legacy invitation cap; step-up refusals recorded); operator action: pull the new image, or `npm install` on a native install | yes (2026-12-02) |
| 2.0.0-rc.98 | 2026-12-03 | 1 Medium (a delegate of a delegate obtained an owner-equivalent token of the first account), 3 Low (a delegate could read the credential that removes its own record of a delegation; the controlled account could obtain its delegate's token by signing in with the delegate's app id; with delegation off, a client could write a delegation marker on its own accesses); new administration surface, reviewed before release (the DNS zone in the platform store, permission `dns:zone` with a recent second factor, lockdown `permissions.refused`, DNS tool writes recorded in the platform trail); hardening (embedded DNS EDNS(0) with every UDP answer above 512 octets rate limited, team members and their delegates kept out of the OAuth review of their group's applications, managed store root listing); dependency update, not an audit finding: `fast-xml-parser` removed from the tree (GHSA-7cfw-w2rf-f3jc, moderate); operator action: before upgrading a core that runs the embedded DNS without `dns.records.root.ns`, check the NS names the registrar delegates to; on a multi-core platform the delegation rule holds once every core runs this release; end any token obtained through a chain of delegates (see that release below); a release earlier than this one refuses to start with `admin.lockdown.permissions`; pull the new image, or `npm install` on a native install | yes (2026-12-03) |
| 2.0.0-rc.99 | 2026-12-04 | 1 High (a consent counterparty's identity was not bound to the host it was reached at), 4 Medium (pending delegation invites could hide an account's delegations; controlled-account creation bypassed the invitation-token rule of registration; counterparties whose identities collide after slugging shared streams; controlled-account creation stored an unproved e-mail address), 2 Low (a consent counterparty could edit a group member's chat reply on the group's copy; an account language reached the mail-service URL path); new administration surface, reviewed before release (rolling worker restart, configuration history and revert, `config:security`, secret fingerprints); new: per-group chat attribution (`memberAttribution`), an opt-in retention and an export of the platform trail, a short e-mail verification code; lower-severity fix: whole-core backups now carry the runtime DNS records; operator action: pin in `cmc.trustedPeers` any peer platform whose service information is not at `/reg/service/info` or `reg.<host>`; issue again consent invites minted by an earlier release that are refused at accept; on a platform where registration needs an invitation token, give one to integrations that create controlled accounts or set `delegation.accountCreation.followRegistrationPolicy: false`; with Let's Encrypt on, check `letsEncrypt.atRestKey` against the secret rule; set the verification mail templates again to print the code; pull the new image, or check out the tag on a native install (no dependency change) | yes (2026-12-04) |
| 2.0.0-rc.100 | 2026-12-04 | 2 High (mail templates could send a one-time secret to another host, rated Medium-High; a consent could not be withdrawn with the access id the API returns after an update), 3 Medium (accesses made through a consent grant kept the reach a scope update withdrew; an external-id lookup could run outside its per-address budget; notification scopes could match records of the plugin-internal streams, rated Low-Medium), 1 Low (an access's history returned URL credentials stamped by another account); new administration surface, reviewed before release (the sign-in pages, allow-lists and the portal's address in the platform store, owner-only, with a lockout guard); new: size limits on stored fields, on by default, and optional account quotas, a closed list of consent counterparty platforms (`cmc.allowedPeerHosts`), `bin/admin.js limits report` and `cmc audit-peers`, operator tools that remove credentials left in stored records; lower-severity fixes (a failed account creation gave its invitation token back, one change of an account's primary e-mail at a time, usernames on their own host, route names reserved); operator action: before upgrading, run `node bin/admin.js limits report` of this release on each core and raise a limit where stored items are larger; list the hosts your mail templates link to in `services.email.templateLinkHosts`, then run `node bin/mail.js templates validate`; upgrade every core; tell apps to send again the consent withdrawals that failed with `cmc-revoke-counterparty-access-not-found`; update or revoke group memberships narrowed with an earlier release; custom storage engines implement the new interface versions; pull the new image, or check out the tag on a native install (no dependency change) | yes (2026-12-04) |
| 2.0.0-rc.101 | 2026-12-08 | no counted finding; lower-severity fixes (an accept retried by the consent retry loop could open a second relationship on a single-use invite link; a socket.io subscription to access changes was told of the account's other accesses once its scopes were resolved again; multi-core answers and redirects could point back to the core itself or to an empty address; a registration in forced external-id mode could create an unlinked account); new administration surface, reviewed before release (the data policy settings in the platform store, owner-only); the operator tool for legacy collector records reaches every field of a record and the copies that accesses hold in their client data; operator action: platforms that ran the legacy collector rewrite of 2.0.0-rc.100 run it again, then take a new full backup and restart the workers; with the `gitops` lockdown profile, copy it again; pull the new image, or check out the tag and run `npm install` on a native install (dependency update: `pg` 8.22.0) | yes (2026-12-08) |
| 2.0.0-rc.102 | 2026-12-09 | 1 High (delegation records could be forged through `events.update`), 3 Medium (relationship accesses could write consent decisions, and an invite's app scope could be chosen by its writer or its accepter; OAuth2 `client_credentials` access tokens could not be revoked; child accesses of an access holding forced streams could read outside those streams); lower-severity fixes (consent steps run again by the retry loop checked against their writer; a DPoP-bound refresh token presented without its key no longer spent; invitation rows replicated to every core without the plain username in hashed mode; more credential forms masked in logs; a cancelled delegation request no longer leaves the delegate's token); hardening: forwarding headers from a trusted proxy read from their last entry; operator action: list the delegation records written before this release with the query of its notes and review them with the account owners; run `bin/access-scope-audit.js` on each core and recreate or update the children it lists; in hashed mode, once every core runs this release, run `bin/platform-pii-migrate.js up` once; behind a chain of proxies that append to `X-Forwarded-Host` / `X-Forwarded-Proto`, have the edge proxy overwrite them (see that release below); pull the new image, or check out the tag on a native install (no dependency change) | yes (2026-12-09) |
| 2.0.0-rc.103 | 2026-12-09 | 1 Medium (`bin/observability.js set-header` copied a core's local telemetry headers into the cluster-wide store), 1 Low (the install wizard printed the secrets it generated in a scripted run); lower-severity fixes (a `--user` given without its value no longer runs a command-line tool on every account; the pepper rotation re-keys every platform row of an account; an upload landing during an account erasure leaves no file; a restore checks every account before writing; a run of an encrypted backup decrypted alone stays bound to its run; exact case-sensitive platform store prefix scans; an empty voting rqlite core no longer bootstraps a cluster of its own); new administration surface reviewed before release (mail, Let's Encrypt, OAuth, cross-account messaging, delegation, shared secrets and setup settings in the platform store, owner-only where they decide where secrets go or who is trusted); operator action: on each core whose files set telemetry headers, run `bin/observability.js show` and clear and rotate a flagged header not meant to be shared; rotate the secrets of an installation set up by a scripted wizard run whose log is kept; one PostgreSQL migration at the first start (with `migrations.autoRunOnStart: false`, run `node bin/migrate.js up` before starting this release); pull the new image, or check out the tag on a native install (no dependency change) | yes (2026-12-09) |
| 2.0.0-rc.104 | 2026-12-10 | 1 Low (a password-only sign-in could inherit the second factor of an earlier sign-in); lower-severity fixes and hardening (the OAuth2 token exchange decides on the leader's record of a resource server that was ever revoked and checks a secret not yet replicated against it, and successful client-secret checks are remembered per worker for a bounded time; the erasure of an account created by a delegate and rolled back or undone is recorded in the erasure ledger, so a restore no longer brings it back unasked; removing an account's second factor ends its administrator sessions; a configuration placeholder is reported with its value only); new administration surface reviewed before release (the sign-in policy in the platform store, a core's own value a minimum; an operator command that revokes one access); operator action: none for the finding; write the sign-in policy keys only once every core runs this release, and copy the `gitops` lockdown profile of this release again where it is used; pull the new image, or check out the tag on a native install (no migration, no dependency change) | yes (2026-12-10) |
| 2.0.0-rc.105 | 2026-12-11 | 1 High (a stream query whose `any` part resolved to no stream kept its unchecked `all` entries: `events.get`, socket.io and webhook scopes); security hotfix of 2.0.0-rc.104 (stored webhook scopes resolved again at start); operator action: review the `events.get` audit records and the start log lines its release notes name; pull the new image, or check out the tag on a native install (no migration, no dependency change) | yes (2026-12-11) |
| 2.0.0-rc.106 | 2026-12-11 | no counted finding; includes the 2.0.0-rc.105 fix; new surface reviewed before release (account suspension before erasure, opt-in; the hostings hierarchy in the platform store and a core's availability to new accounts); opt-in hardening of access requests (poll proof, decide proof, check of the posted `apiEndpoint`); `bin/bootstrap.js revoke-token` no longer undoes a core that joined; scoped notification fixes (functional); dependency update (`css-what` 8.1.0); operator action: where mail templates are in the platform store, `bin/mail.js templates set` for the suspension templates; write `hostings` only once every core runs this release, and copy the `gitops` lockdown profile of this release again where it is used; pull the new image, or check out the tag and run `npm install` on a native install (no migration, one dependency changed) | yes (2026-12-11) |
| 2.0.0-rc.107 | 2026-12-13 | no counted finding; a delegation relationship is bound to the delegate account (completion of the 2.0.0-rc.47 teardown: the delegate checked through the relationship's own credential, its credentials removed when it is gone, the cross-core teardown retried); new administration surface reviewed before release (values of one core in the platform store); mail types missing from the platform store sent from the shipped templates (stalled automatic deletions resume); functional fixes (storage figures notified, paged event reads with a stream filter on PostgreSQL); operator action: once every core runs this release, `bin/admin.js delegation audit-delegates` on each core, then with `--apply`; copy the `gitops` lockdown profile of this release again where it is used; pull the new image, or check out the tag (no migration, no dependency change) | yes (2026-12-13) |
| 2.0.0-rc.108 | 2026-12-16 | no counted finding; the audit chain on by default (each stored audit record linked to the one before it by a hash, `bin/audit-chain.js verify`, optional signed checkpoints and an anchor copy); the root of the keys kept at rest separated from the admin key (`auth.keyRoot`, hardening; a core whose key root differs from the platform's refuses to start); new administration surface reviewed before release (hosted sites and adapter routes as platform rows, the platform configuration boot cache, keys read before the store answers, account limits in the platform store); functional fixes (joining a core on a platform without DNS, audit chain reads on PostgreSQL, platform trail retention on SQLite, `access-info` ids); operator action: upgrade every process of a core together; make `auth.adminAccessKey` the same on every core before upgrading, then set `auth.keyRoot` to its value and rotate the admin key; copy the `gitops` lockdown profile of this release again where it is used; before a rollback to an earlier release set `audit.platformTrail.retentionDays` to null; pull the new image, or check out the tag (no migration, no dependency change) | yes (2026-12-16) |
| 2.0.0-rc.109 | 2026-12-17 | no counted finding; new administration surface reviewed before release (credentials in the platform store, sealed and never answered: the mail transport of a core and the provider of the second factor by SMS, under `auth.keyRoot` or a new per-core `core.secretsKey`, with a leak check on a running core); the boot cache keyed from the key root (hardening); an opt-in retention of the accounts' audit trails; hardening of the audit restore and of the restart of a joining core; dependency update (`semver`); operator action: give each core its own `core.secretsKey` before writing its secrets; keep the file lines of a credential set in the store until no core can be rolled back; verify the audit chain with the public keys of the checkpoints; copy the `gitops` lockdown profile of this release again where it is used; pull the new image, or check out the tag and run `npm install` (no migration, one dependency changed) | yes (2026-12-17) |
| 2.0.0-rc.110 | 2026-12-21 | 1 Medium (account delegation records readable through a granted permission); one rule keeps the plugins' internal streams out of every read and write (hardening); new administration surface reviewed before release (a core's third-party sign-in providers in the platform store, sealed with their issuer; the telemetry headers bound to their endpoint, with an owner-only write route; tools to seal the stored secrets again under a new key); `bin/keys.js` and a key root check in the command-line tools (hardening); the change of the key root prepared (`auth.keyRootPrevious`, read only; pinned keys carried by the bootstrap bundle, version 7) (hardening); `auth.keyRoot` mandatory from 2.0.0-rc.112 announced; the OAuth `launch` parameter and the bound of group-account member mints reviewed with no defect found; operator action: set `auth.keyRoot` on every core before 2.0.0-rc.112; enter the telemetry headers again once every core runs this release; pull the new image, or check out the tag and run `npm install` (no migration, no dependency changed) | yes (2026-12-21) |
| 2.0.0-rc.111 | 2026-12-22 | no counted finding; a declared change of the key root (`bin/keys.js change-root`; stored tokens, platform secrets and telemetry credentials re-sealed under the new root) (hardening); platform secret and telemetry header writes refused during a declared change unless forced; new administration surface reviewed before release (the OpenID Connect signing keys as one sealed platform row rotated by the core, no route taking a private key; the options of the OAuth extension in the platform store); the exchange of a shared access, client credentials bound to one account and relationship reach (off by default) reviewed with no defect found; dependency update (`parse5`); operator action: none unless changing the root (INSTALL.md "Changing the key root") or moving file signing keys into the store (`signing-keys adopt`); set `auth.keyRoot` on every core before 2.0.0-rc.112; pull the new image, or check out the tag and run `npm install` (no migration) | yes (2026-12-22) |
| 2.0.0-rc.112 | 2026-12-23 | no new counted finding; seven fixes of 2.0.0-rc.111 from an implementer's review, reported privately and not counted (three rated Medium, one Low to Medium, three Low: relationship reach, the exchange of a shared access, clients bound to one account); `auth.keyRoot` mandatory; the TOTP secrets moved to a key of their own without loss, and a start refused on a changed TOTP key without its former value (hardening); a shared access limited at use time to its managing access (opt-in); dependency update (`axios`), six `domutils` advisories accepted (mail templates only); operator action: set `auth.keyRoot` on every core before upgrading, bind every account-bound registry client (`bin/oauth-client.js bind`) before upgrading, change neither the TOTP key nor the root in the restart that brings this release; pull the new image, or check out the tag and run `npm install` (no migration) | yes (2026-12-23) |
| 2.0.0-rc.113 | 2026-12-27 | 2 counted (1 Medium: a server process that had never read the revoked OAuth clients accepted the tokens of a revoked or suspended client; 1 Low: `bin/platform-config.js` wrote rows without their platform-trail record when run as another OS user); a core restarted while the platform store does not answer may start on its signed boot cache (only with the mark of a checked start of the same release and unchanged key settings; key root checked once the store answers, stop on a mismatch; OAuth sessions and DPoP-bound accesses refused meanwhile), not counted; access usage counters count each call of a batch once; `--config` checked by the server and every `bin/` tool; operator action: run `bin/platform-config.js` as the server's user (`docker exec --user node` in the image); one start with the platform store up on this release before a core can start on its boot cache; pull the new image, or check out the tag and run `npm install` (no migration) | yes (2026-12-28) |
| 2.0.0-rc.114 | 2026-12-29 | no new counted finding; the join by certificate request with short-lived node certificates renewed by each core and `remove-core` (completes the 2.0.0-rc.43 Medium on join bundles; hardening, new administration surface reviewed before release: `POST /system/admin/cores/join` and `/cores/cert`); a supported rotation of the Let's Encrypt at-rest key (hardening); dependency update (rqlite 10.11.1); runtime update, not an audit finding: Node.js 24.24.0 for the Node.js security release of 2026-12-07 (four high-severity fixes in 24.22.3: an HTTP/2 file handle released during an in-flight read, the TLS `authorized` state kept across a renegotiation, bracketed IPv6 server identities, a prompt when parsing a public PEM key); node-forge 1.5.0 (a high advisory of `forge.http` the core does not use); a new method `cmc.reachId` (one 404 for every refusal, no access created) and the PostgreSQL stream filter changes (performance), not findings; operator action: on a multi-core platform upgrade the CA holder first and hand its CA directory to the server's user, a new core joins with a version 8 bundle on this release or later; rqlite one core at a time, leader last; pull the new image, or check out the tag and run `npm install` (no migration); on a native install upgrade Node.js to 24.24.0 and run `npm rebuild` | yes (2026-12-30) |
| 2.0.0-rc.115 | 2026-12-31 | 1 Low: an access without read on a CMC scope could tell whether the account had a relationship with a given person on that scope (derived ids answered 403 or a duplicate-name refusal instead of not found); dependency update `ws` 8.23.4 (a denial of service through crafted WebSocket frames, reachable without credential through socket.io) and `js-yaml` 4.3.3 (not reachable); input holding a lone UTF-16 surrogate or a NUL refused with 400 (hardening); an opt-in retention of event deletion records (data-retention control); `new-core` refuses a platform store without the values a joining core boots with (operability); ACME account deactivation and certificate revocation after a key exposure, CAA account pins, key fingerprints on decoded bytes (tooling, hardening); PostgreSQL content indexes (performance); operator action: none beyond the upgrade for the counted fix; update promptly (`ws`); deployments that declare `storages.contentIndexes` rebuild their indexes once at start (remove the declaration before going back); clients of the CMC status codes and access names: the BREAKING notes of `CHANGELOG-v2.md`; pull the new image, or check out the tag and run `npm install` (no migration) | yes (2027-01-01) |

Each release contains the previous ones: upgrading to the latest release applies every fix. The
upgrade notes of each release still apply (read them in `CHANGELOG-v2.md` for every release you
skip).

---

## 2. Scope and method

### 2.1 In scope

- **Server code** of the `open-pryv.io` repository: the API server (REST routes, batch calls,
  socket.io), the business layer (authentication, sessions, MFA, registration, accesses and
  permissions, webhooks, account deletion, e-mail verification, password reset, multi-core
  bootstrap), the high-frequency (HF) series server, the previews server, attachments, the
  embedded DNS server, the mail component, OAuth2 and third-party sign-in, account delegation,
  consent and cross-account messaging, shared secrets, the audit trail, caches and their
  invalidation, and the storage engines (PostgreSQL, SQLite, filesystem, S3, InfluxDB, and the
  rqlite platform database).
- **Operator entry points**: the command-line tools under `bin/`, configuration loading and boot
  validation, the Docker image and its entrypoint.
- **Trust boundaries**: every kind of caller (section 3.1) and every path that creates or widens an
  access.

### 2.2 Method

The review ran in stages, each a set of parallel, read-only reviews of one theme:

1. **Inventory**: every listening socket, route, API method, inter-process and inter-core channel,
   operator tool and file path built from input, plus a trust model of every kind of caller and
   every path that creates or widens an access.
2. **Authentication and authorization**: tokens and sessions, access scoping, MFA, registration and
   the administration plane, multi-core join and core-to-core calls.
3. **Input handling**: file paths, query parsers, JSON bodies and headers, SQL construction, DNS
   message parsing.
4. **Cryptography and secret handling**: primitives and their use, secrets reaching logs, error
   answers or other clients.
5. **State**: caches and invalidation, account deletion and erasure semantics, account (system)
   streams.
6. **Limits and rate limiting**: resource bounds, per-account and per-address budgets.
7. **Triage** of every remaining lower-severity observation, with a decision per item.

Verification and fixing followed fixed rules:

- **Refutation before recording.** Each candidate finding was handed to a separate reviewer whose
  task was to disprove it by reading the full code path. Only findings that survived were
  recorded; several were refuted or narrowed this way (section 4.1). Some were also confirmed by
  execution against a local server.
- **Severity-driven handling.** Critical and High findings were fixed immediately, in dedicated
  releases; Medium findings in the following releases; lower-severity items through the final
  triage.
- **Tests that assert the refusal.** Every fix ships with tests that fail without it, and the
  pre-merge review checked that each new security test asserts the refusal itself (not only a
  success path).
- **Both storage engines.** The full test suites run on PostgreSQL and on SQLite before each
  merge; several findings were specific to one engine.
- **Independent review before merge.** Each release was reviewed before merging by a second
  reviewer working independently from the implementer (a different review model), and the
  must-fix items of that review were applied before release.
- **Neutral public wording.** Release notes describe the change and the operator steps without
  detailing the defect before the fix is deployed.

### 2.3 Out of scope

- Third-party dependencies and their advisories (supply-chain scanning is a separate effort; see
  section 5 for the container image).
- Deployment hosts, their operating systems, firewalls and reverse proxies.
- Client applications and libraries (web apps, the JavaScript library), except where a server
  change needed a compatibility check.
- Load and denial-of-service testing: resource limits were reviewed in code, not measured under
  load.
- Third-party plugins and custom data stores.

---

## 3. Surface inventory

A summary of what the inventory covered. The full tables are internal working documents.

### 3.1 Callers (trust model)

Anonymous callers; personal accesses (a login session); MFA-pending sessions; app accesses; shared
accesses; delegated accesses acting for another account (since 2.0.0-rc.98 a delegate token does not
act as a delegate of a further account); consent and cross-account messaging
accesses (since 2.0.0-rc.99 a counterparty is accepted only on the endpoint its own platform gives
it; since 2.0.0-rc.100 `cmc.allowedPeerHosts` can limit counterparties to listed
platforms); capability URLs and bearer keys that are not accesses (access-request poll keys,
attachment read tokens, shared-secret keys, e-mail and password-reset links); OAuth2 clients and
tokens; the admin key holder; administrators holding an administrator session, and the holder of a
platform's one-time setup code (since 2.0.0-rc.91; since 2.0.0-rc.92 an administrator's role
applies at its grant's scope, under each core's local policy); another core of the same platform; the master
process and its workers; the operator's custom authentication step; and the caller id carried for
attribution.

### 3.2 Network surfaces

| Surface | Exposure |
|---|---|
| API server: REST routes per account (events, streams, accesses, account, profile, MFA, webhooks, shared secrets, delegations, consent), batch calls, socket.io | public, access token |
| Registration and access requests (`/reg/*`, `/users`, `/access/*`) | public, partly unauthenticated |
| Administration (`/system/*`, `/reg/admin/*`, `/reg/records`, account deletion with the admin key) | admin key; on `/system/*`, since 2.0.0-rc.91, also an administrator session holding the route's permission, and a call carrying a foreign `Origin` without the admin key is refused; since 2.0.0-rc.92 a core's `admin.lockdown` can make writes read-only for every caller, and since 2.0.0-rc.98 refuse the acts of a listed permission (`admin.lockdown.permissions.refused`, today `dns:zone`); since 2.0.0-rc.99 a core's workers can be replaced one at a time through `/system/admin/core/restart-workers` (`cores:write`, a recent second factor), and writing an owner-only configuration key needs `config:security`; since 2.0.0-rc.100 the sign-in pages, allow-lists and the portal's address are such keys, and the templates of the mails that carry a one-time secret are written only by `config:security` holders with a recent second factor; since 2.0.0-rc.101 the data policy settings that decide what is kept or deleted, the limit on username changes and access tracking are such keys too, and the retention of the erasure records can only be lengthened from the store |
| Platform setup (`/system/setup/*`, the built-in setup page `GET /system/setup/`, since 2.0.0-rc.91) | public; the setup steps need the one-time setup code while setup is pending, and the page answers `404` once setup is done |
| Administration portal settings (`GET /system/portal/settings`, since 2.0.0-rc.92) | public, nothing secret; a call with an `Origin` follows the `/system` origin rule |
| OAuth2 authorization server and third-party sign-in callbacks | public; the current validation of the apps an account granted (`POST /oauth2/clients/validation`, since 2.0.0-rc.92) needs the account's personal token |
| HF series server (series reads and writes, batch) | public, access token |
| Previews server and attachment downloads | public, access token or read token |
| Hosted sites and proxy sites | public |
| Embedded DNS (UDP and TCP; EDNS(0) since 2.0.0-rc.98): since 2.0.0-rc.98 the bare domain's records (A, AAAA, TXT, MX, CAA, NS, SOA) and MX and CAA of other names can be held in the platform store, the bare domain written only with `dns:zone` | public when enabled |
| ACME HTTP-01 responder | public when Let's Encrypt is enabled (since 2.0.0-rc.92, port 80 is bound only when the challenge is http-01) |
| rqlite platform database: HTTP API (loopback) and Raft (peer cores, mutual TLS) | local / peer cores |
| Adapter routes (`/adapter/<name>/` on every host, since 2.0.0-rc.73, off unless configured): forwarded to a sidecar on the same host; on a per-user host (`<username>.<dns.domain>`, since 2.0.0-rc.75) the core names the addressed account to the sidecar (`X-Adapter-Name`, `X-Adapter-Base`, set by the core only, client-sent copies dropped) and answers `421` for an account of another core | public, authenticated by the sidecar, not by the core (the two headers are an address, not an identity) |
| Address aliases (`<alias>.<dns.domain>`, since 2.0.0-rc.76): names of an account minted by the server at its owner's request (`a-` + 8 letters or digits, at most 10), routed to the account's core and answered by the embedded DNS like a username; an OAuth2 consent at one adopts it for that client's grant | public addresses of the account; minted, listed and deleted with the owner's personal token only |
| Per-user OAuth2 issuer (`oauth.perUserIssuer`, since 2.0.0-rc.77, off unless configured): on an account's own host (`<name>.<dns.domain>`) the OAuth2 issuer is that host; its discovery documents, consent, code, refresh token, id_token and client assertions are bound to it | public, like the configured issuer; only the account the host names consents there |
| OAuth2 client metadata documents (an https URL as `client_id`, since 2.0.0-rc.74, off unless configured): the core fetches the document, and the key set it names, from the client's host | public: any party can present such a client to the consent screen of the hosts the operator allows |
| Local pub/sub broker for cache invalidation | loopback |
| PostgreSQL, InfluxDB, SQLite files | local |

**Outbound calls:** webhooks, mail (SMTP or a mail service), SMS providers for MFA, core-to-core
calls, reads of a consent counterparty's public service information and of its granted access
(`access-info`) to check its identity (since 2.0.0-rc.99), cluster join acknowledgement, ACME, S3, the observability exporter, and (when turned on)
the OAuth2 client metadata documents and their key sets (https only, no redirect followed,
private addresses refused, size, time and rate bounds).

### 3.3 Operator tools and boot

Server start and cluster join (`bin/master.js`, including `--bootstrap`), cluster administration
(`bin/bootstrap.js`), backup and restore (`bin/backup.js`), install wizard and configuration
helpers (`bin/init.js`, `bin/check-config.js`, `bin/config-to-env.js`), DNS records and mail
templates (`bin/dns-records.js`, `bin/mail.js`), migrations, PII hashing migration and rotation,
OAuth2 clients, observability, breach scope, integrity checks and index reconciliation, and since
2.0.0-rc.91 platform administration (`bin/admin.js`: setup code, claim codes, roles, administrator
sessions, on the platform database directly; since 2.0.0-rc.92 also role grants and the platform
trail), and since 2.0.0-rc.92 platform-wide configuration (`bin/platform-config.js`) and the stored
form of access tokens (`bin/access-tokens.js`: status, re-key, rollback); since 2.0.0-rc.98
`bin/dns-records.js` records each write and removal in the platform trail and refuses a write it
cannot record (since 2.0.0-rc.113 `bin/platform-config.js` too, for the writes it records there).
Since 2.0.0-rc.99 `bin/platform-config.js` also lists and reverts the configuration
history and reports which file lines the store can replace, and `bin/admin.js audit export` writes the
platform trail to a file and `bin/admin.js audit prune` removes its oldest records under the
retention's rules. Since 2.0.0-rc.100 `bin/admin.js limits report` reads what the accounts store
against the size limits, `bin/admin.js cmc audit-peers` lists the consent counterparties that do not
verify, and `bin/cmc-scrub-credentials.js` also removes the tokens of legacy collector records and
those kept in version rows (since 2.0.0-rc.101 in every field of such a record and in the copies that
accesses hold in their client data). The configuration loader, the boot validation, and config-driven code loading were part of the review.
The Docker image and its entrypoint (user, capabilities, owned directories) were reviewed as well.

### 3.4 File paths built from input

Per-account directories (SQLite databases, attachments, audit, HF series files), the previews
cache, upload temporary files, backup trees on write and on restore, cluster join material (bundle,
passphrase file, keys and certificates), configuration files written by tools, and log files.

---

## 4. Results

Section 4.1 lists the areas where the review found no defect, section 4.2 how the lower-severity
observations were handled, and the sections after them the fixed findings, release by release. Each fixed
finding gives its severity and where it applies, what a caller or a mistake could do, what changed,
the release that fixed it, and what operators must do. Operator steps are summarised from the
release notes; `CHANGELOG-v2.md` has the complete text.

### 4.1 Areas reviewed with no defect found

These are the main checks that held, summarised:

- **Access scoping for writes:** moving an event needs contribute rights on every added and removed
  stream; reserved roots (e-mails, shared secrets, consent, delegation) are guarded on create,
  update and delete (for a stream id written with its store prefix, only since 2.0.0-rc.56: see
  that release below); `create-only` never reads; an explicit `none` wins over a parent grant (on
  the update and delete of an event that also sits in a stream the access may write, only since
  2.0.0-rc.92: see that release below).
- **Reads through store-prefixed stream ids** (checked again in the 2.0.0-rc.56 follow-up): query
  stream ids are resolved to their store before the query runs, so the exclusions of internal
  plugin streams and of hidden account fields apply whatever spelling is used; no read path
  around them was found (for an access granted a permission on an internal stream of account
  delegation, only since 2.0.0-rc.110: see that release below).
- **The `*` scope** never reaches the account or audit stores (with a custom data store configured
  under the id of a built-in store, only since 2.0.0-rc.86: see that release below); non-personal
  tokens read only their own audit stream (for deletion records, only since 2.0.0-rc.65: see that
  release below).
- **Access aliases** (checked in the 2.0.0-rc.66 follow-up): an access created with `randomAlias`
  cannot obtain the account's username or former usernames through any account stream of the
  shipped configuration (for a custom account stream named after a server-managed field, only
  since 2.0.0-rc.66: see that release below); since 2.0.0-rc.69 it is used at its alias only, and
  sign-in at an alias gives one answer, so neither confirms the account behind the alias (see that
  release below).
- **Access creation rules:** personal accesses cannot be created through the API; apps create shared
  accesses only; expiry is capped by the creator; tracking fields are set by the server.
- **Token lookup** is scoped to the account named in the path; deleted and history rows are never
  matched; expiry is re-checked on every use, including cache hits; the personal session is checked
  uncached and bound to the account; since 2.0.0-rc.92 a token is looked up by its keyed hash, never
  in clear.
- **DPoP-bound tokens** are enforced at one shared check for every transport and fail closed where
  no proof can be presented.
- **Wrong-core requests** answer `421` without forwarding, so no credential leaves the core.
- **Administration plane:** one gate with a constant-time admin key check in front of every system
  route; system methods are not reachable through batch calls or socket.io. Since 2.0.0-rc.91 the
  same gate accepts an administrator session, checked against the account's role on every request,
  and every `/system` route names the permission it needs (a route without one fails the test
  suite). Since 2.0.0-rc.92 a grant gives its permissions only on the cores its scope covers, a
  grant whose scope names no known place gives nothing, and the platform-wide writes (roles, claim
  codes, setup, platform configuration among them) need a grant at scope `platform`.
- **Registration e-mail challenge and e-mail verification:** hashed codes and tokens, attempt
  budgets, constant-time comparison, expiry, links built from configuration, never from the `Host`
  header.
- **SQL construction:** every PostgreSQL statement is scoped by user id and parameterised (content
  conditions, type wildcards and stream lists included); the SQLite engine quoted and escaped the
  values it inlined, and binds every value since 2.0.0-rc.85 (its stream-id matching was not exact
  until then: see that release below).
- **Query validation:** stream ids in queries refuse quotes, control characters and unknown
  properties; content conditions use a fixed operator set and path grammar.
- **Prototype pollution:** no path was found by which request data (JSON bodies, multipart bodies,
  query strings, socket.io payloads) changes the shared object prototype.
- **Cryptography:** cluster join bundles (AES-256-GCM, scrypt, generated passphrase), join tokens
  (256-bit, stored hashed, one-shot), TOTP (RFC 6238, constant-time, replay guard), PII hashing
  (HMAC-SHA-256 with a dedicated key).
- **Secrets in public answers:** `/service/info` exposes no secret; the audit trail never records
  request bodies; observability telemetry is built from a closed allow-list.
- **Caches:** keys cannot collide across accounts; cached stream trees are handed out as copies.
- **Account deletion** removes the account's base-store rows, attachments, previews and sessions;
  OAuth2 grants of a deleted account are refused.
- **Regular expressions** on client input: none built from client data; repeated patterns are
  bounded.
- **Client address** for per-address budgets honours forwarding headers only from configured
  trusted proxies.
- **DNS:** out-of-zone queries are refused; lookups from the query name are exact-key and
  parameterised; platform names take precedence over usernames.

Candidate findings refuted during verification include: a batch or socket.io call switching the
account context during registration or deletion; an MFA token exposed in a redirect URL (it travels
in the fragment and is scrubbed by the landing app); a personal token issued before the second
factor (never returned before verification, and unguessable).

### 4.2 Lower-severity observations

About 150 lower-severity observations (Low and Info, plus some Medium resource-limit items) were
triaged one by one at the end of the review. Each ended in one of: fixed, tracked as a known
defect, planned work, or accepted. Items accepted as they are, with the reason:

- The embedded DNS answers one message per TCP connection (no pipelining): permitted by RFC 7766;
  clients reconnect.
- Names of consent back-channel accesses are derived from a short hash: a collision can only clash
  on a name, never grant access, and changing the derivation would break existing names.
- A few boot-time settings loaders stop the boot on failure: fail-stop at boot is the intended
  behaviour.

### Fixed in 2.0.0-rc.40 (deployed)

#### Registration accepted server-managed account fields

- **Severity:** Critical (the target's internal account id was needed; no path disclosing it to an
  unauthenticated caller was found).
- **What could happen:** a registration request could carry the internal user id, a password hash
  and initial account events. With another account's internal id, the request could overwrite or
  delete that account's data, depending on the storage engine; the password hash bypassed the
  password rules.
- **What changed:** registration ignores `id`, `passwordHash` and `events`; creating a user whose id
  already exists is refused, and the clean-up after a failed registration only removes what that
  registration created.
- **Operator action:** none.

#### `accesses.update` did not enforce its list of updatable fields

- **Severity:** Critical.
- **What could happen:** an app allowed to manage an access could change fields the schema
  documented as immutable (`type`, `token`, `id`, `createdBy`, `alias`), and so turn an access into
  something it was never granted. Separately, a personal access was accepted with a session that
  belonged to another account.
- **What changed:** only `name`, `deviceName`, `permissions`, `expireAfter`, `expires` and
  `clientData` can be updated; anything else is refused with `403 forbidden` and the access is left
  unchanged. A personal access is valid only with a session of the same account.
- **Operator action:** none.

#### HF series writes recorded the caller's credential as the event author

- **Severity:** High.
- **What could happen:** writing to a high-frequency series stored the request's authorization
  value in the series event's `modifiedBy`, so any access able to read the event could read that
  credential.
- **What changed:** the access id is recorded, like every other write.
- **Operator action:** once per core after upgrading, `node bin/hfs-author-scrub.js --dry-run`, then
  `--revoke` (rewrites the stored values and deletes the accesses concerned), then restart. Event
  history and kept deletions are not rewritten, which is why `--revoke` is needed.

#### Event id validation was not anchored

- **Severity:** High (validation gap; no write outside the account's directory was demonstrated).
- **What could happen:** the store-prefixed event id form accepted trailing characters, so ids
  containing path separators reached the storage layer, where attachment paths are built from the
  id.
- **What changed:** the pattern is anchored; as defence in depth, the filesystem attachment store
  and the previews worker refuse any id that would resolve outside the account's directory.
- **Operator action:** none.

#### Placeholder secrets passed boot validation

- **Severity:** High for an installation that kept the shipped placeholders; not applicable
  otherwise.
- **What could happen:** `config/production-config.yml` carried placeholder values for
  `auth.adminAccessKey` and `auth.filesReadTokenSecret`, and the boot checks did not recognise them,
  so a deployment that did not override them ran with a publicly known admin key.
- **What changed:** 2.0.0-rc.40 refuses to boot with a placeholder secret, in every environment, or
  with a secret shorter than 16 characters in production. 2.0.0-rc.43 removed every
  platform-specific value from the production layer and made `auth.trustedApps` required and
  matched as origins.
- **Operator action:** set long random values of your own (for example `openssl rand -hex 32`);
  `bin/check-config.js` reports the problem. From 2.0.0-rc.43, set `auth.trustedApps`, the reset and
  verification page URLs and `services.email` in your own override if you relied on the production
  layer (see the rc.43 notes).
- **Completed in 2.0.0-rc.90:** a production core also refuses to boot with the admin key and the
  files-read secret of this repository's development and test configurations (see that release
  below).

### Fixed in 2.0.0-rc.41 (deployed)

#### SMS MFA in `single` mode could accept a verification without the code

- **Severity:** Critical where SMS MFA runs in `single` mode; not applicable to TOTP or SMS
  `challenge-verify`. No deployment known to the maintainers was exposed.
- **What could happen:** the pending code was held per API worker, and a verification reaching a
  worker that held no code was accepted without one. Anyone holding an account's password could
  pass its second factor.
- **What changed:** the pending code is shared by the workers and required; a missing or wrong code
  is refused. Side effect: a correct code is no longer refused when the verification reaches another
  worker.
- **Operator action:** none.

#### A delegate could turn the owner's MFA off or replace it

- **Severity:** High (account delegation and MFA are both on by default).
- **What could happen:** a delegated personal access could deactivate or re-enrol the owner's MFA,
  and so lock the owner out of the login that ends the delegation.
- **What changed:** `mfa.activate` and `mfa.deactivate` require a personal token from the account's
  own login (`403 delegation-genuine-login-required` otherwise).
- **Operator action:** none.

#### Access aliases could be chosen by the client and released without an owner check

- **Severity:** High on multi-core platforms, Medium on a single core.
- **What could happen:** `accesses.create` accepted a client-chosen `alias`, and deleting an access
  released its alias without checking that it belonged to the same account. One account could
  remove another account's alias or, on a multi-core platform, its routing entry.
- **What changed:** aliases are set by the server only (an `alias` in `accesses.create` is refused
  with `403`); deleting an access releases an alias only when it is one of the same account's.
- **Operator action:** none.

#### Login sessions were bound to a username, not to an account

- **Severity:** Medium (higher in combination with the previous item).
- **What could happen:** a session left under a username by a former holder of that name could be
  reused for the account that holds the name later.
- **What changed:** sessions record the account they belong to and are reused and accepted only for
  that account. Existing sessions keep working.
- **Operator action:** none.

#### Delegated accesses could read the owner's tokens

- **Severity:** High (where account delegation is used).
- **What could happen:** `accesses.get`, `accesses.getOne`, `accesses.update` and
  `accesses.checkApp` returned the owner's access tokens to a delegated personal access.
- **What changed:** a delegated access sees the tokens of itself and of the accesses it created
  only.
- **Operator action:** none.

#### Account deletion with a personal token over batch or socket.io

- **Severity:** Critical where `user-account.delete` lists `personalToken`; not applicable with the
  default (`adminToken` only). No deployment known to the maintainers was exposed.
- **What could happen:** through a batch call or socket.io, a personal token could delete an
  account other than its own; an access that had failed its checks (logged out, expired) could
  still delete its account.
- **What changed:** a personal token only deletes its own account, whatever the transport, and a
  refused access can no longer delete.
- **Operator action:** none.

### Fixed in 2.0.0-rc.43 (deployed)

#### Platform database HTTP API exposed on multi-core; executable mail templates

- **Severity:** High for a default multi-core installation.
- **What could happen:** on multi-core nodes, the rqlite HTTP API listened on all interfaces with no
  authentication, so a host reaching that port could read and write the platform database. Mail
  templates stored in the platform database were compiled without restriction in the API workers,
  so whoever could write that database could run code there.
- **What changed:** the rqlite HTTP API binds to loopback on every core (an explicit
  `storages.engines.rqlite.httpBindAddr` exposes it, with a boot warning); `promote-core` no longer
  calls a peer's HTTP port; stored mail templates are validated against a safe subset before use.
- **Operator action:** run `node bin/check-config.js` and `node bin/mail.js templates validate`
  before restarting; `storages.engines.rqlite.url` must point at the local loopback; keep the
  rqlite ports firewalled.

- **Completed in 2.0.0-rc.45:** a multi-core node (`core.ip` set) running its own rqlited without
  `storages.engines.rqlite.tls` now refuses to start (it was a boot warning): without TLS, a host
  reaching the Raft port could join or address the cluster. Run `node bin/check-config.js` on every
  core before restarting on rc.45 or later; a single-core dns-active node that set `core.ip` for its
  A record moves it to `dns.publicIp`.
- **Since 2.0.0-rc.100:** the check of a stored template also covers where it places a one-time secret and which
  hosts its links and images name (see that release).

#### Shared accesses created by an app could reach further than the app

- **Severity:** Medium.
- **What could happen:** a shared access created or widened by an app did not inherit the app's
  narrower rules (`none` or `create-only`) on sub-streams, so it could read what its creator could
  not.
- **What changed:** the creator's narrower rules are carried into the access it creates and appear
  in its `permissions`.
- **Operator action:** `node bin/access-scope-audit.js` (read only) reports existing accesses that
  reach further than their creator; narrowing them is the operator's decision.

#### MFA attempt limits could be exceeded with parallel requests

- **Severity:** High where SMS MFA runs (short codes), Medium for TOTP.
- **What could happen:** the attempt limiter checked before verifying and counted after, so parallel
  attempts were not bounded.
- **What changed:** `mfa.verify` and `mfa.confirm` reserve their attempt on the MFA session and on
  the account before the code is checked.
- **Operator action:** none.

#### Cached accesses could outlive their deletion or narrowing

- **Severity:** Medium.
- **What could happen:** cached access data had no lifetime, and invalidation messages could be
  missed, so a deleted or narrowed access could keep working on a worker until eviction or restart.
- **What changed:** cached accesses expire after `caching.accessMaxAgeSeconds` (default 60 s);
  invalidation is followed before reading, kept across stream writes and replayed on reconnection;
  account deletion always broadcasts its invalidation.
- **Operator action:** none.
- **Completed in 2.0.0-rc.86:** the cases where a process could still miss an invalidation, and
  serve the old value until its maximum age, are closed (see 2.0.0-rc.86 below).

#### Single-event reads skipped the exclusions of `events.get`

- **Severity:** Medium.
- **What could happen:** `events.getOne`, attachments, previews and HF series accepted any readable
  stream of the event, so a token could read an individual event it could not list (for example an
  internal record) when it knew its id.
- **What changed:** single-event reads apply the same exclusions as `events.get` (`403` otherwise).
- **Operator action:** none.

#### Stream deletion and event updates bypassed some write checks

- **Severity:** Medium.
- **What could happen:** `events.update` lacked the consent-inbox and internal-stream guards of
  `events.create` (fixed in 2.0.0-rc.43); `streams.delete` needed manage rights on the target only,
  so descendant events could be deleted or merged into a parent without rights on them (fixed in
  2.0.0-rc.44).
- **What changed:** app and shared tokens can no longer update or move events into or out of
  protected streams; deleting a trashed stream needs manage rights on every stream of its subtree,
  and create rights on the parent when merging.
- **Operator action:** none.

#### Cluster join bundles were broader and harder to revoke than documented

- **Severity:** Medium.
- **What could happen:** a join bundle with its passphrase amounts to the admin key plus a cluster
  identity; the documented back-out (`revoke-token`) did not undo a delivered bundle, and a failed
  acknowledgement left the secrets on disk.
- **What changed:** the joiner stages the bundle and moves it into place only after an accepted
  acknowledgement bound to its certificate fingerprint; `new-core` refuses an existing id without
  `--replace`; the documentation states what a bundle is equivalent to and what to do if one may
  have been exposed (`SINGLE-TO-MULTIPLE.md`).
- **Operator action:** treat a bundle and its passphrase as the admin key; follow
  `SINGLE-TO-MULTIPLE.md`, "If a bundle may have been exposed".
- **Completed in 2.0.0-rc.114:** a bundle (version 8) carries neither the admin key nor a node key:
  the joining core generates its own key and joins by a certificate request authenticated by a
  single-use token; the platform secrets come back sealed to that request, and a failed join leaves
  no key and no secret on disk. Node certificates live 30 days and each core renews its own;
  `revoke-token` backs out a bundle not used yet and `remove-core` takes a core out (see
  2.0.0-rc.114 below).

#### Core-to-core calls sent the admin key to unvalidated URLs

- **Severity:** Medium where a core URL used plain HTTP, Low otherwise.
- **What could happen:** core-to-core calls carry the admin key; core URLs were not validated,
  `http:` was accepted, and calls had no timeout or redirect policy.
- **What changed:** core ids and URLs are validated (https origins only, except for development),
  core-to-core calls time out and refuse redirects.
- **Operator action:** none, unless a core URL used `http:` (switch to https).

#### Credentials in logs

- **Severity:** Medium.
- **What could happen:** error logs carried request bodies, including reset tokens, old passwords,
  recovery codes, invitation tokens and e-mail proofs; some token formats escaped the URL masking.
- **What changed:** error logs keep request body keys and a few harmless values, never credential
  values; credential keys are masked wherever they are logged; URL redaction covers current access
  tokens and one-time link tokens.
- **Operator action:** check the retention of logs written by earlier releases (they may hold reset
  tokens or passwords from refused requests).

#### Password reset could be abused and did not end existing access

- **Severity:** Medium.
- **What could happen:** reset requests were not throttled, reset tokens were stored in clear and
  stayed valid after a later reset or password change, and a reset did not revoke existing sessions
  or accesses.
- **What changed:** requests are throttled per account and per client address; tokens are stored
  hashed, single use, one per account; a completed reset revokes every personal session and
  personal access, and a password change revokes the other personal sessions.
- **Operator action:** none (links mailed before the upgrade must be requested again).

#### A test-only registration path was active in production

- **Severity:** Medium on a single core, Low on multi-core.
- **What could happen:** a hard-coded test registration path reserved an e-mail address without
  creating a user and consumed the invitation token used.
- **What changed:** the path is gone and its name is reserved.
- **Operator action:** once per platform, `node bin/platform-backloop-cleanup.js` (report), then
  `--apply`.

#### Admin key comparison and invitation tokens (lower severity)

- **Severity:** Low.
- **What changed:** the admin key is compared in constant time everywhere and read only from the
  `Authorization` header on account deletion; invitation tokens are claimed atomically (one
  registration per token) and given back if the registration fails; the invitation check answers
  errors instead of stopping the worker.
- **Operator action:** none.

### Fixed in 2.0.0-rc.44 (deployed)

#### MFA could be turned off or replaced without a step-up

- **Severity:** Medium.
- **What could happen:** a personal token alone could deactivate MFA or replace the enrolment,
  unlike other credential changes, which ask for the current password.
- **What changed:** `mfa.deactivate`, and `mfa.activate` over an active enrolment, require the
  account password or a code of the current factor; the account address gets an e-mail notice on
  every MFA change. The migration opt-out offered in rc.44 was removed in rc.45.
- **Operator action:** update the account web app at the same time (it sends the step-up); add the
  `mfa-change` mail template for `in-process` mail (see the rc.44 notes).

#### SMS provider requests built from raw client values

- **Severity:** High for providers configured with URL or string templates, Medium otherwise.
- **What could happen:** client values (phone number, extra keys) were inserted unencoded into the
  provider request templates, and the whole verification body was forwarded, so a client could
  alter the request the server sends to the SMS provider.
- **What changed:** SMS enrolment takes an E.164 phone number and only the configured content keys;
  placeholders are substituted once and encoded for where they land.
- **Operator action:** list any extra keys you need in `services.mfa.methods.sms.contentKeys`.

#### SMS codes were weak and sends were unlimited

- **Severity:** Medium where SMS MFA runs.
- **What could happen:** server-generated codes had 4 digits and lived 30 minutes shared between
  sessions; nothing limited the number of SMS sent (cost and toll fraud); a `challenge-verify`
  provider's 2xx answer counted as success whatever it said.
- **What changed:** 6-digit single-use codes valid 300 s and bound to their session; send limits per
  session, per user and per destination; `challenge-verify` success is matched explicitly
  (`endpoints.verify.success`).
- **Operator action:** set `services.mfa.methods.sms.endpoints.verify.success` if your provider
  answers `200` with a body.

#### MFA failed open when a method was switched off

- **Severity:** Medium.
- **What could happen:** an account enrolled in a method that was later disabled in the
  configuration logged in with its password only (for example when moving off the legacy
  `services.mfa.mode`).
- **What changed:** such a login is refused (`403 mfa-method-inactive`);
  `services.mfa.allowLoginWhenMethodInactive: true` restores the old behaviour with warnings.
- **Operator action:** on the legacy `services.mfa.mode`, set
  `services.mfa.methods.sms.active: true` before removing `mode`.

#### MFA session handling (lower severity)

- **Severity:** Low.
- **What changed:** pending MFA sessions are capped per core and have a fixed lifetime; an
  `mfaToken` is only accepted on its own account's path; a login session is refused once the
  enrolment it was opened against was replaced, turned off or recovered; recovery and admin resets
  are recorded in the account's audit trail.
- **Operator action:** none.

#### Webhooks could make the server call internal addresses

- **Severity:** High (any app or shared token could register a webhook).
- **What could happen:** webhook URLs were not restricted, redirects were followed and calls had no
  timeout, so a token could make the server call hosts on its internal network, and the result of
  `webhooks.test` revealed whether they answered.
- **What changed:** http(s) only, no credentials in the URL; the destination is resolved at each
  call and private, loopback, link-local (cloud metadata included) and other reserved ranges are
  refused unless listed in `webhooks.allowedPrivateHosts`; redirects are not followed; calls time
  out; `webhooks.test` answers one uniform error.
- **Operator action:** list webhook receivers on a private network in
  `webhooks.allowedPrivateHosts`.

#### Webhook creation accepted server-managed fields

- **Severity:** Medium.
- **What could happen:** `webhooks.create` accepted fields such as the owning access id, retry
  counts, interval and state, so a webhook could be bound to another access or retry without
  bound.
- **What changed:** `webhooks.create` accepts `url` and `scopes` only; `webhooks.update` accepts
  `state` `active` or `inactive` only.
- **Operator action:** none.

#### SQLite engine kept deleted or replaced files in use

- **Severity:** Medium (SQLite deployments; erasure).
- **What could happen:** a worker kept its handle on a user's SQLite file after another process
  deleted or replaced it (account deletion, restore): erased series points stayed readable on that
  worker, and new points were written into the removed file and lost.
- **What changed:** handles are checked against the file's identity and reopened.
- **Operator action:** none.
- **Completed in 2.0.0-rc.51:** the per-account account file (password hash and account fields),
  not covered by the rc.44 change, now follows its file on disk too (see 2.0.0-rc.51 below).

### Further hardening in 2.0.0-rc.45 (deployed)

- **Webhooks feature permission.** An app or shared access carrying
  `{ feature: 'webhooks', setting: 'forbidden' }` cannot create, update or test webhooks, and every
  access it creates inherits the restriction; meant for tokens handed out publicly. Without the
  entry nothing changes.
- **Webhook listing scoped for shared accesses** (Low-Medium): `webhooks.get` with a shared access
  listed every webhook of the account (URLs and scopes); it now lists the ones that access created.
- **Legacy sign-in cookie removed** (Low-Medium): login set a signed cookie carrying the session
  token that nothing read any more; it is no longer set.
- **Admin pre-registration** (Low): `POST /system/users/validate` now consumes invitation tokens and
  refuses reserved names; reservations are released when the request fails.
- **Failed MFA login** (Low): a login that fails after its MFA session was opened now ends that
  session.
- **Operator action:** run `node bin/check-config.js` before restarting (see the platform database
  item under 2.0.0-rc.43); clients that turn MFA off or replace an enrolment must send the step-up.

### Fixed in 2.0.0-rc.46 (deployed)

#### Attachment parameters were honoured outside the upload routes

- **Severity:** Critical (any token allowed to create events; open registration makes such tokens
  easy to obtain).
- **What could happen:** the attachment parameters that only the multipart upload route should
  produce were also accepted through batch calls and socket.io, so a caller could make the server
  attach a file from its own file system to an event and then read it.
- **What changed:** `events.create` and `events.update` validate their parameters strictly;
  attachments come only from multipart uploads on the REST routes.
- **Operator action:** none for the fix. A read-only check for past use (attachments created through
  batch calls or socket.io) is recommended; any hit is handled case by case (secret rotation,
  access revocation). The maintainers ran this check on the platforms they operate after the
  deploy and found no trace of past use.

#### Malformed DNS messages could stop the embedded DNS server

- **Severity:** Critical where the embedded DNS is enabled; not applicable otherwise.
- **What could happen:** malformed messages could keep the master process busy indefinitely or end
  it, and the server answered messages that were themselves responses.
- **What changed:** stricter request validation, size-limited responses (truncation over UDP),
  bounded TCP connections (`dns.tcpMaxConnections`, default 64), validated stored DNS records.
- **Operator action:** check stored records with `node bin/dns-records.js list` before restarting a
  dns-active core; a record that does not validate is not served and is named in the log.

#### Internal plugin data reachable through a parent stream

- **Severity:** High where an account holds a delegation record (delegation is on by default),
  Medium for consent data.
- **What could happen:** `events.get` on the parent of an internal plugin area returned that hidden
  subtree to any token with broad read rights; a delegation record there carries a control
  credential able to issue a personal token on the controlled account.
- **What changed:** `events.get` never returns events of internal plugin streams, whatever stream
  ids are queried.
- **Operator action:** a read-only check for past reads of these streams is recommended; any hit is
  handled case by case. The maintainers ran this check on the platforms they operate after the
  deploy and found no trace of past use.

#### socket.io calls could end an API worker

- **Severity:** High (availability; any valid token, read-only shared tokens included).
- **What could happen:** a malformed reply argument in a socket.io call raised an error outside the
  handler, which ended the API worker; the master restarted it at once, without limit.
- **What changed:** each call site is guarded; a call whose reply argument is not a function is
  answered without affecting the server.
- **Operator action:** none.

#### SQLite audit erased despite `audit.onUserDelete: keep`

- **Severity:** Low (retention policy not honoured; SQLite audit engine only). Reported publicly in
  open-pryv.io#154.
- **What changed:** the per-user audit is kept on the SQLite audit engine too, as on PostgreSQL.
- **Operator action:** none.

### Fixed in 2.0.0-rc.47 (deployed)

#### Concurrent permission loading on SQLite

- **Severity:** Medium on the SQLite engine (a token could escape its own restrictions), Info on
  PostgreSQL. Confirmed by execution.
- **What could happen:** an access's permission maps were rebuilt in place on a shared cached
  object; with SQLite's synchronous index, two batched socket.io messages could interleave a read
  with the rebuild and see the restrictions missing (for example, write to a read-only stream).
- **What changed:** permissions are loaded once per access and published as a whole.
- **Operator action:** none.

#### OAuth2 signed state could end an API worker

- **Severity:** High (availability; unauthenticated, wherever the OAuth2 routes are enabled).
- **What could happen:** a signed `state` whose signature held a non-ASCII character made the
  comparison throw in a handler without error handling, which ended the worker.
- **What changed:** such a state is refused with `400`; an unexpected failure on an OAuth2 route
  answers `500` instead of leaving the request open. Related hardening: passwords are hashed with a
  fresh salt for every hash (one salt was shared per worker process); a restore refuses a plaintext
  backup when a decryption secret was supplied.
- **Operator action:** none.

#### Access-request poll keys written to logs

- **Severity:** Medium (for log readers and shippers).
- **What could happen:** the poll key of `/reg/access/:key`, which retrieves the delivered token,
  appeared in the request trace and in some error and warning lines.
- **What changed:** the key is masked in the request trace and logged URLs, and named by a short
  digest elsewhere; the request trace no longer prints the Basic-auth user name; `500` answers no
  longer carry the fault's own text (a reference links the answer to the server log line).
- **Operator action:** check the retention of logs written by earlier releases.

#### HF series not fully erased after an alias or a username change

- **Severity:** Medium (erasure; aliases and username changes are on by default).
- **What could happen:** a deletion addressed by an alias erased that alias's series, not the
  canonical ones; series written before a username change stayed under the former name. The next
  holder of the name could reach them. Pending password-reset requests also survived a rename or
  deletion and could reset the next holder's password.
- **What changed:** account deletion erases the series under every name the account holds (current
  username, aliases, former usernames); `events.delete` of a series event erases its points under
  every name; a rename or deletion destroys the pending reset requests of every name.
- **Operator action:** none for the fix. Series that earlier deletions or renames left behind are
  not swept automatically; a read-only check is recommended. The maintainers ran it on the
  platforms they operate at the deploy and found none.

#### Unproved e-mail claims reserved addresses platform-wide

- **Severity:** Medium where e-mail proof is required at registration, Low-Medium otherwise
  (denial, no takeover).
- **What could happen:** an address added but never verified reserved it on the platform with no
  expiry, so an account could block registrations and challenges for addresses it did not own.
  Concurrent updates of the same unique value could both succeed.
- **What changed:** an address is claimed only at verification; with
  `account.emailVerification.requireAtRegistration`, the legacy primary field accepts only a
  verified address; concurrent claims of a unique value are serialised; a failed registration
  releases what it reserved.
- **Operator action:** `node bin/emails-unproved-report.js` (read only) lists pending claims from
  before the upgrade that still hold an address.
- **Since 2.0.0-rc.99:** controlled-account creation follows the same rule (see that release).

#### Credential methods callable inside batch calls and socket.io

- **Severity:** High where no reverse-proxy rate limiting applies, Medium behind the documented
  recipe.
- **What could happen:** `auth.login`, `mfa.recover` and other credential methods could be called
  many times inside one batch call or over socket.io with any token of the account, allowing fast
  password guessing invisible to per-request proxy limits; batch calls had no size limit.
- **What changed:** credential methods are served over their own HTTP routes only; a batch holds at
  most 1000 calls with a bound on total results; failed passwords are delayed per account (never
  locked out) and budgeted per client address across cores.
- **Operator action:** behind a reverse proxy, list it in `http.trustedProxies`, or every client
  shares the proxy's budget.

#### Anonymous access requests could fill the per-core ceiling

- **Severity:** High where no reverse-proxy rate limiting applies, Medium behind the recipe.
- **What could happen:** unauthenticated `POST /reg/access` calls at a low rate could fill the
  per-core ceiling of pending access requests, blocking sign-in through access requests on that
  core.
- **What changed:** live requests per client address are capped (`access.maxLiveRequestsPerIp`,
  default 50), and a request nobody has read expires sooner (`access.unopenedRequestTtl`, default
  600 s).
- **Operator action:** as above, `http.trustedProxies` behind a proxy.

#### One account could fill the MFA session ceiling

- **Severity:** High (availability of MFA sign-in on a core).
- **What could happen:** one MFA-enrolled account could fill the per-core ceiling of pending MFA
  login sessions and block every other MFA sign-in.
- **What changed:** at most `services.mfa.sessions.maxPendingPerUser` (default 5) pending sessions
  per account; a further login ends the oldest.
- **Operator action:** none.

#### socket.io namespaces created before authentication

- **Severity:** High (availability; unauthenticated).
- **What could happen:** a namespace was created for any name before authentication and never
  removed, so worker memory could grow until the worker died.
- **What changed:** only account namespaces of a valid shape are created, before any other work; a
  namespace is released when its last socket leaves; message size is bounded
  (`socketIO.maxMessageBytes`).
- **Operator action:** none.

#### Unbounded `events.get` results on PostgreSQL

- **Severity:** High (availability; any read token).
- **What could happen:** every matching row was loaded before the answer was streamed, and `limit` /
  `skip` were not bounded.
- **What changed:** rows are read through a server-side cursor; `limit` and `skip` must be integers
  from 0 to 100000.
- **Operator action:** none.

#### Further hardening in 2.0.0-rc.47

- An access's excluded streams stay excluded when they are trashed (Medium-Low: such events were
  returned).
- Multipart uploads are bounded (one JSON part, `uploads.maxFiles` files) and their temporary files
  are deleted after each request.
- Deleting an account ends its delegation and consent relationships with other accounts; a saved
  delegation control credential stops issuing tokens once the delegate account is gone.
- `streams.get` refuses undeclared parameters; access tokens named after built-in object properties
  are refused.
- **Accepted design choice:** the per-address failed-password budget fails open when the platform
  database cannot be reached (the per-account delay still applies), so a platform outage does not
  stop sign-in.
- **Operator action:** once after the upgrade, remove the upload temporary files earlier versions
  left in the system temp directory (32-hex names).

### Fixed in 2.0.0-rc.48 (deployed)

#### Server-written events lacked creation and modification fields

- **Severity:** Low.
- **What could happen:** events the server writes itself (consent inbox copies, e-mail and
  delegation records) were stored without `created`, `createdBy`, `modified` and `modifiedBy`:
  clients got `null` in fields documented as always present, `modifiedSince` never returned them,
  and the audit could not attribute them.
- **What changed:** they carry the four fields, with `system` as the author.
- **Operator action:** once per core, `node bin/events-stamp-backfill.js --dry-run`, then without
  `--dry-run`.

### Fixed in 2.0.0-rc.49 (deployed)

#### Backup restore trusted paths from the backup manifest

- **Severity:** Medium (operator tool; matters when backups are stored with a third party).
- **What could happen:** a restore built paths from the manifest's user ids, usernames and
  attachment entries without containment and followed symbolic links, so a tampered backup could
  make the restore write or delete outside its target.
- **What changed:** ids and names must be one safe path segment; per-user paths are contained;
  symbolic links and special files are refused.
- **Operator action:** backups written by the server restore as before; a backup that keeps data
  behind symbolic links, or has unsafe names, is refused (see the rc.49 notes).

#### Lower-severity fixes in 2.0.0-rc.49

The first triage batch (about 35 items), none changing the API contract except where the release
notes say so: JSON answers carry `Cache-Control: no-store` and `Vary: Origin`; a path id always
wins over an `id` query parameter; HF points and query bounds are checked strictly; feature
permissions are compared in `accesses.checkApp`; access deletion records no longer carry the token;
an object merge helper skips prototype keys; attachment read tokens are compared in constant time;
more values are masked in logs; backups, reports and generated env files are written owner-only;
DNS discovery answers only available cores; cache invalidation also runs when an update fails
after its write.

### Lower-severity fixes in 2.0.0-rc.50 (deployed)

The second triage batch (behaviour changes with a release note each): stream queries whose `all`
entry resolves to nothing match nothing (they matched everything in the other clauses); deletion
records go only to accesses that read the whole store; the account root stream cannot be granted
above `read`; account fields written through events follow the field's rules; query-string keys
cannot shadow built-in object properties; the first decision on an access request wins; OAuth2
PKCE values must have the RFC 7636 form; reserved username shapes; webhook and socket.io scopes
follow the stream tree and their access; proxy sites refuse encoded separators; previews bound the
image size and render concurrency; logs mask `Error` objects and more credential names, and log
files are created `0640`; the admin key fingerprint in the boot log is keyed; `md5` and `sha1` are
refused as integrity algorithms; worker restarts back off; the Docker image no longer ships `npm`.
**Operator action:** run the read-only counts listed in the rc.50 notes before deploying (on the
maintainers' platforms every count was zero).

### Fixed in 2.0.0-rc.51 (deployed)

#### Incremental backups overwrote the full backup they continued

- **Severity:** High (operator tool; backup recoverability). Applies only to backup directories
  that received `bin/backup.js --incremental` with an earlier release; full backups are not
  affected.
- **What could happen:** an incremental run wrote the changes since the previous run into the same
  files as the full backup, replacing them; with encryption, each run also minted a new key, so
  files the delta did not rewrite were left under a key no longer described by the envelope. A
  restore of such a directory reported success while restoring only the last delta: the earlier
  data was gone. Two more defects of the same feature were found by reading and fixed with it:
  items changed between the start and the end of the previous run were in no run, and deletions of
  streams, accesses and webhooks were skipped by every incremental.
- **What changed:** an incremental run writes only its own `incrementals/<runId>/` directory (its
  own manifest and encryption envelope) and the run index `chain.json`; no file of an earlier run
  is opened for writing. A restore applies the full backup and then every incremental in order (a
  newer version of an item replaces the older one, deletions included); `--through-run` restores up
  to a given run and `--inspect` lists a directory and says whether it is sound. Two runs into the
  same directory at the same time: the second to finish is refused and left aside. A directory
  damaged by the old behaviour cannot be repaired: a restore refuses it with a message
  (`--allow-incomplete` restores the delta anyway, so that the loss is visible, not hidden). Full
  backups written by earlier releases restore unchanged.
- **Operator action:** inspect every directory that ever received `--incremental` before this
  release (`node bin/backup.js --inspect <dir>`, with the restore secret for an encrypted one); a
  directory reported `DAMAGED` holds only its last delta: take a new full backup into a new
  directory and continue with `--incremental` from there.
- **Completed in 2.0.0-rc.86:** every file of a backup run is now authenticated, and runs can be
  signed (the step planned in section 5 since the first revision; see 2.0.0-rc.86 below).

#### Lower-severity fixes in 2.0.0-rc.51

- **SQLite account store kept reading a deleted or replaced account file** (Medium; completes the
  rc.44 item "SQLite engine kept deleted or replaced files in use", which covered the other
  per-account files). A core running while a restore or another process deleted or replaced an
  account's file kept reading the old one through its open connection: the account looked unknown
  or kept its former password and fields, and a change made in that window was written into the
  deleted file and lost. The store now follows the file on disk, like the other per-account files.
  Residual at this release: on SQLite, a request still in flight when its account is deleted can
  re-create that account's directory with an empty file (an opaque id, no account data). Closed in
  2.0.0-rc.53 by preventing the re-creation (see 2.0.0-rc.53 below).
- **A login refused after its MFA session was opened** (Low): a storage error while the session or
  the personal access was written left the MFA session pending until it expired, holding one of the
  account's pending-session places; the login now ends it.
- **Two concurrent failed MFA activations** (Low): two `mfa.activate` calls that both failed
  (provider error) discarded the enrolment that was pending before them; it is kept.
- **Custom "other" system streams without storage** (Low): a configuration declaring
  `custom.systemStreams.other` streams listed them among the system streams although nothing could
  be stored in them; such a configuration is now refused at boot and by `bin/check-config.js`.
- **Operator action:** remove any `custom.systemStreams.other` section from your configuration
  (account fields belong under `custom.systemStreams.account`); otherwise none.

### Fixed in 2.0.0-rc.52 (deployed)

#### Withdrawing a consent left the grant's sub-accesses working

- **Severity:** High (where a consent grant is delegable: an offer that asked
  `request.accessType: 'app'`, which lets the requester create `shared` sub-accesses on the
  accepter's account).
- **What could happen:** only a plain `accesses.delete` of the grant removed the sub-accesses
  created through it. A withdrawal written as `consent/revoke-cmc` (by either side), a revocation
  received from the counterparty, the end of a delegation and the deletion of the counterparty's
  account removed the grant alone: the sub-accesses kept opening the accepter's data after the
  consent was withdrawn, until their own expiry, which they need not have.
- **What changed:** every one of these paths removes the grant's live sub-accesses first, then the
  grant, and drops each from the access cache of every worker; a sub-access created through the
  grant while it was being removed is removed by a final pass (the same pass was added to
  `accesses.delete`). A revocation received from the counterparty whose local deletion fails is
  reported as a failure and retried, instead of being recorded as applied.
- **Operator action:** sub-accesses left behind by earlier withdrawals are not removed
  automatically. After the upgrade, run `node bin/access-scope-audit.js` (read only) on each core:
  it lists every live access whose creator is gone and not known to be personal, under "no longer
  managed", with its expiry; review them with the account owners and delete them with
  `accesses.delete`. The maintainers ran it on the platforms they operate after the deploy and
  found none.
- **Completed in 2.0.0-rc.53:** every consent and delegation teardown (the paths above, a
  capability collected by an operator, the teardown at account deletion) is now the
  `accesses.delete` deletion. Until then these teardowns removed the access rows outright (Low: no
  deletion record of the removed access, its aliases still held, the access index used by the
  breach-scope tool not updated; its webhooks were stopped at their next call by an existing
  check). The removed accesses now leave a deletion record (readable with `includeDeletions`, name
  kept, token never), their webhooks are deleted, their aliases released and the access index
  updated. Apps that list deletions will see these records.

#### Delegates could read consent counterparties' tokens and webhook URL credentials

- **Severity:** Medium (where account delegation and consent or webhooks are both used). What a
  delegate could obtain is bounded: the counterparty's grant to the owner (data the owner was
  already given, within the consented scope) and a receiver secret, both outliving the
  delegation; the 2.0.0-rc.41 item handed a delegate the owner's own tokens, login sessions
  included.
- **What could happen:** a delegated personal access is handed no credential of the owner's
  accesses (see 2.0.0-rc.41), but a consent relationship access also keeps the counterparty's
  endpoints in `clientData.cmc`, with their tokens, and these were returned as stored by
  `accesses.get`, `getOne`, `update` and `checkApp`. Likewise `webhooks.get`, `getOne`, `update`
  and `test` returned every webhook's `url` as stored, a receiver secret included.
- **What changed:** wherever an access is returned without its credentials, every URL inside its
  `clientData` comes without its user part (as a whole string, inside a longer text,
  percent-encoded, or in a lenient spelling the URL parser accepts); host and path are kept. A
  webhook returned to a caller that neither owns the webhook's access nor created it carries its
  `url` reduced to scheme, host and path. Deletion records are redacted the same way for every
  caller. Limits: only URL user parts are redacted in `clientData` (a bare token an app stores
  there is returned as stored), and a secret placed in a webhook URL's path is not recognised.
  Until 2.0.0-rc.53 a delegate writing back a `clientData` it had read stored the redacted URLs
  over the owner's; such an update is now refused (see 2.0.0-rc.53 below). The owner's own reads
  are unchanged.
- **Operator action:** none.
- **Completed in 2.0.0-rc.53:** the credentials also leave the stored rows. Once a relationship
  access is deleted, every URL user part in its `clientData` is removed from the deletion row and
  from the history rows its earlier updates kept, and that deletion row loses its own token, so a
  backup or an export of deletion records holds no credential of a consent relationship.

#### Accesses created under a caller id escaped their creator's revocation

- **Severity:** Medium (accesses created with a caller id, `Authorization: <token> <callerId>`).
- **What could happen:** an access created under a caller id records the caller id next to its
  creator, and was not recognised as created by that access: deleting the creating access did not
  delete it, and the revocation that answers a reused OAuth2 refresh token did not reach it, so it
  kept working after its creator was revoked. Its creator could also neither list nor delete it.
- **What changed:** these paths match on the creating access's id, as `accesses.update` already
  did. What a caller may see or delete is unchanged: its own creations only.
- **Operator action:** none for the fix; `node bin/access-scope-audit.js` (above) also lists such
  accesses whose creator is gone.

#### Lower-severity fixes in 2.0.0-rc.52

- **Admin pre-registration reserved badly shaped usernames** (Low; follows the 2.0.0-rc.45 item):
  `POST /system/users/validate` reserved a username that account creation then refused, with its
  unique fields, and consumed the invitation token; such a name is now refused before anything is
  reserved.
- **Log file size settings that never applied** (Low): the size keys of the production
  configuration (`logs.file.maxFileBytes`, `maxNbFiles`) were passed under names the logging
  library ignores, so daily rotation was the only bound. `logs.file.rotation.maxSize` now caps each
  daily file (unset by default), and the dead keys are removed.
- **Operator action:** run `node bin/access-scope-audit.js` as described above; remove
  `logs.file.maxFileBytes` and `maxNbFiles` from your own configuration (setting `maxSize` starts a
  new list of files to prune: see the rc.52 notes).

### Lower-severity fixes in 2.0.0-rc.53 (deployed)

The completion steps of two 2.0.0-rc.52 findings are described with them above. Also:

- **Withdrawal notices that could not be delivered were never re-sent** (Low; reported publicly in
  open-pryv.io#157): when the counterparty's core could not be reached at the moment of a
  withdrawal (`consent/revoke-cmc`, a deletion of the relationship access, a delegation detach),
  the counterparty was never told, and its side of the relationship stayed in place. The notice is
  now queued and re-sent by the retry loop (8 re-sends over about 27 hours, then marked failed for
  the operator), and, between cores running this release, a notice that lands late never ends a
  relationship re-established meanwhile.
  The notices of an account being deleted are not queued (no account is left to hold them).
- **A consent offer could name streams the consent plugin manages** (Low; no read was possible): an
  offer asking access to the accepter's `:_cmc:inbox` (which holds the grant endpoints the accepter
  received) or to the plugin's internal streams was accepted; the grant then also carried the
  plugin's own `create-only` rule on the inbox, and only the order of the two entries kept the inbox
  unreadable (checked end to end: no event was readable). Such an offer is now refused at write,
  and again by the accepter's core at accept.
- **Invite links could be closed from another app scope** (Low; denial only):
  `consent/invalidate-link-cmc` accepted any capability id, so a token able to write in one app
  scope of an account could close the invites published in another. It must now be written on the
  invite's stream or an ancestor of it.
- **The consent record on an access could be removed by an update** (Low): `accesses.update` with
  `clientData: null` or a `cmc` key removed the consent plugin's record from an access carrying
  one; it is now refused (other `clientData` keys merge as before). With the same release, an app
  token deletes only the `shared` accesses it created, as `accesses.update` already required.
- **An erased account's directory could be re-created on SQLite** (Low; closes the residual noted
  under 2.0.0-rc.51): the erasure now marks the account id and tells every worker, and no per-user
  directory is created again for that id; a request racing its own account's erasure now fails
  instead of answering from an empty file. Residual: a worker reached within the short propagation
  window of the mark, and a backup run started before the erasure; HF series storage is not
  covered by the mark and relies on the erasure's second removal pass. A per-account SQLite handle
  whose close is refused now still leaves its cache instead of staying in use.
- **Operator action:** `cmc.retryLoop.enabled` now defaults to `true` (the loop that re-sends the
  notices above); set it to `false` to keep it off, in which case nothing is queued. On a core that
  ran with the loop off, size its retry backlog before upgrading: records older than their whole
  schedule are retired as `failed-permanent` (`cmc-retry-stale`) without being sent, and stay
  readable for 30 days (see the rc.53 notes). No migration.

2.0.0-rc.54 carries no security fix (logging behaviour changes only).

### Lower-severity fixes in 2.0.0-rc.55 (deployed with 2.0.0-rc.56)

- **Log masking missed some contexts** (Low; completes the 2.0.0-rc.43 item "Credentials in
  logs"): a logged context holding a BigInt value, or one that cannot be converted to JSON (a
  circular object, or one whose conversion throws), was written without its credential keys
  masked (on every log target for a BigInt, on the text console for a context that does not
  convert); a log message that was not a string (such as a URL object) was not masked; credential
  keys inside a logged text were matched case-sensitively and for a shorter list of names. Every context and message now goes through the same masking,
  whatever its shape, with bounded cost; credential keys inside a text are matched for every name
  masked as an object property, whatever their case.
- **Container image:** based on Debian 13 instead of Debian 12, whose remaining critical and high
  operating-system package advisories had no fix; the bundled rqlite is 10.6.0 (10.7.5 since
  2.0.0-rc.90), built with a patched toolchain, and the native install script checks the rqlite
  archive's checksum. Every
  release image is now scanned in CI before it is published, and a critical advisory that has a
  fix stops the release (see section 5).
- **Operator action:** as for the earlier log items, logs written by earlier releases may hold
  such values: check their retention. Native installs replace `bin-ext/rqlited` themselves
  (`INSTALL.md`, "Upgrading the bundled rqlite"); images built `FROM` the open-pryv.io image that
  install packages now resolve them against Debian 13.

### Fixed in 2.0.0-rc.56 (deployed)

A stream id can be written with the prefix of the store that holds it: `:local:<id>` names the same
stream as `<id>`, and an account field can be named through the account store's prefix. Both
findings below come from guards that compared the stream id as written, while the storage layer
resolved the prefixed spelling to the protected stream.

#### Store-prefixed stream ids passed the guards of the consent and delegation areas

- **Severity:** High (an app or shared access with `contribute` reaching the consent plugin's
  internal area, which a `*` grant at `contribute` or above does; the effect described below needs
  the consent retry loop, on by default since 2.0.0-rc.53). Applies to every release carrying the
  consent and delegation plugins; on releases before 2.0.0-rc.53, the dispatch part applies only
  where the operator turned the retry loop on.
- **What could happen:** the guards that close the consent (`:_cmc:`) and delegation
  (`:_delegation:`) plugin areas to user writes did not recognise a store-prefixed spelling of a
  protected stream id. A token allowed to manage streams could create a stream inside, or move one
  into, the plugins' internal areas (the owner's personal token included, which these guards also
  bind), and an app or shared access could write an event into the consent retry queue. The retry
  loop then processed such an event as a pending consent action of the account, outside any
  request and its checks: an app or shared access could have the server carry out consent actions
  on the account's behalf, such as accepting an offer (which grants a counterparty access to the
  account's data) or withdrawing a relationship. Reads were not affected (section 4.1).
- **What changed:** stream ids are brought to their canonical spelling before any guard runs, on
  `streams.create`, `streams.update`, `events.create` and `events.update`, and the plugins' own
  checks judge the canonical id. A new or moved stream inside the plugin-managed regions of
  `:_cmc:` (everything except `:_cmc:apps` and the user-created streams under it) or of
  `:_delegation:` is refused with `400 invalid-operation` (`cmc-reserved-stream` /
  `delegation-reserved-stream`),
  for every token, the owner's personal token included; a plugin-managed stream can no longer be
  moved or trashed. The retry loop processes only records the server wrote itself (author, stream
  and type checked) and retires any other record without processing it
  (`cmc-retry-foreign-record`); as defence in depth, it also never replays an accept the server
  itself authored. Streams under `:_cmc:apps` are unchanged.
- **Operator action:** upgrade. Until then, on 2.0.0-rc.53 to rc.55 (or an earlier release with
  the loop turned on), set `cmc.retryLoop.enabled: false` and restart: the loop then processes no
  record. This covers only the retry-queue part: placing or moving a stream inside the plugins'
  areas is refused only by the upgrade. While it is off, a consent delivery that fails is not queued and is not retried later,
  and expired group memberships are not swept (member accesses end at their own expiry); set it
  back to its default (`true`) after the upgrade. A read-only check for past use is recommended
  (streams placed inside the plugins' internal areas; retry records the server did not write,
  which the upgraded loop retires as `cmc-retry-foreign-record`); any hit is handled case by case.

#### Store-prefixed stream ids passed the account-field guards

- **Severity:** High (an app or shared access holding `contribute` on the account's e-mail field,
  a permission an account owner can grant). Applies to every 2.0.0 release candidate before
  rc.56.
- **What could happen:** the account fields are protected by guards: the primary e-mail is
  written only through `account.update`, some fields are not editable or are hidden, and
  permissions on account fields are capped by level. These guards did not recognise an account
  field named through a store prefix, so a request using such a spelling reached the field around
  them. In particular, an access holding `contribute` on the e-mail field could change the
  account's primary e-mail, the address password-reset links are sent to, through the events API:
  a path to taking over the account. With a personal token, the same gap let the owner write
  fields that are not editable.
- **What changed:** the account-field guards judge the canonical spelling of a stream id on
  `events.create`, `events.update`, `events.delete`, `accesses.create` and `accesses.update`; an
  id that routes to the account store without naming a known account field is refused as an
  unknown stream; a permission given through a prefixed spelling is stored under the canonical id,
  and the creator's own permission check judges that canonical id, so an app holding only a `*`
  grant on the regular streams cannot hand out a permission on an account field (`403
  forbidden`). Every permission-level check also judges the canonical id; an account field named
  through a prefix in a permission stored before the upgrade stays as ineffective as it was.
  Requests that use canonical ids are unchanged.
- **Operator action:** upgrade; there is no configuration workaround.

#### Further fixes in 2.0.0-rc.56

- **Stream moves carried children granted at a lower level** (Low-Medium): `streams.update` with
  a new `parentId` needed manage rights on the moved stream and on the target parent only, so a
  child granted to the caller at a lower level (`read`, `create-only`, `none`) moved along with
  its parent into the reach of the accesses that inherit from the target parent. A move by a
  non-personal access now needs manage rights on every stream of the moved subtree, trashed ones
  included, as the deletion of a trashed stream already did (2.0.0-rc.44). Residual: an access
  created before a move keeps the exceptions it inherited from the stream tree as it was then,
  which after this fix concerns only streams the mover manages.
- **A stream could be moved under its own descendant** (Low): such a move was accepted and left
  the streams concerned unreachable from the root; it is refused with `400 invalid-operation`, and
  the permission walk now stops on a parent chain that loops, should one exist in stored data.
- **Calls to consent counterparties could reach internal addresses** (Low): consent deliveries,
  revocations, scope updates, the reading of an offer at accept, delegation notices and OAuth
  revocation notices go to URLs the other side of the relationship supplies, and these calls had
  no destination policy. The method, path and body of such a call are fixed by the server and its
  answer is not returned to the counterparty. These calls now follow the webhook rules
  (2.0.0-rc.44): a destination that is or resolves to a loopback, private, link-local or otherwise
  reserved address is refused before any connection, as are `http:` (unless
  `cluster.allowInsecurePeerUrl`), credentials in the URL, redirects and answers larger than 1 MiB;
  the platform's own host names are always allowed. A refused delivery is permanent and reported
  on the triggering event (`cmc-handler-destination-refused`, `cmc-capability-destination-refused`).
- **A single-use invite could not be withdrawn** (Medium; reported publicly in open-pryv.io#160):
  `consent/invalidate-link-cmc` was a no-op on a single-use invite, so an invite sent to the wrong
  person stayed usable until it expired. An invite nobody accepted yet is now withdrawn (a later
  accept is refused with `cmc-capability-invalidated`), and a withdrawal that races an accept
  wins. The offer text stays readable through the link until it expires: give sensitive invites a
  short `expiresAt`.
- **Usernames and platform names could collide** (Low): an account whose username equalled a
  core id, a static DNS entry or a runtime DNS record was unreachable at `<username>.<domain>`
  (those names are answered first), and a new DNS record or core id (administration actions) could
  take the name of an existing account. Each side now refuses a name the other holds; existing
  accounts and records keep working.
- **Access deletion records can be purged** (planned at revision 2, section 5): the new per-core
  setting `accesses.deletionRecords.retentionDays` (default `0`, kept until the account is
  erased) removes, once a day, the deletion records of accesses deleted longer ago, with their
  earlier versions and index rows. Past it, an audit entry or an event author shows such an access
  by id only, and breach scoping no longer resolves it.
- **Operator action:** list counterparties on a private network, and a `core.url` given as a
  private IP address, in the new `cmc.allowedPrivateHosts` (same grammar as
  `webhooks.allowedPrivateHosts`; checked at boot). Relationships whose counterparty is reached
  over `http:` or answers with a redirect stop receiving deliveries; check them before the
  upgrade. Choose a deletion-record retention, if any, with the attribution trade-off above in
  mind. Clients that enumerate invite statuses: `invalidated` now also applies to single-use
  invites.

### Fixed in 2.0.0-rc.64 (deployed)

#### Withdrawing an OAuth2 consent left the app's live session tokens working

- **Severity:** Medium (deployments that serve OAuth2 clients). The exposure is bounded by the
  lifetime of a session token (`oauth.accessTokenTTL`, one hour by default); the comparable
  consent item of 2.0.0-rc.52 was High because its sub-accesses had no such bound.
- **What could happen:** deleting the data grant behind an OAuth2 consent (from the account app,
  with `accesses.delete`, or through a revocation sent by the client) ended the refresh chain, but
  the client's current session accesses were not linked to the grant and stayed valid until their
  own expiry, with the accesses they had created. An app whose consent was withdrawn could keep
  reading and writing within the consented scope for up to one session lifetime.
- **What changed:** a session access names its grant (`clientData.oauth.dataGrantId`, which
  `accesses.update` refuses to change or remove, `403`), and deleting the grant deletes its live
  sessions and the accesses they created, reported in the answer's `relatedDeletions` and dropped
  from the access cache of every worker. The revocation that answers a reused refresh token now
  goes through the same teardown as `accesses.delete`, so aliases are released, credentials are
  removed from the deletion records and running webhooks are stopped there too.
- **Operator action:** none. Sessions minted before the upgrade carry no link to their grant and
  expire on their own, one session lifetime at most after the upgrade.

#### `events.getOne` with `includeHistory` returned versions the access cannot read

- **Severity:** Medium (deployments that keep event history, `versioning.forceKeepHistory: true`).
  A caller needs read access to the event as it is now.
- **What could happen:** the earlier versions of an event were returned as stored, without the read
  check applied to the event itself. An event moved out of a stream the access cannot read, or out
  of a stream it holds at `none`, still showed its earlier content and stream ids in `history`.
- **What changed:** every earlier version goes through the same check as the current event
  (forbidden, internal and hidden streams, forced streams, readable streams); a version that fails
  it is left out of `history`.
- **Operator action:** none.

### Fixed in 2.0.0-rc.65 (deployed)

#### Apps and consents could be granted write access to account fields

- **Severity:** Medium (an app or shared access granted `contribute`, `manage` or `create-only` on
  an account field; the user agrees to such a grant when accepting an app access request, a
  consent offer between accounts or an OAuth authorization, whose permissions the requesting
  party writes). Rated below the account-field item of 2.0.0-rc.56 because the primary e-mail was
  not reachable this way (its own guard already refused writes by app and shared accesses), so
  the effect is an integrity gap on the other account fields and a bounded disclosure, not a path
  to the account.
- **What could happen:** a third party could ask for, and after the user's acceptance obtain, a
  write level on a visible account field (the language, or a field the platform defines) and then
  rewrite it with `events.create` or `events.update`. Accepting a consent offer, or a collector's
  scope request, also applied none of the account-field rules of `accesses.create`: an offer could
  grant a hidden account field at `read` (for example the invitation token used at registration),
  an unknown account stream, or the account root above `read`.
- **What changed:** every access other than the personal one is limited to `read` (or `none`) on
  account streams. `accesses.create` and `accesses.update` refuse a higher level with
  `400 invalid-operation`, whoever creates the access, so an app access request asking for one
  fails the same way; a consent accept or a scope update applies the same rules as
  `accesses.create` and refuses a non-conforming set with `cmc-offer-invalid-permissions`, granting
  nothing (an OAuth authorization asking for a write level is refused there). An access already
  stored with a write level keeps reading the field, but its writes on account streams (events and
  attachments) are refused with `403 forbidden`; a write on the e-mail field by an app or shared
  access now answers `403 forbidden` too, instead of `400`.
- **Operator action:** upgrade. The change is BREAKING for apps that set account fields for the
  user: they must ask for `read` only and let the user change those fields with a personal session
  (the account app or `account.update`). Stored accesses need no migration.

#### A consent refused for its permissions could complete on retry

- **Severity:** Medium (consent integrity; the retry loop is on by default since 2.0.0-rc.53, and
  applies to earlier releases only where the operator turned it on). Accepting a consent is open
  to a personal token only, and that gate held: the checks skipped on retry are the ones behind
  it, so the effect is a grant minted against the server's refusal, not a grant obtained by a
  less privileged access.
- **What could happen:** a consent accept or a collector's scope update refused for its
  permission set (`cmc-granted-permissions-not-subset`, `cmc-insufficient-permissions`) was queued
  for retry like a delivery failure. The retry replays the request outside its original context,
  without the access that made it, so the checks that depend on that access did not run: about a
  second after the consent was reported as failed, the grant could be minted, or the collector's
  access widened. The effective-permission check skipped this way is the one that refuses a
  narrowed grant which, by leaving out a restrictive entry of the offer, would reach further than
  the offer.
- **What changed:** these refusals, and `cmc-offer-invalid-permissions`, are final and never
  retried, and the account-field rules of the accept and of the scope update (previous item) run
  on every attempt, a retry included.
- **Operator action:** upgrade. Until then, setting `cmc.retryLoop.enabled: false` stops new
  refusals from being queued, with the side effects described under 2.0.0-rc.56 (failed consent
  deliveries are not retried while it is off).

#### Deletion records of internal streams were returned to accesses reading the whole store

- **Severity:** Medium where `versioning.deletionMode: keep-everything` is set (not the default,
  `keep-nothing`), as deletion records then keep the content of the deleted events; Low in the
  other modes, where only stream ids were concerned. An app or shared access reading the whole
  store (`*` at `read` or above) was needed.
- **What could happen:** `events.get` with `includeDeletions` skipped the read check on deletion
  records for an access reading the whole store, so such an access received the deleted events of
  hidden account fields, of the e-mails area, of plugin-internal streams and of other accesses'
  shared secrets, which a `*` grant does not reach for live events. `streams.get` with
  `includeDeletionsSince` likewise returned the deletion records of e-mails, plugin-internal and
  other accesses' shared-secret streams, whose ids name internal objects (for instance the
  per-link streams removed when a consent capability is cleaned up).
- **What changed:** every access but the personal one gets only the event deletion records it
  could read as live events, and only the stream deletion records it could see as live streams;
  records that keep no streams are still returned to an access reading the whole store, as
  before.
- **Operator action:** none. Client developers: the filter applies after `limit` and `skip`, so a
  page of deletions can hold fewer records than `limit`, or none; a sync client must not treat a
  short page as the end of the listing.

#### Lower-severity fixes in 2.0.0-rc.65

- **An expired OAuth2 consent grant stayed usable for refresh for up to one second** (Low): the
  refresh grant compared the grant's expiry with the current time rounded down to the second. It
  now answers `invalid_grant` as soon as the grant has expired, and the authorization-code exchange
  applies the same exact comparison.
- **SQLite engine: `events.getOne` served an earlier version of an event by its own storage id**
  (Low, SQLite deployments with event history kept): the API never returns that id, but asking for
  it answered with the stored version, where the PostgreSQL engine answers `404 unknown-resource`.
  The SQLite engine now answers `unknown-resource` too, for reads and updates; history stays
  available through `includeHistory` on the current event (filtered since 2.0.0-rc.64).
- **Deletion listings hold current events only** (defence in depth): both engines now leave earlier
  versions of an event out of deletion listings, as the single-event lookups already did. No API
  path marks an earlier version as deleted; this covers a restored or hand-edited store.
- Not a security fix, listed for operators: an OAuth2 token issued within the same second as an
  operator revoke of its client (after the client was registered again) was refused as revoked;
  the accesses minted by the `refresh_token` and `client_credentials` grants now carry a
  millisecond creation time, like every other access.

### Fixed in 2.0.0-rc.66 (deployed)

This release also refuses to boot a configuration that sets `dns.domain` but leaves
`dnsLess.isActive` out (BREAKING for such configurations, not a security fix: run
`node bin/check-config.js` on the configuration before restarting on it; `CHANGELOG-v2.md` has the
details).

#### A narrowed OAuth2 consent grant did not reach refreshed sessions

- **Severity:** Medium (deployments that serve OAuth2 clients). The app keeps only what the user
  consented to at some point, and the user can still withdraw the whole consent (2.0.0-rc.64); what
  failed is a partial withdrawal, which every refresh ignored for as long as the refresh chain
  lived (`oauth.refreshTokenAbsoluteTTL`, 90 days by default).
- **What could happen:** a refresh mints the new session from what both the session's own consent
  and the app's consent grant allow, but compared them entry by entry, ignoring the stream tree and
  the grant's feature restrictions. An exclusion the user added to the grant below a stream the
  session holds (`none`, or `create-only` under a readable stream) did not reach refreshed sessions,
  which kept reaching the excluded stream through its parent; a restriction added to the grant (for
  example `webhooks: forbidden`) never reached them; and when a session held a child stream at a
  narrower level than its parent and the grant stopped listing the child, the refreshed session
  got the parent's level on it, above its own consent.
- **What changed:** the refresh meets the two permission sets stream by stream and then applies
  the exclusions of the grant and of the session's own consent below every stream it keeps, as
  `accesses.create` does for a child access; a stream the two sides grant at levels sharing no
  capability (`read` and `create-only`) is held at `none`; the grant's restrictions reach the
  refreshed session. A re-authorization at another level now merges into the grant stream by
  stream (one entry per stream); a level that would combine `read` and `create-only` is refused
  with `400 invalid_scope`, since the only level covering both adds `update`, which neither consent
  gave.
- **Operator action:** none. A narrowing reaches a session already issued at its next refresh, one
  session lifetime at most (`oauth.accessTokenTTL`, one hour by default).

#### Backup and restore did not keep the account aliases

- **Severity:** Medium (platforms that restore accounts from a backup into a platform where the
  names are free, for example a disaster recovery or a migration; aliases and username changes are
  on by default).
- **What could happen:** the aliases of an account (those of its `randomAlias` accesses and its
  former usernames) were not part of the backup. After a restore, the aliased accesses and the
  endpoints under a former username answered `404`, and a former username was free for anyone to
  register: links and endpoints the account had handed out under that name then led to another
  person's account.
- **What changed:** the backup manifest lists each account's aliases and the restore reserves them
  again; an alias another account or core took meanwhile stays with its holder and is reported.
- **Operator action:** take a new backup after upgrading. Backups written by earlier releases list
  no aliases, and a restore from one still leaves them free.

#### A username change could overwrite a name taken while it ran, or stop half-way

- **Severity:** Medium (integrity of another account's name; it needs a registration, or another
  change, of the same name on the same core within the short window of the change).
- **What could happen:** `account.changeUsername` checked that the new name was free, then wrote
  the platform rows, the users index and the account in turn, without a step able to refuse a
  taken name and without undo. A name registered or taken as an alias by another account in
  between was overwritten in the platform rows and the change then failed with `500`, leaving both
  accounts inconsistent; a storage failure after the checks left the account split between its
  former and new name; two concurrent changes of one account could both apply, exceeding the
  change limit.
- **What changed:** the change holds the current name as an alias first, and the local rename and
  the alias check refuse a taken name (`409 item-already-exists`) before anything else is written;
  a failure after the checks undoes every step made (`500`, the account whole under its former
  name, the new name free); concurrent changes of one account apply once, the others answer
  `400 invalid-operation`.
- **Operator action:** none.

#### Lower-severity fixes in 2.0.0-rc.66

- **Access aliases could outlive refused requests and were minted without bound** (Low-Medium):
  with `randomAlias`, the alias was reserved before the request's checks, so a refused
  `accesses.create` left a routing name to the account until its erasure, and an access created
  during the deletion of its parent kept its alias. Any access able to create accesses could thus
  add platform rows without limit (replicated to every core on a multi-core platform). The alias
  is now reserved after every check and released when the access cannot be stored, the late
  deletion releases it, and an account holds at most `accesses.maxAliasesPerAccount` aliases
  (default `1000`, access aliases and former usernames together).
- **Duplicate stream entries in a permission list** (Low): an access holds one level per stream,
  but `accesses.create` and `accesses.update` accepted two entries for the same stream (in any
  spelling, `a` and `:local:a`), stored and listed both and applied only the last one, so a
  listing could show a level that was not in force. Such a request now answers
  `400 invalid-request-structure`; stored accesses keep their behaviour (the last entry applies).
  At an OAuth2 consent, `grantedPermissions` naming one stream twice is refused with
  `400 invalid_scope`.
- **Custom account streams could expose server-managed account fields** (Low, configuration
  dependent): a custom account stream named `username` or `usernameChangeCount` would have exposed
  the values the server keeps under those names, to an aliased access too, defeating the purpose
  of the alias. Such a configuration is refused at boot. The shipped configuration defines no such
  stream.
- **The platform integrity check missed rows of unknown accounts** (Low): the users-index part of
  `system.checkPlatformIntegrity` never reported anything, so rows that a deleted account left
  behind passed it. It now reports each user id unknown to the users index (PostgreSQL engine; on
  SQLite the check lists the accounts from the users index itself, so it cannot see such rows).
- **An account erasure that failed half-way was never completed** (Low-Medium, erasure): a failure
  or a crash at or after the removal of the account from the users index left its remaining data
  (user directory, SQLite files, series) in place with nothing able to find it again. Every erasure
  now keeps a progress record, and an interrupted one is completed by a later pass of the
  background sweep, which runs on every core whatever the auto-deletion setting.
- **HF series follow a username change** (completion of the 2.0.0-rc.47 item on HF series and
  aliases): points written before a username change stayed under the former name, out of the
  owner's reach under the new one (they were erased with the account). The change now moves them,
  and the backup exports, and the restore re-imports, the series kept under former names. Operator
  action: run `node bin/gather-former-series.js` once per core after upgrading, every API and HF
  worker on this release, to gather the series of accounts renamed before it.
- Not security fixes, listed for operators: on a single core serving its own DNS, aliases and
  changed usernames now resolve (run `node bin/reconcile-user-cores.js` once per core to add the
  names minted before this release); sign-in works with a former username; sockets opened before a
  username change are disconnected instead of staying silent; `account.changeUsername` reports the
  steps that did not complete in `warnings`.

2.0.0-rc.67 carries no security fix: it is the 2.0.0-rc.66 server, with the Docker image that
release lacked.

### Lower-severity fixes in 2.0.0-rc.68 (deployed)

2.0.0-rc.68 adds OAuth2 clients registered by the operator, without an app account, and an OAuth2
extension entry point. Both are opt-in (without an extension module, every such client is refused)
and are new features, described in `CHANGELOG-v2.md`, not fixes. The review of the consent flow
made alongside them found the following in earlier releases:

- **The first OAuth2 session after a consent ignored the restrictions the owner had set on the
  grant** (Low-Medium; deployments that serve OAuth2 clients): the session minted when the user
  consented carried exactly the permissions ticked on the consent screen, without the exclusions
  (`none` below a granted stream) or the feature restrictions (for example `webhooks: forbidden`)
  that the account owner had added to the app's consent grant; they reached the session only at
  its first refresh (since 2.0.0-rc.66). The exposure was bounded by one session lifetime
  (`oauth.accessTokenTTL`, one hour by default) and needed a new consent by the user. The session
  minted at consent now starts under the grant's restrictions, as its refreshes do.
- **A change to a consent grant now reaches the live OAuth2 sessions at once** (hardening;
  completes the 2.0.0-rc.66 item on narrowed grants): a narrowing of the grant (by the owner with
  `accesses.update`, by a re-consent, or by a consent scope update) reached a session already
  issued at its next refresh, one session lifetime at most. Each live session of the grant is now
  brought to what its next refresh would mint as soon as the grant changes, and deleted when it is
  left with no reach.
- **A feature restriction in a consent offer could be left unticked** (Low): a consent offer
  (OAuth2, consent between accounts, or the consent part of an app access request) could mark a
  forbidden feature as optional, so a user who left it unticked granted the feature. No party
  obtained more than its own offer allowed, but unticking a restriction widened the access, the
  opposite of what the consent screen suggests. A forbidden feature is now always mandatory in an
  offer, and one marked optional is refused.
- **OAuth2 sessions were missing from the access index used to scope a breach** (Low; incident
  response): the cluster-wide index that resolves an access id to its account
  (`GET /system/accesses/:accessId`, admin key) had no row for the sessions minted by a refresh or
  by the `client_credentials` grant, and these sessions emitted no access-change notification.
  Every session the OAuth2 flow mints is now indexed and notified as `accesses.create` does, and a
  session removed after a failed code exchange is marked deleted there. Sessions minted by earlier
  releases expire on their own, one session lifetime at most after the upgrade.
- **Only the account owner can consent** (defence in depth): the OAuth2 consent endpoint accepted
  any valid token of the account and relied on the access-creation rules further on to refuse a
  token other than the personal one, which they did (a token obtained through delegation was
  already refused at once). Such a token is now refused at once with `403 access_denied`.
- **`clientData.oauth` is written by the server only** (hardening; completes the 2.0.0-rc.64 item
  on withdrawn consents): `accesses.create` refuses an access carrying it and `accesses.update`
  refuses any change to it (`403`), where only its `dataGrantId` was protected on update before.
  BREAKING for a client that wrote this key; none is known.
- **A consent offer naming one stream twice** (Low; completes the 2.0.0-rc.66 item on duplicate
  stream entries): a `consent/request-cmc` offer naming a stream twice, in any spelling, is refused
  at write, and one already stored is refused at authorization (`invalid_scope`).
- Not security fixes, listed for operators: a refresh that failed on the server side (a storage
  error, or an extension hook failing or timing out) used up the refresh token, so the app's retry
  was taken for the reuse of a stolen token, which ends the grant; the refresh token now stays
  usable. The session minted at consent is written by the server (`createdBy: system`), so the
  consent appears in the audit log as `oauth.consent.granted` and as the grant's own rows, no
  longer as an `accesses.create` row.
- **Operator action:** none. The new optional key `oauth.extensionHookTimeoutMs` (default `5000`)
  bounds each extension hook; the operator CLI `bin/oauth-client.js create-registry` registers the
  new clients (`--subject-type` and at least one `--audience`, or `--any-audience`, are required).

### Fixed in 2.0.0-rc.69 (deployed)

2.0.0-rc.69 adds OAuth2 token introspection (RFC 7662) and revocation (RFC 7009), OpenID Connect
for the clients registered by the operator, and pseudonymous OAuth2 subjects (the app knows the
account by an alias only). These are new features, opt-in per client or per configuration and
described in `CHANGELOG-v2.md`, not fixes. The review of the refresh chain and of access aliases
made alongside them found the following in earlier releases.

#### A refused refresh used up the refresh token and could end the user's consent

- **Severity:** Medium (deployments that serve OAuth2 confidential clients). It needs a refresh
  token of the client, without its secret or key, for example from a leaked log line; the gain is
  a loss of availability, not data.
- **What could happen:** the token endpoint used up the refresh token before it checked the
  client's authentication and that the token was issued to the calling client. A request with the
  right client id and a wrong secret, or with any other client id, was refused, but the token was
  spent. The legitimate app's next refresh then looked like the reuse of a stolen token, which
  ends the refresh chain and withdraws the user's consent grant on every device, with a theft
  notice. A refresh token without its client's secret could thus end a user's consent at will.
- **What changed:** the client's authentication, its suspension and the token's client binding
  are checked before the token is used up, so a refused request leaves the token working for the
  client it was issued to. A rotated refresh token presented by another client is refused without
  ending the chain.
- **Operator action:** none.

#### An access alias could be linked to the account behind it

- **Severity:** Medium (accounts holding accesses created with `randomAlias`; aliases are on by
  default). It needs the alias, which the aliased access's own `apiEndpoint` carries, and for the
  first path a guessed username; the gain is a confirmation of who is behind a pseudonym.
- **What could happen:** two paths confirmed the account behind an alias. Sign-in addressed by the
  alias (`POST /<alias>/auth/login`) answered differently when the username in the body was the
  account's, before any password check, so wrong guesses were not counted and could be repeated
  without limit; the matching guess was counted as a failed sign-in of the owner, so repeating it
  could also delay the owner's sign-in. And a token of the account was accepted at any of its
  names (username, former usernames, aliases), so the holders of two aliased accesses could learn
  whether their aliases were one person. A password reset could also be requested at an alias,
  sending reset mails to the owner.
- **What changed:** sign-in and password reset addressed by an access alias are refused with one
  fixed answer (`400 invalid-operation`), whatever the credentials, before any password check and
  without counting a failed sign-in. An aliased access is used at its own alias only, and an access
  without an alias at the account's username and former usernames only; any other use answers as an
  unknown token (`403 invalid-access-token`). An access created by an aliased access carries the
  creator's alias. Sign-in and password reset are unchanged at the username and at former
  usernames, and the owner's personal token is accepted at every name of the account.
- **Operator action:** none. BREAKING for a client that called the username, or another alias,
  with an aliased token: it must use the access's own `apiEndpoint`. Accesses such an app created
  before this release keep their username-based `apiEndpoint`.

#### Lower-severity fixes in 2.0.0-rc.69

- **The consent-flow state and the third-party sign-in state were keyed on the admin key**
  (hardening): the state carried from `/oauth2/authorize` to the consent page and back, and the
  state cookie of third-party sign-in, were signed with keys derived from `auth.adminAccessKey`.
  Forging either needed that key, which already grants the platform's administration, but the
  admin key lives in deployment tooling and operator shells, and its exposure should not also
  open what a browser flow trusts. Each is now signed with its own per-core secret
  (`oauth.stateKey`, `sso.stateKey`), used for nothing else; while one is empty the admin-derived
  key is still used and every boot logs a warning. A set value that is a placeholder or a
  published example refuses the boot.
- **Deleting an OAuth2 session did not end its refresh chain** (hardening): a session the user
  deleted from the account's access list was replaced at the app's next refresh (the consent
  grant, the documented withdrawal, was enforced). Deleting a session now also ends the refresh token
  issued with it. A refresh now also retires the access token it replaces, after
  `oauth.refreshRetireGraceSeconds` (default `60`), instead of letting it live out
  `oauth.accessTokenTTL`, and a refresh whose session was deleted while it ran ends the tokens it
  had just issued. Sessions minted by earlier releases are not linked to their refresh token and
  expire on their own, one session lifetime at most.
- **Audit rows carried the first characters of refresh tokens** (Low): the refresh audit rows
  identified a token by its first six characters, which is not enough to use or guess it but has
  no place in a log. They now carry a short digest of the token (this also changes the format of
  the existing refresh audit rows). The scope recorded for a consent of a registered client is the
  scope granted, no longer the requested one.
- **Operator CLI** (Low; operator side): `bin/oauth-client.js show` printed the client secret's
  hash, an offline-guessable value in terminal scrollback; it now prints `(set)`.
  `create-registry` stored a key set next to a client secret or with no authentication method,
  which the token endpoint then accepted as a second credential; a key set is now accepted with
  `private_key_jwt` only, and `update` applies the authentication method with its credentials,
  dropping the previous ones.
- Not security fixes, listed for operators: a refresh refused for good after its token was used no
  longer makes a later replay look like theft; on a re-authorization of a registered client, an
  entry the user declined before is offered unticked; the composed consent screen shows a feature
  the client may not be given as the restriction it becomes. `oauth.audAllowList` is removed (it
  was never enforced; the audiences a client may name are registered per client).
- **Operator action:** set `oauth.stateKey` on every core, and `sso.stateKey` on every core where
  `sso.enabled` is true: each a random value of at least 32 characters (for example
  `openssl rand -base64 32`), distinct from each other and from the admin key. Setting one only
  cancels the consent screens or sign-ins open at that moment. 2.0.0-rc.70 requires `oauth.stateKey`
  when `oauth.consentUrl` is set and `sso.stateKey` when `sso.enabled` is true.

### Fixed in 2.0.0-rc.70 (deployed)

2.0.0-rc.70 adds key sets by reference (`jwks_uri`) and RS384 / ES384 for `private_key_jwt`
client authentication, per-client token lifetimes, a client secret rotation window, the extension's
grant state and RFC 8707 resource indicators. These are new features, described in
`CHANGELOG-v2.md`, not fixes. The review made alongside them found the following in earlier
releases.

#### A long audience value could hold an API worker at the authorization endpoint

- **Severity:** Medium (deployments with an OAuth2 client registered with a list of audiences,
  `bin/oauth-client.js create-registry --audience`). Unauthenticated: it needs only that client's
  id, which is public; the gain is a loss of availability, not data, bounded to the deployments
  that register such a client. Affected: 2.0.0-rc.68 and rc.69.
- **What could happen:** before comparing the `aud` of an authorization request with the client's
  registered audiences, `GET` / `POST /oauth2/authorize` removed its trailing slashes with a regular
  expression whose running time grows with the square of a run of slashes. One request with a form
  body of about 100 kB held an API worker for several seconds; repeated requests could keep a core's
  workers busy.
- **What changed:** the trim is a linear loop, and an `aud` or `resource` value is size-capped
  (512 bytes, or the longest registered audience) before any comparison, at `/oauth2/authorize` and
  at `/oauth2/token`.
- **Operator action:** none beyond the upgrade. Deployments without a client registered with
  audiences were not reachable. A reverse proxy with a request-body limit (section 5) also bounds it.

#### Accesses created by an OAuth2 session kept their reach when the consent was narrowed

- **Severity:** Medium (deployments that serve OAuth2 clients whose sessions create accesses). It
  needs a session of the app, before the user narrows the consent; the gain is continued access to
  data the user withdrew from the app.
- **What could happen:** an access created by an OAuth2 session (a shared access, a child access)
  was deleted with the consent grant since 2.0.0-rc.64, but a narrowing of the grant (a re-consent
  with fewer permissions, the owner's update of the grant, a CMC scope update) reached the sessions
  only. An access the app had created before the narrowing kept its earlier permissions, so the app
  could go on reading or writing what the user had just withdrawn from it.
- **What changed:** such an access is bound to the session's consent grant (`clientData.oauth`,
  written by the server and not removable by `accesses.update`) and, when the grant changes, is
  narrowed to what the grant still reaches, stream by stream, or deleted when nothing is left; the
  webhooks of the narrowed accesses and sessions are rescoped with them. Accesses created before
  this release are matched by their creator (a session of the grant, expired ones included).
- **Operator action:** none.

#### Lower-severity fixes in 2.0.0-rc.70

- **The state keys are required; the admin-key fallback is removed** (completion step of the
  2.0.0-rc.69 hardening): a core refuses to boot when `oauth.consentUrl` is set without
  `oauth.stateKey`, or `sso.enabled` is true without `sso.stateKey` (an empty, placeholder or
  unexpanded value, in production also one shorter than 16 characters); `bin/check-config.js`
  reports the same. A consent state or a sign-in state cookie signed with the admin-derived key is
  refused, so the admin key no longer opens anything a browser flow trusts.
- **What an OAuth2 session may create** (hardening): a new feature permission, `accessCreation`,
  forbids creating accesses, webhooks and CMC capability requests (invitations). The grants of
  clients registered by the operator forbid it by default (with `webhooks` and `secretSharing`),
  unless the client's row allows it, so an app reached through such a grant no longer mints
  credentials or outgoing calls from the user's account by default. The forbid is handed down to
  every access it reaches.
- **Reuse detection kept after a session is deleted during the refresh grace** (hardening): deleting
  the session a refresh had just replaced (the account lists both for a minute) erased the record
  that the replaced refresh token had been used, so its replay was no longer detected as reuse. The
  record now survives that deletion.
- **`private_key_jwt` client authentication** (hardening): an assertion is verified only with a key
  of its algorithm's type, and with the client's pinned algorithms when set; a key set of more than
  one key needs a distinct `kid` on every key, and an assertion against such a set must name its key
  (before, an assertion without `kid` was tried against every key). A key set by reference
  (`jwks_uri`) is fetched as an outgoing call to a counterparty: `https` only, no redirect, a size
  and time limit, and loopback, private and link-local addresses refused before any connection.
  The reason of every refused assertion is in the server log; the answer stays uniform.
- **Client secret rotation** (hardening): `rotate-secret --previous-valid-for` keeps the replaced
  secret valid for a bounded window (at most 30 days); without it the replaced secret is refused at
  once, as before. A second rotation or a change of authentication method ends it.
- **Scope cap** (hardening): `/oauth2/authorize` refuses a `scope` longer than 8192 bytes; every
  scope token travels in the signed state and the consent redirect.
- Not security fixes, listed for operators: `accesses.create` refuses `lastUsed` (it was stored as
  given, so an account holder could keep the account looking in use past its inactivity deletion
  date), and the inactivity schedule ignores a use time more than an hour in the future; the
  id_token `auth_time` is the user's last completed sign-in; a `private_key_jwt` request no longer
  needs `client_id` next to the assertion.
- **Operator action:** before deploying, (1) set `oauth.stateKey` on every core where
  `oauth.consentUrl` is set and `sso.stateKey` on every core where `sso.enabled` is true, if not done
  for 2.0.0-rc.69 (a core whose rc.69 boot log showed no state-key warning has them); (2) allow
  `accessCreation` on every registry client whose sessions create accesses, webhooks or CMC
  capability requests (`node bin/oauth-client.js update <clientId> --allow-feature
  accessCreation`, keeping the features already allowed); (3) give a distinct `kid` to every key of
  an inline client key set holding several keys (every core reports such rows at boot).

### Fixed in 2.0.0-rc.71 (deployed)

2.0.0-rc.71 adds a vetting status for the OAuth2 clients registered by the operator (a change of
where a client's codes and tokens land, how it authenticates or what it reaches waits for the
operator's approval), profile fields, regions, an entry ceiling per client, grouped consent entries
and `http://localhost` as a loopback redirect host. These are new features, described in
`CHANGELOG-v2.md`, not fixes. The review of client suspension and of the client lifecycle made
alongside them found the following in earlier releases.

#### A suspended OAuth2 client kept obtaining tokens with the `client_credentials` grant

- **Severity:** Low (deployments that serve OAuth2 clients with an app account registered for the
  `client_credentials` grant, and only while the operator holds such a client suspended). It needs
  the client's own credential (its secret or signing key); the gain is continued use of the app's
  own account after the operator stopped the app, not access to another account. Affected:
  2.0.0-rc.68 to rc.70 (suspension appeared in rc.68).
- **What could happen:** `bin/oauth-client.js suspend` is the operator's way to stop an app at
  once. The authorization code and refresh grants and introspection refused a suspended client,
  but the `client_credentials` grant did not check the client's status: a suspended client could
  go on minting access tokens on its own app account, as its registration allowed, and use them on
  the data API for as long as it stayed suspended.
- **What changed:** the grant checks the client's status once the client is authenticated and
  refuses a suspended client, or one under review, with `400 unauthorized_client`, minting
  nothing. The data API also refuses the live tokens of such a client (below).
- **Operator action:** none beyond the upgrade. The tokens a client suspended before the upgrade
  minted meanwhile are refused by the data API once the upgrade is deployed; `purge-grants` deletes
  them.

#### Lower-severity fixes in 2.0.0-rc.71

- **A client's suspension reaches the data API** (completion step of the 2.0.0-rc.68 suspension):
  the live access tokens of a suspended client were refused at the token endpoint and by
  introspection, but went on working on the data API until they expired (one access-token lifetime
  at most). The data API now refuses them (`403 invalid-access-token`) within
  `oauth.clientRevokeCheckSeconds` (default 30 s), as for a revoke; the sessions are kept and work
  again after `resume`. A suspended client also gets no redirect from `/oauth2/authorize` (an HTML
  400).
- **Grants left after a revoke** (operator tool): `revoke` refuses a client's live tokens
  everywhere but left the users' consent grants, the accesses they created and the client's
  `client_credentials` tokens in place. `node bin/oauth-client.js purge-grants <clientId> --yes`
  deletes them on a core, with the CMC data-grants the client's sessions are bound to; `revoke`
  and `suspend` print it as the next step.
- **A consent could grow a grant past the platform bound** (hardening): the bound on the
  permission entries of one authorization applied to each request, not to the grant a consent
  leaves, so a consent page that never asked for the composed offer could grow a grant past it by
  repeated consents. `/oauth2/authorize/accept` now refuses a consent whose resulting grant exceeds
  the client's entry ceiling (`400 invalid_scope`, `grant-too-large`), writing nothing, and the
  signed-in offer refuses such a re-consent too.
- **Client logos from listed hosts only** (hardening): the consent offer handed the consent page
  any logo URL stored for a client, `http` included, so the user's browser fetched it from that
  host. A logo is now served only when it is `https` on a host of the new `oauth.logoHosts` list;
  `--logo-uri` is refused otherwise, and a stored non-https logo is removed at the client's next
  `update` or `rotate-secret`.
- **Consent-screen texts** (hardening): the client names and descriptions shown on the consent
  screen refuse control and direction-override characters, which could make a name read as
  another; a registry client's offer is bounded (256 KiB of JSON, labels included, where
  `entryLabels` had no bound).
- **Redirect URIs with a control character** (hardening): the URL parser drops tabs and newlines,
  so a presented redirect URI containing one could match a registered URI and then fail as the
  redirect's `Location`. Such a URI is now refused.
- Not security fixes, listed for operators: the setting `oauth.requireAppAccountMfa` is removed:
  it was never enforced, so a core that set it did not require multi-factor authentication on
  app accounts, and such a core now logs a warning at boot; the platform integrity check reports
  orphan rows on SQLite too.
- **Operator action:** before deploying, set `oauth.logoHosts` on every core (identical everywhere)
  if any registry client has a logo, or no logo is served; after deploying, add `--approve` to the
  `update` commands that change a vetted field of an active registry client (otherwise the client
  moves to `review` and is refused until approved), and run `purge-grants` on each core after a
  `revoke`, or after a `suspend` whose users' grants should go too.

### Fixed in 2.0.0-rc.72 (deployed)

2.0.0-rc.72 makes backup restore aware of multi-core routing, has a restore withdraw the stopped
erasure of the accounts it restores, adds faster SQLite audit export pages and lets the chat and
collector streams of an ended consent relationship be deleted. These are described in
`CHANGELOG-v2.md`. The review of backup restore on multi-core platforms, of the mails sent to an
account's stored address and of the background work of an account being erased, made alongside
them, found the following in earlier releases.

#### A whole-backup restore gave a unique value that had changed hands back to the restored account

- **Severity:** Medium (impact: sign-in to another account for the value's current holder; low
  likelihood: it needs the operator to restore a whole backup older than the change of hands of an
  email or SSO binding, and the holder to be one who signs in by SSO for the first time or is found
  by an email lookup). Affected: 2.0.0-rc.71 and earlier releases with whole-backup restore.
- **What could happen:** a whole-backup restore wrote the backup's platform rows as they were. A
  value that another account had taken since the backup (an email the backed-up account gave up,
  an SSO binding) went back to the restored account: the value's current holder signing in by SSO
  for the first time was linked to, and logged into, the restored account, and lookups by email
  answered the restored account. The same restore also wrote the platform rows of accounts it did
  not restore, and on a multi-core platform could restore an account the platform routes to another
  core.
- **What changed:** a value held by another account stays with it (the restore logs the fields and
  accounts concerned and counts them in its report); only the restored accounts' platform rows are
  written; an account routed to another core is refused (`--user`) or treated as a conflict (whole
  backup) before anything is written.
- **Operator action:** none beyond the upgrade. A restore made with an earlier release may have
  re-pointed such values: the restore report of that run, or `bin/reconcile-user-cores.js --emails
  --dry-run` for emails, shows the accounts concerned.

#### Password-reset mails of a restored account could reach the new holder of its old address

- **Severity:** Medium (impact: a reset link for the account in the hands of another person, which
  is an account takeover; low likelihood: it needs an account restored from a backup older than a
  change of hands of its email, and that address registered since by someone else). Affected:
  2.0.0-rc.71 and earlier releases.
- **What could happen:** a restored account kept the email stored in its backup. When that address
  had changed hands, the platform reserved it for another account, but the password reset (and the
  MFA-change and account auto-deletion notices) still mailed the stored address, so its new holder
  received a reset link for the restored account. A `--user` restore also wrote no email row at
  all, so the restored account's address was not reserved and anyone could register it, which
  then led to the same case.
- **What changed:** no password-reset mail, MFA-change notice or account auto-deletion notice is
  sent to an address another account holds (in cleartext mode three spellings of the address are
  looked up); the caller of a reset gets the same answer as when the mail is sent, and a warning
  names the account. A `--user` restore now writes the account's platform rows, a value another
  account holds staying with it. The restore report lists the restored accounts whose email
  another account holds.
- **Operator action:** on each core where accounts were restored with `--user` by an earlier
  release, run `node bin/reconcile-user-cores.js --emails --dry-run`, then without `--dry-run`: it
  claims the missing email rows (never over another account) and lists the accounts whose email
  another account holds; change those accounts' email.

#### An account erased during a consent operation kept a record holding a peer's capability token

- **Severity:** Low (erasure completeness: the record was invisible through the API and never
  processed; it needs an account erased within the seconds a CMC accept or refuse reads the
  requester's offer). Affected: 2.0.0-rc.71 and earlier releases with the CMC plugin.
- **What could happen:** when the account was erased while that read ran, the plugin then wrote a
  retry record for the erased account holding the trigger's content, the requester's invite URL
  with its token included. On PostgreSQL it stayed as an `events` row of a deleted account; on
  SQLite with `audit.onUserDelete: keep` it re-created an events database in the directory kept
  for the audit. The erasure was therefore not complete, and a peer's capability token outlived it.
- **What changed:** the work that runs after a request (dispatch, retry loop, member sweep, the
  follow-ups of access, delegation and stream changes) writes nothing for an account that no longer
  exists or whose erasure has started; the write is dropped and logged without its content. Known
  residue on SQLite with `audit.onUserDelete: keep`: late reads can re-open empty databases (no
  row) in the kept directory. Closed in 2.0.0-rc.90 (see that release below).
- **Operator action:** records left by earlier erasures are not removed automatically. On
  PostgreSQL,
  `SELECT user_id, id FROM events WHERE type = 'cmc-internal/retry-cmc' AND user_id NOT IN (SELECT user_id FROM users_index) AND user_id NOT IN (SELECT user_id FROM account_erasures);`
  lists them; delete those rows (the requester can also invalidate its invite). Since 2.0.0-rc.90,
  `node bin/reconcile-user-cores.js --cmc-retries` lists them and, with `--apply`, deletes them,
  replacing this query. On SQLite with `audit.onUserDelete: keep`, the files of an erased account's
  directory other than its `audit-*` files are leftovers and may be removed.

#### Lower-severity fixes in 2.0.0-rc.72

- **A change of a registry client's launch types was not vetted** (completion step of the 2.0.0-rc.71
  vetting status): the core does not act on launch types, but an extension may grant on them, so
  `bin/oauth-client.js update --launch-type` on an active client gave it what the extension grants
  without the operator's approval. It is now a vetted change (the client moves to `review` unless
  the command carries `--approve`), and `update` says when it narrows what a client may be granted,
  with the `purge-grants` step that ends the grants given before.
- **A withdrawn `refresh_token` grant type did not stop refreshes** (completion step of the client
  lifecycle): a registry client whose grant types no longer listed `refresh_token` could still
  refresh the chains issued before. Such a refresh is now refused (`unauthorized_client`).
- **Deletion on a multi-core platform removed another core's platform rows**: deleting or erasing
  an account removed the platform rows of its username even when the platform routes that name to
  another core, whose account of the name lost its routing, email and other unique values. A name
  routed elsewhere now keeps them.
- Reported through the public issue tracker, not counted: the chat and collector streams of an
  ended consent relationship could not be deleted, so the former counterparty's messages could not
  be erased by the account (open-pryv.io#166); they can now be deleted once no relationship access
  serves them.
- Not security fixes, listed for operators: a restore withdraws the stopped erasure of the
  accounts it restores (before, the next sweep erased a restored account again); the release notes
  give the query that finds the records left on accounts restored earlier.
- **Operator action:** run `bin/reconcile-user-cores.js --emails` as above; look for leftover CMC
  retry records and leftover erasure records with the queries in `CHANGELOG-v2.md`; add `--approve`
  to `update --launch-type` on vetted clients; run `purge-grants` for a client whose launch type was
  removed in an earlier release.

### Fixed in 2.0.0-rc.73 (deployed)

2.0.0-rc.73 adds OAuth token exchange for resource servers, with sessions bound to the resource
server they were issued for (`oauth.audienceBoundSessions`), and adapter routes; it serves the OAuth
endpoints on a vanity issuer host of a platform with the embedded DNS and completes the backup
restore work of 2.0.0-rc.72. These are described in `CHANGELOG-v2.md`. A follow-up review of email
uniqueness in cleartext PII mode and of backup restore, made alongside them, found the following in
earlier releases.

#### In cleartext PII mode, an email address was unique only as written

- **Severity:** Medium (impact: a password-reset link for an account in another person's inbox,
  which is an account takeover; low likelihood: it needs a platform run with `platform.piiMode:
  cleartext`, the opt-out of the default hashed mode, and an address held by one account and
  written in another case by another). Affected: 2.0.0-rc.72 and earlier releases run in cleartext
  mode.
- **What could happen:** on a platform run with `platform.piiMode: cleartext`, an email address was
  unique only as written: another account could register, add or be sent a verification code or
  link for an address an account held, written in another case, and a password-reset mail for an
  account could reach the inbox of another account holding its address in another case. The check
  added in 2.0.0-rc.72 that sends no reset or notice mail to an address another account holds looked
  up three spellings of the address, not every one.
- **What changed:** an address is compared in any case, and without surrounding white space, on
  every check (registration and its email challenge, the availability check, an email change,
  adding an email and its resend, the `/system` reservations, a restore), and nothing is mailed to
  an address another account holds in any spelling. Hashed mode, the default, already compared the
  normalised address and is unchanged.
- **Operator action:** on a cleartext platform, run `node bin/reconcile-user-cores.js --emails
  --dry-run` on each core: it lists the accounts whose address another account holds in another
  case and names that other holder. Change the email of one account of each pair: until then
  neither gets a password-reset, MFA-change or auto-deletion mail, and the auto-deletion sweep
  treats each as an account without an address, so resolve the pairs before its next pass. Hashed
  platforms need no step.

#### Lower-severity fixes in 2.0.0-rc.73

- **A unique platform value holding `/` was cut at its first `/` when read back** (an email local
  part such as `a/b@example.com`, an identity provider subject such as `https://idp.example/u/1`):
  deleting the account removed the row of the cut value and left the real one, so the address or
  the subject stayed reserved for an account that no longer existed (in cleartext mode, the address
  itself stayed stored), and backups exported the cut value. Both platform engines now read the
  value whole.
- Reported through the public issue tracker, not counted: on a platform with the embedded DNS, the
  OAuth endpoints, the third-party sign-in routes and the account creation and deletion routes
  answered 404 on a vanity issuer host such as `auth-eu.<domain>`, whose first label was read as a
  username, and that label could be registered as a username (open-pryv.io#167). These routes are
  now served on every host the core answers, the issuer's label is refused as a username, and
  `bin/check-config.js` checks the issuer host.
- Not security fixes, listed for operators: a `bin/backup.js --restore --verify-integrity` rollback
  now removes the accounts the restore created (it left them without data, their name and address
  still taken); a single-account backup now carries the account's SSO bindings.
- New in this release, not findings: adapter routes forward `/adapter/<name>/` on every host to a
  sidecar on the same host, and the core authenticates nothing on those paths (section 3.2; off
  unless configured); OAuth token exchange lets a resource server exchange the token a user's
  client sent it, and `oauth.audienceBoundSessions: true` refuses at the data API the sessions
  issued for a resource server (off by default in this release; a later release is planned to turn it
  on by default; done in 2.0.0-rc.82).
- **Operator action:** run `bin/reconcile-user-cores.js --emails --dry-run` on cleartext platforms
  as above. Before configuring an adapter route, read `docs/adapter-routes.md`: the sidecar must
  authenticate every request, and its port must not be reachable from outside the host.

### Fixed in 2.0.0-rc.74 (deployed)

2.0.0-rc.74 adds OAuth2 client metadata documents: a client may name itself, as `client_id`, by
the https URL of a document it publishes, and the core serves it with the reach of a template the
operator sets (off unless configured). It also accepts `RS256` client assertions. These are new
features, described in `CHANGELOG-v2.md`, not fixes. The review of the client revoke made
alongside them found the following in earlier releases.

#### A revoked OAuth2 client's codes and refresh tokens worked again once its id was registered again

- **Severity:** Low (it needs the operator to register again, under the same id, a client they
  revoked; the gain is the revoked client's own grants, not access to another account). Affected:
  2.0.0-rc.73 and earlier releases.
- **What could happen:** `bin/oauth-client.js revoke` refused the client's live sessions and
  removed the client. When the operator later registered a client under the same id, the refresh
  tokens issued to the revoked client, and the authorization codes issued in the minutes before the
  revoke, were accepted again and minted new sessions, and the users' earlier consents were reused
  without asking them.
- **What changed:** a revoke is a point in time: no authorization code, refresh token, session or
  consent issued for that client id before it is honoured again, whatever is registered under the
  id later. The users of a client registered again are asked for a new consent. The revoke time
  carries a five-second margin against clock differences between the host that ran `revoke` and
  the cores.
- **Operator action:** none beyond the upgrade. Keep the host that runs `bin/oauth-client.js` and
  the cores NTP-synced.

#### Lower-severity fixes in 2.0.0-rc.74

- **An access permission on a trashed stream of another data store untrashed a local stream**
  (data stores that support trash only; the stores shipped with the server do not): an access
  created with a permission naming such a stream (`:<store>:<id>`, with `defaultName`) took a local
  stream with the same id out of the trash instead, or failed when there was none. The stream is
  now taken out of the trash in its own store.
- **The OAuth endpoints and the discovery documents answer CORS with their own policy**
  (hardening): any origin, no credentials, a fixed list of methods and headers. They answered the
  API's CORS before, which echoed the caller's origin on a preflight and added
  `Access-Control-Allow-Credentials: true`.
- Not security fixes, listed for operators: on a multi-core platform, the consent of an account
  served by another core answers `421 wrong_core` with that core's URL instead of a sign-in loop
  (the answer says no more than the wrong-core answer of the account routes already says); server-created
  streams carry the tracking properties the stream schema requires; with `platform.piiMode:
  cleartext`, the lookups of the account holding an email find it in any case; a Socket.IO client
  no longer loses its change notifications when it connects while another client of the account
  leaves.
- New in this release, not findings: OAuth2 client metadata documents (section 3.2): with
  `oauth.clientMetadataDocuments` turned on, the core fetches a document from the client's host
  (https only, no redirect followed, private addresses refused, size, time and rate bounds), takes
  the client's name and redirect URIs from it and what the client may be granted from the
  operator's template only; such a client gets no introspection, no token exchange and no allowed
  feature, and the consent screen must show the document's host next to the client's name. With
  `mode: any`, any party can present a client to the consent screen: the host shown, the template,
  the deny-list and the fetch bounds are the controls.
- **Operator action:** before turning on `oauth.clientMetadataDocuments`, read `docs/oauth2.md`
  (client metadata documents), prefer `mode: allowList`, and make sure the consent UI shows the
  client's host.

### Fixed in 2.0.0-rc.75 (deployed)

2.0.0-rc.75 adds per-user resource addresses for OAuth2 (an audience entry
`https://{username}.<host>/...` names each account's own address and is bound at consent to the
signed-in account; token exchange accepts `subject_token_resource`) and names the addressed account
to adapter sidecars on per-user hosts. These are new features, described in `CHANGELOG-v2.md`, not
fixes. The review made alongside them found the following in earlier releases.

#### Lower-severity fixes in 2.0.0-rc.75

- **A name another core of the platform answers itself could be taken as a username** (platforms
  with several cores; hardening): each core refused, at registration and at a username change, its
  own `dns.staticEntries` keys and its own OAuth issuer label, but not those of its siblings unless
  they also existed as runtime DNS records. Such an account was unreachable at its host (the DNS
  answers these names first) and its name could be read as an account where the platform meant its
  own service. Every core now advertises these names to the others, refuses them as usernames and
  never reads them as an account's host. An account created under such a name by an earlier
  release is kept; it has no per-user host.
- Not security fixes, listed for operators: `accesses.checkApp` reads `:local:<id>` as `<id>`, as
  `accesses.create` stores it (an app requesting it was asked for consent again at every sign-in).
- New in this release, not findings: per-user resource addresses and adapter routes on per-user
  hosts (section 3.2). The core binds a per-user audience to the signed-in account at consent and
  refuses one naming another account or a name the platform answers itself; on a per-user host it
  sets `X-Adapter-Name` and `X-Adapter-Base` itself and drops every client-sent copy, in any `-` /
  `_` spelling, a trusted proxy's included, and it recognises only one label under `dns.domain`, so
  no address under a domain the platform does not own reaches a sidecar. The two headers are an
  address, not an identity: the sidecar authenticates the token and checks that its audience is
  `X-Adapter-Base` plus its own path. A core of an earlier release forwards client-sent copies of
  the two headers, and an ingress that routes adapter paths around the core sets neither: through
  such an ingress every request is a platform address.
- **Operator action:** upgrade every core before adding per-user audience entries to OAuth2
  clients (an older core matches them to nothing); upgrade each core before the adapter sidecar
  next to it starts reading `X-Adapter-Name` / `X-Adapter-Base`; where per-user addresses are
  wanted, let the core forward adapter paths (`docs/adapter-routes.md`, "Behind nginx").

### Fixed in 2.0.0-rc.76 (deployed)

2.0.0-rc.76 adds address aliases: addresses of an account other than its username, which its owner
mints and an OAuth2 grant adopts at consent. This is a new feature, described in
`CHANGELOG-v2.md`, not a fix. The review made alongside it found no defect in earlier releases.

#### Lower-severity fixes in 2.0.0-rc.76

- Dependency update, not an audit finding: `html-to-text` 10 under `email-templates` replaces
  `deepmerge` 4.3.1 (GHSA-gcqx-w48m-w2h4, low: prototype poisoning in `mergeObject()`, no patched
  `deepmerge` release). `npm audit --omit=dev` reports no advisory for this release.
- Not security fixes, listed for operators: an adapter sidecar that answers before reading a large
  upload (a `401` ahead of the body, for example) could reach the client as `502 adapter <name>
  unreachable`; its own answer is relayed now. The status code was wrong; nothing else was exposed.
- New in this release, not findings: address aliases (section 3.2). The server chooses the name
  (`a-` + 8 lower-case letters or digits; nothing is taken from the request), at most 10 per
  account, through methods that only the owner's personal token can call. An address alias is an
  address of the account like its username: the platform routes it to the account's core and the
  embedded DNS answers it. An OAuth2 consent at an address alias adopts it for that client's grant
  only: one grant per alias; an alias another grant holds, another account's alias and a former
  username are refused (`403 audience-account-mismatch`). The tokens of an adopted grant are used
  at that address only and their subject is the alias, never the username. Signing in at an
  address alias, or using a token there that does not carry it, is refused. Deleting an alias
  releases the name first, then withdraws the grant that holds it (its sessions and refresh chains
  end); a consent adopting it at that moment is refused. A consent at the username over a grant
  that adopted an alias is a change of subject the user must acknowledge. A new username of the
  alias shape is refused, so no account can take such a name; a former username of that shape (an
  account renamed before this release) is read as an address alias of its account.
- **Operator action:** right after the upgrade, before account owners mint address aliases, run
  `node bin/reconcile-user-cores.js --address-alias-shape` on each core (read only). Zero usernames
  and zero aliases of that shape is the expected result; an alias it lists is a former username,
  now an address alias of its account (listed to the owner, adoptable by an OAuth2 consent).

### Fixed in 2.0.0-rc.77 (deployed)

2.0.0-rc.77 adds an opt-in per-user OAuth2 issuer (`oauth.perUserIssuer`, off by default). This is
a new feature, described in `CHANGELOG-v2.md`, not a fix. The review made alongside it found no
defect in earlier releases.

#### Lower-severity fixes in 2.0.0-rc.77

- A streamed call (`events.get` and other calls answered as a stream) that the client cut short
  was audited, and counted, as a successful call, although its result was never delivered whole;
  a store failing on its first row was counted as a success too. It is now audited as an error
  (`audit-log/pryv-api-error`, error id `client-closed-request`, never sent to a client) and
  counted by how it ended. The audit trail recorded the call; only its outcome was wrong.
- Not security fixes, listed for operators: HF points written through a former username right
  after a username change are gathered under the new one (they were read under neither name until
  the next change); `bin/reconcile-user-cores.js` keeps the routing row of a registration in flight
  (it could free a name for another core for a moment) and no longer needs the API stopped.
- New in this release, not findings: the per-user issuer (section 3.2). Off, nothing changes. On,
  a request at an account's own host is served by the issuer of that host: the authorization, its
  code and refresh token, the id_token and client assertions are bound to it (`invalid_grant` or
  `issuer-mismatch` elsewhere), and only the account the host names (its username, or a consent
  adopting the address alias of that host) consents there (`403 audience-account-mismatch`,
  audited `issuer-account-mismatch`). Introspection, revocation and the token exchange keep the
  configured issuer.
- **Operator action:** none beyond the upgrade. Before turning `oauth.perUserIssuer` on, make the
  consent UI accept `pryvApi` on every account host and turn it on on every core: turning it off
  later, or leaving one core off, ends the refresh chains issued at a per-user issuer.

### Fixed in 2.0.0-rc.78 (deployed)

#### Lower-severity fixes in 2.0.0-rc.78

- The public email lookups (`GET /reg/{email}/check_email`, `/reg/{email}/username`,
  `/reg/{email}/uid`, `/reg/cores?email=`, and the registration email gate's challenge for an
  address that has an account) answered at request rate, so a client could test many addresses,
  and the username routes map an address to a username. They now share one budget per client
  address (an IPv4 address, or the /64 of an IPv6 one): 30 requests a minute through them
  together, then `429` with `Retry-After`. The budget is counted per core and fails open when its
  store cannot answer. `auth.emailCheck` and `auth.cores` are refused inside a batch call and over
  socket.io, as the credential methods already were, so the budget cannot be bypassed there.
  Residual: registration still answers that an address is taken.
- Two accepts written at the same moment by two different people on one single-use consent link
  could both pass the link's check and both open a relationship, since the link only turned
  consumed once the first accept was handled. The first accept now takes the link as it is
  written (a claim held a short while in the core's shared store); another accepter is refused as
  consumed. An open-link invite is unchanged. Since 2.0.0-rc.101 an accept retried by the consent
  retry loop is held to the same rule, and a consumed link records which relationship consumed it.
- **Operator action:** none beyond the upgrade; a client that tests many addresses in a burst (a
  bulk import, a sign-up form that checks on each keystroke) must throttle or handle the `429`.

### Fixed in 2.0.0-rc.79 (deployed)

2.0.0-rc.79 changes a limit rather than fixing one: the group-account member access budgets (a
membership reading many patients). The review made alongside it found no defect in earlier
releases.

#### Lower-severity fixes in 2.0.0-rc.79

- A member access request whose event could not be stored after the write-time check (an event id
  already taken, a storage error) kept its patient's in-flight lock for a minute and the request's
  share of the budget: during that minute the membership could not open that patient. Both are now
  released on the failure.
- Not security fixes, listed for operators: asking again for a patient once the previous member
  access had expired failed (`409 item-already-exists` from the patient's core); the expired access
  of that name is now deleted through the grant and a new one minted. A live access holding the
  name is never deleted. `Access-Control-Expose-Headers` now lists `Retry-After`, so a browser
  client can read the wait of a `429`.
- Changed in this release, not a finding: each membership has two budgets counted for the whole
  core (new member accesses: 5000 at once, then `ratePerMinute`, now 1000 a minute; requests of any
  kind: 10000 at once, then 3000 a minute); asking again for a live access spends no new-access
  budget, and a spent budget answers `429` with `Retry-After`. Before, every request counted, 30 a
  minute per membership and per worker process. The budgets pace a membership; they do not bound
  what it may read: a membership that may read a patient may read all of its patients, and what
  ends the exposure of a misused membership is its expiry and its revocation (the patient's audit
  log names the member on every read). One `info` log line marks a membership past half its
  new-access burst, for operators who alert on bulk reads.
- **Operator action:** where `cmc.memberAccess.ratePerMinute` was tuned to be strict, set
  `cmc.memberAccess.mintBurst` too (the former "at most N from idle" is `mintBurst: N`).

### Fixed in 2.0.0-rc.82 (deployed)

2.0.0-rc.82 changes a default rather than fixing a defect.

- Changed in this release, not a finding: `oauth.audienceBoundSessions` defaults to `true`. The
  direct use at the data API of a token issued for a resource server, described with 2.0.0-rc.73
  as off by default, is now refused by default: such a token works only through the resource
  server's token exchange. Sessions minted before the upgrade keep working until they expire or
  refresh. The residual is a core where the operator sets `false` explicitly; the boot log names
  the clients concerned on such a core, and on a core where a client may obtain such tokens while
  no resource server is registered for token exchange.
- **Operator action:** on a core where a resource server does not exchange yet, set
  `oauth.audienceBoundSessions: false` explicitly before upgrading; otherwise none beyond the
  upgrade.

### Fixed in 2.0.0-rc.85 (deployed)

2.0.0-rc.85 is a security release for platforms on the SQLite storage engine. It ships the move of
that engine's queries to bound values, planned in section 5 since the first revision. The review of
how the engine builds its queries and matches stream ids, made alongside that work, found the
following in earlier releases. PostgreSQL platforms are not affected by them; they get only the
stream-id rule of the third item.

#### On SQLite, a stream named `..` gave an access the events of the account's other streams

- **Severity:** High (SQLite storage engine only; an app or shared access allowed to create a
  stream, that is holding `manage` on one of the account's streams). Affected: 2.0.0-rc.84 and
  earlier releases on the SQLite engine.
- **What could happen:** the SQLite engine tags every stored event with the id `..` and found the
  events of a stream by full-text matching, so a stream query naming `..` matched every event of
  the account. `..` was not a reserved stream id: an access allowed to create a stream could create
  one named `..` under a stream it manages, which its event reads then covered, and these reads
  returned the events of the account's other streams too, beyond the access's permissions. Once
  such a stream existed, every access allowed to read its parent stream got the same events, a
  read-only one included. The exclusions applied to every read (internal plugin streams, shared
  secrets, e-mails, the streams the access is refused) still held, and account fields were not
  reachable this way. With the PostgreSQL engine `..` was an ordinary id and returned nothing
  extra.
- **What changed:** `..` is a reserved stream id (`streams.create` answers `invalid-item-id`, on
  every storage engine), and the SQLite engine compares stream ids whole: `..` and the empty id
  match no event.
- **Operator action:** none beyond the upgrade. A read-only check for past use is recommended on
  SQLite cores: a stream whose id is `..` (writing an event into an existing one is refused after
  the upgrade); any hit is handled case by case. The maintainers ran this check on the platforms
  they operate before the deploy and found none.

#### On SQLite, stream ids were matched without regard to letter case

- **Severity:** Medium (SQLite storage engine only; an account holding two streams whose ids
  differ only by case, and an access allowed on one of them and not the other). Affected: every
  release on the SQLite engine before 2.0.0-rc.85.
- **What could happen:** stream ids are case-sensitive in the API (`diary` and `Diary` are two
  streams), but with the SQLite engine `events.get` and the stream scope of an access matched them
  in any case: an access allowed on `diary` also read the events of `Diary`.
- **What changed:** stream ids are compared whole and case-sensitively, as the PostgreSQL engine
  always did, the audit store included. With the SQLite engine, the children of `:_audit:actions`
  are now listed with the method's own spelling (`:_audit:action-callBatch`, previously
  `:_audit:action-callbatch`), and an audit query needs that spelling.
- **Operator action:** none for the fix. An access permission stored on a lower-cased
  `:_audit:action-` id (copied from an earlier listing) grants nothing after the upgrade: before
  upgrading a SQLite core, look for permissions whose `streamId` starts with `:_audit:action-` and
  is not an exact method id, and give them the method's spelling. The maintainers ran this check
  on the platforms they operate before the deploy and found none.

#### On SQLite, a stream id holding a space filed its events into other streams

- **Severity:** Medium (SQLite storage engine only; a caller able to create a stream under the
  consent plugin's app area, `:_cmc:apps`). Affected: 2.0.0-rc.84 and earlier releases on the
  SQLite engine.
- **What could happen:** the SQLite engine stores the stream ids of an event as one text separated
  by spaces. `streams.create` kept a path-style id (`:_cmc:apps:...`) as given, a space included, so
  the events written into a stream `:_cmc:apps:x a` were stored, and read back, as filed in both
  `:_cmc:apps:x` and `a`: they appeared in stream `a`, readable by the accesses scoped to it and
  returned by its queries. This was a write into a stream the caller held no permission on.
- **What changed:** `streams.create` answers `invalid-item-id` for an id holding whitespace or a
  control character, and for the id `..`, on every storage engine; a CMC membership offer naming
  such a stream id is refused (`cmc-membership-permissions-invalid`), since accepting it creates
  the stream. With the SQLite engine, writing or restoring an event whose stream id is empty, `..`,
  or holds a space or NUL is refused with an error naming the event. **Breaking** only for a client
  that created such ids; existing streams are unchanged. A backup taken from a PostgreSQL platform
  (or a v1 export) that holds such an id does not restore onto SQLite until the stream is renamed.
- **Operator action:** none for the fix. Before upgrading a SQLite core, look for stream ids
  holding whitespace: writing an event into such a stream is refused after the upgrade, and its
  events stored earlier stay filed under each part of the id. The maintainers ran this check on the
  platforms they operate before the deploy and found none.

#### Lower-severity fixes in 2.0.0-rc.85

- **SQLite query values are bound** (planned at revision 1, section 5): the SQLite events and
  audit queries carried their values as quoted and escaped SQL text; every value is now a bound
  parameter (condition values, JSON paths, `LIKE` patterns, the full-text argument, paging), and
  column names are checked against the events schema. No injection path through the escaped form
  was found (section 4.1); binding removes the dependence on escaping.
- **The SQLite stream filter matched part of a longer id** (Low): full-text matching found a stream
  id inside a longer one, so `abc` matched an event of a stream `abc/def`. Full text is now only a
  prefilter, and the stored ids are compared whole; an id holding no letter, digit or `-_:.` (such
  as `/`) now finds its events (it found none).
- Not security fixes, listed for operators: with the SQLite engine, `%` and `_` in a `types` class
  (`note_x/*`) are literal characters, no longer wildcards, and `/*` alone is an exact type, not a
  class; the SQLite audit store rebuilds its list of access and action children once per file at
  its first open (no migration, no configuration change). A client that stored an audit child id
  from an earlier listing must list again.
- **Operator action:** none beyond the upgrade; the checks of the items above concern SQLite cores
  only.

### Fixed in 2.0.0-rc.86 (deployed)

2.0.0-rc.86 carries no new counted finding. It ships the backup step planned in section 5 since the
first revision (the second step of the 2.0.0-rc.51 backup finding) and completes the 2.0.0-rc.43
cache item; each was reviewed independently before merge, and the reviews made alongside found the
lower-severity items listed last.

#### Encrypted backups: authenticated files and signed runs

- **Completes** the 2.0.0-rc.51 finding "Incremental backups overwrote the full backup they
  continued" (High; not counted again).
- **What changed:** each backup run's manifest now lists every file with its size and hash, and the
  manifest is bound to its run; an encrypted file ends with a marked final block and each block is
  tied to its file, position and run. A restore refuses a run whose files were added, removed,
  changed, swapped between accounts or cut at a block boundary, and a `chain.json` entry that
  disagrees with the run's manifest. With a recipient public key the host holds no decrypt secret,
  so authenticity against a writer who holds that public key comes from an optional Ed25519
  signature of each run (`--signing-key` at backup, `--signing-pubkey` at restore; the backup warns
  when it is not signed). Runs written by earlier releases are restored as before and reported as
  unverified; a run of an earlier release appended after a run of this one is refused. The server
  now reads at-rest envelopes (TLS and ACME keys, authenticator secrets, observability credentials,
  transfer identities) that carry authenticated data naming their purpose and row, with the tag
  length pinned; it writes them since 2.0.0-rc.90, once every core can read them. The bootstrap
  bundle is authenticated with its version, salt and nonce from this release on.
- **Operator action:** none for existing backups, which restore as before. Keep the backup
  directory for the backup only: a file the backup did not write is refused at restore (files that
  operating systems and storage appliances create by themselves are ignored with a notice), and a
  backup refuses to start in a directory that holds other files. With a recipient public key, sign
  the backups: generate an Ed25519 pair once, pass `--signing-key` at backup and `--signing-pubkey`
  at restore and `--inspect`; a chain is signed from its full backup on, so start signing with a new
  full backup into a new directory. A backup written by this release is restored with this release
  or later; after going back to an earlier release, start a new chain in a new directory. On a
  multi-core platform, a new core must run this release or later to read a bootstrap bundle, and
  every core must run this release or later before 2.0.0-rc.90, which writes the new at-rest
  envelope, is deployed on any of them.

#### Cache invalidation between the processes of a core

- **Completes** the 2.0.0-rc.43 finding "Cached accesses could outlive their deletion or narrowing"
  (Medium; not counted again). Since that release every cached value has a maximum age
  (`caching.accessMaxAgeSeconds`, 60 s by default); the review of what still rested on that maximum
  age alone found the cases below, each bounded by it.
- **What could happen:** a process could keep, until its maximum age, an access, a stream tree or a
  username mapping whose invalidation it missed, so a deleted or narrowed access could keep working
  on that process for up to that age: when the value was read while the process was subscribing to
  its account's invalidations, before the broker had registered the subscription; when the broker
  was stalled without closing its connections; when the invalidation was published by a process
  that was disconnected from the broker at that moment (it was dropped); when a process stopped
  following an account that it still served from its cache; and, for usernames, when a lookup
  straddled a rename or a deletion.
- **What changed:** the broker acknowledges each subscription, and a value read from storage is
  cached only if its account's subscription was acknowledged before the read started; each process
  pings the broker every second and suspends its caches (every request reads storage) when about
  5 s pass without an answer, until the broker answers again; an invalidation published while its
  process is disconnected is sent once the connection is back; an account no longer followed has its
  cached accesses and streams dropped; the username map takes the same guard, and account deletion
  clears the account's cache entries again once every removal has completed. Debug logs of the
  message bus no longer print message payloads (an invalidation carries the token of an access that
  is still valid).
- **Residual:** a process holds at most 10000 invalidations while disconnected; beyond that the
  oldest are dropped, with a warning, and the values they concerned are bounded by the maximum age
  again.
- **Operator action:** none. The first request for an account in each process now reads storage;
  the next ones use the cache.

#### Lower-severity fixes in 2.0.0-rc.86

- **A custom data store named after a built-in store came within reach of `*` permissions** (Low; a
  configuration error only; custom data stores are outside the scope of this review, section 2.3). A
  `custom.dataStores` entry whose id was that of a built-in store (`local`, `account`, `_audit`) did
  not replace the built-in store, but its id was added to the stores that a `*` permission covers,
  so with an entry named `account` or `_audit` an access holding `*` reached the built-in account
  or audit store. Such an entry is now not loaded, and a boot warning names it, unless it sets
  `override: true`; it then replaces the built-in store and, like the built-in, is not covered by
  `*`.
- **A full backup re-created the directory of an account erased while it ran** (Low; closes the
  backup residual noted under 2.0.0-rc.53): `bin/backup.js` runs in a process of its own, which does
  not hear of an erasure, so an account erased during a full backup was backed up empty and its
  directory and empty databases were created again on disk (no account data). Such an account is
  now left out of the run.
- **A large SQLite account could hold an API worker** (Low; availability, SQLite storage engine): a
  page of events over a stream filter that most rows of a large account meet (for example the audit
  trail of every access, `streams: [':_audit:accesses']`, over a million rows) read every matching
  row before applying the page size, about 10 s during which the worker answered no other call. Such
  a page is now read in time order and stops at its end (about 0.1 s), with the same results.
- **Backups:** two runs finishing together into the same directory no longer race on `chain.json`
  (the second is refused and left aside, as an overlapping run already was); new passphrase-encrypted
  backups use a stronger key derivation (scrypt N = 2^17).
- Not security fixes, listed for operators: on SQLite, a call that reached an account's database
  while the server was closing it could fail with `unexpected-error` (HTTP 500), and an event written
  into a stream whose id holds a space (created before 2.0.0-rc.85) answered HTTP 500 instead of
  `invalid-parameters-format`; a restore that failed while writing an account left it half-restored
  (what was written is now cleared and the account removed from the core's index); `--inspect`
  answers FAILED instead of UNKNOWN for a damaged manifest of a backup written before chains;
  `POST /reg/records` and `DELETE /reg/records/{subdomain}` answer a storage failure with
  `unexpected-error`.
- New in this release, not a finding: `audit.getSummary` (activity counts of the account's audit
  trail), for personal accesses only, with a bounded range, one summary at a time per account and a
  few at once per server (`too-many-requests` otherwise).
- **Operator action:** check the boot log for a warning naming a `custom.dataStores` entry; set
  `override: true` on it if it is meant to replace the built-in store, otherwise rename it.

### Fixed in 2.0.0-rc.87 (deployed)

2.0.0-rc.87 carries no new counted finding. It ships two items of the limits work planned in
section 5 since the first revision, and cuts the session of a composed OAuth2 re-consent to the
request; each was reviewed independently before merge.

#### Time limits on the PostgreSQL work of API requests

- **Planned in section 5** since the first revision ("database statements have no default
  timeout"); not a counted finding.
- **What could happen:** a statement issued while serving an API request ran for as long as it
  took, holding its database connection even after the client had gone away, so a few expensive
  reads made with a valid credential could occupy a worker's connections (availability).
- **What changed:** with the PostgreSQL engine, such a statement is stopped after
  `storages.engines.postgresql.statementTimeoutMs` (30000 ms by default) and a transaction left idle
  is closed after `idleInTransactionTimeoutMs` (60000 ms by default); the request answers
  `503 api-unavailable` and one warning line names the request and the statement (truncated, never
  its parameters). A streamed response is limited per batch of rows, so a long download is not
  stopped by the time its client takes to read it. Schema migrations, the command-line tools,
  account deletion, the background jobs and `system.checkPlatformIntegrity` are not limited; the
  limits apply to the API, HFS and previews workers of the clustered server.
- **Residual:** the limit bounds how long one request occupies a connection, not how many slow
  requests one account sends in a row (a per-account cap on requests in flight, planned in section 5
  at this release, ships in 2.0.0-rc.90). The single-process entry points and the SQLite engine have
  no statement time limit.
- **Operator action:** behind a connection pooler (for example PgBouncer), check before upgrading
  that it passes both connection parameters, or set both keys to `0` and set the limits on the
  database role instead. Leave room for 2 more connections per pool of each worker in
  `max_connections`. `0` switches either limit off.

#### Password checks: a bounded number at a time per API worker

- **Planned in section 5** since the first revision (resource quotas); not a counted finding.
- **What could happen:** password hashing and verification, and OAuth client-secret verification,
  ran on the worker's small thread pool with no bound on how many ran at once. The attempt limits of
  earlier releases count wrong guesses per account and per address; they did not bound the work of
  the checks themselves, so a flood of password checks on unauthenticated routes (sign-in, MFA
  recovery, the OAuth token endpoint) could occupy the whole pool and the CPU, stalling attachments,
  DNS lookups for webhooks and compression for every account served by that worker.
- **What changed:** at most `auth.passwordCheckConcurrency` checks (2 by default) run at once per
  API worker, with up to `auth.passwordCheckQueue` (50) waiting at most 10 s for a turn. Beyond that
  the call is refused without checking anything: `429 too-many-requests` on the API,
  `503 temporarily_unavailable` on the OAuth endpoints, each with `Retry-After: 5`. A refused check
  is not a failed attempt: it neither counts on the account's tally nor answers
  `invalid-credentials` or `invalid_client`. Registration hashes the password before its storage
  transaction opens, so a wait never holds a database connection.
- **Residual:** a flood of password checks from many addresses can still make other accounts'
  checks wait or be refused on that worker; it no longer stalls the worker's other work. Rate
  limiting at a reverse proxy (section 5) remains the answer to such a flood.
- **Operator action:** none beyond the upgrade. Clients of `auth.login`, `account.changePassword`,
  the password reset, `mfa.recover`, the MFA step-up, `auth.register` and the OAuth token,
  introspection and revocation endpoints must handle the new answers; an authorization code refused
  this way is spent, and the client starts a new authorization. Keep `passwordCheckConcurrency` below
  the thread pool size (`UV_THREADPOOL_SIZE`); the boot and `bin/check-config.js` warn otherwise.

#### Lower-severity fixes in 2.0.0-rc.87

- Reported through the public issue tracker, not counted: on a re-authorization of a registered
  OAuth2 client through the composed consent screen, the session (and its refresh chain, and the
  token `scope`) held every stream ticked on the screen, not only those the app requested, so an app
  asking for one stream over a grant of many received a session reaching all of them
  (open-pryv.io#170). The reach stayed within what the user had granted that client. The session
  now holds the requested streams only (through the stream tree, each at the lower of the ticked and
  the requested level); the grant itself is unchanged. A composed consent that keeps none of the
  requested streams is refused (`400 invalid_scope`, `request-no-reach`) before anything is written.
  Sessions minted earlier keep their reach until they end.
- Not a security fix, listed for operators: a zone served by the cores' embedded DNS servers must be
  delegated to at least two of them; with one nameserver, every restart of its core leaves the whole
  zone unresolvable until the core answers again (`INSTALL.md`, `SINGLE-TO-MULTIPLE.md`).
- **Operator action:** none beyond the upgrade. A consent page that shows the composed offer can
  list the streams already held outside the request apart (they carry no `requested` flag); a scope
  grammar extension's `echo` must name tokens of the session's permissions only.

### Fixed in 2.0.0-rc.90 (deployed)

2.0.0-rc.90 carries one counted finding, found by the independent review of the fix of a consent
issue reported through the public issue tracker (open-pryv.io#171, listed with the lower-severity
fixes). It also ships most of the limits and token work planned in section 5 since the first
revision, the write step of the at-rest envelope read since 2.0.0-rc.86, completion steps of
earlier findings and lower-severity fixes; two of these are rated Medium but are not counted, as
they were found outside the review. 2.0.0-rc.88 (a Node.js runtime update) and 2.0.0-rc.89 (the
erasure ledger) appear in the release table only.

#### A consent accept could take over another counterparty's relationship

- **Severity:** High (where the consent plugin is used; the caller needs a consent link of the same
  scope as an existing relationship). Affected: 2.0.0-rc.89 and earlier releases.
- **What could happen:** when an accept reached the requester's account for a counterparty and a
  scope that already had a relationship, the requester's core updated that relationship with the
  endpoint the accept carried, without checking that the accept came from the account the
  relationship was made with. A party holding a link of that scope could so point another
  counterparty's relationship at an endpoint of its choosing: the credential the requester hands
  its counterparty through the relationship went to that endpoint, and the requester's later reads
  through the relationship read from it instead of from the counterparty.
- **What changed:** an accept that resolves to an existing relationship (same counterparty, same
  scope) updates it only when its granted endpoint is the one recorded on the relationship (scheme,
  host and path; the token may differ); a relationship recorded without an endpoint is updated only
  through the capability it was made with. Otherwise the accept fails with
  `cmc-incoming-accept-counterparty-endpoint-mismatch`, is not retried, and the relationship is
  left as it was. The counterparty username of an accept is compared in lowercase.
- **Operator action:** none beyond the upgrade. Behaviour change for integrations: a counterparty
  whose account moved to another host or path can no longer re-accept onto the existing
  relationship; the relationship is revoked and made again.

#### A second accept on the same scope left the first consent working

- **Severity:** Medium (consent plugin; not counted: found outside the review). Affected:
  2.0.0-rc.89 and earlier releases.
- **What could happen:** when a person accepted a second invite from the same requester on the
  same scope stream, both grants stayed live. Withdrawing one consent left the other working, with
  the accesses made through it, and in group accounts a member access made through the earlier
  grant could outlive the membership or the consent it came from, while the offboarding record
  could report it gone.
- **What changed:** one relationship per counterparty and scope stream: the latest accept replaces
  the first. On the person's core the earlier grant is deleted, with the accesses made through it,
  once the requester's core has taken the new one (its accept records `withdrawal.by: 'replaced'`);
  on the requester's core the earlier invite reads `revoked` with `replacedBy`, and the member
  accesses made through the earlier grant are deleted. A retry never restores the older consent
  (`cmc-incoming-accept-superseded`, `cmc-accept-withdrawn`), and a retried accept delivery that
  the requester's core refuses for good no longer deletes a grant it already paired. A membership
  joined twice on the same team is handled the same way. The offboarding record
  (`consent/member-revoke-cmc`) reports a member access `residual`, with a reason, whenever the
  patient's core did not confirm it gone, instead of `absent`.
- **Residual:** a member access recorded before this release whose relationship the patient ended
  is reported `residual` until its expiry, which bounds it.
- **Operator action:** none beyond the upgrade. Integrations that read consent records handle
  `withdrawal.by: 'replaced'`, the invite's `replacedBy` and the two new refusal reasons; changing
  the terms of a relationship is one new invite on the same scope.

#### Multi-core: platform writes could be lost, and reads taken for absent, during a leader change

- **Severity:** Medium (multi-core platforms; not counted: found during the rqlite update below).
- **What could happen:** while the platform database's leader restarted, a follower could answer a
  forwarded write with a success status, an error and no result; the server took it for a success,
  so the write (a unique name, a routing row, a token, a revocation) was lost without any sign. A
  read that got no answer during a leader change was taken for "no row": a revoked OAuth client
  could read as not revoked, a held certificate as missing, a core as unknown, a valid invitation
  or code as invalid, a reserved name as taken.
- **What changed:** a write the cluster did not carry out fails (`503 api-unavailable`,
  `Retry-After: 2`) and is not sent again. A read without an answer, or a core that cannot reach
  its local `rqlited`, is retried every 100 ms for up to `storages.engines.rqlite.readWaitMs`
  (3000 ms by default), then fails the same way instead of acting on an absence: API methods, the
  routing of `/{username}/*` requests, the `/reg/*` routes and the adapter ingress alike; the OAuth
  endpoints answer `503 temporarily_unavailable`, and the embedded DNS answers SERVFAIL, never
  NXDOMAIN, and keeps the records it holds. A process that starts while the cluster elects its
  leader waits for it, up to 15 seconds, and does not start without one.
- **Residual:** after one read waited the full time in vain, the next reads of that process fail at
  once until one is answered again; requests already waiting when an outage starts each wait their
  full time.
- **Operator action:** none beyond the upgrade; clients retry a `503` after its `Retry-After`.

#### Bundled rqlite 10.7.5

- Dependency update, not an audit finding: the bundled rqlite is 10.7.5 (was 10.6.0; SQLite
  3.54.1, built with the patched Go toolchain and `x/net` 0.63.0). Its security fixes: a malformed
  inter-node request from a host that reaches the Raft port without the cluster's certificate could
  stop `rqlited` when Raft TLS is off (GHSA-f4f3-px5g-gm4x); a query could open another database
  file (GHSA-j62w-8865-2h7x). A core whose Raft port uses mutual TLS and whose HTTP API listens on
  loopback, the defaults of a multi-core platform, exposed neither to the network. The other rqlite
  advisories of these releases concern its authentication file, which a core does not use. A write
  a follower forwards to the leader is sent once (10.6.0 sent it again after a failure, so a write
  whose answer was lost could be applied twice). The `x/net` advisories accepted in the image scan
  until this release (section 5) are fixed; the scan reports none on `rqlited`.
- **Operator action:** no data-directory step; upgrade the followers first and the leader last (a
  node can go back to 10.5.1 or 10.6.0 on the same data directory). Native installs replace
  `bin-ext/rqlited` while the core is stopped (`INSTALL.md`, "Upgrading the bundled rqlite"): the
  setup script never replaces an existing binary. An external rqlited
  (`storages.engines.rqlite.external`) must support the `linearizable` read level.

#### Per-account, per-access and per-connection limits

- **Planned in section 5** since the first revision (resource quotas); not a counted finding.
- **What could happen:** with a valid credential, one token or one account could take a worker's
  whole capacity: any number of calls running at once, of socket.io connections, of calls in flight
  on one connection and of subscription scopes; parameters nested deep enough to reach recursive
  code and fail there; a stream tree of any depth or size; any number of stream ids per event, of
  webhooks and of webhook scopes (each webhook is an outbound call per change); a client that
  stopped reading a response held its database cursor for as long as it kept the connection open;
  and the mails a caller can trigger had per-address budgets only.
- **What changed:** each ceiling below applies per API worker process, is configurable, is on by
  default (`0` turns it off) and sits far above normal use:
  - calls in progress: 64 per account and 32 per access (`limits.requests.maxInflightPerUser`,
    `maxInflightPerAccess`), then `429 too-many-requests` with `Retry-After: 1`;
  - parameters: a nesting depth of 64 and 10000 keys per object (`limits.json.*`), then `400`;
  - socket.io: 20 connections per access and 100 per account, 16 calls in progress per connection,
    100 scoped subscriptions per connection (`socketIO.*`);
  - streams: 32 levels deep and 10000 per account in its own store (`limits.streams.*`), 100
    stream ids per event (`limits.events.maxStreamIds`);
  - webhooks: 10 per access, 100 per account and 20 scopes per webhook (`webhooks.maxPerAccess`,
    `maxPerUser`, `maxScopes`);
  - a connection with no traffic either way for 120 s is closed (`http.responseIdleTimeoutMs`),
    and one access runs one streamed audit read at a time, a second one waiting at most 30 s
    (`limits.audit.*`);
  - mail: 10 registration codes per client address an hour, verification mails to 10 distinct
    addresses per account a day, and a breaker of 500 caller-triggered mails an hour per core,
    counted apart for registration and account mails (`account.emailVerification.*`,
    `services.email.maxPerHour`); an account may ask `account.update` about 30 addresses an hour
    (whether another account holds them), then `429`.
- **Residual:** the ceilings are counted per API worker, so a core with several workers allows a
  multiple of them; the stream caps are soft (creates running at once can pass them by a few
  streams). What an account stores has no quota yet (section 5).
- **Operator action:** where clients fire many calls at once, hold many sockets on one token, or
  run accounts beyond the defaults (more than 10000 streams or 32 levels, more than 100 stream ids
  on an event, a call silent for more than 120 s), raise the matching key; keep
  `http.responseIdleTimeoutMs` above the slowest call. Behind a shared address (a clinic or campus
  NAT), or with `http.trustedProxies` not set behind a proxy, raise
  `account.emailVerification.registrationCodesPerIpPerHour`. Webhooks already stored keep working.

#### Multi-core: cached routing lookups and a DNS response rate limit

- **Planned in section 5** since the first revision (resource quotas); not a counted finding.
- **What could happen:** which core hosts a username was read from the platform database, at its
  most expensive consistency level, for every `/{username}/*` request and every embedded-DNS query,
  so a stream of requests, or of forged UDP queries for random names, needing no credential became
  a stream of cluster-wide reads (availability).
- **What changed:** each process caches the routing answer (a found account for 30 s, an unknown
  name for 5 s, `cluster.userCoreCache.*`; uniqueness checks never use the cache), read at
  `linearizable` rather than `strong`; the embedded DNS answers core information from the core list
  it refreshes every 30 s. UDP answers that need a platform lookup are limited to 20 a second per
  client network (`dns.responseRateLimit.perSecond`; past it they are dropped, every second one sent
  truncated so that a real resolver retries over TCP), UDP lookups of unknown names to 100 a second
  for the whole server (`missesPerSecond`), and an HTTP client whose lookups found no account more
  than 60 times in a minute gets `429` for names not already cached
  (`limits.routing.unknownNamesPerClientPerMinute`). Since 2.0.0-rc.98, which answers EDNS(0) queries
  with UDP answers of up to 1232 octets, every UDP answer sent whole above 512 octets also counts
  against `dns.responseRateLimit.perSecond`, whatever the name; answers of 512 octets or less on names
  that need no platform lookup stay unlimited, and TCP is not limited.
- **Residual:** an account moved to another core can still be routed to its former core for up to
  30 s, and a name just registered can be unknown for up to 5 s; during a flood of unknown names,
  an account the DNS has not resolved in the last 30 s gets the truncated answer and is resolved
  over TCP.
- **Operator action:** where the embedded DNS serves UDP, watch the warnings naming
  `dns.responseRateLimit` after the upgrade and raise `perSecond` if a resolver network reaches it.

#### Tokens, codes and store keys

- **Planned in section 5** since the first revision (token hardening); not a counted finding.
- **What changed:**
  - a token chosen for a new access (`accesses.create`, and an app's `token` in `POST /reg/access`)
    must be at least 16 characters after slugification; existing accesses keep their tokens;
  - the access, personal (session) and password-reset tokens the server generates are drawn from
    `node:crypto` directly, instead of an id library that would fall back to a non-cryptographic
    source where the platform lacks one (same shape as before);
  - the registration code mailed by `POST /reg/email-challenge` has 10 symbols (about 50 bits)
    instead of 8; the attempt budgets are unchanged;
  - every store key built from a client address or an email (the password, reset, access-request
    and email budgets, the registration challenges, the verification-mail slots) is an HMAC-SHA256
    under a key derived from `auth.adminAccessKey`, instead of a plain SHA-256 that a listing of the
    store reverses by enumerating addresses or running a mailing list through it;
  - node certificates issued when a core joins a multi-core platform state their purpose (an end
    entity, TLS server and client authentication), a newly created cluster CA may sign end-entity
    certificates only, and the names and address given for a node certificate are checked.
- **Residual:** tokens are still stored and looked up as they are (hashed token storage stays
  planned, section 5); existing CAs and node certificates are unchanged.
- **Completed in 2.0.0-rc.92:** access tokens and personal session ids are stored and looked up as
  a keyed hash with an encrypted copy (see that release below).
- **Operator action:** deploy an auth page that accepts 10-symbol codes before, or with, this
  release (app-web-user-account from its release that takes them, or a custom registration page).
  What is in flight at the upgrade is not found under the new store keys: the budgets start again,
  a pending registration code must be requested again, and during a rolling upgrade of a multi-core
  platform cores on different versions count an address separately. Integrations that choose short
  tokens omit `token` or choose a longer one.

#### Signed webhook calls

- **Planned in section 5** since the first revision (token hardening); not a counted finding.
- **What changed:** a receiver can check that a webhook call comes from the platform without a
  secret in the webhook URL. `webhooks.create` returns a `secret` once; each call of a webhook with
  a secret carries `Pryv-Signature: t=<unix seconds>,v1=<hex>`, the HMAC-SHA256 under the secret of
  `t`, a `.` and the exact bytes of the body, computed afresh for every call, retries included;
  `webhooks.rotateSecret` replaces the secret, under the access rules of `webhooks.update` (refused
  to a delegate that may not read the webhook URL in full). The messages that tell the server's
  processes about a webhook now carry its id only, no secret and no URL.
- **Residual:** webhooks created before this release send unsigned calls (`signed: false`) until
  their secret is rotated; the secret is stored with the webhook (the server reads it on every call)
  and travels in server backups.
- **Operator action:** with `migrations:autoRunOnStart: false`, run the migrations before serving
  (on PostgreSQL, webhook creation and deletion fail until the new column exists). Receivers verify
  the signature on the raw body with a constant-time comparison and refuse a `t` more than 300 s
  away from their clock.

#### Keys stored encrypted at rest: the authenticated envelope is written

- **Planned in section 5** (token hardening); completes the read step of 2.0.0-rc.86; not a counted
  finding.
- **What changed:** keys stored encrypted at rest (among them TLS and ACME account keys,
  authenticator secrets and observability credentials) are written in the envelope that
  2.0.0-rc.86 started reading: bound to the row that holds it, with the tag length pinned, and the
  TLS and ACME keys under a key derived for that purpose from `letsEncrypt.atRestKey` (the
  configured value is unchanged).
- **Residual:** rows written by earlier releases (envelope version 1) stay readable and are
  rewritten in the new envelope only when they are written again (the ACME account key at the next
  account check): version 1 is still read (section 5).
- **Operator action:** every core of a platform must run 2.0.0-rc.86 or later before this release
  is deployed on any of them. Going back to a release before 2.0.0-rc.86 once this one has run is
  not possible without restoring those rows; 2.0.0-rc.86 to 2.0.0-rc.89 read the new envelope.

#### Feature permission names are a closed set

- **Planned in section 5** since the first revision; not a counted finding.
- **What changed (BREAKING):** an unknown feature permission name is refused where permissions are
  submitted (`accesses.create`, `accesses.update`, `accesses.checkApp`, `POST /reg/access`, consent
  offers and the scope requests or updates written by the account's own accesses, and the
  permissions an OAuth scope grammar returns); the names are `selfRevoke`, `secretSharing`,
  `webhooks`, `accessCreation` and `selfAudit`. Until now a typo such as `webhook` was stored and
  restricted nothing. Stored data is not touched: an access or an offer that already holds an
  unknown name keeps working. With the same release, a personal token's `events.update` of a
  consent event is validated as its create would be, so an offer can no longer be changed to hold
  content its create refuses; and a permission that would create an ordinary stream named like an
  account field (for example `email` with a `defaultName`, which looked right on a consent screen
  and never held the account's address) is refused with `400 invalid-operation`, recognised by
  `data.accountStreamId`.
- **Operator action:** none beyond the upgrade; integrations that build permissions or consent
  offers check the feature names and stream ids they send.

#### Production refuses the published development secrets

- **Completes** the 2.0.0-rc.40 finding "Placeholder secrets passed boot validation" (High; not
  counted again).
- **What could happen:** a production core accepted `auth.adminAccessKey`
  `dev-only-admin-access-key` and `auth.filesReadTokenSecret` `dev-only-files-read-token-secret` or
  `libjs-test-files-secret`, values shipped in this repository's development and test
  configurations and as good as public; only the published `platform.piiHmacKey` was refused.
- **What changed (BREAKING):** a production core (`NODE_ENV=production`, the Docker image) refuses
  to boot with them; `bin/check-config.js` reports them.
- **Operator action:** before upgrading, run `bin/check-config.js` on every core's configuration,
  and set long random values of your own (`openssl rand -hex 32`). A new
  `auth.filesReadTokenSecret` invalidates the attachment read tokens already handed out.

#### Erased accounts: nothing re-created or stored by late work

- **Closes** the residue noted with the 2.0.0-rc.72 finding "An account erased during a consent
  operation kept a record holding a peer's capability token" (Low; not counted again).
- **What could happen:** work still running for an account while it was erased (a long request, a
  consent dispatch reading a peer) could re-open empty databases in the directory kept for the
  audit (SQLite with `audit.onUserDelete: keep`) or store rows for the erased account
  (PostgreSQL), and with the audit on PostgreSQL a call still running could leave one audit record
  under the erased id.
- **What changed:** on SQLite with `keep`, the erasure leaves a marker file in the kept directory
  (`erased.json`, no username), and no new file is created there while it is present (a restore of
  the account removes it); a late attachment no longer re-creates an erased account's directory in
  erase mode either. On PostgreSQL, the database refuses a new row in the account tables for a user
  id the users index does not hold (one trigger per table, installed at boot and by a migration),
  and the erasure removes the index entry before the data. With the audit on PostgreSQL and
  `erase` (the default), a record for an erased account is refused and the erasure removes audit
  records a second time once the account is gone. A request whose account is erased while it runs
  answers `404 unknown-resource`. `bin/reconcile-user-cores.js --cmc-retries` lists, and with
  `--apply` deletes, the consent retry records that earlier releases could leave under erased ids
  (PostgreSQL).
- **Residual:** on SQLite with `keep`, an open that passed the check just before the marker was
  written can still create one empty file (no row in it); on PostgreSQL, series points, attachment
  content stored in the database and the audit table under `keep` are not guarded; with the audit
  on PostgreSQL and the base storage on SQLite, a record written in the last moment before the
  erasure marks the account can stay (the server warns about this pairing at boot).
- **Operator action:** every process of a core must run this release: a process of an earlier
  release on the same database fails registrations, and a rollback needs the guard removed first
  (the SQL is in `CHANGELOG-v2.md`). A data-only `pg_restore` into an existing schema runs with
  `--disable-triggers`. On a core that never ran with `keep` and whose base and audit storage are
  both PostgreSQL, remove once the audit records left by earlier releases (query in
  `CHANGELOG-v2.md`). On PostgreSQL cores that erased accounts before 2.0.0-rc.72, run
  `bin/reconcile-user-cores.js --cmc-retries` (never as part of an upgrade), then `--apply` if the
  list holds erased ids only. Directories kept by earlier erasures carry no marker: empty databases
  next to their audit files hold no row and may be removed.

#### Lower-severity fixes in 2.0.0-rc.90

- Reported through the public issue tracker, not counted: an accept written to a consent
  capability's responses stream was tied to a capability by the `capabilityId` of its content,
  which the accepter writes. An accept leaving it out skipped the capability lookup, so a
  single-use link stayed open and could be used again, the invite was not stamped accepted, and an
  invite id chosen by the accepter was kept on the requester's inbox mirror; an accept could also
  have its anchor streams placed under another app scope of the account (open-pryv.io#171). The
  capability is now taken from the responses stream the accept was written to, an accept naming
  another capability is refused (`cmc-incoming-accept-capability-mismatch`; nothing is created and
  the link is not consumed), and the scope comes from this side's own copy of the offer.
- **An access reading itself got the credentials of the URLs in its `clientData`:**
  `GET /access-info`, and `GET /accesses/{id}` by a non-personal access on its own id, returned
  `clientData` as stored, and it can hold endpoints written there by another account (a consent
  counterparty's back-channel), whose tokens are not the holder's to read. The user part of every
  URL in it is now removed, as `accesses.get` does where it withholds an access's credentials; the
  access's own `token` and `apiEndpoint` are still returned.
- **Access requests:** `POST /reg/access` stored the `returnURL` as sent, and auth pages navigate to
  it once the user decides. It is now checked at creation (BREAKING): an absolute URL with no
  control character and no `user:password@` part, whose scheme is not `javascript:`, `data:`,
  `vbscript:` or `blob:`; anything else is refused with `400`. The new optional key
  `access.returnOrigins` binds app ids to the origins their requests may return to. This is
  redirect hygiene, not client authentication: whoever creates a request can still read its
  outcome by polling.
- **Sessions:** the periodic re-validation of open socket.io connections extended their personal
  session, so a socket left open without calls kept it alive; the session now expires after
  `auth.sessionMaxAge` like an idle browser tab, the socket is disconnected at the next
  re-validation, and an expired session is no longer extended by any request.
  `oauth.clientRevokeCheckSeconds` and `caching.accessMaxAgeSeconds` above 300 are used as 300:
  they bound how long a revoked or narrowed access keeps working where no invalidation arrives.
- **Auto-deletion:** a change of an account's deletion schedule made while the sweep checked that
  account (the holder moving the date later) could be ignored or written over, and the account
  erased. The sweep now never writes its schedule over a newer one, reads the setting and the
  schedule again right before an erasure and once the erasure is recorded as in progress, and a
  change made meanwhile stops that account's pass.
- **Audit completeness:** the API calls the server makes in-process for a flow (local deliveries,
  credential hand-offs, third-party sign-in, OAuth consent writes) and the access changes it makes
  outside an `accesses.*` call now leave audit records (`accesses.created`, `accesses.changed`,
  `accesses.deleted`); the creation of an account is the first record of its trail
  (`account.created`); lost audit records are counted (`GET /system/audit-status`, the telemetry
  counter `audit.records.lost`); in a batch, an audit write failure no longer changes a call's
  answer; two socket.io calls running at once on one connection could swap their method id in the
  audit trail; an audit filter group that is only the start of a name now refuses the boot.
- **Event types:** an answer of `service.eventTypes` without a `types` list (an error page in JSON)
  was taken for a loaded catalogue, and the core stopped refusing unknown event types; it is now a
  failed load (the core stays degraded and retries).
- **Registration:** on a multi-core platform, a registration naming a hosting that no available core
  serves created the account on the core that received it, whatever its hosting (cores of different
  hostings may fall under different rules); it is now refused with `400`.
- **Mail:** new key `services.email.mergeLanguage`; with `handlebars`, Mandrill HTML-escapes the
  variables of `{{VAR}}` templates (names, links, an administrator's reason). Unset, the Mandrill
  account default (Mailchimp tags, whose escaping Mandrill does not document) applies as before, and
  a core with `method: mandrill` logs a boot warning.
- **OAuth:** the session pre-minted for an authorization code that expired unexchanged is removed
  like any other: the breach-scope index (`GET /system/accesses/:accessId`) marks it deleted (it was
  left there as a live access), and its alias stops routing.
- Not security fixes, listed for operators: an operator who fronts a core with nginx keeps it
  patched against the flaws disclosed on 2026-11-18 (fixed in nginx 1.30.7 and 1.31.9;
  `docs/nginx-ingress-sample.conf` enables HTTP/2); a core serving TLS itself, the default, runs no
  nginx. An operation a data store does not support answers `unsupported-operation` (501) instead
  of `api-unavailable`.
- New in this release, not findings: `GET /system/admin/config/effective` (admin key) answers the
  configuration a core runs with, every secret redacted (with fingerprints keyed by
  `auth.filesReadTokenSecret`, none when that secret is a placeholder or a published value);
  `access.openedOnlyByAuthPage` (off by default) lets only the auth page open a pending access
  request.
- **Operator action:** audit filters that list methods one by one add `account.created`,
  `accesses.created`, `accesses.changed` and `accesses.deleted` (`accesses.all`, `account.all` and
  `all` include them); alert on `lost.total` above zero and on the `Failed to audit a batched call`
  log line; a `service.eventTypes` pointing at the hierarchical file must point at a flat list
  (`flat.json`); on Mandrill, convert the templates to `{{VAR}}` and set `handlebars`, or set
  `mailchimp`; set `access.returnOrigins` identically on every core where wanted, and turn
  `access.openedOnlyByAuthPage` on only once the auth page sends `?authPage=1`; a client that only
  listens on a socket with a personal token makes a call from time to time.

### Fixed in 2.0.0-rc.91 (deployed)

2.0.0-rc.91 carries no new counted finding. It adds an administration surface (platform setup,
administrator sessions and roles) and validation levels for OAuth2 clients, each reviewed
independently before merge with no finding in what was released; it keeps registration closed on a
fresh install until its setup is finished, checks MFA sessions by kind, and carries lower-severity
fixes.

#### Platform setup, administrator sessions and roles

- **New surface** (section 3.2); not a counted finding.
- **What changed:** a fresh platform waits for its first administrator. Its first core prints a
  one-time setup code at boot (in a marked block of its output and in `setup-code.txt` next to the
  configuration file, mode 0600); only the code's SHA-256 is stored, and past 10 tries in 15
  minutes on a core redeeming answers `429`. The code is redeemed on the setup page built into
  every core (`GET /system/setup/`: strict Content-Security-Policy, `cache-control: no-store`,
  `404` once setup is done), which signs in or creates the first administrator. Administrators then
  use administrator sessions (`Authorization: AdminSession <token>`), opened on the account's home
  core from a personal token, with the second factor of the sign-in when MFA is on, accepted by
  every core and checked against the account's role on every request; sensitive acts need a recent
  second factor (step-up). Every `/system` route names the permission it needs and accepts an
  administrator session holding it, beside the admin key. The `owner` role is given by a one-time
  claim code to an account signed in with a personal token (an app or shared token opens nothing);
  the last owner cannot be revoked, nor delete its account with its own token; deleting an account
  deletes its role.
- **Origin rule on `/system`:** a call carrying an `Origin` and not authenticated by the admin key
  is accepted only from the core's own origin, the portal's or `portal.cors.allowedOrigins`, with
  CORS for that origin only. Admin-key calls and calls without `Origin` are unchanged.
- **Break-glass admin key (opt-in):** `auth.adminAccessKeyScope: break-glass` limits the admin key
  to the `/system` routes that need it (calls between cores, setup code, claim codes, role listing
  and revocation, status): any other `/system` path refuses it, and outside `/system` it no longer
  deletes accounts nor reaches `/reg/records` and `/reg/admin/*`. The default, `full`, is unchanged.
- **Registration on a fresh install (BREAKING for fresh installs only):** while setup is pending,
  `POST /users` answers `403`, except for the first administrator's account created through the
  setup session (`setup.registrationWhilePending: closed`, the default). Until this release a new
  install accepted registrations from its first boot.
- **Residual:** unless `break-glass` is set, the admin key keeps its full reach, and it remains the
  credential of calls between cores (section 5).
- **Operator action:** none for an existing platform: it is recorded as set up at its first boot on
  this release (no code is printed, admin-key calls and registration are unchanged). A fresh install
  provisioned by automation finishes setup with the admin key (`POST /system/setup/finish` or
  `node bin/admin.js setup finish`), or sets `setup.registrationWhilePending: open`. Treat the boot
  output and `setup-code.txt` as secret until setup is done. List a portal served from another
  origin in `portal.cors.allowedOrigins`. Guide: `docs/setup-and-administrators.md`.

#### MFA: confirmation and sign-in sessions checked by kind

- **Hardening**; not a counted finding.
- **What changed:** `mfa.confirm` accepts an enrolment session only and `mfa.verify` a sign-in
  session only; a session without a kind is refused by both (`invalid-access-token`). Until now a
  session without a kind passed both checks; none could exist, as the server tags every session
  when it opens it and keeps it in memory only, and the check no longer depends on that.
- **Operator action:** none; nothing a client holds changes.

#### OAuth2 client registration modes and validation levels

- **New surface**; not a counted finding.
- **What changed:** `oauth.clientRegistration.mode` accepts `curated` (the default, unchanged) and
  `delegated`; any other value, `open` included, is refused at boot and by `bin/check-config.js`
  (anonymous client registration was never offered, but the value was not checked). Every registry
  client has a validation level decided by the server (`appValidated`, `publisherValidated` or
  `nonValidated`), returned by `POST /oauth2/authorize/offer` and stamped on grants and sessions.
  The operator sets, per level, whether consent is allowed, limited to testers or refused, a scope
  template, and a maximum number of grants; a level whose consent is refused also refuses the
  refresh of grants already given. While the mode is `curated`, a client registered by a developer
  is not served. Registration by developers comes with a later release.
- **Operator action:** none with an unchanged `curated` configuration. Scripts that parse
  `bin/oauth-client.js list` handle two more columns. Read `docs/oauth2.md` before setting
  `delegated`.

#### Lower-severity fixes in 2.0.0-rc.91

- **Reference nginx configuration:** `docs/nginx-ingress-sample.conf` matched the OAuth2 token and
  authorization routes with exact, case-sensitive locations, while the core accepts any letter case
  and a trailing slash, so `/OAuth2/token` or `/oauth2/token/` reached the core outside the OAuth2
  rate limits. The locations are now case-insensitive with an optional trailing slash, and the
  introspection and revocation routes, which check the client secret, share the token route's
  limit.
- **Audit trail kept after an erasure (`audit.onUserDelete: keep`):** the kept trail now ends with
  an `account.deleted` record (who erased the account, as ids and fixed words only), and a restore
  writes `account.restored`. The auto-deletion sweep's own erasure record no longer holds the
  username, which it kept after the account was gone. A restore over an existing account
  (`--overwrite`), its roll-back and the cleanup of a failed restore no longer remove the kept
  trail, and a restore under another user id onto the id of an erased account is refused without
  `--restore-erased`, so a backup is no longer merged into the kept trail of the erased account
  that held that id. With `erase` (the default) nothing changes.
- **Platform database engine switch:** `bin/migrate-platform.js` (between rqlite and PostgreSQL)
  copied only some platform rows: the OAuth2 clients, their revocation lists and grants, the
  erasure ledger (which a restore reads to refuse an account erased after its backup), the access
  index of `GET /system/accesses/:accessId`, the external ids and the send budgets were lost. It now
  copies every row, and without `--force` refuses a target that holds any platform row.
- **Mail switches (BREAKING):** `services.email.enabled` is a boolean and each mail has its own
  `services.email.send...` switch. A configuration that still holds the former object, in any
  source, environment variables included, stops the boot and is named key by key, rather than read,
  so that a mail switched off is never sent again because of the upgrade; a switch that is neither
  `true` nor `false` (an empty value, a quoted `'false'`), which counted as on, is refused as well.
- **Storage engines:** each storage type has an interface version, and the server refuses to start
  when a discovered engine declares another one, before loading its code. The platform storage
  interface moves to version 2 with this release.
- **Operator action:** before upgrading, run `bin/check-config.js` and replace a
  `services.email.enabled` object with the flat switches (`MIGRATION-services-email-enabled.md`);
  roll the configuration back together with the image. If you copied
  `docs/nginx-ingress-sample.conf`, update your copy. Update or remove engine folders under
  `storages/engines/` that this release does not ship; an engine maintained elsewhere implements the
  two new platform storage methods and declares version 2. Audit filters that list methods one by
  one add `account.deleted` and `account.restored` (`account.all` and `all` include them).

### Fixed in 2.0.0-rc.92 (deployed)

2.0.0-rc.92 carries no new counted finding. It fixes two defects rated Medium, not counted as they
were found outside the review (one reported privately by an implementer, one found during the work
on the platform trail); ships the hashed token storage planned in section 5 since the first
revision; adds an administration surface (administrator roles with grant scopes, a per-core local
policy, the platform trail, platform-wide configuration with a per-core lockdown, OAuth2 app
review over HTTP), reviewed before merge; and carries lower-severity fixes.

#### Event write methods ignored the read-hiding rule of stream permissions

- **Severity:** Medium (app and shared accesses holding `contribute` on one of an event's streams;
  not counted: reported privately by an implementer). Affected: 2.0.0-rc.91 and earlier releases.
  Advisory: [GHSA-8h6c-499p-m7mv](https://github.com/pryv/open-pryv.io/security/advisories/GHSA-8h6c-499p-m7mv).
- **What could happen:** `events.get` and `events.getOne` hide an event from an access when one of
  its streams is held at `none` or `create-only` (own grant or inherited), or, for an access
  migrated from v1 that carries forced streams, when the event is outside them. `events.update`,
  `events.delete` and `events.deleteAttachment` did not apply that rule: they accepted the call as
  soon as one of the event's streams granted `contribute`. Such an access could read a hidden event
  through the answer of an update, change it, trash or delete it, and remove its attachments.
  `events.deleteAttachment` also skipped the refusals of `events.delete` (consent inbox, internal
  and member-record events, e-mail items, account and delegation events, shared-secret items), and
  forced streams were judged in the store of the event's first stream only.
- **What changed:** the three methods refuse an event that `events.getOne` hides from the access,
  with the error `events.getOne` gives (`403 forbidden`), before the `contribute` rule;
  `events.deleteAttachment` applies the refusals of `events.delete`; forced streams are judged in
  every store an event's streams belong to, on reads and writes. Events of the consent and
  delegation internal subtrees answer `404 unknown-resource` to the write methods for every access,
  personal included, as `events.getOne` does, and the id of a deleted event answers `404` instead of
  an internal error. Personal accesses are otherwise unchanged.
- **Unchanged, by design:** a producer holding `create-only` or `contribute` on one of a series
  event's streams may append HF points to it without reading the event (no event content is
  returned); `streams.delete`, which needs `manage` on the whole deleted subtree, still removes
  those streams from events that also sit in a stream the access cannot read.
- **Operator action:** none beyond the upgrade. Behaviour change for integrations: an app or shared
  access that updated, trashed or deleted such an event, or removed one of its attachments, now gets
  `403 forbidden` and the event is left as it was.

#### A restore wrote a backup's audit records under the wrong account

- **Severity:** Medium (PostgreSQL audit engine; a restore of a crafted or edited backup, or a
  restore to another account id; not counted: found during the work on the platform trail).
  Affected: 2.0.0-rc.91 and earlier releases.
- **What could happen:** on the PostgreSQL audit engine, a restore wrote each audit record of the
  backup under the account id stored in the backup's row rather than under the account being
  restored. A crafted or edited backup could so add records to another account's audit trail, and a
  restore to a different account id wrote its records under the source id. The SQLite audit engine
  stores one file per account and was not affected.
- **What changed:** every imported audit record is written under the restored account, in the
  storage engine and in the restore, with tests on both engines. The platform trail added by this
  release has a reserved id that a restore refuses, in the backup or as the id an account is
  remapped to.
- **Operator action:** none beyond the upgrade. An operator who restored onto a PostgreSQL audit
  engine a backup of untrusted origin, or one remapped to another account id, can look for audit
  records written at the time of that restore under accounts other than the restored one.

#### Access tokens and session ids stored as a keyed hash and an encrypted copy

- **Planned in section 5** since the first revision (token hardening); not a counted finding.
- **What changed:** the core no longer stores an access token (app, shared, personal) or a personal
  session id in clear. Each is stored as a keyed hash, the only lookup key (HMAC-SHA256; for an
  access over the account id and the token, so the same token chosen by two accounts gives two
  hashes), and an encrypted copy (AES-256-GCM in the authenticated at-rest envelope of
  2.0.0-rc.90, bound to the account and the hash), opened when the access is read. The keys derive
  from the new optional `auth.accessTokensKey` when set, else from `auth.adminAccessKey`, with a
  separate key for each purpose; they never enter the database, and there is no unkeyed fallback.
  Nothing changes for clients. With it:
  - the stored `integrity` of an access (an unkeyed hash of the access, its token included, which
    would let a short chosen or legacy token be tested offline) is sealed the same way and opened
    on read: the API, backups and `bin/integrity-check.js` see the same value as before;
  - the audit record of an access write names the access by its key only: the integrity hash is no
    longer copied there, and the first start removes it from the records already stored, in
    whichever engine holds the audit;
  - a deleted access, and the earlier versions of a deleted access, keep no token: it is dropped at
    deletion, and the first start drops it from accesses deleted before the upgrade;
  - the endpoint of a pending deletion notice to a peer platform (it holds a token of an access on
    the peer) is sealed while the notice is pending.

  Every stored row is converted in place at the first start, before the workers serve, and again at
  every start for rows an earlier image wrote in clear. A core that finds rows protected under
  another key refuses to start rather than reject every token. `bin/access-tokens.js` reports the
  stored form (`status`), re-keys after a key change (`rekey`) and writes the clear form back for a
  rollback (`unprotect`). A rollback to 2.0.0-rc.91 after `unprotect`, and the start of this
  release again afterwards, were exercised on both storage engines before the release.
- **Residual:** credentials held elsewhere in the stores stay in clear: the credential URLs consent
  peers keep in an access's `clientData`, the retry queue of an account's consent deliveries (up to
  about 30 hours), and a token handed over through a one-time shared secret until it is consumed
  (section 5). Backups written by `bin/backup.js` still hold tokens in clear. Copies made before the
  upgrade are not reached: database dumps and backups taken earlier, old row versions until vacuum,
  syslog lines already sent and audit exports taken earlier (these carry the access integrity
  hash).
- **Operator action:** nothing to configure. With `migrations.autoRunOnStart: false`, run
  `node bin/migrate.js up` before starting (the core refuses to start while stored tokens wait for
  the conversion). A core holding HF series written before 2.0.0-rc.40 that never ran
  `bin/hfs-author-scrub.js` runs it with this image before the first start (the start drops the
  tokens of deleted accesses that the tool maps). On PostgreSQL run
  `VACUUM (FULL) accesses, sessions, cmc_deletion_notices;` once after the upgrade, and
  `VACUUM (FULL) audit_events;` for the old integrity copies, if the old values must be gone from
  the data files (both lock their tables while they run); a server that logs statement parameters
  records the clear tokens bound by the conversion: turn that logging off for the upgrade or purge
  those logs. Treat earlier dumps and backups as credential stores, and encrypt `bin/backup.js`
  output. To roll back, with this image and the core stopped, run
  `node bin/access-tokens.js unprotect --yes`, then start the earlier image without starting this
  one again. Changing `auth.accessTokensKey` (or `auth.adminAccessKey` while it is unset) needs
  `node bin/access-tokens.js rekey --previous-key-file <path>`, core stopped. Several cores sharing
  one PostgreSQL database are upgraded together.

#### Administrator roles, grant scopes, local policy and the platform trail

- **New surface** (sections 3.1 and 3.3); not a counted finding.
- **What changed:** five roles join `owner` (`operator`, `support`, `auditor`, `app-reviewer`,
  `viewer`), each a fixed bundle of the existing permission names; only `owner` grants roles, mints
  claim codes, writes setup and holds the delegation and bootstrap writes. A grant has a scope
  (`platform`, `region:`, `zone:`, `hosting:` or `core:`) matched against the core's place in the
  `hostings` hierarchy; a scope naming no known place gives nothing, the platform-wide writes are
  given only by grants at scope `platform`, and every other permission only by a grant covering the
  core serving the call. A per-core local policy (`admin.localPolicy`, configuration file only) can
  refuse the replicated grants on that core, reserve named permissions to its local grants, and
  give local grants (never the platform-wide writes); it binds administrator sessions, not the admin
  key. As a session may now hold its permission through a grant covering one core only, the
  account routes no longer act beyond this core for a session (the admin key keeps the
  platform-wide behaviour). Role grants (`PUT /system/admin/roles/:userId`) need a recent second
  factor; the last lasting owner grant cannot be replaced by an expiring one.
- **Platform trail:** each core stores the audit records of its administration acts (sessions,
  roles, claim codes, setup, the account, core and status methods of `/system`, the admin-key
  writes and account reads under `/reg`, account erasures with the admin key, and the acts of
  `bin/admin.js`) under a reserved id, done or refused, naming who acted (admin key, administrator
  session with the grant used, setup session, or the shell tool with its OS user), on what, and the
  result. A stored record holds no username in clear (an account is named by its id and a keyed
  hash of its username), no request body, address, token or secret value, and no error message.
  It is read with `GET /system/admin/audit` (`audit:read`) or `bin/admin.js audit tail`; each core
  answers for its own trail. The trail is outside account erasure and account backups, and has no
  retention in this release (since 2.0.0-rc.99 an opt-in per-core retention,
  `audit.platformTrail.retentionDays`, and an export, see that release). Before, administration acts reached syslog only, and the account,
  core and status calls of an administrator session were attributed to `admin`.
- **Operator action:** before upgrading, rename a zone key that appears in two regions or a
  hosting key in two zones of `hostings` (the boot refuses them); with unchanged configuration an
  existing `owner` at `platform` keeps every permission on every core. Audit storage grows with
  administration traffic. Set `accountErasure.ledger.hmacKey` explicitly to keep the username
  hashes of the trail stable across an admin key rotation.

#### Platform-wide configuration in the platform store, and lockdown

- **New surface**; not a counted finding.
- **What changed:** the service information (`service.name`, `home`, `support`, `terms`,
  `eventTypes` and `assets.definitions`) can be set once for the platform through
  `/system/admin/platform-config` (`config:read`, `config:write`) or `bin/platform-config.js`; a
  store value replaces the local one on every core, and a key without one reads the configuration
  as before (an upgrade writes nothing). The store holds no secret and no `admin.*` or `auth.*`
  key, and each value is checked against the key's schema. `service.assets.definitions` and
  `service.eventTypes`, which reach every app's sign-in page and every core's event validation, are
  https only, and a write needs a recent second factor from an administrator session (the admin key
  cannot write them); the event types catalogue is not loaded from a private, loopback or
  link-local host, and no redirect is followed. Writes are audited, a sensitive value by a keyed
  fingerprint.
- **Lockdown:** `admin.lockdown` in a core's own configuration file (never in the platform store,
  no route changes it) makes administration capabilities or platform configuration keys read-only
  or hidden on that core, for every caller: administrator sessions, the setup session and the admin
  key, the admin-key writes outside `/system` included. Reads, sessions, setup, roles and claim
  codes are never locked. A core whose lockdown differs from another registered core's logs it at
  start.
- **Administration portal:** `GET /system/portal/settings` is public and carries nothing secret. A
  portal served from its own address (`portal.url`) is accepted by the `/system` origin rule.
  `bin/check-config.js` warns when, in dnsLess, the portal shares the platform's origin with other
  hosted sites (their pages can read the administrator session the portal keeps there), and when a
  portal origin uses `http:` on a host other than a loopback address.
- **Operator action:** none for an existing platform. Keep the local `service.*` values in the
  configuration: a core still checks them at boot. With `serviceInfoUrl`, check that the
  `assets.definitions` it serves answers (it is now the one served). Under GitOps, put the
  lockdown block on every core; remove a `platformConfig.readonly` entry naming a key an older
  release does not know before rolling back. With `portal.url`, add
  `pryv-platform-portal@<its origin>` to `auth.trustedApps`.

#### OAuth2 app review over HTTP, and the current validation of granted apps

- **New surface**; not a counted finding.
- **What changed:** `/system/admin/oauth` serves the review acts of `bin/oauth-client.js` and the
  publisher decisions (permissions `oauthClients:read|review` and `publishers:read|review`, role
  `app-reviewer`), for an administrator session or the admin key in scope `full` (refused under
  `break-glass`). These permissions come only from grants at scope `platform` or `region:`; a row
  out of the reviewer's reach answers `404`, as a missing one. An approval names the review digest
  the reviewer read (`409` otherwise). Answers never carry a secret hash, and a capability URL's
  token is masked. Each act is recorded in the platform trail and in the trails of the reviewer and
  of the client owner or publisher. `POST /oauth2/clients/validation`, with the account's personal
  token, returns the current validation of up to 50 apps the account granted, counted as granted
  only through the server's own records; delegated tokens are refused.
- **Operator action:** none.

#### Lower-severity fixes in 2.0.0-rc.92

- **Restore into a running core:** `bin/backup.js --restore` writes the storage from its own
  process, and the API workers could serve the pre-restore stream tree and accesses (an access the
  restore removed still accepted) for up to `caching:accessMaxAgeSeconds`. The restore now sends
  the workers the cache invalidation of an account deletion for every account it wrote, and warns
  when the cache broker does not answer.
- **Audit filters:** `audit.storage.filter` and `audit.syslog.filter` with `include: ['all']` and a
  non-empty `exclude` selected nothing, so an operator excluding a few methods lost the whole audit;
  they now select every audited method but the excluded ones.
- **PostgreSQL migrations:** two processes applying migrations on one database (a starting core and
  `bin/migrate.js up`, or two cores) could each apply the pending ones; they are now run one at a
  time under a lock, and the waiting process logs who holds it. A process starting while another
  session built an index `CONCURRENTLY` held writes back and could make PostgreSQL abort the build,
  leaving an invalid index; the schema step of every start no longer takes a lock for an index that
  exists.
- **Hosted sites with `proxy:`:** an upstream redirect leaving the upstream base (another origin,
  credentials in the URL, a path outside the base) answers `502` instead of being passed to the
  visitor, so a site never sends its visitors off the platform's name.
- **Event types status:** `system.getEventTypesStatus` gives the HTTP status class of a failed
  download only, not the upstream's own status line.
- **Let's Encrypt:** the master bound port 80 for the challenge server whatever the challenge,
  including DNS-01 deployments where it only answered `404`; it now binds it only for the http-01
  challenge.
- **PostgreSQL guard against rows of an unindexed account:** inserts no longer take a row lock on
  the account's `users_index` entry; they take a shared per-account advisory lock that an account
  erasure takes exclusive, so many writers of one account no longer contend and no row is stored
  after the index entry is gone.
- **Operator action:** if a restore warns that the running core's workers were not told, restart
  the core's API. Do not start a process of the previous release during a by-hand index build (its
  start still runs the old schema step). Point a `proxy:` whose upstream legitimately redirects
  elsewhere at the final address. A DNS-01 deployment that relied on the core's `404` on port 80
  now gets a refused connection there unless something else listens. Run tools that delete from
  `users_index` with triggers off (`session_replication_role = replica`, `pg_restore
  --disable-triggers`) with every process stopped; one transaction inserting guarded rows for
  thousands of accounts with the triggers on can exhaust PostgreSQL's lock table (bulk loads bypass
  the guard as documented).

### Fixed in 2.0.0-rc.93 (deployed)

2.0.0-rc.93 carries no new counted finding. It fixes one defect rated Medium, not counted as it was
found outside the review (telemetry sends followed HTTP redirects with the backend's credential
headers); hardens the platform trail and administrator sessions; adds administrator-session routes
for invitation tokens, observability settings and DNS records, reviewed before merge; and carries
lower-severity hardening.

#### Telemetry sends followed redirects with the backend's credential headers

- **Severity:** Medium (cores sending telemetry to an OTLP endpoint with credential headers; not
  counted: found outside the review). Affected: 2.0.0-rc.92 and earlier releases.
- **What could happen:** the OTLP emitter sent with fetch's default redirect mode, and fetch keeps
  custom headers (`api-key`, `x-...`) when it follows a redirect to another origin. A configured
  `https:` endpoint answering `307` could so relay the backend's credential to any host, over
  cleartext and to internal addresses included, past the endpoint policy (`https:`, or `http:`
  only to a loopback, private or link-local collector). Until this release this was reachable only
  by whoever could set the endpoint: a core's configuration files, or `bin/observability.js`. The
  administrator-session route that sets it from this release (`observability:write`, scope
  `platform`, recent second factor) widened that set; it ships with the fix.
- **What changed:** telemetry sends refuse redirects and count them as failed sends. A test has a
  local endpoint answer `307` to a second local server: the send is refused, and the second server
  is never called.
- **Operator action:** none beyond the upgrade. A telemetry endpoint that redirects now counts as
  failing: configure its final address.

#### Platform trail and administrator sessions: hardening

- **Hardening**; not a counted finding.
- **What changed:**
  - Request logs no longer name the account an administrator reads or searches for: the account
    name in the path of `/reg/admin/users/<name>`, `/system/user-info/<name>` and the other
    administration routes on an account, and the `targetUsername` and `search` values of a search
    of the platform trail or of the account list, are left out. The log is so in line with the
    trail, which names an account by a keyed hash only.
  - `bin/admin.js` refuses an act whose platform-trail record it cannot write (a trail that belongs
    to another OS user or is not writable, as under `docker exec` as root) before doing it, so no
    act from a core's shell goes unrecorded; until this release the act was done and reported as
    unrecorded.
  - A search of the platform trail by account name (`targetUsername`) also needs `users:read` on
    the core, besides `audit:read`; a search by account id (`target`) is unchanged.
  - Refused administrator session requests (`POST /system/admin/session`) make no platform write:
    they are counted on the core itself, and only for an account holding no administrator grant.
- **Operator action:** run `bin/admin.js` as the server's user (`docker exec -u node ...` in the
  image). Where a local policy withholds `users:read` (`admin.localPolicy.requireLocalScope`),
  search the trail by account id.

#### Administrator-session routes for invitations, observability and DNS records

- **New surface** (the `/system` row of section 3.2); not a counted finding.
- **What changed:** an administrator session, or the admin key in scope `full` (refused under
  `break-glass`), lists, creates and deletes invitation tokens (`invitations:read`,
  `invitations:write`), reads and sets the observability settings (`observability:read`,
  `observability:write`), and lists, writes and deletes DNS records (`dns:read`, `dns:write`).
  Every write needs a grant at scope `platform` (`invitations:write` included, which a grant at a
  narrower scope or a local grant no longer gives); the observability and DNS writes also need a
  recent second factor. New invitation tokens are answered once, and a stored token is listed by a
  keyed id, never by its hash. The OTLP headers are neither answered nor accepted (they stay with
  `bin/observability.js`), and a new endpoint while headers are stored in the platform store needs
  them cleared. A DNS record under a name the platform answers itself is refused, and so is any
  ACME challenge name (`_acme-challenge[.<name>]`), written or deleted, before the second factor is
  asked for; `/reg/records` is unchanged. Each write is recorded in the platform trail.
- **Operator action:** none. A core whose files set OTLP headers without an endpoint would send
  them to an endpoint set through the route, after its restart: set the endpoint in that core's
  files too.

#### Lower-severity hardening in 2.0.0-rc.93

- **Consent plugin accesses adapter:** its update path refuses to write an access's token, id or
  integrity (they are dropped, with a warning), so the plugin never changes the token of a link it
  handed out. The symptom reported through the public issue tracker (a consumed single-use invite
  link that stopped answering) does not reproduce in the code; tests now hold that a consumed link
  keeps answering, across the conversion of stored tokens of 2.0.0-rc.92.
- **Event types from the platform store:** the refusal of private, loopback and link-local hosts is
  made on the address the connection itself resolves, with no second lookup between the check and
  the connection, and the download is capped at 32 MiB.
- **Operator action:** none.

### Fixed in 2.0.0-rc.94 (deployed)

2.0.0-rc.94 carries no new counted finding. It seals at rest the credentials that section 5 listed
as still held in clear (the peer credentials of consent relationships, which leave the access's
`clientData`, and the consent retry queue), together with webhook signing secrets and the
credentials of delegation records; drops the payload of expired shared secrets and withholds a
pending shared secret's payload from event reads; adds an opt-in surface for OAuth applications
registered by developers; carries lower-severity hardening; and updates two dependencies.

#### Consent relationships, webhook secrets and delegation records: credentials sealed at rest

- **Hardening** (for the peer credentials, an item planned in section 5); not a counted finding.
- **What changed:**
  - On a consent (CMC) relationship access, `clientData.cmc.counterparty.apiEndpoint` and
    `clientData.cmc.backChannelApiEndpoint` no longer carry the other account's token, for any
    caller (the account owner and the managing app included): they name the endpoint without its
    user part. The token-bearing URLs the core calls the peer with are a server-only property of
    the access, stored as one value sealed with the access-token protection of 2.0.0-rc.92 and bound
    to the account and to the access row holding it: a sealed value copied to another access does
    not open there. The property is never returned by any API result, is not covered by the access
    integrity, and is dropped with the access and its history rows at deletion. The integrity of
    every relationship access is recomputed once, in place.
  - Webhook signing secrets are stored sealed, bound to the account. A stored secret that does not
    open makes the webhook read `inactive` and unsigned, and it makes no call until
    `webhooks.rotateSecret`.
  - The credentials kept by account-delegation records (the notify endpoint, the control endpoint
    and, during an invite, the capability URL) are stored sealed, bound to the account, the record
    and the field. No API result ever returned them. A value that does not open reads absent and
    makes that delegation unusable until it is made again.
  - `bin/access-tokens.js status` reports the three (`accessPeerEndpoints`, with the values that
    do not open bound to their access; `webhookSecrets`; `delegationRecords`), `rekey` re-seals
    them, and `unprotect` writes them back in clear for a rollback.
- **Residual:** the access integrity does not cover the sealed peer endpoints: with write access to
  the database, an older value of the same access (same relationship, same peer) can be put back.
  Still in clear at rest: the payload of a shared secret until it is retrieved or expires; the
  accept mirrored to the requester's `:_cmc:inbox` (delivered to the requester's app by contract);
  the invite's capability URL on the request event (the account's own capability, read back by its
  app); on a core with `versioning.forceKeepHistory`, the history versions of delegation records
  written before the upgrade, and the deletion records of delegation records deleted before the
  upgrade under `versioning.deletionMode: keep-everything`. Dumps and backups taken before the
  upgrade, an unencrypted backup taken after it, and free database pages until vacuum still hold
  these values.
- **Operator action:** run `node bin/access-tokens.js seal-records` once after the upgrade (the core
  may be running), then check `status` (`delegationRecords`); records written by an earlier release
  are otherwise sealed only at their first read. Before rolling back to an earlier release, run
  `node bin/access-tokens.js unprotect --yes`: without it the earlier release cannot call the peers,
  webhook receivers refuse its signatures and delegated logins fail. An app that read a peer token
  from `clientData.cmc` (no published reader is known) takes it from the accept in its
  `:_cmc:inbox`. A backup taken by this release cannot be restored on an earlier one.

#### Consent retry queue and shared secrets

- **Hardening** (an item planned in section 5) and a lower-severity fix; not counted.
- **What changed:**
  - A record waiting in an account's consent (CMC) retry queue holds credentials (a counterparty's
    endpoint with its token, the account's own back-channel endpoint, an invite's capability URL).
    They are stored sealed under the core's token key, and a record that ends (delivered, settled,
    failed for good, retired) keeps no credential URL. Records of an earlier release are sealed at
    their next write, and an ended record kept with a clear credential is scrubbed at the first
    pass of the retry loop. A pending record whose credential does not open (the key was changed,
    the core ran an earlier release and came back, a backup was restored on another core) is
    retired unsent (`cmc-retry-credential-unreadable`) and logged.
  - A shared secret nobody retrieves before its `ttl` no longer keeps its payload at rest: after
    each pass of the account auto-deletion sweep (every 6 hours by default, whether auto-deletion
    is enabled or not), pending items past their expiry are discarded, their secret and signature
    value dropped.
  - `events.get`, `events.getOne` (history included) and the `events.delete` that discards a
    pending item return a shared-secret item without its secret, signature value and key hash, for
    every reader. Until this release the account's personal token and the access that created an
    item could read a pending item's secret and passphrase through these calls without consuming
    it; other accesses were already refused the item. A read whose streams can reach shared-secret
    items may carry `content` conditions on readable metadata only, and any other condition is
    refused (`shared-secret-content-query`), so that no condition can test the withheld values; the
    same rule applies to the scopes of socket.io subscriptions and webhooks. `sharedSecrets.retrieve`
    is the only way to the secret, once.
- **Residual:** with the retry loop off, nothing rewrites the queue: records of an earlier release
  keep their clear credentials until a loop runs. An operator backup (`bin/backup.js`) still holds
  the payload of pending shared secrets.
- **Operator action:** nothing to configure. Roll back, or change the token key, while the retry
  queue is quiet: a pending record whose credential no longer opens is retired, and its counterparty
  never gets that notice.

#### OAuth applications registered by developers

- **New surface** (off by default); not a counted finding.
- **What changed:** with `oauth.clientRegistration.mode: delegated` (under the default, `curated`,
  every new account method answers `451`), accounts register their own OAuth applications through
  new account routes (`/<username>/oauth-apps`, `/<username>/oauth-publisher`), usable with a
  personal token or a delegate's token only (app and shared tokens answer `403`), and
  administrators review the submissions over
  `/system/admin/oauth/clients/<clientId>/submission`. A client secret is answered once and only
  its hash is stored; redirect URIs must be https, or http on a loopback host, without fragment or
  user information; audiences must be entries of the operator's
  `oauth.clientRegistration.audiences`, empty by default, so that no application can be registered
  until the operator lists them; creations, secret rotations and publisher requests are limited.
- **Operator action:** none while the mode stays `curated`.

#### Lower-severity hardening in 2.0.0-rc.94

- **Error log of administration routes:** for a request that went through the administrator gate
  (admin key or session), the logged error message loses its quoted values and the error data
  keeps its keys only, so a lookup of an account that does not exist (a mistyped name) no longer
  puts the name in the log. This completes the request-log redaction of 2.0.0-rc.93; the client
  answer is unchanged.
- **Access requests, requester display:** access requests may carry a self-declared name, logo and
  purpose (`requesterDisplay`), shown on the auth page as an unverified claim next to the app id;
  invisible and format characters refused, logos only from operator-listed hosts
  (`access:logoHosts`, empty by default), stored in canonical URL form.
- **Mail subjects:** a subject that interpolates free text is sent as plain text; control
  characters, line breaks included, become a space, so an interpolated value never starts another
  header.
- **Operator action:** none; list in `access:logoHosts` the hosts whose declared logos the auth page
  may show.

#### Dependency updates in 2.0.0-rc.94

- Dependency updates, not audit findings, in the release lockfile:
  - `engine.io` 6.6.13 (was 6.6.11; GHSA-v775-f652-7rv6, high, fixed in 6.6.12): a runtime
    dependency, under the socket.io server of the API. The advisory describes an unhandled socket
    error, raised by an unauthenticated upgrade request to a path other than Engine.IO's that the
    client cuts short, which stops the process.
  - `cross-spawn` 7.1.2 (was 7.0.6; GHSA-ghv9-86vm-4v8m, critical, fixed in 7.1.0): command
    injection through the arguments of a batch file, on Windows only. It is used by development
    tools (lint, test coverage); in the installed server it sits only under an optional e-mail
    preview module that the server turns off (`preview: false`). No runtime exposure on a core.
- **Operator action:** pull the new image, or `npm install` on a native install.

### Fixed in 2.0.0-rc.95 (deployed)

2.0.0-rc.95 is a security hotfix of 2.0.0-rc.94. It fixes one counted finding (High) and two
lower-severity ones, found by a review of the administrator routes' handling of delegate tokens and
of delegate token renewal, made in December 2026.

#### A delegate token was accepted as the account's own sign-in by the administrator routes

- **Severity:** High (counted). Precondition: the attacker is an accepted delegate (account delegation) of an
  account that holds an administrator grant, or that can claim one with a claim code it was given. Medium where
  administrators must use a second factor and the account has one enrolled.
- **What could happen:** the routes that take an account's personal token to open, renew or step up an
  administrator session, claim an administrator code or name the first administrator accepted a delegate token as
  if the account had signed in. The delegate could open or renew that account's administrator session and use its
  permissions, except the acts that need a recent second factor (granting or revoking roles, minting claim codes,
  deleting accounts): the session it opened carried no second factor and a step-up with the delegate token was
  refused. It could also claim a code for the account or make it the first administrator during setup. Where the
  second factor is required for administrators, opening a session, claiming and naming the first administrator
  were refused, with an answer that told the delegate the account held a grant; renewing an existing session was
  not refused.
- **Affected:** 2.0.0-rc.91 to 2.0.0-rc.94.
- **What changed:** these routes accept only a sign-in of the account itself; a delegate token gets the same
  answer as a wrong token. New rule: an account that has a delegate (a pending, active or stale delegation, until
  it is detached) is not used for administration: it opens, renews or steps up no administrator session, claims
  no role, is not named first administrator and is granted no role; an account holding an administrator role does
  not take a delegate. A delegate can reach a sign-in of the account it acts for (an email change, then a password
  reset), so this keeps a delegate away from administration whatever path it takes.
- **Operator action:** an administrator account that has a delegate must detach it (or cancel the pending request)
  before its next administrator session.

#### A renewed delegate token was unusable

- **Severity:** Medium (not counted: availability only, no exposure).
- **What could happen:** after the session behind a delegate token ended (a logout by one of the delegate's
  clients, or its expiry), the token route answered a new token that the platform refused everywhere, and an
  endpoint still carrying the old one, until the account detached and attached the delegate again. No credential
  was exposed and no access was widened: the old token stayed refused.
- **Affected:** 2.0.0-rc.93 and 2.0.0-rc.94.
- **What changed:** the renewal replaces the stored token through a dedicated path limited to delegate tokens,
  safe against concurrent renewals (a live token held by another client is kept), and the answer is read from the
  stored access, so the token and the endpoint always agree.
- **Operator action:** none.

#### A role could be granted to an id that is no account

- **Severity:** Low (not counted).
- **What could happen:** the role grant route, and the operator tool's `roles grant`, accepted any well-formed id,
  so a typo or a literal `undefined` left a standing administrator grant for no account. Only a platform owner
  (with a recent second factor) or the admin key could write one; account ids are generated by the server, so no
  one could choose to take such a grant over.
- **Affected:** 2.0.0-rc.92 to 2.0.0-rc.94.
- **What changed:** a grant is written only for an existing account of the core that answers the request (an
  account of another core is granted on its home core); the platform portal 0.3.1, served by default from this
  release, sends the grant there; anything else is refused and nothing is written. Stray
  grants written before stay listed and are removed with the revocation route.
- **Operator action:** list the roles (`node bin/admin.js roles list`) and revoke any grant shown as "not an
  account of this core" that no core holds.

### Fixed in 2.0.0-rc.96 (deployed)

2.0.0-rc.96 fixes three counted findings (one Medium, two Low) and carries hardening of the administration
routes. The Medium was found by an investigation of the cross-account messaging revoke path, the PostgreSQL
restore one by a review of the storage engines' SQL building, and the review one by a review of the OAuth
review routes, all made in December 2026.

#### A refused relationship revoke was carried out by the retry loop

- **Severity:** Medium (counted). Integrity and availability of consent relationships; no data read.
  Precondition: an app or shared access able to write a `consent/revoke-cmc` event on a `:_cmc:apps:*` stream of
  the account, and the id of the relationship access to end (ids appear in accept and inbox events).
- **What could happen:** the core checked, after the revoke event was stored, that its writer could delete the
  access it names, and recorded `cmc-revoke-forbidden` when it could not. That failure was retryable, and the retry
  loop replayed the trigger without the writer's access, where the check passed. About a minute later the
  relationship or group membership was ended without authority.
- **Affected:** releases up to 2.0.0-rc.95 that ran the retry loop (`cmc.retryLoop.enabled`, on by default since
  2.0.0-rc.53).
- **What changed:** the revoke is refused at write, before anything is stored (`403 forbidden`,
  `data.id: cmc-revoke-forbidden`), with the `accesses.delete` rule; `cmc-revoke-forbidden` is no longer retried;
  a replayed revoke is judged against the access that wrote it, and refused when that access is gone or expired.
  An app token revoking a relationship access the plugin created itself now needs a personal token.
- **Operator action:** nothing to change; to find past use, look on each account for retry records
  (`cmc-internal/retry-cmc`, stream `:_cmc:_internal:retries`, read with the storage tools) whose `originalType` is
  `consent/revoke-cmc`, whose `lastFailureReason` was `cmc-revoke-forbidden` and whose `status` is `succeeded`. A
  relationship ended this way stays ended: the parties re-establish it.

#### PostgreSQL restore: item keys of a backup file reached the SQL text

- **Severity:** Low (counted). Precondition: a backup file the attacker can write, restored by an operator.
- **What could happen:** on the PostgreSQL engine, a restore (`bin/backup.js` restore) built the column list of
  each `INSERT` from the keys of the items in the backup file (streams, accesses, profile, webhooks, events). An
  altered or crafted backup could run its own SQL with the core's database rights during the restore, beyond the
  data of the restored accounts. Backups written by the core never contain such keys. The SQLite engine writes a
  fixed column list and was not affected. No API route reaches this import.
- **Affected:** 2.0.0-rc.1 to 2.0.0-rc.95, PostgreSQL engine only.
- **What changed:** each item key is mapped to its column, and the column must be a plain lowercase identifier;
  any other key refuses the import (`invalid-column-name`), checked for the whole batch before the first write, so
  a refused import writes nothing. The same check guards the other inserts built from object keys (single-row
  inserts, webhooks, event creation and event history rows). Valid backups import as before.
- **Operator action:** none after upgrading. If a backup from an untrusted location was restored on a PostgreSQL
  core before this release, check the database for changes the restore should not have made, or restore it again
  on this release, which refuses a tampered file.

#### An administrator could review its own account's OAuth applications

- **Severity:** Low (counted). Precondition: an administrator holding a review permission whose account owns a
  client or is a publisher, or is an active delegate of such an account.
- **What could happen:** the review acts of `/system/admin/oauth` (approve, unvalidate, resume, approve or reject a
  submission) and the publisher decisions accepted an administrator session acting on its own account's clients,
  or on those of an account it is the delegate of, so one person could both publish an application and validate
  it, without a second reviewer.
- **Affected:** 2.0.0-rc.92 to 2.0.0-rc.95 (the submission and publisher routes since 2.0.0-rc.94).
- **What changed:** these acts are refused to such a session (`403 review-conflict-of-interest`, with the reason)
  and the refusal is recorded in the platform trail. For an administrator session they are served by the owner's
  home core only (`421 not-home-core` elsewhere; `503 review-conflict-unavailable` when the check cannot be made,
  nothing done). `suspend` stays open; the admin key holds no account and is not concerned. Team members of a
  group account, their delegates and chains of delegates were outside this rule until 2.0.0-rc.98, which
  refuses team members of the owner's account and their delegates, and no longer lets a delegate token act as
  a delegate (see that release).
- **Operator action:** on a multi-core platform, use the platform portal 0.4.0 (the default entry of this release),
  which sends these acts to the owner's home core.

#### Hardening in this release (not counted)

- **Delegation failure answers:** the `delegation-delivery-failed` (503) and `delegation-creation-failed` (502)
  answers no longer carry `data.cause`, the internal error message, which could quote an endpoint with its token or
  an internal error; the detail goes to the core's log with URL user-info removed. No path known puts a credential
  in such a message on the supported Node version.
- **Account erasure by an administrator** (`POST /system/admin/users/erase`, permission `users:erase`, owner role
  only): always a recent second factor, deletion guards strict and fail closed, an administrator's account erased
  only by a platform owner or the admin key, recorded in the platform trail by id and keyed name hash, never the
  name. A failed deletion guard no longer answers its error text.
- **Administration follow-ups:** reads of the platform trail are recorded in it (filters by id or keyed hash, never
  a name in clear); the error log no longer carries the `username` of administration request bodies;
  `bin/breach-scope.js` withholds administrators' account ids by default; `platform-trail` is a reserved username;
  the SMTP transport's waits end after 30 s; invitation tokens are capped at 10 000 rows and their descriptions
  refuse control and bidirectional characters; an administrator session gets `homeCoreUrl` instead of a cross-origin
  `307`; the erasure ledger key is generated by the install wizard and carried by the join bundle (new installs).
- **Hosted-site proxy** `forwardQuery: false` keeps the page's query (portal section, list filters, a searched name)
  out of the upstream's logs; `bin/init.js` writes it for the portal proxied from GitHub Pages. Operator action: an
  existing install adds `forwardQuery: false` to its `hostedSites.<portal site>` entry by hand.
- **Cross-account messaging:** reserved streams named by an event are not recreated for an account that is gone or
  being erased.
- **Account app** (released on its own, app-web-user-account 0.41.0, deployed with this release): on an access
  request, the auth page names a catalogued app only for a browser arriving from that app's listed origins;
  any other request shows the requester as self-declared.
- **Rule change, on purpose:** an app access holding `create-only` on a stream may create a shared access with
  `create-only` (or `none`) on that stream, never more; a created access still holds no capability its creator lacks.

### Fixed in 2.0.0-rc.97 (deployed)

2.0.0-rc.97 fixes two counted findings (one High, one Low). The High comes from a dependency advisory published on
2026-12-01; the Low was found by a review of the consent check on access requests, made in December 2026. The release
also ships the managed user storage (off by default) and hardening of the administration routes.

#### A WebSocket client could exhaust the server's memory through automatic pong replies (dependency `ws`)

- **Severity:** High (counted). Unauthenticated loss of availability.
- **What could happen:** `ws` up to 8.22.2 (GHSA-37g9-w4hg-h9qr) answers every ping with an automatic pong without
  bounding the replies waiting to be sent, so a client sending pings faster than it reads could make the server's
  memory grow without limit. The core's socket.io endpoint uses `ws`, and it checks the access token in the socket.io
  namespace middleware, after the WebSocket is open: a client with no credential could open `/socket.io/` and send
  pings.
- **Affected:** every release up to 2.0.0-rc.96 that serves socket.io.
- **What changed:** `ws` 8.23.1 (with `socket.io-adapter` 2.5.9); lock file only. `npm audit --omit=dev` reports 0.
- **Operator action:** pull the new image, or `npm install` on a native install. A reverse proxy that limits
  WebSocket message rates lowers the exposure of an older release.

#### The consent check on an access request read a cached copy of the access

- **Severity:** Low (counted).
- **What could happen:** when a user accepted an access request, the check that the grant does not exceed the offer
  read the access behind the posted token through the access cache. On a core running several API workers, a copy
  cached just before the auth page changed that access could be judged instead of the stored one for a short window,
  accepting a grant wider than the offer, or refusing a valid one.
- **Affected:** releases up to 2.0.0-rc.96 that run several API workers.
- **What changed:** the check always reads the access from storage. When the account lives on another core, that
  core's `access-info` still answers the check through its own cache.
- **Operator action:** none.

#### Hardening and changes in this release (not counted)

- **Dependency `node-forge`** 1.4.4 (GHSA-w73w-hhm4-q25p, low: multi-prime RSA private keys read as two-prime keys).
  The core uses it only to generate a short-lived self-signed placeholder certificate and never reads a private key
  with it; the ACME client's own use goes through node's crypto. Not reachable.
- **Managed user storage** (new, off by default, `managedStorage.active: false`): a per-account store the platform
  controls. Every access the holder creates is capped by the platform's policy at each use. Platform accesses are
  minted per account by an administration route (`managedStorage:write`, recent second factor); the holder never sees,
  lists, changes or deletes them, and they cannot create webhooks or shared secrets nor hold permissions outside the
  store. A managed stream the holder may not see answers exactly as an absent one. Every administration call is
  recorded in the platform trail without content and without the account name in clear. Reviewed before release; no
  counted finding. An `accesses.create` / `accesses.update` body with a `clientData.managedStorage` key, or an access
  name starting with `platform:`, is refused (403). `streams.update` / `streams.delete` now judge the requested
  canonical id rather than the in-store id the store answers.
- **Cross-account messaging:**
  - An app access holding `contribute` or `manage` on a relationship's scope stream may now end that relationship;
    `*` at `contribute` or `manage` counts as every scope. This widens the 2.0.0-rc.96 revoke rule on purpose; shared
    accesses never take this branch.
  - Member replies on a group account carry a `sentBy` attribution: the group's core stamps it from the membership,
    the receiving core drops one that names its own account or members, and readers show it only as the statement of
    the sending core.
  - Members can no longer delete chat messages; member chat is rate limited (`cmc.memberAccess.chatRatePerMinute`
    60, `chatBurst` 120).
- **Administration:**
  - The auto-deletion sweep runs the deletion guards strict: a guard that cannot decide holds the erasure, retried at
    the next pass.
  - The legacy admin-key route `/reg/admin/invitations/post` has the same 10 000-row cap and description rule as the
    administration route.
  - A session refused for want of a recent second factor is recorded in the platform trail (never the token).
  - The record of a platform trail read no longer holds a time range. A failed record no longer silences that reader
    for the hour.
  - Delegation log lines carry the error's name and code only, never its message, which could quote a request body.

### Fixed in 2.0.0-rc.98 (deployed)

2.0.0-rc.98 fixes four counted findings (one Medium, three Low), all in account delegation. They were found by a
review of account delegation (chains of delegates and the credentials delegation keeps), made in December 2026; two
of the Low were found while the fix of the other two was reviewed. The release also ships the DNS zone in the
platform store (new administration surface, reviewed before release), EDNS(0) in the embedded DNS server, and
hardening of the OAuth review and of the managed store's listing.

#### A delegate of a delegate obtained an owner-equivalent token of the first account

- **Severity:** Medium (counted). Authorization: an account the owner never chose acted with an owner-equivalent
  token on its account, and no record on the owner's side named it. Precondition: account delegation on, an account
  with an accepted delegate, and that delegate with an accepted delegate of its own.
- **What could happen:** a delegate token is the personal-class token an accepted delegate holds on the account it
  manages. Used on that account, it could ask a delegate token for the accounts that account itself manages
  (`POST /{username}/delegations/controlled/{account}/token`), accept a delegation invite for it, or create a
  controlled account for it. So the delegate of a delegate obtained the middle account's delegate token on the first
  account: a token equal to that account's own sign-in for every method that takes a personal token, held by an
  account its owner never chose.
- **Affected:** releases up to 2.0.0-rc.97 with account delegation on.
- **What changed:** these three calls answer `403 delegation-chain-not-allowed` to a delegate token, also inside a
  batch call; they need a sign-in of the account itself. Listing, refusing an invite, dismissing a stale row and
  inviting another delegate for the account are unchanged. Every client-facing delegation method is classified when
  the server starts, and one in neither class stops the start. The check runs on the core of the account the token
  acts as: on a multi-core platform it holds once every core runs this release.
- **Residual:** a delegate has owner-equivalent control of the account it manages, so an act that gives it a sign-in
  of that account (setting its password, or another change of that account's credentials open to a delegate token)
  lets it sign in as that account and then act as its delegate. The fix removes the silent path, not that one; MFA
  changes are refused to a delegate token.
- **Operator action:** a token obtained through such a chain before the upgrade is the delegate token of the account
  in the middle on the first account, shared by all of that delegate's clients; its ordinary use keeps the session
  alive, so it does not expire on its own. To end it, the first account's owner detaches that delegate and invites it
  again, or the delegate signs out with its delegate token and asks a new one.

#### A delegate could read the credential that removes its own record of a delegation

- **Severity:** Low (counted). Integrity of delegation records; no account data read.
- **What could happen:** the accesses the platform keeps for a delegation (the control and notify channels, a pending
  invite's capability, the delegate's token) were returned with `token` and `apiEndpoint` by `accesses.get` and
  `accesses.getOne`. A delegate could read the notify credential in its own access list and use it to remove its own
  record of the delegation, while its delegate token kept working and the controlled account still listed the
  relationship as active: anything reading the delegate's side (a view of who acts for whom) was misled. A sign-in of
  the controlled account could likewise read its delegate's token and the control credential.
- **Affected:** releases up to 2.0.0-rc.97 with account delegation on.
- **What changed:** these accesses are listed without `token` and `apiEndpoint` for every caller but the access
  itself (history included); `clientData.delegation` still identifies them. Accesses a delegate granted (apps,
  shares, consents) are unchanged.
- **Operator action:** none.

#### The controlled account could obtain its delegate's token by signing in with the delegate's app id

- **Severity:** Low (counted). Attribution: acts recorded under the delegate's name.
- **What could happen:** a delegate token is the session of the app id `delegation:<delegate>@<host>` on the account
  it manages. A sign-in of that account naming the same app id, from a trusted origin, was answered the delegate's
  live token, which the account could then use under the delegate's name.
- **Affected:** releases up to 2.0.0-rc.97 with account delegation on.
- **What changed:** sign-in, third-party sign-in and registration refuse an app id starting with `delegation:` (in any
  case) with `400 invalid-operation`, before the password is checked, whatever the delegation setting.
- **Operator action:** none.

#### With delegation off, a client could write a delegation marker on its own accesses

- **Severity:** Low (counted). Latent: no effect while delegation stays off.
- **What could happen:** with `delegation.active: false`, `accesses.create` and `accesses.update` accepted a
  client-written `clientData.delegation`, the marker by which delegation recognises its own accesses. Once delegation
  was turned on, such an access would have been treated as one the platform created for a delegation.
- **Affected:** releases up to 2.0.0-rc.97 run with account delegation off.
- **What changed:** a client-written `clientData.delegation` is refused (`400 invalid-operation`,
  `data.id: delegation-clientdata-forbidden`) whatever the setting, as it already was with delegation on.
- **Operator action:** none.

#### Hardening and changes in this release (not counted)

- **DNS zone in the platform store** (new administration surface, reviewed twice before release): the bare domain's
  records (A, AAAA, TXT, MX, CAA, NS, SOA, the reserved row `@`) and MX and CAA records of other names can be held in
  the platform store and are served by every core. Writing or deleting `@`, and moving a name a core's files reserve
  (`dns.staticEntries`) to the store, need the new permission `dns:zone` (owner role only, scope platform, a recent
  second factor). Guards refuse a write while a core of an earlier release runs (it would drop rows it cannot read), a
  CAA change that would stop the platform's own certificate renewal unless acknowledged, and an NS set that no
  longer delegates to the platform's DNS cores unless acknowledged. The platform trail records the bare domain's
  values before and after (public DNS data) and, for other names, the record kinds; `bin/dns-records.js` records each
  write and removal there too, and refuses a write it cannot record. A core whose `dns.domain` differs from the
  platform's logs an error at boot and reports it. Fixed on the way: an MX of priority 0 in the files was served as
  10, and CAA flags were not checked.
- **Lockdown by permission:** `admin.lockdown.permissions.refused` refuses every act only a listed permission
  allows, to administrator sessions and the admin key alike (`403 admin-lockdown-permission`), `/reg/records`
  included; `dns:zone` is the one this release knows, and the `gitops` profile lists it, so no store row replaces
  the files' zone there. Under `gitops`, `/reg/records` also refuses a new row under a name the platform answers
  itself. A release earlier than this one refuses to start with the setting. Rows already in the store when the
  setting is applied are kept: remove `@` with `bin/dns-records.js delete @` from a core's shell.
- **Embedded DNS: EDNS(0)** (RFC 6891). A query with an OPT record gets an OPT in every reply; UDP answers to it may
  reach the size the client offers, at most 1232 octets. Every UDP answer sent whole above 512 octets counts against
  the per-network response rate limit (`dns.responseRateLimit.perSecond`), whatever the name, so the larger answers
  cannot be drawn unmetered with a forged source address. A malformed OPT is answered FORMERR without an OPT; an
  EDNS version above 0 is answered BADVERS.
- **OAuth review, separation of duties:** an administrator session whose account holds an active membership of the
  account that owns the client, or of the publisher (a team member of a group account), is refused the review acts
  and publisher decisions (`403 review-conflict-of-interest`, reason `member-of-owner`). A membership now records its
  member's account id, stamped by the member's core; a value written by the client is removed. A membership recorded
  without that id whose member the owner's core cannot tell apart from the reviewer is refused too
  (`membership-unverified`). The rule also refuses an administrator whose account is an active delegate of an active
  member of the owner's account (`delegate-of-member`; `member-delegation-unverified` when it cannot be decided), for
  members on the owner's core; a member on another core is not covered. Remaining limit: the account-id match is a
  guarantee only for membership offers minted by a platform core (closed in 2.0.0-rc.99: the id is recorded only for a
  member of the platform verified on its own endpoint, and the offer behind a membership is checked).
- **Delegation, documented limit:** detaching a delegate does not revoke the relationship credentials (cross-account
  messaging endpoints, a membership's endpoint included) it already read from the account's `:_cmc:inbox`; the
  account rotates them by ending the relationship and creating it again.
- **Managed store listing:** `streams.get` with `parentId: ':_managed:'` lists the part of the store the access may
  see, without the streams withheld inside it, where it answered `403` when the user policy had no entry for the
  store root; an access that may see nothing there is still refused. No read or write right changes. `bin/admin.js
  managed-storage root create` derives the API endpoint as the server does and prints the token (on some cores it
  created the root and printed no token); without any API endpoint it refuses before creating anything.
- **Administration:** the account list (`GET /system/admin/users`, `users:read`) carries the account fields marked
  shown, never the hidden ones nor the password.
- **Dependency `fast-xml-parser`** (GHSA-7cfw-w2rf-f3jc, moderate: regular-expression denial of service in its XML
  validator), pulled by the S3 client, is out of the tree (`@aws-sdk/xml-builder` 3.972.43). `npm audit --omit=dev`
  reports 0.

### Fixed in 2.0.0-rc.99 (deployed)

2.0.0-rc.99 fixes seven counted findings (one High, four Medium, two Low). The High and the other cross-account
messaging findings were found by a review of how the consent handshake establishes a counterparty's identity and of
what a counterparty's access may change, made in December 2026; the delegation findings by a review of the limits of
delegation invites and of controlled-account creation, made in December 2026, and the last Low while the fix of one
of them was reviewed. The release also ships new administration surface reviewed before release (rolling worker
restart, configuration history), a per-group choice of what a member's chat reply discloses, a short e-mail
verification code, and an opt-in retention of the platform trail.

#### A consent counterparty's identity was not bound to the host it was reached at

- **Severity:** High (counted). Impersonation across platforms in the consent handshake; precondition: an HTTPS
  server the attacker controls, and an invite link or an accept to answer.
- **What could happen:** in the consent handshake a peer names itself (`user@host`), in the offer read through an
  invite link and in the accept the requester receives. That name was taken as written, so any server could present
  itself as an account of another host, in both directions: on the accepter's side the grant and its token went to
  the impersonating server, whose back-channel could also end the real relationship; on the requester's side a
  relationship was recorded in a real account's name. Separately, a holder of an invite link could pass off as the
  named account's grant one that account had given the holder, and record or re-pair a relationship on it.
- **Affected:** releases up to 2.0.0-rc.98.
- **What changed:** the identity is taken only when the endpoint used (invite link, granted `apiEndpoint`,
  back-channel endpoint) is the one the named host's platform gives that user: this platform's own `service.api`,
  the `api` template the host publishes at `https://<host>/reg/service/info` (then `https://reg.<host>/service/info`)
  anchored on that host, or a `cmc.trustedPeers` pin. An incoming accept must carry a grant minted for this account
  (`access-info` read with the granted token: role, the exact identity this account stamped on its offer, the
  invite's scope, the named account). An offer is valid only in the offer stream of its own invite link; offer
  identity fields are always stamped by the requester's core; back-channels and replacements must match the verified
  endpoint. A refused handshake records nothing and sends nothing.
- **Operator action:** pin in `cmc.trustedPeers` any peer platform whose service information is not at one of the two
  addresses; consent invites minted by an earlier release that could not stamp the requester's identity are refused
  at accept: issue them again.

#### Pending delegation invites could hide an account's active delegate relationships

- **Severity:** Medium (counted). Targeted availability; precondition: account delegation on, any account.
- **What could happen:** relationships were read from the first 1000 delegation records of any status. Any account
  could send another account enough invites to push its active relationships out of that window: getting a delegate
  token, accepting or refusing an invite, listing controlled accounts and the checks made at account deletion then
  missed them. Refusing an invite also removed the delegate's record of an active relationship.
- **Affected:** releases up to 2.0.0-rc.98 with account delegation on.
- **What changed:** relationships are read by status and by relationship id; an account holds at most 50 pending
  invites received and 20 sent (`429 delegation-too-many-pending-invites`); invites expire after 30 days, those of
  earlier releases included, and are deleted at the next write; `refuseAttach` acts on pending invites only.
- **Operator action:** none.

#### Controlled-account creation bypassed the invitation-token rule of registration

- **Severity:** Medium where registration needs an invitation token, Low elsewhere (counted as Medium).
- **What could happen:** `delegations.createAccount` created an account without the invitation token a registration
  needs, so an account with delegation could open accounts on a closed platform, with no daily limit.
- **Affected:** releases up to 2.0.0-rc.98 with account delegation on.
- **What changed:** the method follows the registration policy (`invitationToken`, consumed on success), answers
  `403` while the platform setup is pending, and is limited to 20 created accounts a day per account
  (`429 delegation-too-many-accounts-created`). `delegation.accountCreation.followRegistrationPolicy: false` keeps
  the previous behaviour of the token rule.
- **Operator action:** on a closed platform, give invitation tokens to the integrations that create controlled
  accounts, or set the opt-out.

#### Counterparties whose identities collide after slugging shared streams and relationship keys

- **Severity:** Low-Medium (counted as Medium). Precondition: a lookalike host and the victim's consent to a
  relationship with it.
- **What could happen:** a counterparty is named in stream ids by a slug that drops a port and maps `.` to `-`, so
  `bob@clinic.example.com`, `bob@clinic-example.com` and `bob@clinic.example.com:8443` shared one: an account
  related to two of them gave both the same per-peer chat and collector streams and the same relationship key.
- **Affected:** releases up to 2.0.0-rc.98.
- **What changed:** a new relationship is refused when its counterparty's slug is that of another counterparty of
  the account (`cmc-counterparty-identity-conflict`); identities are compared exactly; the per-peer streams record
  their counterparty. Stream ids are unchanged, nothing is migrated.
- **Operator action:** none. Pairs that already shared a slug keep working; the core logs a warning naming the
  accesses. Since 2.0.0-rc.100 a withdrawal sent by one of them ends only its own relationships.

#### A consent counterparty could edit a group member's chat reply on the group's copy

- **Severity:** Low (counted). Integrity and attribution of a conversation record.
- **What could happen:** the patient's back-channel access may write on the group's chat stream for that patient. It
  could also update or trash a member's reply there, and such an update re-stamped the reply's sender as the
  patient.
- **Affected:** releases up to 2.0.0-rc.98 with group accounts in consent.
- **What changed:** a counterparty access may update, trash or delete a chat or system message, or change its
  attachments, only when it wrote it (`403 cmc-counterparty-not-author`). No permission level changed; every
  delivery between cores is a create.
- **Operator action:** none.

#### Controlled-account creation stored an unproved e-mail as the account's address

- **Severity:** Low-Medium where e-mail proof is required at registration (counted as Medium); denial and misdirected
  mail, no takeover.
- **What could happen:** an account creating a controlled account could give any address, which became that
  account's e-mail and was reserved on the platform without proof: its owner could not register with it, and the
  account's mails went to it.
- **Affected:** releases up to 2.0.0-rc.98 with account delegation on.
- **What changed:** where proof is required at registration, the address is the account's e-mail only with the proof
  a registration needs (`emailProof`); otherwise it is recorded as pending, reserves nothing, and becomes the
  account's e-mail when its holder opens the verification link or enters its code. On a multi-core platform the rule
  holds once every core runs this release.
- **Operator action:** none for the fix. Accounts created by a delegate with an address before the upgrade keep it.

#### An account's language reached the mail-service URL

- **Severity:** Low (counted). Applies with `services.email.method: microservice` only; the mail stays on the host
  of the configured mail service.
- **What could happen:** the account's language is a path segment of the URL a mail is posted to. Registration and
  account updates checked its length only (5 characters at most), and the language of an account created by a
  delegate was not checked at all: a crafted value could post the mail (service key, recipient, link or reset token)
  to another path of the mail service.
- **Affected:** releases up to 2.0.0-rc.98 with `services.email.method: microservice`.
- **What changed:** a language that is not a language tag is replaced by `services.email.defaultLang` (else `en`)
  for every mail and delivery method; `createAccount` refuses one.
- **Operator action:** none.

#### Hardening and changes in this release (not counted)

- **Platform configuration** (new administration surface, reviewed before release): `POST
  /system/admin/core/restart-workers` replaces a core's workers one at a time (`cores:write`, a recent second factor,
  refused by the `cores` lockdown); the consent retry loop is handed from a replaced worker to its replacement
  without overlap. Configuration history and revert (`GET /system/admin/platform-config/history`, `config:read`;
  `bin/platform-config.js`), a sensitive value recorded as set with a fingerprint at most. New permission
  `config:security` (owner only, platform scope) to write keys marked owner-only and to remove keys this release
  does not know. Each core publishes keyed fingerprints of its platform-wide secrets, only for secrets the
  production rule accepts, and only to `config:security` holders. `validateOnly` dry runs are not audited. With
  Let's Encrypt on, `letsEncrypt.atRestKey` is held to the rule of the other required secrets.
- **Group accounts: what a member's chat reply discloses.** A group account chooses, through
  `account.setGroupSettings` (personal token of the owner or of its delegate, audited, every change kept), whether a
  member's reply to a patient names the member's account (the default), a pseudonym (HMAC-SHA256 of the member's
  identity under a random per-group key held in a hidden plugin stream no API returns), or nothing. The mode is fixed
  when the message is written and the group's copy keeps the member's account; the patient's back-channel access
  reads the forwarded shape only; a setting or key that cannot be read refuses the write, and an unknown stored
  setting reads as `none`; a receiving core drops a pseudonym it cannot validate. Not covered: the access a member
  opens on a patient's data still names that member.
- **OAuth review:** a membership's member account id is recorded only for a member of this platform verified on its
  own endpoint, and the offer behind a membership is checked, which closes the limit stated with 2.0.0-rc.98.
- **Platform trail retention and export:** `audit.platformTrail.retentionDays` (per core, YAML only, never through
  the platform store, so that an administrator session cannot shorten the record of its own acts; off by default)
  removes records older than the period once a day, after writing a record of the removal in the trail and reading
  it back. `bin/admin.js audit export` writes the trail as JSON Lines with a manifest and a SHA-256, and is recorded
  in the trail. An opt-in watermark (`audit.platformTrail.pruneOnlyExported`) removes only what recorded exports
  cover; `bin/admin.js audit prune` removes by hand under the same rules, records older than 30 days also where no
  retention is set.
- **Backups:** whole-core backups carry the runtime DNS records, the bare domain's row included (ACME challenge
  records left out); a restore never replaces a record present in the store. The DNS records are keyed by name in
  clear also under `platform.piiMode: hashed` (operator names, not account data): earlier documentation said
  otherwise.
- **Token introspection on a core that is not the platform database's leader** answers from that core's
  replicated copy while it is fresh (`storages.engines.rqlite.localReadFreshnessMs`, 1000 ms by default). An
  operator's client `revoke` or `suspend` made on another core reaches such a core's introspection answers after the
  replication delay, where it was immediate. Revocation of a token by its client, deletion or expiry of its session
  and withdrawal of consent stay immediate. Residual: a platform node down and back within a few seconds, without a
  process noticing, can answer that process from its older copy until it has replayed those seconds of writes.
- **Short e-mail verification code.** The 8-character code mailed next to the verification link has 40 bits,
  so its security rests on the attempt budgets: 5 wrong tries per code and 10 per address of an account per day,
  after which codes are refused without comparison. The code is kept only as an HMAC under a platform secret in the
  cluster-wide store, never in the account's e-mail record; refusals are uniform. Residual: the endpoint is public, so
  a third party who knows a username can spend an address's daily code budget; the link is not affected. Rate-limit
  `/account/verify-email` at the edge.

### Fixed in 2.0.0-rc.100 (deployed)

2.0.0-rc.100 fixes six counted findings (two High, three Medium, one Low). The mail template finding was found by the
review of the platform configuration keys that hold the sign-in pages and the portal's address, made in December 2026;
the two consent findings by a review of how consent and delegation methods name an access once it has been updated,
made in December 2026; the external-id lookup and the access history findings by a check of the methods' documentation
against the code, made in December 2026, and the notification scope finding by the review of the fixes of that check.
The release also ships new administration surface reviewed before release (the sign-in pages, allow-lists and the
portal's address in the platform store, owner-only), size limits on stored fields (on by default) and optional account
quotas, a closed list of consent counterparty platforms, and operator tools that remove credentials left in stored
records.

#### Mail templates could send a one-time secret to another host

- **Severity:** Medium-High (counted as High). Privilege escalation inside the administration; precondition: an
  administrator allowed to edit mail templates, and mail sent in-process (the default).
- **What could happen:** an administrator allowed to edit mail templates, without any right on user accounts, could
  store a template in which the password-reset or verification secret is part of a link or of a remote image address
  on a host of their choosing. The check of templates covered executable code, not where secrets are placed, and its
  list of refused tags did not apply to tags written as raw HTML. A reset secret sent this way lets its receiver set
  the account's password.
- **Affected:** releases up to 2.0.0-rc.99 that send mail in-process (`services.email.method: in-process`). A mail
  service holding its own templates (`microservice`, `mandrill`) is not affected.
- **What changed:** the templates of the mails that carry a one-time secret (password reset, address verification,
  welcome, registration code) are written or removed only by an administrator holding `config:security` (owners),
  with a recent second factor. In them a secret is accepted only as text standing alone or as the whole `href` of a
  link; raw HTML is refused; links and images may name only the platform's own hosts or those listed in
  `services.email.templateLinkHosts`, and a templated address may carry the account's name as a host label of the
  platform's domain, never a secret. In every template, raw-HTML tags that load external resources are refused. A
  stored template that does not comply is no longer used: the shipped template is sent in its place and the core says
  so at start. The platform trail records the digest of the template a write replaces.
- **Operator action:** upgrade every core (a core of an earlier release still accepts an edit by a non-owner); run
  `node bin/mail.js templates validate` and review the templates it lists; list the hosts your templates link to in
  `services.email.templateLinkHosts`; review who holds the `operator` role; if a template of these mails was changed
  by someone other than an owner, treat the reset and verification mails sent since as exposed.

#### A consent could not be withdrawn with the access id the API returns after an update

- **Severity:** High (counted). Consent withdrawal.
- **What could happen:** once a consent grant has been updated (a scope change, a rename), the API returns its id with
  a version suffix. A withdrawal naming that id failed, whoever sent it (either party, a group removing a member, a
  member leaving), and the consent stayed in force; deleting the access was not affected. A group membership
  narrowed by an update did not remove the accesses made for the member on patients' accounts for the teams it
  dropped, and an offboarding did not delete a member access the patient had updated on its own account.
- **Affected:** releases up to 2.0.0-rc.99 with consent (the membership sweep since 2.0.0-rc.53).
- **What changed:** the base id designates the access in every consent and delegation method that takes one; a
  withdrawal ends the relationship whatever the version named; a narrowed membership is swept again (recorded with the
  reason `narrowed`); member accesses are deleted under their current id; a scope update or a delegation detach that
  names an outdated version is refused (`stale-access-id`, with the current serial), and a version is read in plain
  decimal digits only.
- **Operator action:** tell the apps to send again the withdrawals that failed with
  `cmc-revoke-counterparty-access-not-found`. A membership narrowed with an earlier release keeps its member accesses
  until each expires (`cmc.memberAccess.maxTtl`), unless the membership is updated again (a rename is enough) or
  revoked.

#### Accesses made through a consent grant kept the reach a scope update withdrew

- **Severity:** Medium (counted). A bounded disclosure after a withdrawal.
- **What could happen:** a consent scope update rewrote the grant's permissions in place. The accesses the
  counterparty had made through the grant (a group member's among them) kept the permissions the person had just
  withdrawn, until their own expiry or the end of the relationship. The version before the update was not kept, and a
  retry of a scope update already applied could undo a later change of the grant.
- **Affected:** releases up to 2.0.0-rc.99 with consent scope updates.
- **What changed:** a scope update writes a new version of the grant (its serial raised, the version before kept in
  its history); the accesses made through it are narrowed with it, each as a new version, and deleted when nothing is
  left; narrowing an `app` access narrows the shared accesses it manages the same way; two updates of one version are
  no longer both written (`409 stale-resource`); a retry of an applied scope update only delivers its outcome again.
- **Operator action:** none for the fix. Apps that keep or compare grant ids compare the part before `:` (see the
  change log).

#### An external-id lookup could run outside its per-address budget

- **Severity:** Medium (counted). Enumeration; precondition: any token of an account on the core.
- **What could happen:** the lookup of the core that holds an external id (`auth.extIdCores`) is served without
  credentials over its own route, `POST /reg/ext-id/cores`, where each lookup counts in a per-address budget. The
  same method could also be called inside a batch call or over socket.io, where that budget did not apply, so one
  request could test whether many blinded ids are claimed. The refusals of `account.externalIds.claim` / `.replace`
  (an id already claimed) were counted on the HTTP route only.
- **Affected:** releases 2.0.0-rc.58 to 2.0.0-rc.99.
- **What changed:** `auth.extIdCores` is refused inside a batch call or over socket.io (`invalid-operation`); the
  refusals of a claim or a replacement count in the external-id probe budget on every transport, per client address
  and now per account (10 a minute each, then `429 too-many-attempts`); the address budget is shared with
  `POST /reg/ext-id/cores`.
- **Operator action:** none. Users behind one address (a NAT, a bridge server) share the address budget.

#### Notification scopes could match records of the plugin-internal streams

- **Severity:** Low-Medium (counted as Medium). Disclosure by inference; precondition: a token of the account that
  may create a webhook or set socket.io notification scopes.
- **What could happen:** `events.get` never returns the records of the consent (CMC) and account-delegation internal
  streams, but a webhook or socket.io notification scope could name those streams, and its match, with its content
  conditions, told the token about those records.
- **Affected:** releases up to 2.0.0-rc.99 with consent or account delegation.
- **What changed:** a scope naming one of those streams (as a bare id, `streamId`, `any` or `all`, with or without
  the do-not-expand marker) is refused (`400 invalid-parameters-format`) at `webhooks.create` / `webhooks.update` and
  when a socket sets its scopes; a stored webhook scope on one is dropped at the webhook's next rescope (logged; a
  webhook left without scopes is set `inactive`).
- **Operator action:** none.

#### An access's history returned URL credentials stamped by another account

- **Severity:** Low (counted). Disclosure of credentials to the holder of an app or shared access.
- **What could happen:** an app or shared access reading its own access with `accesses.getOne` and
  `includeHistory` got the `history` rows' `clientData`, with the credentials in URLs that another account stamped
  there (a consent counterparty's endpoints). They were already removed from the current row and from an older
  version read directly.
- **Affected:** releases up to 2.0.0-rc.99 with consent.
- **What changed:** those credentials are removed from the history rows too.
- **Operator action:** none.

#### Hardening and changes in this release (not counted)

- **Platform configuration** (new administration surface, reviewed before release): the sign-in pages, the
  allow-lists of access requests, the OAuth2 consent page and logo hosts, and the portal's address are platform store
  keys; all but the portal's custom capabilities are owner-only (`config:security`) with a recent second factor;
  addresses no browser opens are refused; a write after which the core would no longer accept the requesting
  portal's origin is refused (`would-lock-out`); a value a core cannot apply is not loaded on that core; copying a
  core's file values into the store follows the refusals of a write. No store key an administrator without
  `config:security` may write adds a host the mail rules accept.
- **Size limits and account quotas:** new writes larger than a limit are refused (an event's content 10 MiB, its
  client data and description 64 KiB, a stream's or an access's client data and a profile set 64 KiB, 1000
  permissions per access, 100 attachments per event; `0` turns a limit off); what is stored stays readable.
  Per-account quotas of events, attached bytes and accesses can be set (off by default; `403 quota-exceeded`), never
  refusing reads, updates, deletions or the end of a consent. `node bin/admin.js limits report` lists, per account
  of a core, what is above each limit (read only, usernames and counts only). An invalid `limits.*` value now refuses
  the start.
- **Consent counterparty platforms:** `cmc.allowedPeerHosts` (off by default) limits consent and messaging to
  listed platforms in both directions; a relationship that already exists with another host can still be ended by
  either side. `node bin/admin.js cmc audit-peers` lists the relationships whose counterparty does not verify against
  the host it names or is outside the list (read only). A withdrawal sent by a counterparty ends only its own
  relationships, never those of another identity sharing its slug. No token may write in the consent plugin's
  internal streams (such records were never acted on). An offer's requester fields are bounded, a link invalidation
  is validated, and the OAuth2 authorization endpoint reads a consent offer through the guarded client (no private,
  loopback or reserved destination unless the host is listed in `cmc.allowedPrivateHosts`). Account and platform
  names holding `--` can consent.
- **Operator tools that remove stored credentials:** `node bin/cmc-scrub-credentials.js --legacy-collector` removes
  the access tokens that a client library wrote, before 2026-05-27, in plain records of three legacy collector types
  (current, trashed and kept deleted records, and their versions), and reports the accesses those tokens name, never
  a token; the plain run of the same tool now also rewrites the version rows and kept deleted records of the consent
  records. Neither reaches backups, dumps or storage residue: take a new full backup after a run. Since
  2.0.0-rc.101 the legacy collector run reaches every field of such a record and the copies that accesses
  hold in their client data (see that release).
- **Lower-severity fixes:** the invitation token of a failed account creation is usable again; changes of an
  account's primary e-mail run one at a time (a removal beside a verification could leave the address reserved with
  no entry); on an account's own host only a first path segment equal to its name is read as that name, and nine
  route names are reserved as new usernames; a form body holding `_json` twice is refused; `undefined` is refused as a
  new username.
- **Methods (behaviour changes from the documentation check and its review):** a delegated personal access updates,
  deletes or tests only the webhooks it created (`403 forbidden`); `GET /reg/cores?email=` answers a core URL only,
  never an endpoint naming the account; `events.getOne` on a deletion record answers `404 unknown-resource` to an
  access that does not read the whole store; the external id release notice and the OAuth review decision mail are not
  sent to an address another account holds.

### Fixed in 2.0.0-rc.101 (deployed)

2.0.0-rc.101 adds no counted finding. It ships lower-severity fixes found by a design review of how the consent plugin
finishes an accept whose handling was cut, by a check of the documentation of the business component and of the API
server against the code, and by the reviews of those fixes, all made in December 2026; new administration surface
reviewed before release (the data policy settings in the platform store, owner-only); and a wider reach of the operator
tool that removes the tokens left in legacy collector records.

#### Lower-severity fixes and hardening in this release (not counted)

- **Consent, single-use invite links:** an accept that failed retryably before its relationship was made, then retried
  by the requester's retry loop, skipped the checks a delivered accept passes, so a retry that came after another
  accepter had consumed the link opened a second relationship on a link meant for one (the same outcome as the
  concurrent accepts fixed in 2.0.0-rc.78, through another path). A consumed link now records which relationship
  consumed it (an opaque reference, never an access id), and any other accept on it, delivered or retried, is refused
  before anything is written; a retried accept takes the link's claim like a delivered one, and one that cannot read
  its link fails retryably. An accept whose handling is cut on the requester's core is now finished by the retry loop
  instead of leaving the accepter unpaired. A losing accept that had already made a relationship on the requester's
  account (an access holding the accepter's grant) now has it ended there, and the accepter is sent a revoke that
  deletes its grant (an accepter core older than 2.0.0-rc.19 keeps it).
- **Operator tool for legacy collector records:** `node bin/cmc-scrub-credentials.js --legacy-collector` now removes
  a token found in a record from every field of that record, at any depth (it reached three fields in
  2.0.0-rc.100), and rewrites the copies of those records that accesses hold in their client data (live, expired and
  deleted accesses, their history rows; only the client data and the access's integrity change, nothing is revoked).
  What it cannot tell apart from other text (a token held only as plain text, a token that is part of an identity
  value) is listed for a manual check. Platforms that ran it with 2.0.0-rc.100 run it again, then take a new full
  backup and restart the workers (a worker may serve a cached copy of an access for up to a minute).
- **Platform configuration, data policy** (new administration surface, reviewed before release): what a deletion and
  an update keep, who may delete an account, upload limits, webhook limits, access tracking, account e-mail and
  verification limits, account auto-deletion, the managed store's fate of an erased account, and the retention of the
  erasure records are platform store keys. Those that decide what is kept or deleted, the limit on username changes,
  and access tracking are owner-only (`config:security`) with a recent second factor; the limits of the unauthenticated mail paths need a
  recent second factor and cannot be turned off from the store; the retention of the erasure records can only be
  lengthened from the store, never below a core's own value. The audit settings, whether erasures leave a record, the
  private hosts webhooks may call, and the integrity settings are never store keys, so that an administration session
  cannot weaken the record of its own acts, the proof of its erasures, or a core's network boundary.
- **Notifications:** a socket.io subscription to access changes kept its filter only until the scopes were resolved
  again, after which its holder (a personal access) was told of changes of the account's other accesses; a scope
  listing access ids now also follows an access across its updates.
- **Multi-core addresses:** the wrong-core answers, the registry's lookups and redirects, and the administrator calls
  served by another core no longer send a client back to the core itself, to `null/` or to an empty address
  (`503 api-unavailable` when the platform has no usable address for that core); listing a core's accounts by name
  matches that core exactly; the listing of invitation tokens is recorded in the platform trail.
- **OAuth2:** token introspection reads the session's own grant first; a DPoP key is bound only to the session's own
  client access.
- **Methods (documentation check of the business component):** a batch call reads a Bearer or Basic header and the
  `auth` parameter, and answers `421 wrong-core` for an account of another core; in forced external-id mode an id
  claimed by another account between the check and the account write refuses the registration (the account was
  created unlinked); a forced certificate renewal refuses a name other than the platform's certificate name and waits
  for an issuance already running; a restore stops when the storage engine cannot import the backup's events; an
  account erasure that takes over a record kept under another name keeps its trigger and drops the old name's series,
  sparing a name registered again meanwhile.
- **Availability:** a failed PostgreSQL statement no longer closes its connection, a client left in a transaction is
  healed, and a parameter the driver cannot serialise no longer breaks another connection's next statement (`pg`
  8.22.0). A read stopped by the statement time limit answers `503 api-unavailable` inside a batch call and over
  socket.io as it does over HTTP (it answered `unexpected-error` there).

### Fixed in 2.0.0-rc.102 (deployed)

2.0.0-rc.102 fixes four counted findings (one High, three Medium). They were found by a check of the documentation of
the account delegation, consent (CMC), OAuth2, platform, audit, webhooks and mail components and of the shared server
libraries against the code, and by the reviews of its fixes, all made in December 2026. The release also ships
lower-severity fixes and hardening found by the same check.

#### Delegation records could be forged through `events.update`

- **Severity:** High (counted). Integrity of account delegation; precondition: any token of the account able to
  update one of its events.
- **What could happen:** through `events.update`, any token able to write events, an app token with `manage` on all
  streams included, could move an event into the delegation plugin's reserved streams or give it a delegation type,
  forging relationship records. The plugin read such an event as one of its own records: a forged record of a
  controlled account could name another endpoint, which the account's core then called when the owner asked for a
  token of that account, handing the owner's client what that endpoint answered; a forged record of a delegate could
  outlive a detach, and the address it named was called when the owner detached that delegate. A delegate token could also create or edit consent
  triggers written by the owner (an event's type changed into a consent request or scope update, or such an event of
  the owner edited in place), outside the rules that keep a delegate's grants within the delegation.
- **Affected:** releases up to 2.0.0-rc.101 with account delegation on (`delegation.active`, the default).
- **What changed:** refused from 2.0.0-rc.102. `events.update` refuses, for every token, the account's personal token
  included, an update that would move an event into a `:_delegation:*` stream or give it a `delegation/*` type
  (`400 invalid-operation`, `delegation-reserved-stream`), as `events.create` already did; a token obtained through
  delegation can neither change an event's type into a gated consent type nor update one the owner wrote
  (`delegation-grant-requires-owner`).
- **Operator action:** records forged before this release stay in place, and the API can neither change nor delete
  them. The operator notices of this release (`CHANGELOG-v2.md`) give the query that lists them, for PostgreSQL and
  for SQLite; review each one found with the account owner, first a record of a controlled account
  (`delegation/controlled`), which names the core its account would call.

#### Relationship accesses could write consent decisions, and an invite's app scope could be chosen by its writer or its accepter

- **Severity:** Medium (counted). Consent integrity inside one account.
- **What could happen:** a relationship access (the counterparty or back-channel token held on an account) could
  write consent decisions on the account it was granted on: an accept, where it held `contribute`, handled as an
  accept by that account, and a refuse on a channel stream, delivered as a refusal in the account's name. The app
  scope of an invite written outside the apps streams was taken from the request content, chosen by its writer; and
  the requester's core took the scope of an accept from the accept itself, written by whoever held the invite link,
  so the accepter could anchor the relationship, and its back-channel permissions, under any app scope of the
  requester's account.
- **Affected:** releases up to 2.0.0-rc.101 with consent (CMC).
- **What changed:** refused or server-set from 2.0.0-rc.102. The plugin's own accesses may write only the one type
  each delivers, and a refuse by a relationship access outside the inbox is refused at write. The server sets the
  offer's scope: an invite outside `:_cmc:apps:*` is taken only from the account's personal token, under
  `:_cmc:apps:<requesterMeta.appId>` (any other token: `400 invalid-operation`,
  `cmc-capability-request-app-scope-required`); the scope of an accept comes from the offer alone.
- **Operator action:** none for the fix. Integrators: an app or shared token that writes an invite outside
  `:_cmc:apps:*` is now answered `400`; a relationship accepted through an invite link minted earlier on no apps
  stream is anchored under `:_cmc:apps:unknown` on the requester's side.

#### OAuth2 `client_credentials` access tokens could not be revoked

- **Severity:** Medium (counted). Revocation.
- **What could happen:** `/oauth2/revoke` answered `200` for a `client_credentials` access token, and the token kept
  working until its expiry; introspection answered `active: false` for a token still in use.
- **Affected:** releases up to 2.0.0-rc.101 with the OAuth2 `client_credentials` grant.
- **What changed:** revocable and introspectable from 2.0.0-rc.102 for tokens issued from then on: the grant records
  its session, so revocation, introspection and access deletion find its tokens.
- **Operator action:** none for the fix; tokens issued before the upgrade stay unrevocable until they expire (1 hour
  by default).

#### Child accesses of an access holding forced streams could read outside those streams

- **Severity:** Medium (counted). A bounded disclosure inside one account; precondition: an access holding forced
  streams (accesses migrated from v1 tag permissions).
- **What could happen:** an access whose event reads are limited to events also in its forced streams did not hand
  them down: a shared access it created, or updated, read events outside those streams.
- **Affected:** releases up to 2.0.0-rc.101 holding accesses migrated from v1.
- **What changed:** inherited from 2.0.0-rc.102: a child access gets its creator's forced streams on
  `accesses.create` and `accesses.update`, and the entry is server-owned on update (kept when left out, refused when
  changed).
- **Operator action:** run `node bin/access-scope-audit.js` (read only) on each core: it lists the older children
  lacking their creator's forced streams; recreate them, or update them with the access that created them.

#### Lower-severity fixes and hardening in this release (not counted)

- **Consent re-runs:** an accept or a scope update run again by the retry loop is checked against the access that
  wrote it, and an accept that chose its permissions against the offer, as on its first run; a received revoke whose
  teardown could not delete a relationship access is retried until the access is gone.
- **Delegation:** a pending request cancelled while its delegate accepted it no longer leaves the delegate's
  owner-level token alive; a token issued for a relationship that ended meanwhile is removed.
- **OAuth2:** a DPoP-bound refresh token presented without its key is refused before it is spent, so it can no longer
  make the client's next refresh read as a reuse and end the grant; a failed refresh or code exchange gives back what
  it consumed; a client authenticates only by its registered method, and an inline key set is accepted only on a
  `private_key_jwt` client; an unreadable client revoke record fails closed; the revoke of a token of another core
  answers `421 wrong_core`.
- **Behind a reverse proxy:** `X-Forwarded-Host` and `X-Forwarded-Proto` from a trusted proxy are read from their
  last entry, the one the proxy next to the core wrote, so a client can no longer choose, behind a proxy that
  appends, the host and scheme a DPoP proof is checked against (breaking for a chain of proxies that each append:
  the edge proxy must overwrite both headers).
- **Platform store:** in hashed mode (the default) the invitation rows replicated to every core name the account that
  consumed a token by its username token, not the plain username (`bin/platform-pii-migrate.js up` rewrites the rows
  written before; `bin/platform-pii-rotate.js` re-keys them).
- **Logs:** more credential forms are masked in logged text (pairs with spaces around the separator, escaped quotes,
  the credential query values).
- **Other fixes:** a cached High-Frequency series permission no longer outlives a change made while it loaded; a
  webhook load failure no longer stops a server worker; the embedded DNS no longer answers a hosted site with the
  address of a core marked unavailable; previews are cached by their rendered size, so a crop and a resize no longer
  share a file.

### Fixed in 2.0.0-rc.103 (deployed)

2.0.0-rc.103 fixes two counted findings (one Medium, one Low). They were found by a check of the documentation of the
command-line tools against the code, and by the review of its fixes, made in December 2026. The release also ships
lower-severity fixes and hardening found by that check and by a check of the documentation of the storage engines
against the code, and new administration surface reviewed before release (more platform settings held in the
platform store).

#### `bin/observability.js set-header` copied a core's local telemetry headers into the cluster-wide store

- **Severity:** Medium (counted). Confidentiality of a telemetry backend credential across the cores of a platform;
  precondition: a core whose configuration files set `observability.otlp.headers`, and an operator running
  `set-header` on that core.
- **What could happen:** `set-header` started from the headers in force on the core it ran on, those of its
  configuration files included, and wrote the result to the platform store, which is replicated to every core. A
  credential configured on one core only (typically the telemetry backend's API key) was so copied into the store,
  readable by every core of the platform.
- **Affected:** releases up to 2.0.0-rc.102 where `bin/observability.js set-header` ran on a core whose files set
  telemetry headers.
- **What changed:** from 2.0.0-rc.103 `set-header` starts from the stored headers only: a local value of a core is
  never copied into the store. `bin/observability.js show` flags a stored header whose value equals the core's local
  one (values are never printed).
- **Operator action:** on each core whose configuration files set `observability.otlp.headers`, run
  `bin/observability.js show`. For a flagged header not meant to be shared, run `clear-headers`, then `set-header`
  again for what is, and rotate that credential at the backend if the other cores should not have held it.

#### The install wizard printed the secrets it generated in a scripted run

- **Severity:** Low (counted). Secrets exposed in logs; precondition: an installation set up by a scripted run of the
  install wizard whose output is kept.
- **What could happen:** a run of `bin/init.js` with `--config-from` or `--profile` but without `--non-interactive`,
  its output piped or under a pseudo-terminal (such as `docker run -t` in CI), printed the values of the secrets it
  generated (administrator key, files token secret, PII and at-rest keys, rqlite password and others) into the job
  log.
- **Affected:** releases up to 2.0.0-rc.102 set up that way.
- **What changed:** from 2.0.0-rc.103 the values are printed only in a fully interactive run (answers typed, no
  `--config-from` nor `--profile`, input and output on a terminal); otherwise only the secrets' names and the
  configuration file holding them are printed.
- **Operator action:** if the log of such a run is kept, rotate the secrets of that installation.

#### Lower-severity fixes and hardening in this release (not counted)

- **Command-line tools:** `--user` given without its value (last, or followed by another option) ran a tool on every
  account of the core instead of one (`bin/hfs-author-scrub.js --revoke` revoked accesses on every account,
  `bin/backup.js` backed up or restored every account): refused now, before any storage is opened. Usage errors stop a
  tool with exit 1 before it does anything. `bin/platform-pii-rotate.js` re-keys every platform row an account owns
  (aliases, every address, the breach-scope index rows, its name reservation: an erasure missed the index rows, and a
  former name or a second address could be taken by another account), and refuses a wrong `--old-pepper` before any
  write. `bin/hfs-author-scrub.js --revoke` deletes an access as the API does and records it in the account's audit
  trail. `bin/check-config.js` runs the boot checks it lacked. `bin/dns-records.js delete --dry-run` no longer deletes.
  `bin/platform-config.js import` and `revert` check that the retention of the erasure records is only lengthened
  before their first write. A `--bootstrap-config-dir` the server does not read is refused before the join token is
  used. `bin/oauth-client.js` refuses `--yes false`.
- **Account erasure:** an attachment upload landing while its account is erased no longer leaves a file behind, on
  every file engine.
- **Restore:** every account of a restore is checked against what the import refuses before the first one is cleared
  or written; a refused backup leaves every account as it was.
- **Encrypted backups:** a run decrypted alone has every file bound to the run and chain its manifest names; an
  incremental run whose encryption record is missing is reported as damaged instead of being left out.
- **Platform store:** prefix scans are exact and case-sensitive on both platform engines (a `_` or `%` in a mail
  template type or language no longer acts as a wildcard; rqlite no longer matched keys differing in case).
- **Multi-core with rqlite:** a voting core with an empty Raft data dir joins the platform's cluster and never
  bootstraps a separate one-node cluster of its own.
- **Accesses and password reset:** renaming an access onto another live access answers `409` (it wrote a duplicate on
  SQLite); concurrent password reset requests for one account leave one valid reset token (PostgreSQL).
- **Platform configuration** (new administration surface, reviewed before release): the mail, Let's Encrypt,
  OAuth, cross-account messaging, delegation, shared secrets and setup settings can be held in the platform store.
  The keys that decide which templates mails carrying one-time secrets use and which hosts they link to, whether
  certificates are obtained and from which CA, token lifetimes, OAuth audiences and client metadata documents, trusted
  messaging peers, shared secrets and the setup are owner-only (`config:security`) with a recent second factor. A
  core's files stay a floor for `letsEncrypt.enabled` (a row cannot turn certificate renewal off where a core's files
  turn it on). The mail transport and its credentials, `letsEncrypt.atRestKey`, the OAuth issuer, signing and state
  keys, and `delegation.active` are never store keys. The Let's Encrypt CA account is kept per ACME directory.

### Fixed in 2.0.0-rc.104 (deployed)

2.0.0-rc.104 fixes one counted finding (Low). It was found by the review of how an administrator session records a
second factor, made in December 2026 alongside the work on the sign-in policy settings. The release also ships
lower-severity fixes and hardening, part of them following a performance report on the OAuth2 token exchange made
through the public issue tracker, and new administration surface reviewed before release (the sign-in policy held in
the platform store; an operator command that revokes one access).

#### A password-only sign-in could inherit the second factor of an earlier sign-in

- **Severity:** Low (counted). Strength of the administrators' sign-in; precondition: the password of an account
  holding an administrator role, a sign-in of that account with its second factor less than
  `admin.session.ttlMinutes` earlier from the same app, and the account's second factor removed in between (or
  `services.mfa.allowLoginWhenMethodInactive` set).
- **What could happen:** the server records which sign-in passed a second factor against the token it released. A
  later sign-in of the same app gets the same token back while its session lives. When that later sign-in was made
  with the password only, an administrator session opened from the token still met `admin.session.requireMfa`,
  until the record of the earlier sign-in expired. Acts that need a recent second factor stayed limited to
  `admin.session.stepUpMinutes` after the earlier sign-in.
- **Affected:** 2.0.0-rc.91 to 2.0.0-rc.103, on platforms where administrators need a second factor (the default).
- **What changed:** from this release a second factor counts only for the sign-in that passed it: a later sign-in
  without one voids the record, every completed sign-in is recorded on the access, and removing an account's second
  factor (`mfa.deactivate`, `mfa.recover`, an operator reset) drops the record, marks the account's open
  administrator sessions as opened without a second factor and ends them.
- **Operator action:** none. In the platform trail, an `admin.session.created` record of an account shortly after
  that account's second factor was removed is worth a look.

#### Lower-severity fixes and hardening in this release (not counted)

- **OAuth2 token exchange:** the client records and the subject token's index are read from the answering core's own
  copy of the platform data, as for introspection (same freshness bound and residual). Both revocation records are
  still read at the leader before a derived session is issued, and a resource server that was ever revoked is
  decided on its record as the leader holds it, so a revoke of either client stops the exchange without waiting for
  replication (introspection keeps its documented lag). A secret that does not verify against the local record is
  checked against the leader's record when that record holds other credentials (a rotation not yet replicated).
  Client-secret checks: a successful `client_secret_basic` / `client_secret_post` check is remembered per worker for
  `oauth.clientSecretCacheSeconds` (default 300 s, 0 = off), keyed by an HMAC under a per-process random key of the
  client id, the stored secret hash and the presented secret; the cache does not delay a rotation, a revoke or a
  suspension: they apply as soon as the answering core reads the changed record. A wrong secret is always checked by
  bcrypt and never remembered, and no secret is kept. The residuals are in section 5.
- **Erasure ledger:** the erasure of an account created by a delegate and rolled back in the same request, or undone
  by the delegate, is recorded in the erasure ledger (trigger `creation-undone`); nothing was written for it, so a
  restore from a backup taken before that erasure brought the account back unasked. A restore now refuses it as
  erased after the backup unless `--restore-erased` is given.
- **Configuration checks:** a placeholder left in the configuration is reported with the value and the layer that
  sets it only; the report carried the whole block holding it, whose other keys can be credentials set elsewhere.
- **Sign-in policy in the platform store** (new administration surface, reviewed before release): the password
  rules, the failed-password limits, the session and password-reset lifetimes, `auth.trustedApps`, the administrator
  session settings and the second-factor policy can be held in the platform store, owner-only (`config:security`)
  with a recent second factor. A value laxer than the one a core's operator set in that core's own configuration is
  not applied there. A stored value cannot make a failed-attempt limiter laxer than the default the release ships,
  turn the second factor off, expire passwords within 30 days, or trust every origin; values that would lock the
  calling administrator out are refused.
- **Operator command `bin/admin.js accesses revoke`** (new operator surface): deletes one access of an account as
  `accesses.delete` does, records it in the account's audit trail and in the platform trail, and refuses personal
  sessions, platform accesses of the managed store, account-delegation accesses and consent relationship accesses.

### Fixed in 2.0.0-rc.105 (deployed)

2.0.0-rc.105 is a security hotfix of 2.0.0-rc.104. It fixes one counted finding (High), found by the independent
review of a fix to how scoped notifications (socket.io and webhooks) follow stream changes, made in December 2026.

#### A stream query whose `any` part resolved to no stream kept its unchecked `all` entries

- **Severity:** High (counted). Data of another stream of the same account; precondition: an access that reads one
  stream of the account, and the id of the other stream.
- **What could happen:** in `events.get` and in notification scopes (socket.io, webhooks), a stream query whose
  `any` part resolved to no stream (each id also in `not`, or trashed under the default `state`) kept its `all`
  entries alone, which are not permission-checked; an access reading one stream of an account could read, and be
  notified of, the events of another stream of that account named by its id, possibly including reserved streams
  (not confirmed). It could also happen without intent, once a stream named in `any` was trashed.
- **Affected:** every earlier 2.0.0 release candidate (in the 1.x line since 1.6.7 for `events.get`, by reading of
  the code).
- **What changed:** fixed in 2.0.0-rc.105: such a query matches nothing, and stored webhook scopes are resolved
  again at start.
- **Operator action:** the checks the release notes of 2.0.0-rc.105 give (`CHANGELOG-v2.md`, Security): the
  `events.get` audit records that returned records with no scoped stream, and the start log lines naming the
  webhooks whose stored scopes were resolved anew; socket.io scopes leave no record.

### Fixed in 2.0.0-rc.106 (deployed)

2.0.0-rc.106 adds no counted finding and includes the fix of 2.0.0-rc.105. It ships new surface reviewed before
release (account suspension before erasure; the hostings hierarchy in the platform store and a core's availability to
new accounts), opt-in hardening of access requests, the hardening of an operator tool, one dependency update, and
functional fixes to scoped notifications.

#### Lower-severity fixes and hardening in this release (not counted)

- **Account suspension before erasure** (new surface, reviewed before release; opt-in:
  `account.autoDeletion.suspension.graceDays`, default 0): above 0, an account due for deletion is suspended, then
  erased after the grace unless reactivated. While it is suspended every access of the account is refused
  (`403 account-suspended`) where an access is expanded, so on every transport (HTTP, batch, socket.io, series,
  previews, in-process deliveries); its OAuth sessions are neither refreshed nor exchanged and introspect as inactive,
  and an authorization code issued before the suspension mints nothing. Still answered: the holder's sign-in and
  sign-out, the schedule read and `account.reactivate` on their own routes, and the write-only notices other accounts
  send to end a relationship. Every check made before an erasure is made before a suspension, and the erasure date is
  fixed at the suspension. A release without this feature erases a suspended account at its next pass: the release
  notes carry the rollback warning.
- **Hostings hierarchy in the platform store and a core's availability to new accounts** (new administration
  surface, reviewed before release): `hostings` is owner-only (`config:security`) with a recent second factor, under a
  closed and bounded schema, and a write that would leave a core's hosting or an active administrator grant's scope
  out of the hierarchy is refused. Opening or closing a core to new accounts needs `cores:write` and the new lockable
  permission `cores:availability` with a recent second factor, is audited, and never overrides a core's own files
  (`core.available: false`); the `gitops` lockdown profile refuses it.
- **Access requests, opt-in proofs** (new controls, reviewed before release): an app may bind its request to a
  verifier it keeps (`pollChallenge`, S256); the granted credential is then delivered only to a poll that shows the
  verifier, no longer to the poll key alone, which travels in URLs. An auth page may claim a request on its first read
  (`Pryv-Decide-Challenge`); the request is then decided only with the verifier. `access.requirePollChallenge` and
  `access.requireDecideProof` (default `false`) refuse requests and decisions without them, once every app and auth
  page of a platform sends them. The posted `apiEndpoint` of an accepted decision is compared with the account's
  (`access.checkApiEndpoint`: `log` by default, `enforce` refuses a mismatch). Section 5 is updated.
- **`bin/bootstrap.js revoke-token`** (operator tool): it, and the rollback of `new-core`, no longer remove the
  platform row or the DNS entries of a core that joined, closed to new accounts or not; only a pre-registered core
  that never started is undone.
- **Scoped notifications** (functional fixes, not audit findings): more writes the core makes itself reach scoped
  socket.io subscribers and scoped webhooks (stream deletions, the scope an update takes an event out of, account
  fields, the e-mail addresses, series durations, shared-secret items, developer-space and cross-account messaging
  records). A notification carries no event data; unscoped listeners may receive more `eventsChanged`.

#### Dependency updates in 2.0.0-rc.106

- Dependency updates, not audit findings, in the release lockfile:
  - `css-what` 8.1.0 (was 6.2.2; GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff, moderate): a runtime
    dependency, under `email-templates` (through `juice` and `cheerio`), which parses the CSS of mail templates; the
    templates are set by the operator (`bin/mail.js`) or by an administrator holding `mail:write`.

### Fixed in 2.0.0-rc.107 (deployed)

2.0.0-rc.107 adds no counted finding. It completes the delegation hardening of 2.0.0-rc.47 (a relationship is bound
to the delegate account, not its name), ships new administration surface reviewed before release (values of one core
in the platform store), and fixes mail sending when a template type is missing from the platform store, which had
held back the automatic deletion of accounts on such platforms.

#### Lower-severity fixes and hardening in this release (not counted)

- **Delegation relationships bound to the delegate account** (completion of the 2.0.0-rc.47 teardown, listed in
  section 5 until this release): a relationship whose delegate account was deleted could keep a working delegate
  token on the controlled account when the end of the relationship did not reach that account's core, and a delegate
  on another core was checked by its name only, so a name registered again there passed the check. The delegate is
  now checked through the relationship's own credential (held only by the account the relationship was opened with,
  erased with it) at every delegate token issue, when the controlled account lists its delegates, and by
  `bin/admin.js delegation audit-delegates`; a delegate found gone has the relationship's credentials on the
  controlled account removed. The end of a relationship sent to another core by an account deletion is retried for
  30 hours when it does not get through. **Operator action:** once every core runs this release, run
  `node bin/admin.js delegation audit-delegates` on each core, read it, then run it with `--apply`.
- **Values of one core in the platform store** (new administration surface, reviewed before release): rows of one
  core, read by that core over the platform rows, written through that core only (`coreConfig:write`; owner-only
  keys need `coreConfig:security`), each change recorded in the platform trail. The keys that close a protection
  (access request switches, OAuth audience binding) accept a row that closes it only, a retention accepts a row that
  lengthens it only, a rate limit accepts no row that turns it off, and the trusted proxy list refuses an entry the
  boot refuses or a list trusting every client; `core.hosting` needs a platform-scope `config:security` grant and a
  recent second factor. `admin.localPolicy.requireLocalScope` withholds the new permissions from platform grants on a
  core, and the `gitops` lockdown profile makes the capability read-only.
- **Mail templates missing from the platform store** (functional fix): a mail type the store held no template for
  failed to send; for the auto-deletion reminders this held back every scheduled deletion on such a platform, the
  account kept past the date its owner or the operator set. The shipped templates are now sent for a missing type,
  listed at start and by `bin/mail.js templates validate`; the stalled deletions resume after one reminder.
- **Scoped notifications of the storage figures** and **faster paged event reads with a stream filter on
  PostgreSQL** (functional fixes, not audit findings): the storage figures tell scoped listeners when they change;
  a paged `events.get` filtered by streams no longer reads and sorts every event of the streams to return one page.

### Fixed in 2.0.0-rc.108 (deployed)

2.0.0-rc.108 adds no counted finding. It turns the audit chain on by default (tamper evidence over the stored audit
records), separates the root of the keys kept at rest from the admin key, ships new administration surface reviewed
before release (hosted sites and adapter routes as platform rows, the platform configuration boot cache), and fixes
the joining of a core on a platform without DNS.

#### Lower-severity fixes and hardening in this release (not counted)

- **Audit chain on by default** (new protection, reviewed before release): every stored audit record, of the
  accounts' trails and of each core's platform trail, is linked to the one before it by a hash, in the same
  transaction, on both audit engines. `bin/audit-chain.js verify` opens the store read-only and reports records
  edited, removed, reordered, inserted or written outside the chain. No secret enters a hash: whoever can write the
  store can recompute the chain, cut its tail or drop its tables (reported as not chained). Signed checkpoints (an
  Ed25519 key per core, `audit.chain.checkpoint.privateKeyFile`) make a rewrite below the last checkpoint fail for
  whoever lacks the key, and only a copy of the checkpoints kept outside the store (`anchorFile`, `anchorCommand`)
  finds a rewrite that also replaced the checkpoints, or a removed tail. Records written before the upgrade are
  counted, not protected. The platform trail's retention leaves an anchor at each cut and verifies the range it
  removes first. **Operator action:** upgrade every process of a core together; set a checkpoint key and an anchor
  copy out of reach of the store's writers where the trail is evidence; before a rollback to an earlier release,
  set `audit.platformTrail.retentionDays` to null.
- **Key root apart from the admin key** (hardening): the keys that protect stored access tokens and session ids, TOTP
  secrets, the erasure ledger, the telemetry credentials and the hashed budget and challenge keys were derived from
  `auth.adminAccessKey`, which is also sent as a credential and lives in deployment tooling. They are now derived from
  `auth.keyRoot` when it is set (the core warns at every start while it is not), and a root set to the current admin
  key keeps every stored key as it was, so the admin key can be rotated without touching stored data. A core whose
  root is not the one the platform's data was written under (a changed admin key without `auth.keyRoot`, or a root
  that differs between cores) now refuses to start: before, TOTP codes and the telemetry credentials failed silently.
  The per-destination counters of MFA SMS codes were keyed with the admin key string itself; they use a key derived
  for that purpose. **Operator action:** set `auth.keyRoot` to the current value of `auth.adminAccessKey` on every
  core, restart, then set a new `auth.adminAccessKey` on every core.
- **Hosted sites and adapter routes as platform rows** (new administration surface, reviewed before release): written
  by owners only with a recent second factor, applied at a restart of the workers. A row only adds sites to those of
  each core's files; its proxied sites take `https://` upstreams to public host names only, fetched through the guard
  of the platform's other outbound fetches (a name resolving to a private, loopback or link-local address is refused
  at connection); headers and frame ancestors come from fixed allow-lists. A site name held by an account (or one of
  its aliases), a core or a DNS record is refused (`409 hosted-site-name-in-use`); a row site a core's boot checks
  refuse is not served there, and no process of that core advertises its name, so the account keeps its host.
- **Platform configuration boot cache and keys read before the store answers** (new administration surface, reviewed
  before release): each core keeps a copy of the store values it applied (never a secret nor a key marked sensitive)
  in a file of mode 600, bound to the core by an HMAC, read without following links and within a size bound; a cached
  value never stops a boot and is judged again as a row is. The rows read before the store answers may only turn an
  integrity check on, and a log level row never hides warnings. Removing a row whose value the boot requires is
  refused unless forced, and a forced removal is recorded as such.
- **Joining a core on a platform without DNS** and **audit storage performance** (functional fixes, not audit
  findings): a joining core without DNS discovery now joins the Raft cluster; for 30 seconds after a join, a
  registration could be created for good on another core than the one asked for; `bin/bootstrap.js new-core` run on
  a core without the cluster CA created a second CA; on a core with many accounts, verifying or pruning the audit
  chain on PostgreSQL read whole trails per page, and the platform trail's retention on SQLite held the server per
  statement. `GET /access-info` returns access ids in the form the other access methods use.

### Fixed in 2.0.0-rc.109 (deployed)

2.0.0-rc.109 adds no counted finding. It lets the platform store hold credentials (the mail transport of a core, the
provider of the second factor by SMS), sealed and never answered, keys the boot cache from the key root, adds an
opt-in retention of the accounts' audit trails, and hardens the restore of an account's audit trail and the restart
of a joining core.

#### Lower-severity fixes and hardening in this release (not counted)

- **Secrets in the platform store** (new administration surface, reviewed before release, with a leak check on a
  running core): the SMTP transport of a core (`services.email.smtp.*`, `services.email.url`, the credentials
  `services.email.smtp.auth` and `services.email.key`) and the second factor by SMS (`services.mfa.methods.sms.*`,
  the provider's credentials in `services.mfa.methods.sms.endpoints`) can be set in the platform store. A secret row
  holds its value sealed (AES-256-GCM under a key derived from `auth.keyRoot` for the whole platform, or from the new
  per-core `core.secretsKey` for a core's own; the row's key and time in the authenticated data; padded so its length
  does not show), and no route, history, audit record, export, boot cache or log line gives the clear value back
  (fingerprints only). Secrets and their destinations are written by owners only with a recent second factor; a
  credential is bound to the destination it was entered for (SMTP host, port and TLS switch, or the mail service
  URL), a core whose destination differs does not apply it, and changing a destination under a stored credential is
  refused unless the credential is removed in the same call. A core can refuse every secret row
  (`platform.configStore.secrets: false`). Before release, a planted credential was searched in every encoding in the
  logs of every process of a running core at debug level, its stores, audit trails, boot cache, command-line outputs
  and API answers: no copy was found. The same work found and removed, before release, a debug
  log line that would have printed the opened values of the store. **Operator action:** give each core its own
  `core.secretsKey` before writing that core's secrets, and back it up with the core's other secrets; keep the file
  lines of a credential set in the store until no core can be rolled back; clone a platform with another key root,
  or export it without secrets.
- **Boot cache keyed from the key root** (hardening): the `mac` that binds each core's boot cache to that core was
  keyed from `auth.adminAccessKey`; it is now keyed from the key root, so the admin key no longer protects it and a
  rotation of the admin key keeps it valid. The file written by an earlier release is ignored once after the upgrade.
- **Retention of the accounts' audit trails** (new, opt-in, reviewed before release): `audit.accountTrails.retentionDays`,
  per core and in the configuration files only, null by default (nothing is removed on an upgrade). The record of
  each cut is written in the account's own trail before the records go, with the audit chain a prune anchor at the
  cut; a trail whose chained records were removed by other means is never cut. `bin/audit-chain.js verify` reads an
  account's trail from its prune anchor. **Operator action:** verify with the public keys of the checkpoints; on a
  core whose policy keeps the accounts' trails, add `--no-account-cuts` (without the keys, a deletion behind a
  planted unsigned anchor reads as a warning, `unsigned-cut`, where earlier releases read a failure).
- **Audit restore and the restart of a joining core** (hardening): a restore says when the backup's claimed chain
  head is not in the kept trail and when the restore's own record is outside the chain; a restart with
  `--bootstrap` goes on only with the bundle that was applied (its file hash and node certificate), and a bundle for
  another core id is refused before its acknowledgement is sent.
- **Dependency update:** `semver` 6.3.2 and 7.8.6 in the lockfile (GHSA-rfgr-cjwv-66j6, regular expression denial of
  service in range parsing, moderate, transitive).

### Fixed in 2.0.0-rc.110 (deployed)

2.0.0-rc.110 fixes one counted finding (Medium). It was found by a review of the plugins' internal streams, made in
December 2026 alongside the work on one rule for those streams on every read and write path. The release also lets
the platform store hold a core's third-party sign-in providers and the telemetry headers bound to their endpoint, adds
tools to seal the stored secrets again under a new key, adds a key tool and a key root check to the command-line
tools, prepares a change of the key root and announces `auth.keyRoot` as mandatory.

#### Account delegation records readable through a granted permission

- **Severity:** Medium (counted). Confidentiality of account delegation records; precondition: an app or shared
  access of the account holding a read permission that names an internal stream of account delegation
  (`:_delegation:_internal…`), granted by the owner or by an access able to manage accesses (for example through a
  consent screen).
- **What could happen:** `accesses.create` and `accesses.update` refused such a permission for app and shared
  accesses only on the cross-account messaging streams, not on those of account delegation. An access holding one
  read the plugin's records through `events.get` called without a `streams` parameter: who delegates to whom, and
  the endpoints of the relationships. The credentials in those records are sealed and were not exposed.
- **Affected:** releases up to 2.0.0-rc.109 with account delegation records.
- **What changed:** from 2.0.0-rc.110, one rule keeps the internal streams of cross-account messaging and account
  delegation out of every read and write, for every access, the personal one included. A permission naming one is
  refused (`403`) on `accesses.create` / `accesses.update`, and `accesses.checkApp` answers the same; an access that
  already holds one no longer reads through it.
- **Operator action:** none. A stored permission of this kind grants nothing any more.

#### Lower-severity fixes and hardening in this release (not counted)

- **Third-party sign-in providers in the platform store** (new administration surface, reviewed before release): a
  core's `sso.enabled`, `sso.landingPageURL`, `sso.callbackBaseURL` and `sso.providers` can be rows of that core. The
  providers are sealed under the core's `core.secretsKey` with each client secret and its issuer in one value, never
  answered (a keyed fingerprint only), written by owners only with a recent second factor, one provider at a time; a
  changed issuer needs its client secret again, so a stored secret is never sent to another issuer. A row is not
  applied where the boot would refuse it (a multi-core platform with the embedded DNS, shared secrets off, no
  `sso.stateKey` in the core's files). **Operator action:** none; a row replaces the whole list of the core's files.
- **Telemetry headers bound to their endpoint** (hardening, reviewed before release): the headers stored for the
  telemetry backend (its credential) now hold, sealed with them, the endpoint they were entered for; a core whose
  endpoint in effect is another one sends none and warns. A write route (`PUT` / `DELETE
  /system/admin/observability/headers`) takes the whole map from owners only with a recent second factor, needs a
  stored endpoint, and answers counts and fingerprints, never a header name or value; `bin/observability.js show`
  no longer prints the names, and `set-header` drops the headers entered for another endpoint instead of binding them
  to the new one. **Operator action:** enter the headers again once every core runs this release, so that they are
  bound (a release before this one cannot read the new form and sends no header).
- **Sealed updates, the destination guard and re-key tools** (hardening): the secret rows are changed by one
  read-open-change-seal path that never overwrites a row it cannot open; a change of a destination under a stored
  credential is judged for every family of keys; `bin/platform-config.js secrets rekey` and `core secrets rekey`
  seal the stored secrets again from a former key root or `core.secretsKey` (the key file is read from a file of
  mode 600 and never printed; every row re-sealed is recorded with its fingerprints).
- **Key root: `bin/keys.js`, the tools check the root** (hardening): a new operator tool, `bin/keys.js` (`status`
  shows where each key comes from without printing any key; `pin` writes the keys the root derives today to a new
  file, mode 0600). The command-line tools that read or write data under keys derived from the root refuse to run
  when their configuration's root is not the one the platform records. Before, such a tool read or wrote data under
  the wrong keys: a telemetry credential sealed under another key, a restore missing erased accounts, an erasure
  recorded under another key. **Operator action:** none required; to keep TOTP secrets and the erasure ledger through
  a later change of the key root, run `bin/keys.js pin` and copy its settings to every core.
- **Key root: a change prepared** (hardening, reviewed before release): a new setting `auth.keyRootPrevious`
  (configuration files only) names the root the platform ran under before `auth.keyRoot`. It is only ever used to
  read, never to seal, and this release cannot declare a change: a core whose root is not the one the platform
  records still refuses to start. `bin/keys.js pin` pins TOTP secrets and the erasure ledger by default, and the
  bootstrap bundle (version 7) carries the pinned keys and `auth.keyRootPrevious` so a joining core reads the data
  written under them. Each core start writes a progress row holding the check values of its roots (never a root).
  **Operator action:** a core of an earlier release refuses a version 7 bundle.
- **`auth.keyRoot` mandatory from 2.0.0-rc.112** (announcement): from that release (at the latest 2.0.0) a core
  without `auth.keyRoot` refuses to start; the boot warning, `bin/check-config.js` and the `key-root` setup check
  name it. **Operator action:** before upgrading to it, set `auth.keyRoot` to the current value of
  `auth.adminAccessKey` on every core and restart (nothing stored changes), then rotate `auth.adminAccessKey`.
- **Plugin-internal streams: one rule on every path** (hardening, reviewed before release): the internal streams of
  cross-account messaging and account delegation are now never listed or returned, and no write reaches them,
  whether account delegation is on or off. Attachments, previews and series of their events answer `404` to every
  access. Their deletion records are no longer listed to the personal access when they keep their streams. Change
  notifications never mention them. Before, the account's personal token could rename them and, with account
  delegation off, delete them or write events there.
- **Shared secrets and the emails container: one rule on every read path** (hardening): an app or shared access no
  longer sees the `:_emails:` stream at the root of `streams.get`; a `parentId` of it answers `403`. `events.get`
  naming another access's shared-secret substream answers `403` whether it exists or not; before, the error told
  whether that access had ever created a shared secret.
- **OAuth authorization `launch` parameter and group-account member mints** (reviewed, no defect found in released
  code): the new OAuth authorization `launch` parameter (the launch context sealed in the signed state, one consent
  per launch, kept used for at least a day, the binding of a launch to one account by a salted digest of its id or by
  the name of its address, the context shown on the wire to the account's personal access only), and the bound of an
  access a group-account member mints through a patient's consent (now the patient's grant as read on the patient's
  core, the entries the core injects excluded, positive levels only).

### Fixed in 2.0.0-rc.111 (deployed)

2.0.0-rc.111 adds no counted finding. It lets the key root be changed core by core, keeps the OpenID Connect signing
keys as one sealed platform row rotated by the core, lets the platform store hold the options of the OAuth extension,
and adds three OAuth and group-account features, each off by default: the exchange of a shared access, client
credentials bound to one account, and relationship reach.

#### Lower-severity fixes and hardening in this release (not counted)

- **Key root: a declared change** (hardening, reviewed before release): `auth.keyRoot` can now be changed core by
  core without stopping the platform. `node bin/keys.js change-root begin` records the change in the platform store
  (check values only, never a root); each core then runs with the new root in `auth.keyRoot` and the former one in
  `auth.keyRootPrevious`; `bin/access-tokens.js rekey --from-key-root-previous` (core stopped) and
  `bin/platform-config.js secrets rekey --from-key-root-previous` re-seal stored tokens, platform secrets and
  telemetry credentials under the new root; `finish` closes the change once every core reports the new root, `abort`
  abandons it. A core under a new root refuses to start without the pins `bin/keys.js pin` makes (those keys stay
  the former root's). Once a change is finished no core reads platform rows, telemetry headers or the boot cache
  under the former root (a boot cache signed under it is dropped at start, never re-signed). Each step is recorded
  in the platform trail (`admin.cli.keyRoot.change`). While a change is declared, writes and imports of platform
  secret rows and telemetry headers are refused (`409 platform-config-key-root-change-declared`) unless forced
  (`force` on the admin API routes, `--force` on the command line), and the force is recorded. **Operator action:**
  none unless changing the root; then follow INSTALL.md "Changing the key root".
- **OpenID Connect signing keys: one set per platform, rotated by the core** (new administration surface, reviewed
  before release): reviewed with no defect found in released code. `oauth.signingKeys` is a sealed row of the
  platform store, read at each use, so every core that applies it publishes the same key set and signs with the same
  key. Keys are generated on a core (RSA, 3072 bits) and rotated by three acts (generate, promote, retire) that keep
  the waits a relying party needs: a key signs only once every core can have published it, and leaves the published
  set only once the tokens it signed have expired; a core of an earlier release, or one that has not loaded the
  current revision, holds them back. No route takes or returns a private key: the generic write of the key through
  the API is refused, the acts answer key ids and thumbprints only, and a key that exists already is stored from a
  core's shell (`signing-keys adopt`, `set --secret`), recorded with its key ids and thumbprints. The acts need an
  owner with a recent second factor and are refused while a change of the key root is declared unless forced; a
  forced act is recorded with the checks it lifted. **Operator action:** none for a platform without signing keys
  (the first stored key turns OpenID Connect on on every core that applies the row); a core keeping its own file keys
  pins the key; file keys move into the store with `signing-keys adopt` on each core within one `oauth.idTokenTTL`.
- **The options of the OAuth extension in the platform store** (reviewed before release): `oauth.extensionOptions`
  can be a sealed platform row (owner, recent second factor, write-only; plain JSON within size and depth bounds, no
  prototype member names), applied at the next start of the workers. **Operator action:** none; a core whose
  extension needs other options pins the key.
- **OAuth: the exchange of a shared access** (reviewed with no defect found in released code): the new token exchange
  of a shared access (`urn:pryv:params:oauth:token-type:access`). The session it mints is read-only,
  audience-bound, cut to the access through the stream tree, and lives no longer than the access, its managing access
  or the client's `accessExchangeTTL` (90 days at most). It ends with the access and when the client loses the role.
  Per-user audiences name an aliased access by its alias only. **Operator action:** none.
- **OAuth: client credentials bound to one account** (reviewed with no defect found in released code):
  `client_credentials` for a registry client bound to one account (the binding written at the account's consent or
  pre-set by the operator with `bind`, first writer wins; sessions of five minutes at most, cut to that account's
  consent grant and refused once the grant predates the client's registration; the revoke record of a bound client
  kept while it is bound), and the `jku` header of client assertions, which is never fetched and must match the
  registered key set exactly. **Operator action:** none.
- **Relationship reach** (reviewed with no defect found in released code): a new and off-by-default way for a
  registry client to reach the relationships of a group account. It needs `cmc:reach:enabled` on both platforms, the
  patient's explicit `reach: true` in the accept, and the `relationshipReach` feature in the client's consent.
  Children are minted within the patient's grant as it stands, stamped and rebuilt by the patient's core, refused for
  any other update, and swept when the relationship, the grant, the principal or the switch ends. OAuth clients of
  registry lineage read nothing under the consent namespace and use it only through the roster and the mint.
  **Operator action:** none (off by default).
- **Dependency update:** `parse5` 8.1.1 (with `parse5-parser-stream` 8.1.1 and `parse5-htmlparser2-tree-adapter`
  8.0.2) through `overrides` (GHSA-wp8c-jm64-5g84, denial of service through incorrect low-surrogate pairing,
  transitive, reached by the mail templates' inliner).

### Fixed in 2.0.0-rc.112 (deployed)

2.0.0-rc.112 adds no counted finding. It fixes seven defects of 2.0.0-rc.111 found by an implementer's review of
relationship reach, of the token exchange of a shared access and of clients bound to one account, reported privately
and therefore described but not counted (as for 2.0.0-rc.92). It makes `auth.keyRoot` mandatory, moves the TOTP
secrets to a key of their own without loss, and lets a core limit every shared access to its managing access when it
is used (opt-in).

#### Fixes from an implementer's review (not counted: reported privately by an implementer)

Relationship reach is off by default; the exchange of a shared access and the binding of a client to one account
apply only to registry clients that an operator configured for them. Affected: 2.0.0-rc.111.

- **Medium:** a reach access left in place after its expiry made every later request for the same application fail
  (`cmc-reach-peer-rejected`). Expired reach accesses are now deleted on the accepting account, by the requesting
  core's periodic pass or by the next call that meets one.
- **Medium:** the accepting core set no limit on the live reach accesses of one relationship. The limit is now
  `cmc:reach:maxLivePerGrant` (32 by default), held under concurrent requests; past it the request is answered 429
  `cmc-reach-rate-limited` (`data.reason: 'accepting-core-cap'`).
- **Medium:** a client bound to one account was bound by the first account that consented. Binding is now an operator
  act (`bin/oauth-client.js bind <clientId> --username <name>`); consent on a client not bound yet is refused
  (`client-not-bound`), and after an `unbind` the former account's refresh tokens and pending codes stop working.
  **Operator action:** before upgrading, bind every client registered with `--account-binding` that `show` lists as
  not bound.
- **Low to Medium:** a session obtained by exchanging a shared access kept reading a stream moved out of that access.
  A stream move, or a final stream deletion, now ends these sessions, including an exchange under way.
- **Low:** a client assertion, and a DPoP proof, could be presented again during the clock tolerance after their
  expiry; their `jti` now stays burnt through it.
- **Low:** reach turned off while a reach access was being created left that access in place until its expiry; the
  new access is now deleted.
- **Low:** a reach access was recreated at every request when the grant held narrower entries below a stream asked by
  name; the same access is now answered again.

#### Lower-severity fixes and hardening in this release (not counted)

- **`auth.keyRoot` mandatory** (announced since 2.0.0-rc.110): a core without it refuses to start, so a core can no
  longer run with keys derived from the admin key, which is also sent as a credential. **Operator
  action:** set it before upgrading (the current value of `auth.adminAccessKey` on every core, then a restart), then
  rotate `auth.adminAccessKey`.
- **The TOTP secrets moved to a key of their own without loss** (hardening): `node bin/keys.js rekey-envelopes`
  re-seals the stored TOTP secrets under a new random key, core running, inside the tool's process (the clear secret is
  never written nor printed), so they can leave a root or a key believed exposed without any enrolment lost. A core now
  refuses to start when its TOTP key changed without the former value in `services.mfa.methods.totp.secretsKeyPrevious`
  (before, it started and every enrolled user's codes failed silently). This closes the change-of-root residual for
  TOTP secrets; still open: the erasure ledger pseudonyms stay under their pinned key by design (keyed hashes of
  erased accounts, not movable). **Operator action:** do not change the TOTP
  key, nor the root, in the restart that brings this release (its first start records the key in effect).
- **A shared access limited at use time to its managing access** (opt-in, `accesses.childClip: enforce`, per core;
  off by default in this release, planned to become the default later): every call of a shared access is held to the
  narrower of its own permissions and those of the app access that manages it (for an access created through an OAuth
  session, that session's consent grant), including its forced streams and its `webhooks`, `secretSharing` and
  `accessCreation` restrictions. The same limit applies to its webhooks, its token exchanges and its relationship
  reach, and it stops working once that app access has expired or was deleted. Whatever the setting, a shared access
  can no longer be created or updated with relationship reach on a relationship scope its app access does not anchor;
  existing ones are listed by the scope audit and keep that reach until `enforce` is set. **Operator action:** run
  `node bin/access-scope-audit.js` on a core before setting `enforce` there.
- **Forced streams kept through a token exchange** (Low, found internally, not counted): a shared access holding
  forced streams (accesses migrated from v1 tag permissions) minted, through the exchange of a shared access, a session
  and a resource-server copy that read events outside them; both now read only inside them. Affected: 2.0.0-rc.111.
- **Dependency updates:** `axios` 1.23.0 through `overrides` (GHSA-6746-99mh-37fc, high, reached by the ACME client).
  Six `domutils` advisories (GHSA-42h4-gpjh-8xhf, GHSA-qx47-vpjg-465w, GHSA-f3vc-4w2g-4762, GHSA-5pwf-qwq7-cwxj,
  GHSA-pvqx-4ghw-x6gp, GHSA-67qx-9g9r-35qr) are accepted by the operator: they are reached only when the mail
  templates render operator-written HTML, and their fix (domutils 4.1.0) breaks the CSS inliner (cheerio 1.2.0);
  allowlisted in `scripts/audit-prod-deps` until cheerio accepts it.

### Fixed in 2.0.0-rc.113 (deployed)

2.0.0-rc.113 fixes two counted findings (one Medium, one Low). The Medium was found in December 2026 in the work
that lets a core restarted while the platform store does not answer start on the configuration it last applied: such
a process starts without having read the revoked OAuth clients, which showed that a process in that state accepted
their tokens. The Low was found in December 2026, when a write of a core's setting on a
platform the maintainers operate was left without its platform-trail record. The release also lets a core restarted
while the platform store does not answer start on its boot cache, as the documentation promised since 2.0.0-rc.108,
without accepting a key root it has not checked before, and fixes the usage counters of batched calls.

#### A server process that had never read the revoked OAuth clients accepted the tokens of a revoked or suspended client

- **Severity:** Medium (counted). Authorization of OAuth clients on the data API (fail open); precondition: a server
  process whose first read of the revoked OAuth clients, of the revoked DPoP keys or of a client's status failed
  (the platform store not answering at that moment), and a token of a client revoked, suspended or under review, or
  bound to a revoked DPoP key, before that.
- **What could happen:** the data API checks every `oauth:<clientId>` access against a per-process copy of the
  revoked clients and DPoP keys and of each client's status, read from the platform store. When the first read of a
  process failed, that copy stayed empty instead of refusing, so the process served the access tokens of a revoked,
  suspended or under-review client, and DPoP-bound accesses of a revoked key, until a read succeeded (tried again at
  most once per cache period). A process that had read them once kept the last known set during a later outage, as
  intended.
- **Affected:** 2.0.0-rc.12 to 2.0.0-rc.112 (revoked clients and revoked DPoP keys from 2.0.0-rc.12, the status of
  suspended or under-review clients from 2.0.0-rc.71).
- **What changed:** from 2.0.0-rc.113 a process that never read them refuses those accesses (the store's error,
  503) until a read succeeds; a process that read them once keeps the last known set during a later outage, as
  before.
- **Operator action:** none beyond the upgrade.

#### `bin/platform-config.js` wrote rows without their platform-trail record when run as another OS user

- **Severity:** Low (counted). Accountability of administration acts (the platform trail); precondition: an operator
  running `bin/platform-config.js` as an OS user that cannot write the core's platform trail, typically root in the
  container while the server runs as `node`.
- **What could happen:** a write whose record goes to the core's platform trail (a row of one core, a platform
  secret, a re-key of the stored secrets, an act on the OpenID Connect signing keys) was made anyway, and only a
  warning (exit 3) said that its record was missing. The platform trail then held no record of that change of the
  configuration: who made it, and the fingerprints of the values before and after. Nothing was exposed, and the rows
  written so still appear in the configuration history (`history`, `core history`).
- **Affected:** 2.0.0-rc.107 to 2.0.0-rc.112 (rows of one core from 2.0.0-rc.107, platform secrets from
  2.0.0-rc.109, re-keys from 2.0.0-rc.110, signing-key acts from 2.0.0-rc.111), where the tool was run as another OS
  user than the server's.
- **What changed:** from 2.0.0-rc.113 the tool checks before the write that it can write the record, and otherwise
  refuses with nothing written (exit 1), naming the OS user to run it as. `--force`, where the command takes it,
  writes without the record and says so (exit 3); `core prune`, `seed --with-secrets` and `core secrets rekey` take
  no `--force`.
- **Operator action:** run the tool as the server's user (`docker exec --user node ...` in the image). Where it was
  run as another user, compare the configuration history (`history`, `core history`) with the platform trail to find
  the changes recorded in one and not in the other.

#### Lower-severity fixes and hardening in this release (not counted)

- **A core restarted while the platform store does not answer** (availability, not counted: the promise of
  2.0.0-rc.108 held only for worker processes, and a master started with the store down exited, which exposed
  nothing). It may now start on its signed boot cache without the key-root check, only when the cache holds the mark
  of a start of the same release checked against the store with unchanged key settings. Such a start logs a warning
  repeated every hour, the setup check `key-root` shows `blocking`, and the key root is checked every 5 seconds once
  the store answers: a mismatch stops the core and removes the mark. While unchecked, OAuth sessions and DPoP-bound
  accesses are refused (503); the schema migrations, the token conversion and the writes to the store wait for the
  check or a start with the store. Residual: until the store answers, such a core serves the other accesses on the
  configuration it last applied, unaware of a change of the key root made meanwhile; a core restored from an older
  copy must not be started while the store does not answer (INSTALL.md). Per-core switch
  `platform.configStore.startWithoutStore` (default `true`); `false` keeps the former start (wait for the store,
  then stop).
- **Access usage counters count each call of a batch once (they counted it twice).**
- **`--config`** (operator tools): `bin/oauth-client.js` takes the configuration file a core runs with on every
  command, so the binding step of 2.0.0-rc.112 can run with that file; and the server and every tool in `bin/`
  refuse a configuration file that does not exist, `--config` without a file and a repeated `--config`, in every
  form, before the configuration loads, instead of running on another configuration.
- **Configuration history:** the history routes mask each recorded value by the key's definition at the time of the
  read, so an entry kept in clear for a key that is now sensitive or secret is answered masked.
- **Cluster credentials:** a core whose rqlite platform database has no password on its HTTP API, and a node of a
  multi-core platform still sending the admin key to the other cores (`cluster.peerAuth: adminKey`), are warned at
  boot, by `bin/check-config.js` and by the setup check `cluster-credentials` (nothing refused).

### Fixed in 2.0.0-rc.114 (deployed)

2.0.0-rc.114 adds no counted finding. It completes the 2.0.0-rc.43 Medium on cluster join bundles with a join by
certificate request and short-lived node certificates renewed by each core, adds a supported rotation of the Let's
Encrypt at-rest key, and updates the bundled rqlite, the Node.js runtime (24.24.0) and node-forge (1.5.0). Its other
changes (a new method of the cross-account messaging, the PostgreSQL stream filters) are features and performance work,
not findings.

#### Cluster join by certificate request, short-lived node certificates, core removal

- **Severity:** hardening (completes the rc.43 Medium on join bundles; not counted as a new finding).
- **What changed:** a bundle (version 8) carries no platform secret and no node key: a single-use join token, the
  cluster CA certificate and the CA holder's join URL. The joining core generates its own key and sends a certificate
  request authenticated by a MAC derived from the token (the token itself never travels); it receives its certificate
  and the platform secrets encrypted to an ephemeral key of that request, so whatever ends TLS in front of the CA
  holder sees neither. `revoke-token` is now a real back-out for a bundle not used yet. Node certificates live 30 days
  (was 365); each core renews its own with a new key, by proof of possession of the current one; a second key for one
  certificate (`node-cert-fork`) and a certificate superseded by a later join or reissue are refused.
  `bin/bootstrap.js remove-core` takes a core out of the cluster: no renewal nor reissue, its tokens closed, its Raft
  node, core-info row, DNS name and `lsc` IP removed. New surface reviewed before release: `POST
  /system/admin/cores/join` and `POST /system/admin/cores/cert` (no admin key; one 401 for every refusal, a shared
  per-address budget answering 429).
- **Residual:** a removed core keeps the platform secrets it received at its join (rotate them unless its host is
  wiped under your control) and its node certificate until its end (at most 30 days, a year for one issued by an
  earlier release); the CA holder is the single point for renewals (down for 20 days by default, certificates start to
  expire; `reissue-cert` / `request-cert` then).
- **Operator action (multi-core):** upgrade the CA holder first, then the other cores one at a time; make the CA
  directory readable by the server's user (Docker: `docker exec <container> chown -R node:node /etc/pryv/ca`); back up
  `node-certs.json` and the token store with the CA directory; a new core runs this release or later (version 8
  bundles only). See `CHANGELOG-v2.md`, "Cluster: join by certificate request", and `SINGLE-TO-MULTIPLE.md`.

#### A supported rotation of the Let's Encrypt at-rest key

- **Severity:** hardening.
- **What changed:** `letsEncrypt.atRestKey` could not be changed: a new key left every core unable to read the stored
  ACME account and certificate rows and renewals stopped silently. `letsEncrypt.atRestKeyPrevious` (read only) opens
  the rows sealed under the former key and the renewer core rewrites them under the new one at its start; a row that
  opens under neither is a logged error naming the fix. `bin/certificates.js status` says under which key each row
  opens; `drop --yes [--account]` forces a fresh issuance with new keys (recorded in the platform trail). The join
  carries the previous key with the other platform secrets.
- **Operator action:** none unless rotating; `SINGLE-TO-MULTIPLE.md`, "Rotating `letsEncrypt.atRestKey`" and "After
  an exposure" (never configure an exposed key as the previous one; revoke the former certificates with an ACME client
  of your own once the new ones are served).

#### Bundled rqlite 10.11.1

- Dependency update, not an audit finding: the bundled rqlite is 10.11.1 (was 10.7.5): `rqlited` is built with
  Go 1.27.5 and `x/net` 0.65.0, which fix the Go standard library advisories (GO-2026-7037, 7038, 7039, 7049, 7051,
  7052) and `x/net` GO-2026-7051 reported on the 10.7.5 binary (Go 1.27.4, `x/net` 0.63.0); Grype reports nothing on
  either architecture's binary. 10.11.1 also fixes the creation of temporary views by rqlite users with query-only
  permissions (moderate upstream); the core's rqlite credentials grant `all` to its own user and `ready` to anyone,
  so no query-only user exists. Operator action: upgrade the rqlite of a multi-core platform one core at a time,
  non-voters first and the leader last (INSTALL.md "From 10.7.5 to 10.11.1"); native installs replace
  `bin-ext/rqlited`.

#### Lower-severity fixes and hardening in this release (not counted)

- **Node.js 24.24.0** (runtime update, not an audit finding): the Node.js security release of 2026-12-07 fixes four
  high-severity issues present in 24.22.3 (CVE-2026-143941: an HTTP/2 file handle released during an in-flight read;
  CVE-2026-143942: the TLS `authorized` state kept across a renegotiation; CVE-2026-143943: bracketed IPv6 server
  identities; CVE-2026-143948: a prompt when parsing a public PEM key) and six of medium severity. The image runs
  24.24.0 and `engines.node` is `>=24.24.0`; the server warns at boot on an older Node. Operator action: pull the new
  image, or upgrade Node.js to 24.24.0 and run `npm rebuild` on a native install.
- **node-forge 1.5.0** (dependency update, not an audit finding): fixes GHSA-9qhm-wq3j-j774 (high: the host name check
  of `forge.http` ignores subjectAltName) and two low advisories on X.509 name constraints. None is reachable: the
  core uses node-forge only to create its self-signed placeholder certificate (`forge.pki`).
- **`cmc.reachId`** (new method, reviewed before release): the method answers one 404 for every refusal (no such
  record, a record the caller cannot read, a membership, a relationship without reach), so it does not tell whether a
  relationship record exists; it needs `cmc.reach.enabled`, takes one token of the caller's reach budget, creates no
  access, and its answer carries no endpoint, token, username, host or stream id. Accepting the access token in the
  query string on `cmc.reachRoster` and `cmc.reachId`, as the other GET routes do, is a functional fix.
- **PostgreSQL stream filters** (performance, not findings): a cheaper stream-filter probe and per-event stream lists
  read as a hashed filter (changes to how the event queries run, issue 187 among them).

### Fixed in 2.0.0-rc.115 (deployed)

2.0.0-rc.115 fixes one counted finding (Low), found in December 2026 in a review of the identifiers a caller can
compute in the consent plugin (relationship records, channel streams, relationship access names). It also updates
`ws`, the WebSocket transport of socket.io, for a denial of service reachable without credential, refuses input that
cannot be stored as valid text, and adds an opt-in retention of event deletion records. Its other changes are
hardening, tooling and performance work, not findings.

#### An access without read on a CMC scope could tell whether the account had a relationship on that scope

- **Severity:** Low (counted). Confidentiality of the account's relationships (their existence only, no content);
  precondition: a token of the account without read on the consent scope, and the identity of the counterparty
  and the scope stream, from which the ids are computed.
- **What could happen:** an access without read on a CMC scope could tell whether the account had a relationship
  with a given person on that scope: from a 403 on the relationship record (its id is derived from the scope and
  the counterparty), on the relationship's chat and collector streams (their ids are derived the same way; an
  access holding `*` with a `none` entry on the scope was also answered differently for an absent one), or from a
  duplicate-name refusal when creating an access under the relationship accesses' derived names; and an access
  reading the whole store but kept out of the CMC namespace saw the deletion records of such ids.
- **Affected:** to 2.0.0-rc.114: the relationship record from 2.0.0-rc.97 (when its id became derived); the channel
  streams, the back-channel access name and the default data-grant name in every release this report covers; the
  membership-grant name (`cmc-member:`) from 2.0.0-rc.53, when that form was introduced; the deletion records of such
  ids from 2.0.0-rc.111, when OAuth sessions anchored out of the CMC namespace arrived (before, every access reading
  the whole store could read the live record too, so its deletion told nothing more).
- **What changed:** from 2.0.0-rc.115 every call naming such an id answers as for a missing event or stream, those
  access names are refused through the API whatever exists, and the deletion records of such ids go only to an
  access that can read where the plugin keeps the record (the personal access, or an access reading the whole store
  that reads `:_cmc:apps`); the deletion records of the plugin's hidden ledgers and keys go to the personal access
  only.
- **Operator action:** none beyond the upgrade. Clients that name accesses in these shapes, read a 403 there as
  "exists", or sync deletions with an app or shared token: see `CHANGELOG-v2.md`, "CMC: no existence answer for a
  relationship the caller cannot read" (status codes and names, marked BREAKING).

#### Lower-severity fixes and hardening in this release (not counted)

- **`ws` 8.23.4** (dependency update, not counted): `ws` 8.23.1 is the WebSocket transport of the socket.io server,
  which any client can open on a core that serves socket.io; GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr,
  GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525 (high) let crafted WebSocket frames or compressed payloads exhaust the
  server (denial of service). Operator action: update promptly (pull the new image, or check out the tag and run
  `npm install`).
- **`js-yaml` 4.3.3 and 3.15.3** (dependency update, not reachable): GHSA-2xrw-5p2q-h55j (high, resource consumption
  on crafted YAML). The core parses YAML only from its own configuration files, a join bundle from its CA holder and
  the operator's command-line tools; 3.15.3 is a development dependency.
- **Input that cannot be stored as valid text** (hardening): a lone UTF-16 surrogate or a NUL character anywhere in
  the parameters of a call, on every transport (HTTP, batch calls, socket.io, the HF series, the access-request,
  `/reg/records` and `/system` routes, OAuth2), is refused with 400 before the method runs. Before, PostgreSQL
  answered 500, and a text field was stored with U+FFFD in its place, so the stored event no longer matched its
  `integrity`; SQLite stored such values as sent. A DPoP proof or client assertion whose `jti` held a lone surrogate
  could not be replayed (the platform store recorded it with U+FFFD and refused the second use); such a `jti` is now
  refused as invalid text. An answer of a consent counterparty holding such text is not used (an accept fails and
  is retried; a delivery's answer is read as no body), and the platform store refuses a key holding a lone
  surrogate. Operator action: none; values stored before on SQLite are still read, and a client that writes one back
  gets 400.
- **Event deletion records: an opt-in retention** (data-retention control, off by default):
  `versioning.deletionRecords.retentionDays` removes the deletion records older than that many days, with the
  event's earlier versions and the files a record still has attached, once a day on each core. A platform store row
  can only lengthen it or turn it off (a shorter value is refused with 409); each pass that removed something is
  recorded in the core's platform trail (`admin.eventDeletionRecords.pruned`, counts only). With the default 0
  nothing changes.
- **`bin/bootstrap.js new-core`** (operability, not a finding): refuses to issue a bundle, before it mints a join
  token, when the platform store holds no row for a value a joining core's first boot requires, so such a core no
  longer fails its first boot with its single-use token spent.
- **Let's Encrypt after an exposure of the keys** (tooling and hardening, not counted): `bin/certificates.js
  retire` deactivates the platform's ACME accounts and revokes the former certificates (reason `keyCompromise`,
  signed with each certificate's own key), refusing a certificate still stored as live or served; `drop
  --hostname` and `--account-only` remove one row; each act is recorded in the platform trail. The CAA guard of DNS
  writes judges ACME account pins (RFC 8657 `accounturi`), and the fingerprints of `letsEncrypt.atRestKey`,
  `letsEncrypt.atRestKeyPrevious` and `accountErasure.ledger.hmacKey` are computed on the decoded key bytes (a core
  of an earlier release shows another fingerprint for the same key until every core is upgraded). Operator action:
  after an exposure follow `SINGLE-TO-MULTIPLE.md`, "After an exposure".
- **PostgreSQL content indexes** (performance, not findings): the paths declared in `storages.contentIndexes` get
  indexes led by the account; an event with a large value at a declared path is written again (it failed with an
  internal error). Deployments that declare paths rebuild their indexes once at the next start; remove the
  declaration before going back to an earlier release.

---

## 5. Known residual risks and planned work

**Rate limiting at the edge.** The server enforces in-code limits on several sensitive operations
(see the release notes), but connection-level and per-route rate limiting is best done by a
reverse proxy in front of every core. Deploy one, follow the operator rate-limiting guide, and list
it in `http.trustedProxies`.

**Resource quotas.** Since 2.0.0-rc.90, calls in progress, socket.io connections and calls,
parameter shapes, stream trees, webhooks, idle connections, streamed audit reads, caller-triggered
mails and routing lookups are bounded per account, per access, per connection or per client
(section 4); each bound is counted per API worker. What an account stores (events, attachments,
accesses) is bounded since 2.0.0-rc.100: stored field sizes have limits, on by default, and
per-account quotas of events, attached bytes and accesses can be set (off by default). The quotas
are approximate: counted per core and per API worker with short-lived figures, an account can end
above a quota by the calls processed at once; history versions, deletion records and the events of
other stores are not counted. Since 2.0.0-rc.87 a PostgreSQL statement issued while
serving an API request has a time limit and password checks run a bounded number at a time per API
worker (section 4). With the SQLite engine, statements have no time limit.

**Container image.** Since 2.0.0-rc.55 the image is based on Debian 13, and every release image is
scanned in CI before it is published: a critical advisory that has a fix stops the release. It
bundles rqlite 10.7.5 since 2.0.0-rc.90 (10.6.0 from 2.0.0-rc.55), which carries the fixed version
of the networking library whose HTTP/2 advisories were accepted until then. The image still carries
operating-system package advisories for which the distribution has published no fix; these are
accepted, each with its reason. `npm` / `npx` were removed from the image in rc.50. The rqlite
ports listen on loopback (HTTP) and behind mutual TLS (Raft).

**Backups.** A plaintext backup's file list detects corruption, not tampering; a backup read
without `--signing-pubkey` is authenticated against anyone without its data key only. A signed
chain is verified only when the restore is given the public key; the restore warns when a signed
chain is read without it. Dropping the last runs from `chain.json` is not detected, signed or not:
the restore then yields the earlier state (as `--through-run` does). Keep the run count from
`--inspect` with the restore secret if rollback matters. The chain lock relies on exclusive create
and on the destination's clock being within a minute of the host's.

**Consent counterparty identity.** Since 2.0.0-rc.99 a core accepts a counterparty only on the endpoint its own
platform gives it. Peer cores of earlier releases do not make these checks on their own side; a malicious core still
speaks for its own users (it can mint, on its own account, a grant naming any requester and serve offers for its own
accounts); relationships recorded before that release are not re-verified (an older grant is verified when its
back-channel next arrives; since 2.0.0-rc.100 `node bin/admin.js cmc audit-peers` lists those that do not
verify). Two counterparties that already shared a slug on an account keep sharing their streams;
on a per-peer stream created before that release, the first identity that relates again owns it.

**Platform trail retention.** Anyone with shell access to a core can shorten the retention in its files or remove
trail records, `bin/admin.js audit prune` included; each removal made by the server or by that command is recorded
in the trail first. Keep an export outside the core where the trail must be kept. Since 2.0.0-rc.108 the audit
chain (on by default) lets `bin/audit-chain.js verify` find records edited, removed or inserted through the
records alone; whoever can write the store can still recompute the chain, cut its tail or drop its tables, unless
signed checkpoints are on and a copy of them is kept out of that writer's reach. Records written before the
upgrade, or by a process of an earlier release, are not protected (the latter are reported).

**Retention of the accounts' audit trails.** Since 2.0.0-rc.109 a core may cut its accounts' audit trails
(`audit.accountTrails.retentionDays`, off by default). Anyone who can edit a core's configuration files can set or
shorten it (down to 30 days; the record of each cut states the retention, and the boot logs it); the removed
records stay in the backups taken before; on a core without a checkpoint key each cut is unsigned and vouches for
nothing against someone who can write the store. Verify with the public keys, and with `--no-account-cuts` where
the policy keeps the trails.

**Key root.** Until `auth.keyRoot` is set (2.0.0-rc.108), the keys that protect stored tokens, TOTP secrets, the
erasure ledger and the telemetry credentials are derived from `auth.adminAccessKey`, which is also sent as a
credential; the core warns at every start. `auth.keyRoot` cannot be changed in that release: when its value is
believed exposed, give each purpose kept at rest its own dedicated key (`SINGLE-TO-MULTIPLE.md`, "Taking the
stored data off an exposed root"). Since 2.0.0-rc.109 the key root also seals the platform's secrets in the
platform store and keys each core's boot cache.

**Secrets in the platform store.** Since 2.0.0-rc.109 the store can hold credentials (a core's mail transport, the
SMS provider), sealed under `auth.keyRoot` or the core's `core.secretsKey`. Whoever holds one of those keys and a
copy of the store opens the secrets it seals: keep the keys apart from the store's backups, and never copy a
`core.secretsKey` to another core (two cores holding the same one open each other's secrets; a core warns at its
start and `GET /system/admin/cores` names them). Someone who can write the store can put back an earlier row whole
(an older credential with its time) or remove a row (the core then runs on its files). The credentials kept in a
core's files are plain lines as before, and a release before this one ignores the rows and uses them. An owner can
give one core its own SMS provider: the codes of that core's accounts then go through it. Since 2.0.0-rc.110 the
store also holds a core's third-party sign-in providers and the telemetry headers, bound to the endpoint they
were entered for. A headers row written by an earlier release, or put back whole by someone who can write the
store, is not bound until it is entered again. The headers can still be removed through the former route with
`observability:write` and a second factor (removal discloses nothing; it stops the telemetry). The `gitops`
lockdown profile leaves the headers' write route open unless `observability: readonly` is added. The
command-line tools print a credential's destination URL with its path (never its user-info or query). Since
2.0.0-rc.111 the store also holds the OpenID Connect signing keys and the options of the OAuth extension, sealed
under `auth.keyRoot`: whoever holds the root and a copy of the store can sign id_tokens. The rotation waits compare
times written by one core with the clock of the core that acts: they assume the cores' clocks agree (NTP). The
first key generated on a core whose files hold none replaces the file keys of the other cores at their next load,
and the tokens those cores signed within `oauth.idTokenTTL` then stop verifying (move file keys with
`signing-keys adopt` first). A core that pins the key, or cannot open the row, keeps its own keys: the acts do not
wait for it.

**OAuth2 token exchange on a core that is not the leader.** Since 2.0.0-rc.104 the exchange reads the client
records from the answering core's copy of the platform data. A change of a resource server's role or allowed
audiences, or of the subject client's role, reaches such a core after the replication delay (at most
`storages.engines.rqlite.localReadFreshnessMs`), and does not end a session already derived: it lasts until its
expiry, at most the resource server's access-token lifetime. To cut a resource server off at once, revoke or
suspend it (a suspension ends a derived session at its next request). Successful client-secret checks are
remembered in each worker's memory: a heap dump of a worker allows offline guessing at HMAC speed instead of
bcrypt speed against the remembered entries; client secrets are 256-bit values minted by the server, and
`oauth.clientSecretCacheSeconds: 0` turns the cache off.

**Telemetry headers copied before 2.0.0-rc.103.** Headers that `bin/observability.js set-header` of an earlier
release copied from a core's configuration files into the platform store stay there until an operator removes
them (`clear-headers`); `bin/observability.js show` flags them on the core they came from.

**Delegation records written before 2.0.0-rc.102.** Records that a token other than the delegation plugin
wrote into the plugin's reserved streams before that release stay in place, and the API can neither change nor
delete them; the plugin still reads them. The operator notices of that release give the query that lists them;
only an operator, on the core, removes one.

**Credentials left in stored records.** `bin/cmc-scrub-credentials.js --legacy-collector` removes the tokens
it can recognise in legacy collector records and in their copies held by accesses. A token held only as plain
text, outside any URL, or as part of an identity value of a record cannot be told from other text: the tool
lists those fields for a manual check. No run reaches backups, dumps or storage residue.

**Mail templates.** Since 2.0.0-rc.100 the templates of the mails that carry a one-time secret are written by
owners only and place the secret in fixed forms. Validation does not judge wording: whoever may write a template
can still word a mail to mislead its reader (a genuine link shown with text asking to type the code elsewhere).
Templates held by an external mail service are not checked by the core. A change of the hosts a core accepts
reaches the template check of its running workers at their next template write or restart.

**Planned for the next major version:**

- rqlite HTTP API authentication.
- A core-to-core credential distinct from the admin key. Since 2.0.0-rc.91,
  `auth.adminAccessKeyScope: break-glass` limits the admin key to the `/system` routes that need it,
  calls between cores among them. Opt-in settings for this item and the previous one exist from
  2.0.0-rc.93 (credentials on the rqlite HTTP API, signed core-to-core calls: `CHANGELOG-v2.md`,
  "Cluster credentials"), and nothing changes until an operator sets them.
- Use-time clipping of a child access to its managing access, which also narrows children created
  before rc.43: opt-in since 2.0.0-rc.112 (`accesses.childClip: enforce`, per core), planned as the
  default in a later release. Until a core sets it, `bin/access-scope-audit.js` reports the children
  that reach further than their creator (since 2.0.0-rc.102 also those lacking its forced streams;
  since 2.0.0-rc.112 also missing restrictions, a later expiry and reach on scopes the creator does
  not anchor) and what `enforce` would narrow or refuse.
- HF series keyed by account id instead of username. Until then, a username change moves the
  account's series under the new name (since 2.0.0-rc.66; `bin/gather-former-series.js` gathers
  those that changes made with earlier releases left under a former name).
- Access requests: since 2.0.0-rc.106 the requester may hold a second secret (the poll proof) and an
  auth page may claim a request (the decide proof). Both are opt-in: until a platform sets
  `access.requirePollChallenge` and `access.requireDecideProof`, a request made without them is still
  served to the poll key alone, and decided by it when no page claimed it.
- Delegation across cores: since 2.0.0-rc.107 the delegate is checked through the relationship's own
  credential. A delegate token in continuous use stays valid until the next check (a token issue, a list of the
  delegates, the operator's audit); an undecided answer (the delegate's core unreachable or of an earlier
  release) changes nothing; consent grants a gone delegate made wait for the owner's review. A core that refuses
  every relationship credential (its token protection key lost, or restored from a backup older than its
  relationships) has the other cores retire the relationships whose delegate lives there: after such a restore,
  run `bin/admin.js delegation audit-delegates` (report only) on the other cores first.
- Token hardening: since 2.0.0-rc.92 access tokens and personal session ids are stored as a keyed
  hash and an encrypted copy, the stored access `integrity` is sealed, deleted accesses keep no
  token and pending deletion notices are sealed (section 4); the minimum length for caller-chosen
  access tokens and signed webhook calls ship in 2.0.0-rc.90. Since 2.0.0-rc.94 the credential URLs
  of consent peers (no longer in an access's `clientData`), the retry queue of an account's consent
  deliveries, webhook signing secrets and the credentials of delegation records are sealed too
  (section 4, with the residuals). Planned: a token handed over through a one-time shared secret,
  held in clear until it is retrieved or expires (since 2.0.0-rc.94 an expired one is dropped).
  Backups written by `bin/backup.js` hold tokens in clear: encrypt them. Keys stored at rest are
  written with authenticated data since 2.0.0-rc.90 (read since 2.0.0-rc.86); envelopes written by earlier releases (version 1)
  are still read, and a row moves to the new envelope only when it is written again. The new
  envelope binds an authenticator secret to its purpose, not to its account.

**Access deletion records.** A deleted access leaves a deletion record (its name, permissions and
timestamps) that is kept until the account is erased by default; API answers never return its
token, since 2.0.0-rc.92 the stored record keeps none either, and since 2.0.0-rc.53 the stored record of a consent relationship holds none of its
credentials. Since 2.0.0-rc.53 every consent and delegation teardown leaves such a record too. Since
2.0.0-rc.56 an operator can set a retention period (`accesses.deletionRecords.retentionDays`, see
that release).

**Lower-severity defects.** The Low and Low-Medium defects that were still open at revision 2 are
fixed in 2.0.0-rc.56 (section 4); the residuals that remain are stated with their items.
Operators should keep daily log rotation on (the default); since 2.0.0-rc.52,
`logs.file.rotation.maxSize` also caps the size of each daily file. A log file without daily
rotation is one growing file, to be rotated outside the server.

---

## 6. How to report a vulnerability

See [SECURITY.md](SECURITY.md): GitHub private vulnerability reporting (preferred) or
**security-dev@pryv.com**. Please do not open a public issue for a vulnerability.

---

## 7. Refresh policy

This report is updated with every release that carries a security fix:

- a fix is described once it is released and deployed on the platforms the maintainers operate;
- each update revises the summary counts, adds the new findings in the same post-mortem form, and
  moves items from section 5 to section 4 when they ship;
- areas reviewed again with no defect found are added to section 4.1;
- the revision table below records each update.

### Report revisions

| Revision | Date | Releases covered | Change |
|---|---|---|---|
| 1 | 2026-10-14 | 2.0.0-rc.40 to 2.0.0-rc.51 | First publication. Every finding fixed, released and deployed on the maintainers' platforms (2.0.0-rc.51 deployed 2026-10-14). |
| 2 | 2026-10-15 | 2.0.0-rc.40 to 2.0.0-rc.53 | Adds 2.0.0-rc.52 and rc.53 (follow-up review of consent, delegation and access teardown): 1 High and 2 Medium findings, their completion steps and lower-severity fixes; the SQLite erasure residual noted under rc.51 is closed. Both releases deployed on the maintainers' platforms (2026-10-15). |
| 3 | 2026-10-23 | 2.0.0-rc.40 to 2.0.0-rc.57 | Adds 2.0.0-rc.54 to rc.57 (rc.57: Node.js runtime update, release table only; follow-up review of how stream ids are compared by the access guards, and of the server's calls to consent counterparties): 2 High findings and lower-severity fixes in rc.55 and rc.56; the lower-severity defects open at revision 2 are fixed; section 5 updated for the container image and the deletion-record retention. rc.54 to rc.57 deployed on the maintainers' platforms (2026-10-16 to 2026-10-23). |
| 4 | 2026-10-26 | 2.0.0-rc.40 to 2.0.0-rc.58 | Adds 2.0.0-rc.58 to the release table: dependency security updates (`body-parser`, `multer`, `undici`, `fast-uri`), not audit findings; counts unchanged. Deployed on the maintainers' platforms (2026-10-26). |
| 5 | 2026-10-26 | 2.0.0-rc.40 to 2.0.0-rc.59 | Adds 2.0.0-rc.59 to the release table: `nodemailer` 10.2.1 (moderate dependency advisories), not an audit finding; counts unchanged. Deployed on the maintainers' platforms (2026-10-26). |
| 6 | 2026-10-28 | 2.0.0-rc.40 to 2.0.0-rc.63 | Adds 2.0.0-rc.63 to the release table: `node-forge` 1.4.2 (high dependency advisory) and `qs` 6.16.1 (moderate), not audit findings; counts unchanged. rc.60 to rc.62 carried no security fix. Deployed on the maintainers' platforms (2026-10-28). |
| 7 | 2026-10-29 | 2.0.0-rc.40 to 2.0.0-rc.64 | Adds 2.0.0-rc.64 (follow-up review of the OAuth2 consent and session lifecycle and of event history reads): 2 Medium findings. Deployed on the maintainers' platforms (2026-10-29). |
| 8 | 2026-10-29 | 2.0.0-rc.40 to 2.0.0-rc.65 | Adds 2.0.0-rc.65 (follow-up review of account-field permissions carried by consents and app accesses, of the consent retry path and of deletion listings): 3 Medium findings and lower-severity fixes; section 4.1 notes the deletion-record exception to the `*` scope. Deployed on the maintainers' platforms (2026-10-29). |
| 9 | 2026-10-30 | 2.0.0-rc.40 to 2.0.0-rc.66 | Adds 2.0.0-rc.66 (follow-up review of access aliases and username changes, and of how consent grants and refreshed OAuth2 sessions combine permissions): 3 Medium findings, lower-severity fixes and the completion step of the 2.0.0-rc.47 HF series item; section 4.1 adds the alias check, section 5 updates the HF series item. Deployed on the maintainers' platforms (2026-10-30). |
| 10 | 2026-10-30 | 2.0.0-rc.40 to 2.0.0-rc.68 | Adds 2.0.0-rc.67 (no security fix: the 2.0.0-rc.66 server with its Docker image) and 2.0.0-rc.68 (review of the OAuth2 consent flow alongside the OAuth2 clients registered by the operator): lower-severity fixes and the completion steps of the 2.0.0-rc.64 and rc.66 consent items; counts unchanged. Deployed on the maintainers' platforms (2026-10-30). |
| 11 | 2026-11-02 | 2.0.0-rc.40 to 2.0.0-rc.69 | Adds 2.0.0-rc.69 (review of the OAuth2 refresh chain and of pseudonymous access aliases alongside token introspection, revocation and pseudonymous OAuth2 subjects): 2 Medium findings and lower-severity fixes, plus the `follow-redirects` 1.16.2 dependency update (high advisory, not an audit finding); section 4.1 updates the alias check. Deployed on the maintainers' platforms (2026-11-02). |
| 12 | 2026-11-02 | 2.0.0-rc.40 to 2.0.0-rc.70 | Adds 2.0.0-rc.70 (review of OAuth2 client authentication, of what an OAuth2 session may create and of the authorization request's audience, alongside client key sets, grant state and resource indicators): 2 Medium findings, lower-severity fixes and the completion step of the 2.0.0-rc.69 state-key item (the admin-key fallback removed). Deployed on the maintainers' platforms (2026-11-02). |
| 13 | 2026-11-03 | 2.0.0-rc.40 to 2.0.0-rc.71 | Adds 2.0.0-rc.71 (review of the suspension and lifecycle of OAuth2 clients, alongside the vetting status of clients registered by the operator): 1 Low finding, lower-severity fixes and the completion step of the 2.0.0-rc.68 suspension (the data API refuses a suspended client's tokens). Deployed on the maintainers' platforms (2026-11-03). |
| 14 | 2026-11-04 | 2.0.0-rc.40 to 2.0.0-rc.72 | Adds 2.0.0-rc.72 (review of backup restore on multi-core platforms, of the mails sent to an account's stored address and of the background work of an account being erased): 2 Medium findings, 1 Low finding and lower-severity fixes, among them two completion steps of the 2.0.0-rc.71 client vetting (launch types, withdrawn refresh grant type). Deployed on the maintainers' platforms (2026-11-04). |
| 15 | 2026-11-05 | 2.0.0-rc.40 to 2.0.0-rc.73 | Adds 2.0.0-rc.73 (follow-up review of email uniqueness in cleartext PII mode and of backup restore): 1 Medium finding and lower-severity fixes; section 3.2 adds the adapter routes. Deployed on the maintainers' platforms (2026-11-05). |
| 16 | 2026-11-06 | 2.0.0-rc.40 to 2.0.0-rc.74 | Adds 2.0.0-rc.74 (review of the OAuth2 client revoke, alongside client metadata documents): 1 Low finding and lower-severity fixes; section 3.2 adds client metadata documents and their outbound fetches. Deployed on the maintainers' platforms (2026-11-06). |
| 17 | 2026-11-07 | 2.0.0-rc.40 to 2.0.0-rc.75 | Adds 2.0.0-rc.75 (review alongside per-user resource addresses and adapter routes on per-user hosts): lower-severity fixes, no counted finding; section 3.2 adds the addressed-account headers and the `421` of adapter routes on per-user hosts. Deployed on the maintainers' platforms (2026-11-07). |
| 18 | 2026-11-08 | 2.0.0-rc.40 to 2.0.0-rc.76 | Adds 2.0.0-rc.76 (review alongside address aliases): no finding, counts unchanged; the `html-to-text` 10 dependency update (low advisory, not an audit finding); section 3.2 adds address aliases. Deployed on the maintainers' platforms (2026-11-08). |
| 19 | 2026-11-09 | 2.0.0-rc.40 to 2.0.0-rc.77 | Adds 2.0.0-rc.77 (review alongside the per-user OAuth2 issuer): no finding, counts unchanged; one lower-severity fix (the audit outcome of a streamed call cut short); section 3.2 adds the per-user issuer. Deployed on the maintainers' platforms (2026-11-09). |
| 20 | 2026-11-11 | 2.0.0-rc.40 to 2.0.0-rc.79 | Adds 2.0.0-rc.78 (lower-severity fixes: public email lookups within a per-address budget, one accepter per single-use consent link) and 2.0.0-rc.79 (no finding, counts unchanged; the group-account member access budgets; one lower-severity fix, a failed member access request holding its patient's lock). Deployed on the maintainers' platforms (2026-11-11). |
| 21 | 2026-11-12 | 2.0.0-rc.40 to 2.0.0-rc.82 | Release table adds 2.0.0-rc.80 and rc.81 (not audit releases); section 4 adds 2.0.0-rc.82: the default of `oauth.audienceBoundSessions` is now `true`, closing by default the direct use at the data API of a token issued for a resource server (described with 2.0.0-rc.73); no finding, counts unchanged. Deployed on the maintainers' platforms (2026-11-12). |
| 22 | 2026-11-12 | 2.0.0-rc.40 to 2.0.0-rc.83 | Release table adds 2.0.0-rc.83 (not an audit release: `features.passwordResetByEmail` in service info, the admin route `GET /system/migrations-status`); counts unchanged. |
| 23 | 2026-11-13 | 2.0.0-rc.40 to 2.0.0-rc.84 | Release table adds 2.0.0-rc.84 (not an audit release; lower-severity fixes: access integrity verifiable after an update, history snapshots without internal call counters); counts unchanged. Deployed on the maintainers' platforms (2026-11-13). |
| 24 | 2026-11-17 | 2.0.0-rc.40 to 2.0.0-rc.85 | Adds 2.0.0-rc.85 (review of how the SQLite storage engine builds its queries and matches stream ids): 1 High and 2 Medium findings, all on the SQLite engine, and lower-severity fixes; the planned move of the SQLite engine to bound values ships (removed from section 5, section 4.1 updated). Deployed on the maintainers' platforms (2026-11-17). |
| 25 | 2026-11-17 | 2.0.0-rc.40 to 2.0.0-rc.86 | Adds 2.0.0-rc.86: no new finding, counts unchanged; the second step of the 2.0.0-rc.51 backup finding ships (every file of a backup run authenticated, signed runs; removed from section 5, which gains the backup residual risks; six findings keep a planned second step), the 2.0.0-rc.43 cache item is completed (cache invalidation between the processes of a core), and lower-severity fixes, among them a custom data store named after a built-in store that came within reach of `*` permissions (section 4.1 qualified). Deployed on the maintainers' platforms (2026-11-17). |
| 26 | 2026-11-18 | 2.0.0-rc.40 to 2.0.0-rc.87 | Adds 2.0.0-rc.87: no new finding, counts unchanged; two items of the limits work planned in section 5 ship (a time limit on the PostgreSQL work of API requests, a bound on the password checks running at once), and the resource-quotas paragraph of section 5 is updated (the per-account cap on requests in flight stays planned); one lower-severity fix reported through the public issue tracker (the session of a composed OAuth2 re-consent holds the request only). Deployed on the maintainers' platforms (2026-11-18). |
| 27 | 2026-11-26 | 2.0.0-rc.40 to 2.0.0-rc.90 | Release table adds 2.0.0-rc.88 (Node.js 24.22.3 runtime update, CI actions pinned) and 2.0.0-rc.89 (the erasure ledger, not an audit release); section 4 adds 2.0.0-rc.90: 1 High finding (a consent accept could take over another counterparty's relationship), counts 74 (24 High); two lower-severity fixes rated Medium and not counted (a second consent accept on the same scope left the first working; platform writes lost during a leader change); the limits and token work planned in section 5 ships (per-account, per-access and per-connection limits, cached routing lookups with a DNS response rate limit, a floor on chosen tokens, keyed store hashes, signed webhook calls, feature permission names a closed set), and the at-rest envelope is written; completion steps of the 2.0.0-rc.40 placeholder-secret and 2.0.0-rc.72 erasure items; rqlite 10.7.5 (dependency update); section 5 updated (resource quotas, container image, token hardening; the feature-name item removed). Deployed on the maintainers' platforms (2.0.0-rc.88 on 2026-11-25, 2.0.0-rc.90 with 2.0.0-rc.89 on 2026-11-26). |
| 28 | 2026-11-27 | 2.0.0-rc.40 to 2.0.0-rc.91 | Adds 2.0.0-rc.91: no new finding, counts unchanged (74, 24 High); new administration surface reviewed before merge (platform setup with a one-time code, administrator sessions with step-up and roles, an origin rule on `/system`, an opt-in break-glass scope for the admin key) and OAuth2 client validation levels; hardening (registration closed on a fresh install until setup, MFA sessions checked by kind, storage engine interface versions checked at boot); lower-severity fixes (reference nginx OAuth2 locations, the audit trail kept under `keep`, `bin/migrate-platform.js` copying every platform row, mail switches that are not booleans refused); sections 3.1, 3.2, 3.3 and 4.1 add the administration surface; section 5 notes the break-glass scope under the core-to-core credential item. Deployed on the maintainers' platforms (2026-11-27). |
| 29 | 2026-11-28 | 2.0.0-rc.40 to 2.0.0-rc.92 | Adds 2.0.0-rc.92: no new counted finding, counts unchanged (74, 24 High); two fixes rated Medium and not counted, found outside the review (the event write methods ignored the read-hiding rule of stream permissions, reported privately by an implementer; a restore on the PostgreSQL audit engine wrote a backup's audit records under the account ids stored in the backup; section 4.1 qualified); the hashed token storage planned in section 5 ships (access tokens and personal session ids stored as a keyed hash and an encrypted copy, access integrity sealed, audit records of access writes without the integrity hash, no token kept for deleted accesses, pending deletion notices sealed); new administration surface reviewed before merge (administrator roles with grant scopes, a per-core local policy, the platform trail, platform-wide configuration with a per-core lockdown, OAuth2 app review over HTTP, public portal settings); lower-severity fixes (restore cache invalidation, audit filters with `all` and `exclude`, PostgreSQL migrations one at a time and index builds no longer broken by a starting process, hosted-site proxy redirects, port 80 bound for http-01 only); sections 3.1, 3.2, 3.3 and 4.1 updated; section 5 updates the token hardening item and the access deletion records. Deployed on the maintainers' platforms (2026-11-28). |
| 30 | 2026-11-30 | 2.0.0-rc.40 to 2.0.0-rc.93 | Adds 2.0.0-rc.93: no new counted finding, counts unchanged (74, 24 High); one fix rated Medium and not counted, found outside the review (telemetry sends followed HTTP redirects with the backend's credential headers); hardening of the platform trail and administrator sessions (request logs without the account names of administration reads and searches, `bin/admin.js` refusing an act it cannot record, the trail search by name needing `users:read`, no platform write for refused session requests); new administration surface reviewed before merge (administrator-session routes for invitation tokens, observability settings and DNS records); lower-severity hardening (the consent plugin's accesses adapter, the private-host check of the event types download); section 5 notes the opt-in settings of 2.0.0-rc.93 under the rqlite and core-to-core credential items. Deployed on the maintainers' platforms (2026-11-30). |
| 31 | 2026-12-01 | 2.0.0-rc.40 to 2.0.0-rc.94 | Adds 2.0.0-rc.94: no new counted finding, counts unchanged (74, 24 High); credentials sealed at rest (the peer credentials of consent relationships, moved out of the access's `clientData` into a server-only property bound to its access; webhook signing secrets; the credentials of delegation records; the consent retry queue); expired shared secrets scrubbed, and a pending shared secret's payload withheld from event reads and content conditions; new opt-in surface (OAuth applications registered by developers); lower-severity hardening (the error log of administration routes, the self-declared requester display of access requests, plain-text mail subjects); `engine.io` 6.6.13 and `cross-spawn` 7.1.2 (dependency updates); section 5 updates the token hardening item. Deployed on the maintainers' platforms (2026-12-01). |
| 32 | 2026-12-01 | 2.0.0-rc.40 to 2.0.0-rc.95 | Adds 2.0.0-rc.95, a security hotfix of 2.0.0-rc.94: one counted finding (High: the administrator routes accepted a delegate token as the account's own sign-in), counts 75 (25 High); two lower-severity fixes not counted (a renewed delegate token was unusable; a role could be granted to an id that is no account); new rule keeping accounts with a delegate away from administration. Deployed on the maintainers' platforms (2026-12-01). |
| 33 | 2026-12-01 | 2.0.0-rc.40 to 2.0.0-rc.96 | Adds 2.0.0-rc.96: three counted findings (Medium: a refused relationship revoke was carried out by the retry loop; Low: PostgreSQL restore item keys reached the SQL text; Low: an administrator could review its own account's OAuth applications), counts 78 (41 Medium, 6 Low); hardening of the administration routes and delegation answers, not counted. Deployed on the maintainers' platforms (2026-12-01). |
| 34 | 2026-12-02 | 2.0.0-rc.40 to 2.0.0-rc.97 | Adds 2.0.0-rc.97: two counted findings (High: dependency `ws` memory exhaustion through the socket.io endpoint; Low: the consent check on an access request read a cached access), counts 80 (26 High, 7 Low); managed user storage reviewed before release with no counted finding; administration and cross-account messaging hardening, not counted. Deployed on the maintainers' platforms (2026-12-02). |
| 35 | 2026-12-03 | 2.0.0-rc.40 to 2.0.0-rc.98 | Adds 2.0.0-rc.98: four counted findings in account delegation (Medium: a delegate of a delegate obtained an owner-equivalent token of the first account; Low: a delegate could read the credential that removes its own record of a delegation; Low: the controlled account could obtain its delegate's token by signing in with the delegate's app id; Low: with delegation off, a client could write a delegation marker), counts 84 (42 Medium, 10 Low); the DNS zone in the platform store reviewed before release with no counted finding; EDNS(0) in the embedded DNS with UDP answers above 512 octets rate limited (the 2.0.0-rc.90 DNS item updated); team members and their delegates refused by the OAuth review (the 2.0.0-rc.96 item aligned); sections 3.1, 3.2 and 3.3 updated. Deployed on the maintainers' platforms (2026-12-03). |
| 36 | 2026-12-04 | 2.0.0-rc.40 to 2.0.0-rc.99 | Adds 2.0.0-rc.99: seven counted findings (High: a consent counterparty's identity was not bound to the host it was reached at; Medium: pending delegation invites could hide an account's delegations; Medium: controlled-account creation bypassed the invitation-token rule; Medium: counterparties whose identities collide after slugging shared streams; Medium: an unproved e-mail stored for a created account; Low: a consent counterparty could edit a group member's chat reply; Low: an account language reached the mail-service URL), counts 91 (27 High, 46 Medium, 12 Low); the rolling worker restart and configuration history reviewed before release with no counted finding; per-group chat attribution, the platform trail retention and the short e-mail verification code added; the 2.0.0-rc.92 platform trail, 2.0.0-rc.98 OAuth review and unproved e-mail items updated; sections 3.1, 3.2, 3.3 and 5 updated. Deployed on the maintainers' platforms (2026-12-04). |
| 37 | 2026-12-04 | 2.0.0-rc.40 to 2.0.0-rc.100 | Adds 2.0.0-rc.100: six counted findings (High, rated Medium-High: mail templates could send a one-time secret to another host; High: a consent could not be withdrawn with the access id the API returns after an update; Medium: accesses made through a consent grant kept the reach a scope update withdrew; Medium: an external-id lookup could run outside its per-address budget; Medium, rated Low-Medium: notification scopes could match records of the plugin-internal streams; Low: an access's history returned URL credentials stamped by another account), counts 97 (29 High, 49 Medium, 13 Low); the sign-in pages, allow-lists and portal address in the platform store reviewed before release with no counted finding; the resource quotas planned in section 5 ship (size limits on stored fields, optional account quotas); a closed list of consent counterparty platforms and operator tools that remove stored credentials added; the 2.0.0-rc.43 mail template and 2.0.0-rc.99 slug items updated; sections 3.1, 3.2, 3.3 and 5 updated. Deployed on the maintainers' platforms (2026-12-04). |
| 38 | 2026-12-08 | 2.0.0-rc.40 to 2.0.0-rc.101 | Adds 2.0.0-rc.101: no counted finding, counts unchanged (97); lower-severity fixes (an accept retried by the consent retry loop could open a second relationship on a single-use invite link; notification scopes of access changes; multi-core addresses that pointed back to the core itself; forced external-id registration); the data policy settings in the platform store reviewed before release with no counted finding; the legacy collector tool reaches every field of a record and the copies held by accesses; the 2.0.0-rc.78 single-use link item and the 2.0.0-rc.100 operator tool item updated; sections 3.2, 3.3 and 5 updated. Deployed on the maintainers' platforms (2026-12-08). |
| 39 | 2026-12-09 | 2.0.0-rc.40 to 2.0.0-rc.102 | Adds 2.0.0-rc.102: four counted findings (High: delegation records could be forged through `events.update`; Medium: relationship accesses could write consent decisions, and an invite's app scope could be chosen by its writer or its accepter; OAuth2 `client_credentials` access tokens could not be revoked; child accesses of an access holding forced streams could read outside those streams), counts 101 (30 High, 52 Medium); lower-severity fixes and hardening (consent re-runs, delegation cancels, OAuth2 refresh and client authentication, forwarding headers, invitation rows in hashed mode, log masking); section 5 adds the delegation records written before the release and updates the child access item. Deployed on the maintainers' platforms (2026-12-09). |
| 40 | 2026-12-09 | 2.0.0-rc.40 to 2.0.0-rc.103 | Adds 2.0.0-rc.103: two counted findings (Medium: `bin/observability.js set-header` copied a core's local telemetry headers into the cluster-wide store; Low: the install wizard printed the secrets it generated in a scripted run), counts 103 (53 Medium, 14 Low); lower-severity fixes and hardening (command-line tools, account erasure uploads, restore, encrypted backups, platform store scans, rqlite joins, the platform configuration services); section 5 adds the telemetry headers copied before the release. Deployed on the maintainers' platforms (2026-12-09). |
| 41 | 2026-12-10 | 2.0.0-rc.40 to 2.0.0-rc.104 | Adds 2.0.0-rc.104: one counted finding (Low: a password-only sign-in could inherit the second factor of an earlier sign-in), counts 104 (15 Low); lower-severity fixes and hardening (OAuth2 token exchange and client-secret checks, erasure ledger records of undone account creations, administrator sessions ended with the second factor, configuration placeholder reports, the sign-in policy in the platform store, the access revocation command); section 5 adds the OAuth2 token exchange on a core that is not the leader. Deployed on the maintainers' platforms (2026-12-10). |
| 42 | 2026-12-11 | 2.0.0-rc.40 to 2.0.0-rc.105 | Adds 2.0.0-rc.105, a security hotfix of 2.0.0-rc.104: one counted finding (High: a stream query whose `any` part resolved to no stream kept its unchecked `all` entries), counts 105 (31 High). Deployed on the maintainers' platforms (2026-12-11). |
| 43 | 2026-12-11 | 2.0.0-rc.40 to 2.0.0-rc.106 | Adds 2.0.0-rc.106: no counted finding, counts unchanged (105); new surface reviewed before release (account suspension before erasure, the hostings hierarchy in the platform store and a core's availability to new accounts), opt-in access request proofs, an operator tool hardening, scoped notification fixes, a dependency update (`css-what`); section 5 updates the access request item. Deployed on the maintainers' platforms (2026-12-11). |
| 44 | 2026-12-13 | 2.0.0-rc.40 to 2.0.0-rc.107 | Adds 2.0.0-rc.107: no counted finding, counts unchanged (105); the delegation relationship bound to the delegate account (completion of a 2.0.0-rc.47 hardening), new administration surface reviewed before release (values of one core in the platform store), the mail template fallback and functional fixes; section 5 updates the delegation item. Deployed on the maintainers' platforms (2026-12-13). |
| 45 | 2026-12-16 | 2.0.0-rc.40 to 2.0.0-rc.108 | Adds 2.0.0-rc.108: no counted finding, counts unchanged (105); the audit chain on by default, the key root apart from the admin key (hardening), new administration surface reviewed before release (hosted sites and adapter routes as platform rows, the platform configuration boot cache) and functional fixes; section 5 updates the platform trail item and adds the key root. Deployed on the maintainers' platforms (2026-12-16). |
| 46 | 2026-12-17 | 2.0.0-rc.40 to 2.0.0-rc.109 | Adds 2.0.0-rc.109: no counted finding, counts unchanged (105); new administration surface reviewed before release (credentials in the platform store, sealed), the boot cache keyed from the key root (hardening), an opt-in retention of the accounts' audit trails, audit restore and joining core restart hardening, a dependency update (`semver`); section 5 adds the accounts' trails retention and the secrets in the platform store, and updates the key root item. Deployed on the maintainers' platforms (2026-12-17). |
| 47 | 2026-12-21 | 2.0.0-rc.40 to 2.0.0-rc.110 | Adds 2.0.0-rc.110: one counted finding (Medium: account delegation records readable through a granted permission), counts 106 (54 Medium); the plugins' internal streams kept out of every read and write, new administration surface reviewed before release (sign-in providers and telemetry headers in the platform store, the headers bound to their endpoint, re-key tools), `bin/keys.js` and the key root check of the command-line tools, the change of the key root prepared, `auth.keyRoot` mandatory from 2.0.0-rc.112 announced; section 4.1 qualifies the store-prefixed reads item; section 5 extends the secrets in the platform store. Deployed on the maintainers' platforms (2026-12-21). |
| 48 | 2026-12-22 | 2.0.0-rc.40 to 2.0.0-rc.111 | Adds 2.0.0-rc.111: no counted finding, counts unchanged (106); a declared change of the key root (hardening), platform secret and telemetry header writes refused during a change, new administration surface reviewed before release (the OpenID Connect signing keys as one sealed platform row rotated by the core, the options of the OAuth extension in the store), three OAuth and group-account features reviewed with no defect found, a dependency update (`parse5`); section 5 extends the secrets in the platform store (signing keys). Deployed on the maintainers' platforms (2026-12-22). |
| 49 | 2026-12-23 | 2.0.0-rc.40 to 2.0.0-rc.112 | Adds 2.0.0-rc.112: fixes from an implementer's review of relationship reach, of the token exchange of a shared access and of clients bound to one account, all released in 2.0.0-rc.111 (reach is off by default). Three rated Medium: a reach access left in place after its expiry made every later request for the same application fail; the accepting core set no limit on the live reach accesses of one relationship (now 32 by default, held under concurrent requests); a client bound to one account was bound by the first account that consented (binding is now an operator act, and a former account's refresh tokens stop working after an unbind). One rated Low to Medium: a session obtained by exchanging a shared access kept reading a stream moved out of that access (a stream move or a final stream deletion now ends these sessions, including an exchange under way). Three rated Low: a client assertion, and a DPoP proof, could be presented again during the clock tolerance after their expiry; reach turned off while a reach access was being created left that access in place until its expiry; a reach access was recreated at every request when the grant held narrower entries below a stream asked by name. Counts: unchanged (106): reported privately by an implementer, described and not counted. Also `auth.keyRoot` mandatory, the TOTP secrets moved to a key of their own (hardening), use-time limit of shared accesses (opt-in), `axios` update, `domutils` advisories accepted. Deployed on the maintainers' platforms (2026-12-23). |
| 50 | 2026-12-28 | 2.0.0-rc.40 to 2.0.0-rc.113 | Adds 2.0.0-rc.113: two counted findings (Medium: a server process that had never read the revoked OAuth clients accepted the tokens of a revoked or suspended client; Low: `bin/platform-config.js` wrote rows without their platform-trail record when run as another OS user), counts 108 (55 Medium, 16 Low); a start on the boot cache while the platform store does not answer (availability, not counted); access usage counters count each call of a batch once (they counted it twice); `--config` checked by the server and every `bin/` tool; configuration history masked at read; cluster credential warnings; section 3.3 updated. Deployed on the maintainers' platforms (2026-12-28). |
| 51 | 2026-12-30 | 2.0.0-rc.40 to 2.0.0-rc.114 | Adds 2.0.0-rc.114: no new counted finding, counts unchanged (108); the join by certificate request ships (the second step of the 2.0.0-rc.43 join bundle finding, removed from section 5); a supported rotation of the Let's Encrypt at-rest key; rqlite 10.11.1; Node.js 24.24.0 runtime update and node-forge 1.5.0 (not counted); `cmc.reachId` and the PostgreSQL stream filters, not findings; Deployed on the maintainers' platforms (2026-12-30). |
| 52 | 2027-01-01 | 2.0.0-rc.40 to 2.0.0-rc.115 | Adds 2.0.0-rc.115: one counted finding (Low: an access without read on a CMC scope could tell whether the account had a relationship with a given person on that scope (derived ids answered 403 or a duplicate-name refusal instead of not found)), counts 109 (17 Low); not counted: `ws` 8.23.4 (reachable denial of service, dependency update), `js-yaml`, the refusal of lone surrogates and NUL, the event deletion records retention, the `new-core` check, the ACME exposure tooling, content indexes; the 2.0.0-rc.43 join bundle finding's completion line reworded. Deployed on the maintainers' platforms (2027-01-01). |
