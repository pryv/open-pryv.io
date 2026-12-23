# oauth2 — Implementers' Guide

How to extend this component without re-litigating design decisions.

## Adding a new scope parser

The scope parser registry (`src/scopeRegistry.ts`) is keyed by **namespace**. The default deployment registers only the `cmc` namespace (`cmc:<offer-name>`, a consent-offer reference); other grammars (e.g. resource/action tokens) layer on by registering an additional parser.

```ts
import { registerScopeParser, ScopeParseError } from './scopeRegistry.ts';

registerScopeParser('ext', (body) => {
  // body is the text after `<namespace>:`, e.g. `records/item.read` for `ext:records/item.read`
  // Return one ParsedScope (or throw ScopeParseError if malformed).
  const m = /^([a-z]+)\/([a-z]+)\.(read|write)$/.exec(body);
  if (m == null) throw new ScopeParseError(`invalid ext scope "${body}"`);
  return { namespace: 'ext', raw: `ext:${body}`, permission: m[3], resource: m[2] };
});
```

The registry is **process-global** — register at boot, before `registerRoutes(app, deps)` runs. Every whitespace-separated token in the OAuth `scope` parameter is split at its first `:` and handed to the parser of that namespace; a token without a namespace prefix, or with an unregistered one, is rejected with `invalid_scope`.

This per-token path serves **app-account clients** only. Registry clients hand their whole scope string to the operator's OAuth extension instead (next section): prefer an extension over a new namespace parser when the vocabulary is not Pryv's own.

## Writing an OAuth extension (registry clients)

A registry client's scope vocabulary comes from a module the operator installs with `customExtensions:oauthExtension` (options in `oauth:extensionOptions`, hook bound `oauth:extensionHookTimeoutMs`). The contract is the header and the types of `src/extension.ts`; the dispatch is `src/scopeGrammar.ts`; the token response is `src/responseHooks.ts`. The operator side is in [`docs/oauth2.md`](../../docs/oauth2.md) § 1c to § 3b.

The module exports a factory `(host: { apiVersion, options, logger }) => { apiVersion: 1, name, scopeGrammar: { parse, echo, supported?, grantState? }, tokenResponse?, idTokenClaims?, claimsSupported?, introspectionClaims?, verifyLaunch? }` (`verifyLaunch`: see "Launch context" below). `idTokenClaims(ctx)` adds claims to the id_token (code exchange with `openid` granted; a core claim, `RESERVED_KEYS.idTokenClaims`, fails the request) and `claimsSupported` feeds the OpenID discovery document; `introspectionClaims(ctx)` adds members to the introspection answer of a registry client's session (a core member, `RESERVED_KEYS.introspectionClaims`, fails it). A factory or object that breaks the contract fails the boot.

`scopeGrammar.parse(scopeString, { client, purpose, launch? })` answers `{ ok: true, tokens, offer }` or `{ ok: false, description }`. `purpose` is `'max'` for the client's registered scope (its maximum scope set) and `'request'` for a request (and for the echo check below); `launch` (optional, `'request'` only) is the authorization's verified launch context. The rules the core enforces:

- **Pure and deterministic** in (scope string, client, launch). The offer is not carried in the signed state: it is re-derived at `/oauth2/authorize/offer` and `/accept` and pinned by a digest, so a grammar that answers differently between calls makes every consent fail as out of date.
- `tokens` are the request tokens the grammar recognised; reporting a token the client did not send is refused.
- **One permission entry per stream** after canonicalisation (`a` and `:local:a` are one stream), at most 1000 entries. Account and system streams, every stream (`*`) and the `manage` level are refused whatever the grammar answers. `defaultName` / `name` are removed and logged: a registry consent never creates a stream.
- **A permission may name a stream the account does not have yet.** It is granted as is and applies once a stream with that id is created (a Pryv property, not an extension one: the core does not check that the stream exists). The grammar's stream ids are therefore a contract with the data model: an id the model later creates under another name is never reached, and one created later by someone else under a granted id is. Label such entries (`entryLabels`): the consent UI has no stream name to show for them.
- Stream entries grant positive access only: a `level: 'none'` entry (an exclusion mask) in an offer is a contract error (`invalid_scope` "scope could not be parsed", detail logged), and `/accept` refuses one in any consent offer ("consent offer is invalid"). Masks on a grant come from the account owner's own edits, never from a consent.
- A forbidden feature in an offer is always mandatory; one marked `optIn` is refused.
- `allowUserChoice` is the grammar's choice (core default `false`, all-or-nothing). Set it to let the user untick entries; mark entries the app cannot run without `mandatory`.
- `randomAlias: true` asks for a pseudonymous subject: the grant then carries an alias (one per user and client), every session of it is used at that alias only, and the app never sees the username. Every request of a `pairwise` client gets one whatever the offer says (the core sets `randomAlias` before the digest, so the consent shows it).
- `entryLabels` (optional, display only) are keyed by entry key, values `{ [lang]: text }`; passed through to the consent UI unchanged. An entry key is `s|<streamId>|<level>` / `f|<feature>|<setting>`, or the level-less `s|<streamId>` / `f|<feature>`, which names the entry at whatever level the screen shows it (a held entry joined to another level, or one outside the request); the consent UI tries the exact key first. Prefer level-less keys, and label every stream the grammar can grant, not only the requested ones: held entries outside the request appear on a re-consent.
- `entryGroups` (optional, display only; absent, not `null`): an ordered array (display order) of `{ key, label, entries }`, `entries` being entry keys. The core refuses (contract error) more than 64 groups, a `key` that is empty, longer than 64 characters or used twice, a `label` that is not an object of strings (at most 16 languages, 200 characters each), an entry key longer than 300 characters, more than 1000 entry keys in all, and an entry key in two groups; other members of a group are dropped. A group may list entries outside the offer (its whole membership); an entry no group names is shown ungrouped. Groups are part of both digests (a release that regroups restarts in-flight consents) and never change what `/accept` takes: a flat `grantedPermissions`. `s|a` in one group and `s|a|read` in another are distinct keys: the exact-first lookup puts stream `a` shown at `read` in the second group and at any other level in the first. Character limits count UTF-16 code units.
- The whole offer (permissions, texts, labels, groups) is bounded to 256 KiB of canonical JSON (`MAX_SYNTH_OFFER_BYTES`); an offer that is not JSON (a BigInt, a cycle) is a contract error too.
- **These checks hold on every parse**, not only the request's: the registered scope (`purpose: 'max'`; a failure refuses every request of the client before any consent, and the boot check warns) and the echo (a failure comes after the consent: the code exchange, every refresh and introspection answer `500 server_error`). The `max` offer is never shown and is the largest one a grammar produces: emit no `entryLabels` / `entryGroups` / texts when `ctx.purpose === 'max'`, measure that offer first, then your largest request offer, and keep both well under the bound.
- `openid` and `offline_access` are the core's tokens: the grammar never sees them.
- **Metadata-document clients** (a client named by the https URL of its client metadata document, `docs/oauth2.md` § 1f) are registry clients too: `ctx.client` carries `origin: 'metadata-document'` and `metadataUrl` (the client's id on the wire; `ctx.clientId` / `ctx.client.clientId` is its stored key, `url~…`), and its `scope`, audiences, launch types and subject type are the operator's template, the same for every such client. A grammar may tell them apart (for instance refuse a launch type to them); the core acts on none of it.

`scopeGrammar.echo({ permissions, requestedTokens, client, aliased?, grantState?, launch? })` answers the scope tokens naming what `permissions` (the minted session's) hold; `aliased` (optional) tells whether the subject is the grant's alias, so the echo can name a pseudonym marker for a `pairwise` client that did not ask for one. The core parses the echoed string **whole**, with `purpose: 'request'`, so every request rule above applies to it, and then checks:

- every parsed stream entry is held by an entry **on the same stream** (no inheritance through the stream tree; a stream held at `none` is not held) at a level that does not exceed it; a feature entry by the same entry (`forbidden` always passes). A violation is an extension error: `500 server_error` at `/oauth2/token`, logged, and a refresh refused this way leaves the refresh token usable;
- tokens the client did not request are fine (a narrowed token after a partial consent, a per-stream token, a marker expanding to no permission);
- held stream reach that the echo leaves unnamed is logged as a warning (one line per response);
- at most 1000 tokens, never `openid` / `offline_access`.

Make the round trip a test on the extension's side: the echoed scope sent back to `/oauth2/authorize` should re-derive an offer equal to the session's data streams.

`tokenResponse(ctx)` may add fields to the token response. `ctx.subject` is the user's internal id (never the username, not routable) or, when `ctx.aliased` is true, the grant's alias (routable: the session is used at it), `ctx.scopeTokens` the granted tokens (core tokens plus the echo), `ctx.permissions` the minted permissions, `ctx.audience` (optional) the resource server the authorization named (`aud` / `resource`; absent when none; the same in `idTokenClaims` and `introspectionClaims`; for a per-user audience, the address of the account, e.g. `https://alice.example.com/adapter/calendar/api`: a plain string, already bound to the account at consent). `ctx.grantType` is `authorization_code`, `refresh_token`, `token-exchange` (a resource server exchanging a client's token, RFC 8693), `access-exchange` (a client exchanging a shared access it holds for a read-only session issued for one of its resources: `ctx.clientId` and `ctx.client` are that caller, `ctx.audience` the resource, no `ctx.actor`, `ctx.subject` the access's alias when it has one, else the user's internal id, `ctx.permissions` the session's, at `read` at most, with `webhooks`, `secretSharing` and `accessCreation` forbidden; no grant state), `client_credentials` (a client registered with an account binding, without a user present: `ctx.client` that client, `ctx.subject` / `ctx.aliased` / `ctx.grantState` its bound account's grant's, `ctx.permissions` the session's (the grant's, or less by the request's `scope`), `ctx.audience` the client's one audience, never a launch; the request's `scope` is parsed with `purpose: 'request'` like an authorization request; an absent `scope` gives the echo no `requestedTokens`: name what `permissions` hold) or, for `introspectionClaims`, `introspection`. On a token exchange, and at the introspection of the derived token it issued, `ctx.actor` (optional) is `{ clientId }` of the resource server, while `ctx.clientId`, `ctx.client`, the subject, the grant state, `ctx.permissions` and `ctx.scopeTokens` (the echo over the subject session's permissions) are the client's authorization; `ctx.audience` is absent there. A hook (`tokenResponse`, `idTokenClaims`, `introspectionClaims`) that throws, times out, returns a value that is neither an object nor nothing (an array, a string or a number; `null` / `undefined` add no field) or sets a reserved key (`RESERVED_KEYS` in `src/extension.ts`) fails the request with `500 server_error`, before any refresh token is stored (fail closed). The contexts added since (the token exchange's response, of a session or of a shared access, the introspection of a derived token) reserve further keys in that context only (`EXCHANGE_RESERVED_KEYS`: `api_base` and `issued_token_type` in the exchange's response, `act` in a derived token's introspection); the other contexts' lists are unchanged. The scope of a shared-access exchange is parsed by `parse` with `purpose: 'request'` and the caller as `client`, like an authorization request of that caller, and its echo is checked against the session's permissions as usual.

`scopeGrammar.grantState({ permissions, requestedTokens, client })` (optional) computes the grant's state at every registry consent, once the grant's final permissions are known and before anything is written: any JSON value, or `undefined` for none. It replaces the previous state, is stored on the grant only (`clientData.oauth.extensionData[<name>]`, server-owned), and is not computed again at a refresh nor when the owner narrows the grant. Over `GRANT_STATE_MAX_BYTES` (16 KiB of JSON, counted in bytes), not serialisable, throwing or timing out: `500 server_error` at `/accept`, the grant unchanged. The echo and every hook get it back as `ctx.grantState` (optional context field); it is advisory, `permissions` is authoritative, and the echo is checked against `permissions` only. In the `grantState` context, `permissions` are the whole grant after the consent (composition, kept restrictions and default forbids included) while `requestedTokens` are this request's grammar tokens only: derive the state from `permissions`. `null` is stored and handed back; `undefined` removes the state. Dropping the hook or renaming the extension (the state is keyed by `name`) leaves grants without a state until their next consent, so every hook must handle `grantState === undefined`. The state handed over is frozen.

### Launch context (`verifyLaunch`)

`verifyLaunch({ launch, client, issuer })` (optional) verifies the `launch` parameter of a registry client's `/oauth2/authorize` (an opaque string of 1 to 2048 bytes; without the hook the core ignores it). It is called after the client, `redirect_uri`, PKCE, `state` and the client's policy passed, before the scope is parsed, bounded by `oauth:extensionHookTimeoutMs`. `client.launchTypes` is in `client`: decide on it here, the core does not act on it. Answer `{ ok: false, description }` (the app gets `invalid_request` with the description, cut to 200 characters) or `{ ok: true, context, burnId, exp, subjectBinding?, reach?, display? }`:

- `context`: any JSON value, at most 2048 bytes of JSON. The core stores it on the sessions of the authorization (`clientData.oauth.launch.context`) and on their refresh rows, which the platform store replicates to every core: put no direct identifier in it beyond what the extension needs back.
- `burnId`: 1 to 256 characters, the launch's one-use key: the core allows one consent per `burnId`, platform-wide, whatever the client. If several issuers can produce launches, make it unique across them (prefix it with the issuer).
- `exp`: Unix seconds (an integer), after now and at most 24 hours ahead. Give it the launch's own expiry, the same for every verification of the same launch, and refuse a launch past it: `/offer` and `/accept` refuse the consent from then on (`launch-expired`), and the core keeps a used `burnId` until then and for 24 hours at least.
- `subjectBinding`: only that account consents, in one of two forms (both at once is a contract error). `{ salt, digest }` (salt 16 to 128 characters, `digest` = base64url(SHA-256(UTF-8 salt followed by UTF-8 internal user id)), 43 characters): the core compares in constant time and never tells the extension who signed in; use it whenever the launch's issuer holds the account id. `{ account }` (1 to 100 characters of `[A-Za-z0-9-]`, any letter case): the name in the account's API endpoint, its username or an alias; the core resolves it with its users index at `/offer` and `/accept` and passes it when it designates the signed-in account now (username, an access's alias, an address alias, a former username the account still holds). Give `exp` minutes with this form: a username freed by an account deletion can be registered again. Bind whenever the context names a subject; without a binding any account may consent with the launch.
- `reach: { id }` (1 to 128 characters of `[A-Za-z0-9_-]`): stored with the context, not read by this release.
- `display`: texts by language for the consent screen (at most 8 languages, 300 characters each), given to the signed-in, bound account only.

The whole answer is at most 4096 bytes of JSON; members outside the contract are dropped. A hook that throws, does not settle in time, or answers out of these bounds fails the request (`server_error`): a bound is a contract error, never a truncation. Keep the refusal text generic (it reaches the app, before any sign-in).

The core then hands `launch: { context, reach? }` (frozen) to `parse` (the request, never `'max'`), to `echo` and its re-parse, and as `ctx.launch` to `tokenResponse`, `idTokenClaims` and `introspectionClaims`, wherever the session's authority goes (code exchange, refresh, token exchange, introspection of the session and of a derived one). It is never given to `grantState` (a grant's state is per grant, a launch per authorization), and no core member of a token or introspection answer carries it: the hooks decide what to say. On the wire `clientData.oauth.launch` is shown to the account's personal access only (`access-info`, `accesses.get`, create, update and `checkApp` answers), never to the session nor to an access it created. The offer `parse` derives from a launch is answered by `/offer` before sign-in to whoever holds the state: put subject-specific text in `display`, and do not name the subject in the permissions. A re-authorization without `launch` makes sessions without one, so `ctx.launch` may be `undefined`.

## Adding a new grant type

Each `grant_type` lives in `src/grants/<grant_type>.ts` and exports a single `handle(req, res, deps)` function. Register in `src/routes/token.ts`:

```ts
import { handle as handleAuthorizationCode } from './grants/authorization_code.ts';
import { handle as handleRefreshToken } from './grants/refresh_token.ts';

const grantHandlers = {
  authorization_code: handleAuthorizationCode,
  refresh_token: handleRefreshToken,
  // your new grant here
};
```

The handler MUST:

- Validate the grant-specific parameters.
- Emit the appropriate audit event (`audit.ts` → `oauth.token.issued.<grant_type>` etc.).
- Return the RFC 6749 §5.1 JSON shape with the `Cache-Control: no-store` + `Pragma: no-cache` response headers (the routes layer sets these; the grant handler returns the body).
- Map Pryv-shaped errors through `errorMap.ts` so the client sees RFC 6749 `error` enum values, not Pryv `error.id` strings.

## Adding a new error-map entry

`src/errorMap.ts` is hand-maintained — the deliberate choice (see the design notes). When you introduce a new Pryv `error.id` that should map to an RFC enum:

```ts
export const errorMap: Record<string, OAuth2Error> = {
  // …existing entries…
  'pryv-some-new-error': 'invalid_request',
};
```

Default fallback (any unmapped error) is `invalid_request`. Add a `[OAUTH-ERR]` test for the new entry.

## Audit events

Every grant + revoke path calls into `src/audit.ts`. Available event types:

| Event | Payload |
|---|---|
| `oauth.consent.shown` | `{ clientId, requestedScope, userId? }` |
| `oauth.consent.granted` | `{ clientId, grantedScope, userId }` |
| `oauth.consent.refused` | `{ clientId, requestedScope, userId?, reason }` |
| `oauth.code.exchanged` | `{ clientId, codeId, grantedScope, userId }` |
| `oauth.code.reused` | `{ clientId, codeId, attemptedBy }` — stolen-code indicator |
| `oauth.nonce.reused` | `{ clientId, userId, codeId }`: an OpenID Connect nonce replayed at a code exchange (no nonce in it) |
| `oauth.token.issued.<grant_type>` | `{ clientId, grantedScope, userId?, accessId }`; a client bound to one account adds `dataGrantAccessId`, `bound: true`, `reused` |
| `oauth.token.client_credentials_refused` | `{ clientId, reason }`: an authenticated client-credentials request of a client bound to one account refused (`not-entitled`, `request-shape`, `no-binding`, `wrong-core`, `account-unknown`, `account-suspended`, `no-grant`, `audience-binding-off`, `scope-refused`, `too-many-sessions`); syslog only |
| `oauth.client.account_bound` | `{ clientId, userId, source? }`: a client registered with an account binding was bound by the operator CLI's `bind` (`source: 'operator'`); a consent never binds (a first consent of 2.0.0-rc.111 wrote it without `source`) |
| `oauth.client.account_unbound` | `{ clientId, boundUserId, source: 'operator' }`: the operator CLI released a binding; syslog only |
| `oauth.token.refreshed` | `{ clientId, userId, oldTokenId, newTokenId, retiredAccessId? }` |
| `oauth.token.reuse_detected` | `{ clientId, userId, dataGrantAccessId?, codeId, reason }`: a consumed or ended refresh token presented again (`reason`: `revoked-token`, `foreign-client`, `within-grace`, `chain-revoked`) |
| `oauth.token.dpop_mismatch` | `{ clientId, userId, dataGrantAccessId?, reason }`: a refresh with a DPoP proof that does not match the chain's key |
| `oauth.token.revoked` | `{ clientId, userId, accessId?, reason }`: reuse detected, consent withdrawn, revoked by the client at `/oauth2/revoke`, or the chain ended during its rotation |
| `oauth.token.introspected` | `{ clientId, active, userId?, tokenClientId?, actorClientId?, reason? }`: syslog only, never the token |
| `oauth.token.exchanged` | `{ clientId, userId, accessId, dataGrantAccessId?, subjectClientId, subjectAccessId, reused, grantedScope }`: a token exchange (`clientId` the resource server, `accessId` the derived session) |
| `oauth.token.exchange_refused` | `{ clientId, reason }`: an authenticated token exchange refused (`not-entitled`, `request-shape`, `subject-inactive`, `subject-client-unavailable`, `foreign-audience`, `subject-resource-mismatch`, `wrong-core`, `audience-account-mismatch`); syslog only |
| `oauth.token.access_exchanged` | `{ clientId, userId, subjectAccessId, accessId, audience, grantedScope, reused }`: a shared access exchanged (`clientId` the caller, `subjectAccessId` the shared access, `accessId` the session, `audience` the resource, or for a per-user one the caller's `{username}` entry it matched) |
| `oauth.token.access_exchange_refused` | `{ clientId, reason }`: an authenticated exchange of a shared access refused (`not-entitled`, `request-shape`, `foreign-audience`, `subject-inactive`, `wrong-core`, `account-suspended`, `subject-kind`, `subject-not-aliased`, `audience-account-mismatch`, `scope-refused`, `no-reach`, `too-many-sessions`); syslog only, never the token nor the account name |
| `oauth.client.metadata_fetched` | `{ clientId, metadataUrl, host, outcome, changedFields? }`: a client metadata document fetched (`outcome`: `created`, `refreshed`, `unchanged`); syslog only |
| `oauth.client.metadata_refused` | `{ clientId, metadataUrl, host, reason, detail, suppressed?, dropped? }`: a client metadata document URL refused, its document unusable, or such a client refused `invalid_client` at the token, revocation or introspection endpoint (`reason`: `url`, `host-policy`, `unreachable`, `invalid`, `budget`, `client-auth`; never the document); sampled per host (or client), reason and minute (`suppressed`: that key's refusals not recorded in its minute before), and capped at 60 per reason and minute per core (`dropped`: what the cap dropped in the capped minute before); syslog only |

`oauth.consent.shown` adds `metadataUrl` and `metadataHost` for a metadata-document client. With a launch context, `oauth.consent.shown` / `granted` add `launch: true` and `launchId` (first 16 hex of SHA-256 of `burnId`), `granted` also `launchReach`; `oauth.consent.refused` has the reasons `launch-refused`, `launch-used`, `launch-expired`, `launch-wrong-account` (with `launchId` when known). Never the context nor `burnId`. A client bound to another account adds the reason `client-bound-elsewhere`, with the attempting account in `attemptedBy`.

The type list and payload fields are `OAuthAuditEvent` / `OAuthAuditPayload` in `src/audit.ts`; the events without a resolvable user (`USERLESS_EVENTS`) go to syslog only.

Audit calls MUST be awaited — silent fire-and-forget is a deliberate anti-pattern (audit failures must surface, per the existing `components/audit/` contract).

## App-account model

The App account IS the OAuth2 client. Its `:_app:*` streams carry RFC 7591 metadata (`redirect_uris`, `scope`, `client_name`, `logo_uri`, `client_uri`, `grant_types`, `application_type`). The operator CLI (`bin/oauth-client.js`) is the authoritative write path; the HTTP `POST /oauth2/register` endpoint is intentionally not shipped; see the project backlog.

`getClient(clientId)` reads from the PlatformDB cache row `oauth-client/<clientId>`, NOT directly from the App-account streams. The cache is refreshed by the CLI at every write (`create` / `update` / `revoke`) atomically. Cross-core consistency: PlatformDB is rqlite-replicated.

**Registry clients** (`kind: 'registry'`, written by `create-registry`) have no app account: the `oauth-client/<clientId>` row is the whole registration (validated by `persistClient` in `src/clientRegistry.ts`). Their durable consent record is an app access `oauth-grant:<clientId>` on the user's account; their default forbidden features are `REGISTRY_DEFAULT_FORBIDDEN_FEATURES` minus the row's `allowFeatures`.

**A client bound to one account** (`accountBinding` on a registry row) gets its `client_credentials` sessions from `src/grants/bound_client_credentials.ts` (chosen on the client row in `src/routes/token.ts`; the app-account grant is untouched). Its binding is its own platform key (`storage.ts`, `bindClientIfAbsent`, written once, by the operator CLI's `bind`; a consent only reads it, and a binding a first consent wrote under 2.0.0-rc.111 is honoured), never a field of the row. The grant must be younger than the client row's `registeredAt` and than its revoke epoch (whose tombstone is not pruned while a binding exists): a grant given to an earlier registration of the id never serves it. Its session is an ordinary registry session under the grant (`dataGrantId`, `clientCredentials: true`): a new path that ends or narrows a grant needs nothing more for it.

**`clientData.oauth` is server-owned** on every OAuth access (a session's `{ dataGrantId, chain, launch? }`, an access a session created `{ dataGrantId, launch? }`, a registry grant's `{ grantOf, extensionData? }`): `accesses.create` refuses it and `accesses.update` refuses any change to it. Write it storage-direct from the OAuth flow only. `launch` follows a session's authority wherever it is copied (refresh, token exchange, accesses it creates): a new copy path must carry it.

The core-side internals (consent composition, the grant bound, client status checks, the purge) are in [`INTERNALS.md`](INTERNALS.md); the operator guide is [`docs/oauth2.md`](../../docs/oauth2.md).

## What NOT to do here

- **Do not store `client_secret` plaintext anywhere.** The CLI hashes it with bcrypt at creation time; only the hash leaves the operator's terminal.
- **Do not cache a failed client authentication, nor key a successful one on anything but the stored hash.** `clientSecretCache.ts` remembers successful secret checks keyed by the client id, the stored bcrypt hash and the presented secret (HMAC under a per-process key), so a rotation, a revoke or a suspension is not delayed by it. Cost per method at a resource server's request rate: `client_secret_basic` / `client_secret_post`, one bcrypt comparison per client, worker and `oauth:clientSecretCacheSeconds`, then none; `private_key_jwt`, a signature check and a `jti` burn (a platform write, so a leader round trip on a non-leader core) per request; `none`, nothing (public clients cannot introspect nor exchange).
- **Do not extend `oauth-client/<clientId>` with credentials.** By design, that keyspace is metadata-only. `client_secret_hash` IS permitted (one-way; not a usable credential by itself); plaintexts and reversible encryption are not.
- **Do not match `redirect_uri` with regex or prefix.** Exact match only, with the loopback carve-out (on plain `http`, `127.0.0.1` / `[::1]` / `localhost` may vary port; the host string must match exactly, so register each loopback form your client may send: they are not interchangeable). See `INTERNALS.md` for the matcher rules.
- **Do not redirect back to a supplied `redirect_uri` on validation failure.** Render an HTML 400 instead — defends against open-redirector phishing.
- **Do not answer a misdirected request with a redirect.** An account served by another core is answered `421` + `coreUrl` (the consent's `wrong_core`, the account's own host on the wrong core: `api-server/src/routes/oauth2/hostWrongCore.ts`), never a `Location`: a cross-origin redirect drops `Authorization` and cannot replay a body. A new endpoint that must run on the account's core reads the host with `api-server/src/addressedAccount.ts` and decides with `resolveUserCore`, the same rule as every other place.
- **Do not make a resource server derive the account's address from the token.** A per-user resource address comes from the request: on adapter routes the core names it to the sidecar (`X-Adapter-Name` / `X-Adapter-Base`, `docs/adapter-routes.md`); `sub` is the internal id or an alias, never the username.
