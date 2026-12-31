# components/cmc: Cross-Account Messaging & Consent plugin (`:_cmc:`)

> **Living design.** This README is the canonical design document for the CMC plugin. Companions in this directory:
> - [IMPLEMENTERS-GUIDE.md](IMPLEMENTERS-GUIDE.md): customer-facing wire shape (API consumers).
> - [INTERNALS.md](INTERNALS.md): plugin-side flow diagrams (engineering / security review).

**Status:** Released to `master` and shipped in open-pryv.io 2.0.0-pre.3. Client SDK ships as the [`@pryv/cmc`](https://github.com/pryv/lib-js/tree/master/components/cmc) npm package (sibling to `@pryv/monitor` and `@pryv/socket.io`).

**Design pillars:**
1. **Plugin, not storage engine**: CMC lives at `components/cmc/`; all state in standard per-user main storage (PG / SQLite).
2. **Zero new storage primitives**: retry queue is a hidden companion stream `:_cmc:_internal:retries`.
3. **Zero new HTTP route namespace**: every CMC behaviour is reachable via existing Pryv API surfaces (`events.*`, `streams.*`, `accesses.*`, socket.io monitor). No `/cmc/*` top-level routes. The one exception is relationship reach: `cmc.reachRoster` (`GET /{username}/cmc/reach/roster`), `cmc.reachId` (`GET /{username}/cmc/reach/id`) and `cmc.reachAccess` (`POST /{username}/cmc/reach/access`) are API methods of their own. If a use case feels like it wants a CMC-specific endpoint, the right answer is either a `clientData` filter on the existing resource, a richer query on the trigger event, or a socket.io subscription. Keeps the plugin a true plugin (no API-surface ownership).
4. **`:_cmc:apps:` user namespace**: user-creatable streams pack under one plugin-managed parent.
5. **Three-region stream model**: `:_cmc:inbox` (one-shot lifecycle) / `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>` (per user-pair, nested under the app/path the trigger was written to) / `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` (per collector-relationship, same nesting).
6. **System family absorbs scope-update**: `consent/scope-request-cmc` + `consent/scope-update-cmc` flow on the system channel; `accesses.update` post-hook auto-notifies the counterparty for user-initiated scope changes.

Cross-core mTLS optimization deliberately omitted; see "Future development scoping" sections below.

## Goal

Add a **first-class cross-account messaging + consent primitive** to open-pryv.io that works **across independent open-pryv.io deployments**, no shared cluster CA, no federation auth, no shared user namespace. Apps interact entirely through existing `events.create` / `events.get` / `streams.create` / `accesses.create` calls, **no new API methods, no new public HTTP routes on the core**.

The plugin's role is purely to:

- Validate `cmc/*` event-type schemas server-side.
- Mint **capability accesses** (single-event-scoped shared accesses) for invite hand-off.
- Provision streams + grant bidirectional shared accesses transactionally when a recipient accepts.
- Drive `accesses.update` (composite-id versioning) when scope-update accepts flow through.
- Maintain `:_cmc:state` projections.
- Emit socket.io pushes locally.
- **Act as a federated client** to remote platforms, making outbound HTTPS calls to deliver cross-account writes using the bidirectional access pair's apiEndpoints as credentials. This is the key architectural property: apps never write directly to a counterparty's account. They write a single event on their own platform and the plugin orchestrates everything else.

All cross-account communication, pre-acceptance via capability URL, post-acceptance via the bidirectional shared accesses, is **server-orchestrated**. The plugin on the actor's platform performs the local state change (e.g., `accesses.delete`, `accesses.update`, `accesses.create`) and then makes the outbound API call to the counterparty's platform using stored apiEndpoints. The receiving plugin processes the incoming write locally. There's no inter-platform plugin-to-plugin protocol beyond standard Pryv API calls.

This means the same protocol works:

- Same-core single-platform.
- Cross-core same-cluster (intra-operator, multi-core).
- **Cross-platform between two independent open-pryv.io deployments** with different domains, different operators, different `dnsLess` topologies, no shared trust.

The three event-type families (requests, chat, system, the latter folding in scope-update notifications) ship together in one coherent plugin.

## Why this matters

`the legacy collector-app template pattern` reimplements an ad-hoc cross-account workflow on top of plain Pryv primitives, with `clientData.cmcCollector.*` as an untyped discovery contract, per-Collector stream trees as state machines, `create-only` access permissions as message-queue tokens, and polling for catch-up. The pattern works within one operator's deployment but doesn't scale to **cross-platform** scenarios where the provider and user.are on separate open-pryv.io instances run by different operators, the design assumes shared trust at points where there is none.

Promoting the workflow to the platform via `:_cmc:` and leaning entirely on Pryv's existing `accesses.*` primitive as the federation fabric:

1. Kills inbox polling, direct API writes from one party's app to the other's apiEndpoint + socket.io push on receipt.
2. Kills delete+create on scope change, plugin proxies the recipient's accept into `accesses.update` (composite-id versioning preserves audit history).
3. Kills `clientData`-as-protocol, request/response shapes become first-class typed events validated by the plugin.
4. Kills the N×`streams.create` boilerplate, acceptance is transactional server-side.
5. Kills the leaky shared-access capability URL, capability is a single-event-scoped access; standard Pryv `apiEndpoint` URL.
6. **Works across independent platforms without federation auth.** Capability accesses pre-acceptance + bidirectional shared accesses post-acceptance are the federation.

And it does this **without changing the API surface** that clients consume. `lib-js@3.1.0` (the composite-id `accesses.update` floor) works unchanged.

## Scope

| Question | Answer |
|---|---|
| Implementation vehicle | **Dedicated CMC plugin (NOT a new storage engine).** Stream-id-namespace owner + orchestration hooks under `components/cmc/`. Reserves the `:_cmc:` prefix with the mall dispatcher for write-hook routing only, all state lives in the user's standard storage (PG/SQLite) alongside the user's other events / accesses / streams. **No new API methods. No new public HTTP routes on the core. No new storage engine.** |
| Composite-id `accesses.update` floor | Yes. Plugin uses composite-id `accesses.update` + `accessUpdated` socket event natively. |
| First-ship event-type families | All three: **requests + chat + system messages** (system family absorbs scope-update via `consent/scope-request-cmc` + `consent/scope-update-cmc`). One coherent plugin. |
| Federation model | **Cross-platform between independent operators is a first-class supported case.** No shared CA, no federation auth, no shared user namespace. Capability accesses + bidirectional shared accesses are the fabric. Topology-invariant (works for `dnsLess: true` and `false`). |
| Cross-core within one cluster | Same standard HTTPS path as cross-platform, the only addressing primitive is the counterparty's stored `apiEndpoint`. No special cross-core data-path treatment. |
| Capability URLs | **Standard Pryv `apiEndpoint` URLs.** Server mints a single-event-scoped shared access on the requester's account; the access's apiEndpoint IS the capability URL. No new endpoint, no opaque token store. |
| App scoping for the requester | Standard stream hierarchy, apps create their own `:_cmc:apps:<app-id>:<scope>` sub-trees via `streams.create({parentId: ':_cmc:apps'})` (and nested children with the matching parentId). Optional access-level enforcement via `clientData.cmc.appScope`. |
| Operator opt-in surface | The plugin manifest is itself the toggle (plugin loaded or not). No separate config flag. |
| Helpers in `legacy-shim` | Allowed. Old `Collector` / `CollectorClient` classes proxy to the new primitives during legacy-shim migration. |
| Scope-update constraint | Covers all of the composite-id `accesses.update` surface area: widening, narrowing, removing permissions; expiry chain changes. The collector's core checks only the shape of a `consent/scope-request-cmc` when it is written; the permission-chain rules are enforced on the user's core when the user accepts. The user's `consent/scope-update-cmc` (or a direct `accesses.update` call through the post-hook) triggers a plugin-internal `accesses.update`. |

## Relationship to future OAuth2 / app-accounts work

CMC and the future OAuth2 / app-accounts work sit at different layers:

- **CMC (this plugin)** defines the **wire shape of the cross-account workflow**: how a request is published, how a recipient accepts, what events flow on which streams.
- **OAuth2 / app-accounts (future)** defines the **server-to-server identity model**: how Platform A signs requests to Platform B, how operators register peers, how operator-side global revoke works.

CMC's protocol works without that future federation layer because every interaction is a direct Pryv API call through a per-pair shared access, the access token IS the auth. But one feature is gated on it:

**Directed invites** (`to: 'alice@example.com'`) are not auto-routed, on the same platform or across platforms: the requester publishes the request and hands the capability URL to Alice (email, QR code, link). A same-platform in-process delivery into the recipient's inbox is not implemented either. When signed inter-platform requests + a well-known invite-webhook endpoint ship, CMC can fold directed routing in as a follow-on.

The capability access mechanism here is also the natural store for future OAuth2 authorization codes, both are opaque-token constructs with a bounded lifetime (open-link capabilities may opt out of the bound).

## Architecture

### Data residency

**CMC introduces zero new storage primitives.** All state, user-visible and plugin-internal, lives in the user's **standard per-user main storage (PG / SQLite)**, addressed through the normal `events.*` / `accesses.*` / `streams.*` API paths. The plugin's role is purely:

1. **Stream-id-namespace ownership**: reserve the `:_cmc:` prefix with the mall dispatcher so writes to `:_cmc:*` route through CMC's hooks.
2. **Validation + orchestration hooks**: pre/post hooks on `events.create` (for `cmc/*` types), `accesses.update` (for the counterparty post-hook), and stream-creation under `:_cmc:` (reserved-root enforcement + anchor stream auto-creation idempotence).
3. **Outbound HTTPS client**: federated cross-platform / cross-core delivery using stored counterparty `apiEndpoint`s. No special data-path auth lane; standard access-token HTTPS.
4. **Helpers**: slug computation, error-id catalogue, stream-id builders, and the Level-1 protocol functions (`createInvite`, `acceptInvite`, `sendChat`, `sendSystemAlert`, `revokeRelationship`, …) ship as the [`@pryv/cmc`](https://github.com/pryv/lib-js/tree/master/components/cmc) npm package, a sibling to `@pryv/monitor` and `@pryv/socket.io`. Apps install it alongside `pryv` (≥ 3.3.0).

| Data | Lives in |
|---|---|
| `:_cmc:*` events (request, accept, refuse, revoke, chat, system-*) | Per-user main storage's standard events table |
| Capability access, data-grant access, back-channel access | Per-user main storage's standard accesses table |
| `:_cmc:inbox` / `:_cmc:apps:<app-code>:[<path>:]chats:<slug>` / `:_cmc:apps:<app-code>:[<path>:]collectors:<slug>` / `:_cmc:apps:<...>` stream definitions | Per-user main storage's standard streams table |
| Slug → access lookup | Same accesses table, indexed on `clientData.cmc.counterparty.{username, host}` |
| **Retry queue** for pending outbound deliveries | **Hidden companion stream `:_cmc:_internal:retries`** in per-user main storage. Each pending delivery = one event with `content.{apiEndpoint, payload, attempts, nextAttemptAt}`. Standard `events.create` / `events.update` / `events.delete` for queue management. |
| **Member ledger** of a group account (accesses minted on patients' cores for its members) | **Hidden companion stream `:_cmc:_internal:members`**, one `cmc-internal/member-cmc` event per minted access, never a token. See [Group accounts](#group-accounts). |

**rqlite / platformDB is NOT part of CMC's design surface at all.** Same scoping principle as the mTLS / cluster-CA discipline below: cross-core platform infrastructure stays out of CMC's vocabulary. If CMC ever needs cross-core resilience (e.g., retry-queue failover when the home core dies), that's a separate plan with its own threat model, not a v1 feature.

**Hidden companion stream convention:** `:_cmc:_internal` and everything below it is a *hidden region*, declared by the plugin (`HIDDEN_REGION` in `src/constants.ts`) in the platform's table of hidden regions (`components/business/src/streams/hiddenRegions.ts`). Every API read path consults that one table: `events.get` drops a named internal id and never expands into the region, `events.getOne` (and update / delete by id) answers 404, `streams.get` never lists the subtree and answers `unknown-referenced-resource` for a `parentId` inside it, the side reads (attachments, previews, series, deletion records) refuse it, and scoped change notifications never name it. This holds for every access, the personal one included, whatever its permissions: a permission inside the region is refused by `accesses.create` / `accesses.update` (403 `cmc-protected-stream-grant`) and ignored on read if one is stored anyway. The one declared read exception: a capability access reads the offer of its own capability through `events.get`. Operators / admin tooling see internal events via direct PG/SQLite queries or via the platform `/system/admin/*` endpoints; the table guards the user-facing route chains.

A plugin that needs a hidden subtree declares a region the same way and adds it to the table; it never adds a read filter of its own.

### Namespace

The `:_cmc:` namespace has three plugin-managed regions plus user-creatable scope streams. A plugin-managed region takes no user stream: `streams.create` with a `parentId` inside one, or `streams.update` moving a stream into one, is refused with `cmc-reserved-stream` (400) for every token, the owner's personal token included, whatever the stream's own id; a plugin-managed stream cannot be moved either. Only `:_cmc:apps` and the user-created streams under it take children (the plugin-owned `chats` / `collectors` segments excepted).

| Stream | Created by | Writable by user | Holds |
|---|---|---|---|
| `:_cmc:` | server (always present) | no (reserved root) | namespace parent |
| `:_cmc:inbox` | server (always present) | no (plugin-internal writes) | one-shot lifecycle events a peer delivers: `consent/request-cmc`, `consent/revoke-cmc`, `consent/back-channel-cmc`; plus the server's copy of each `consent/accept-cmc` |
| `:_cmc:apps` | server (always present) | no (parent) | parent of user-creatable app scopes |
| `:_cmc:apps:<anything-you-create>` | user via `streams.create({parentId: ':_cmc:apps'})` (or deeper) | yes | user's organizational scopes for one-shot lifecycle triggers (publish requests, accept invites, revoke). Apps namespace their sub-trees here. App access can be scoped to `:_cmc:apps:<app-code>:*` (whole app) or `:_cmc:apps:<app-code>:<request-slug>:*` (per-request). |
| `:_cmc:apps:<app-code>:[<path>:]chats` | plugin (auto-created) | no (parent) | parent of per-counterparty chat sub-streams, nested under whichever app-scope stream the trigger was written to |
| `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>` | plugin (auto-created at acceptance when the relationship's `features.chat` is true) | apps may write `message/chat-cmc` triggers here | bidirectional chat with that counterparty: `message/chat-cmc` (both sent and received) |
| `:_cmc:apps:<app-code>:[<path>:]collectors` | plugin (auto-created) | no (parent) | parent of per-collector-relationship sub-streams, nested under whichever app-scope stream the trigger was written to |
| `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` | plugin (auto-created at acceptance) | apps may write `cmc/system-*-v1` triggers here | per-collector-relationship system channel: alerts, acks, scope-requests, scope-updates |
| `:_cmc:_internal` | server (always present) | no (parent) | parent of plugin-internal hidden streams |
| `:_cmc:_internal:retries` | plugin (always present) | plugin-internal | retry queue: one event per trigger to re-dispatch, or per revoke notice to re-send (endpoint and body, the token removed once the record is terminal). Hidden from regular `events.get` / `streams.get` via `isShown: false`. |
| `:_cmc:_internal:members` | plugin (always present; created on first use on accounts provisioned before it) | plugin-internal | member ledger of a group account: one record per access minted on a patient's core for a member. Hidden like the retry queue. |
| `:_cmc:_internal:offer:<capId>` | plugin (per capability) | plugin-internal | per-capability single-event stream, bears the request event the capability access reads via `:_cmc:_internal:offer` parent (recursive expand). GC'd with the capability access. Not hidden, capability access permissions provide the scoping. |
| `:_cmc:_internal:responses:<capId>` | plugin (per capability) | plugin-internal | per-capability single-write stream, receives the one accept/refuse event written through the capability connection. GC'd with the capability access. Not hidden, capability access permissions provide the scoping. |

**Features decide the chat channel:** the relationship's `features` (`chat`, `systemMessaging`) are resolved by the server from the offer (`content.request.features`, each one true unless set to `false`); the accept may only narrow them (a `true` there never turns on a feature the offer turned off). The resolved pair is stamped on the accept trigger, on both relationship accesses (`clientData.cmc.features`) and on the inbox mirror. A relationship without chat has no `chats:<counterparty-slug>` leaf and no chat permission on either side (the `chats` parent stays), and a counterparty's direct chat write is refused with HTTP 403 (`data.id: 'cmc-chat-disabled'`). Read `features`, not the stream's existence, to decide whether to offer chat: relationships accepted before this behaviour keep their chat stream, while chat writes on them are refused when `features.chat` is false. A third feature, `reach` (§ "Relationship reach"), is explicit on both sides: true only when the offer AND the accept set `features.reach: true` (absent on either side is false; a membership never has it). It is stamped where the two others are, and on the relationship record. The accepting account turns it off with a `consent/scope-update-cmc` carrying `features: { reach: false }` (alone or with `newPermissions`); `reach: true` or any other feature key there is refused at write (`cmc-scope-update-feature-refused`, 400), and it is on again only by a new accept of an offer that carries it.

**Where `<path>` comes from:** the `chats` and `collectors` sub-segments live directly under whichever stream the trigger was written to. If the app writes a `consent/request-cmc` to `:_cmc:apps:my-app`, chat/collector streams hang off `:_cmc:apps:my-app:chats:*` / `:_cmc:apps:my-app:collectors:*`. If it writes to `:_cmc:apps:my-app:study-A`, they hang off `:_cmc:apps:my-app:study-A:chats:*` / `:_cmc:apps:my-app:study-A:collectors:*`. This lets the app's access be scoped at the app level OR at a per-request sub-tree by simple prefix-match.

**Anchoring rationale (locked):**
- **Chat is anchored per user-pair**: one thread per counterparty regardless of how many collector relationships exist between you. Matches messaging-app intuition.
- **System channel is anchored per collector-relationship**: each access pair has its own system stream so a study's reminders don't bleed into clinical-care alerts from the same doctor.
- **One-shot lifecycle events** stay in flat `:_cmc:inbox` because they don't have a stable per-counterparty home (e.g. an incoming `consent/request-cmc` from a stranger you don't yet have a relationship with).

**Slug conventions:**
- `<counterparty-slug>` = `<username>--<host-slug>` where `host-slug` replaces `.` with `-`. Examples: `alice--example-com`, `bob--my-host-example-org`. Same slug shape is used both for chat (`:chats:<counterparty-slug>`) and for system/collector relationships (`:collectors:<counterparty-slug>`), the app-code and any per-request scoping live in the stream PATH, not in the slug.
- Double-hyphen (`--`) is the load-bearing separator. A name may hold `--` too (a user name `ab--cd`, a punycode host `xn--...`): there a run of two or more hyphens is written with one more, so the separator is the only run of exactly two (`ab--cd` on `pryv.me`: `ab---cd--pryv-me`). Never split a slug on `--`: use the helpers, which return the names unescaped. Each core computes the slug on its own (it is never sent): both platforms of a relationship with such a name must know the rule.
- Helpers `counterpartySlug({username, host})` and `parseCounterpartySlug(slug)` ship in the [`@pryv/cmc`](https://github.com/pryv/lib-js/tree/master/components/cmc) package.

**Cross-platform identity in slugs is required.** `alice@example.com` and `alice@example.com` are different people; the host is part of the slug.

**The slug is not one-to-one:** it drops a port and maps `.` to `-`. An account holds at most one counterparty per slug: a new relationship with another identity of the same slug is refused (`cmc-counterparty-identity-conflict`). Per-peer streams record the identity they belong to in `clientData.cmc.counterparty`.

*State projection across all scopes (`:_cmc:state`) deferred to v2, trigger events carry their own status in `content.status`.*

**Registry OAuth clients reach nothing of the namespace.** An access under a registry client's consent (its grant, its sessions, the sessions derived from them and the accesses they create), and any OAuth session that holds `relationshipReach`, reads, lists, names as a parent and writes nothing under `:_cmc:`, whatever its permissions: the namespace is a named-only region for it (`ANCHOR_REGION` in `src/constants.ts`). A registry client's entries on app scope streams (offered only with `relationshipReach: allowed`, see § "Relationship reach") are anchors for the reach methods, never a read of the relationship records, the invites or the channels. Sessions of an app-account client are unchanged: one whose consent offer names an app scope stream of the accepting account reads and writes it as before. The class is decided on a server-owned stamp, `clientData.oauth.lineage` (`registry`, `cmc` for an app-account client's cmc consent, `access` for a session obtained by exchanging an access that is not itself of OAuth lineage), written at every session mint and copied to the accesses a session creates; a registry grant is known by its `clientData.oauth.grantOf`. An unknown value is anchored. A row written before the stamp existed is anchored only once it holds `relationshipReach`.

**`:_cmc:inbox` is plugin-internal-write-only.** Apps never write to it directly. The receiving plugin's outbound-call handler (server-internal) is the only writer; it validates the incoming HTTPS request bears a counterparty access token (carrying `clientData.cmc.role: 'counterparty'`, server-managed and not app-visible), stamps `content.from` from the access's stored counterparty identity, and inserts the event. Senders cannot forge `content.from`; they can only deliver via their own counterparty access tokens which encode their identity.

### Event-type families and the plugin-as-orchestrator model

**Apps always write to their own platform.** A user-initiated action is a single `events.create` on a stream under `:_cmc:`, either a user-managed `:_cmc:apps:*` scope stream (lifecycle triggers) or a plugin-managed `:_cmc:apps:<app-code>:[<path>:]chats:<slug>` / `:_cmc:apps:<app-code>:[<path>:]collectors:<slug>` stream (chat + system triggers). The plugin reads the write, performs the local state change, and (if the action affects a counterparty) makes the outbound API call to the counterparty's platform using stored apiEndpoints. The plugin updates the original trigger event's content with `status: 'pending' | 'completed' | 'failed'` as orchestration progresses; the app reads back via socket.io subscription on the relevant stream.

Counterparty events arrive in the recipient's `:_cmc:inbox` only because the **sender's plugin** wrote them via the stored apiEndpoint, never by the sender's app directly. The receiving plugin's write-hook on `:_cmc:inbox` validates that the actor carries `clientData.cmc.role: 'counterparty'`, stamps `content.from` from the access's stored counterparty identity, and fires socket.io push.

All event types live under the `cmc/*` namespace and are validated by the plugin via JSON Schema (registered in the plugin manifest).

**Family 1, Requests (one-shot lifecycle, anchored at `:_cmc:inbox`):**

| Event type | App writes to | Plugin orchestration |
|---|---|---|
| `consent/request-cmc` | requester's own user-managed `:_cmc:apps:*` scope stream | Mints capability access on requester's account. `content.to` is recorded, never routed: the invite reaches its recipient by the capability URL hand-off only (link, QR, email), on the same platform as across platforms. |
| `consent/accept-cmc` | recipient's own user-managed `:_cmc:apps:*` scope stream, content carries the capability URL | Plugin: reads offer via capability connection; creates local data-grant access on recipient's account with permissions from the offer; uses capability connection to deliver accept event (with grantedAccess apiEndpoint) to requester's platform; receives back-channel apiEndpoint in response; stores it in `clientData.cmc.counterparty` of the data-grant. Plugin also auto-creates `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>` + `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` on the recipient's account, nested under whichever app-scope stream the recipient wrote the accept trigger to. |
| `consent/refuse-cmc` | recipient's own user-managed `:_cmc:apps:*` scope stream, content carries capability URL | Plugin: delivers refuse via capability connection; capability is consumed. |
| `consent/revoke-cmc` | either party's own user-managed `:_cmc:apps:*` scope stream, content carries `accessId` | Plugin: `accesses.delete` locally on the access; uses stored counterparty apiEndpoint to deliver `consent/revoke-cmc` to the other party's `:_cmc:inbox`; receiving plugin `accesses.delete`s its half of the pair. |
| `consent/invalidate-link-cmc` | requester's own user-managed `:_cmc:apps:*` scope stream (the invite's stream, or an ancestor of it: written elsewhere, the trigger fails with `cmc-invalidate-link-scope-mismatch` and the link stays open), content carries `capabilityId` | Plugin: flips the capability access's `clientData.cmc.capability.state` from `'open'` to `'invalidated'` so further accepts via the capability URL fail with `cmc-capability-invalidated`. Both modes: an open-link is closed to new joiners; a single-use invite nobody accepted yet (pending or refused) is withdrawn, and the invite trigger is marked `invalidated`. A consumed single-use capability (accepted) is a no-op success: its relationship is ended with `consent/revoke-cmc`. The capability access is kept, with its permissions, so the later accept gets the typed error (the offer stays readable through the link). Already-established data-grant + back-channel relationships are NOT touched, use `consent/revoke-cmc` for per-relationship teardown. No outbound delivery; the rejection happens server-side on the next attempted accept. |

A delivered `consent/revoke-cmc` (and the `consent/back-channel-cmc` of the handshake) lands in the recipient's `:_cmc:inbox`, the one-shot lifecycle channel; a `consent/request-cmc` is never delivered there. A `consent/accept-cmc` / `consent/refuse-cmc` is delivered on the capability's responses stream; the server writes a copy of each accept to the requester's inbox. An accept or a refuse posted on the inbox itself is refused.

**Family 2, Chat (anchored per user-pair under the app/path scope at `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>`):**

| Event type | App writes to | Plugin orchestration |
|---|---|---|
| `message/chat-cmc` | sender's `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>` stream (plugin auto-creates on first chat) | Plugin resolves the relevant access pair from the counterparty slug, delivers chat event to recipient's matching `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>` stream via stored apiEndpoint. Sent and received chat events live in the same per-counterparty stream on each side, one thread per user-pair per app-scope. |

**Family 3, System messages, incl. scope-update (anchored per collector-relationship under the app/path scope at `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>`):**

| Event type | App writes to | Plugin orchestration |
|---|---|---|
| `notification/alert-cmc` | operator's `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream | Plugin verifies the participant access has `features.systemMessaging: true`; delivers alert to participant's matching `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream via stored data-grant apiEndpoint. |
| `notification/ack-cmc` | participant's `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream | Plugin delivers ack to operator's matching `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream via stored back-channel apiEndpoint. |
| `consent/scope-request-cmc` | collector's `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream (collector → user proposes scope change) | The collector's core checks the content's shape at write (`newPermissions` a valid permission array, else `cmc-invalid-event-content`), not what the user may grant; delivers the ask to user's matching `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream via stored data-grant apiEndpoint. User can `consent/scope-update-cmc` to accept (or simply ignore to refuse); the user's core then checks that the accepting access may update the grant and grant the proposed permissions, and that the account-stream rules hold, before applying anything. |
| `consent/scope-update-cmc` | user's `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream (responds to a request OR self-initiated change) | Plugin calls `accesses.update` locally on the data-grant access; delivers the update to collector's matching `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream via stored back-channel apiEndpoint; receiving plugin emits `accessUpdated` socket event locally. |

The four system event types share one stream per collector-relationship so a study's reminders don't bleed into clinical-care alerts from the same doctor, and scope-change history lives where the relationship itself lives.

### `accesses.update` post-hook (user-side scope changes via the standard API)

A user can change scope on a CMC counterparty access through the standard Pryv API, `accesses.update` with a fresh permissions array. The plugin's post-hook on `accesses.update`:

1. Detects the updated access carries `clientData.cmc.role: 'counterparty'`.
2. Reads the stored counterparty apiEndpoint + collector-stream-id from the access's `clientData.cmc`.
3. Auto-fires `consent/scope-update-cmc` to the counterparty's matching `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream so the counterparty's app is notified.

The user gets the standard `accesses.update` composite-id surface for scope changes without needing to write a CMC trigger event; the collector still hears about it on the same system channel as if the user had used `consent/scope-update-cmc` directly.

**Double-fire suppression** (carried as open question 6 in SessionState): when the CMC trigger handler itself calls `accesses.update`, the post-hook must not redundantly fire a second notification. Implementation tactic TBD (cls flag, request-scoped marker, or distinguished caller identity).

**State tracking (v1):** the trigger event itself IS the state record. Apps query their own scope streams to see action status. The plugin updates each trigger event's `content.status` as orchestration progresses. No separate projection stream in v1.

**Deferred to v2:** `:_cmc:state` server-projection for cross-scope summaries (`cmc/request-status-v1`, `cmc/access-state-v1` synthesized across all the user's `:_cmc:apps:*` streams). Ship only on real consumer demand.

### Capability accesses

When a `consent/request-cmc` is written with `capabilityRequested: true`, the plugin creates a special shared access on the requester's account, backed by **two real per-capability streams** (not virtual streams, per-event access scoping doesn't exist in core, see audit notes):

- **Type:** `shared`
- **Name:** `__cmc-cap-<short-id>`
- **Per-capability streams** (created by the plugin alongside the access):
  - `:_cmc:_internal:offer:<capId>`: contains the single request event (server-stamped, immutable for the capability lifetime).
  - `:_cmc:_internal:responses:<capId>`: empty at creation; receives the `consent/accept-cmc` / `consent/refuse-cmc` answers (one accept for a single-use link, one per joining counterparty for an open-link).
- **Permissions:**
  - `read` on `:_cmc:_internal:offer:<capId>`.
  - `create-only` on `:_cmc:_internal:responses:<capId>`.
- **`clientData.cmc`:** `{ kind: 'capability', capabilityId, requestEventId: <id>, capability: { mode, state, stateChangedAt }, singleUse: <bool> }`. Accesses minted by older releases may also carry a `capability.acceptedBy` array; it is no longer written or read.
- **Expiry:** 7 days by default (fixed in code, not operator-configurable); the requester sets an absolute `content.request.expiresAt` (Unix seconds) per invite: at least 60 s from now, and at most 30 days for single-use (open-link has no upper bound). Open-link invites may pass `expiresAt: null` to mint the access without expiry; the link then lives until `consent/invalidate-link-cmc`.
- **Mode:** `'single-use'` (default) or `'open-link'`. Single-use auto-consumes on first accept and rejects re-clicks with `cmc-capability-consumed`. Open-link accepts multiple counterparties; who joined is the set of the requester's relationship accesses carrying the invite's `capabilityId` (`clientData.cmc.role: 'counterparty'`), so a revoked relationship is an un-join. A counterparty who still holds such a relationship is refused with `cmc-capability-already-accepted-by-you`; the requester writes a `consent/invalidate-link-cmc` event to close the link to new accepters. See the Implementer's Guide section "Open-link capability" for the full semantics.
- **Relationship record:** for every accept it processes (either mode, memberships included), the requester's core keeps one `consent/relationship-cmc` event per counterparty on the invite's scope stream: who accepted, through which invite, with which features, `live` or `ended` (when, and by whom). Written by the server only (`cmc-protected-event-write` for a client create, and for an update or delete by an app or shared access); readable by any access that reads the stream, which makes it the roster of an open link for a group member. No endpoint, token or access id in it. Relationships accepted before this record existed have none.
- **Retention:** capability accesses are not deleted by the plugin. A consumed single-use access and an invalidated open-link access are kept with their state so that a later click on the same URL gets a typed error (`cmc-capability-consumed` / `cmc-capability-invalidated`) instead of a bare 401. An expired access simply stops authenticating, like any expired Pryv access. `gcCapability` exists for operator-driven cleanup and is not run automatically.

The access's `apiEndpoint` IS the capability URL, a standard `pryv.Connection(url)` works against it. Capability accesses are listed by `accesses.get` like any other access; select them with `clientData.cmc.kind === 'capability'`.

**An offer is valid only in its own offer stream.** The accepter's core refuses (`cmc-capability-offer-not-minted`) an offer read through a link whose `streamIds` are not exactly `[':_cmc:_internal:offer:<its capabilityId>']`: an event of the offer's type written on another stream and read through a shared access is not an offer. Only the plugin writes there (no token, a personal one included, creates an event anywhere under `:_cmc:_internal`, moves one in or out of it or deletes one there, the responses a link's own access writes excepted, and an app or shared access cannot grant a permission on it: `cmc-protected-event-write`, `cmc-protected-stream-grant`), and the offer's identity fields (`requesterUsername`, `requesterHost`, `requesterUserId` for a membership) are always stamped by the requester's core, never taken from the trigger (`cmc-mint-identity-unavailable` when the core cannot read its own account).

The invite's outcome is written on the `consent/request-cmc` trigger itself: `content.status` becomes `accepted` (with `acceptedBy`, `acceptedAt`, `backChannelAccessId`), `refused` (`refusedBy`, `refusedAt`, `reason`), `revoked` (`revokedAt`, the relationship withdrawn after acceptance) or `invalidated` (`invalidatedAt`, the requester withdrew the link before anyone accepted it) for a single-use invite, and `invalidated` (`invalidatedAt`) for an open-link one. An open-link invite stays `pending` / `delivered` while it accepts joiners. See the Implementer's Guide section "State as trigger-event content".

### Access-state-mutating triggers: token-class + access-permission gates

Three CMC lifecycle triggers mutate access state on the recipient's account. Two distinct gate shapes, chosen per trigger by what the orchestrator does with the access:

| Trigger | Gate | Rejection wire shape |
|---|---|---|
| `consent/accept-cmc` (mint) | **personal-token only** at `events.create`, AND `triggerAccess.canCreateAccess(payload)` in `handleAccept` | `400 invalid-operation` + `error.data.id === 'cmc-accept-requires-personal-token'` (at the gate) / trigger event `content.status === 'failed'` + `failure.reason === 'cmc-insufficient-permissions'` (at the handler) |
| `consent/scope-update-cmc` (widen) | **personal-token only** at `events.create`, AND `triggerAccess.canUpdateAccess(target)` + `triggerAccess.canCreateAccess({permissions: mergedPerms, type: 'shared'})` in `handleSystemScopeUpdate` | same shape |
| `consent/revoke-cmc` (delete) | **access-permission gate only**, `canDeleteAccess(target)`, or an app access with `contribute` / `manage` on a `counterparty` relationship's scope stream, at `events.create` (the access named by `content.accessId`) and again in `handleRevoke` (per delete; a retry replay judges the writer named by the trigger's `createdBy`, and refuses when it is gone) | `403 forbidden` + `error.data.id === 'cmc-revoke-forbidden'`, nothing stored (at the gate) / trigger event `content.status === 'failed'` + `failure.reason === 'cmc-revoke-forbidden'` (at the handler, not retried) |

The personal-token gate on mint/widen exists because the orchestration mints a new `shared` access with permissions derived from a remote (capability) offer, without user-presence at the trigger write, a narrow-scope app could drive creation of an arbitrarily-wider access. The personal-token gate is closed via the `cmcAcceptAccessGateHook` middleware; `handleAccept` / `handleSystemScopeUpdate` re-check via `AccessLogic.canCreateAccess` / `canUpdateAccess` for defense in depth.

**Revoke uses the standard access-permission gate, not personal-token.** Revoke deletes accesses; the access being deleted bounds the impact. `handleRevoke` runs `triggerAccess.canDeleteAccess(target)`, the same primitive `accesses.delete` enforces, which honours the `selfRevoke` feature permission on the target. So apps holding the relationship's data-grant access (the peer's "data-grant" copy stored on the user's account) can self-revoke directly without bouncing through the auth pages. An app access holding `contribute` or `manage` on a relationship's scope stream may end that relationship too (not a membership seen from the group's side; never through a shared access): that is how an app leaves a relationship whose access the plugin created itself, such as a member's app leaving its group. A `*` permission counts: an app with `*` at `contribute` or `manage` can end every relationship of the account (the plugin's carve-outs cover the inbox and the internal subtree, not the scope streams).

**Plugin-managed access exemption (mint/widen only)**: the gate passes through writes whose access carries `clientData.cmc.kind === 'capability'` (capability access, used for cross-platform accept delivery) or `clientData.cmc.role === 'counterparty'` (data-grant + back-channel pair, used for follow-up protocol deliveries). Both markers are plugin-stamped at mint time and shielded by the existing `cmc-clientdata-cmc-forbidden` forge-prevention hook. A membership access of a group account (`role === 'member'`) is not exempt. Revoke needs no equivalent exemption, peer-delivered revokes are short-circuited as `'skipped'` by dispatch's `isPeerDeliveredEvent` check on `OUTBOUND_LOOPABLE_TYPES` before the handler runs.

**Hand-off for apps without a personal token**: `pryv.cmc.requestAccept` opens `app-web-user-account`'s `/cmc-accept` page; `pryv.cmc.requestScopeUpdate` opens `/cmc-scope-update` (both in `@pryv/cmc` ≥ 3.9). User signs in, the page writes the trigger with the fresh personal token, and the result is returned via popup `postMessage` or `returnUrl` redirect. **No `requestRevoke` helper**, revoke is access-permission-gated, so any holder of the relationship's data-grant access can self-revoke via `pryv.cmc.revokeAcceptance` / `revokeRelationship` directly.

Full architectural notes in [INTERNALS.md](INTERNALS.md#access-state-mutating-triggers--token-class--access-permission-gates).

### Bidirectional shared accesses (post-acceptance)

When the recipient's app writes `consent/accept-cmc` to a local scope stream, the recipient's plugin orchestrates:

1. Opens the capability connection (URL is in the trigger event's content).
2. Reads the linked request via `events.get({streamIds: [':_cmc:_internal:offer']})` through the capability, recursive expand resolves to the one accessible child stream `:_cmc:_internal:offer:<capId>`.
3. **Creates the local data-grant access** on the recipient's account with permissions from the offer (`accesses.create` server-side; the plugin is the actor on the recipient's own platform).
4. Writes a delivered `consent/accept-cmc` event into the requester's `:_cmc:_internal:responses:<capId>` (via the capability connection) carrying the data-grant's apiEndpoint.
5. The **requester's plugin**, on the other side, creates the back-channel access on the requester's account:
   - Permissions: `create-only` on `:_cmc:inbox`, `contribute` on the requester's own `collectors:<accepter-slug>` leaf, and, only when the resolved `features.chat` is true, `contribute` on its own `chats:<accepter-slug>` leaf.
   - `clientData.cmc`: `{ role: 'counterparty', counterparty: { username, host, accessId: <patient-grant-id>, apiEndpoint: <patient-grant-apiEndpoint> } }`
6. The requester's plugin returns the back-channel apiEndpoint to the recipient via the same capability connection (e.g. via a server-stamped follow-up event the recipient's plugin reads back).
7. The recipient's plugin stores the back-channel apiEndpoint in `clientData.cmc.counterparty.backChannelApiEndpoint` on the local data-grant access.
8. Both plugins update their local trigger events with `status: 'completed'`.

After this exchange, both plugins hold each other's apiEndpoints in their access records, enabling all subsequent server-orchestrated cross-platform writes.

### Same-platform vs cross-platform delivery

**All actions look the same from the app's perspective**: one `events.create` on the user's own platform. The plugin's orchestration differs by where the counterparty lives:

| Counterparty location | Plugin's outbound call |
|---|---|
| Same core, same platform | In-process write to recipient's `:_cmc:inbox` (no HTTPS round-trip). |
| Different core, same platform | HTTPS call to the peer core's `/events` endpoint using the stored counterparty apiEndpoint (which already carries an access token). The receiving plugin processes normally. |
| Different platform | HTTPS call to the remote platform's `/events` endpoint using the stored counterparty apiEndpoint. Identical mechanism to cross-core; the only difference is destination host. |

**Who the counterparty is: bound to its endpoint.** Each side names itself (`user@host`) in content it writes: the offer the accepter reads, the accept (`from`) the requester receives. A core takes that name only when the endpoint the traffic uses (the capability URL, the granted `apiEndpoint`, later the back-channel endpoint) is the one the named host's platform gives that user, `template(username)` compared on scheme, host, port and path:

| Named host | Where the `api` template comes from |
|---|---|
| This platform's identity host (as it stamps its own accounts) | This core's own `service.api`, no call. Covers same-core and cross-core of one platform. |
| Pinned in `cmc.trustedPeers` (`{ host, api }`) | The pin, no call. For non-standard platforms and closed networks. |
| (any row, when `cmc.allowedPeerHosts` is set) | A host that is neither this platform's nor listed is refused first, `cmc-peer-host-not-allowed`: no call at all. |
| Any other host | Its service information, `https://<host>/reg/service/info` then `https://reg.<host>/service/info`, read through the guarded peer fetch (no credentials). The template must sit on that host (path style) or be `{username}.<host>` (a host `x.<domain>` is accepted for `{username}.<domain>`). Cached 10 min. |

Otherwise the accept (accepter side) or the incoming accept (requester side) fails with `cmc-counterparty-unverified` (`cause`: `invalid-claim`, `service-info-invalid`, `host-not-anchored`, `endpoint-mismatch`, `destination-refused`, `no-verifier`), or `cmc-counterparty-verification-unavailable` when the service information cannot be read (retried); nothing is provisioned, minted or delivered. The endpoint the identity was verified on is recorded on the relationship (`clientData.cmc.counterparty.verifiedEndpoint`, server-owned): a back-channel on another endpoint is refused (`cmc-back-channel-endpoint-mismatch`), and a newer grant replaces an older one of the same relationship only when both name that endpoint. The trust anchor is the DNS and TLS of the named host: a core is trusted about its own users, never about another host's. Relationships recorded before this check are not re-verified; an older grant is verified when its back-channel arrives. `node bin/admin.js cmc audit-peers` lists the ones that do not verify.

**Closed deployments: `cmc.allowedPeerHosts`.** `null` (default): no restriction. A list, even empty, limits consent, chat and system exchanges to this platform (always allowed) and the listed identity hosts (the host of `user@host`, with its port if any, exact match), in both directions and before anything is read from another host: its invites can be neither accepted nor refused, its accepts and messages are refused (`403`), and so is what an access it made through its grant writes in `:_cmc:`, nothing is delivered to it (`cmc-peer-host-not-allowed`, not retried). Revocations always pass, both ways; the one it delivers on `:_cmc:inbox` is taken without its text (protocol fields only) and ends the relationship, every access of it that counterparty holds, whatever accept or date it names. A relationship that exists with another host stays readable and revocable, and the token the counterparty holds, with those it made through its grant, keeps its data permissions until it is revoked (it creates and changes none any more; it may delete them). The owner's own `accesses.update` of such a grant is applied, and the counterparty is not told. Before an identity is known only the URL can be judged (an allowed host, or one label under it; for a listed `x.<domain>` of two labels or more, one label under that domain): a sibling host of an allowed domain may be read once, or be sent a refusal, and the identity it claims is then refused.

**Open invite (`to: null`):** Capability-URL-based. The request stays on the requester's platform; recipient's plugin pulls it via the capability access when the recipient's app writes `consent/accept-cmc` (or `consent/refuse-cmc`).

**Directed invite (`to: <username>`):** Capability-URL-only, same platform or not. `content.to` is validated and stored for the requester's own bookkeeping; the plugin does not write into another account's `:_cmc:inbox` (it has no authenticated way to do so without an existing access pair, and an in-process shortcut for a same-platform recipient is not implemented). The requester hands the capability URL over (link, QR code, email). Auto-routing would need federation auth and is out of scope for v1.

### App scoping for the requester

Apps namespace their work under `:_cmc:apps:<app-id>:...`. Plain `streams.create({parentId: ':_cmc:apps'})` for the app root, then nest freely. The plugin doesn't reserve sub-names under `:_cmc:apps`. Optional enforcement: the app's Pryv access carries `clientData.cmc.appScope: ':_cmc:apps:my-app'`; the plugin's write-hook on `:_cmc:apps:*` rejects writes outside the declared scope with `cmc-scope-violation`. Default is no enforcement (cooperative apps).

### State projections

The plugin maintains `:_cmc:state` server-side as projections off the user's outgoing scope streams + `:_cmc:inbox`:

- `cmc/request-status-v1` events, one per request, content reflects current status.
- `cmc/access-state-v1` events, one per data-grant or back-channel access this user holds, content reflects current permissions + serial.

Apps query via plain `events.get({streamIds:[':_cmc:state']})`.

### Socket.io push

Every successful `:_cmc:inbox` write (a counterparty access delivering a revoke or a back-channel, the server mirroring an accept) fires a standard socket.io `eventsCreated`. The recipient's app uses the standard `@pryv/monitor` add-on, `new pryv.Monitor(connection, { streams: [':_cmc:inbox'] })` + `monitor.on('event', cb)` + `monitor.start()`, no new socket primitive.

### Deletion of relationship accesses

Every access the plugin deletes (a revoke written by either side, a revoke received from the counterparty, a delegation detach, the teardown at account deletion, a capability collected by `gcCapability`, a member sweep) goes through the same deletion as the `accesses.delete` route: a soft delete that leaves a deletion record (readable with `accesses.get { includeDeletions: true }`, name kept, token never; the peer endpoints a relationship access carries in `clientData.cmc` lose their credential before the row is marked deleted, so the record holds the host and path only, at rest too), deletes the access's webhooks, releases its alias, tombstones the breach-scope index, drops the access from every worker's cache and deletes the accesses it manages in the same pass. The plugin does not run the route's post-hooks, so its own deletes never loop through the accesses-delete hook. A re-accept after a revoke mints a fresh access: deleted rows are never healed in place and never block a name.

## Group accounts

A group account (a practice, a research team) is an ordinary Pryv account whose **members** are other ordinary accounts. A member joins through a CMC relationship toward the group, invites patients in the group's name, and reads a patient's data under a short-lived access that names them, created by the **group's core** on the **patient's core** through the consent grant the patient gave the group. The implementer ships no server: the member's app talks to the member's own core, the group's core and the patient's core. Wire shapes: [IMPLEMENTERS-GUIDE.md](IMPLEMENTERS-GUIDE.md#reference-group-accounts); flows: [INTERNALS.md](INTERNALS.md#15-group-accounts-members-member-accesses-offboarding).

**Teams** are user-creatable scope streams of the group account (`:_cmc:apps:<app>:<team>`). A membership covers its team streams and every stream under them.

**The membership.** The member is the requester and the group the accepter. The member writes `consent/request-cmc` on their own account with `request.membership: true` and permissions on the group's team streams, and hands the capability URL (link or QR code) to an administrator: the group's owner, or a delegate of the group account. The administrator accepts with their personal or delegate token, choosing the teams. The access the accept mints on the group account is the membership: `type: 'shared'`, `clientData.cmc.role: 'member'`, `clientData.cmc.membership = { approvedBy, requestedScopes, memberUserId }` (`approvedBy` names the delegate, `null` for the owner; `memberUserId` is the member's account id, stamped by the member's core on the membership request as `requesterUserId`, recorded only for a member of this platform verified on its own endpoint whose account is on the group's core with that id or placed by the platform on another of its cores (an id from another core is as good as that core: trustworthy once every core of the platform runs this release); absent for a member of another platform and on a membership requested from an earlier release). The member's app reads its endpoint from the accept that arrives in the member's `:_cmc:inbox`, marked `membership: true`.

**Account delegation and relationship credentials.** A delegate token of an account reads the account's `:_cmc:inbox` as the account's owner does, so it can read the endpoints of the account's relationships delivered there (a membership's endpoint included). Detaching a delegate does not revoke the relationship credentials it already read: the account rotates them by ending the relationship and creating it again (for a membership, the member leaves and asks again).

**The membership offer rule**, enforced when the member writes the offer and again when the group accepts it: stream permissions only, on user-creatable `:_cmc:apps:<app>[:<path>]` ids, at `read` or `contribute`, no feature permission, `accessType` absent or `'shared'`; `allowUserChoice` is treated as `true` (the administrator narrows the teams) and `features.chat` as `false`. Otherwise `cmc-membership-permissions-invalid`. A membership can therefore never hold `:_cmc:inbox`, `*`, a plugin-managed `chats` / `collectors` leaf, or a delegable access on the group account. **Any offer**, membership or not, is refused at write (`cmc-invalid-event-content`) and again at accept (`cmc-offer-stream-not-offerable`) when it asks a stream the plugin manages on the accepter's account (`:_cmc:inbox`, the `:_cmc:_internal` subtree, a chats / collectors leaf, the `:_cmc:apps` root); `*` and the accepter's own `:_cmc:apps:<app>[:<path>]` streams stay offerable; note that either includes the chat and collector streams of every relationship under it (only the inbox and the internal subtree are carved out of `*`), which the consent screen should make plain.

**What the `member` role does.** It is "a peer for protocol deliveries, a local actor for triggers": the member's plugin writes the membership's back-channel and revokes to the group's inbox through it like any counterparty, and `content.from` is stamped from it; the member's app writes patient invites (`consent/request-cmc`, with `accessType: 'app'`) and mint triggers in its teams. It is **not** exempt from the personal-token gate, so it cannot accept consents or scope updates for the group. Chats and alerts between a member and the group are not supported in this release (`cmc-member-channel-not-supported`); alerts from the group to the member are delivered. A member may **reply on a patient's chat stream** of its teams (with `contribute` there): the group's core sends it as the group with `content.sentBy`, the member, set by the platform (a client value is dropped; the patient's core keeps it only as two plain strings, and drops one naming the account itself or one of its own members). Always show `from`; `sentBy` is the statement of `from`'s core, shown under it ("<from>, written by <sentBy>"), never the author on its own. A membership cannot update, trash or delete a chat message, and a counterparty access (the patient's back-channel) changes only the messages it delivered (`cmc-counterparty-not-author`), so neither can rewrite a member's reply; a membership's chat is rate limited per membership (`chatBurst`, `chatRatePerMinute`; past it `429` `cmc-member-chat-rate-limited`).

**What a reply discloses of the member** is the group's choice, the setting `memberAttribution` of `account.getGroupSettings` / `account.setGroupSettings` (`GET` / `PUT /<group>/account/group-settings`, personal token of the owner or of a delegate administrator; a membership, an app or a shared access is refused): `member` (the default, and what a group that never set it gets): the patient receives `sentBy: { username, host }`; `pseudonym`: the patient receives `sentBy: { pseudonym }`, `mp_` and 22 base64url characters, the same for one member across the group's patients and memberships, unrelated between groups (an HMAC of the member's identity under a random key of the group, kept in the hidden `:_cmc:_internal:members` stream); `none`: no `sentBy`. The group's own copy always keeps the member's account, with `disclosure: 'pseudonym'` (and the `pseudonym`) or `disclosure: 'none'`, so the group maps a pseudonym back with a query on its chat streams. The patient's side reads that chat stream too (its back-channel access holds `contribute` there): a counterparty access reads a chat's `sentBy` only in the shape the group forwards, on `events.get`, `events.getOne` (history included) and the write responses. The mode is applied when the member writes, recorded on that copy, and delivery (retries included) follows the record: changing the setting is not retroactive. A setting or a key that cannot be read refuses the member's write; a stored setting this release does not know reads as `none`. A patient's core keeps a delivered `{ pseudonym }` only when well formed, and drops it when the account is a group (a `member` access, the group's key or a member ledger record) or when its event-type catalogue predates the pseudonym; a patient core that refuses it as invalid content (an older release that has not loaded the catalogue 1.6.0) gets the message once more without `sentBy`. A group account restored from a backup or re-created gets a new key, so new pseudonyms. The setting covers chat only: a member who opens the patient's data gets a `member-child` access that names the member on the patient's core (below).

**The mint trigger**, `consent/member-access-cmc`, written through the membership on a team stream: `{ counterparty, scopeStreamId?, permissions?, expireAfter? }`. The group's core checks it at write (an API error on refusal), then creates a `shared` access on the patient's core through the grant, bounded by the grant as it stands when the member asks (read on the patient's core through the grant: the invite as accepted plus the patient's later scope changes; an ask beyond it fails the trigger with `cmc-member-access-permissions-not-subset`, and the patient's core checks the grant again at the create), short-lived (`cmc:memberAccess:*`), named by the server and stamped `clientData.cmc = { role: 'member-child', member, group, viaAccessId, scopeStreamId, appCode }` (the member from the group's core, the rest by the patient's core from the authenticated grant). The access's endpoint, token included, is answered **once** in the synchronous `events.create` response (`memberAccess`), never stored, logged or retried; the stored trigger keeps the access id, name and expiry. The patient's core needs a delegable grant (`accessType: 'app'` in the group's invite); a patient core of an earlier release that refuses the stamp gets a name-only access when `cmc:memberAccess:allowNameOnly` is true.

**The member ledger**, hidden stream `:_cmc:_internal:members` of the group account: one record per minted access, keyed by (membership, patient relationship), never by name, never holding a token, and read by an id derived from that pair (no scan of the ledger per ask). It makes a second ask return the same access, and it tells the sweep what to delete and where.

**The sweep.** When a membership ends (revoked by an administrator, left by the member, deleted, expired, narrowed, ended by a delegation detach, or with the group account), the server writes `consent/member-revoke-cmc` on the membership's team stream (client writes refused) and deletes each access minted for that member on its patient's core through the grant, recording `deleted`, `absent` or `residual` per access. A residual is retried through the retry queue and bounded by the access's own expiry. When the group ends a patient relationship, the member accesses minted through it are deleted through the grant before the revoke is delivered; when the patient ends it, the patient's core deletes them with the grant.

**Configuration** (group's core): `cmc:memberAccess:defaultTtl` (86400 s), `minTtl` (60 s), `maxTtl` (604800 s), `ratePerMinute` (1000) and `mintBurst` (5000): new member accesses per membership, for the whole core, the burst from idle then the rate a minute (asking again for a live access does not count); `askRatePerMinute` (3000) and `askBurst` (10000): requests of any kind per membership, for the whole core; `chatRatePerMinute` (60) and `chatBurst` (120): chat replies per membership on patient chat streams, for the whole core; a spent budget answers `429` with `Retry-After`; `maxInFlightPerMembership` (1 per membership and patient, per worker process), `allowNameOnly` (`true`), `sweepIntervalMs` (60000). The sweep's retries and the periodic ledger pass (expired and vanished memberships, residuals re-swept) run with the retry loop, `cmc:retryLoop:enabled` (now `true` by default; off, nothing is queued and a warning is logged at boot).

**Trust boundary: read on `:_cmc:inbox` is holding every grant.** The accept mirrored into an account's `:_cmc:inbox` keeps the data grant's endpoint, token included (`grantedAccess.apiEndpoint`, which apps read to start using a relationship). Any access with `read` on the group's `:_cmc:inbox` therefore holds every patient grant of the group and can act with it without a member name; so do the group's owner and its delegates, whose tokens read the inbox. A membership can never be granted the inbox (offer rule above); a member access is a `shared` child that cannot call `accesses.*`. The same holds on a member's own account for the membership's endpoint. Grant `read` on `:_cmc:inbox` only to what may hold all of them.

## Relationship reach

A relationship can carry the feature `reach` (§ "Namespace", features): an application the requesting account authorized then obtains, through the consent grant, short-lived read-only accesses on the accepting account. Off by default on every core (`cmc:reach:enabled: false`).

**What the core promises.**
1. Reach exists on a relationship only when the offer and the accept both said `features.reach: true` on a delegable invite (`accessType: 'app'`; a membership and any other invite record it false); the accepting account can turn it off at any time (`consent/scope-update-cmc` with `features: { reach: false }`), and only a new accept turns it on again.
2. An access obtained through reach is read-only, holds at most what the consent grant holds when it is asked (the grant read live, exact stream ids, `read` only), lives two hours at most (the accepting platform's own `cmc:reach:maxTtl`), names the requesting account and the application on the accepting account's access list and audit (`clientData.cmc = { role: 'reach-child', actor: { name, clientId? }, group, viaAccessId, scopeStreamId, appCode }`), and cannot create accesses, webhooks or shared secrets (the accepting core appends the three features `forbidden`).
3. On a relationship with reach, every access created through the consent grant names who it is for; the accepting core refuses one that does not (403, `cmc-stamp-required`), whatever its own switch says.
4. It ends with the consent, with a narrowing that leaves it nothing, with reach being turned off (the accepting core deletes the reach children of the grant before telling the requesting side), and with the application's authorization on the requesting account.
5. The roster names relationships by ids that mean nothing outside the requesting account.

**What it does not promise.** Confidentiality of the roster ids towards an application that also holds the account's personal token; stability of the ids across an erasure and re-creation of the account, or a restore from an export made through the API (the key and the reach ledger are in the hidden members stream, which a core's own backup carries and an API export does not); reach across cores unless the operator turned `cmc:reach:sameCoreOnly` off. `actor` is the requesting core's word about its own application (display text).

**Who may call, over what.** The roster and the reach access need `cmc:reach:enabled` on the requesting core (else 400 `cmc-reach-disabled`) and an access that may reach relationships: the personal access, or an access holding `relationshipReach: allowed` (the one default-deny feature permission; else 403 `forbidden`, `data.id: 'cmc-reach-forbidden'`). Such an access reaches the relationships whose scope stream it anchors: one of its permission entries at `read` or above names that stream or an ancestor under `:_cmc:apps:` (by `:`-segment). For an OAuth session, or an access a session created, the consent grant is judged too, read live at each call: it must hold the feature and anchor the scope (the principal: it pays the budgets and owns the children). A launch context's `reach.id` restricts the roster and the reach access to that one counterparty.

**`cmc.reachRoster`** (`GET /{username}/cmc/reach/roster?scope=&limit=&after=`, or in a batch call) answers `{ scopes: [{ id, name }], entries: [{ id, scope, state, delegable, reach, sameCore, since }], next }`. `id` (`p` + 26 characters) names a counterparty, the same in every scope; `scope` (`g` + 26 characters) names a scope stream; both are derived under a key of the account (`cmc-internal/reach-key-cmc` in the hidden members stream) and carry no identity. `state: 'active'` needs a live relationship record and a completed handshake; `delegable`: the invite asked `accessType: 'app'`; `reach`: this side's resolved value; `sameCore`: the counterparty is hosted on this core (same identity host and its name resolves on this core's users index). `limit` defaults to 500, at most 1000; `after` is the opaque `next` of the previous page; a `scope` the caller does not anchor answers an empty page. Each call takes one ask token of the principal (429 `cmc-reach-rate-limited`, with `Retry-After`). Never an endpoint, a token, a username, a host, an access id or a stream id of the counterparty.

**`cmc.reachId`** (`GET /{username}/cmc/reach/id?relationshipEventId=`, or in a batch call) answers `{ entry: { id, scope, reach, sameCore } }` for the relationship whose record event (`consent/relationship-cmc`) has that id: the values `cmc.reachRoster` gives for it (`reach` is always `true` in an answer). It is authorized otherwise than the two other methods: any access that reads the record event, by the rule of `events.getOne` (the personal access, an access with `read` on the scope stream or an ancestor), may call it, with or without `relationshipReach`; an access under a registry client's consent, or an OAuth session holding `relationshipReach`, does not read the records and is answered as for a missing one. Every refusal is the one answer 404 `unknown-resource`, with no detail: no such event, not a relationship record (another type, a membership, not on its scope stream), not readable by the caller, no reach, outside the caller's launch restriction. It needs `cmc:reach:enabled`, takes one ask token of the principal before the record is read, creates no access, and answers no endpoint, token, username, host nor stream id. An ended relationship whose reach is still true is answered: the caller reads `state` on the record.

**`cmc.reachAccess`** (`POST /{username}/cmc/reach/access`, or in a batch call) takes `{ id, scope?, permissions?, expireAfter? }` and answers `{ access: { id, apiEndpoint, expires }, reused }`; the endpoint is answered once and never stored, logged or audited. Gate, in order, nothing leaving the core before the bound is read: one ask token of the principal (429 `cmc-reach-rate-limited`); the shape (`permissions` read entries on data streams, else 400 `cmc-reach-permissions-not-subset`; `expireAfter` within [`minTtl`, `maxTtl`], default `defaultTtl`, else 400 `cmc-reach-expiry-out-of-range`); the launch restriction; the relationship (an entry the caller and its principal anchor, its handshake completed; several scopes and no `scope`: 400 `cmc-reach-scope-required`); this side's copy (`reach` true, the invite `accessType: 'app'`); `cmc:reach:sameCoreOnly` (default true); the peer-host policy; then the in-flight lock (per worker, a second call for the same principal and relationship waits up to `inFlightWaitMs`, then 429 `cmc-reach-in-flight`), one mint token, and the bound: the grant read live through itself (type `app`), the asked streams held by id at a level that reads, or by default every stream the grant reads. Every "this caller cannot reach this entry now" is the one answer 400 `cmc-reach-unavailable`, with no detail. A peer that cannot be reached answers 503 `cmc-reach-peer-unreachable` (with `Retry-After` when known), another refusal 502 `cmc-reach-peer-rejected` (`data: { peerErrorId, httpStatus }`); an accepting core that refuses the stamp as `reach-off` turns this side's copy off; an accepting core that already holds `cmc:reach:maxLivePerGrant` live reach accesses of the relationship (its own setting, default 32; it deletes the expired ones at each create) answers 429 `cmc-reach-rate-limited` with `data.reason: 'accepting-core-cap'` and `Retry-After: 60`. One child per (principal, relationship, permission set), recorded in the hidden members stream (`cmc-internal/reach-cmc`, never a token) before the token is answered, and answered again while it has `minTtl` left (with its own `expires`, which may be later than the `expireAfter` of the call that reuses it). Each outcome adds an audit row (`cmc.reach.minted`, `cmc.reach.reused`; `cmc.reach.refused` on syslog), never the token, the endpoint or the counterparty's name.

**The accepting core** admits the stamp `{ role: 'reach-child', actor: { name, clientId? } }` only from an `app` consent grant whose own copy carries `reach: true`, with its own `cmc:reach:enabled` (403 `cmc-reach-stamp-refused`, `data.reason`: `disabled`, `reach-off`, or `too-many` when the grant already holds `cmc:reach:maxLivePerGrant` live reach accesses, default 32), for a `shared` access holding `read` entries on named data streams only, no feature entry, and an expiry within its `cmc:reach:maxTtl` (else 400 `cmc-reach-stamp-invalid`). The stored stamp is rebuilt from the grant. Once created, a reach access's permissions and expiry are changed by the account's personal access only: an `accesses.update` that changes `permissions`, `expires` or `expireAfter` through any other access (the consent grant included) is refused (403 `cmc-reach-child-update-refused`); its deletion stays allowed.

**What ends a reach child.** The accepting core deletes it with the grant (its cascade), narrows it with the grant, and deletes the reach children of a grant whose reach is turned off. The requesting core deletes it through the grant when the relationship ends on its side (before the revoke is delivered) and when the principal ends (the access that reached it, or the consent grant of the OAuth sessions, is deleted through any path, or loses `relationshipReach: allowed`, also when it is a shared access that loses it because the access that created it lost it; a principal that expires rather than being deleted has its children deleted by the periodic pass); a principal that loses an anchor loses the children under it and keeps those its other anchors cover; its record becomes `absent` when the accepting side ends the relationship or at expiry. A delete the accepting core did not take leaves the record `residual`, retried by the periodic pass and by the next reach call for that record, which mints nothing until the old child is gone (503 `cmc-reach-peer-unreachable`); a recorded child the accepting core cannot be asked about (an answer other than found or 404) keeps its record and answers the same 503, so no child ever leaves the ledger while it may live. Every path only shortens a lifetime of two hours at most.

**Configuration** (`cmc:reach:*`, YAML only in this release): `enabled` (false), `sameCoreOnly` (true), `minTtl` / `defaultTtl` / `maxTtl` (60 / 300 / 7200 s), `ratePerMinute` / `mintBurst` / `askRatePerMinute` / `askBurst` (per principal), `inFlightWaitMs` (5000).

**Rollout rule.** Every core of a platform runs a release with reach before `cmc:reach:enabled` is set on any of them. A core of an earlier release, or one where it is off, refuses the stamp: the reach access fails closed.

## Risks

- **`:_cmc:inbox` is writable by counterparty accesses.** This is unusual for
  Pryv: no other stream accepts writes on the strength of a `clientData`
  marker. The write-hook is the enforcer, and it is the part of this component
  to read first when reviewing security. It rejects a forged `content.from` by
  stamping the value itself from the access's stored counterparty identity, and
  it refuses event types outside the family that the relationship allows.
- **A counterparty's identity rests on its host's DNS and TLS.** A core takes
  a peer's `user@host` only on the endpoint that host's platform gives that
  user (see [Same-platform vs cross-platform
  delivery](#same-platform-vs-cross-platform-delivery)). A malicious core can
  still lie about its own users, and a peer core of an earlier release does not
  check this on its side. Endpoint equality names the account, not the token:
  before recording, healing or re-pairing a relationship, the requester's core
  therefore reads `access-info` with the granted token and requires the grant
  to be the one the accepter's core minted for it (`clientData.cmc.role`;
  `clientData.cmc.counterparty` exactly the identity this account stamped on
  its offer, which every v2 release copies there; the invite's scope when the
  grant names one; refused `cmc-incoming-accept-grant-mismatch`, retried while
  unreadable). An invite minted by an earlier release without its identity
  stamp gives a grant named after the link's host and is refused: issue it
  again. A holder of
  an invite link can thus neither record a relationship in another account's
  name on a grant that account gave the holder, nor re-pair an existing one
  onto it, nor leave a dead relationship with a token that opens nothing.
  Residual: a peer core of an earlier release does not make this check on its
  side; a malicious core can still mint, on its own account, a grant naming
  any requester (it speaks for its own users only). Relationships recorded
  before the check are not re-verified.
- **One counterparty per slug, first come.** A lookalike host (`a.b-c` for
  `a-b.c`) that relates to an account first keeps the real one out of that
  account until the owner ends the relationship and deletes its per-peer
  streams. Two counterparties that shared a slug before the check existed keep
  their relationships (a warning names them). A peer refused this way can
  tell (as for any refusal) that its invite was not consumed, and so infer
  that the account relates to a counterparty of the same slug.
- **`read` on `:_cmc:inbox` holds every grant token.** The accept mirrors keep
  the data grants' endpoints for the apps that start a relationship from them,
  so whatever reads the inbox can act with every grant of the account. See
  [Group accounts](#group-accounts), trust boundary.
- **Single-use enforcement under concurrency.** Two accepters can hit the same
  open invite at once, so first-write-wins has to be decided by the database
  rather than by a read-then-write in the plugin.
- **Directed invites.** Not auto-routed, same platform included: a directed
  invite is a capability-URL hand-off; auto-routing needs a federation channel
  that does not exist yet.
- **State projection cost.** If `:_cmc:state` is ever materialized off
  outbox/inbox it is O(events) on write, so it wants a benchmark before any
  high-volume operator enables it. It is not implemented today.
- **Existing legacy data.** The compatibility shim covers runtime; migrating
  stored legacy data is deferred.

## Out of scope

- **Directed invite auto-routing** (same platform or not): capability-URL hand-off works; auto-routing is out of scope for v1 (federation work later).
- **Dedicated cross-core auth lane.** Same-platform cross-core deliveries take the same standard HTTPS path as cross-platform, the apiEndpoint's access token is the auth. We deliberately do NOT short-circuit via cluster-CA mTLS on `/events` (see "Future development scoping" below).
- New API methods. New public HTTP routes on the core. (Capability access `apiEndpoint` URLs go through the existing access-auth path.)
- OAuth2 / signatures / operator-side global revoke, future OAuth2 / app-accounts work.
- E2E encryption of message payloads, backlog.
- Group / many-to-many messaging, operator concern (fan-out N events).
- Cross-platform data migration of existing legacy "Collector" data, legacy shim handles runtime.

## Future development scoping: mTLS / cluster CA stays out of the data path

**Principle (locked):** the cluster CA + mTLS capabilities introduced by the multi-core bootstrap and consumed by the Let's Encrypt cert replication are reserved for **platformDB traffic** (rqlite Raft + admin) and **setup-scope operations** (bootstrap join tokens, init-ca-holder, cert materialization). They MUST NOT be extended to general API data-path auth, e.g. authenticating one core's writes to another core's `/events`, `/streams`, `/accesses` endpoints.

**Why this principle:**

1. **The data path's auth model is the access token.** Every Pryv API call carries a `personal` / `app` / `shared` access token; that token is the actor identity. Layering cert-based actor identity on top creates two parallel auth lanes with subtly different semantics (cert says "this core"; token says "this user/app"). The combination is hard to reason about and easy to get wrong (e.g. permission elevation if cert auth bypasses access-permission checks).
2. **Cross-core and cross-platform must remain symmetric.** CMC's federation story rests on "the only thing connecting two parties' data is the stored apiEndpoint", that's true today both intra-cluster and inter-platform. A cross-core auth shortcut would break the symmetry and tempt code paths that don't work cross-platform.
3. **No correctness gap to fix.** The standard HTTPS path delivers correctly across cores, across clusters, and across operators. Any "optimization" is shaving handshakes, not solving an outage.
4. **Surface area cost is real.** A second auth lane on `/events` means new middleware, new test matrices, new security-review burden every time the endpoint changes. The cluster CA was scoped narrowly on purpose; extending it everywhere erodes that discipline.

**What this leaves on the table (intentionally):**

- A future "cluster-internal fast lane" idea: out of scope. If we ever build one, it should be a separate plan with its own threat model. The default answer is no.
- Removing TLS handshake cost on cross-core hops, accept the cost; rely on HTTP keep-alive + connection pooling.

**Where mTLS / cluster CA IS used (current correct scope):**

- rqlite Raft channel + admin (bootstrap + ACME).
- Bootstrap join-token verification on `/system/admin/cores/ack` (the multi-core bootstrap).
- LE-acme cert replication across cores via the rqlite TLS-enabled keyspace (ACME cert replication).
- Init-ca-holder cluster-CA-signed cert materialization (the bootstrap bundle hardening).

Anything else proposing mTLS should justify why it can't live in those scopes.

## Future development scoping: platformDB / cross-core state stays out of CMC's vocabulary

**Principle (locked):** the same discipline applies to platformDB (rqlite) and cluster-state primitives. CMC introduces **zero new storage primitives** and lives entirely in the user's standard main storage. Internal plugin state (retry queue) lives as events in a hidden companion stream (`:_cmc:_internal:retries`) inside main storage, NOT in rqlite.

**Why this principle:**

1. **CMC is per-user functionality.** A user lives on one core; their CMC state belongs with their data. Reaching into platform-level cross-core storage breaks that natural boundary.
2. **Cross-core resilience is a separate problem.** Today, if a user's home core dies, the user is unreachable until it recovers. CMC's pending deliveries inherit the same failure mode, no special handling needed. If we ever want true cross-core HA for users, that's a platform-wide plan, not a CMC concern.
3. **Tooling reuses what already works.** Backup (`bin/backup.js` (the backup CLI)), restore, cross-core forwarding (cross-core forwarding) all already handle per-user main storage. CMC's hidden companion stream rides on the same tooling.
4. **Hidden companion streams are an existing pattern.** Pryv already has internal streams (`_email`, `_account`, etc.) filtered from regular reads. `:_cmc:_internal:retries` is the same shape, no new mechanism.

**What this leaves on the table (intentionally):**

- Cross-core failover of pending CMC deliveries, out of scope. Pending deliveries wait for home core. Acceptable v1.
- Any "CMC has a cluster-wide state" feature: out of scope. If we discover a need, it goes in a separate plan.

**Where rqlite / platformDB IS used (current correct scope, untouched by CMC):**

- user-core mapping (cross-core forwarding)
- DNS records (persistent DNS records)
- TLS cert replication (the Let's Encrypt integration)
- access-state for `/reg/access` polls (the `cluster_kv` master-held primitive)
- observability config (the optional observability provider)
- schema_migrations tracking (the schema-migrations framework)
- bootstrap tokens (the multi-core bootstrap)

CMC does not add to this list.

## Settled by the implementation

These were open while the component was being designed. The shipped code
answered them, so they are recorded here as behaviour, not as choices still to
be made.

1. **Namespace name: `:_cmc:`.** The alternatives considered (`:channels:`,
   `:consent:`, `:messages:`, `:cross:`) are moot: the prefix is part of the
   published wire format and of every stream id an app builds, so it is fixed.
2. **Capability TTL default: 7 days**
   (`capability.ts` `DEFAULT_TTL_SECONDS`). A caller may set an absolute
   `content.request.expiresAt` on `consent/request-cmc`. Bounds depend on the
   mode: single-use must resolve to [60 s, 30 d]; open-link must resolve to at
   least 60 s and has no upper bound. Out-of-bounds values are refused with
   `cmc-capability-ttl-out-of-range`, and the default applies when no
   `expiresAt` is given. Open-link invites may set `expiresAt: null` for no
   expiry; the same on a single-use invite is refused with
   `cmc-capability-no-expiry-not-allowed`.
3. **System-messaging opt-in is all-or-nothing.** The negotiated flag is a
   single boolean, `clientData.cmc.features.systemMessaging`; there is no
   per-level (info / warning / critical) granularity.
4. **Back-channel apiEndpoint delivery: a `consent/back-channel-cmc` event.**
   The requester's plugin POSTs it to the accepter's `:_cmc:inbox` shortly
   after the accept, and the accepter stores the endpoint in
   `clientData.cmc.counterparty`. It is not stamped onto the accept's
   `events.create` response, which is why a data-grant access is briefly
   present with no back-channel recorded (the two-stage behaviour described in
   [IMPLEMENTERS-GUIDE.md](IMPLEMENTERS-GUIDE.md)).

## Open questions

1. **`:_cmc:inbox` deletion.** Should a user be able to `events.delete` from
   their inbox? No CMC-specific guard covers it today, so the standard events
   rules apply; nothing has deliberately ruled on it.
2. **Quota numbers.** A per-source per-recipient inbox limit (100 events/min
   was proposed) is not implemented. Operators rely on their own rate limiting
   in the meantime.
3. **Legacy shim removal date.** Product decision, unchanged: removal in a
   follow-on cycle once consumer apps have migrated.
4. **`:_cmc:state` semantics across multiple apps.** Still deferred; the
   projection stream is not implemented, and apps query their own trigger
   streams for status. Filter by app at read time, or project per-app
   server-side, remains undecided.
5. **Capability access visibility in `accesses.get`.** Whether capability
   accesses should be hidden by default and surfaced only to operator audit is
   still unsettled.
6. **App-scope enforcement default.** Whether `clientData.cmc.appScope` should
   be enforced only when set (opt-in) or always when present is still
   unsettled.
7. **Deeper OAuth2 / capability unification.** OAuth2 already references CMC
   capability URLs: a client registers `cmcOffers` and the matching
   `cmc:<name>` scope tokens (`components/oauth2/src/clientRegistry.ts`). Using
   the capability access mechanism as the store for OAuth2 authorization codes
   themselves, which share the single-use, TTL-bounded shape, has not been
   done.

---

# License

[BSD-3-Clause](https://github.com/pryv/open-pryv.io/blob/master/LICENSE)
