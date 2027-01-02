# Setup and administrators

A platform is administered by **administrators**: Pryv accounts of the platform that hold a **role**. This page
covers how a new platform gets its first administrator (the setup code and the built-in setup page), how
administrators authenticate (administrator sessions), how more administrators get a role (claim codes), what the
admin key still does, and the command-line tool `bin/admin.js`.

There are six roles: `owner` (every administration permission), `operator`, `support`, `auditor`, `app-reviewer`
and `viewer`; the permissions of each are `ROLE_PERMISSIONS` in `components/business/src/admin/roles.ts`. A grant
holds a role at a scope (`components/business/src/admin/scopes.ts`): `platform` (every core), `region:<id>`,
`zone:<id>` or `hosting:<id>` (the cores of that part of the `hostings` hierarchy) or `core:<id>`. A grant at a
scope other than `platform` gives its role's permissions minus the platform-only writes (`PLATFORM_ONLY_WRITES` in
`permissions.ts`); the OAuth client and publisher permissions come from `platform` and `region:<id>` grants only. A core can also give
grants of its own (`admin.localPolicy.localGrants`), refuse the replicated ones
(`admin.localPolicy.acceptReplicatedGrants: false`), or keep some permissions to its local grants
(`admin.localPolicy.requireLocalScope`). The permission names the server checks are in
`components/business/src/admin/permissions.ts`; every `/system` route and the permission it needs are in
`components/api-server/src/routes/system-permissions.ts` and the lists under `routes/systemRoutes/`.

## Setup state

The platform store holds `setup/state`: `pending` (the platform waits for its first administrator) or `ready`.

- **Fresh platform** (no account, no other core): the first core that boots writes `pending` (first writer wins,
  so one core of a platform does it) and mints the setup code.
- **Existing platform** upgraded to this release (it has accounts, or other cores): the first boot writes `ready`
  directly. No code is printed and every admin-key call behaves as before. Its first administrator comes from a
  claim code (below).
- A core that joins a platform later (`bin/master.js --bootstrap`) never mints a code: it reads the state.

While `pending`, registration is closed (`setup.registrationWhilePending: closed`, the default) except for the
first administrator's account, created through the setup session. **This changes the first boot of a fresh
install**: until setup is finished, `POST /users` answers 403.

**Automated installs** (CI rigs, images, infrastructure as code) that provision with the admin key and never open
the setup page finish setup without a first administrator: `node bin/admin.js setup finish`, or
`POST /system/setup/finish` with the admin key. Registration opens; the first administrator comes later from a
claim code. (Or set `setup.registrationWhilePending: open` to keep registration open meanwhile.)

## The setup code

- 130 random bits shown as 26 characters of Crockford base32 in groups (`XXXXX-XXXXX-XXXXX-XXXXX-XXXXXX`). Typing
  is lenient: case, dashes and spaces are ignored, `O` reads as `0`, `I` and `L` as `1`.
- Printed **once**, in one marked block of the boot log (stdout), with the addresses of the setup page; also written
  to `setup-code.txt` next to the configuration file (mode 0600, deleted once setup is done). `setup.printCode:
  false` leaves the block out (the file is still written when possible). The code is never logged otherwise.
- Only its SHA-256 is kept, in the platform store: a restart keeps a pending code valid but cannot show it again
  (the log says when it was issued and how to replace it).
- Valid `setup.codeTtlHours` (24). Redeeming it is limited to 10 tries per 15 minutes per core; past that the
  attempts answer 429 until the window ends, and the code stays valid (130 bits cannot be guessed at that rate).
- **Replace it**: `node bin/admin.js setup-code --new` on a core (shell access is the proof of being the operator;
  in a container `docker exec --user node <container> node bin/admin.js setup-code --new`), or `POST /system/admin/setup/code`
  with the admin key. The previous code stops working.
- **Choose it yourself** (images, CI, marketplace): `node bin/admin.js setup-code --hash` prints a new code and
  its SHA-256; put only the hash in `setup.codeHash` (env `pryv_setup__codeHash`, or `init --setup-code-hash=`).
  The first boot then accepts that code and prints none. A hash of your own code is the SHA-256 (hex) of its
  canonical form: the 26 characters, uppercase, no separator (`setup-code --hash <code>` computes it). Generate
  the code with `setup-code --hash`, never choose it: nothing checks the strength of a code you pick.

## The built-in setup page

`/system/setup/` on any core, on any host name and on the bare IP (`http://<ip>:3000/system/setup/`, or
`https://<ip>/system/setup/` with TLS), in both topologies. It needs no hosted site, no DNS, no certificate and no
outbound access: it is the way in when the portal cannot be reached yet (DNS or certificate not working, no access
to the portal's host). It answers 404 once setup is done.

Steps: enter the setup code; read the checks (configuration, public address, DNS delegation, certificates and
how they are issued, migrations, second factor, portal, admin key scope, cluster credentials, key root); sign in with an account of the platform
or create one; enable a TOTP second factor when administrators need one (`services.mfa` on and
`admin.session.requireMfa: true`), then sign in again with it; finish.

The page is three static files of the release (HTML, one script, one style sheet), no build, no external
resource. Every answer carries `content-security-policy: default-src 'none'; script-src 'self'; style-src 'self';
connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'` and `cache-control: no-store`.
The setup session and the account's token live in the page's memory only: reloading the page ends the session
(a new code is then needed); the page asks before it is left.

The page's registration asks for the basic fields only (username, email, password). A platform that requires
more (extra account fields in `custom.systemStreams`, an invitation token, a proved email with
`account.emailVerification.requireAtRegistration`) refuses it: create the account first with
`POST /system/create-user` (admin key) or the account app, then sign in with it on the page.

Signing in from the page uses the app id `pryv-setup-page`, which `auth.trustedApps` does not need to list: a
sign-in with that app id is accepted when it comes from the core's own origin (the request's own host, `core.url`
or `dnsLess.publicUrl`) and carries a valid setup session while setup is pending. Anywhere else the app id is
checked against `auth.trustedApps` as any other.

## Routes

| Route | Credential |
|---|---|
| `GET /system/setup/` (page, `setup.js`, `setup.css`) | none, while pending |
| `GET /system/setup/status` | none |
| `GET /system/setup/checks` | setup session or admin key |
| `POST /system/setup/session { code }` | none (rate limited); answers the setup session (2 h) |
| `POST /system/setup/first-admin { username, personalToken }` | setup session; the account gets `owner` |
| `POST /system/setup/finish` | setup session (needs an owner) or admin key (finishes without one; not break-glass) |
| `POST /system/admin/setup/code` | admin key or setup session |
| `POST /system/admin/session { username }` | the account's personal token (`Authorization`), on its home core |
| `GET`, `DELETE /system/admin/session` | administrator session |
| `POST /system/admin/session/renew { personalToken }`, `.../step-up` | administrator session, on its home core |
| `POST /system/admin/claim-codes { role, scope, ttlMinutes }` | admin key or `claimCodes:mint` (step-up); not the setup session (a code outlives it) |
| `POST /system/admin/roles/claim { username, code }` | the account's personal token, on its home core |
| `GET /system/admin/roles` | `roles:read` or admin key |
| `GET /system/admin/roles/:userId` | `roles:read` or admin key |
| `GET /system/admin/roles/by-username/:username` | `roles:read` or admin key (not break-glass); names the account's home core when asked elsewhere |
| `PUT /system/admin/roles/:userId` | `roles:grant` (step-up) or admin key (not break-glass), on the account's home core |
| `DELETE /system/admin/roles/:userId[?role=&scope=]` | `roles:grant` (step-up) or admin key |
| `GET /system/admin/cores` | `cores:read` or admin key |
| `POST /system/admin/users/erase { username, userId?, dryRun? }` | `users:erase` (`owner`; step-up; an administrator's account needs `roles:grant`) or admin key (not break-glass), on the account's home core |
| `GET /system/admin/portal/context` | any administrator subject |
| `GET /system/portal/settings` | none; answers `{ contract, spaces, modules: { disabled, order } }` from `portal.*` |
| `POST /system/admin/tokens { name, permissions, expiresInDays?, holderUserId? }` | administrator session, `adminTokens:write` (`owner` at scope `platform`; step-up); never the admin key |
| `GET /system/admin/tokens` | `adminTokens:read` (`owner`, `operator`, `auditor`) or admin key (break-glass too) |
| `DELETE /system/admin/tokens/:tokenId` | `adminTokens:write` (step-up) or admin key (break-glass too) |
| `GET /system/admin/users`, `GET /system/admin/managed-storage/accounts/:username` | as the other routes, and also a script token (`Authorization: AdminToken ...`, § Script tokens) |

A refused credential answers 404, as an unknown route does. A personal token is valid on its account's home core
only: elsewhere these routes answer an error naming the home core's URL. An app or shared access of an
administrator opens nothing: only a personal access from a sign-in of the account itself does. A delegate token of
the account (account delegation) is personal but is refused too (404), on every route above that takes a personal
token: the delegate acts on the account's data, never as its administrator. `GET /system/setup/status` answers
the state, whether a code is pending and the setup addresses, not when setup was done.

**No administration while delegated.** A delegate acts as the account's owner on its data, and can reach a sign-in
of it (it can change the account's email, then reset its password). So an account that has a delegate, as the
controlled side of a delegation relationship in any status (a pending request, an active or a stale relationship),
is not used for administration:

- with the account's own sign-in, `POST /system/admin/session`, `.../session/renew`, `.../session/step-up`,
  `POST /system/admin/roles/claim` and `POST /system/setup/first-admin` answer 400 `invalid-operation` with
  `data.id: account-has-delegate` (the message says to detach the delegates, or cancel the pending request, first;
  a wrong or delegate token still gets the uniform 404, so nothing is told to anyone but the account itself);
- `PUT /system/admin/roles/:userId` for such an account answers the same 400, nothing written;
- an account holding an active administrator grant cannot ask for a delegate
  (`POST /<username>/delegations/attach-request` answers 400 `invalid-operation`, `data.id:
  account-holds-admin-role`): its role is revoked first.

The relationship is read on the account's own core, which is where these routes run. An administrator session
opened before the account had a delegate stays valid until it expires (`admin.session.ttlMinutes`) but is not
renewed; `bin/admin.js sessions revoke` stops it at once. `bin/admin.js roles grant` (the operator's tool, run
on a core's shell) does not check delegation.

## Administrator sessions

1. The administrator signs in on the account's home core as in any Pryv app (password, then the second factor).
2. `POST /system/admin/session` with that personal token opens an **administrator session** (256 random bits,
   `admin.session.ttlMinutes`, 60). Only its SHA-256 is stored, in the platform store, so every core accepts it.
3. Calls carry `Authorization: AdminSession <token>`. Each core reads the account's role row locally and computes
   the permissions; deleting the role row, or `bin/admin.js sessions revoke`, stops the sessions (and the script
   tokens the account holds) at their next request on every core.
4. **Step-up**: granting or revoking roles, minting claim codes, deleting and erasing accounts need a second factor younger
   than `admin.session.stepUpMinutes` (5): `POST /system/admin/session/step-up` with the token of a fresh sign-in.
   A core accepts a second factor stamped up to 60 seconds in its future (clock difference with the home core).
5. A session opened before the account's role row was deleted stays refused if the account gets a role again.

A **mail template that carries a one-time secret** (password reset, address verification, welcome, registration
code, account transfer invitation, or any template that prints such a variable) is written or removed with
`config:security` (`owner`, at scope platform) and a recent second factor besides `mail:write`: the route
answers 403 `forbidden` with `data.permission` or `data.stepUp`. An `operator` keeps the other notices. `GET
/system/admin/mail/templates` says which are `sensitive`; `PUT` with `validateOnly: true` checks a template
without storing it. See INSTALL.md, "Templates that carry a one-time secret".

With `services.mfa` on and `admin.session.requireMfa: true` (the default), the sign-in behind the personal token
must have passed its second factor: the home core records, at `mfa.verify`, the account's latest second-factor
sign-in in its local memory (one entry per account, lost at a restart: the administrator then signs in again).

**Origin rule.** A call to `/system/*` that carries an `Origin` and is not authenticated by the admin key is
accepted only from the core's own origin, the portal's origin (from `portal.site` and the topology, or
`portal.url`) or one listed
in `portal.cors.allowedOrigins`, and gets CORS headers for that origin only. Admin-key calls and calls without
`Origin` keep the API-wide behaviour.

**dnsLess and other hosted sites.** In dnsLess every hosted site is served on the API's origin, the portal's
too, and the portal keeps the administrator session in that origin's `sessionStorage`: a page of another hosted
site can read it. Host there only sites you would trust with an administrator session, or use the DNS topology,
where each site has its own origin. `bin/check-config.js` warns when the portal shares its origin this way.

## Script tokens

A script token is a read-only administrator credential for a script (a mailer, a reporting job, a disaster-recovery
box) that runs where no one signs in: `Authorization: AdminToken pryv-adm-<43 characters>`. **Off by default**: a
core takes one only when its own configuration file sets `admin.scriptTokens.accept: true` (set it on every core a
script calls); elsewhere every token is refused, and so is a mint.

- **What it reaches.** Two reads, nothing else: `GET /system/admin/users` (the accounts of the core that answers,
  with their emails: on a multi-core platform the script calls each core) and
  `GET /system/admin/managed-storage/accounts/:username` (an account's managed-store status). Both lists are closed
  in code: the permissions a token may carry (`users:read`, `managedStorage:read`) and the routes that take one;
  no configuration widens them. A token never reaches a write, a step-up act, a route that mints a credential
  (claim codes, roles, the managed store's root access) or the token routes themselves. Over HTTP the managed store's
  root stays an administrator session with a recent second factor; from a script, use
  `node bin/admin.js managed-storage root create <username> --json` on the account's core.
- **Its holder.** A token hangs off an account that holds an administrator role: the minting owner itself, or a
  service identity (an ordinary account, say `ops-mailer`, granted `auditor` at `core:<id>`). On each core a token
  gives the permissions listed on it that its holder's grants give there, now, under that core's
  `admin.localPolicy` (a grant scoped to another core gives nothing; `acceptReplicatedGrants: false` leaves only
  this core's `localGrants`; `requireLocalScope: [users:read]` keeps the list for local grants). It never exceeds a
  role, a scope or a local policy.
- **Mint.** `POST /system/admin/tokens { name, permissions, expiresInDays?, holderUserId? }` from a platform owner's
  administrator session with a recent second factor (never the admin key, under either scope). `name`: 1 to 64 of
  `A-Z a-z 0-9 . _ -` and space. `expiresInDays`: 1 to this core's `admin.scriptTokens.maxTtlDays` (default 90, the
  cap). `holderUserId`: the holder's account id (default the caller), which must hold an active grant now. At most
  100 live tokens on the platform. The answer `{ token: { id, name, holder, permissions, createdAt, expiresAt,
  createdBy, createdOn, revokedAt, revokedBy }, secret }` is not cached; the secret is shown once: only its SHA-256
  is stored (`admin-token/<sha256>` in the platform store), never in a log or an audit record. Refusals: 400
  `invalid-parameters-format` (name, days, an unknown parameter, a permission outside the list, with the allowed
  names in `data.allowed`), 400 `invalid-operation` with `data.id` `script-tokens-off`, `holder-without-role`,
  `holder-recently-revoked` (the holder's sessions were revoked under a minute ago: such a token would be refused,
  mint it a minute later) or `token-limit-reached`, 403 with `data.stepUp: true`, 404 for a caller without
  `adminTokens:write`.
- **List.** `GET /system/admin/tokens` (`adminTokens:read`, or the admin key, break-glass too) answers every token
  with two readings. `state` is the row's, the same on every core: `active` (neither expired nor revoked, its holder
  holds a grant), `expired`, `revoked`, `holder-without-role` (no active grant, or its sessions were revoked with
  `sessions revoke` after the mint while it keeps its role). `here: { usable, reason, permissions }` says whether
  the core that answers takes it now, as its gate judges it, and with which permissions; `reason`: `core-policy`
  (this core takes no token), `revoked`, `expired`, `holder`, `ttl-cap` (its lifetime exceeds this core's cap) or
  `no-permission` (its holder's grants give none of its permissions here). To know where a token works, read the
  list on each core. The id is the first 16 hex characters of the hash. The list is a read: it deletes nothing.
  `node bin/admin.js tokens list [--json]` on a shell.
- **Revoke.** `DELETE /system/admin/tokens/:tokenId` (`adminTokens:write` with a recent second factor, or the admin
  key, break-glass too: the incident path never needs a sign-in), idempotent (a revoked token answers 200 as it
  is); `node bin/admin.js tokens revoke <tokenId>` on a shell. A token also ends when its holder's role row is
  deleted or its last grant expires or is revoked, with `bin/admin.js sessions revoke <holder>` (a token minted
  until then, and up to 60 seconds after for a minting core whose clock is ahead, stays refused, also once the
  holder gets a role again), and when the holder's account is erased. The mint and the revocation delete the rows
  expired or revoked for more than 30 days.
- **Rotation.** No rotation in place: mint a second token with the same name and permissions, deploy it, revoke
  the first (two live tokens may share a name; their ids differ).
- **Lifetime.** Always expiring. A core refuses a token whose lifetime (`expiresAt - createdAt`) exceeds its own
  `admin.scriptTokens.maxTtlDays`, whatever core minted it.
- **Refusals at use.** Always 404, whatever the reason: a route that takes no token, a permission the token does
  not hold here, a holder without a grant, a core that takes none, expired, revoked, over this core's cap, a
  request with an `Origin` header (a browser's cross-origin call: no CORS header is sent; no browser holds a token
  as an ambient credential), setup not finished. A known token refused this way is recorded (below), at most once
  a minute per token and reason in each API process, also on a core that takes no token; a value that names no
  token is a log line only. Every refusal keeps its log line.
- **Break-glass.** `auth.adminAccessKeyScope` does not change what a token reaches. Under break-glass the admin key
  keeps the list and the revocation of tokens, never the mint.
- **Lockdown.** Token reads are reads: a lockdown never refuses them, and the `adminTokens` capability (the portal's
  gate for the list, the mint and the revocation) cannot be locked, so that a copied profile never blocks a
  revocation. A core that wants no token says so with `admin.scriptTokens.accept: false`.
- **Treat the secret as a production credential**: one token per script, the shortest expiry that works, kept in
  the script host's secret store. `users:read` answers emails (personal data): the token's holder and the script
  fall under the operator's access records. A restore of the platform store older than a revocation brings the
  token back until its expiry: after such a restore, review `tokens list`.

## Claim codes and roles

A claim code gives a role to whoever holds it and signs in: same format as the setup code, role and scope fixed
when it is minted, valid 15 minutes by default (24 hours at most), single use (of two concurrent claims exactly
one wins). Mint one with `node bin/admin.js claim-code --role owner`, `POST /system/admin/claim-codes` (admin key),
or as an owner in the portal; the person claims it with `POST /system/admin/roles/claim` while signed in on the
account's home core. The grant records `via: claim-code` and who minted it.

Roles are stored in the platform store under `admin-role/<userId>` (the account id, never a username or an email;
no credential in it). `PUT /system/admin/roles/:userId` grants a role to an account of the core that answers it:
an id that is no account of that core answers 404 `unknown-resource` and nothing is written. An account id is
known on its home core only, so on a multi-core platform the grant is sent to the account's home core
(`GET /system/admin/roles/by-username/:username` names it when asked elsewhere); the administrator session is
accepted there too. `bin/admin.js roles grant` takes the same rule: a username or an id of an account of its core,
anything else is refused (a stray row is still revoked with `roles revoke`). An account with a delegate is granted
no role (see § Routes). **The last lasting owner grant** (`owner` at scope `platform`, without expiry) cannot be
revoked nor replaced by an expiring one: the route answers 400 `invalid-operation` with `data.id: last-owner`;
`bin/admin.js roles revoke --force` does it anyway, after which the platform is administered with the admin key and
a claim code. Role rows are updated with a compare-and-set, and two revocations racing to remove the last two
owners both fail rather than both succeed.

Deleting an account deletes its role row (its administrator sessions stop). The holder of the last lasting owner
grant cannot delete that account with its own token (400 `invalid-operation`, `data.id: last-owner`); an admin-key
deletion goes through, logged.

## Erasing an account from an administrator session

`POST /system/admin/users/erase { username, userId?, dryRun? }` erases an account for good (GDPR Art. 17 handled by the
operator): its data, attachments, series, its own audit trail (unless `audit.onUserDelete: keep`), its platform
rows, its relationships with other accounts (delegations, consent grants, apps), then the erasure ledger row. It is
the same erasure as `DELETE /users/:username` with the admin key: same steps in the same order, resumed by the core
when it stops midway, every step outside the database time limits of request handling.

| | `DELETE /system/users/:username?onlyReg=true` | `POST /system/admin/users/erase` | `DELETE /users/:username` (admin key) |
|---|---|---|---|
| Permission | `users:delete` (`support`, `owner`) | `users:erase` (`owner` only) | admin key, full scope |
| Second factor | recent (step-up), checked by the gate | recent (step-up), checked by the method | none |
| What goes | the account's unique and indexed platform rows only: the account stays hosted and usable | everything (see above), ledger row with trigger `admin` | everything, ledger row with trigger `admin` |
| Core | the core holding the account | the account's home core only (elsewhere 400 with `data.homeCoreUrl`) | the core holding the account |
| Deletion guards (last owner, a controlled account left without a way in) | not run | run strict: any objection refuses, also for the admin key; a guard that fails, or that cannot decide (a controlled account's core that does not answer), refuses too; no override | logged, the erasure goes on |
| The account of an administrator (an active role grant) | its platform rows only | only by a subject holding `roles:grant` (a platform owner) or the admin key; the erasure revokes its roles | erased, its roles revoked |
| `auth.adminAccessKeyScope: break-glass` | key refused | key refused, a session still erases | key refused |
| `admin.lockdown` capability `users` not editable | refused | refused (403 `admin-lockdown-capability`), key included | refused |
| `user-account.delete` without `adminToken` | not read | refused (403, `data.setting: user-account.delete`) | refused |

- `username` in the body, never in the path: no request log or proxy log holds it.
- `dryRun: true` runs every check (second factor, home core, the account exists, an administrator's account, an
  erasure of it already in progress, the deletion guards) and erases nothing. Both answer `{ erasure: { userId,
  username, dryRun, roleGrants } }`: the account's id and canonical name (a former name or an alias resolves to
  it) and its active role grants (`[{ role, scope }]`); a done erasure adds `userDeletion: { username }`.
- `userId`: send back the id the dry run answered. When the name resolves to another account by then (erased and
  registered again, or a former name), the erasure is refused (400 `invalid-operation`, `data.id: account-changed`).
- Refusals:
  - 403 `forbidden` with `data.stepUp: true`: no recent second factor (`POST /system/admin/session/step-up`, then
    repeat). 403 `forbidden` with `data.setting: user-account.delete`: administrator deletion is switched off on
    this core.
  - 400 `invalid-operation` with `data.homeCoreUrl`: another core hosts the account, send it there.
  - 404 `unknown-resource`: no such account on this core.
  - 400 `invalid-operation` with `data.id: administrator-account`: the account holds a role and the caller cannot
    revoke roles (an owner scoped to a core, or a local owner grant). A platform owner erases it, or revokes its
    roles first.
  - 400 `invalid-operation` with the guard's `data` and `guard`. How to lift each objection (there is no override
    on this route): `id: last-owner`, grant `owner` at scope `platform` to another account first;
    `controlledAccountsWithoutEmail`, set an email on those accounts (or erase them first); `unavailable: true`
    (a guard failed, or the core of a controlled account did not answer, `uncheckedRelationships`), try again
    later. With the admin key in full scope, `DELETE /users/:username` still erases despite an objection, logged.
  - 400 `invalid-operation`: an erasure of the account is already running (also on a dry run).
  - 400 `invalid-parameters-format`: a missing name, a malformed `userId` or `dryRun`, an unknown parameter.
  - 500: the account's previews directory exists but cannot be written (fix the permissions), or a step failed
    midway: the erasure is recorded as unfinished and the core completes it (its sweep resumes erasures stopped
    for 15 minutes); repeating the request before that answers "already running".
  - A caller without `users:erase` gets 404, as on every administration route.
- `users:erase` is not a platform-only write: an `owner` grant scoped to a core, or a local `owner` grant of that
  core (`admin.localPolicy.localGrants`), gives it on that core, for the accounts that hold no role. A core keeps it
  from replicated grants with `admin.localPolicy.requireLocalScope: [users:erase]`.
- Audit: each call, done or refused by the route's method, is recorded in the platform trail with the administrator,
  the account's id and the keyed hash of its name (never the name), `dryRun` and, once done, the role grants it
  revoked (`result.rolesRevoked`). A done erasure is also recorded in the acting administrator's own trail when that
  account is on this core. The erased account's own trail gets the deletion record only where it outlives the
  account (`audit.onUserDelete: keep`). The gate's refusals (404) and the lockdown's (403) come before the method
  and are not recorded, as on every administration route. A record that cannot be written after a done erasure is
  counted as lost by the audit (`GET /system/audit-status`); the erasure ledger row remains its proof.
- Two owners erased at the same moment (each other, or each its own account) may both pass the last-owner check:
  the platform is then left without a lasting owner. Recover with the admin key and a claim code
  (`bin/admin.js claim-code --role owner`).

## The admin key: `auth.adminAccessKeyScope`

- `full` (default, unchanged behaviour): the admin key authenticates every route that takes it.
- `break-glass`: on `/system`, the admin key reaches only the routes marked `breakGlass` in the route table
  (`system-permissions.ts`); a `/system` path the table does not list is refused too. These are:
  - calls between cores: `POST /system/ext-id/holds`, `POST /system/delegation/invite`,
    `POST /system/delegation/create-account` (with `cluster.peerAuth: signed-only` the signed call only, the key is
    refused there too);
  - the setup code and checks: `GET /system/setup/checks`, `POST /system/admin/setup/code` (not
    `POST /system/setup/finish`: under break-glass it takes the setup session only; `bin/admin.js setup finish` on a
    shell);
  - claim codes and roles: `POST /system/admin/claim-codes`, `GET /system/admin/roles`,
    `GET /system/admin/roles/:userId`, `DELETE /system/admin/roles/:userId`;
  - script tokens: `GET /system/admin/tokens`, `DELETE /system/admin/tokens/:tokenId` (never the mint);
  - the cores list `GET /system/admin/cores` and the portal context `GET /system/admin/portal/context`;
  - status: `GET /system/event-types-status`, `/system/migrations-status`, `/system/audit-status`,
    `/system/check-platform-integrity`.

  Everything else under `/system` needs an administrator session, among them the account list
  (`GET /system/admin/users`), account creation and erasure, role grants (`PUT /system/admin/roles/:userId`), the
  managed store routes, mail templates and the platform configuration. A session comes from an account's own
  sign-in. For a script there are two paths: over HTTP, a **script token** (§ Script tokens: off until a core's
  file sets `admin.scriptTokens.accept: true`; read-only, it reaches the account list and an account's
  managed-store status, nothing else), the same under `full` and `break-glass`; on a core's shell, the tools that
  need neither the key nor a session, for the acts too: `bin/erasures.js --replay`,
  `bin/admin.js managed-storage ...` (`--json` for scripts), `bin/admin.js roles grant`, `bin/admin.js users list`
  (the account list with its fields), `bin/mail.js`, `bin/platform-config.js`.

  Outside `/system` the key no longer deletes accounts (`DELETE /users/:username`: the account's own token still
  can, when `user-account.delete` allows it) nor reaches `/reg/records` (use `bin/dns-records.js`) and the
  `/reg/admin/*` routes. The previews cache clean-up keeps the key (an operations route of the previews server).
  Everything else needs an administrator session. A refused admin-key call answers 404.

The key is still required (`bin/check-config.js` and the boot refuse a core without it) and stays the way back in
when no administrator can sign in, so keep it. It is no longer the root of any derived key: since `auth.keyRoot`
(required from 2.0.0-rc.112) the keys of stored tokens, TOTP secrets and the erasure ledger derive from the key
root, so the admin key can be rotated at any time (INSTALL.md, "The key root", and "Rotating the admin key" in
`SINGLE-TO-MULTIPLE.md`).

## `bin/admin.js`

Runs on a core's shell and talks to the platform store directly, so it works while the API is down.

```
node bin/admin.js setup-code                  setup state and the pending code's times
node bin/admin.js setup-code --new            replace the setup code (printed once)
node bin/admin.js setup-code --hash [<code>]  a code and its SHA-256 for setup.codeHash (no store access)
node bin/admin.js setup finish                setup done without a first administrator (automated installs)
node bin/admin.js claim-code [--role owner] [--scope platform] [--ttl 15m]
node bin/admin.js roles list
node bin/admin.js roles grant <userId|username> --role <r> --scope <s> [--expires <when>] [--force]
node bin/admin.js roles revoke <userId|username> [--role <r>] [--scope <s>] [--force]
node bin/admin.js sessions revoke <userId|username>
node bin/admin.js tokens list [--json]
node bin/admin.js tokens revoke <tokenId>
node bin/admin.js accesses revoke <username> <accessId> [--unused-since <when>] [--dry-run]
node bin/admin.js audit tail [--method <id>] [--account <userId> | --username <name|->] [--since <when>] [--limit <n>]
node bin/admin.js audit export --out <file> [--since <when>] [--until <when>]
node bin/admin.js audit prune --before <when> --dry-run | --yes
node bin/admin.js audit prune-users (--before <when> | --days <n>) [--user <id>]... [--max-minutes <n>] [--json] --dry-run | --yes
node bin/admin.js cmc audit-peers [--username <name>] [--offline] [--json] [--max-hosts <n>]
node bin/admin.js delegation audit-delegates [--username <name>] [--apply] [--offline] [--json]
node bin/admin.js managed-storage status <username> [--json]
node bin/admin.js managed-storage root create <username> [--json]
node bin/admin.js managed-storage root delete <username>
node bin/admin.js limits report [--account <userId|username>] [--assume <limit>=<value>]... [--json]
node bin/admin.js users list [--fields <name>,...] [--json | --csv]
```

`node bin/admin.js --help` describes each command. `--config <file>` layers a host-config file as for
`bin/master.js`. A username is looked up on the core the tool runs on; give the user id for an account of another
core (`roles revoke`, `sessions revoke`). `roles grant` takes an account of the core it runs on only (an account of
another core is granted on its home core); replacing the last lasting owner grant by an expiring one needs
`--force`. `sessions revoke` also ends the script tokens the account holds, minted until then. `tokens list` and
`tokens revoke` are the shell side of § Script tokens (there is no shell mint: a shell already has the tools a token
would call); a revocation is recorded in the platform trail (`admin.cli.token.revoked`). `cmc audit-peers` and
`delegation audit-delegates` are described below; `managed-storage` in [docs/managed-storage.md](managed-storage.md)
(`--json` on `status` and `root create`: one JSON object on stdout and nothing else, for scripts); `limits report` is read-only (what each account of this core holds
against its quotas and size limits). In a container, run the tool as the server's user (`docker exec --user node
<container> node bin/admin.js ...`): an act whose platform-trail record this process cannot write is refused.

`users list` prints the accounts this core holds, by username, with the fields `GET /system/admin/users` answers
(the same listing): for the operator's scripts (an erasure replay, a mailing to the account holders) on a platform
where `auth.adminAccessKeyScope: break-glass` keeps the admin key off that route. It lists this core's accounts only:
on a multi-core platform run it on each core (each entry then names the core the platform maps the account to,
`core`). The values are the account holders' own text (an email, a custom field), so the two forms meant to be read
by a person are made safe to read:
- text: one line per account, the fields separated by a tab (by default `username`, `id`, `email`, `language`); an
  absent value is an empty field, a value that is not text (`storageUsed`) is shown as JSON; the control characters
  (C0 and C1), the line and paragraph separators and the bidirectional overrides and isolates show as `?`;
- `--csv`: a header line, then one line per account, lines ending with LF; a value with a comma, a quote or a line
  break is between double quotes; the control characters other than tab, CR and LF and the characters above show
  as `?`; a value a spreadsheet would read as a formula (its first character `=`, `+`, `-`, `@`, a tab or a CR) is
  prefixed with `'`, so a phone number `+41...` reads `'+41...` there;
- `--json`: the route's answer `{ total, users }`, the values as stored, with every field or those of `--fields`:
  the form for scripts.

`--fields` takes `username`, `id`, `email`, `language`, the account fields the platform shows (its custom fields,
`storageUsed`, ...) and `core` on a multi-core platform; any other name is refused (exit 2). It reads only, one
account record after the other (and its core on a multi-core platform), as the route does without paging. Where the
platform trail is kept, each run is recorded there (`admin.cli.users.listed`: the fields, the format and the number
of accounts, never a name nor an email) before anything is printed, so run it as the server's user: a run whose
record cannot be written prints nothing and exits 1. The output holds the accounts' emails: keep it out of shared
logs.

`accesses revoke` deletes one access of an account of the core it runs on, without the owner's token, as
`accesses.delete` deletes it: the accesses it created go with it (listed in the output), and the deletion is
recorded in the account's audit trail (`accesses.deleted`, source `operator-cli`, cause `operator-revoked`) and in
the platform trail (`admin.cli.access.revoked`). A personal access (a sign-in session: it ends at sign-out), a
platform access of the managed store (`managed-storage root delete`), an access of the account-delegation plugin and
a consent relationship access (`accesses.delete` tells its counterparty) are refused, and so is a composite id
`<id>:<serial>` that is not the access's current version. `--unused-since <when>` refuses when the access, or one
going with it, was used after `<when>`, or was never used and created after `<when>` (as for `audit tail`: a
date-time without its zone is refused). It reads the access's last use, which counts the API calls made while
access tracking is on: it is refused on a platform where `accessTracking.isActive` is not true (the platform
store's value where it holds one), and high-frequency series reads and writes and image previews are not counted,
so a token used only for those reads as never used. `--dry-run` prints the access and the ones that would go with
it, with what each is for (a consent role, a delegation kind, `oauth-grant`, `oauth-session`), and whether the
deletion would be recorded; it writes nothing. The output says whether the account's audit trail holds the record
(not when `audit.active` is not true, or when `audit.storage.filter` does not keep `accesses.deleted`; a record
that could not be written exits 1) and whether a running core of this host was told: then the token is refused at
once; else it may be accepted until its access cache expires (`caching.accessMaxAgeSeconds`, 60 seconds by
default, at most 300). A deletion that fails once the access is gone is recorded with `partial` and exits 1; any
access deleted that was not in the plan (created meanwhile) is printed and recorded (`unplanned`).

## Configuration

| Key | Category | Default | Meaning |
|---|---|---|---|
| `portal.site` | platform-wide | `null` | the hosted site that is the portal (the wizard writes `admin`) |
| `portal.url` | platform-wide | `null` | address of a portal hosted outside the platform (instead of `portal.site`) |
| `portal.cors.allowedOrigins` | platform-wide | `[]` | origins of a portal hosted outside the platform |
| `portal.spaces` | platform-wide | `[admin, developer]` | the portal spaces offered |
| `portal.modules.disabled` | platform-wide | `[]` | portal module ids switched off |
| `portal.modules.order` | platform-wide | `[]` | portal module ids listed first, in this order |
| `portal.customCapabilities` | platform-wide | `[]` | the platform's own capability names (`x-<name>`) |
| `setup.codeTtlHours` | platform-wide | `24` | lifetime of a setup code |
| `setup.codeHash` | bootstrap | `null` | SHA-256 of a setup code chosen by the deployer |
| `setup.printCode` | per-core | `true` | print the setup code block at boot |
| `setup.registrationWhilePending` | platform-wide | `closed` | `closed` or `open` |
| `auth.adminAccessKeyScope` | platform-wide | `full` | `full` or `break-glass` |
| `admin.session.ttlMinutes` | platform-wide | `60` | administrator session lifetime |
| `admin.session.stepUpMinutes` | platform-wide | `5` | how recent the second factor must be for a sensitive act |
| `admin.session.requireMfa` | platform-wide | `true` | administrators need MFA whenever `services.mfa` is on |
| `admin.scriptTokens.accept` | per-core (files only) | `false` | this core takes script tokens, and mints them |
| `admin.scriptTokens.maxTtlDays` | per-core (files only) | `90` | the longest lifetime of a script token this core takes, 1 to 366 |

`bin/check-config.js` and the boot check these keys (`portal.site` must name a configured hosted site, and is not set
together with `portal.url`). The `admin.scriptTokens.*` keys are read from each core's own files only: the platform
store holds no such key, so no replicated row can open a core to script tokens. The `portal.*` keys can also be held in the platform store (INSTALL.md, Platform-wide
settings held in the platform store); `portal.site`, `portal.url` and `portal.cors.allowedOrigins` are then the
owner's to write (`config:security`, with a recent second factor), the others `config:write`. A stored value a core
cannot apply leaves that core's own one, and a change that would shut out the origin of the administrator making it is
refused (`would-lock-out`). Service info (`/service/info`, `/reg/service/info`) carries `portal: { contract, url }`
when either gives the portal an address.

`admin.lockdown` (per core, see INSTALL.md, Lockdown) refuses writes for sessions and the admin key alike: 403
`admin-lockdown-capability` (`data.capability`) for a capability that is not editable, 403 `admin-lockdown-key`
(`data.key`) for a read-only platform configuration key, 403 `admin-lockdown-permission` (`data.permission`) for the
acts of a refused permission (`dns:zone`: the bare domain's `@` row written or deleted, a static entry of the files
moved to the store; with the admin key, also a new record under a name the platform answers itself;
`cores:availability`: a core opened or closed to new accounts), and 500
`admin-lockdown-invalid` while the block is invalid. The portal reads `portalContext.lockdown` to hide or disable
what is refused.

The portal signs in with the app id `pryv-platform-portal`: `auth.trustedApps` must accept it from the portal's
origin. The install wizard adds `pryv-platform-portal@<portal origin>` when it writes a `portal.site` entry; with
`portal.url`, add `pryv-platform-portal@<origin of portal.url>` yourself, or the portal's sign-in is refused.
`bin/check-config.js` warns when `portal.url` or an origin of `portal.cors.allowedOrigins` uses `http:` on another
host than a loopback address.

## Audit

Each act (setup session, first administrator, finish, code replacement, session start, renewal, step-up and end,
claim code minted, role claimed or revoked) is recorded with the audit's "without a user" path (the kind of
subject, the administrator's id and a short session id; never a code or a token), and in the acting
administrator's own trail when the account is on the core. Reads of these (setup state,
roles, sessions) are not audited; the account list (`GET /system/admin/users`) is.

Script tokens: the mint and the revocation are recorded (`system.adminTokens.create`, `system.adminTokens.delete`:
the token id, its holder, its name, permissions and expiry; never the secret nor its hash), and in the holder's own
trail when it is on the core (`admin.token.created`, `admin.token.revoked`); the list is a read, not recorded. Every
use is recorded by the method of the route it calls (both routes a token reaches are recorded), with
`subject: { via: 'admin-token', userId: <holder>, tokenId, tokenName, role, scope }` (audit access `admin-token`),
and in the holder's own trail as `admin.act` with the token id. A known token the gate refuses is recorded as
`admin.token.refused`, with `target: { tokenId, methodId }` and `result: { status: 404, reason }` (`reason`: `route`,
`permission`, `holder`, `core-policy`, `expired`, `revoked`, `ttl-cap`, `origin`, `setup-pending`), at most once a
minute per token and reason in each API process: the next record of the pair carries `result.suppressed`, the
refusals left out since the previous one (their log lines stay); a value that names no token is a log line only. `GET /system/admin/audit?subject=admin-token` lists the acts of every token,
`subject=<holder id>` those of one holder. An audit filter that lists method ids one by one adds these ids to keep
them.

Each `bin/admin.js` act
(code replaced, setup finished, claim code minted, role granted or revoked, sessions revoked, a managed store root
access created or deleted, the platform trail exported or pruned, the consent counterparties audited, an access
revoked, the accounts listed, a script token revoked) writes one line, never a code, to the tool's log and,
when `audit.syslog.active`, to the audit syslog channel (notice level): the act, the role and scope, the target
account id, the operating-system user and the core id; and one record in the core's platform trail
(`admin.cli.*`, subject `cli` with the operating-system user; a removal by `audit prune` is recorded as
`admin.platformTrail.pruned` with `trigger: 'cli'`, a run of `audit prune-users` as `admin.accountTrails.pruned`,
each cut also in the account's own trail as `account.auditPruned`). An act whose record this process cannot write
there is refused before it is done. Other tools of a core's shell record their acts in the same trail, among them
`bin/certificates.js drop` (`admin.cli.certificates.delete`: the certificate and ACME account rows removed, never a
key) and `bin/certificates.js retire` (`admin.cli.certificates.revoke`: the former certificates revoked at the CA,
their serials, names and outcomes; `admin.cli.certificates.deactivate`: the ACME accounts deactivated, their URLs and
outcomes; never a key).

The platform trail of a core is kept until the operator sets `audit.platformTrail.retentionDays` (per core, in the
configuration files only; null by default, else 30 to 36500 days). With a retention, the pass that follows the
account auto-deletion sweep removes, once a day, the records older than that, oldest first, after writing the
record of the removal in the trail (`admin.platformTrail.pruned`); a removal whose record cannot be written is not
done. `bin/admin.js audit export` writes the trail (or a time range of it) as JSON Lines with a manifest holding
its SHA-256, and records the export in the trail (`admin.cli.trail.exported`): export what must be kept before the
retention removes it. With `audit.platformTrail.pruneOnlyExported: true` (per core, files only, false by default) no
removal goes past what the recorded exports cover, and with no export nothing is removed. `bin/admin.js audit prune
--before <when>` removes by hand under the same rules (never past the retention, or 30 days ago when there is none;
the record first; never while the daily pass runs); `--dry-run` shows what would go (INSTALL.md, "Platform trail:
retention and export").

The accounts' own trails are kept too until the operator sets `audit.accountTrails.retentionDays` (per core, in the
configuration files only; null by default, else 30 to 36500 days; the kept trails of erased accounts included). With
a retention, the pass that follows the platform trail's cuts, once a day, each account trail down to the retention,
after writing the record of the cut in that trail (`account.auditPruned`, read by the account holder like the rest
of the trail); a cut whose record cannot be written is not done, and a trail whose chained records were removed by
other means is never cut. `bin/admin.js audit prune-users` removes by hand under the same rules (a first backlog, or
some accounts with `--user`); `--dry-run` shows what would go at most (INSTALL.md, "Account trails: retention").

Every stored audit record, of the accounts' trails and of the platform trail, is linked to the one before it by a
hash (`audit.chain.active`, on by default), with optional signed checkpoints and an optional copy of them kept
outside the store; `node bin/audit-chain.js verify` checks a copy of the store offline. What it proves and what it
does not, the keys, the anchor, the auditor's runbook, the findings, and what a prune and a restore do to the chain:
[docs/audit-chain.md](audit-chain.md).

## Consent counterparties: `bin/admin.js cmc audit-peers`

`node bin/admin.js cmc audit-peers [--username <name>] [--offline] [--json] [--max-hosts <n>]` lists the consent
relationships of this core's accounts whose counterparty does not verify against the host it names (the check every
new handshake goes through; a relationship recorded before that check existed was never verified) and those whose
host `cmc.allowedPeerHosts` excludes, with the peer hosts and their relationship counts (what to copy into that list).
A relationship recorded before that check without any endpoint (`unpaired`, `before-check`) was never verified and
cannot be: these are listed apart, to review (is the counterparty known to the account's owner?), and are not findings.
It changes nothing and reads no token. The only calls are service-information reads of the peers' platforms (the
limits of a handshake; at most `--max-hosts` of them, 100 by default; a host that fails is tried once; none that the
list excludes; `--offline`: none). Exit 0: nothing found; 3: findings (`not-allowed`, `unverified`); 4: no finding,
but incomplete (`unreachable`, `not-checked`); 1: failed. A platform that changed its `api` template shows as
`unverified (endpoint-mismatch)`: review before revoking. Run it on each core, with the server's OS user; the output
names accounts and whom they relate to, keep it out of shared logs. Each run is recorded in the platform trail
(`admin.cli.cmc.peersAudited`: counts, and the account id with `--username`).

## Delegation relationships: `bin/admin.js delegation audit-delegates`

`node bin/admin.js delegation audit-delegates [--username <name>] [--apply] [--offline] [--json]` lists the active
delegation relationships of this core's accounts (as controlled accounts) whose delegate account no longer holds them:
deleted, or its name registered again by another account. The delegate's side is asked through the relationship's own
notify credential (`delegate-side/status`), which only the account the relationship was opened with holds; on this
core it is read directly. Each relationship gets a verdict: `ok` (the delegate holds it), `gone`, or `unknown` (its
core is unreachable, runs an older release, or `--offline`). Without `--apply` nothing changes. With `--apply`, a
`gone` relationship has its credentials on the controlled account retired (the delegate token and its session, the
control access, what the delegate granted except consent grants) and stays listed `stale` for its owner, who reviews
the consent grants at detach; an `ok` one gets the delegate's account id recorded when it lacked it; an `unknown` one
is not touched. After retiring credentials, `--apply` tells the running core through the pub/sub broker, as `accesses
revoke` does; when it cannot (the line `Running core: not told` says why), restart the core's API to stop the retired
tokens at once. Run the report on each core once every core is upgraded, read it, then run it with `--apply`. Exit 0:
no delegate gone; 3: a delegate gone; 4: none gone but some undecided; 1: failed. The output names accounts: keep it
out of shared logs. Each run is recorded in the platform trail (`admin.cli.delegation.delegatesAudited`: counts, and
the account id with `--username`).

A full run makes one bounded call (3 s at most) to the delegate's core for each relationship across cores: on a large
core, run it with `--offline` first to see the relationships of this core alone. A relationship that stays `unknown`
for good (`no-notify-endpoint`: a cross-core relationship whose record holds no notify endpoint of the delegate) is
ended only by its owner's detach.

The same check runs at every delegate token issue and, after answering, when an account lists its delegates (at most
10 relationships a call, each at most once a day, an undecided one at most once an hour); a delegate found gone is
retired the same way. The end of a relationship that the deletion of an account sends to another core (a release, an
invite refusal, a detach notice) is retried from the core's deletion outbox for 30 hours when it does not get through:
the retry loop (`cmc.retryLoop.enabled`, on by default) carries these notices too; with it off they are sent once and
not queued.

A core that refuses every relationship credential (its token protection key lost, or restored from a backup older
than its relationships) is read by the other cores as "the delegate no longer holds it": they retire the
relationships whose delegate lives there at the next token issue or list check, and this cannot be undone. After
restoring such a core, and before the other cores' accounts reach it again, run `audit-delegates` without `--apply` on
the other cores: `credential-refused` rows show the relationships at stake.

## Moving the platform store between engines

`bin/migrate-platform.js` copies every row, the setup state, the role rows and the live codes and sessions
included. Codes and sessions are stored by their SHA-256 only, so no secret moves; a pending setup code, a claim
code or an administrator session stays valid on the new engine until it expires.
