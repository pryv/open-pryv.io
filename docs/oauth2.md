# OAuth2 — operator guide

open-pryv.io can act as an **OAuth2 authorization server** (RFC 6749 +
PKCE / RFC 7636), letting third-party applications obtain access tokens
through the standard authorization-code redirect flow instead of the
Pryv-native access-request polling flow.

This document is for **operators** running a deployment: how to enable it,
register application accounts, front it with a reverse proxy, and audit it.

There are two kinds of OAuth client:

- **App-account clients** (the original kind): an existing Pryv account
  promoted to an application account. Its scope is a `cmc:<offer-name>`
  reference to a consent offer the account publishes (§ 1b, § 3).
- **Registry clients**: registered by the operator with no account behind
  them. Their scope vocabulary comes from an **OAuth extension** the operator
  installs on the cores, which maps a scope string to Pryv permissions
  (§ 1c, § 1d, § 3b). Without an installed extension, registry clients are
  refused at `/oauth2/authorize`.

Developers extending the layer (new scopes, grants, error mappings) should
read [`components/oauth2/IMPLEMENTERS-GUIDE.md`](../components/oauth2/IMPLEMENTERS-GUIDE.md).

---

## 1. Endpoints

Once enabled, each core exposes:

| Endpoint | Purpose |
|---|---|
| `GET /.well-known/oauth-authorization-server` | RFC 8414 discovery document (public, cacheable, CORS `*`) |
| `GET /oauth2/authorize` | Authorization endpoint — starts the consent flow |
| `POST /oauth2/authorize` | Same as `GET`, parameters in a form-encoded body (`application/x-www-form-urlencoded`) |
| `POST /oauth2/authorize/offer` | Consent UI: fetch the consent offer of a registry client by reference (§ 1d) |
| `POST /oauth2/authorize/accept` | Consent UI: the user grants the request |
| `POST /oauth2/authorize/refuse` | Consent UI: the user declines the request |
| `POST /oauth2/token` | Token endpoint: code exchange, refresh, client credentials, token exchange (RFC 8693, § 1e) |
| `GET /.well-known/openid-configuration` | OpenID Connect discovery (404 while `oauth.signingKeys` is empty) |
| `GET /oauth2/jwks` | JWK Set of the id_token signing keys, public members only (404 while `oauth.signingKeys` is empty) |
| `POST /oauth2/introspect` | RFC 7662 token introspection, for resource servers (confidential clients registered with `--can-introspect`) |
| `POST /oauth2/revoke` | RFC 7009 token revocation, a client revoking its own access or refresh token |

**CORS.** Every `/oauth2/*` endpoint and every `/.well-known/*` document
answers cross-origin requests with one policy: any origin
(`Access-Control-Allow-Origin: *`), no credentials (no
`Access-Control-Allow-Credentials`: browser clients bind their requests with
PKCE, cookies never cross), methods `POST, GET, OPTIONS`, request headers
`Content-Type, Authorization, DPoP`; a preflight (`OPTIONS`) answers `204`
with it, cached for an hour. The rest of the API keeps its own CORS (the
request's origin echoed, credentials allowed).

**Introspection.** The caller authenticates as at the token endpoint (HTTP
Basic, `client_secret_post` or `private_key_jwt`) and must be confidential,
registered with `--can-introspect` and not suspended; anyone else gets one
uniform `401 invalid_client`. Any core answers for any OAuth session token: a
session living on another core answers `421 { "error": "wrong_core",
"coreUrl": "<home core>" }` (ask there); the home core re-reads the session and
answers `{ "active": false }` when it is deleted, expired, its consent grant is
gone or its client is revoked, suspended, under review, gone or not served in
this core's region (§ 3b). An active answer carries the
RFC members (`scope`, for a registry client's session: the same scope answer as
the token endpoint, recomputed from the session as it stands; omitted for an
app-account session; `client_id`, `exp`, `iat`, `sub`, `iss`,
`token_type`, `aud` when the request named one, `cnf` for DPoP-bound sessions)
and two extension members,
never present in a token response: `api_base` (the account's API base URL, no
credential in it; for a pseudonymous grant, built on its alias, which is then
also the `sub`) and, for a registry client's session, `permissions`
(`[{ "streamId", "level" }]`, the stream permissions the session holds now, as
the core enforces them). The extension's `introspectionClaims` hook may add
members of its own (not the reserved ones).

**Cost of introspection and token exchange.** Both read the client records
and the token index from the answering core's own copy of the platform data
(`storages.engines.rqlite.localReadFreshnessMs`); the token exchange still
reads the two revocations at the leader before it issues anything. A client
secret (`client_secret_basic` / `client_secret_post`) checked successfully is
not checked again by bcrypt (about 80 ms) for `oauth.clientSecretCacheSeconds`
(default 300, 0 = off) in the same worker: the cache does not delay a
rotation, a revoke or a suspension (they apply as soon as the answering core
reads the changed record), and a wrong secret is always checked. `private_key_jwt` burns each assertion's `jti` (a platform write, so a
round trip to the leader on another core). A token this core's copy does not
hold is looked up at the leader (it may have been issued a moment ago
elsewhere): a health probe should call without credentials (the uniform `401`)
or with one fixed token, rather than with a random one.

**Revocation.** The client authenticates as at the token endpoint (a public
client names itself with `client_id`); `token_type_hint` is a hint only.
Revoking either token of a refresh chain ends that chain (its session and its
refresh token): revoking an access token deletes its session, which also ends
its refresh chain; revoking a refresh token ends it and deletes the session it
currently backs. The user's consent grant and the client's other chains (other
devices or launches) stay, so a sign-out on one device logs out nowhere else
and asks for no new consent. A refresh token issued before refresh tokens named
their session ends alone (its session lives out its lifetime). The consent
itself is withdrawn only by the user, or by the server on a detected
refresh-token reuse. An unknown token, another client's token or one already
ended answers `200` (no oracle); a token whose session or chain lives on
another core answers `421` with that core's URL.

**Refresh chains.** A refresh retires the access token it replaces: the previous
session of the chain expires `oauth.refreshRetireGraceSeconds` (default 60)
after the refresh. Deleting an OAuth session (from the account, by a grant
change that leaves it no reach, by a revocation) ends its refresh chain; a
replay of a token ended that way is refused without being treated as theft.

**Accounts served by another core** (both client kinds). On a multi-core
platform the consent UI signs the user in on the user's own core (through the
`service.api` template), then posts the signed-in `/oauth2/authorize/offer`
(§ 1d) and `/oauth2/authorize/accept` to the core that issued the
authorization. When the platform places the account on another core, both
answer:

```
421 { "error": "wrong_core", "error_description": "…", "coreUrl": "https://<the account's core>/" }
```

instead of the uniform `401` (`/accept`) or `authenticated: false` (`/offer`).
The signed state is bound to the issuing core, so the flow cannot be moved
there: the consent UI ends the flow with a message (the host of `coreUrl`
may be shown), offers only "back to the app" (`/refuse`), and must not send
the user back to the sign-in (signing in again would end the same way). The
user starts again from the app, with the address of their own core.
The answer is given only when the name is not an account of this core and
the platform's user-to-core map names another core with a usable URL; it does
not depend on the token, and says no more than the wrong-core answer of
`/:username/*` and `GET /reg/cores?username=` already say for any name. A name
no core serves (or a core without a usable URL) keeps the uniform answers. It
is audited as `oauth.consent.refused` with `reason: "wrong-core"` (the account
is not named).

**An account's own host on the wrong core.** On a platform with per-user hosts
DNS sends `https://<account>.<domain>` to the account's core. A client can still
reach another core there (a resolver holding an earlier DNS answer, for instance
after the account was moved, a hosts entry, a proxy pinned to one address).
Then, on that host only:

- `POST /oauth2/token` answers, before any code or refresh token is read:

  ```
  421 Retry-After: <dns.defaultTTL, 300 by default>
  { "error": "wrong_core", "error_description": "…", "coreUrl": "https://<the account's core>/" }
  ```

  The client retries after the delay, at the same address (its resolver then
  has the current answer); the code or refresh token is untouched. `coreUrl` is
  omitted when the platform has no usable URL for that core.
- `GET` / `POST /oauth2/authorize` answers `421` with a static HTML page ("this
  address has just moved, try again in a few minutes"), `Retry-After`, no
  redirect, no form.

The host is read as an account by the adapter routes' rule: exactly one label
under `dns.domain` (port and final dot aside), of username shape; service hosts
(`reg`, `access`, `mfa`), core ids, static entries, hosted sites, runtime DNS
records, issuer labels and `adapter` are not accounts, nor is a host under any
other domain. The host is the client-facing one: `X-Forwarded-Host` sent by a
proxy listed in `http.trustedProxies`, else `Host` (the host the per-user
issuer reads, § 2 `perUserIssuer`). Those hosts, a name the
platform does not map and an account of this core are unchanged; `/offer` and
`/accept` keep the answer above. If the platform cannot say where the account
lives, the request is served as before (codes and refresh tokens are keyed by
the core that issued them, so none of another core's can be consumed here).

On `/oauth2/authorize` (either method), a parameter given twice is refused
with an HTML 400, and so is a `POST` body that is not form-encoded (JSON
included).

**Launch context** (registry clients, when the installed extension implements
`verifyLaunch`): `/oauth2/authorize` also accepts `launch` (at most 2048
bytes), and the signed-in `/oauth2/authorize/offer` then answers
`launch: { display? }`. See § 1c "Launch context".

The discovery document advertises:

```json
{
  "issuer": "https://<deployment-base>",
  "authorization_endpoint": "https://<deployment-base>/oauth2/authorize",
  "token_endpoint": "https://<deployment-base>/oauth2/token",
  "scopes_supported": [ ... ],
  "response_types_supported": ["code"],
  "response_modes_supported": ["query"],
  "grant_types_supported": ["authorization_code"],
  "token_endpoint_auth_methods_supported": ["client_secret_basic", "client_secret_post", "private_key_jwt", "none"],
  "token_endpoint_auth_signing_alg_values_supported": ["ES256", "ES384", "RS256", "RS384"],
  "code_challenge_methods_supported": ["S256"],
  "authorization_response_iss_parameter_supported": true,
  "dpop_signing_alg_values_supported": ["ES256"],
  "jwks_uri": "https://<deployment-base>/oauth2/jwks",
  "introspection_endpoint": "https://<deployment-base>/oauth2/introspect",
  "introspection_endpoint_auth_methods_supported": ["client_secret_basic", "client_secret_post", "private_key_jwt"],
  "revocation_endpoint": "https://<deployment-base>/oauth2/revoke",
  "revocation_endpoint_auth_methods_supported": ["client_secret_basic", "client_secret_post", "private_key_jwt", "none"]
}
```

`grant_types_supported` reflects `oauth.grantTypesSupported`. The
introspection and revocation members appear only when those endpoints are
mounted (with the authorization-code flow); `jwks_uri` only when
`oauth.signingKeys` lists a key (§ 2). A client with a secret may send it
as HTTP Basic (`client_secret_basic`) or in the form body (`client_secret_post`).
`private_key_jwt` is RFC 7523 client authentication with an ES256, ES384, RS256 or RS384 assertion
(see § 3c for keys, pinned algorithms and `jwks_uri`; `aud` = the issuer or the token-endpoint URL; `/oauth2/introspect` and
`/oauth2/revoke` also accept their own URL as `aud`). With an assertion, `client_id` may be left
out of the request (RFC 7523 § 3): the client is the assertion's `iss`, which must equal its `sub`;
a `client_id` that is given must equal `iss`. `dpop_signing_alg_values_supported`
means a client that sends an RFC 9449 DPoP proof to `/oauth2/token` receives a
sender-constrained `DPoP` token instead of a `Bearer` one.

The token endpoint returns the RFC 6749 §5.1 JSON plus a Pryv extension
field, `apiEndpoint`, that clients use to build a working connection:

```json
{
  "access_token": "...",
  "token_type": "Bearer",
  "expires_in": 3600,
  "refresh_token": "...",
  "scope": "cmc:study-A",
  "apiEndpoint": "https://<token>@<host>/<path>/"
}
```

---

## 1b. Scope model — consent-offer references

This section describes **app-account clients**. Registry clients use the
scope grammar of the installed OAuth extension instead (§ 1c).

There are **no coarse wildcard scopes**. Every authorization-code grant goes
through an explicit granular permission set — as expressive as a native
`accesses.create` permissions array, including feature permissions such as
`{ "feature": "selfRevoke", "setting": "forbidden" }`.

The `scope` parameter carries exactly **one consent-offer reference**,
`cmc:<offer-name>`, resolved through the client registration:

1. **The app account publishes a consent offer** — an *open-link*
   `consent/request-cmc` event on its own account (see the cross-account
   messaging guide, `components/cmc/IMPLEMENTERS-GUIDE.md`) carrying the
   granular `permissions[]` plus the localized title/description/consent
   texts. The event's `content.capability.mode` must be `open-link` so many
   users can accept the same offer. The plugin stamps the capability URL on
   the event.

   **All-or-nothing vs. user choice.** By **default** (`request.allowUserChoice`
   absent or `false`) the consent is **all-or-nothing**: the consent screen
   shows the permissions locked and the user may only accept the whole set or
   deny. Set `request.allowUserChoice: true` to let the user untick individual
   entries — except entries flagged `"mandatory": true`, which stay locked
   (the app cannot run without them, so the user's only alternative is to
   deny). `mandatory` and `allowUserChoice` are consent-layer only — they
   never appear on the minted access. The server enforces the rule on
   `/oauth2/authorize/accept` (all-or-nothing → `granted == offered`; with
   choice → `granted ⊆ offered` AND all `mandatory` entries present),
   returning `invalid_scope` otherwise.

   **Verified email.** An offer may carry `request.requireVerifiedEmail: true`
   (see the messaging guide). The first authorization is then refused with
   `400 invalid_grant` while the account's primary address is not proved
   (`cmc-verified-email-required`); a re-authorization on an existing grant is
   not checked. The consent screen does not yet help the person verify.
2. **The operator registers the offer on the client**:
   `--cmc-offer <name>=<capabilityUrl>` together with `--scope cmc:<name>`.
3. **At `GET /oauth2/authorize`** the core resolves the offer through its
   capability URL (called as any counterparty's: https, no private or reserved
   destination but those of `cmc.allowedPrivateHosts`, no redirect) and embeds the permission set + consent texts into the
   HMAC-signed state — the consent UI displays exactly what the server
   resolved, and the accept step can only grant a subset of it.
4. **On accept** the core drives a real cross-account consent
   (`consent/accept-cmc`) with the user's personal session: a durable
   **data-grant access** is created on the user's account (the consent
   record), and the short-TTL OAuth access is minted with **exactly the
   permissions the user kept ticked**.
5. **Refresh is bound to the data-grant**: revoking the consent (the user
   deletes the data-grant, or a `consent/revoke-cmc` lands) makes the next
   refresh fail with `invalid_grant`; narrowing the data-grant's permissions
   propagates to the next refreshed access. Widening always requires a fresh
   authorization.

Re-authorization by the same user reuses the existing data-grant (widening it
only if the new consent grants entries the current one lacks).

**One scope stream per offer.** The stream an offer is published on (its
first `:_cmc:apps:*` stream, the offer's scope) names the cross-account
relationship: between one account and the app account, a second consent on
the same scope stream replaces the first (see the cross-account messaging
guide). Each data-grant is the consent to one offer, so **a client with
several `cmc:<name>` offers must publish each one on its own scope stream**
(e.g. `:_cmc:apps:my-app:read` and `:_cmc:apps:my-app:write`). With two
offers on one scope stream, authorizing one ends the user's grant of the
other and every session of it (its refresh tokens then answer
`invalid_grant`), and authorizing the other again ends the first. The same
holds for the offers of two clients registered on one app account. The core
does not refuse such a registration (an offer's scope is known only once the
offer is read through its capability): `bin/oauth-client.js` prints a
reminder when a client registers several offers, and the core logs a WARN
(once per client and scope stream) when a consent ends a grant of the same
app on the same scope stream.

The `client_credentials` grant never uses offer references: it serves the
app's OWN account.

Capability URLs expire (default 7 days, max 30 days per the platform bounds)
— publish offers with an explicit `expiresAt` and rotate the registration
before expiry; an expired offer surfaces as `invalid_scope` at
`/oauth2/authorize`.

---

## 1c. Registry clients and the OAuth extension

A registry client has no Pryv account behind it: the operator registers it
with `bin/oauth-client.js create-registry` (§ 3b), on any core. Its whole
`scope` string is handed to the **scope grammar** of the OAuth extension
installed on the cores, which turns it into a consent offer of granular Pryv
permissions (the same lexicon as `accesses.create`).

### Installing the extension

Point `customExtensions:oauthExtension` at the extension module on every core
(see § 2). The module exports a factory that receives
`{ apiVersion, options, logger }` (`options` is `oauth:extensionOptions`,
handed over as is) and returns:

```js
module.exports = function (host) {
  return {
    apiVersion: 1,
    name: 'my-extension',
    scopeGrammar: {
      parse (scopeString, { client, purpose, launch }) { /* { ok: true, tokens, offer } or { ok: false, description } */ },
      echo ({ permissions, requestedTokens, client, grantState, launch }) { /* scope tokens naming what permissions hold */ },
      supported () { /* optional */ },
      grantState ({ permissions, requestedTokens, client }) { /* optional: the grant's state, see below */ }
    },
    tokenResponse (ctx) { /* optional: extra fields of the token response */ },
    idTokenClaims (ctx) { /* optional: extra claims of the id_token */ },
    claimsSupported: [ /* optional: those claims, for the OpenID discovery document */ ],
    introspectionClaims (ctx) { /* optional: extra members of an introspection answer */ },
    verifyLaunch ({ launch, client, issuer }) { /* optional: verifies the `launch` parameter, see "Launch context" */ }
  };
};
```

The module is loaded at boot. **A module that cannot be loaded, or that breaks
the contract (unsupported `apiVersion`, missing `name` or grammar functions),
fails the boot**, not a user's first consent. The contract itself (types,
determinism, display labels, hook context) is documented in
`components/oauth2/src/extension.ts` and in the implementers' guide.

The extension's hooks (`tokenResponse`, `idTokenClaims`,
`introspectionClaims`, `verifyLaunch`) **fail closed**: a hook that throws, does not settle
within `oauth:extensionHookTimeoutMs` (default 5000 ms), returns a value that
is neither an object nor nothing (an array, a string or a number; `null` /
`undefined` add no field), or sets a key the core owns fails the request with
`500 server_error`. The core's keys are, for `tokenResponse`, `access_token`,
`token_type`, `expires_in`, `refresh_token`, `scope`, `id_token` and
`apiEndpoint`; for `idTokenClaims`, `iss`, `sub`, `aud`, `exp`, `iat`,
`nonce`, `auth_time` and `azp`; for `introspectionClaims`, the members the
core answers (§ 1). A token request that fails this way stores no refresh
token, and a refresh that fails this way does not use up the refresh token:
the app retries with the same one. A `verifyLaunch` that fails, or answers
out of its contract (below), sends the user-agent back to the app with
`server_error`.

### Launch context

An app started from another system (a record opened in a host application,
for instance) may name that context in its authorization request: the
`launch` parameter of `/oauth2/authorize`. It is read only for registry
clients, and only when the installed extension implements `verifyLaunch`;
otherwise it is ignored as before (no check at all). It is an opaque string
of at most 2048 bytes (longer, or empty: `invalid_request`).

The core hands it to `verifyLaunch({ launch, client, issuer })` (bounded by
`oauth:extensionHookTimeoutMs`), after the client, `redirect_uri`, PKCE,
`state` and the client's policy were checked and before the scope is parsed.
The hook answers `{ ok: false, description }` (the user-agent goes back to the
app with `invalid_request` and that description, cut to 200 characters: keep
it generic, it reaches the app) or:

| Member | Rule |
|---|---|
| `context` | any JSON value, at most 2048 bytes of JSON: what the sessions of this authorization record, and what the grammar and the hooks get back |
| `burnId` | 1 to 256 characters: the launch's one-use key; one consent per `burnId`, platform-wide, whatever the client (unique across issuers: prefix it with the issuer) |
| `exp` | Unix seconds (an integer), after now and at most 24 hours ahead: the launch's own end, the same at every verification; the consent is refused from then on (`launch-expired`); a used `burnId` is kept until then and for 24 hours at least |
| `subjectBinding` | optional, only that account may consent with the launch, one of two forms: `{ salt, digest }` (salt 16 to 128 characters, digest = base64url(SHA-256(salt \|\| internal user id)), 43 characters), or `{ account }` (1 to 100 characters of `[A-Za-z0-9-]`, any letter case: a name of the account's address, as in its API endpoint) |
| `reach` | optional, `{ id }`, 1 to 128 characters of `[A-Za-z0-9_-]`: stored with the context, and honoured by the relationship reach methods: the roster and the reach access of the sessions of this authorization (and of the accesses they create) are held to that one roster id (`components/cmc/README.md` § "Relationship reach") |
| `display` | optional, texts by language for the consent screen (at most 8 languages, 300 characters each) |

The whole answer is at most 4096 bytes of JSON; a bound exceeded is a
contract error (`server_error`), never a truncation. Members outside the
contract are dropped.

- **Sealed in the state.** The verified answer travels to the consent steps
  inside the signed state, encrypted (AES-256-GCM, a key derived from
  `oauth.stateKey`, bound to the client and the PKCE challenge): the state is
  a URL parameter the user-agent and the app can read, the launch is not.
- **The grammar.** `parse` gets `launch: { context, reach? }` for the request
  (never for the client's maximum set, so a launch cannot lift the client's
  ceiling), at `/authorize` and when the offer is re-derived at `/offer` and
  `/accept`; `parse` must stay deterministic in (scope, client, launch).
  The offer it derives (permissions, labels, texts) is answered by `/offer`
  before sign-in to whoever holds the state, an account the launch is not
  bound to included: subject-specific text belongs in `display` (bound
  account only), and the permissions must not name the subject.
- **Display.** The signed-in `/oauth2/authorize/offer` answers
  `launch: { display? }`, for an account the launch is bound to (or any
  account when it has no binding). Signed out, nothing of the launch is
  answered.
- **Binding.** With `subjectBinding`, an account that does not match is
  refused at the signed-in `/offer` and at `/accept` (`403 access_denied`,
  `reason: "launch-wrong-account"`), before anything is written; the launch
  stays usable by the right account. The core recomputes the digest from the
  signed-in account's internal id: the extension never learns who signed in.
  With `{ account }`, the core resolves the name with its own users index at
  each check, as it routes a request: it passes when the name designates the
  signed-in account now (its username, an alias of one of its accesses, one of
  its address aliases, or a former username it still holds). An unknown name,
  another account's name and an alias released meanwhile all get the same
  refusal; a lookup that fails answers `server_error`, never a pass. The name
  stays in the sealed state: it is not stored on the session, the refresh row
  or the audit. Use the digest form whenever the launch's issuer holds the
  account id; with the name form, keep `exp` to minutes (a username freed by
  an account deletion may be registered again by someone else). Bind whenever
  the context names a subject.
- **One consent.** `/authorize` refuses a launch already used
  (`invalid_request`, "launch already used"); `/accept` burns it last, once
  every other check passed and just before the consent is written (two
  concurrent consents: one wins, the other is refused with `launch-used`). A
  consent that fails after that point leaves the launch used: the app starts a
  new one.
- **Where it is kept.** The session minted at the consent records
  `clientData.oauth.launch = { context, reach? }` (server-owned: the owner's
  `accesses.create` and `accesses.update` cannot set, change or remove it), and
  so does every session minted from it: the refresh chain (its refresh row
  carries it too, so the chain keeps it after its session is gone), the
  token exchange's derived session, and any access a session creates. A
  re-authorization without `launch` makes sessions without one; earlier chains
  keep theirs until they end. On the wire (`access-info`, `accesses.get`, the
  create, update and `checkApp` answers) only the account's personal access
  reads `oauth.launch`: the session, an access it created and that access's
  holder read the access without it (the other `oauth` members kept).
- **The hooks.** `tokenResponse`, `idTokenClaims` and `introspectionClaims`
  get `ctx.launch` (frozen), at the code exchange, at refresh, at the token
  exchange and at introspection; so do `echo` and its own re-parse. No core
  member of a token or introspection answer carries the launch: the hooks
  decide what to say of it.
- **Audit.** `oauth.consent.shown` and `oauth.consent.granted` record
  `launch: true` and `launchId` (the first 16 hex characters of SHA-256 of
  `burnId`), `granted` also `launchReach: true` when the launch has a reach;
  the refusals record their reason (`launch-refused`, `launch-used`,
  `launch-expired`, `launch-wrong-account`). Never the context nor `burnId`.

### The grant's state

`scopeGrammar.grantState` (optional) gives each registry grant a state: any
JSON value (or `undefined`, no state) computed from the grant's permissions
once a consent has settled them, at the first consent and at every
re-authorization, where it **replaces** the previous one. It is not computed
again at a refresh, nor when the account owner narrows the grant. The core
stores it on the grant (`clientData.oauth`, which only the server writes: the
owner's `accesses.update` cannot change it) and hands it back as `grantState`
to `echo` and to every hook (`tokenResponse`, `idTokenClaims`,
`introspectionClaims`). A state whose JSON exceeds 16 KiB, that is not
JSON-serialisable, or a hook that throws or does not settle in time fails the
consent with `500 server_error` and leaves the grant unchanged. **The state is
advisory**: `permissions` in each context is what the session holds now (the
owner may have narrowed the grant since the state was computed), the echo is
checked against `permissions` only, and anything derived from the state must
be intersected with them.

- `permissions` in the `grantState` context are the WHOLE grant after the
  consent (the composed re-consent, the kept restrictions and the client's
  default forbids included), while `requestedTokens` are the grammar tokens of
  THIS request only: derive the state from `permissions`.
- `null` is a value (stored, handed back as `null`); `undefined` means no state
  and removes a stored one.
- An extension that drops the hook, or is renamed (the state is stored under
  the extension's `name`), leaves every grant without a state until that
  user's next consent; grants made before the hook existed have none either.
  Hooks must handle `grantState === undefined`.
- The state handed to the echo and the hooks is frozen.

### Scope rules the core enforces

- A registry client's registered `scope` is its **maximum scope set**, parsed
  by the same grammar. A request beyond it answers `invalid_scope`.
- Whatever the grammar answers, the core refuses (`invalid_scope`) account and
  system streams, every stream (`*`), the `manage` level, an exclusion mask
  (level `none`), two permissions on
  one stream in one offer, a token the client did not send, an offer of
  more than 1000 permissions, an offer over 256 KiB of JSON (labels and texts
  included) and malformed `entryGroups` (below). It removes `defaultName` /
  `name` from the offer: a registry consent never creates a stream.
- One exception to the account-stream rule: a registry client's offer may name
  streams of the account's `:_cmc:apps:` tree at `read` (exactly), never the
  tree's root nor a `chats` / `collectors` segment, only together with
  `relationshipReach: allowed` in the same offer and only when the client is
  registered for that feature (`--allow-feature relationshipReach`, § 3b). For
  such a client the entry gives no read of those streams: it designates the
  relationships (those whose scope stream is the named stream or below it) the
  client may list and reach through `cmc.reachRoster` and `cmc.reachAccess`
  (`components/cmc/README.md` § "Relationship reach"); `cmc.reachId`, which
  needs a read of the relationship record, answers such an access 404. An access under a
  registry client's consent (its grant, its sessions, the sessions derived from
  them and the accesses they create), and any OAuth session that holds
  `relationshipReach`, reads, lists and writes nothing under `:_cmc:`, whatever
  its permissions; sessions of an app-account client are unchanged. Sessions
  and the accesses they create record their lineage
  (`clientData.oauth.lineage`: `registry`, `cmc` or `access`, written by the
  server only). `relationshipReach: allowed` in an offer of a client not
  registered for it is refused (`invalid_scope`), request and registered scope
  alike. A consent that drops the feature while keeping such an entry leaves an
  entry with no use: the extension's echo should then not name it.
- These offer checks hold on every parse: the registered scope's (a
  registered scope over a bound refuses every request of the client, and the
  boot check warns about it) and the echo's (a failure there comes after the
  consent: the code exchange, a refresh and an introspection answer
  `server_error`). The registered scope's offer is never shown: an extension
  should emit no labels, groups or texts for it.
- The core owns two scope tokens and never hands them to the grammar:
  `offline_access` asks for a refresh token (granted only when the client is
  registered for the `refresh_token` grant), `openid` asks for an `id_token`
  and is refused (`invalid_scope`) unless `oauth:signingKeys` lists a key
  (§ 2).
- DPoP-bound tokens are not available to registry clients (a DPoP proof at
  `/oauth2/token` is refused with `invalid_request` before the code or refresh
  token is used), nor is `client_credentials`, except for a client bound to one
  account (below, "Client credentials for a client bound to one account").
- A client registered with audiences (`--audience`) must name one of them in
  the `aud` parameter of `/oauth2/authorize`, or in its RFC 8707 spelling
  `resource` (a trailing slash and the case of the scheme and host are
  ignored), else `invalid_target`.

### Resource indicators (`aud` / `resource`)

`/oauth2/authorize` (GET and POST) takes the resource server a session is
for as `aud` or as `resource` (RFC 8707): one parameter with two spellings,
the same rules, the same stored value. **One resource per authorization**:
the parameter given twice is refused (HTML 400, no redirect); a client that
needs tokens for two resource servers runs two authorizations. `aud` and
`resource` given together must name the same resource (else
`invalid_request`). Every audience refusal answers `invalid_target`: missing
on a client registered with audiences, not one of them, or malformed. The
description never lists the client's audiences. Two values name the same
resource when they are equal once a trailing slash is removed and the scheme
and host are lower-cased (RFC 3986 § 6.2.2.1); the path and query compare as
written (`/Mcp` is not `/mcp`), and no other normalisation applies (no
percent-decoding, no default port).

- **Client with registered audiences** (`--audience`): the value must be one
  of them; the registered spelling is stored.
- **Client registered for any audience** (`--any-audience`), and an
  application-account client (no audience list): a value is optional; when
  given it must be an absolute ASCII `https` URL (an internationalised host
  in its punycode form) without fragment, user information or backslash
  (`http` only on a loopback host: `localhost`, `127.0.0.1`, `[::1]`), at
  most 512 bytes, and is stored as given. The audience is then chosen by the
  client: only the resource server's own check of introspection `aud`
  protects it. The registered list is the recommended setting.

**Per-user addresses.** A registered audience whose host starts with the
literal label `{username}`, e.g.
`https://{username}.example.com/adapter/calendar/api`, names each account's
own address (the `{username}` marker of `service:api`). Exactly one
`{username}`, as the first host label, with at least one label after it; the
rest follows the usual rules (`https`, no fragment, no user information; no
percent-escape nor an explicit `:443` in the host part); at
most 462 bytes, so every address it names fits the 512-byte cap. Any other
placement (`https://example.com/{username}/...`, `x.{username}.example.com`,
`{username}-x.example.com`, twice) is refused when the client is written,
with a message naming the accepted form.

- **Matching, at `/oauth2/authorize`.** Exact entries are compared first: a
  value equal to one is that entry and is bound to no account, even when a
  per-user entry would also read it (so `https://auth-ch.example.com/...`
  listed exactly stays a region address beside a per-user entry). Then the
  per-user entries, in list order: the value matches when, compared as above,
  it is `https://`, a label of account-name shape (5 to 60 characters,
  lower-case letters, digits and inner hyphens), then the entry's text after
  `{username}`. The stored audience is the entry with that label (host
  lower-cased, path and query as the entry writes them). No user is known
  here: the label is checked for its shape only, and `login_hint` never binds
  it. A value that matches nothing is refused as any other (`invalid_target`,
  no list named).
- **Binding, at consent.** The signed-in `/oauth2/authorize/offer` and
  `/oauth2/authorize/accept` (registry and application-account clients
  alike) refuse a per-user audience whose label does not name the signed-in
  account: **403 `access_denied`**, `error_description` "the requested
  resource names another account's address", `reason:
  "audience-account-mismatch"`, before anything is written, audited as
  `oauth.consent.refused` with that reason and no username. The label names
  the account when it is its **current** username, or one of its address
  aliases this consent may bind (next item), and is not a name the platform
  answers itself: a service host (`reg`, `access`, `mfa`), a core id, a
  `dns.staticEntries` name or an OAuth issuer label of any core, a runtime DNS
  record or a hosted site. Such a name is refused even for an account that
  holds it (an account older than the name). One reason for every refusal, so
  the answer says nothing about whether an account exists. An authorization
  whose audience the client's list no longer holds (the list changed since
  `/oauth2/authorize`) is refused `400 invalid_target` (`reason:
  "audience-not-listed"`, audited with that reason) at the signed-in
  `/oauth2/authorize/offer` and at `/oauth2/authorize/accept`: restart the
  flow; a client row deleted meanwhile is refused the same way. Nothing is
  written. A registry client edited meanwhile (`oauth-client update`) is
  answered earlier: its consent is already out of date (`400
  invalid_request`, `reason: "consent-out-of-date"`, § 1d), so
  `audience-not-listed` answers a list changed under the same client version,
  or an application-account client.
- **Address aliases.** The account owner mints address aliases
  (`account.addressAliases.create`, personal token, at most 10, see
  `docs/api.md`): names of the shape `a-` + 8 letters or digits, routed to the
  account's core like its username. A consent at
  `https://<alias>.example.com/...` binds the alias when the account holds it
  and no access does, or when this client's grant holds it already (a
  re-authorization at the same address); the registry grant then **adopts** it:
  the grant and every session of it carry it as their alias, whatever the
  client's `subjectType`, so `sub`, `api_base`, the token's address and the
  audience are that one name, and the tokens are used at that address only.
  One grant per address alias: another account's alias, a minted access
  alias (`r-`) and a former username are refused `audience-account-mismatch`;
  so is an alias another grant holds, except to its owner, who is answered
  `address-alias-held` (the owner lists the alias and its holder anyway, so
  that tells nothing new; the owner releases it by deleting the alias or
  withdrawing that app). Of two consents racing for the same unheld alias, the
  loser is refused `address-alias-held` when it reads the winner's grant
  already written, `audience-account-mismatch` when it loses the write itself;
  nothing is written for it either way. The signed-in `/offer` answers
  `addressAlias` (the name the app will know the account by); over a current
  grant that carries another alias, or none, the consent is a change of
  subject (`subjectChange`, `pseudonym` to `pseudonym` included; § 1d "Change
  of subject mode"), and the replaced grant's alias is released with it. A
  consent at the username's address over a grant that adopted an address
  alias is a change of subject too (the adopted grant's tokens are used at the
  alias only): acknowledged, the grant is replaced, a `pairwise` client's new
  grant gets a minted alias, a `public` one none, and the address alias is
  released. With an exact audience, or none, the client's `subjectType`
  decides as for any aliased grant (a `pairwise` client's consent joins it).
  Withdrawing the grant, or the owner deleting the alias
  (`account.addressAliases.delete`, which releases the name and then
  withdraws the grant), releases it. A grant that expired, or that predates
  its client's revoke (a client deleted and registered again), is replaced at
  the next consent without releasing its address alias, so a consent at that
  address adopts it again. An application-account client is refused an
  address alias at `/accept` (its grant carries no alias; its `/offer`
  answers registry consents only). The token exchange accepts the alias its
  subject's grant adopted.
- **After a username change.** A chain authorized before keeps its audience
  (it is fixed at authorization and copied on refresh), and its token exchange
  keeps working too (the former name stays the account's until the account is
  deleted); a new authorization at the former address is refused
  `audience-account-mismatch`. The account app shows the current address.
- **From there on nothing changes:** the audience is a plain string on the
  code, refresh and session rows, `aud` at introspection, `ctx.audience` for
  the hooks, refused at the data API under `oauth:audienceBoundSessions`.
  The issuer stays the configured one (a per-user host is a resource), unless
  `oauth.perUserIssuer` is on (§ 2 `perUserIssuer`): then an authorization
  made at the account's host is issued by that host and names a resource on
  it only.
- **Any-audience clients** have no list, hence no per-user entry and no
  binding: a per-user-shaped value is stored as given, bound to nobody.
- A per-user audience assumes per-user hosts (the DNS topology). On a dnsLess
  core it names addresses no request reaches.

The chosen value is answered as `aud` by `/oauth2/introspect` (a resource
server checks it names itself) and handed to the extension's hooks as
`ctx.audience`; the token response carries no `aud`, and the id_token `aud`
stays the client id. `/oauth2/token` accepts `resource` (RFC 8707 § 2.2) on
the authorization-code and refresh-token grants: it must name the resource
the authorization named (compared as above), else `invalid_target`; on the
code grant the code is then used up like any other binding failure, on the
refresh grant the refresh token stays usable. A code without an audience
takes no `resource`. A refresh token issued without an audience (any chain
from before this release) ignores `resource` and stays unbound until the
user re-authorizes. An app-account client's `client_credentials` ignores
`resource`; a client bound to one account accepts only its own audience there.
Nothing is added to the discovery document (RFC 8707 registers no metadata).
On the token exchange (§ 1e), `resource` keeps its RFC 8693 meaning, the
target of the requested token (it must name this server); where the subject
token was presented is `subject_token_resource`, which must be that token's
`aud`.

### The token response `scope` (the echo)

The `scope` of a registry client's token response is the grammar's `echo`
over the permissions actually minted, so it narrows when the user unticked
part of the offer or the grant was narrowed later. The core checks the echo by
parsing the echoed string again with the same grammar, as a request:

- it **may** name tokens the client did not request (a narrowed token after a
  partial consent, a per-stream token, a marker that expands to no
  permission);
- it **may not** claim a stream or a level the session does not hold: a
  stream is held only by an entry on the same stream (no inheritance through
  the stream tree, and a stream held at `none` is not held); a feature entry
  is held by the same entry, and a `forbidden` one always passes. Such an echo
  fails the token request with `500 server_error` and is logged; a refresh
  refused this way leaves the refresh token usable once the extension is
  fixed;
- it should name all the reach the session holds: an echo that leaves a held
  stream unnamed is logged as a warning, not refused;
- at most 1000 tokens, and never `openid` or `offline_access` (the core adds
  those itself).

The permissions handed to the echo (and to the hooks, as `ctx.permissions`) are
the minted ones. Next to stream entries and `{ feature, setting }` entries they
may hold `{ feature: 'forcedStreams', streams: [<streamId>, ...] }`, which has
no `setting`: a session that keeps the forced streams of an access migrated
from v1 (a token exchange of such a shared access, or a grant holding them)
reads an event only when it sits in every one of those streams, whatever its
stream entries say. The echo need not name it (it is not reach), and a grammar
or hook must not assume every feature entry carries a `setting`.

### What the app receives

The token response carries the core fields, `apiEndpoint` (not for a
pseudonymous grant, see below), the client's static `--extra` fields, then the
fields of the extension's `tokenResponse` hook and, at the code exchange of a
request granted `openid`, an `id_token` (§ 2 `signingKeys`; never on refresh).
The subject handed to the extension (and every hook field built on it, the
`id_token` `sub`, the introspection `sub`) is the user's **internal id**: not
the username, and not routable (it does not address the account); for a
pseudonymous grant it is the grant's alias.

### Pseudonymous subjects

A `pairwise` client (§ 3b `--subject-type`) always gets a pseudonymous
subject; a `public` client gets one when the grammar's offer asks for it
(`randomAlias: true`). Such a consent makes an **aliased grant**: the grant
carries a routable alias (`r-` and 8 characters), one per user and client,
kept across refreshes and re-consents, and every session minted under it
carries the same alias. The app knows the account by that alias only:

- the subject of its token responses, of the extension hooks, the `id_token`
  `sub` and the introspection `sub` are the alias;
- its token responses carry no `apiEndpoint`; the session's `access-info`,
  its own `apiEndpoint` (`accesses.getOne`), the introspection `api_base` and
  every access it creates (which carry the alias too) name the alias. The
  account's username reaches the app in no answer;
- the grammar's `echo` is told whether the subject is an alias (`aliased` in
  its context).

**Alias-bound addressing.** An aliased access (a session of an aliased grant,
an access created with `randomAlias`, or one created by such an access) is
accepted only on requests addressed by its alias: `https://<alias>.<domain>/…`
or `/<alias>/…`, the socket.io namespace `/<alias>`, the high-frequency series
URLs and attachment downloads. At the username, a former username or another
access's alias it is refused, answered like an unknown token. An access
without an alias is accepted at the account's own names and refused at an
access's alias; the owner's personal token is accepted at any of them.
**Sign-in and password reset are refused at an access alias**
(`POST /<alias>/auth/login` and `POST /<alias>/account/request-password-reset`
answer `400 invalid-operation`, whatever the credentials, before any password
check).

The alias is released when its last holder is deleted: deleting one session
keeps it (the grant and the other sessions hold it); deleting the grant, a
change of subject mode, a refresh-token reuse or the account's deletion
releases it, and a later consent gets a new one. Revoking a token
(`/oauth2/revoke`) or the retirement of a session on refresh keeps the alias
with the grant.

### Client credentials for a client bound to one account

A registry client registered with `--account-binding` (§ 3b) serves one
account: the account the operator names with `bind`. No account can consent
to it before; any other account is refused after.
With its key it then obtains, without a user present, a session of at most
five minutes holding what that account's grant holds (or less, by `scope`),
issued for the client's single resource server and usable only through that
resource server's token exchange (§ 1e). The session ends with the grant.
Only the operator can release the binding.

**Who.** A registry client with `--account-binding`: `private_key_jwt` only
(no secret), exactly one `--audience` (no `{username}` entry, never
`--any-audience`), `--grant-type authorization_code` (the bound account's
consent) and `client_credentials`. Without the flag a registry client cannot list
`client_credentials`. The flag is a vetted field (a change puts an active
client under review); withdrawing it stops new sessions, those issued end
within their five minutes.

**The binding.** The operator names the account with
`bin/oauth-client.js bind <clientId> --username <name>` (on the account's
home core); that is the one way to bind it, and the account then consents as
usual. A consent never binds: while no account is bound, every consent is
refused at `/offer` (signed in) and at `/accept`: `403 access_denied` with
`reason: 'client-not-bound'` (the boot logs a warning for such a client).
Another account than the bound one is refused the same way with `reason:
'client-bound-elsewhere'`. Either refusal writes nothing and is audited with
the attempting account on the platform trail. A binding made by a first
consent in 2.0.0-rc.111 is honoured as it is. **Upgrading from 2.0.0-rc.111:**
before the upgrade, run `show <clientId>` for each client registered with
`--account-binding` and `bind` every one that prints `not bound yet`; after
it, such a client's consents are refused and its refresh tokens and codes
answer `invalid_grant` (see below), which ends their chains for good. A developer-portal registration
cannot carry the flag: only the operator CLI sets it. The binding outlives the grant: when the
account deletes its grant, nobody else can take the client meanwhile, and
the account's next consent is served again. It is its own platform key
(`oauth-client-binding/<clientId>`: the account's user id and the core it
was made on, never a username), so a client revoked and registered again
under the same id serves the same account; that account still has to consent
to the new registration (a grant given before the registration in force,
`registeredAt`, never serves it, and a revoke tombstone of a bound client is
kept while the binding lives). The operator releases it with
`bin/oauth-client.js unbind <clientId>` (§ 3b), then runs `purge-grants` when
the former account's grant must end too; `show` prints it. An erased account
leaves its binding in place (the client then answers `invalid_grant`): the
operator releases it with `unbind --force`.

**After an unbind.** The refresh grant and the code exchange of such a client
read the binding (one platform read, for these clients only): absent, or
naming another account than the session's, they answer `invalid_grant` on
every core (audited as `oauth.token.revoked`, reason
`client-not-bound-to-account`), and a refused refresh ends that chain. So the
former account's refresh tokens stop working at once, its sessions already
issued end within the client's access-token lifetime, its `client_credentials`
sessions within their five minutes, and `purge-grants` removes its grant and
rows. An unreadable binding is a server error, never read as unbound.

**Request.** `POST /oauth2/token`:

| Parameter | Rule |
|---|---|
| `grant_type` | `client_credentials` |
| `client_assertion`, `client_assertion_type` | required: the client's `private_key_jwt` assertion (`client_id` optional next to it); a secret, or no assertion, is `401 invalid_client` |
| `scope` | optional, in the extension's grammar, within the client's registered scope; absent: everything the grant holds; no `openid` nor `offline_access` (`invalid_scope`) |
| `resource` / `audience` | optional; when given, the client's one audience (else `invalid_target`) |

**Checks, in order.** The assertion (`jti` single use, `aud` the token
endpoint, a `jku` header other than the registered `jwks_uri` refused); the
client active (`unauthorized_client`; a client ever revoked is read at the
leader); the binding (none: `invalid_grant` "no account is bound to this
client"); the bound account on this core (another core: `421 wrong_core`
with `coreUrl` when that core's URL is known, else `invalid_grant`; bound on
this core and unknown here, an erased account: `invalid_grant`); the
account not suspended, its live registry grant for the client, made after
the client's last revoke and its current registration (else `invalid_grant`); `oauth.audienceBoundSessions`
on this core (else `unauthorized_client`, and a server log line: with it off
the session would open the data API directly, which this grant never gives);
the scope (`invalid_scope`, also when it leaves no stream of the grant).

**What the session holds.** The scope's permissions met with the grant
through the stream tree, the refresh of a session's rule: never more than the
grant, its forbidden features (a registry grant's default forbids included)
reach the session.

**Reuse.** The same scope again answers **the same token** while it has more
than a minute left and holds what the grant gives now (its expiry is not
moved). With a minute or less left, a new session is minted and the old one
runs to the expiry it was issued with (a token is never ended before its
`expires_in` by another request of the same scope); a session that no longer
holds what the grant gives, or was made before the client's last revoke, is
deleted. At most 16 scopes with a live session per grant (one scope holds two
sessions while its old one runs out; `invalid_request` "too many sessions for
this client"). A request that races a change of the grant answers
`invalid_grant` and leaves no session.

**Response** (`Cache-Control: no-store`): `access_token`, `token_type:
Bearer`, `expires_in` (300 at most, or the client's shorter access-token
lifetime), `scope` (the extension's echo), the client's `--extra` fields and
what the `tokenResponse` hook adds (`ctx.grantType` is `client_credentials`,
`ctx.audience` the client's audience, no launch). No `apiEndpoint`, no
`api_base`, no `refresh_token`, no `id_token`.

**The session.** An ordinary session of the grant: named `oauth:<clientId>`,
`clientData.oauth.dataGrantId` the grant, `clientData.oauth.audience` the
client's audience, `clientData.oauth.clientCredentials: true`. So everything
that ends or narrows a grant applies: the grant deleted (the session and the
sessions a resource server derived from it end at once), the owner narrowing
it (re-cut at once), the client revoked, suspended or purged, the account
suspended. Introspection and RFC 7009 revocation work as for any session; the
resource server's token exchange takes it as any session issued for its
audience.

---

## 1d. Consent for registry clients

### Offer by reference

For a registry client, the signed `state` sent to the consent UI carries only
the **digest** of the consent offer, not the offer itself. The consent UI
fetches the offer with:

```
POST /oauth2/authorize/offer
{ "state": "<signed state>" }
```

which answers (unauthenticated like `/oauth2/authorize`, `Cache-Control:
no-store`):

```json
{
  "client": { "clientId": "…", "clientName": "…", "logoUri": "…", "clientUri": "…", "policyUri": "…", "tosUri": "…" },
  "offer": { "allowUserChoice": false, "permissions": [ … ], "randomAlias": false, "entryLabels": { … }, "entryGroups": [ … ] },
  "scope": [ "…" ]
}
```

`offer.entryLabels` (display labels, values `{ [lang]: text }`),
`offer.entryGroups` and the offer texts come from the grammar and are passed
through unchanged. Both name entries by **entry key**: `s|<streamId>|<level>`
or `f|<feature>|<setting>`, or the level-less `s|<streamId>` / `f|<feature>`,
which name the entry at whatever level the screen shows it (a consent UI
looks up the exact key first, then the level-less one; the stream id is
matched as spelled). `entryGroups` is an ordered array (the display order of
the groups; inside a group the entries are shown in the order of the offer's
`permissions`, not of `entries`)
of `{ "key": "…", "label": { "<lang>": "…" }, "entries": [ "<entry key>", … ] }`:
at most 64 groups, a `key` of 1 to 64 characters unique in the offer, labels
of at most 16 languages and 200 characters each, entry keys of at most 300
characters, at most 1000 entry keys in all, none in two groups; the core
refuses an offer that breaks these rules (`invalid_scope`, detail logged on
the server). A group may name entries the offer does not hold (a stream the
user's grant holds outside the request falls into its group on a
re-consent); an entry no group names is shown ungrouped. Grouping is display
only: it is part of the offer's digest and of `shownDigest`, never removes
an entry from the screen, and `/oauth2/authorize/accept` still takes a flat
`grantedPermissions`. The signed-out `/offer` answers the request as
parsed, never the composition: client defaults
(forbidden features) and the current grant appear only on the signed-in
composed offer, which is the authoritative screen (next section). `/offer` and `/oauth2/authorize/accept` re-derive the offer
from the request; a state whose client or grammar changed since
`/oauth2/authorize` is refused with `invalid_request` (or `invalid_scope` when
the new registration no longer covers the request): restart the flow.
App-account clients keep the offer inside the state, unchanged.

`/oauth2/authorize/accept` accepts only the account owner's **personal**
token; another token of the user answers `403 access_denied`.

### Composed re-consent (`shownDigest`)

When the user already has a grant for the client, the consent screen should
show the grant and the request together, so a later request for a subset never
silently strips what the user granted before. The consent UI posts the user's
credentials to `/offer`:

```
POST /oauth2/authorize/offer
{ "state": "…", "username": "…", "userToken": "<the owner's personal token>" }
```

and receives the **composed** screen (never cached): one entry per stream at
the level covering both the grant and the request; entries already granted
flagged `currentlyGranted: true` (a stream entry also with `currentLevel`, the
level held now); on a re-authorization, a stream entry the request names
flagged `requested: true` (display only: a consent UI can show the streams the grant holds outside the
request apart from the ones asked now); a new `optIn` entry left unticked; the grant's forbidden
features shown, locked; a feature the request asks to allow but the client's
grants forbid by default (see "Registry grants" below) shown as the locked
forbid it becomes. The core's other default forbids are not listed: they are applied
after every consent. Beside it: `shownDigest` (opaque: never parse it, only
post it back), `currentGrant: { "subjectMode": "account" | "pseudonym" } |
null`, `subjectChange` and `authenticated: true`. A token that is not the
owner's personal token gets the request alone plus `authenticated: false`
(`authenticated` is absent when no sign-in was attempted). "Held" counts the
stream tree: a requested stream the grant reaches through a held ancestor
(or `*`) at a level covering the request is shown at that level, flagged
`currentlyGranted` with `currentLevel`, so a request for less below a held
stream never lowers what the grant gives it (the session is still cut to the
requested level). Once accepted, that row is an entry of the grant like any
other: it counts against the client's entry ceiling and keeps its level if
the owner later lowers the ancestor. Under an exclusion mask of the grant,
wider than what the grant gives it, or not created yet, it is a new entry. A stream held at `read` (by its own
entry or through the tree) and requested at `create-only`, or the reverse,
cannot be covered by one level and answers `invalid_scope` with
`reason: "permission-level-conflict"`.

On `POST /oauth2/authorize/accept` the consent UI then sends `shownDigest`
with the user's choice (`grantedPermissions`):

- **With `shownDigest`**: the grant becomes **exactly** what the user ticked
  (unticking narrows it), keeping the grant's forbidden features and
  exclusion masks. The session minted (and its refresh chain) is cut to the
  request: the ticked streams the request names, through the stream tree (a
  ticked stream below a requested one counts), each at the lower of its
  ticked level and the requested one; the ticked features are kept. The
  other ticked streams stay on the grant for later requests, and the token's
  `scope` names only what this session holds. A requested stream below a
  ticked held one is in the session only when its own entry is ticked (the
  held parent alone does not bring it in). A consent that keeps none of the
  requested streams answers `400 invalid_scope` with
  `reason: "request-no-reach"`, before anything is written. Sessions minted
  earlier keep their own chain. `requested: true` names entries by stream id
  while the session is resolved through the stream tree: a consent UI must
  not tell the user that an unflagged held stream stays out of the session
  (one below a requested stream is in it). A `shownDigest` that no longer matches (the grant, the
  client or the grammar changed meanwhile) answers `400 invalid_request` with
  `reason: "consent-out-of-date"`: restart the flow.
- **Without `shownDigest`** (a consent UI older than this mechanism): the
  consent is **joined** into the grant per stream and never narrows it (a
  stream the grant reaches through the tree is written at the level covering
  both).
  Per-stream narrowing on re-consent needs a consent UI that posts
  `shownDigest`.

Both fields are ignored for app-account clients. A registry consent must keep
at least one stream entry (`reason: "keep-one-stream"`; refuse instead).

### Change of subject mode

When the request's subject mode (the user's id, or a pseudonym) differs from
the current grant's, `/offer` reports `subjectChange: { "from", "to" }` and
`/accept` requires both `shownDigest` and `acknowledgeSubjectChange: true`,
else `400 invalid_request` with `reason: "subject-change-unacknowledged"`.
Once acknowledged, the old grant is withdrawn (its sessions and refresh chains
end, its alias is released) and a new one is made; `oauth.consent.granted`
carries `subjectChange`. A change of a client's `--subject-type` reaches each
user this way at their next consent (§ 1c, pseudonymous subjects).

### `reason` on `/oauth2/authorize/*` errors

An error body of `/oauth2/authorize/*` may carry an optional machine-readable
`reason` beside the OAuth `error` and `error_description`. Match on `reason`,
never on the wording; render errors without one generically.

| `reason` | Meaning |
|---|---|
| `consent-out-of-date` | the screen the user saw is no longer current: restart the flow |
| `subject-change-unacknowledged` | a change of subject mode was not acknowledged |
| `permission-level-conflict` | a requested level conflicts with the grant's (`/offer` and `/accept`) |
| `keep-one-stream` | a registry consent kept no stream |
| `consent-widens-offer` | the kept subset would widen the offer through the stream hierarchy |
| `grant-too-large` | the grant the consent would leave is above the client's `--max-entries` ceiling (`/offer` and `/accept`) |
| `request-no-reach` | a composed consent (with `shownDigest`) kept none of the streams the request asks for: the session would hold only streams the app did not ask for |
| `audience-account-mismatch` | 403 `access_denied`: the requested resource is a per-user address that does not name the signed-in account (§ 1c); the signed-in `/offer` and `/accept` |
| `address-alias-held` | 403 `access_denied`: the requested resource is one of the signed-in account's own address aliases, which another access (another app's grant) holds (§ 1c); the signed-in `/offer` and `/accept` |
| `audience-not-listed` | 400 `invalid_target`: the client's list no longer holds the resource the authorization named, or the client is gone: restart the flow (§ 1c); the signed-in `/offer` and `/accept` |
| `launch-wrong-account` | 403 `access_denied`: the authorization's launch is bound to another account (§ 1c "Launch context"); the signed-in `/offer` and `/accept` |
| `launch-expired` | 400 `invalid_request`: the authorization's launch expired: the app starts a new one; `/accept` |
| `launch-used` | 400 `invalid_request`: a consent was already made with this launch; `/accept` |

### Registry grants and their sessions

- The durable consent record of a registry client is an app access named
  `oauth-grant:<clientId>` on the user's account (no expiry; one the owner let
  expire is replaced at the next consent). A grant withdrawn between consent
  and code exchange answers `invalid_grant` at `/oauth2/token`.
- **Registry grants forbid the `webhooks`, `secretSharing` and
  `accessCreation` features by default**, unless the client row allows the
  feature
  (`--allow-feature`, § 3b). The core applies these forbids at every consent
  and the sessions carry them. They are not part of the offer the grammar
  answers, so the signed-out offer does not show them; the signed-in composed
  screen shows one, locked, only when the request asks to allow that feature.
  Allowing a feature later does not lift the forbid on grants that already
  carry it: a forbid on a grant is kept by every re-consent, only the owner
  can remove it. **`accessCreation` is forbidden by default since the release
  that introduced it**: a client whose sessions create accesses, webhooks or
  CMC capability requests (invites) must be updated with `--allow-feature accessCreation` BEFORE that release is
  deployed, or each user's next consent locks the forbid onto their grant.
- **Exclusion masks (a stream at level `none`) never come from a consent.** A
  consent offer carrying one is refused (from the extension's grammar:
  `invalid_scope` at `/oauth2/authorize`; at `/oauth2/authorize/accept`:
  `400 invalid_scope`, "consent offer is invalid"). A registry grant holds masks only when the account owner edited
  the grant access (`accesses.update`), besides the restriction the core adds
  to every app access when it loads one (`:_system:account` at `none`). They
  narrow what the client reaches, are kept by every re-consent and do not
  count against `--max-entries` (§ 3b).
- **In any consent offer, a forbidden feature is mandatory** (it cannot be
  unticked, whatever the offer says); one marked `optIn` is refused. This
  holds for OAuth and CMC offers and for the `consent` sidecar of an auth
  request on `/reg/access`.
- **A change to a grant reaches its live sessions at once.** When a grant's
  permissions change (a re-consent, the owner's `accesses.update` on a
  registry or CMC grant, a CMC consent scope update), each live OAuth session
  of the grant is re-cut to what its next refresh would mint: its chain's
  consent under the grant as it now stands (narrowed, or widened back, never
  beyond either). A session left with no reach is deleted; its chain's next
  refresh is then refused (`invalid_grant`) unless the owner widened the grant
  again before it.
- **What a session creates belongs to the grant.** A shared access an OAuth
  session creates (possible only when the grant allows `accessCreation`) is
  stamped with the session's grant (`clientData.oauth.dataGrantId`; its
  `createdBy` stays the session). When the grant's permissions change, after
  the sessions, each live such access is narrowed to what the grant still
  reaches (through the stream tree), never widened; one left with no reach is
  deleted. Deleting the grant deletes them, whichever session created them and
  whether that session has expired or been retired since. Accesses a session
  created before this binding existed are matched by their `createdBy`. A
  stream the grant no longer reaches as a whole is dropped from such an access,
  even when the grant keeps a stream below it. Its `clientData` can be edited
  key by key, not wiped (`clientData: null` is `403`).
- **`clientData.oauth` is server-owned.** OAuth session accesses
  (`name: "oauth:<clientId>"`, `createdBy: "system"`) carry
  `clientData.oauth = { dataGrantId, chain }`, the link to their grant and
  their chain's consent, plus `audience` when the authorization named a
  resource server, and, on a derived session (§ 1e),
  `exchange = { subjectClientId, subjectAccessId }`; the accesses they create carry
  `clientData.oauth = { dataGrantId }`; a registry grant carries
  `clientData.oauth = { grantOf, extensionData? }` (its client, and the
  grant's state under the extension's name). `accesses.create` refuses an access carrying
  `clientData.oauth`, and `accesses.update` refuses any change to it
  (`403 forbidden`); sending it back unchanged passes.

### Current validation of the apps an account granted

An account app shows, for each app the account granted, the badge the consent
screen would show now: `POST /oauth2/clients/validation`, signed in with the
account's personal token (`username` + `userToken` in the body, or the token in
the `Authorization` header), body `{ "clientIds": [...] }` (at most 50 stored
client ids). It answers
`{ "clients": { "<clientId>": { level, publisher?, validatedAt?, served } } }`
(the `validation` block of the consent offer, plus `served: false` when the
client is refused now: suspended, under review, not served in this region,
a developer client under `mode: curated`, or its level's policy is `refuse`).

- Only the clients the account's accesses were minted for are answered, told
  by the server-owned stamps of `clientData.oauth` alone: a consent grant's
  `grantOf`, or an `app` session `oauth:<id>` carrying its `dataGrantId`;
  never an access name the account chose. Unknown, removed and not-held ids
  are all left out: the route does not reveal which clients exist.
- A token obtained through account delegation is refused (`403`), an expired
  personal token too (`401`); an account served by another core answers
  `421 wrong_core` with that core's URL. Same CORS as the rest of the OAuth
  surface. The read is not audited.

---

## 1e. Token exchange (RFC 8693) for resource servers

A resource server in front of a core (an agent gateway, an API facade) receives
the access token a user's client obtained for it (the authorization named the
resource server in `aud` / `resource`). With token exchange it trades that
token for a **derived session** of its own on the user's home core, and calls
the data API with the derived token. The client's token itself is refused at
the data API (`oauth.audienceBoundSessions`, `true` by default, below):
whoever holds it, it works only through the resource server it was issued for.

**Who may exchange.** A registry client registered with `--can-exchange`
(§ 3b): confidential (`client_secret_basic` or `private_key_jwt`), with an
audience list (`--audience`, never `--any-audience`), active. The grant is
gated by that row flag, not by the client's `--grant-type` list. To advertise
it in the discovery document, add
`urn:ietf:params:oauth:grant-type:token-exchange` to
`oauth.grantTypesSupported`.

**Request.** `POST /oauth2/token`, form or JSON, client authentication as at
any token request (HTTP Basic, `client_secret_post` or `private_key_jwt`):

| Parameter | Rule |
|---|---|
| `grant_type` | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `subject_token` | required: the access token the client sent |
| `subject_token_type` | required: `urn:ietf:params:oauth:token-type:access_token` |
| `requested_token_type` | optional; if given, `urn:ietf:params:oauth:token-type:access_token` |
| `resource`, `audience` | optional; if given, this server (its issuer URL), one value (in the exchange of a shared access, below, `resource` is the target of the new token instead) |
| `subject_token_resource` | optional: the resource URL the subject token was presented at (for a per-user address, the address the request reached); if given, it must be the subject token's `aud` (compared as in § 1c), one plain URL, no `{username}` |
| `scope` | refused (`invalid_scope`): no narrowing in this version |
| `actor_token`, `actor_token_type` | refused (`invalid_request`) |
| `DPoP` header | refused (`invalid_request`), as for every registry client |

The minimal request (`grant_type`, `subject_token`, `subject_token_type` and
HTTP Basic) is all a resource server needs.

**Checks**, in order; nothing is consumed and a refusal leaves the subject
token as it was:

| Case | Status | `error` |
|---|---|---|
| the caller is unknown, public, or its credentials are wrong | 401 | `invalid_client` |
| the caller is not registered for token exchange, or is suspended / under review | 400 | `unauthorized_client` |
| a malformed request (table above) | 400 | `invalid_request`, `invalid_scope`, `invalid_target` |
| the subject token is unknown, expired, deleted, retired past its grace, its grant gone, issued for no resource server, itself a derived token, or not a registry client's | 400 | `invalid_grant` ("subject token is not active") |
| the subject token's client is revoked, suspended, under review, gone or not served in this core's region | 400 | `invalid_grant` ("the subject token's client is not available") |
| the subject token was issued for a resource the caller is not registered for (an exact audience of its list, or an address one of its per-user audiences names) | 400 | `invalid_target` |
| `subject_token_resource` is not the subject token's audience | 400 | `invalid_target` ("the subject token was not issued for the resource it was presented at") |
| the subject session lives on another core | 421 | `wrong_core`, with `coreUrl`: exchange there |
| on the home core: the subject token's audience is a per-user address that does not name the subject account (its current username, an address alias or a former username it still holds; a row no consent wrote) | 400 | `invalid_grant` ("subject token is not active") |
| a server fault (an extension hook failing, storage) | 500 | `server_error` |

Departure from RFC 8693 § 2.2.2, which answers an unusable subject token with
`invalid_request`: here it is `invalid_grant`, so a resource server can tell
"the user's authorization is gone, ask the client to authorize again" from "the
request is malformed".

**Response** (`Cache-Control: no-store`):

```json
{ "access_token": "…", "issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
  "token_type": "Bearer", "expires_in": 1789, "scope": "…",
  "api_base": "https://<username or alias>.<domain>/" }
```

plus the resource server's `--extra` fields and what the extension's
`tokenResponse` hook adds (`ctx.grantType` is `token-exchange`, `ctx.actor` the
resource server; the subject, the scope and `ctx.client` are the client's
authorization). In this response a hook may not set `api_base` nor
`issued_token_type` (nor the members it may never set), and the resource
server's `--extra` fields of those names are dropped; the other grants'
responses are unchanged. `scope` is the extension's echo over the subject session's
permissions (no `offline_access` / `openid`: no refresh token and no id_token
come with it). `api_base` is the account's API base URL, built on the grant's
alias for a pseudonymous grant; it carries no credential: send the token in
the `Authorization` header. No `apiEndpoint`, no `refresh_token`.

**The derived session.** A real access of the user, named
`oauth:<resource server id>`, of the same grant (same permissions, chain and
alias as the subject session; no audience, no DPoP binding), recorded with
`clientData.oauth.exchange = { subjectClientId, subjectAccessId, subjectCreated }`. What it
writes is created by it. One per subject session and resource server: a
repeated exchange of the same subject token answers **the same token** while it
lives, so several instances of a resource server share it. Its lifetime is at
most the subject session's and at most the resource server's own access-token
lifetime (`--access-token-ttl`, else `oauth.accessTokenTTL`); a repeated
exchange may extend it up to that bound, never shorten it. A derived session
past its expiry, or made before the resource server's id was revoked, is
**replaced, never revived**: the next exchange deletes it and answers a new
token. A replaced derived session is deleted as any session is, so the
accesses it created go with it; a derived session that merely expired, and is
not replaced, leaves them in place. Its lifecycle follows its subject and grant:

- the subject session deleted (by the owner, by the client's RFC 7009
  revocation of its access or refresh token, by a chain collapse): the
  derived session is deleted at once;
- the grant narrowed: the derived session is narrowed with the subject; the
  grant withdrawn: both go;
- a refresh retires the subject session but not the derived one, which lives
  out its own expiry; the new subject token gets a new derived session (the
  retired one may still be exchanged during its grace,
  `oauth.refreshRetireGraceSeconds`, for a derived session no longer than it);
- the resource server or the subject token's client revoked, suspended or
  under review: the data API refuses the derived token (within
  `oauth.clientRevokeCheckSeconds`) and introspection answers inactive (the
  client's revoke is compared with the subject session's creation);
- `purge-grants <resource server>` deletes its derived sessions only (the
  client's grant stays); `purge-grants <client>` deletes the grant with them.

The account app lists a derived session like any app access; its
`clientData.oauth.exchange.subjectClientId` and its name tell which resource
server acts for which client. Deleting it alone is transient: the resource
server gets another at its next exchange; the user's control is the client's
grant.

**Introspection** of a derived token answers `client_id` = the subject token's
client (whose authorization it carries), `act: { "client_id": "<resource
server>" }` (RFC 8693 § 4.1), no `aud`; it is active only while both clients
are. A resource server that receives a token as a bearer should check
`client_id` and `act`. In this answer an extension's `introspectionClaims` may
not set `act`; the introspection of any other token is unchanged.

**Multi-core.** The exchange runs on the subject session's home core; any
other core answers `421 wrong_core` with `coreUrl`. A resource server serving
one core per issuer never sees it. The audience checks (the caller's list,
then `subject_token_resource`) come before it: a resource server the token
was not issued for, or that names another resource, learns no core URL.

**Per-user addresses.** A resource server whose list holds a per-user
audience (`https://{username}.<host>/...`, § 1c) exchanges the tokens issued
for any account's address under it; exact entries are matched first. Its own
per-request guard is to accept a token only at the address its `aud` names;
`subject_token_resource` lets the core check it a second time. The derived
token has no audience; a repeated exchange with or without the parameter
answers the same derived token.

**`oauth.audienceBoundSessions`** (per core: `true` or `false`, the strings
`"true"` / `"false"` accepted as an environment variable gives them; any other
value stops the boot). Every session a registry client's authorization naming a
resource server mints records it (`clientData.oauth.audience`). With `true`,
the data API refuses such a session at the access check every call goes
through (requests, batch calls, socket.io connections):
`403 invalid-access-token`, `WWW-Authenticate: Bearer error="invalid_token"`;
the resource server's exchange and introspection still accept it. Sessions
minted before this release carry no such record and keep working until they
expire or their chain refreshes; sessions issued for no resource server are
never refused (and cannot be exchanged), nor are app-account clients'
sessions (they record no audience: they have no exchange to replace them).
`true` is the default: a token issued for a resource server works only through
that resource server's exchange. Set `false` explicitly, per core, only while a
resource server whose clients use this core does not exchange yet: every such
token then works directly at the API (the behaviour before the default
changed). The core warns at boot when a client may obtain tokens for a resource
server and no client is registered for token exchange, and when the setting is
`false` while a client may exchange. An absent value reads as `true`. The
setting is read from the configuration (it changes with a restart): a socket.io
connection opened before it changed stays until it reconnects, and an HFS
series metadata cache entry lags it by at most its lifetime (5 minutes), as for
a client revoke.
Accesses a session created while it was off carry no audience and stay usable.

### Exchanging a shared access

A service that holds the token of a user's **shared access** (a link the user
created and gave it, with its API endpoint) can trade it for a **read-only
session issued for one of its own resources**, then hand that session to the
resource server, which introspects it or exchanges it as any session issued
for it (above). The shared access itself is not changed.

**Who.** A registry client registered with `--can-exchange-access` (§ 3b):
confidential (`client_secret_basic` or `private_key_jwt`), with an audience
list (`--audience`, never `--any-audience`), active. Like `--can-exchange`, the
role is gated by the row flag, not by `--grant-type`.

**Request.** `POST /oauth2/token`, client authentication as at any token
request:

| Parameter | Rule |
|---|---|
| `grant_type` | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `subject_token_type` | required: `urn:pryv:params:oauth:token-type:access` (with `...:access_token`, the exchange above runs, unchanged) |
| `subject_token` | required: the token of the shared access |
| `subject_account` | required: the name the access is used at, as in its API endpoint: the account's username (a former username it still holds works too), or the access's alias when it has one (a token alone does not name its account) |
| `resource` | required, one value: the resource the new session is issued for (RFC 8693's target), one of the caller's audiences: an exact entry, or a per-user entry whose address is a name the access is used at (its alias for an aliased access, never the username; else the username or a former username it still holds) |
| `scope` | required, in the extension's grammar, within the caller's registered scope; no `openid` nor `offline_access` (`invalid_scope`) |
| `requested_token_type` | optional; if given, `urn:ietf:params:oauth:token-type:access_token` |
| `actor_token`, `actor_token_type`, `audience`, `subject_token_resource` | refused (`invalid_request`) |

**What the session holds.** What the scope asks, met with what the access
holds through the stream tree (a requested stream below one the access holds
is kept; a narrower entry of the access below it, a `none` mask included, is
kept too), every level capped at `read`; a `create-only` entry of the access
gives nothing (it cannot read, and the stream tree never lends it a parent's
reach), nor does a scope token that asks for `create-only` (a write-only
scope mints no reach on its stream). No feature is ever allowed on it: `webhooks`, `secretSharing` and
`accessCreation` are always forbidden, whatever the caller's
`--allow-feature`. Nothing in common: `invalid_scope`.

**Which accesses.** A plain shared access only: a personal or app access, an
access an OAuth session created, or one carrying a marker a server component
owns (CMC, delegation, managed storage, DPoP) is refused (`invalid_grant`,
"this access cannot be exchanged"). A `pairwise` caller needs an access with an
alias (same refusal otherwise), so the account is known to it by that alias
only. Unknown, expired or deleted access, an access whose managing access
expired, an unknown account, an access presented at a name it may not be used
at (an aliased access at the username, a plain one at another access's alias),
a suspended account: one answer, `invalid_grant` "subject token is not active".
The account lives on another core: `421 wrong_core` with `coreUrl` (after the
`resource` check: a caller naming a resource outside its list,
`invalid_target`, learns nothing about the account).

**Lifetime.** The caller's `--access-exchange-ttl` (seconds, at most 90 days),
else its access-token lifetime; never past the access's own expiry (nor its
managing access's). Unlike the access-token lifetime it is not capped by
`oauth.accessTokenTTL`: such a session is read-only, issued for one resource,
never outlives the access it comes from, and ends with it. Under two seconds
left: `invalid_grant`.

**Reuse.** One session per access, caller, resource and scope: the same
request answers **the same token** while it lives (its expiry moved forward,
never earlier, its permissions brought to what this exchange computes);
another scope is another session; at most 16 live sessions per access
(`invalid_request` "too many sessions for this access"). A session made
before the caller's id was revoked is replaced, never answered again. An
exchange that races a change of the access (the owner narrowing it while the
session is being minted) answers `invalid_grant` and leaves no session; the
next exchange gets one cut to the access as it now stands.

A session may name a stream below one the access holds. A move of any
stream of the account (`streams.update` changing `parentId`) ends every
session obtained by exchanging a shared access of the account, and the
resource servers' copies of them: a move may take a stream out of an access
(or put one under a session's stream) without changing the access itself. A
stream deleted for good (the second `streams.delete`, not trashing) does the
same: its id is free again and may be created under another parent. The
client exchanges again and gets a session cut on the tree as it now stands
(`invalid_scope` when nothing it asked is left). An exchange in flight during
the move (its permissions computed before it, its session inserted after the
move listed the sessions to end) computes the permissions again after the
insert: when they differ, the new session is deleted and the answer is
`invalid_grant`. A rename, a `clientData` update, or an update repeating the
current `parentId` ends nothing. Ordinary registry sessions (re-cut at each
refresh, bounded by the access-token lifetime) and bound `client_credentials`
sessions (five minutes) are not ended by a move.

**Response** (`Cache-Control: no-store`): `access_token`, `issued_token_type`,
`token_type: Bearer`, `expires_in`, `scope` (the extension's echo over what the
session holds), `api_base` (built on the access's alias when it has one, no
credential), the caller's `--extra` fields and what the `tokenResponse` hook
adds (`ctx.grantType` is `access-exchange`, `ctx.client` the caller,
`ctx.audience` the resource, no `ctx.actor`; it may not set `api_base` nor
`issued_token_type`). No `refresh_token`, no `id_token`, no `apiEndpoint`.

**The session.** An access of the account named `oauth:<caller id>`, issued for
the resource (`clientData.oauth.audience`: refused at the data API while
`oauth.audienceBoundSessions` is on), bound to the shared access
(`clientData.oauth.dataGrantId` names it, `clientData.oauth.accessExchange` is
`true`), carrying the access's alias. Introspection answers `client_id` = the
caller, `aud` = the resource, `sub` = the access's alias, else the user's
stable id. It ends:

- when the shared access is deleted (by the owner, by the app that manages it,
  with that app): at once, with the sessions a resource server derived from it;
- when the access expires (introspection and the exchanges then answer
  inactive);
- when the owner changes the access's permissions or its expiry: deleted, not
  re-cut; the caller exchanges again for a session cut to the access as it now
  stands (another change, its name for instance, leaves it);
- when the caller is revoked (introspection inactive, the next exchange answers
  a new token), suspended, under review, or no longer registered with
  `--can-exchange-access` (introspection inactive, and a resource server's
  exchange of it is refused, "the subject token's client is not available";
  given back, the sessions work again until they expire);
- `purge-grants <caller>` deletes the caller's sessions and leaves the shared
  accesses alone.

Withdrawing `--can-exchange-access` stops new exchanges and makes the sessions
already issued inactive at once (read from the client row at each use); the
sessions a resource server already derived from them live out their own short
lifetime. `purge-grants` deletes them.

## 1f. Client metadata documents (an https URL as `client_id`)

A client may name itself, as its `client_id`, by the https URL of a JSON
document it publishes: its **client metadata document**, with the RFC 7591
member names. When `oauth.clientMetadataDocuments.mode` is `allowList` or
`any` (§ 2), `/oauth2/authorize` accepts such a `client_id`: the core fetches
the document, validates it, and serves the client as a **registry client**
(`kind: registry`, `origin: metadata-document`). Its identity and display
fields come from the document; **what it may be granted comes from the
operator's template** (`oauth.clientMetadataDocuments.client`), never from the
document. From then on every path runs as for a curated registry client:
consent, code exchange (PKCE S256; a public client presents no credential, a
confidential one a `private_key_jwt` assertion), refresh,
revocation (RFC 7009), introspection by a resource server, the audience binding,
token exchange by a resource server, the client checks at the data API,
`purge-grants`. The discovery documents advertise
`client_id_metadata_document_supported: true` while the mode is not `off`.

**The URL** (checked before any network call; a refusal at `/oauth2/authorize`
is an HTML 400 that says why):

- an absolute `https:` URL of at most 2048 characters, with a path
  other than `/` (`https://client.example/client.json` passes,
  `https://client.example` and `https://client.example/` do not), a
  query allowed;
- a host name (no IP literal, no trailing dot), not a host of this platform
  (its API hosts, `dnsLess.publicUrl`'s, the issuer's);
- no user information, no fragment, no `.` / `..` or empty path segment, no
  percent-encoded character in the path, no control or white-space character;
- written exactly as the URL standard serialises it (lower-case host in its
  ASCII `xn--` form, no `:443`): the URL is compared as a string everywhere and
  never normalised, so two spellings would be two clients;
- the host passes the policy: not in `deniedHosts`, and in `allowList` mode in
  `allowedHosts`.

**The fetch.** `GET` with `Accept: application/json`, through the counterparty
guards (loopback, private, link-local and reserved addresses refused, the host
name resolved once and pinned to the connection, `cmc.allowedPrivateHosts`
exceptions apply), `https` only whatever `cluster.allowInsecurePeerUrl` says,
**no redirect followed** (a 3xx is a refusal), a 200 answer only, content type
`application/json` or an `application/*+json` type (parameters ignored),
`maxDocumentBytes` (16 KiB) declared and counted, `fetchTimeoutMs` (5 s), UTF-8
without a byte order mark. At most 10 fetches a minute per host and
`fetchesPerMinute` (60) per core; concurrent requests naming one URL share one
fetch. The body never reaches a log or an audit row.

**What is read from the document:**

| Member | Rule |
|---|---|
| `client_id` | required, exactly the document URL (string equality: a trailing slash or another case is a mismatch) |
| `redirect_uris` | required, 1 to 32 absolute URIs without fragment nor user information, none listed twice; `https`, or plain `http` on a loopback host only (`http://localhost/callback` then matches any port, § 3); any other scheme (`javascript:`, `data:`, `file:`, a private-use scheme) makes the document invalid: the consent UI sends the user-agent there |
| `token_endpoint_auth_method`, `token_endpoint_auth_methods_supported` | the client authentication method, `none` or `private_key_jwt` (a confidential client, below), each only when listed in `oauth.clientMetadataDocuments.authMethods`. The plural member, when present, is a list of 1 to 8 distinct strings. The singular member, when present, decides (and must then be listed in the plural one when both are given). Without it, the server picks the first of `private_key_jwt`, `none` that the plural member lists and the operator accepts (unknown values ignored). Both absent: `none` (RFC 7591's default, `client_secret_basic`, cannot apply: a document carries no secret). Anything else makes the document invalid. `check-metadata` and `show` say which member the method came from |
| `jwks_uri` | with `private_key_jwt`: https, without fragment or credentials, **on the document's own host** (same host and port); ignored with `none` |
| `jwks` | with `private_key_jwt` and no `jwks_uri`: an inline public JWK Set (as for a registered client: no private member, a distinct `kid` per key when there are several); when both are given `jwks_uri` wins and the inline set is ignored |
| `token_endpoint_auth_signing_alg` | optional, with `private_key_jwt`: one of the accepted assertion algorithms (§ 3c); pins the client to it |
| `grant_types` | absent: `authorization_code` (RFC 7591 default); present: the row keeps `authorization_code` and `refresh_token` among them (others, such as a `jwt-bearer` URN, drop out); `authorization_code` is required |
| `response_types` | absent, or a list including `code` |
| `client_name`, `client_name#<lang>` | optional display name, and per-language names (at most 128 characters, no control characters) |
| `client_uri`, `policy_uri`, `tos_uri`, `logo_uri` | kept only when on the document's own host (same host and port); the logo is served only when its host is also on `oauth.logoHosts` |
| `software_id`, `contacts` | kept when within bounds (256 characters; 8 contacts) |
| `scope` and anything else | ignored: what a client may be granted never comes from its document |

An invalid document, or one that cannot be fetched, answers HTML 400 "client
metadata document invalid" or "client metadata document unavailable, retry
later" (the reason goes to the server log and the audit row); the core does not
fetch that URL again for `negativeCacheSeconds`. A client developer reads the
reason with `bin/oauth-client.js check-metadata <url>` (§ 3b).

**Confidential clients (`private_key_jwt`).** A document with
`token_endpoint_auth_method: private_key_jwt` and its key set (`jwks_uri` on
its own host, or an inline `jwks`) makes a confidential client. It
authenticates at `/oauth2/token` and `/oauth2/revoke` with a client assertion
exactly as a registered `private_key_jwt` client (§ 3c): `iss` = `sub` = **the
document URL**, `aud` the issuer or the endpoint URL, `exp` within 5 minutes, a
fresh `jti` (burnt once), an algorithm among `ES256`, `ES384`, `RS256`, `RS384`
that fits the key the header names (`kid`; required when the set holds several
keys). `client_id` may be left out next to the assertion. A request of such a
client without an assertion is refused (401 `invalid_client`), on every grant.
The key set at a `jwks_uri` is fetched through the same counterparty guards
(https, 200 only, 64 KiB, 5 s, no redirect), cached 5 minutes per core; an
assertion naming a `kid` the cached set does not hold fetches it again (at most
every 30 seconds), so a key rotated in at the client's host verifies at once
and a key withdrawn stops verifying within 5 minutes. Being confidential never
widens what the client may do: it gets no introspection and no token exchange
(introspection answers it 401). `authMethods: [none]` refuses confidential
documents. Nothing is fetched at `/oauth2/token`: the client must have been
seen at `/oauth2/authorize` first.

**The template.** Every metadata-document client gets the reach the operator
configured once in `oauth.clientMetadataDocuments.client`: `scope` (the maximum
scope set, in the extension's grammar), `allowedAudiences` (required: the
resource URLs such a client may name in `aud` / `resource`; a per-user entry
`https://{username}.<host>/...` is accepted under the same rules as on a
registry row, § 1c), `launchTypes`,
`subjectType` (`pairwise` by default: one alias per user and client),
`maxEntries`, `offlineAccessAllowed`, lifetimes, `regions`. It never holds
introspection, token exchange, an allowed feature, "any audience", insecure
redirects or DPoP; the row refuses them. The template is applied at each fetch,
so a change reaches every such client within `cacheSeconds` (grants already
given keep what they hold, as for any narrowing: `purge-grants` ends them).
`bin/oauth-client.js template-from <clientId>` prints the block from a
registry client, so the template equals a curated client by construction.

**Policy.** `off` (the default): a URL `client_id` is an unknown client.
`allowList`: only documents on the listed hosts become clients: the operator
vets hosts, each document on a listed host is a client with the template's
reach. `any`: any https host that passes the URL rules; any party on the
internet can present a client to the consent screen, where the host shown next
to the name is what protects the user, with the template's ceiling, the
deny-list and the fetch budgets. `allowList` is the cautious setting.

**The consent screen must show the host.** `/oauth2/authorize/offer` answers,
for such a client, `client.origin: "metadata-document"`, `client.metadataUrl`
and `client.metadataHost` (ASCII form; `client.metadataHostUnicode` too when
the host has a Unicode form). Every consent UI the operator serves must show
the host in its own element next to the name, on the sign-in screen, the
consent panel and the connected-apps list: never the name alone (the host
alone when there is no name; the ASCII form, the Unicode form at most in a
tooltip). The name is never a link; the only links are `clientUri`,
`policyUri`, `tosUri`, which the server keeps on the document's host. A logo,
when served, is smaller than the host and never replaces it.

**Who vouches for the client.** For every registry client (operator,
developer or metadata-document), `/oauth2/authorize/offer` answers
`client.validation = { level, publisher?: { name?, validated }, validatedAt? }`:
`level` is `appValidated`, `publisherValidated` or `nonValidated` (§ 2,
`clientRegistration`), decided by the server only; `publisher` names the
owning account's publisher for a developer's client (`name` its display name,
only once the publisher is validated); `validatedAt` (ms since epoch) is when its app review was
passed. A developer's client also answers `client.origin: "developer"`. A
consent UI shows the level as a badge ("App Validated", "Publisher
Validated", "Non-Validated") and, for a Non-Validated client, a caution; a
core that does not answer `validation` gets no badge (older cores).

**The access stamp.** The grant and every session minted for such a client
carry, server-owned, `clientData.oauth.client = { name?, host, url, origin:
"metadata-document" }` (the document's name as a plain string, the first
language of a set; the host in ASCII form; the URL; a stamp written before
2.0.0-rc.80 has no `origin`): an account app names a connected app by it, the access
name `oauth:url~…` being no name. It is a snapshot: a refresh stamps the new
session from the client as it stands, a consent stamps the grant again; the API
refuses to change it. A derived session (token exchange) carries none. A
registry client the operator registered (§ 3b) is stamped the same way, at the
same moments, with
`clientData.oauth.client = { name?, origin: "operator" }`: the name the
operator registered (`clientName`, else the first language of `name`), never
one taken from a request, and no host or url. An app-account client's consent
is a CMC grant, not stamped. An account app tells the two apart by `host`
(present on every metadata-document stamp, never on an operator one) or by
`origin`, and shows a metadata-document client's host next to its name, never
the name alone. A developer's registry client is stamped
`{ name?, origin: "developer" }`. Every stamp written since the validation
levels exist also carries `validation: { level }`: the client's level at that
moment, so the grant keeps the level at its last consent (a later change of
the client's level does not rewrite it) and a session the level at its
minting or refresh. A stamp written before carries none.

**On the wire and in storage.** The URL is the client's id on the wire:
request parameters (`/oauth2/authorize`, `/token` body `client_id`, `/revoke`),
a client assertion's `iss` / `sub`, introspection's `client_id`, an id_token's `aud` / `azp`, the consent answer,
audit rows (`metadataUrl`). The row is stored under `url~` and 40 hexadecimal
characters of the URL's SHA-256 (sessions are named `oauth:url~…`; the prefix
is reserved; an assertion's `jti` is burnt under it; `/oauth2/authorize`
answers the key as an unknown client). A client presents its URL
in the request body or its assertion, never as an HTTP Basic user name (it has
no secret).

**Caching.** The row is the cluster-wide cache of the document: used without a
fetch for `cacheSeconds` (HTTP cache headers are not read); then fetched again
at the next `/oauth2/authorize` naming it. A refetch that finds the same content
leaves the client as it was (a consent in progress stays valid); a changed
document replaces the derived fields (a changed name shows at the next consent;
a new redirect URI works from the next authorization; a code keeps the
redirect URI it was issued for). If a refetch fails, the client stays usable
until `staleGraceSeconds` after its last fetch, then `/oauth2/authorize`
refuses it ("client metadata document unavailable") while its grants, refresh
chains and introspection go on: nothing ends because a client's web host is
down. Fetches happen at `/oauth2/authorize` and in the CLI only; the other
endpoints read the row. A row is written at the first `/oauth2/authorize`, before
any consent (another core may serve the consent and reads it there), and stays
**provisional** until a user consents (`firstConsentAt`) or the operator runs
`refresh-metadata` (`operatorRefreshedAt`): a core writes at most
`newClientsPerMinute` new rows a minute (a refetch of an existing row does not
count; the budget counts rows written, not attempts: a fetch that writes no row
gives its unit back; a sustained starvation by valid documents is answered with
`mode: allowList` or a deny entry, not a bigger budget), and the master's periodic sweep deletes a provisional row older than
`unconsentedRowSeconds`, with no revoke tombstone (nothing was ever issued for
it: a row is made permanent by the first consent, before any code is issued for
it). That bounds the provisional rows to about `newClientsPerMinute ×
(unconsentedRowSeconds + the sweep interval) / 60` per core (some 750 with the
defaults). A permanent row unused for the absolute refresh lifetime plus 7 days
is deleted by the same sweep, with a tombstone. A suspended row (or one under
review) is never pruned, provisional or not; once resumed, it is back under its
rule.

**Operator tools** (§ 3b): `show`, `revoke`, `suspend`, `resume` and
`purge-grants` take the URL or the key; `revoke` deletes the row and is an
epoch: every code, refresh token, session and consent issued for the client
before it is void, and stays void when the row comes back (the next
authorization naming the URL creates the client again, with a new, full
consent, unless its host is denied (`deniedHosts`) or no longer allowed; the
same holds for a curated client registered again under its id). Artefacts
issued up to five seconds after the revoke are void as well (a clock margin:
the epoch is the clock of the host that ran `revoke`); keep the CLI host and
the cores NTP-synced. `update` and `rotate-secret` refuse such a client. A document URL that moves is a new client
(new consent, new alias).

**Departures from the draft specification:**

- no redirect is followed;
- when both auth-method members are present the singular one decides (the draft
  reads the plural one first); an absent pair reads as `none`;
- HTTP cache headers are not read (`cacheSeconds` decides);
- a refused or invalid URL is not fetched again on that core for
  `negativeCacheSeconds` (60 s), although the draft says error answers and
  invalid documents must not be cached: a deliberate brake on an
  unauthenticated caller making the core fetch;
- the size cap is 16 KiB, against the draft's recommended 5 KB;
- `jwks` next to `jwks_uri` is tolerated (the draft says they must not both be
  present): `jwks_uri` wins;
- a query string in the URL is accepted (the draft says SHOULD NOT);
- `grant_types` takes the RFC 7591 default when absent;
- a `jwks_uri` must be on the document's host.

---

## 2. Configuration

All settings live under the `oauth:` block. Defaults:

```yaml
oauth:
  # consentUrl: https://account.example.com/oauth2-authorize  # REQUIRED for /oauth2/authorize (see below)
  # issuer: https://auth.example.com  # optional explicit issuer override (see below)
  accessTokenTTL: 3600             # access-token lifetime, seconds (1 hour)
  refreshTokenTTL: 2592000         # refresh-token sliding window, seconds (30 days)
  refreshTokenAbsoluteTTL: 7776000 # refresh-token absolute cap, seconds (90 days)
  refreshReuseGraceSeconds: 10     # a replay within this window of a rotation is a benign double-submit
  refreshRetireGraceSeconds: 60    # how long the access token a refresh replaces keeps working
  dpop:
    clockSkewSeconds: 120          # accepted DPoP proof iat drift, seconds
    keyRevokeCheckSeconds: 30      # revoke-key reaches live DPoP-bound tokens within this, seconds
  clientRevokeCheckSeconds: 30     # revoke, suspend or review reaches live access tokens within this, seconds
  clientRegistration:
    mode: curated                  # curated | delegated; open is refused (see below)
    # whoMayRegister: validatedPublishers   # delegated only: anyAccount | validatedPublishers
    # levels:                      # what a client of each validation level may do (see below)
    #   nonValidated:       { consent: allow }   # allow | testers | refuse, scopeTemplate, maxGrants
    #   publisherValidated: { consent: allow }
    #   appValidated:       { consent: allow }
  logoHosts: []                    # hosts client logos may be served from (see below)
  stateKey: ''                     # REQUIRED with consentUrl: consent-state signing secret (see below)
  signingKeys: []                  # OpenID Connect id_token keys; empty = OIDC off (see below)
  idTokenTTL: 300                  # id_token lifetime, seconds
  grantTypesSupported:             # advertised in the discovery document
    - authorization_code
  audienceBoundSessions: true      # false: the data API accepts tokens issued for a resource server (§ 1e)
  perUserIssuer: false             # true: an account's own host is its issuer (DNS topology only; see below)
  extensionOptions: {}             # handed as is to the OAuth extension (see below)
  extensionHookTimeoutMs: 5000     # bound on each asynchronous extension hook, milliseconds
  clientMetadataDocuments:         # an https URL as client_id (§ 1f; see below)
    mode: 'off'                    # off | allowList | any
    allowedHosts: []
    deniedHosts: []
    cacheSeconds: 3600
    staleGraceSeconds: 86400
    negativeCacheSeconds: 60
    fetchTimeoutMs: 5000
    maxDocumentBytes: 16384
    fetchesPerMinute: 60
    authMethods: [none, private_key_jwt]
    client: { scope: '', allowedAudiences: [], launchTypes: [], subjectType: pairwise, maxEntries: 200,
              offlineAccessAllowed: true, accessTokenTTL: null, refreshTokenTTL: null,
              refreshTokenAbsoluteTTL: null, regions: [] }

customExtensions:
  oauthExtension: ''               # module path of the OAuth extension (see below)
```

### `customExtensions:oauthExtension`, `extensionOptions`, `extensionHookTimeoutMs`

`customExtensions:oauthExtension` is the module path of the OAuth extension
that serves registry clients (§ 1c). It is loaded with Node's `require`, so
give an absolute path (or a resolvable module name). Empty (the default)
means no extension: every registry client's `/oauth2/authorize` answers
`invalid_scope`, app-account clients are unaffected. A module that fails to
load or breaks the contract fails the boot.

`oauth:extensionOptions` is handed to the extension's factory as
`host.options`, unchanged; its shape is the extension's business. It can also
be a sealed platform-store row (owner only, a recent second factor, write-only:
`PUT /system/admin/platform-config/oauth.extensionOptions` or `node
bin/platform-config.js set --secret oauth.extensionOptions --value-file <f>`):
plain JSON, at most 16 KiB serialised and 8 levels deep, no member named
`__proto__`, `constructor` or `prototype`, no member name holding `:` (the
configuration's path separator). The row replaces the files' options
whole at the next start of the workers (read when the routes mount, through the
boot cache). The extension cannot check them at the write: a value it refuses
stops the workers at their next start, so restart one core first. A core whose
extension needs other options pins the key.

`oauth:extensionHookTimeoutMs` bounds each asynchronous hook of the extension
(the token-response, id_token-claims and introspection-claims hooks). A hook
that does not answer in time fails the request (`500 server_error`), before
any refresh token is stored.

Like the rest of the `oauth:` block, these must be identical on every core
of a cluster (same module, same version, same options): registry clients are
registered once for the whole platform, and their scopes must mean the same
on every core. Upgrading the extension while a consent is in progress is
safe but visible: the offer is re-derived at `/offer` and at `/accept`, and a
state whose grammar changed since `/oauth2/authorize` is refused (the user
restarts the flow).

### `consentUrl` (required for the authorization-code flow)

The URL of the consent UI that `/oauth2/authorize` redirects the user-agent to,
with the signed `state` and the issuer (`pryvApi`) as query parameters. The
consent UI calls back `POST /oauth2/authorize/accept` or
`POST /oauth2/authorize/refuse`. It has no default: when it is unset,
`/oauth2/authorize` answers `500 server_error` (`oauth:consentUrl not
configured`). app-web-user-account is the reference consent UI (its
`/oauth2-authorize` page).

### `issuer` (optional)

The RFC 8414 issuer (the concrete base URL clients fetch the discovery
document from and call `/oauth2/*` on) is derived automatically from your
deployment's public URL (`dnsLess.publicUrl` for single-URL deployments; the
core's own URL for multi-core). If the OAuth surface fails to mount with
`service:api not configured`, or your **public** URL differs from the
internally configured one (a reverse proxy or TLS terminator in front of the
core), set `oauth.issuer` explicitly to the public base URL: it overrides the
automatic derivation. On a multi-core deployment the issuer is **per core**:
set each core's override to that core's own public URL, never one shared
load-balancer URL. The code exchange at `/oauth2/token` must reach the core
that issued the code (there is no cross-core forwarding; a code presented to
another core answers `invalid_grant`).

When `oauth.issuer` names a different host than the core (a vanity URL served
by a reverse proxy in front of it), the proxy must forward `/.well-known/`,
`/oauth2/` and `/reg/service/info` to the core, `OPTIONS` preflights included
(the consent UI calls them from the browser): the issuer is also the
`pryvApi` handed to the consent UI, which reads `{pryvApi}/reg/service/info`
to find the API it signs the user in at. A consent UI with an origin allowlist
must list the issuer's origin (app-web-user-account: `trustedApiOrigins` in
its `settings.json`, or `VITE_OAUTH_TRUSTED_API_ORIGINS` at build time; not
`returnPolicy.trustedOrigins`, which is about return addresses). Make the
core see the client-facing scheme and host. Host and scheme are taken
separately: the host from `X-Forwarded-Host`, else the Host header; the
scheme from `X-Forwarded-Proto`, else the connection to the core. A proxy that
keeps the client's Host header and ends TLS (plain HTTP to the core) only
needs to send `X-Forwarded-Proto`. The forwarding headers count only from a
proxy address listed in `http.trustedProxies` (from any other address they
are ignored).

On a platform with the embedded DNS (`dns.domain` set, `dnsLess.isActive:
false`), the issuer host must be a name the embedded DNS resolves to **this**
core: the core's own host (`https://<core.id>.<dns.domain>`, the default) or
a vanity name under `dns.domain` (for example `https://auth-eu.<dns.domain>`)
declared as a `dns.staticEntries` key on every core running the embedded DNS,
or as a runtime DNS record (`bin/dns-records.js`), pointing at this core. The
issuer's label is then refused as a username on this core (a static entry or a
runtime record is refused on every core). `reg`, `access`, `mfa`, `lsc` and
hosted-site names cannot be the issuer label (`check-config` reports it as a
problem). A core that terminates TLS itself (`http.ssl.keyFile`, or
`letsEncrypt.enabled`) serves the `*.<dns.domain>` certificate only, so an
issuer outside `dns.domain` works only behind a proxy that holds that host's
certificate; `check-config` and the boot log warn about both cases (outside
the domain on a TLS-terminating core, and a name under the domain that the
configuration does not make resolve). The `/oauth2/*` and `/.well-known/*`
paths are root-only on every host the core answers: they are never read as a
user's path, so a user host such as `alice.<dns.domain>/oauth2/authorize`
answers the platform's endpoints too, by design (the discovery document and
the consent hand-off name the configured issuer, never the request's host,
unless `perUserIssuer` below is on).

### `perUserIssuer` (optional, DNS topology only)

Off by default. On, an account's own host is its OAuth issuer: a request that
reaches a core at `https://<name>.<dns.domain>`, where `<name>` is an account
(or an address alias) that **this core** serves, is answered by the issuer
`https://<name>.<dns.domain>`. A client that knows the account's address (an
app that asked the user for their username or address alias) then finds the
authorization server at that address, and the address keeps working when the
account is served by another core later (DNS follows the account; the issuer
string does not name a core).

Which hosts: exactly one label of username shape under `dns.domain`, not a
name the platform answers itself (service hosts, core ids, static entries,
hosted sites, runtime DNS records, issuer labels, `adapter`: the same rule as
the adapter routes' per-user addresses), with no explicit port, read from the
`Host` header or from `X-Forwarded-Host` sent by a proxy listed in
`http.trustedProxies` (as for DPoP), and whose name-to-core mapping names this
core. A proxy must forward the host without a port (`X-Forwarded-Host:
alice.<dns.domain>`, not `alice.<dns.domain>:443`; nginx: `$host`, not
`$http_host`): a port makes the host a platform address, and the configured
issuer answers, silently. Every other host keeps the configured issuer (above): a service or core
host, a host under another domain, a name no core serves, an account of
another core (its `/oauth2/token` and `/oauth2/authorize` answer `421` there,
see § 1), a placement lookup that fails.

What changes at such a host:

- `/.well-known/oauth-authorization-server` and
  `/.well-known/openid-configuration` name the per-user issuer and their
  endpoints under it; with the switch on, every discovery answer carries
  `Vary: Host, X-Forwarded-Host`. The JWK Set is the keys this core uses:
  hold them once for the platform in the store (`signingKeys`), or an account
  that moved to another core within `idTokenTTL` has id_tokens its new core
  does not publish.
- `/oauth2/authorize` puts the issuer in the signed state, in `iss` on every
  redirect and in `pryvApi`; a `resource` / `aud` whose host is not the
  issuer's host is refused `invalid_target` (a per-user issuer serves its own
  address only).
- `/oauth2/authorize/offer`, `/accept` and `/refuse` must be called at the
  issuer the authorization was made at, else `400 invalid_request` with
  `reason: issuer-mismatch` (restart the flow). Only the account the host
  names may consent there: its current username, or, at an address alias's
  host, a registry consent that adopts that alias (a `resource` at the
  alias's address); anyone else, a former username, or a consent at an alias
  that does not adopt it, is refused `403 access_denied` with `reason:
  audience-account-mismatch` (the answer of a resource naming another
  account, so it tells nothing about whose host it is), audited as
  `oauth.consent.refused` with `reason: "issuer-account-mismatch"` and no
  username (a resource naming another account is audited
  `audience-account-mismatch`, as at any host).
- The code and refresh rows record the issuer: `/oauth2/token` redeems them at
  that issuer only (elsewhere `invalid_grant`; a code is used up, a refresh
  token stays usable at its own issuer), the id_token `iss` is that issuer,
  and a refresh chain keeps it. A code or chain issued at the configured
  issuer is redeemed there only, likewise. With RFC 9207 `iss` on every
  authorization redirect, this is the mix-up defence.
- A `private_key_jwt` client assertion presented at that host must name the
  per-user issuer or the endpoint it is sent to (`https://<name>.<dns.domain>`,
  `.../oauth2/token`, or at `/oauth2/revoke` and `/oauth2/introspect` their
  own URL), not the configured issuer. This holds at every endpoint:
  `/oauth2/token` (all grants, the token exchange included), `/oauth2/revoke`
  and `/oauth2/introspect`.
- Unchanged: `/oauth2/introspect` and `/oauth2/revoke` keep the configured
  issuer in what they answer (introspection answers the configured issuer as
  `iss`, whatever host it is called at; a client assertion names the issuer
  of the host it is presented at, as at `/oauth2/token`), and so does the
  token exchange; resource servers call them at a fixed host, where both are
  the configured issuer. `oauth.stateKey` stays per core.

**Platform-wide:** set the same value on every core (a client must find one
rule on every core). **Turning it off (or leaving one core off) ends every
refresh chain issued at a per-user issuer** (`invalid_grant` at every host:
the apps authorize again) and every consent in flight started at one
(`issuer-mismatch`); on a core left off, only that core's refreshes fail.
Turning it on ends nothing: chains of the configured issuer keep working at
the configured host. **Refused at boot** (and by `check-config`) on a dnsLess
core and without `dns.domain`: no account host exists there. **Before turning
it on, the consent UI must accept `pryvApi` on every account host**: the
consent hand-off now names `https://<name>.<dns.domain>`, and the consent UI
calls `{pryvApi}/reg/service/info` and `/oauth2/authorize/*` there. A consent
UI with an origin allowlist must accept those origins (app-web-user-account:
`trustedApiOrigins`); `check-config` cannot verify it. Resource servers next
to the core: with the switch on, their RFC 9728 `authorization_servers` on an
account's address is that address's origin.

DPoP proofs are checked against the URL the request reached: a mismatch
answers `invalid_dpop_proof`. `apiEndpoint` in token responses and `api_base`
in introspection keep naming the core's API URL, the resource server.

### `clientRegistration`: registration mode and validation levels

Anonymous dynamic client registration (RFC 7591, `POST /oauth2/register`) is
**not** offered: `mode: open` is refused at boot (and by `check-config`), as
any value other than the two below.

- **`mode: curated`** (the default): the operator registers every client with
  the CLI (§ 3, § 3b). An upgraded platform with an unchanged configuration
  behaves exactly as before. A client a developer registered (`origin:
  developer`, left from a `delegated` period) is **not served** while the mode
  is `curated`: `/oauth2/authorize` redirects back with `unauthorized_client`,
  the consent answers `403 access_denied` (`reason:
  developer-clients-not-served`) and its refresh is refused, all with
  "applications registered by developers are not served on this platform".
  Its row and grants are kept: switching back to `delegated` serves it again.
- **`mode: delegated`**: Pryv accounts may also register registry clients
  (`origin: developer`, owned by the registering account), under the
  operator's policy below. The core refuses to boot with it when no OAuth
  extension is installed (such clients are registry clients). Accounts
  register their clients with the developer API (§ 3e); no command of the
  CLI creates a developer's client.
- **`whoMayRegister`** (`delegated` only): `validatedPublishers` (the default:
  only accounts whose publisher the operator validated) or `anyAccount` (the
  boot logs a warning). Set under `curated`, it is reported as not used.

On a self-hosted deployment the operator's policy is the trust anchor for
which apps may request user consent: the operator chooses who may register,
what an unreviewed app may do, and who reviews.

**Validation levels.** The core decides, for every registry client, who
vouches for it, and the consent screen shows it as a badge:

| Client | Level | Badge |
|---|---|---|
| registered by the operator (CLI; `origin` absent or `operator`) | `appValidated` | App Validated |
| `origin: developer`, its app review passed and no reviewed field changed since | `appValidated` | App Validated |
| `origin: developer`, its owner is a validated publisher | `publisherValidated` | Publisher Validated |
| `origin: developer`, otherwise | `nonValidated` | Non-Validated |
| metadata-document client (§ 1f), `oauth.clientMetadataDocuments.mode: allowList`, its host on `allowedHosts` and not on `deniedHosts` | `publisherValidated` | Publisher Validated |
| metadata-document client, otherwise (`mode: any`, or a host no longer listed) | `nonValidated` | Non-Validated |

An app review (`bin/oauth-client.js validate`, § 3b) stores the digest of the
reviewed fields with the review version (`validation.app.v`, 2 today; a
review without one is version 1). Version 1 covers the vetted fields of § 3b
(redirect URIs, keys, scope, audiences, grant types, roles, lifetimes), the
display identity (`clientName`, `name`, `description`, `logoUri`,
`clientUri`, `policyUri`, `tosUri`), and what else changes what the app does
or who stands behind it: `allowInsecureRedirect`, `subjectType`,
`maxEntries`, `dpopBoundAccessTokens`, `tokenResponseExtras`,
`applicationType`, `kind`, `cmcOffers` and the owner. Version 2 adds the
regions (they decide which reviewers act on the client, § 3d: a client must
not move to other reviewers without a review); a version 1 review keeps being
compared without them. Not covered: the status and its trail, the secrets (a
rotation keeps the badge), contacts, `softwareId`, the testers and a
submission waiting for review (`pending`, § 3e). A row whose reviewed
fields no longer match is not App Validated until reviewed again. A later
release may cover more fields under a new version: a review is always
compared with the list of its own version, so no reviewed app is downgraded
by an upgrade. A publisher is the account that owns the client; its decision
is the platform row `dev-publisher/<userId>` (`status: validated` makes it
Publisher Validated; absent, pending or suspended: not validated; its display
name, at most 128 characters without control or bidirectional-formatting
characters, is answered only once validated). Reviewers decide about
publishers and approve apps over HTTP (§ 3d); the CLI validates apps (§ 3b).

**`levels.<level>`** is what a client of that level may do (absent: as
before, everything allowed):

- `consent: allow` (the default), `refuse`, or `testers`.
  - `refuse`: `/oauth2/authorize` redirects back with `unauthorized_client`,
    "this application is not validated on this platform", the consent
    answers `403 access_denied` (`reason: client-not-validated`), and **the
    refresh of grants already given is refused too** (`400
    unauthorized_client`, same text; the refresh token is not consumed, so it
    works again if the level or the policy changes back). An `unvalidate`
    that drops a client into a refused level stops it at its next refresh.
  - `testers`: only the client's own testers may consent: its owner account
    and the usernames its owner listed (`oauthApps.setTesters`, § 3e, kept
    on the client row so the consent checks them on whatever core it runs);
    anyone else gets `403 access_denied`, `reason:
    client-testers-only`. A client without an owner (an operator's or a
    metadata-document client) has no testers: nobody may consent to it.
    `check-config` and the boot warn when `appValidated` is `testers` or
    `refuse` (the operator's own clients would be locked out).
  - `testers`, `scopeTemplate` and `maxGrants` gate new consents only: grants
    already given keep their reach. To stop a client at once use `suspend`,
    to end its grants `purge-grants` (§ 3b).
- `scopeTemplate`: a scope string in the extension's grammar, the maximum
  scope set of a client of that level on top of its own registered one. The
  template is parsed once per level, and the permissions the request resolved
  to for the client (what the consent shows and grants) must fit it; else the
  request is refused (`invalid_scope` at `/oauth2/authorize`, `400
  invalid_scope`, `reason: client-scope-template`, at the consent; both
  audited as `oauth.consent.refused`). The core tokens `openid` and
  `offline_access` are not in the grammar: a template does not withhold them
  (a Non-Validated client registered for the refresh grant still gets refresh
  tokens). The boot checks each template against the grammar and reports one
  it refuses (every client of that level is then refused).
- `maxGrants` (1 to 100 000): how many accounts a client of that level may
  reach. Each account is counted once per client (a platform row
  `oauth-level-grant/<clientId>/<userId>`, no credential), reserved before the
  consent is written and released if writing it fails; a new account past the
  cap gets `403 access_denied`, `reason: client-grant-limit`. **Approximate by
  design:** accounts consenting at the same moment at the cap (on one core or
  several) may all be refused (never more than the cap let through on one
  store), and an account's own revocation of its grant does not give its unit
  back; `purge-grants` and `revoke` do (§ 3b).

The level is decided again at the consent and at each refresh (it may have
changed since `/oauth2/authorize`). A block with a problem is refused at
boot; read anywhere else it fails closed (every level refused). Platform-wide:
keep the block identical on every core. App-account clients are registered
by the operator and are App Validated (`refuse`, `testers` and `maxGrants`
apply to them, `scopeTemplate` does not: their scope is a CMC offer); their
consent screen (a CMC offer in the state) carries no badge.

### `logoHosts`

The hosts (`host`, or `host:port` for a port other than 443) a client's logo
may come from. `--logo-uri` must be an https URL on one of them (the CLI
refuses any other), and the consent offer leaves out a stored logo that is not
https on a listed host (a host removed from the list stops being served at
once). Empty, the default: no logo is shown and `--logo-uri` is refused.
**Upgrade (breaking for clients with logos):** put the list on every core
BEFORE upgrading a platform whose clients have logos, else their logos stop
being served at the upgrade. Platform-wide, like the client registry: keep
the list identical on every core. Write each host alone (no scheme, path
or trailing dot), without the default port 443, an international name in its
`xn--` form: an entry that can never match, or a malformed list, is reported
at boot.

### `requireAppAccountMfa` (removed)

The key was never enforced and is no longer read; a core where it is still set
logs a warning at boot. Protect app accounts by other means (MFA enrolled by
the operator, strong credentials, curated registration).

### `stateKey` (required with `consentUrl`)

The secret the consent-flow state is signed with (the parameter carried from
`/oauth2/authorize` to the consent page and back to `/oauth2/authorize/accept`).
It is used for nothing else and is per core: a consent flow runs on one core.
It is required on every core where `consentUrl` is set: the boot refuses an
empty one (as does `bin/check-config.js`). Set a random value of at least 32
characters (`openssl rand -base64 32`). A placeholder, an unexpanded `${…}`
reference or a value published as an example refuses the boot (like the
`auth.*` secrets); one equal to `auth.adminAccessKey` or shorter than 32
characters is reported at boot. No other key ever stands in for it: a state
signed with any other key is refused. Setting or changing it only cancels the
consent screens open at that moment (a state lives 5 minutes). Third-party
sign-in signs its state cookie with its own per-core secret, `sso:stateKey`
(required where `sso:enabled` is true, same rules); give the two keys
different values.

### `signingKeys`, `idTokenTTL` (OpenID Connect)

With at least one signing key, registry clients (§ 1c) may request
the `openid` scope: the code exchange then returns an `id_token` (RS256, the
key's `kid` in its header) carrying `iss`, `sub` (the user's stable internal
id, not routable; for a pseudonymous grant, a `pairwise` client or an offer
asking for a pseudonym, the grant's alias, at which the app addresses the
account), `aud` and `azp` (the client id), `iat`, `exp`
(`idTokenTTL` later; default 300 s, at most 3600 s: a larger value is clamped
with a boot warning), `auth_time` and the request's `nonce`, plus the
extension's own claims. A refresh never returns an `id_token`. A nonce is
accepted once per client, across the platform: an authorization request or a
code exchange reusing one that already went into an id_token is refused.
`/.well-known/openid-configuration` and `/oauth2/jwks` are served, and
`openid` is listed in `scopes_supported` with an extension installed (it is a
scope of registry clients only; `subject_types_supported` lists `public` and
`pairwise`). Without keys, `openid` is refused (`invalid_scope`) and both documents answer 404.

`auth_time` is the time of the last completed sign-in (password, password plus
second factor, or identity provider) of the account on the app the user
consented with (the consent UI's personal access, which reports it as
`lastLogin`). A sign-in token the consent UI keeps from an earlier session keeps
that earlier time. A personal access written before this was recorded reports
its creation time, a lower bound, until its next sign-in. `max_age`, `prompt`
(including `prompt=login`) and `at_hash` are **not supported**: `/oauth2/authorize`
ignores `max_age` and `prompt`. A relying party that needs a fresh
authentication applies its own `max_age` policy to `auth_time`.

```yaml
oauth:
  signingKeys:
    - kid: '2026-10'                       # unique; printable, no space
      privateKeyFile: /etc/pryv/oidc.pem   # or privateKeyPem: "-----BEGIN PRIVATE KEY-----..."
```

RSA keys of at least 2048 bits, unencrypted PEM (`openssl genpkey -algorithm
RSA -pkeyopt rsa_keygen_bits:3072 -out oidc.pem`); `alg` may be given and must
then be `RS256`. A malformed entry stops the boot.

**Rotation is by ordering:** the first entry signs, every entry is published.
`/oauth2/jwks` is served with `Cache-Control: public, max-age=300`, and relying
parties may cache it longer, so a key must be published before it signs.

#### One set of signing keys per platform (the platform store)

The keys are read at each use (discovery, JWK Set, signing, the `openid` gate),
and the platform store holds them as **one sealed row for the whole platform**,
`oauth.signingKeys`, which replaces the list of the files on every core that
applies it, without a restart. Every core then publishes the same JWK Set and
signs with the same first key, which a relying party needs whenever the core
that answers the JWK Set is not the one that signed (a shared `oauth.issuer` in
front of several cores, or a per-user issuer whose account moved). **The first
stored key turns OpenID Connect on on every core that applies the row** (the
`openid` scope accepted, both documents served). A core that keeps its own keys
pins the key (`platform.configStore.localOnly: [oauth.signingKeys]`); a pin with
an empty list keeps OpenID Connect off there.

A private key is generated on a core and sealed under the key root before it is
written; no route takes or returns one (views give the `kid` and the RFC 7638
thumbprint). The generic `PUT /system/admin/platform-config/oauth.signingKeys`
is refused (`409 oauth-signing-keys-use-acts`, `data.acts`: the paths of the
acts below; its `validateOnly` dry run still answers, with a warning); the
generic `DELETE` of the row stays, and its audit record carries the kids and
thumbprints it removed. A key that exists already is stored from a core's
shell only: `signing-keys adopt` (that core's file keys), or `node
bin/platform-config.js set --secret oauth.signingKeys` (the whole list, from
stdin or `--value-file`; its platform-trail record carries the kids and
thumbprints before and after). The rotation, from the portal's wizard, the administration API or
a core's shell (`node bin/platform-config.js signing-keys ...`, which works
while the API is down):

| Act | API (`config:write`, then `config:security` and `oauthClients:write` at scope platform, a recent second factor) | Does |
|---|---|---|
| status | `GET /system/admin/oauth/signing-keys` (`config:read`) | stored keys (kid, thumbprint, which signs, times), the keys this core uses and where from, whether it applies the row, the waits, each core's release, whether it reads the row and loaded the current revision |
| generate | `POST /system/admin/oauth/signing-keys/generate { force?, ifRev? }` | a new RSA-3072 key appended, published, not signing (the only key signs at once); at most 4 keys (`oauth-signing-keys-full`) |
| promote | `POST .../promote { kid, force?, ifRev? }` | the key moved first: it signs; the former one keeps being published |
| retire | `POST .../retire { kid, force?, ifRev? }` | a key that does not sign removed; the last one only forced (OpenID Connect off where the row applies, the files' keys again elsewhere) |
| adopt | shell only: `signing-keys adopt` | this core's file keys (inline, or read from their `privateKeyFile`) appended, a known kid or key skipped |

The core enforces the waits: **promote** is refused (`409
oauth-signing-key-not-published`, `data.secondsLeft`, `data.cores`) less than
300 s plus two polls of the platform store (`platform.configPollSeconds`) after
the key was generated, or while a core has not loaded the current revision;
**retire** is refused (`409 oauth-signing-key-in-use`, `data.secondsLeft`,
`data.cores`) less than `idTokenTTL` plus two polls plus a minute after the key
stopped signing, or while a core has not loaded the current revision (it may
still sign with the key); a key that never signed retires at once. An `adopt`
that leaves a file key out because the row is full warns and exits 2. **generate** and **promote** are also
refused while a core runs a release that does not read the row (`409
oauth-signing-keys-cores-behind`: it would publish a JWK Set without the stored
keys), and the first **generate** while this core's files hold keys (`409
oauth-signing-keys-files-not-adopted`: adopt them first). `force: true`
(`--force`) lifts all of these (a compromised key: retire it now) and is
recorded in the audit and the platform trail. A row this core cannot open is
never changed partly (`409 platform-config-secret-unreadable`). The row is
sealed under the key root: while a change of the key root is declared, every
act (adopt included) is refused (`409 platform-config-key-root-change-declared`)
unless forced, as any write of a platform secret (the cores still under the
other root could not open it); the forced act is warned and recorded
(`keyRootChangeDeclared`, `overridden` names `key-root-change`).

Moving file keys into the store: run `signing-keys adopt` on the shell of each
core whose files hold keys, one after the other, within `idTokenTTL` (a core
not adopted yet signs with the stored first key while the id_tokens it signed
itself are no longer published; or pin the key on it until its turn); then
generate, promote and retire the adopted keys with the wizard; remove the file
lines one release later. A platform with no key has nothing to move: the first
`generate` turns OpenID Connect on.

Without a row (or on a core that pins the key), the list of the files is
rotated by hand in three restarts:

1. Add the new key **second** and restart. Wait at least the JWK Set cache
   lifetime (5 minutes, longer if your relying parties cache it longer): the
   key is published, not yet signing.
2. Move it **first** and restart: it signs from then on; the old key stays
   published.
3. Once `idTokenTTL` has passed, remove the old key and restart.

File keys are secrets: keep them readable by the server only.

### `audAllowList` (removed)

No longer read. The `aud` values a registry client may name at
`/oauth2/authorize` are registered per client (`create-registry --audience`).
A configuration that still sets the key gets a boot warning; remove it.

### Token lifetimes

`accessTokenTTL` is short by design; clients renew via the refresh token.
`refreshTokenTTL` is a **sliding** window (each refresh resets it), bounded by
`refreshTokenAbsoluteTTL` (a hard cap regardless of activity).
`refreshRetireGraceSeconds` (default 60, clamped to `[0, accessTokenTTL]`) is how
long the access token a refresh replaces keeps working; keep it at or above
`refreshReuseGraceSeconds`.

These three lifetimes are also **caps**: a client registered with its own
(`--access-token-ttl`, `--refresh-token-ttl`, `--refresh-token-absolute-ttl`,
§ 3c) gets the shorter of its value and the platform's. Lowering a setting
lowers every client at its next token, except the absolute lifetime of a
refresh chain already started (fixed when the chain began). One exception:
the sessions a client obtains by exchanging a shared access last its
`--access-exchange-ttl` (at most 90 days, never past the access's expiry),
which `accessTokenTTL` does not cap (§ 1e).

### ⚑ Per-deployment config agreement (multi-core)

On a multi-core deployment each core serves its own discovery document, whose
`issuer` and endpoints name **that core** (see `issuer` above): the code and
refresh exchanges must reach the issuing core, and no core forwards them.
Apart from `issuer` and the per-core secret `stateKey` (each core signs its own
consent states), **every core in a cluster MUST
carry the same `oauth:` block.** A drifting block on one core (different TTLs, grant types, DPoP or
revoke settings) produces inconsistent token behaviour depending on which core
served the user. Treat it as a deployment-wide invariant and roll it out to
all cores together. The signing keys are best held once for the platform in
the store (see `signingKeys` above); per-core file keys still work where each
core is its own issuer.

### `clientMetadataDocuments` (an https URL as `client_id`)

The settings of § 1f. Platform-wide (identical on every core), except
`client.allowedAudiences` when it names each core's own resource URL; with
per-user entries (`https://{username}.<host>/...`, § 1c) it is identical on
every core too.

| Key | Meaning |
|---|---|
| `mode` | `off` (default), `allowList` or `any` (§ 1f, policy) |
| `allowedHosts` | `allowList`: the hosts whose documents are accepted. Lower-case host names (exact match), `host:port` for another port than 443, `*.example.com` for exactly one more label (never the apex). An empty list with `allowList` stops the boot |
| `deniedHosts` | both modes: never accepted (same syntax, wider match, below); checked first |

One entry syntax, two matches: an allow entry grants, so it is as narrow as
written; a deny entry withdraws trust from an owner, who mints ports and
sub-domains at will, so it is wide.

| Entry | in `allowedHosts` matches | in `deniedHosts` matches |
|---|---|---|
| `client.example` | that host on port 443 | that host on every port |
| `client.example:8443` | that host on port 8443 | that host on port 8443 |
| `*.client.example` | one label below (`a.client.example`), port 443; never the apex | the apex and every depth below (`client.example`, `a.b.client.example`), every port |
| `cacheSeconds` | a fetched document is reused this long (default 3600) |
| `staleGraceSeconds` | a client whose refetch fails stays usable this long past its last fetch (default 86400) |
| `negativeCacheSeconds` | per core: a refused or invalid URL is not fetched again within this time (default 60) |
| `fetchTimeoutMs`, `maxDocumentBytes` | the fetch bounds (5000 ms, 16384 bytes) |
| `fetchesPerMinute` | per core, all hosts (default 60); 10 per host |
| `newClientsPerMinute` | per core: new client rows written per minute, before any consent (default 10, at most `fetchesPerMinute`) |
| `unconsentedRowSeconds` | a row no consent reached (and no `refresh-metadata` pinned) is deleted, without a tombstone, once older than this (default 3600, at least 600) |
| `authMethods` | what a document may declare as `token_endpoint_auth_method`: `none`, `private_key_jwt` |
| `client` | the template (§ 1f): `scope` and `allowedAudiences` are required when the mode is not `off`; `subjectType` (`pairwise` by default), `launchTypes`, `maxEntries` (1 to 1000, default 200), `offlineAccessAllowed`, `accessTokenTTL` / `refreshTokenTTL` / `refreshTokenAbsoluteTTL` (seconds, `null`: the platform's), `regions` |

The boot refuses a malformed block (an unknown key, a malformed host entry, a
template without scope or audience, ...); with `mode: off` the rest is not
checked and a warning names what is set but unused. The template's `scope` is
checked against the installed extension's grammar when the core starts (a
warning names a template the grammar refuses: every such client's
authorization then answers `invalid_scope`). `bin/check-config.js` runs the
same shape check.

---

## 3. Registering application accounts — `bin/oauth-client.js`

Client management is a CLI on the core. It is **promotion-only**: the target
user account must already exist (created through the normal `/reg/users` flow);
the CLI turns an existing account into an application account and writes its
OAuth client record. Run `create` on the account's **home core**: the record
stores the account's user id, which only that core can resolve (on a multi-core
platform the CLI names the hosting core when run elsewhere). `show` prints the
record plus the account username resolved on the core it runs on.

**By default the `client_id` is the app account's username.** Promoting user
`acme-app` yields `client_id = acme-app`.

That id is a key in the platform store (the client record, its revocation
tombstone, the DPoP keys seen), it is replicated to every core, and it travels
in URLs and in the name of the access the grant mints. So with the default, the
app account's username does too, whatever the platform's PII mode. A deployment
that keeps usernames out of the platform store registers an opaque id instead:

```
node bin/oauth-client.js create acme-app --client-id k7Fq2LmZ4pR8 --redirect-uri https://app.example.com/cb
```

The account is still named on the command line (it is what the record points
at, as a user id), but `client_id` no longer carries it. An id is 4 to 64
characters of `A-Z a-z 0-9 . ~ -` (no `_`: the store scans keys with SQL
`LIKE`, where it is a wildcard). Registering an id that already exists, or one
that is an account name on the platform, is refused. Prefer an id no username
could ever take, which means anything holding an uppercase letter, a `.` or a
`~`: usernames are lowercase letters, digits and `-`, so `k7Fq2LmZ4pR8` can
never collide with one.

Two things still carry the username unless you act:

- **`client_name`**, shown on the consent screen and stored in the record.
  With `--client-id` it defaults to the id; pass `--name` to set what users
  read.
- **the capability URL of a `cmc:` offer**, which an authorization-code client
  needs. It is built from the publishing account's API endpoint, so it names
  that account, and it is stored in the record and travels in the signed
  state. Publish the offer from an account whose name is not sensitive.

`client_id` cannot be changed afterwards: `update` refuses the flag, because
the id keys the record. Moving an app to an opaque id means revoking the client
and creating it again. That kills its live tokens and refresh chains, and every
user re-runs the authorization flow; their consent records survive (they are
keyed by the offer, not by the client), and the accesses and streams the old id
created stay on their accounts.

```
node bin/oauth-client.js create <username> [--client-id <opaque-id>] \
    --redirect-uri <uri> [--redirect-uri <uri> ...] \
    [--scope cmc:<name>] [--cmc-offer <name>=<capabilityUrl>] [--grant-type <name> ...] \
    [--name <s>] [--logo-uri <s>] [--client-uri <s>] [--application-type web|native] \
    [--jwks-file <path> | --jwks-json <json> | --jwks-uri <https-url>] [--signing-alg <alg> ...] \
    [--access-token-ttl <s>] [--refresh-token-ttl <s>] [--refresh-token-absolute-ttl <s>] \
    [--offline-access true|false] [--region <key> ...]
node bin/oauth-client.js list
node bin/oauth-client.js show   <clientId>
node bin/oauth-client.js update <clientId> [--redirect-uri <uri> ...] [--scope <s>] ...
node bin/oauth-client.js rotate-secret <clientId> [--previous-valid-for <seconds>]
node bin/oauth-client.js revoke <clientId> --yes
node bin/oauth-client.js list-keys [<clientId>]
node bin/oauth-client.js revoke-key <jkt> --yes
node bin/oauth-client.js unrevoke-key <jkt> --yes
node bin/oauth-client.js list-revoked-keys
```

(`list`, `show`, `update`, `rotate-secret`, `revoke`, `suspend`, `resume` and
`purge-grants` work on both client kinds; registry clients are created with
`create-registry`, § 3b, where `suspend`, `resume` and `purge-grants` are
described.)

Notes:

- **An unknown flag is refused** by `create`, `create-registry` and `update`
  (`<command>: unknown flag --x`), and so is a flag that needs a value given
  without one (`<command>: --x requires a value`): exit 1, nothing written.
  The registry flags (`--auth-method`, `--audience`, …) are unknown to
  `create`.
- **`--redirect-uri` is repeatable and required** — pass the flag once per URI.
  At least one is mandatory on `create`. Matching is exact, except that on a
  plain-`http` loopback host (`127.0.0.1`, `[::1]`, `localhost`) any port is
  accepted: register `http://localhost/callback` for a native or CLI client
  that listens on an ephemeral port. The three host forms are not
  interchangeable; register each one the client may send.
- **`--scope` is repeatable**; one value may hold several space-separated
  tokens, which are split (on `create`, `update` and `create-registry`).
- **`--cmc-offer <name>=<capabilityUrl>` is repeatable** — registers the
  consent offer behind each `cmc:<name>` scope token (see § 1b). Every
  `cmc:<name>` in `--scope` must have a matching `--cmc-offer` entry;
  registration fails fast otherwise. Publish each offer on its own scope
  stream (§ 1b, "One scope stream per offer"): `create` and `update` print a
  reminder when a client has several offers.
- **`create` registers a PUBLIC client** (PKCE-only, no secret) — the common
  case for browser apps. It does not mint a `client_secret`.
- **`rotate-secret <clientId>`** mints a `client_secret`, promoting the client to
  **confidential** (for server-side apps). The plaintext is printed **once** and
  only its bcrypt hash is stored; re-run to rotate. The old secret is refused
  at once, unless `--previous-valid-for <seconds>` (30 days at most) keeps it
  valid that long while the app switches (§ 3c). On a registry client it works
  only for `client_secret_basic`; one
  registered with `none` or `private_key_jwt` is refused, nothing written
  (switch it with `update <clientId> --auth-method client_secret_basic`).
- **`show <clientId>`** prints the client secret (and a rotated one) as
  `"(set)"` when the client has one, never the hash, and JWK Sets as `kid`,
  `kty`, `crv`, `alg` and thumbprint only; then the pinned algorithms, the
  client's lifetimes and the end of a rotated secret's window.
- **`revoke <clientId> --yes`** removes the client row (no new consent, no
  refresh) and writes a platform-wide tombstone: every core refuses the live
  access tokens minted before it within `oauth:clientRevokeCheckSeconds`
  (default 30 s). Re-registering the same id does not clear the tombstone
  (tokens of the new registration are honoured). The users' grants stay until
  `purge-grants` (§ 3b), which `revoke` prints as the next step.
- **DPoP keys.** `list-keys [<clientId>]` lists the DPoP key thumbprints
  (`jkt`) seen bound to a client's tokens, most recently used first, flagged
  `REVOKED` where revoked. `revoke-key <jkt> --yes` revokes one key across the
  platform: every core stops the live tokens bound to it within
  `oauth.dpop.keyRevokeCheckSeconds` (default 30 s), and it can neither mint nor
  rotate tokens. `unrevoke-key <jkt> --yes` reverses it; `list-revoked-keys`
  lists the revoked keys.
- `application-type native` is for installed/mobile apps that use a loopback or
  custom-scheme redirect; `web` is the default for server-hosted apps.

### Public vs confidential clients

A browser SPA that cannot keep a secret stays a **public** client — as created
by `create` — and authenticates the token endpoint with PKCE only
(`token_endpoint_auth_method: none`). A server-side app becomes **confidential**
by running `rotate-secret` to obtain a `client_secret`, which it then presents
via `client_secret_basic`. PKCE is mandatory either way.

---

## 3b. Registry clients: `create-registry`

A registry client (§ 1c) needs no account: run `create-registry` on any core.
The `client_id` follows the same rules as `--client-id` above (4 to 64
characters of `A-Z a-z 0-9 . ~ -`, not an existing client, not an account name
on the platform, not starting with `url~`).

Registry clients are of three origins: **curated** rows, which the operator
registers with `create-registry` (`origin` absent or `operator`),
**metadata-document** rows, which the core writes from a client's metadata
document (§ 1f; `list` shows them with `metadata-document <url>`), and, with
`oauth.clientRegistration.mode: delegated`, **developer** rows owned by the
account that registered them (`origin: developer`, `owner: { userId }`). The
commands for metadata-document rows:

```bash
node bin/oauth-client.js list --origin metadata-document [--host <host>]
node bin/oauth-client.js show <url|key>          # the URL, the host, last fetch and use
node bin/oauth-client.js check-metadata <url>    # fetch and validate now, print the client it gives, write nothing
node bin/oauth-client.js refresh-metadata <url|key>   # fetch now and rewrite the client, print what changed
node bin/oauth-client.js template-from <clientId>     # the oauth.clientMetadataDocuments.client block of a curated client
node bin/oauth-client.js revoke <url|key> --yes  # prints the deny-list hint: the URL would create the client again
```

`suspend`, `resume` and `purge-grants` take the URL or the key too; a suspension
survives refetches. `update` and `rotate-secret` refuse such a client: its
document and the template decide. `check-metadata` and `refresh-metadata`
bypass the caches and the fetch budgets (operator actions).

```
node bin/oauth-client.js create-registry <clientId> \
    --redirect-uri <uri> [--redirect-uri <uri> ...] \
    --scope <s> [--scope <s> ...] \
    --subject-type public|pairwise \
    (--audience <url> [--audience <url> ...] | --any-audience) \
    [--auth-method none|client_secret_basic|private_key_jwt] \
    [--jwks-file <path> | --jwks-json <json> | --jwks-uri <https-url>] [--signing-alg <alg> ...] \
    [--access-token-ttl <s>] [--refresh-token-ttl <s>] [--refresh-token-absolute-ttl <s>] \
    [--offline-access true|false] [--can-introspect] [--can-exchange] \
    [--can-exchange-access [--access-exchange-ttl <s>]] [--account-binding] \
    [--allow-insecure-redirect] [--allow-feature webhooks|secretSharing|accessCreation|relationshipReach ...] \
    [--extra <key>=<value> ...] [--grant-type <name> ...] \
    [--name <s>] [--logo-uri <s>] [--client-uri <s>] [--policy-uri <s>] [--tos-uri <s>] \
    [--contact <s> ...] [--launch-type <s> ...] \
    [--localized-name <lang>=<text> ...] [--description <text> | --localized-description <lang>=<text> ...] \
    [--software-id <s>] [--max-entries <n>] [--region <key> ...]
node bin/oauth-client.js suspend <clientId>
node bin/oauth-client.js resume  <clientId>
node bin/oauth-client.js update  <clientId> [flags] [--approve]
node bin/oauth-client.js purge-grants <clientId> --yes
node bin/oauth-client.js unbind <clientId> [--force]
node bin/oauth-client.js bind <clientId> --username <name>
node bin/oauth-client.js validate <clientId> --digest <review digest>
node bin/oauth-client.js unvalidate <clientId>
```

Flags:

- **`--config <file>`** (every command): the configuration file the core is
  started with, for a core started with `--config`; a file that does not exist
  is refused.
- **`--scope`** (repeatable; space-separated tokens in one value are split):
  the client's **maximum scope set**, in the grammar of the installed
  extension. At least one is required. Requests beyond it answer
  `invalid_scope`; a registered scope the grammar refuses is reported at boot.
- **`--subject-type public|pairwise`** is **required, with no default**, and
  echoed back: `public`, the app sees the user's stable internal id (an alias
  only when its offer asks for a pseudonym); `pairwise`, always an alias, one
  per user and client, at which the app addresses the account (§ 1c,
  pseudonymous subjects).
- **`--audience <url>`** (repeatable): the absolute `https` resource URLs the
  client may name in the `aud` or `resource` parameter of `/oauth2/authorize`
  (refusal: `invalid_target`). At least one is required, unless
  **`--any-audience`** registers the client explicitly for any audience (no
  list check: a well-formed `aud` / `resource` is stored and answered as
  introspection `aud`, § 1c). The two exclude each other.
  `https://{username}.<host>/...` names each account's own address: at
  consent the label must be the signed-in account's username (§ 1c,
  per-user addresses). Adding one is a change of what the client may reach
  (vetted, as any audience); removing one is a narrowing (`purge-grants`
  hint). `template-from` prints it as stored: a per-user entry is valid on
  every core, an exact one names one core's resource URL.
- **`--allow-insecure-redirect`**: plain-http redirect URIs are refused unless
  their host is a loopback one (`127.0.0.1`, `[::1]`, `localhost`); this flag
  accepts them on other hosts. Such clients are reported at every core boot.
- **`--allow-feature webhooks|secretSharing|accessCreation|relationshipReach`** (repeatable):
  lifts the default forbid of that feature on the client's grants (§ 1d), or,
  for `relationshipReach`, lets the client's offers hold it (§ 1c "Scope rules
  the core enforces"; without it such an offer is refused). Only these four
  features are accepted; `--allow-feature none` clears the list. `create-registry`
  and `show` print the features forbidden on the client's grants.
- **`--auth-method`**: `none` (the default, a public client using PKCE only),
  `client_secret_basic` (a secret is minted and printed **once**), or
  `private_key_jwt` (needs `--jwks-file`, `--jwks-json` or `--jwks-uri`, § 3c).
  The key flags and `--signing-alg` go with `private_key_jwt` only: with
  another method they are refused, nothing written.
- **`--can-introspect`**: the resource-server role, the client may call
  `/oauth2/introspect` (§ 1). Confidential clients only (`client_secret_basic`
  or `private_key_jwt`); refused with `--auth-method none`.
- **`--can-exchange`**: the resource-server role of token exchange (§ 1e): the
  client may exchange at `/oauth2/token` a token issued for one of its
  `--audience` values for a derived session of its own. Registry clients
  only, confidential (`client_secret_basic` or `private_key_jwt`), with an
  audience list: refused with `--auth-method none` or `--any-audience`.
  `create-registry` echoes the audiences it covers, `show` prints
  `can exchange:   yes (audiences: …)`. A vetted field (below).
- **`--can-exchange-access`**: the client may exchange at `/oauth2/token` the
  token of a shared access it holds for a read-only session of that account,
  issued for one of its `--audience` values (§ 1e, exchanging a shared
  access). Same rules as `--can-exchange`: registry, confidential, an audience
  list. **`--access-exchange-ttl <s>`** (with it only): the lifetime of those
  sessions, at most `7776000` (90 days), never past the access's own expiry;
  not capped by `oauth.accessTokenTTL`; default: the client's access-token
  lifetime. `show` prints `can exchange access: yes (…)`. Both are vetted
  fields (below).
- **`--account-binding`** (also on `update`; `false` withdraws it): the
  client serves one account, the one named with `bind`, and may then
  obtain by `client_credentials` a session of at most five minutes under that
  account's grant, issued for its one audience (§ 1c, client credentials for a
  client bound to one account). Needs `--auth-method private_key_jwt`, exactly
  one `--audience` without `{username}` (never `--any-audience`), and
  `--grant-type authorization_code --grant-type client_credentials`. A vetted
  field (below); withdrawing it stops new sessions (those issued end within
  five minutes) and keeps the binding. `show` prints the bound account (its
  user id and the core it was bound on), or that none is bound yet.
  **`bind <clientId> --username <name>`** names the account (run it on the
  account's home core): the one way to bind the client; no account can
  consent before (`client-not-bound`), only that account after. First writer
  wins: refused when the client is bound to another account, nothing changed
  when it is bound to this one; recorded in the account's trail
  (`oauth.client.account_bound`, `source: operator`). `create-registry` and
  `update` print the `bind` command as the next step.
  **`unbind <clientId>`** releases the binding (no account can consent until a
  `bind` names one): run it on the bound account's home core, which checks
  the account holds no live grant of the client; `--force` releases it all the
  same (from any core). The command prints what still lives for the former
  account and for how long: no further `client_credentials` session (those
  issued end within five minutes); its refresh tokens and unexchanged codes
  refused at once (`invalid_grant`, on every core); its sessions already
  issued end within the client's access-token lifetime; its grant stays.
  **Then run `purge-grants <clientId> --yes` on that account's home core** to
  remove the grant and its rows (the command prints this step). `revoke` keeps
  the binding (a registration under the same id serves the same account once
  it consents again) and says so.
- **`--extra <key>=<value>`** (repeatable): a static field added to every
  token response of the client (`true`, `false` and numbers are stored as
  such, anything else as a string). Keys the core owns are ignored.
- **`--grant-type`** defaults to `authorization_code` and `refresh_token`;
  `client_credentials` is refused for registry clients, except with
  `--account-binding`.
- `--name` (the `client_name`, default the client id), `--logo-uri`,
  `--client-uri`, `--policy-uri`, `--tos-uri` are returned to the consent UI by
  `/oauth2/authorize/offer`. `--contact` and `--launch-type` are stored on the
  row and visible to the extension; the core does not act on them. An
  extension may grant on `--launch-type`, so changing it on `update` is vetted
  (below).

The boolean flags (`--any-audience`, `--allow-insecure-redirect`,
`--can-introspect`, `--can-exchange`, `--can-exchange-access`) take no value, or `true` / `false`; anything else is
refused. For `--contact`, `--launch-type`, `--extra`, `--policy-uri` and
`--tos-uri`, the value `none` means empty / unset.

**`suspend <clientId>` / `resume <clientId>`** (any client kind) refuse or
restore the client everywhere, with the description "this client is
suspended": `/oauth2/authorize` answers an HTML 400 and redirects nowhere,
`/offer` and `/accept` answer `403 access_denied`, every grant at
`/oauth2/token` answers `unauthorized_client`, introspection answers
`active: false` for its tokens, and the data API refuses its live access
tokens (403) within `oauth:clientRevokeCheckSeconds` (default 30 s). A
refused refresh consumes nothing, and sessions are not ended: the app's
tokens work again after `resume`. To end the grants and sessions for good,
run `purge-grants` (which `suspend` prints as the next step). A client under
review is refused the same way (below).

**`update <clientId>`** takes `--redirect-uri`, `--scope`, `--grant-type`,
`--name`, `--logo-uri`, `--client-uri`, `--jwks-file` / `--jwks-json` /
`--jwks-uri` (one replaces the other), `--signing-alg`, the lifetime flags,
`--offline-access`, `--region` and
`--can-introspect` (`false` withdraws it; a confidential client only) on both
kinds; on an app-account client also `--application-type` and `--cmc-offer`;
on a registry client also `--audience`, `--any-audience`,
`--allow-insecure-redirect` (`false` withdraws it), `--can-exchange` (`false`
withdraws it; checked against the row as written: auth method and audiences),
`--can-exchange-access` (the same; `false` withdraws it with its lifetime) and
`--access-exchange-ttl` (`none` clears it), `--subject-type`,
`--allow-feature`, `--policy-uri`, `--tos-uri`, `--contact`, `--extra`,
`--launch-type`, `--auth-method`, the profile flags (below) and `--approve`
(all refused on app-account clients:
`update: --x applies to registry clients only`), parsed as `create-registry`
parses them. A repeatable flag replaces the stored list; `none` clears
`--policy-uri`, `--tos-uri`, `--contact`, `--extra`, `--launch-type` and
`--allow-feature`. **`--auth-method`** moves the credentials with it: to
`client_secret_basic` mints a secret, printed **once**, and drops the key set;
to `private_key_jwt` needs a key set (given with the command or already on the
row) and drops the secret; to `none` drops both and needs `--yes` (the client
becomes public: its refresh tokens are then redeemed without client
authentication). The same method again changes nothing (use `rotate-secret` to
rotate). On a registry client a key set is accepted only with
`private_key_jwt`. An unknown flag, or a flag that needs a value given without
one, is refused and nothing is written.

Changing `--subject-type` needs `--yes`: existing grants keep their subject
and their sessions keep working, and each user sees the change, and must
acknowledge it, at their next consent (§ 1d). A registry row stored without a
subject type reads as `public`, is reported at boot and by `show`, and
`update` on it asks for `--subject-type`. `update` writes nothing when nothing
changed (`OK   client unchanged: <id>`). On a registry client, every write
ends the consent screens open for it at that moment (the synthesised offer is
pinned to the registration's version); app-account consents in flight are
unaffected (their offer travels in the state). After `OK   client updated: <id>`, `update` echoes what the flags
given changed: the subject type, the auth method (`<new> (was <old>)`), the
new `client_secret` (once), the audiences, the plain-http redirect setting and
the features forbidden on the client's grants.

### Vetting status, profile, regions, purge

**Status.** A client is `active`, `suspended` or `review`. On a registry
client, an `update` that changes a vetted field moves an active client to
`review`, unless the same command carries **`--approve`**. The vetted fields
decide where its codes and tokens land, how it authenticates, what it reaches
and for how long: redirect URIs, scope, key set (`--jwks-file`, `--jwks-json`,
`--jwks-uri`), auth method, `--signing-alg`, grant types, audiences
(`--audience`, `--any-audience`), `--allow-feature`, `--can-introspect`,
`--can-exchange` (it decides whose authorizations the client may reach),
`--can-exchange-access` and `--access-exchange-ttl` (which shared accesses it
may turn into sessions, and for how long), `--launch-type` (the core does not act on it, an extension may grant on it),
the lifetimes and `--offline-access`. Any change counts, a narrowing too, compared
as stored (the same scope tokens in another order are a change; an empty list
is the same as none). A narrowing (a scope token, audience, feature or launch
type removed, `--any-audience`, `--can-exchange` or `--can-exchange-access` withdrawn) is not applied to the grants given
before: they keep the permissions and audience stored for them until they end
(a withdrawn `--can-exchange`: the derived sessions already issued live out
their lifetime, at most the subject token's; `purge-grants` ends them, and,
for a resource server that is also a client with users' grants of its own,
those grants too; a withdrawn `--can-exchange-access`: the sessions already
issued are inactive from then on (§ 1e), and `purge-grants` deletes them and
leaves the shared accesses).
`update` says so and prints the step that ends them, `purge-grants <clientId>
--yes` (run on each core). Withdrawing refresh is applied at once: with
`--offline-access false`, or `refresh_token` removed from the grant types, a
refresh is refused. An extension reads the client's current row at every
refresh and introspection, so what it adds on a launch type follows the row
from the next refresh. Not vetted:
`--subject-type` (its own `--yes`), the display and contact fields,
`--region`, `--max-entries`. A `jwks_uri` client's published key set can
change without any `update`: the review step does not see it.

A client under review is refused like a suspended one. `/oauth2/authorize`
answers an HTML 400 and redirects nowhere (the redirect URIs on file may be
the change awaiting approval), the consent answers 403, `/oauth2/token` answers
`unauthorized_client` (a refused refresh consumes nothing), introspection
answers `active: false` for its tokens and refuses it as a caller, and the
data API refuses its live access tokens (403) within
`oauth:clientRevokeCheckSeconds` (default 30 s). Sessions are not ended: they
work again once the client is active. `update <clientId> --approve` approves
it; `resume` does not. A change made while the client is suspended is recorded
and the status kept; `resume` then refuses until `update <clientId> --approve`
approves it (the client staying suspended). `--approve` is an update like any
other: every write rule applies to the row. Each change of status (and each
approved change) is kept in the row's `statusLog` (time, `by`: `cli:` and the
OS user the CLI ran as, `cli:operator` when unset, or the account id or
`admin-key` for an act made over HTTP (§ 3d); from, to, reason, fields, and
the reviewer's `note` when one was given; the last 50), printed by `show`,
never handed to the extension. It is a trail, not an identity record.
App-account clients have no review step.

**Origin and validation level** (§ 2, `clientRegistration`). `show` prints
`origin: operator | developer (owner <userId>) | metadata-document` and
`validation level: <level> (<why>)`; `list` ends each line with the origin
(the owner of a developer's client as `owner:<userId>`) and the level. For a
client a developer registered (`origin: developer`):

```bash
node bin/oauth-client.js show <clientId>                       # review it; prints its review digest
node bin/oauth-client.js validate <clientId> --digest <digest>   # record the review: App Validated
node bin/oauth-client.js unvalidate <clientId>                 # withdraw it
node bin/oauth-client.js reject-submission <clientId> --digest <digest> --reason <text>
```

`show` also prints the submission such a client waits with (`pending`, § 3e:
when, by whom as an id, its draft event and digest). Its content is a draft
event of the owner's account, which the CLI does not read: approve it over
HTTP on the owner's home core (§ 3d), or with `validate` when its content is
already the row's (the client had no standing review: `validate` then clears
the submission). `reject-submission` takes it off with a reason (`--digest`:
the submission digest `show` printed; the row is otherwise unchanged; entry
`reject` in the `statusLog`); the CLI leaves no notice in the account.

`validate` approves the row as `show` printed it: `--digest` is required and
must still be the row's review digest (a change in between is refused, so
nothing is approved unseen; a digest starting with `--` may follow the client
id without the flag). It stores `validation.app = { v, at, by, digest }`
(`by` as in the `statusLog`); any later change of a reviewed field (an
`update` included) drops the App Validated level until the next `validate`.
Both are kept in the `statusLog` (reasons `validate`, `unvalidate`), which is
the record of a CLI act (the CLI runs outside the server: it writes no audit
row). They refuse an operator's client (App Validated by rule) and a
metadata-document client (its level follows
`oauth.clientMetadataDocuments.mode`). `validate` does not approve the changes
a client under review is held for: `update --approve` does (the HTTP `approve`
does both, § 3d). `purge-grants` and `revoke` also give back the accounts the
client counted against `maxGrants`.

**Profile** (registry clients; `none` clears on `update`, none of these puts
the client under review): `--localized-name <lang>=<text>` (repeatable; the
name per language, `--name` staying the plain fallback), `--description
<text>` or `--localized-description <lang>=<text>` (repeatable), both returned
by `/oauth2/authorize/offer` as `client.name` / `client.description` (a text,
or a map by language code), before sign-in too; `--software-id <s>` (RFC 7591
`software_id`); `--max-entries <n>`, the ceiling on the permission entries of
one authorization request (above it `/oauth2/authorize` answers
`invalid_scope`) and of the grant a re-consent would leave (the signed-in
`/offer` and `/accept` answer 400 `invalid_scope`, `reason: 'grant-too-large'`;
`/accept` counts the grant after the consent is applied, without its
exclusion masks, which never come from a consent (§ 1d), and the client's
default forbids, and leaves it unchanged when refusing): 1 to 1000, default the platform bound, 1000. Token lifetimes
are set with the lifetime flags (§ 3c). `--logo-uri` must be https on a host of `oauth:logoHosts` (§ 2);
a stored non-https logo is removed (and printed) by the next `update` or
`rotate-secret` of a registry client.

**Regions** (`--region <key>`, repeatable, any client kind): the regions of
the platform's `hostings` hierarchy whose cores serve the client. A core whose
`core:hosting` lies in another region (or in none) refuses it at
`/oauth2/authorize` (`unauthorized_client`), the consent, `/oauth2/token` and
introspection of its tokens (a resource server may introspect anywhere).
Without a `hostings` hierarchy the platform has one region, `default`. The CLI
refuses a region the platform does not declare. Without `--region`: every
region.

**`purge-grants <clientId> --yes`**: grants are not swept when a client is
revoked or suspended (each is deleted at the user's next consent). This
command deletes them now, on **this core**: every grant of the client (its
registry grants, and the consent grants its sessions are bound to, an
app-account client's CMC data-grant included) with its sessions, the accesses
they created, their aliases and refresh chains, then every other access minted
for the client (its `client_credentials` tokens), and any refresh token of the
client left in this core's keyspace; it prints the counts. Run it on each core
of the platform (`revoke` and `suspend` print it as the next step), or after a
change of subject type to make every user consent afresh.

- **CMC data-grants.** The purged data-grants are those a session of the
  client is bound to; a CMC relationship with the client's app account that
  no OAuth session ever used is left alone. Two app-account clients
  registered on the same offer share the user's data-grant (it is keyed by
  the offer, not the client): purging either one deletes it for both, and
  the users re-consent to both. The counterparty of a deleted data-grant
  gets no revoke notice (the CLI has no CMC hook); its reach ends all the
  same, and the app side's relationship record, now stale, clears when its
  next call with it fails.
- **Bound.** Introspection answers `active: false` at once. The CLI sends no
  cache invalidation to the running server: an API worker that cached a
  deleted session keeps honouring it for up to `caching:accessMaxAgeSeconds`
  (default 60 s), per worker.
- The command reads every refresh row of the platform's keyspace for this
  core: on a large platform it may take a while.

**`list`** prints one line per client, `<clientId>  <kind>  <status>
<subjectType|->`, so `list | grep public` lists the public registry clients.
**`show <clientId>`** prints the row (`"clientSecretHash": "(set)"` when the
client has a secret, never the hash; JWK Sets as `kid`, `kty`, `crv`, `alg`
and thumbprint only; the `statusLog`), then a note when the subject type is
unset and the features forbidden on its grants.

---

## 3c. Client keys, algorithms, lifetimes and secret rotation

These flags work on both client kinds (`create`, `create-registry`, `update`).

**Key set (`private_key_jwt`).** `--jwks-file <path>` or `--jwks-json <json>`
registers an inline public JWK Set; `--jwks-uri <https-url>` registers it by
reference instead (one excludes the other; on `update` the one given replaces
the other). Accepted keys: EC P-256 (ES256), EC P-384 (ES384), RSA of 2048 bits
or more (RS256, RS384). A key with private members is refused; a key may carry `kid`,
`alg` (it then verifies that algorithm only), `use` (`sig` only) and `key_ops`
(must include `verify`). A set of more than one key needs a distinct `kid` on every key, and an assertion must
then name its key in its `kid` header. An algorithm is verified only with a key
of its type: an RS384 header naming an EC key is refused. The keys are always
read from the registered set: an assertion whose header names a key set
(`jku`) is refused unless it names exactly the client's `--jwks-uri` (with an
inline set, any `jku` is refused).

`--jwks-uri` is fetched by the core like any counterparty call: `https` only,
no redirect followed, a `200` answer of at most 64 KiB (up to 100 keys), a 5
second timeout, loopback / private / link-local addresses refused before any
connection. `cmc.allowedPrivateHosts` widens what a `jwks_uri` may reach, and
the platform's own host names (`core.url`'s host, `dns.domain` and below, the
`service.api` host) are trusted by name, without the address check, as for
every counterparty call. Each core caches a fetched set for 5 minutes; an
assertion naming a `kid` the cached set lacks fetches it again (at most every
30 seconds), so a client adding a key just signs with it. While the URL
answers, a key the client withdraws stops verifying within 5 minutes; while it
does not, the last set fetched stays in use and the URL is retried every 30
seconds. A URL never fetched successfully is refused for 30 seconds after a
failure. Every failure answers the uniform `invalid_client`; the reason (a
refused assertion, an unusable `jwks_uri`) is in the server log as a warning.

**Pinned algorithms.** `--signing-alg <alg>` (repeatable: `ES256`, `ES384`,
`RS256`, `RS384`; `none` clears on `update`) stores `tokenEndpointAuthSigningAlgs`: an
assertion with another algorithm is refused. Without it, any supported
algorithm that fits a key of the set is accepted. Each pinned algorithm must
fit a key of an inline set. The list is the stored form of the registration
metadata `token_endpoint_auth_signing_alg` (one value in RFC 7591 registration,
a list here so that one client may use two algorithms).

Example: one client with an RS384 and an ES384 key, both algorithms pinned:

```
node bin/oauth-client.js create-registry my-backend \
    --redirect-uri https://app.example.com/callback --scope <scope> \
    --subject-type public --audience https://resource.example.com/ \
    --auth-method private_key_jwt --jwks-file ./jwks.json \
    --signing-alg RS384 --signing-alg ES384
```

with `jwks.json` holding `{ "keys": [ { "kty": "RSA", "kid": "rsa-1", "n": …,
"e": "AQAB" }, { "kty": "EC", "crv": "P-384", "kid": "ec-1", "x": …, "y": … } ] }`.
The assertion: `iss` = `sub` = the client id, `aud` = the token-endpoint URL
(or the issuer), a single-use `jti`, `exp` at most 5 minutes ahead.

**Lifetimes.** `--access-token-ttl`, `--refresh-token-ttl` and
`--refresh-token-absolute-ttl` (seconds; `none` clears on `update`) set the
client's own lifetimes, each capped by the `oauth:` setting of the same name
(§ 2): the session minted at consent, the code exchange, refresh and
`client_credentials` use them, and `expires_in` follows. A lower absolute
lifetime applies to chains started after the change. `--access-exchange-ttl`
(registry clients with `--can-exchange-access`, § 3b) is the one lifetime not
capped by the platform's: at most 90 days, never past the exchanged access's
expiry.
`--offline-access false` withholds refresh tokens: `offline_access` is dropped
from a registry client's request, the code exchange issues no refresh token,
and a refresh token issued before is refused (`unauthorized_client`) without
being used up (`--offline-access true` restores the default).

**Secret rotation.** `rotate-secret <clientId> --previous-valid-for <seconds>`
mints a new secret and keeps the one it replaces valid for that long (30 days at
most): both authenticate until then, the old one is refused after. Without the
flag (or with `0`) the old secret is refused at once: the right choice after a
leak. A second rotation ends the older secret; changing the client's
authentication method drops it.

---

## 3d. Review over HTTP (`/system/admin/oauth`)

The review acts of § 3b (`validate`, `unvalidate`, `suspend`, `resume`,
`update --approve` without other change) and the decisions about publishers
are also served over HTTP, for the administration portal and scripts. The
same code writes the row as the CLI does: an act gives the same row whoever
makes it, apart from `by` (the account id, or `admin-key`) and the reviewer's
`note`. Creating or editing clients stays with the CLI.

| Route | Permission |
|---|---|
| `GET /system/admin/oauth/clients?queue=true&pending=&origin=&status=&level=&region=&owner=` | `oauthClients:read` |
| `GET /system/admin/oauth/clients/:clientId` | `oauthClients:read` |
| `POST /system/admin/oauth/clients/:clientId/approve` `{ digest, reason? }` | `oauthClients:review` |
| `POST /system/admin/oauth/clients/:clientId/unvalidate` `{ reason }` | `oauthClients:review` |
| `POST /system/admin/oauth/clients/:clientId/suspend` `{ reason }` | `oauthClients:review` |
| `POST /system/admin/oauth/clients/:clientId/resume` `{ reason? }` | `oauthClients:review` |
| `GET /system/admin/oauth/clients/:clientId/submission` (owner's home core) | `oauthClients:read` |
| `POST /system/admin/oauth/clients/:clientId/submission/approve` `{ digest, reason? }` (owner's home core) | `oauthClients:review` |
| `POST /system/admin/oauth/clients/:clientId/submission/reject` `{ digest, reason }` | `oauthClients:review` |
| `GET /system/admin/oauth/publishers?status=&limit=&skip=` (answers `publishers` and `total`, the rows the filter keeps before the page) | `publishers:read` |
| `GET /system/admin/oauth/publishers/:userId` | `publishers:read` |
| `PUT /system/admin/oauth/publishers/:userId` `{ status, displayName?, regions?, reason, ifUpdatedAt?, replaceUnreadable? }` | `publishers:review` |

They take an administrator session (`Authorization: AdminSession <token>`)
or the admin key in scope `full` (refused under `break-glass`); none asks
for a second factor (each act is reversible and recorded). For an
administrator session, every act but `suspend` (publisher decisions included)
is served by the owner's home core only (see **Separation of duties** below);
with the admin key, only the two routes marked so in the table are. The `app-reviewer`
role holds every permission above; `operator`, `auditor` and `viewer` hold the
two reads.

**Region rule.** OAuth clients and publishers are platform-wide, so these
permissions come only from grants at scope `platform` or `region:<r>` (a zone,
hosting or core scope gives none, and the `localGrants` of a core's local
policy never do; a local policy may still withhold them on its core). Each
route then keeps to the rows the caller's grants holding its permission
cover: a grant at scope `platform` covers every row; a grant at
`region:<r>` covers a row whose `regions` are all `r`; a row with no
`regions` (every region) needs `platform`. This holds for the lists and the
reads too. A row out of reach answers 404, as a missing one (and as a missing
permission). A publisher row is judged on its own `regions` (absent:
`platform`), and a decision may only leave it in regions the reviewer covers.
A publisher decision counts for every client of the account, on every core:
so creating a publisher row (none stored yet) needs scope `platform`, and a
reviewer scoped to a region decides only the rows a platform reviewer
assigned to its region (for another account it gets 404).

**Separation of duties.** An administrator does not decide about its own
account's applications. An administrator session whose account owns the
client (a developer's client) or is the publisher, is an **active
delegate** of that account (a delegate's token is a personal token of the
account), holds an **active membership** of that account (a team member
of a group account), or is an **active delegate of such a member** (member on
the owner's core: a delegate token of the member's account reads the
membership's endpoint there and may draft as that member), is refused
`approve`, `unvalidate`, `resume`, `submission/approve`, `submission/reject`
and every publisher decision: `403 review-conflict-of-interest`, `data: {
clientId | publisherUserId, reason }` with `reason` `own-account`,
`delegate-of-owner`, `delegation-unverified`, `member-of-owner`,
`membership-unverified`, `delegate-of-member` or
`member-delegation-unverified` (below); nothing is written and
the refusal is recorded in the platform trail like other refused acts (who
tried, the error id, and the target with `conflict`: the reason, `elsewhere`
for a 421 or `unavailable` for a 503). `suspend` stays open to it: it only
stops a client (for instance on a leaked key), and lifting the suspension
(`resume`) is left to another reviewer. The admin key holds no account and is
not concerned; a client without owner (an operator's or a metadata-document
client) is never concerned, while a developer's client naming no owner is
refused to every session (`delegation-unverified`). The check comes after the
region rule (out of reach: 404). A relationship that is invited, stale or
detached does not count (an invitation becomes active only by the delegate's
own accept), nor a membership request not yet accepted, nor a membership
ended or expired; any membership of the account counts, whatever its team and
level.

The delegation records and the memberships live in the owner's account, so
**for an administrator session these acts are served by the owner's home core
only** (its list of delegates, the record a delegate's token is issued from,
and its membership accesses, and, for each member whose account is on that
core, that member's list of delegates), as `submission` is. Any other core, the
administrator's own included, answers `421 not-home-core` with `data.check:
'review-conflict'`: send the request to the owner's home core. A client built
on Node's `fetch` (undici) sends a request that got a 421 once more on its
own, so one refused call can leave two refusal records in the platform trail;
the core still answers 421, not a redirect. What the administrator's own
account records about its relationships is not read: the delegate's or
member's side grants nothing. A record without the delegate's account id
(written when the delegate's core did not report it, for instance an older
core), when neither that username nor the administrator's account is on the
owner's core, cannot be told apart from the administrator: refused as
`delegation-unverified` (this tells such an administrator that the owner has
an active delegate recorded that way). An owner with 1000 active delegation
records or more (one read returns at most 1000; invited and stale records are
not read) is refused the same way. A record naming the administrator decides
first: the answer is then `delegate-of-owner`. A membership records its
member's account id (`clientData.cmc.membership.memberUserId`, stamped by the
member's core on the membership request); one made before that (an earlier
release, or a member's core of an earlier release) names its member by
username only, and when neither that username nor the administrator's account
is on the owner's core it is refused as `membership-unverified`: another
reviewer, one whose account is on the owner's core, or the admin key decides.
On a multi-core platform, one such membership whose member is on another core
makes every reviewer whose account is not on the owner's core refused until
the membership is re-issued (the member leaves and asks again, the owner
accepts). A member's active delegate is compared the same way as the owner's,
and a delegate of any member naming the administrator decides first
(`delegate-of-member`). Otherwise a member's active delegate recorded without
its account id whose username is not on the owner's core, while the
administrator's account is not on that core either, cannot be told apart from
the administrator: every such administrator is refused
`member-delegation-unverified` for that owner, while a reviewer whose account
is on the owner's core is not. A member with 1000 active delegation records or
more (invited and stale records are not read) has every administrator session
refused the same way. The answer names neither the member nor the delegation:
the operator finds the members from the owner's membership accesses. It is
lifted when the member ends that delegation and attaches the delegate again
(the new record carries its account id when the delegate's core reports it)
or drops delegations, or when the
owner ends the membership; meanwhile a reviewer whose account is on the
owner's core, or the admin key, decides. A member whose account is on
another core is not read (its delegation records are on its own core): its
delegates are not seen by this rule. A lookup that fails answers `503 review-conflict-unavailable`
(`data.check: 'review-conflict'`, nothing done, retry): it is never read as
"no relationship".

A membership is the owner's record of an offer it accepted, and the owner's
core checks that offer before recording it. The offer must be in the offer
stream of its own invite link (where the member's core mints it, never an
event written elsewhere and shared), and the member it names must be the
account the link belongs to: for a member of this platform, the link is that
account's own endpoint (this platform's `service.api` for that username).
The member's account id is recorded only for a member of this platform, when
the account is on the owner's core with that id or the platform places it on
another of its cores (which stamped the offer it serves); a member of another
platform is recorded by name only. An id stamped by another core is as good as
that core: the guarantee holds once every core of the platform runs this
release (a core of an earlier release copies a client-written id). A
membership whose recorded id is not the reviewer's while its verified name
resolves on the owner's core to the reviewer is still the reviewer's
(`member-of-owner`): a wrong id never clears a member. So an owner can no longer record a chosen
reviewer of this platform as its member: the offer would have to be served
from that reviewer's own endpoint, minted by its core, which happens only
when the reviewer asks to join. `member-of-owner` therefore names a
membership the reviewer asked for. A membership recorded before this check
(an earlier release) is not re-verified: an owner that accepted, then, an
offer from a host it controls may hold a membership naming a reviewer who
never asked; another reviewer, `suspend` or the admin key stay open, and each
refusal is in the platform trail.

Consequences: an owner whose home core refuses replicated grants (a strict
local policy) is reviewed only by an administrator holding a local grant there,
or with the admin key; a client or publisher row whose account exists on no core
(a deleted account) answers 421 on every core to a session, and is decided with
the admin key or the CLI.

**What this does not cover.** The rule compares accounts, direct active
delegations, active memberships and the active delegates of members of the
owner's core, nothing more. It does not see: a former
team member who drafted what is reviewed and left the team before the act
(the draft's `modifiedBy` and the deleted membership keep the trace); a
delegate of a member whose account is on another core than the owner's (the
member's delegation records are not on the owner's core); a former delegate
of a member that kept the membership's endpoint (a bearer credential that does
not end with the delegation: detaching a delegate does not revoke the
relationship credentials it already read from the account's inbox, see
"Account delegation and relationship credentials" in
`components/cmc/README.md`); a membership held
under another identity (a second account, an account of another platform, a
plain shared access the owner hands over, or a membership recorded before
memberships were checked that names another account: see above); a delegate of a
delegate of the owner
(the owner's records name its direct delegates only; such a delegate cannot
obtain a token of the owner through the intermediate account, a delegate
token is refused that act with `403 delegation-chain-not-allowed`, but one
that signs in as the intermediate account itself can); one person holding
two accounts; a relationship ended by the owner just before the act, or begun
just after it; the admin key and shell access (`bin/oauth-client.js`), which
are the operator's. Who receives the `app-reviewer` role remains an
organisational decision.

**A client** is answered as `show` prints it: `{ client, validation, digest,
reviewStands, inQueue }`, where `client` is the row with `"clientSecretHash":
"(set)"` (never the hash), key sets by thumbprint, a capability URL's token
masked, and its `statusLog`; `validation` is the block the consent screen gets
(`level`, `publisher`, `validatedAt`); `digest` the review digest of the row as
it stands; `reviewStands` whether its stored app review still matches.
**The queue** (`queue=true`) is computed at each read: developer clients whose
review does not stand or that wait with a submission (`pending`, § 3e), and
clients under review; `pending=true` keeps the clients with a submission
waiting (`false`: those without). Further filters of the client list:
`level` (`nonValidated`, `publisherValidated` or `appValidated`, the level the
row has now), `region` (a region key, in the grammar of a client row's
`regions`, a letter or digit then up to 63 of letters, digits, `.`, `_`, `-`:
the clients whose `regions` list it; `-`: the clients listing none, served in
every region) and `owner` (an account id: the developer clients it owns). A
malformed filter answers `400`.
The list answers one line per client (id, kind, origin, owner, name, status,
regions, `pending: { digest, submittedAt, by }` when a submission waits, the
same review fields) in `clients`, and in `total` the number of clients every
filter keeps at the time of the call, before `skip` and `limit` (a client
added or removed between two calls shifts the pages). The filters and `total` apply after
the region rule: a row out of the caller's reach is neither listed nor
counted. Both lists take `limit` (1 to 1000) and `skip`; without them every
row is answered. A legacy row's account username is never answered.

**A metadata-document client** (§ 1f) is addressed by its row key: its line
carries `clientId: "url~<40 hex>"`, the key every `:clientId` route takes, and
`metadataUrl`, its id on the wire (a URL, which a path segment cannot carry);
a key naming no row answers `404`. Its level follows the metadata-document
mode, so it has no app review to approve or withdraw; `suspend` and `resume`
apply as to any client, and a later fetch of its document keeps the status
set.

**`approve`** validates the row as the reviewer saw it: `digest` must be the
row's current review digest, else `409` (`stale-resource`) and nothing is
written; the answer does not give the new digest: the reviewer reads the
client again, so what is approved is always what was read. On a developer's client it records
the app review (`validation.app`, `by` the acting account); on a registry
client under review it also approves the held changes (back to `active`), and
on a suspended one it approves the changes made meanwhile (it stays
suspended, `resume` then works), as `update --approve` does. On an operator's
or a metadata-document client with nothing held it is refused (`400`). A
client of any kind left under review is brought back the same way. On a
developer's client waiting with a submission, `approve` clears the submission
when its digest is the one approved (its content is the row's: an app without
a standing review applies a submission at once); a submission holding other
content (an App Validated client's) keeps waiting for `submission/approve` or
`submission/reject`. A row that a newer registration rule refuses answers
`400 invalid-operation` (nothing written; `suspend` still works on it).
`unvalidate` withdraws a developer's client review; `resume` refuses a client
under review or holding unapproved changes (`400`: approve it first).
Each act answers the client as above, with `changed` and `notified` (below).
A row changing under an act several times running answers `409
concurrent-update` (nothing written: read it again).

**A submission** (a developer's `oauthApps.submit`, § 3e) is a request for an
app review: the row holds only `pending: { digest, submittedAt, by, eventId,
eventModified }` (`by`: the account id, or `delegate:<relationship id>` for a
delegate, never a username; `eventModified`: the `modified` of the draft event
as submitted); the content is the draft event `eventId` in the owner's account.
So **the owner's home core** serves `submission` and `submission/approve`;
another core answers `421 not-home-core` (send the request to the account's
core; the portal tries the cores it reaches; a `fetch` client may send it
twice, see above). The region rule is applied
first: a client out of the caller's reach answers 404 on every core, before
the home-core rule. `submission` answers the client
as above with `submission: { pending, digest, matches, changedSinceSubmit,
applied, fields, audiencesOutsideBound, diff, candidate }`: the draft read
again on the live row, `digest` the review digest of the draft as read,
`matches` whether it is still the submitted one, `changedSinceSubmit` whether
the event is no longer the version submitted (its `modified` differs from
`pending.eventModified`), `applied` whether the row already holds that content (an app
without a standing review), `fields` / `diff` the reviewed fields it changes
(`{ from, to }` as the client is answered), `audiencesOutsideBound` the
audiences of the draft the platform no longer offers to developers' clients
(`oauth.clientRegistration.audiences`, read at each call) and `candidate` the
row approving it would write. The approval sends `pending.digest`; it is
possible only while `matches` is true, `changedSinceSubmit` false and
`audiencesOutsideBound` empty. **`submission/approve`** requires `digest` =
`pending.digest` (else `409 stale-resource`: a newer submission replaced it),
a draft that still gives it and is the event version submitted (else `409
submission-changed`; a draft deleted, trashed, moved or retyped: `409
submission-gone`; refused by the registration rules: `400`
`invalid-submission`, also when it lists an audience no longer offered,
`data.audiences`): the developer submits again. A submission withdrawn or
decided since it was read answers `409 no-submission`. The row then takes the draft's content (never the secret,
owner, origin, kind nor regions), held changes are approved as `approve`
does, the app review is recorded on the content approved (entry `validate`
with the reviewed `fields` changed) and `pending` is cleared.
**`submission/reject`** (`reason` required, `digest` = `pending.digest`)
clears `pending` (entry `reject` with the reason), nothing else: the live
version keeps serving, and content already applied at submit stays (suspend
the client to stop it); the answer says so with `applied: true` (the notice
too). It needs no account data and is valid on any core with the admin key;
for an administrator session it is served by the owner's home core, where
the separation of duties above is checked.

**Notices to the developer.** A decision about a developer's client
(`approve`, `submission/approve`, `submission/reject`, `unvalidate`,
`suspend`, `resume`, when it changed the row) or a change of a publisher's
status leaves, **when the account is on the core that served the act**, an
event in the account's developer space (`oauth-app/decision` on the app's
stream `:_cmc:apps:pryv-platform-portal:<clientId>`, read by its team;
`oauth-publisher/decision` on `:_cmc:apps:pryv-platform-portal`; streams
created when absent, under an existing `:_cmc:apps` only) with `{ act,
clientId?, status, level?, reason, applied?, at }`, and
one mail to the account (template `oauth-review-decision`, en and fr, switch
`services.email.sendOauthReviewDecision`, on by default; best effort). Neither
names the reviewer; the reason is addressed to the developer and its team. A decision taken
on another core is valid but leaves nothing in the account and sends no mail.
A publisher decision is noticed only to an account that entered the developer
space itself (it accepted the developer terms, asked for a publisher
validation, or holds a developer client); about any other account it is
recorded and nothing is written in the account nor mailed.
The answer says what was left: `notified: { event, mail }`. The decision is
recorded before the notice is written; the answer waits for the mail a few
seconds at most (past that it says `mail: false` and the send goes on, logged).

**A decision event is a notice, not the record.** The app stream is the team's
(a membership with `contribute` on it may write any event there, and edit or
trash the server's): a genuine notice has `createdBy` and `modifiedBy` both
`system`, a value no access can write. The authoritative state is the client
as `oauthApps.get` answers it (`statusLog` with the reviewer's note,
`pending`, `validation`) and the account's audit trail
(`oauth.client.reviewed`, `oauth.publisher.reviewed`); a tool showing the
decisions to the developer keeps to events with both fields `system` and
takes the state from `oauthApps.get`.

**A publisher decision** writes the row `{ status, displayName?, regions?,
statusLog, updatedAt }` (`status`: `none`, `pending`, `validated`,
`suspended`; `displayName` and `regions` left out are kept, `null` removes
them; the trail entry is `{ at, by, from, to, reason }`, the last 50). The
badge of the publisher's apps follows on every core at its next consent offer
or refresh (the row is read each time, nothing is cached). Setting a
publisher to `suspended` does not un-validate its reviewed apps: a client
whose app review stands stays App Validated; suspend each such client to stop
it. An account asks
for its validation with `oauthPublisher.request` (§ 3e): its row becomes
`pending` and keeps the developer terms it accepted (`agreement`), which a
decision keeps too. Since the account writes the name it asks for (on a row `none` or
`pending`), a decision `validated` on such a row names what the reviewer saw: either
`displayName` (the name validated, written by the decision) or `ifUpdatedAt`
(the `updatedAt` of the row as read; `409 stale-resource` when the account
changed the row since); with neither it is refused (`400`). Any decision may
carry `ifUpdatedAt`. The audit `diff` records the name before and after.
A stored publisher row that cannot be read is never replaced unseen: `get`
answers `{ userId, unreadable: true }` to a reader at scope `platform` (404 to
others), and a decision on it is refused (`400`, `data.unreadable`) unless it
carries `replaceUnreadable: true`, which only a reviewer at scope `platform`
may send (its trail entry says `from: unreadable`; the former trail and
agreement are lost). `list` answers such a row as `{ userId, unreadable: true }`
to a reader at scope `platform` (without a `status` filter).

**Audit.** Every act is recorded in the core's platform trail (method id,
who acted with the grant that gave the permission, `target` = `{ clientId }`
or `{ publisherUserId }`, `diff` = status and level before and after, the
reason, the digest given, for a submission `{ eventId, submittedAt,
submittedBy }` and the reviewed `fields` changed, and `notified`; accounts by
id only, never a username), in the acting administrator's own
trail (`admin.act`), and, when that account is on this core, in the trail of
the client's owner (`oauth.client.reviewed`) or of the publisher
(`oauth.publisher.reviewed`). That account reads its own trail: the record
there gives the act, the statuses and the reviewer's reason (write it for the
developer to read), and names the actor `platform-administrator`, never the
administrator's account. The reads of platform rows (`list`, `get`, the
publishers) are not recorded. The read of a submission (`submission`) reads
the owner's account (its draft event): it is recorded in the platform trail
(`target` = `{ clientId, draftEventId }`, no content), not in the account's
trail.

## 3e. Applications registered by accounts (developer API)

With `oauth.clientRegistration.mode: delegated`, a Pryv account registers its
own OAuth applications: **registry** clients of origin `developer`, owned by
the account (its publisher). An organisation uses a group account as the
publisher; its delegates act for it and its team members draft (below).

**Account API** (on the account's home core; the account's personal token or
a delegate's token of the account only: an app token or a shared token, a
group membership included, answers `403 forbidden`). Every method answers
`451 unavailable-method` unless the mode in force is `delegated` (read at each
call: a change of the setting applies at once).

| Route | Method id | |
|---|---|---|
| `GET /<username>/oauth-apps` | `oauthApps.list` | the account's applications |
| `POST /<username>/oauth-apps` | `oauthApps.create` | `201 { app, clientSecret? }` |
| `GET /<username>/oauth-apps/<clientId>` | `oauthApps.get` | |
| `DELETE /<username>/oauth-apps/<clientId>` | `oauthApps.delete` | |
| `POST /<username>/oauth-apps/<clientId>/submit` `{ draftEventId, draftModified, requestReview? }` | `oauthApps.submit` | `{ app, applied, pending }` |
| `POST /<username>/oauth-apps/<clientId>/withdraw` | `oauthApps.withdraw` | `{ app, withdrawn }` |
| `POST /<username>/oauth-apps/<clientId>/rotate-secret` `{ keepPreviousSeconds? }` | `oauthApps.rotateSecret` | `{ app, clientSecret }` |
| `PUT /<username>/oauth-apps/<clientId>/testers` `{ testers: [username] }` | `oauthApps.setTesters` | `{ app }` |
| `GET /<username>/oauth-publisher` | `oauthPublisher.get` | `{ publisher, terms, policy, limits, audiences }` |
| `POST /<username>/oauth-publisher/request` `{ displayName?, termsVersion? }` | `oauthPublisher.request` | the same |

The acts are recorded in the account's trail (a delegate's act names the
delegate, from its token's delegation marker); the three reads are not. On
the client and publisher rows (the platform store, read by reviewers), a
delegate's act is recorded as `delegate:<relationship id>` (the delegation's
id, stable over a rename), never by its username. Each
record names its target in `query`: `clientId` (the created one for `create`),
and for `submit` the `draftEventId`, `draftModified` and `requestReview`; for
`rotateSecret` `keepPreviousSeconds`; for `setTesters` the `testerCount`.
Never a registration, a draft's content nor a secret. In the per-access usage
counters, `submit` and `withdraw` count as writes.

**The registration** an account sets: `name` (required), `description`,
`logoUri`, `clientUri`, `policyUri`, `tosUri`, `contacts`, `softwareId`,
`redirectUris` (1 to 20 web addresses, as for metadata-document clients: an
absolute `https` URL, or plain `http` on a loopback host, without fragment nor
user information, none listed twice; a consent UI hands the user-agent to it,
so `javascript:`, `data:`, `file:` and private-use schemes are refused),
`scope` (the maximum scope set, in the installed extension's grammar, checked
at once), `allowedAudiences` (at least one, each an entry of
`oauth.clientRegistration.audiences` as written, below), `grantTypes`
(`authorization_code`, and `refresh_token`: both by default),
`applicationType`, `subjectType`, `tokenEndpointAuthMethod` (`none` by
default, `client_secret_basic`, `private_key_jwt` with `jwks` / `jwksUri` and
`tokenEndpointAuthSigningAlgs`). Any other field is refused (`400
invalid-registration`): the id (the server's, `dev-<random>`), the kind, the
owner, the regions (copied at creation from the publisher row: a publisher
without `regions` gives a client without, reviewed at scope `platform`), the
status, the review, the testers and every exception the operator grants a
curated client (features, introspection, token exchange, any audience,
plain-http redirects, lifetimes, entry ceiling, token response extras, launch
types). The row then goes through the rules of every client row.

**Audiences offered to developers** (`oauth.clientRegistration.audiences`,
platform-wide, default `[]`): the resource URLs a developer's application may
list, each an absolute `https` URL or the per-user form
`https://{username}.<host>/...`, compared as written. Empty (the default):
no developer's application can be registered, since every client names an
audience; the boot warns about it in mode `delegated`. A registration or a
draft naming another audience is refused (`400 invalid-registration` /
`invalid-draft`). Clients the operator registers and metadata-document
clients are not concerned. A developer reads the list in the `audiences` of
`oauthPublisher.get` (and `request`), exactly as configured, the per-user form
included (`[]` when the list is empty or invalid), e.g.
`"audiences": ["https://api.example.com/", "https://{username}.pryv.example.com/"]`.

**`create`** writes the client at once, `active`, at the level its publisher
gives (Non-Validated, or Publisher Validated once the publisher is
validated), so it is usable under that level's policy (`levels`, § 2). It is
refused: for a suspended publisher (`403 publisher-suspended`); unless
`whoMayRegister` admits the account (`validatedPublishers`: `403
publisher-not-validated` until a reviewer validates its publisher row); when
the platform sets developer terms the publisher has not accepted in their
current version (`403 developer-terms-not-accepted`, with the terms' `url`
and `version`); past the limits (`oauth.clientRegistration.limits`:
`appsPerAccount`, default 20, and `creationsPerDay`, default 5, a windowed
counter per account: `429` with `Retry-After`, `data.id` `too-many-apps` or
`too-many-creations`). A `client_secret_basic` client gets a secret,
answered **once** in `clientSecret`: the platform store holds its bcrypt hash
only, and no answer ever shows the hash (it is minted only once the limits
let the creation through). `rotateSecret` answers a new one the same way;
`keepPreviousSeconds` (0 to 30 days, default 0) keeps the replaced one
accepted meanwhile; at most 10 rotations a day per client (`429`, `data.id`
`too-many-rotations`). A creation that stopped between its index entry and
its row leaves an entry that stops counting against `appsPerAccount` after a
minute.

**Drafts and the team.** The application's working records live in the
publisher account, on the app's stream `:_cmc:apps:pryv-platform-portal:<clientId>`
(the portal creates it with the publisher's or a delegate's token): drafts
(type `oauth-app/draft`, content: a registration as above), tester proposals
and review thread messages, as plain events written with the events API. For
a group account, a team member holds a membership with `contribute` on that
stream (the group membership rule: `read` or `contribute`, nothing higher)
and writes drafts there; the member can call none of the methods above. A
draft changes nothing by itself: the server reads a draft only when the owner
or a delegate submits it. These streams are not hidden: an access of the
publisher account holding `*` (or the stream) reads drafts and threads, as it
reads the rest of the account. Nothing secret is written there. A team member,
or an active delegate of a team member, who is also a platform reviewer is
refused the review acts on the account's applications (§ 3d, separation of
duties).

**`submit { draftEventId, draftModified }`** reads that event on this core
(it must be an `oauth-app/draft` event of the app's own stream, not trashed:
else `404 unknown-draft` or `400 invalid-draft`). `draftModified` (required)
is the event's `modified` time as the submitter read it: a team member may
update a draft at any time, so a draft changed since is refused (`409
draft-changed`, `data.modified` the current value; read it again) and what is
applied is what the owner or delegate saw. The draft is then validated as a
registration, then:

- **App Validated client** (its review stands): nothing is applied; the row
  gets `pending: { digest, submittedAt, by, eventId, eventModified }`, the
  review digest of the submitted registration and the version of the event
  submitted, for a reviewer (a second submit replaces it).
  A draft that leaves the review digest unchanged (only fields the review
  does not cover, such as `contacts`) is applied at once without `pending`.
  `requestReview: false` is refused here.
- **Otherwise** (Non-Validated, Publisher Validated, a withdrawn review): the
  draft is applied to the row at once, its status unchanged (no `review`
  hold: the level's policy bounds what such a client does), and `pending` set
  to the digest of the row as applied, as the request for an app review.
  `requestReview: false` applies only. A client `suspended` or under
  `review` is never changed by a submit: it only gets `pending`.
- A change applied to the row adds a `statusLog` entry `{ at, by, from, to,
  reason: 'developer-submit', fields }` (`fields`: the reviewed fields it
  changed); the last 10 of these are kept, never pushing a reviewer's entry
  out.
- Never taken from a draft: the secret, the owner, the origin, the kind, the
  regions; a draft may not switch to or from `client_secret_basic` (register
  another application). Refused for a suspended publisher and without the
  current developer terms. Under `whoMayRegister: validatedPublishers`, a
  publisher set back to `none` keeps submitting to its existing applications
  (only `create` checks the validation; a suspension stops both).

`pending` is outside the review digest and holds no draft content. **`withdraw`**
clears it, nothing else (nothing is rolled back; to remove the application,
`delete`). A reviewer decides it on the owner's home core (§ 3d:
`submission/approve`, `submission/reject`; `approve` of the row clears it when
the row holds its content), and the decision is noticed in the app's stream
(`oauth-app/decision`) and by mail. A draft changed after its submission
(its `modified` no longer the one submitted) cannot be approved: submit it
again. A decision event on the app stream is a notice the team may also
write: a genuine one has `createdBy` and `modifiedBy` both `system`; the
state is the one `get` answers (§ 3d). **`delete`** removes the row and writes the revoke tombstone (every
code, refresh token and session of the client is void on every core), and
releases its counted grants; its grants on accounts stay as dead accesses
until the operator purges them (`purge-grants`, § 3b). The tombstones are kept
(every core's revoke cache reads them): their number grows with deletions, at
most `creationsPerDay` a day per account.

**Testers.** `setTesters` replaces the whole list: at most 50 usernames
(lower-cased), each an account of the platform (`400 unknown-testers` names
the others; a lookup that fails answers an error, never `unknown-testers`),
duplicates and the owner's own name dropped (the owner is always a tester).
The list is on the client row (outside the review digest), so a consent on
any core under a level whose policy is `testers` admits the owner and the
listed usernames. Tester proposals written by team members are never acted on
by the server. When an account is deleted, its username is removed from every
list on its home core's deletion; when an account changes its username, the
new name replaces the old one in every list (a failure is reported in the
change's `warnings`, step `oauth-testers`; the former name stays an alias of
the account, so no other account can take it).

**Publisher.** `oauthPublisher.get` answers the account's publisher row
(`status`, `displayName`, `regions`, `agreement`, the decisions without the
reviewers' ids), the developer terms in force (`oauth.developerTerms`), the
policy, the limits and the audiences an application may list (above).
`oauthPublisher.request` asks for a validation and answers the same; the
row becomes `pending` (absent, `none` or `pending`) or stays `validated`; while
not validated it may set the `displayName` asked for (a validated
publisher's name is the reviewers', `400 publisher-name-locked`); with
developer terms set, `termsVersion` must be their current version (`400
developer-terms-version-mismatch`) and the row records `agreement: { version,
acceptedAt }`, also written as an event `oauth-publisher/agreement` in the
account (stream `:_cmc:apps:pryv-platform-portal`) when that version was not
accepted yet: content `{ version, url, acceptedAt, by }`. `by` is `owner`
when the account's own token accepted, `delegate:<relationship id>` when a
delegate's token did (the tag the platform rows give a delegate; they name the
owner by its account id instead), or the bare `delegate` for a delegate token
whose marker carries no relationship id. Events written before this form hold
`delegate:<username>`. A new version of the terms is accepted again before the next
`create` or `submit`. Refused for a suspended publisher. A request that
changes nothing (same status, name and terms version) writes nothing; at most
10 requests a day change the row (`429`, `data.id` `too-many-requests`); the
row's trail keeps the last 10 of the account's own requests, never pushing a
reviewer's decision out.

**A suspended publisher** (a reviewer's decision, § 3d) can no longer create,
submit, set testers nor request; it can list, read, withdraw, rotate a secret
and delete. Nothing is suspended nor purged automatically: its clients
without a standing app review read Non-Validated at the next offer on every
core (their level's policy applies, refresh included when it is `refuse`).
**A publisher suspension does not un-validate reviewed apps:** a client whose
app review stands stays App Validated, with its full policy; to stop such a
client, a reviewer suspends it (`suspend`, § 3d), one act per client. Back to
`validated`, everything resumes.

**An account deleted** (on its home core): each client it owns is suspended,
its grants on that core purged, then removed with the revoke tombstone (also
when the suspension or the purge fails: the failure is logged, the client
never keeps serving without an owner); its publisher row is removed; its
username leaves every tester list.

**Acting for a publisher account as its delegate.** A delegate (an account the
publisher account made its delegate, see the account delegation API) calls
the methods above with a token on the publisher account, obtained with its
own personal token:

- `GET /<delegate>/delegations/controlled` lists the accounts it acts for:
  `{ controlled: [{ relId, controlled: { username, hostSlug }, status,
  origin, requestedAt, activatedAt }] }` (no credential; act for the rows
  `status: active`).
- `POST /<delegate>/delegations/controlled/<publisher>/token` answers
  `{ token, apiEndpoint }`: a personal access of the publisher account
  carrying the delegation marker, and the publisher account's endpoint,
  whose user-info part is that same token (a client keeps the `token` field
  and drops the user-info before storing or showing the endpoint).
  `404 delegation-not-found`: no relationship with that account (also once
  the publisher account detached the delegate on the same core);
  `410 delegation-not-active`: the relationship ended or is not active yet;
  `503 delegation-delivery-failed`: the publisher account's core could not be
  reached (the answer carries no detail of the failure, at most
  `data.peerStatus`; the core logs it).

The token is **owner-equivalent** on the publisher account, except for the
acts reserved to a genuine login (detaching a delegate, the second factor,
the credentials of other accesses). It is the session of that delegate on
the account, shared by every client of the same delegate: a second request
answers the same token while the session lives, and a client must **not**
call `auth/logout` with it (that ends it for the delegate's other clients
too); it asks for the token again when a call answers `invalid-access-token`.
`GET /<publisher>/access-info` with it answers `type: personal`,
`user.username` the publisher account, `delegation: { isDelegatedAccess:
true, controlledUsername, delegate: { username, hostSlug } }` and
`clientData.delegation.relId` (the `delegate:<relationship id>` the rows
record): a client checks these before using the token. Every act is
recorded as described above (the account's trail names the delegate; the
client and publisher rows, and a terms acceptance event's `by`, say
`delegate:<relationship id>`). An app or shared access the
delegate grants with it, and a team member's membership, answer `403
forbidden` on every method of the developer API. Once the publisher account
detaches the delegate, the token is refused (`invalid-access-token`) and no
new one is issued; the applications stay the publisher account's.

**Settings** (platform-wide, YAML): `oauth.developerTerms: { url, version }`
(`url` https, `version` 1 to 64 characters; both or neither) and
`oauth.clientRegistration.limits`. The public portal settings
(`GET /system/portal/settings`) answer `developer: { registration, whoMayRegister }`
so the developer space knows the policy without a session.

---

## 4. Reverse proxy & rate limiting

**open-pryv.io does not rate-limit `/oauth2/*` itself.** The authorization and
token endpoints are unauthenticated attack surfaces (credential stuffing,
code-guessing, discovery scraping); the operator **must** rate-limit them at the
reverse proxy.

Recommended thresholds (per client IP):

| Endpoint | Limit |
|---|---|
| `POST /oauth2/token` | 60 requests / minute |
| `GET /oauth2/authorize` | 300 requests / minute |

A ready-to-adapt nginx configuration — including the `limit_req_zone`
definitions and per-location `limit_req` directives — is in
[`docs/nginx-ingress-sample.conf`](nginx-ingress-sample.conf).

The consent redirect URL carries the signed state, which holds the requested
scope (up to 8192 bytes) and, with a launch context (§ 1c), its sealed block
(up to about 5.5 kB more): it can exceed an 8 kB request-line limit of a proxy
in front of the consent UI. Raise that limit there (nginx
`large_client_header_buffers`) if your clients send long scopes or launches.

---

## 5. Audit events

Every consent decision and token operation emits a structured audit event.
Collect these for security monitoring and incident response.

| Event type | Emitted when |
|---|---|
| `oauth.consent.shown` | consent screen presented to the user |
| `oauth.consent.granted` | user approved the authorization request |
| `oauth.consent.refused` | user declined the authorization request, or the core refused the consent (`reason`, e.g. `user-declined`, `permission-level-conflict`, `wrong-core`, `audience-account-mismatch`, `audience-not-listed`, `issuer-account-mismatch`, `launch-refused`, `launch-used`, `launch-expired`, `launch-wrong-account`, `client-bound-elsewhere` and `client-not-bound` with the attempting account in `attemptedBy`) |
| `oauth.code.exchanged` | authorization code successfully exchanged for tokens |
| `oauth.code.reused` | an already-consumed authorization code was presented again (attack signal) |
| `oauth.nonce.reused` | an OpenID Connect nonce already used by the client came back at a code exchange (refused; the code by its hash, never the nonce) |
| `oauth.token.issued.authorization_code` | access token issued via the authorization-code grant |
| `oauth.token.issued.client_credentials` | access token issued via the client-credentials grant; for a client bound to one account (§ 1c): `userId` the bound account, `accessId`, `dataGrantAccessId`, `grantedScope`, `bound: true`, `reused`; never a token |
| `oauth.token.client_credentials_refused` | an authenticated client-credentials request of a client bound to one account was refused (`reason`: `not-entitled`, `request-shape`, `no-binding`, `wrong-core`, `account-unknown`, `account-suspended`, `no-grant`, `audience-binding-off`, `scope-refused`, `too-many-sessions`; syslog only, never the assertion) |
| `oauth.client.account_bound` | a client registered with `--account-binding` was bound to the account (`userId`) by the operator's `bind` (`source: operator`); a first consent of 2.0.0-rc.111 wrote it without `source` |
| `oauth.client.account_unbound` | the operator released a client's binding (`unbind`): `boundUserId`, `source: operator`; syslog only |
| `oauth.token.refreshed` | access token renewed via the refresh grant |
| `oauth.token.reuse_detected` | a consumed or ended refresh token was presented again (`reason`: `revoked-token`, `foreign-client`, `within-grace`, or `chain-revoked`: theft signal, the chain is revoked) |
| `oauth.token.dpop_mismatch` | a refresh carried a DPoP proof that does not match the chain's key (refused) |
| `oauth.token.revoked` | a token was revoked (reuse detected, consent withdrawn, revoked by its client at `/oauth2/revoke`, or its chain ended while a refresh was in flight) |
| `oauth.token.introspected` | a resource server introspected a token (caller, `active`; `actorClientId` for a derived token; never the token; syslog only) |
| `oauth.token.exchanged` | a resource server exchanged a client's token (§ 1e): `clientId` the resource server, `subjectClientId`, `accessId` (the derived session), `subjectAccessId`, `dataGrantAccessId`, `reused`, `grantedScope`; never a token |
| `oauth.token.exchange_refused` | an authenticated exchange was refused (`reason`: `not-entitled`, `request-shape`, `subject-inactive`, `subject-client-unavailable`, `foreign-audience`, `subject-resource-mismatch`, `wrong-core`, `audience-account-mismatch`; syslog only) |
| `oauth.token.access_exchanged` | a shared access was exchanged (§ 1e): `clientId` the caller, `userId`, `subjectAccessId` (the shared access), `accessId` (the session), `audience` (the resource; for a per-user one, the caller's `{username}` entry it matched), `grantedScope`, `reused`; never a token nor the account's name |
| `oauth.token.access_exchange_refused` | an authenticated exchange of a shared access was refused (`reason`: `not-entitled`, `request-shape`, `foreign-audience`, `subject-inactive`, `wrong-core`, `account-suspended`, `subject-kind`, `subject-not-aliased`, `audience-account-mismatch`, `scope-refused`, `no-reach`, `too-many-sessions`; syslog only, never the token nor `subject_account`) |
| `oauth.client.metadata_fetched` | a client metadata document was fetched (§ 1f): `clientId` (the row key), `metadataUrl`, `host`, `outcome` (`created`, `refreshed`, `unchanged`), `changedFields`; syslog only |
| `oauth.client.metadata_refused` | a client metadata document URL was refused or its document unusable, or such a client was refused `invalid_client` at `/oauth2/token`, `/revoke` or `/introspect`: `metadataUrl`, `host`, `reason` (`url`, `host-policy`, `unreachable`, `invalid`, `budget`, `client-auth` with the endpoint and grant type in `detail`), `detail` (the server-side reason, never the document), `suppressed`, `dropped`; syslog only. Sampled: at most one row (and one warning line) per host, reason and minute on each core, carrying in `suppressed` the count of refusals of that host not emitted in its minute before; and at most 60 refusal records per reason and minute per core over every host, the first record after a capped minute carrying in `dropped` the count the cap dropped in it (a storm that stops leaves its last count unreported; its evidence is the 60 records); `metadataUrl`, `host` and `detail` cut to 256 characters; a `client-auth` grant type outside the known ones reads `other` |

`oauth.consent.shown` carries `metadataUrl` and `metadataHost` for a
metadata-document client. Registry clients emit the same events. `oauth.consent.granted` carries
`subjectChange` when the consent switched the grant's subject mode (§ 1d), and
`validationLevel`, the client's level at the consent (§ 2, `clientRegistration`).
With a launch context (§ 1c), `oauth.consent.shown` and `oauth.consent.granted`
carry `launch: true` and `launchId` (the first 16 hex characters of SHA-256 of
the launch's `burnId`), `granted` also `launchReach: true` when the launch has
a reach, and a launch refusal carries `launchId` when one is known; never the
context nor the `burnId`.
A consent refused by the policy of the client's level is an
`oauth.consent.refused` with `validationLevel` and `reason`
`client-not-validated`, `client-testers-only`, `client-scope-template`,
`client-grant-limit` or `developer-clients-not-served`.

The review acts over HTTP (§ 3d) are administration records: the method ids
`system.oauthClients.approve | unvalidate | suspend | resume |
approveSubmission | rejectSubmission` and `system.publishers.set` in the
core's platform trail, with `system.oauthClients.getSubmission` (the read of a
submission reads the owner's account: recorded there too, `target` =
`{ clientId, draftEventId }`; the other reads of this family are not), and the rows
`oauth.client.reviewed` (the client owner's trail) and
`oauth.publisher.reviewed` (the publisher's trail) when that account is on the
core where the act ran. A CLI act is recorded in the row's `statusLog` only.

`oauth.code.reused` in particular should page: per RFC 6749 a code is
single-use, so a reuse means either a broken client or a stolen code.

---

## 6. Troubleshooting

| Symptom | Likely cause |
|---|---|
| `/oauth2/authorize` → `invalid_scope` | scope is not exactly one registered `cmc:<offer-name>` reference, the offer's capability URL expired/was invalidated, or (on a client registered before `--scope` values were split) scopes were space-joined into one `--scope` value at registration |
| `/oauth2/authorize` → HTML 400 "redirect_uri does not match any registered URI" | the request's `redirect_uri` is not exactly one of the registered URIs (on plain `http` to `127.0.0.1`, `[::1]` or `localhost` only the port may differ, and the host must be a registered form: register each loopback form the client sends, § 3) |
| `/oauth2/token` → `invalid_grant` (PKCE) | the `code_verifier` does not match the `code_challenge` sent at `/authorize`, or the code expired / was already used |
| `/oauth2/token` → `invalid_client` | confidential client presented a wrong/rotated `client_secret` |
| `/oauth2/token` → `invalid_grant` on a multi-core deployment, the core logs "presented to core" | the exchange reached a core other than the one that issued the code: an `oauth.issuer` shared by several cores (see §2) |
| `/oauth2/token` → `invalid_grant` "not issued by this issuer"; `/oauth2/authorize/*` → `reason: issuer-mismatch` | `oauth.perUserIssuer` is on and the client called another host than the one the authorization started at (an account's host, or the configured issuer's): use the endpoints of the discovery document it started from (§ 2 `perUserIssuer`) |
| tokens behave differently between requests | `oauth:` block drift across cores (see §2) |
| registry client: `/oauth2/authorize` → `invalid_scope` "no scope grammar registered on this core" | no OAuth extension installed (`customExtensions:oauthExtension`, § 2) |
| a pseudonymous session's token is refused like an unknown token | the request addressed the account by its username (or another name) instead of the session's alias: use the alias the app received as its subject (§ 1c, alias-bound addressing) |
| registry client: `/oauth2/authorize` → `invalid_scope` "openid is not available on this core (no signing key configured)" | no `oauth.signingKeys` on this core (§ 2) |
| `/oauth2/authorize` → `invalid_target` | the client has audiences and the request named none of them in `aud` / `resource`, or a value no list vouches for is not an absolute https URL without fragment (§ 1c, resource indicators; § 3b) |
| `/oauth2/token` → `invalid_target` | the `resource` given is not the one the authorization named (§ 1c, resource indicators) |
| `/oauth2/token` → `421 wrong_core` with `Retry-After` on `<account>.<domain>` | that request reached a core that does not serve the account (an old DNS answer, e.g. after a move): retry after the delay at the same address (§ 1, an account's own host on the wrong core) |
| registry client: `/oauth2/token` → `500 server_error` "failed to build the token response" | the extension's hook failed or timed out, or its echo claimed reach the session does not hold; see the server log (§ 1c) |
| consent UI: `400 invalid_request` with `reason: consent-out-of-date` | the grant, the client or the extension changed while the screen was shown: restart the flow (§ 1d) |
| HTML 400, `access_denied` or `unauthorized_client` "this client is suspended"; data API 403 "The application access is suspended." | the client was suspended (`resume <clientId>`, § 3b) |
| the same with "this client is under review" / "The application access is under review." | a vetted field of the client changed without `--approve` (`update <clientId> --approve`, § 3b) |
| token exchange: `400 unauthorized_client` "client is not registered for token exchange" | the resource server's row has no `--can-exchange`, or it is suspended / under review (§ 1e, § 3b) |
| client credentials of a bound client: `400 invalid_grant` "no account is bound to this client" | no account was named with `bind`, or the operator ran `unbind` (§ 1c) |
| consent UI: `403 access_denied` with `reason: client-not-bound` | the client is registered with `--account-binding` and no account is bound to it: the operator runs `bind <clientId> --username <name>` on the account's home core (§ 1c) |
| refresh or code exchange of a bound client: `400 invalid_grant` "this application does not serve this account" | the operator ran `unbind` (or bound another account) since the account consented (§ 1c) |
| client credentials of a bound client: `400 invalid_grant` "the bound account holds no live authorization of this client" | the account deleted its grant, has not consented to the client's current registration yet, or was erased (`account-unknown` in the refusal's audit row: `unbind --force`) (§ 1c) |
| consent UI: `403 access_denied` with `reason: client-bound-elsewhere` | the client is registered with `--account-binding` and serves another account (§ 1c); `show` names it, `unbind` releases it |
| exchange of a shared access: `400 unauthorized_client` "client is not registered for access exchange" | the caller's row has no `--can-exchange-access`, or it is suspended / under review (§ 1e, § 3b) |
| exchange of a shared access: `400 invalid_grant` "subject token is not active" for a token that works at the API | `subject_account` is not the name the access is used at: the access's alias for an aliased access, else the username (§ 1e) |
| token exchange: `400 invalid_target` "the subject token was issued for a resource this client is not registered for" | the client's authorization named an `aud` / `resource` that is not in the resource server's `--audience` list |
| token exchange: `400 invalid_grant` for a token that works at the API | the token was issued for no resource server (no `aud` / `resource` at `/oauth2/authorize`): not exchangeable (§ 1e) |
| data API `403` "The access token is bound to a resource server" | `oauth.audienceBoundSessions` is on (the default) and the token was issued for a resource server: call through that resource server, which exchanges it (§ 1e), or, while that resource server does not exchange yet, set `oauth.audienceBoundSessions: false` on the core |
| consent UI: `400 invalid_scope` with `reason: grant-too-large` | the grant the consent would leave is above the client's `--max-entries` ceiling (§ 3b) |
| consent UI: `421 wrong_core` on `/oauth2/authorize/offer` or `/accept` | the account is served by another core than the one that issued the authorization (the app used another region's address): start again from the app with the address of the account's core, named by `coreUrl` (§ 1, accounts served by another core) |
| `/oauth2/authorize` with a URL `client_id` → HTML 400 "Unknown client_id" | `oauth.clientMetadataDocuments.mode` is `off` on this core (§ 2) |
| HTML 400 "client_id is not an accepted client metadata document URL: ..." | the URL breaks a rule (§ 1f): not https, no path, an IP address, a host of this platform, not in its normal form, ... |
| HTML 400 "the host of this client_id is not accepted here" | the host is in `deniedHosts`, or not in `allowedHosts` with `mode: allowList` |
| HTML 400 "client metadata document invalid" | the document breaks a rule (its `client_id`, a plain-http redirect URI, an auth method, ...): `check-metadata <url>` prints the reason, the server log and the `oauth.client.metadata_refused` row too |
| HTML 400 "client metadata document unavailable, retry later" | the document could not be fetched (address refused, redirect, status, timeout, size), or the fetch budget is spent; retried after `negativeCacheSeconds` |
| HTML 400 "client metadata document unavailable" for a client that worked | its document could not be fetched for longer than `staleGraceSeconds`: its grants keep working, new authorizations wait for the document |
| a metadata-document client gets `invalid_scope` on every authorization | the template's `scope` is refused by the extension's grammar (warned at boot) or does not cover the request |

---

## 7. Security guidance

- **Rotate `client_secret`s** periodically and immediately on suspected
  compromise: `bin/oauth-client.js rotate-secret <clientId>`. The old secret
  stops working as soon as the new one is minted; for a planned rotation,
  `--previous-valid-for <seconds>` keeps it valid while the app switches
  (never after a leak).
- **Protect app accounts like admin credentials.** An app account can request
  consent from any user on the deployment. Enrol MFA on it (the core does not
  require it).
- **Rate-limit at the proxy** (§4) — the layer relies on the operator for this.
- **Monitor the audit stream** (§5), especially `oauth.code.reused` and bursts
  of `oauth.consent.refused` / `invalid_client`.
- **Keep the `oauth:` block identical across all cores** (§2) so token semantics
  are uniform deployment-wide.
- **Treat the OAuth extension as trusted code.** It runs in the core process
  and decides which permissions a registry client's scope maps to. The core
  bounds what it may grant (§ 1c), but review and pin the module like any
  other server code, and install the same version on every core.
- **Register registry clients narrowly**: the smallest maximum scope set, an
  explicit `--audience` list rather than `--any-audience`, https redirect URIs
  (avoid `--allow-insecure-redirect`), and `--allow-feature` only when the app
  needs it. Use `suspend` to stop an app quickly without losing its
  registration.
- **Launch contexts** (§ 1c): the verified context is stored in the account
  (on the sessions, and on accesses they create) and in the replicated
  platform store (on refresh rows, as a chain's permissions already are). An
  extension should put no direct identifier in it beyond what it needs back,
  bind the launch to its subject (`subjectBinding`) whenever the context names
  one (by the account id's digest when it holds the id, else by the account's
  name with an `exp` of minutes), give `exp` the launch's own expiry, and keep
  its refusal texts generic.
- **A client bound to one account** (§ 1c): its key is the only credential of
  an unattended reader of that account. Keep it in a `--jwks-uri` the
  operator can rotate (an assertion naming another key set in `jku` is
  refused), and watch `oauth.token.client_credentials_refused`. Its sessions
  last five minutes at most, are usable only through its resource server's
  token exchange, and end with the account's grant.
