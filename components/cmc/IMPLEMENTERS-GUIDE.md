# Cross-Account Messaging & Consent: Implementer's Guide

> **Design locked 2026-05-13.** Plugin-orchestrated single-write-per-action model with federation-friendly cross-platform support. This document is the canonical wire-shape reference for CMC and will become a public page on `pryv.github.io` when the implementation ships.

## Elevator pitch

If you're building anything where **one Pryv user needs to ask another for data access** (a clinician asking a user to share symptoms, a researcher inviting participants to a study, a partner service onboarding new users, an operator pushing alerts to a population), this primitive is for you.

It replaces the "create a shared access, write a request event on a public stream, hand the apiEndpoint over via QR code, poll an inbox stream for the response" pattern that most Pryv-based apps end up reinventing. Pryv now ships that workflow natively, exposed through one reserved stream plus event types you write in your own organizational streams. **No new API methods**.

The same protocol works across **independent open-pryv.io platforms** with different domains, different operators, different topologies (`dnsLess: true` vs `false`), without shared trust, federation auth, or pre-arranged inter-operator setup.

**The single rule for app developers:** every action, publishing a request, accepting it, revoking, scope-update, chat, system alert, is **one `events.create` on the user's own platform**. The plugin orchestrates everything else, including cross-platform calls.

## What this solves

| Today, on plain Pryv | With `:_cmc:` |
|---|---|
| Build a per-collector tree of 7 sub-streams (`-public`, `-inbox`, `-pending`, `-active`, …) | Use any organization of streams you like under `:_cmc:apps:` (`streams.create({parentId: ':_cmc:apps'})`). Chat and system streams are plugin-managed and auto-created at acceptance. |
| Create a `shared` access with `create-only` on inbox so recipients can write responses | Plugin mints a capability access automatically when you publish a request. The access's apiEndpoint IS the invite URL. |
| Poll `events.get` on the inbox to see replies | Subscribe via socket.io to `:_cmc:inbox`. Push, not poll. |
| Permission change = `accesses.delete` + `accesses.create` + chain `previousAccessIds` for audit | Write a `consent/scope-request-cmc` (collector side) or `consent/scope-update-cmc` (user side), or just call `accesses.update` directly, the plugin's post-hook auto-notifies the counterparty. Audit history preserved by composite-id versioning. |
| Hand off invite as `https://<token>@<host>` (the token is in the URL, leakage = compromise) | Hand off the capability access's apiEndpoint, single-event scoped, single-use or open-link, with a bounded lifetime unless an open-link opts out. |
| Each acceptance: N×`streams.create` + `accesses.create`, no transaction | Plugin provisions atomically when it processes `consent/accept-cmc`. |
| Untyped `clientData.cmcCollector.{public,inbox}.streamId` discovery contract | Typed event-type schemas validated server-side. |
| App tracks and coordinates two writes (one local, one on counterparty's account) per action | One write per action on the user's own platform. Plugin handles the rest. |
| Cross-platform doesn't work | Cross-platform is a first-class supported case. |

## Mental model

The `:_cmc:` namespace has **two plugin-managed top-level regions** plus user-creatable sub-streams under `:_cmc:apps`. The chat and system anchors live nested **under whichever app-scope stream the trigger was written to**, so an app's access scoped at `:_cmc:apps:<app-code>:*` (whole app) or `:_cmc:apps:<app-code>:<request-slug>:*` (per-request) automatically covers the matching chat/system streams by prefix-match:

| Region | Created by | Holds |
|---|---|---|
| **`:_cmc:inbox`** | server (always present) | One-shot lifecycle events delivered to you: `consent/request-cmc`, `consent/accept-cmc`, `consent/refuse-cmc`, `consent/revoke-cmc`. **Plugin-internal-write-only**, apps never write here. |
| **`:_cmc:apps:<anything-you-create>`** | you via `streams.create({parentId: ':_cmc:apps'})` (and deeper); also created on demand when a personal token writes `consent/accept-cmc` / `consent/refuse-cmc` on one that does not exist yet | Your own organizational scopes for one-shot lifecycle triggers (publish requests, accept invites, revoke). Nest as deep as you like, `:_cmc:apps:my-app:study-A`, `:_cmc:apps:patient:incoming`, etc. The plugin doesn't reserve names under `:_cmc:apps` (except for the auto-created `chats` / `collectors` sub-segments below). |
| **`:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>`** | plugin (auto-created at acceptance when the relationship's `features.chat` is true) | All `message/chat-cmc` events, both sent and received, for one specific counterparty under this app/path. One thread per user-pair per app-scope. |
| **`:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>`** | plugin (auto-created at acceptance) | The system channel for one specific collector-relationship: `notification/alert-cmc`, `notification/ack-cmc`, `consent/scope-request-cmc`, `consent/scope-update-cmc`. A study's reminders don't bleed into clinical-care alerts from the same doctor. |

The parent streams `:_cmc:`, `:_cmc:inbox`, and `:_cmc:apps` always exist (plugin-managed); you can't `streams.create` / `update` / `delete` them directly. They are materialised on an account's first contact with the namespace, whether that contact is a **read** (`events.get` naming a `:_cmc:*` stream, e.g. an inbox watcher), a **write**, or **minting an access** that carries an `:_cmc:apps:<app>` permission. So a client may start with whichever call suits it; there is no bootstrap ordering to respect, and nothing for an operator to register per deployment. The `chats` / `collectors` sub-segments anywhere under `:_cmc:apps:<app-code>:...` are also plugin-managed (auto-created on demand). The only place you can `streams.create` under `:_cmc:` is inside `:_cmc:apps` (and not inside the plugin-reserved `chats` / `collectors` sub-segments).

### Slug conventions

Cross-platform identity is required in the slug, `alice` on `example.com` and `alice` on another host are different people:

- **`<counterparty-slug>`** = `<username>--<host-slug>` where `host-slug` replaces `.` with `-`. Double-hyphen (`--`) is the load-bearing separator. A name may hold `--` too (a user name `ab--cd`, a punycode host `xn--...`): there a run of two or more hyphens is written with one more, so the separator is the only run of exactly two (`ab--cd` on `pryv.me`: `ab---cd--pryv-me`). Never split a slug on `--`: use the helpers, which return the names unescaped.
  - Examples: `alice--example-com`, `bob--my-host-example-org`, `ab---cd--pryv-me`.
- The same `<counterparty-slug>` shape is used both for chat (`:chats:<counterparty-slug>`) and for system/collector relationships (`:collectors:<counterparty-slug>`), the app-code and any per-request scoping live in the stream PATH, not in the slug.
- These stream ids (and their `chats` / `collectors` parents) are computable by anyone who knows the scope and the counterparty, so an access that cannot read one gets, on every call naming it, exactly the answer an absent stream gets: `events.get` (`streams`) and `events.create` / `events.update` (`streamIds`) answer 400 `unknown-referenced-resource`, `streams.update` 404 `unknown-resource` (earlier releases answered 403 `forbidden`). Its permission is judged from the parent its id names, whether it exists or not.
- Helper `counterpartySlug({username, host})` ships in the [`@pryv/cmc`](https://github.com/pryv/lib-js/tree/master/components/cmc) package (sibling to `@pryv/monitor` and `@pryv/socket.io`; install alongside `pryv` ≥ 3.3.0).

### Where to write each event type

The plugin dispatches based on event type AND target stream:

| Event family | App writes to | Why anchored there |
|---|---|---|
| **Lifecycle** (`consent/request-cmc`, `consent/accept-cmc`, `consent/refuse-cmc`, `consent/revoke-cmc`) | A user-managed `:_cmc:apps:*` stream you create (e.g. `:_cmc:apps:my-app:study-A`). | One-shot, at request time you might not yet have a stable per-counterparty home (an open invite to nobody-in-particular). |
| **Chat** (`message/chat-cmc`) | The anchored `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>` stream (nested under whichever app-scope stream the original request/accept was written to). | One thread per user-pair per app-scope; sent and received chat events live in the same stream on each side. |
| **System** (`notification/alert-cmc`, `notification/ack-cmc`, `consent/scope-request-cmc`, `consent/scope-update-cmc`) | The anchored `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream (same nesting as chat). | System messages and scope-change history live where the collector-relationship itself lives. |

The plugin reads each `cmc/*` write as an **action trigger**, performs the local state change, and (if the action affects a counterparty) delivers the corresponding event to the counterparty's matching anchored stream (`:_cmc:inbox` for lifecycle, `:_cmc:apps:<their-app>:[<their-path>:]chats:<your-slug>` for chat, `:_cmc:apps:<their-app>:[<their-path>:]collectors:<your-slug>` for system) via stored apiEndpoints. The plugin updates the trigger event's `content.status` as orchestration progresses, your app subscribes via socket.io to see status updates land.

Three event-type families:

| Family | Action event types | Anchor (each side) | What they do |
|---|---|---|---|
| **Requests** | `consent/request-cmc`, `consent/accept-cmc`, `consent/refuse-cmc`, `consent/revoke-cmc` | Trigger: user-managed `:_cmc:apps:*`. Delivered: `:_cmc:inbox`. | Ask another user for data access; recipient accepts/refuses; either party later revokes. |
| **Chat** | `message/chat-cmc` | `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>` on each side. | Bi-directional messaging between two parties holding an access pair. |
| **System** | `notification/alert-cmc`, `notification/ack-cmc`, `consent/scope-request-cmc`, `consent/scope-update-cmc` | `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` on each side. | Operator alerts + acks; collector-proposed scope changes; user-side scope updates. Recipient must have opted in to system alerts. |

The plugin distinguishes incoming vs outgoing by `content.from`:

- **Trigger you wrote** → `content.from` is absent; you're the actor.
- **Delivered by a counterparty's plugin** → `content.from = { username, host }`, server-stamped from the access's stored counterparty identity. Unforgeable.

## How the federation actually works

The cross-platform support comes from leaning on Pryv's existing shared-access primitive as the federation fabric. There's no new platform-to-platform protocol.

**Pre-acceptance:** the requester's platform mints a **capability access**, a single-event-scoped Pryv shared access on the requester's account. The capability's apiEndpoint is a standard Pryv URL. The recipient's app receives it out-of-band (QR, email, deep-link). The recipient's plugin (when the recipient triggers accept) opens the capability URL, reads the offer, and delivers the accept event through it.

**Acceptance** creates a **bidirectional access pair**:

- Recipient's plugin creates the data-grant access on the recipient's account for the requester.
- Requester's plugin creates a back-channel access on the requester's account for the recipient.
- Each plugin stores the other party's apiEndpoint on its local access: with its token in a server-only property of the access (sealed at rest, never returned by the API), and without its token in `clientData.cmc.counterparty.apiEndpoint` (scheme, host and path: which endpoint is meant). No API caller ever reads the other party's token from `clientData`.

After this, both plugins hold each other's apiEndpoints and have the credentials needed to deliver any future action (chat, scope-update, revoke, system message) to the other party.

**All post-acceptance actions** are single events on the actor's own platform. The actor's plugin reads the trigger, makes the local state change, and uses the stored counterparty apiEndpoint to deliver a corresponding event into the counterparty's `:_cmc:inbox`. The receiving plugin processes the inbox write locally.

**This works identically** for same-core same-platform, cross-core same-platform, and cross-platform. The plugin's outbound HTTPS call goes to whatever host the apiEndpoint points at.

---

# Walkthrough 1: Provider asks User for data access

The doctor's account on Platform A (`example.com`). The patient's account is on Platform B, could be the same platform, could be a different one (`pryv.me`, `university.edu`, anywhere, the protocol doesn't care).

```mermaid
sequenceDiagram
    autonumber
    participant DoctorApp
    participant PlatformA as Platform A<br/>(example.com)
    participant PlatformB as Platform B<br/>(pryv.me)
    participant PatientApp

    DoctorApp->>PlatformA: events.create consent/request-cmc
    PlatformA-->>DoctorApp: trigger + content.capabilityUrl
    Note over DoctorApp,PatientApp: capabilityUrl handed off out-of-band<br/>(QR, email, deep-link)
    PatientApp->>PlatformA: events.get :_cmc:_internal:offer via capabilityUrl
    PatientApp->>PlatformB: events.create consent/accept-cmc
    Note over PlatformA,PlatformB: server-orchestrated:<br/>data-grant + back-channel<br/>access pair provisioned
    PlatformA-->>DoctorApp: socket.io push :_cmc:inbox<br/>(consent/accept-cmc, grantedAccess.apiEndpoint)
    DoctorApp->>PlatformB: events.get fertility via grantedAccess.apiEndpoint
```

## Step 1: Provider creates an organizational scope (once per study)

```js
// Doctor's app, authenticated as the provider on Platform A.
// Create the app root, then the per-study scope under it.
await doctorConnection.api([
  { method: 'streams.create', params: {
      id: ':_cmc:apps:my-app',
      parentId: ':_cmc:apps',
      name: 'My App'
  }},
  { method: 'streams.create', params: {
      id: ':_cmc:apps:my-app:study-A',
      parentId: ':_cmc:apps:my-app',
      name: 'Example Study',
      clientData: { cmc: { kind: 'collector' } }
  }}
]);
```

Plain `streams.create`. The doctor's app organizes its collectors however it likes under `:_cmc:apps:`.

## Step 2: Provider publishes the request

```js
const result = await doctorConnection.api([
  {
    method: 'events.create',
    params: {
      streamIds: [':_cmc:apps:my-app:study-A'],
      type: 'consent/request-cmc',
      content: {
        to: null,                          // open invite, anyone with the capability URL claims
        capabilityRequested: true,
        request: {
          title:       { en: 'Example consent' },
          description: { en: 'Share fertility + symptom data for 3 months.' },
          consent:     { en: 'I agree to share data with Provider A for the example study.' },
          permissions: [
            { streamId: 'fertility', level: 'read' },
            { streamId: 'symptom',   level: 'read' }
          ],
          features: { chat: true, systemMessaging: false },
          expiresAt: 1736294400
        },
        requesterMeta: {
          displayName: 'Provider A study',
          appId:       'example-app',
          appUrl:      'https://my-app.example.org'
        }
      }
    }
  }
]);

// requesterMeta.appId is display metadata here. The relationship's app-code is
// the app segment of the stream the request is written on (here `my-app`, from
// `:_cmc:apps:my-app:study-A`): both accounts stamp that value as
// `clientData.cmc.appCode` on their relationship access. (A request the
// personal token writes on no `:_cmc:apps:*` stream takes its scope from
// requesterMeta.appId instead: see "Where the request is written" below.)

const requestEvent = result[0].event;
// Plugin processed synchronously; event content now contains:
// requestEvent.content.capabilityUrl       → 'https://AbC...Xyz@example.com/'
// requestEvent.content.capabilityExpiresAt → 1735776000
// requestEvent.content.status              → 'pending'
```

The plugin saw the `consent/request-cmc` trigger and:

1. Minted a capability access (`shared`; single-use or open-link; expiring unless an open-link opts out). The access has `read` on a per-capability stream `:_cmc:_internal:offer:<capId>` (which the plugin pre-populates with this one request event) and `create-only` on `:_cmc:_internal:responses:<capId>` (which will receive the recipient's single accept/refuse).
2. Wrote the access's apiEndpoint into the trigger event's `content.capabilityUrl`.

The doctor's app encodes the URL into a QR code, email, deep-link, whatever the operator uses for hand-off.

**Where the request is written: the invite's app scope.** The offer the link
serves names the requester's app scope (`originStreamId`, set by the server
only; a value in the request's content is dropped). Both accounts anchor the
relationship under it (anchor streams, chats, collectors, `appCode`,
`scopeStreamId`), so it decides where chat and system messages meet.

- Written on a `:_cmc:apps:<app>[:...]` stream (the usual case, any token
  allowed to write there): that stream is the scope. `requesterMeta.appId` is
  not read for it.
- Written on any other stream by the account's **personal token**: the scope
  is `:_cmc:apps:<requesterMeta.appId>` (the owner may name any of its apps).
  `requesterMeta.appId` must then be an app code: lower-case letters, digits
  and `-`, at most 100 characters, not `chats` or `collectors`; missing or
  malformed, the request is refused (`400 invalid-operation`, `data.id:
  'cmc-capability-request-app-id-invalid'`), nothing stored or minted.
- Written on any other stream by **any other token** (app, shared, a
  relationship or membership access): refused (`400 invalid-operation`,
  `data.id: 'cmc-capability-request-app-scope-required'`), nothing stored or
  minted. Write it on the app's `:_cmc:apps:*` stream.

To withdraw an invite (`consent/invalidate-link-cmc`), write on that scope or
an ancestor of it. An offer minted by an earlier release for a request on no
`:_cmc:apps:*` stream names no scope: an accept of it is anchored under
`:_cmc:apps:unknown` on the requester's side.

**Capability expiry.** Default lifetime is **7 days**, set per invite via
`content.request.expiresAt` (Unix seconds) on the trigger event. The plugin
validates the resolved lifetime at mint time: a single-use invite must
resolve to **[60 s, 30 d]**; an open-link invite must resolve to **at least
60 s** and has no upper bound. Out-of-bounds values are refused with
`cmc-capability-ttl-out-of-range` (details carry `mode`, `minTtlSeconds`,
`maxTtlSeconds`, the latter `null` for open-link); omit `expiresAt` for the
default. Open-link invites may pass `request.expiresAt: null`: the capability
access is minted without expiry and `capabilityExpiresAt` is `null`; the link
ends only with `consent/invalidate-link-cmc`. `null` on a single-use invite is
refused with `cmc-capability-no-expiry-not-allowed`. The exact expiry is
stamped on the trigger event as `content.capabilityExpiresAt` (Unix seconds,
or `null`) so a sender app can display it. Recipient apps should check it
before opening the URL: an expired capability answers HTTP 403 (`forbidden`,
"Access has expired.") and an unknown one HTTP 403 (`invalid-access-token`);
the accepter's trigger then fails with `cmc-capability-invalid`. The
constants live in [`components/cmc/src/capability.ts`](src/capability.ts)
(`DEFAULT_TTL_SECONDS` / `MIN_TTL_SECONDS` / `MAX_TTL_SECONDS`, the last for
single-use only).

**Features negotiation.** `content.request.features.{chat,
systemMessaging}` opts the request IN or OUT of each cross-account
channel. Both default to `true` when omitted (permitted); set to
`false` to disable that channel for the relationship. The server
resolves the relationship's features from the offer: the accept may
only narrow them (`content.features.chat: false` on the accept turns
chat off), a `true` on the accept never turns on a feature the offer
turned off and is ignored without error. Each side resolves against
its own copy of the offer and stamps the resolved pair on the accept
trigger, on its relationship access (`clientData.cmc.features`) and,
on the requester side, on the inbox mirror.

- **Provisioning.** A relationship without chat gets no
  `chats:<counterparty-slug>` stream and no chat permission on either
  side (the `chats` parent is still created); the per-counterparty leaf
  exists if and only if the relationship has chat. The collectors stream
  is always provisioned: scope requests ride it.
- **Send side.** `cmc.sendChat` / `cmc.sendSystemAlert` against a
  `features.chat: false` / `features.systemMessaging: false` relationship
  are refused: a chat write on the missing chat stream answers
  `unknown-referenced-resource`, a relationship that still has the stream
  fails the trigger with `cmc-chat-disabled` /
  `cmc-system-messaging-disabled`.
- **Receiving side.** A counterparty writing a `message/chat-cmc` (or a
  `notification/alert-cmc` / `notification/ack-cmc`) directly with its
  relationship token, by creating it or by updating an event, is refused
  with HTTP 403 `forbidden`, `data.id` `cmc-chat-disabled` (or
  `cmc-system-messaging-disabled`).
- Scope-request and scope-update are protocol-level and remain
  permitted regardless of the flags.
- **Relationships accepted before the release carrying this change
  (2.0.0-rc.38)** keep their chat stream
  and chat permission; the server refuses chat writes on them when
  `features.chat` is false. Read `features` (on the accept event, or from
  `listAcceptedRelationships`), never the stream's existence, to decide
  whether to offer chat.

## Step 3: Patient's app receives the URL and reads the offer

The user.receives the URL on their device. Their app opens it as a plain Pryv connection to read the offer content (so the consent UI can display it):

```js
const cap = new pryv.Connection('https://AbC...Xyz@example.com/');

// Read the offer: no stream filter, the capability access reads its own offer only
const [{ events }] = await cap.api([
  { method: 'events.get', params: { types: ['consent/request-cmc'], limit: 1 } }
]);
const offer = events[0];

// Verify sender identity (good UX)
const accessInfo = await cap.accessInfo();
// accessInfo.user.username = 'alice' on example.com
```

The patient's app renders the consent screen. Show the requester as the link's host and the offer's `requesterUsername` / `requesterHost`: the patient's core accepts only an offer whose named requester owns the link (see [Who the counterparty is](#who-the-counterparty-is-identity-bound-to-its-endpoint)); an accept of a link that names someone else fails with `cmc-counterparty-unverified`, and one whose offer is not in its own offer stream with `cmc-capability-offer-not-minted`, before anything is granted.

## Step 4: User accepts (single write on patient's own platform)

> **Token class.** `consent/accept-cmc` and `consent/scope-update-cmc` writes (which **mint or widen** access state on the user's account) require a **personal** access token. App- or shared-access tokens are rejected `400 invalid-operation` with `error.data.id === 'cmc-accept-requires-personal-token'`. The personal-token requirement enforces user-presence at the moment the trigger is recorded.
>
> **A delegate may accept for the account it manages.** On a platform with account delegation, a carer's delegate token for a managed account is personal-type and may write `consent/accept-cmc` there. The data grant then carries the delegation lineage (`clientData.delegation = { kind: 'delegated-child', relId, delegate, viaAccessId }`, from the delegate token, never from the content): `access-info` with the grant's token reports `delegation.isDelegatedAccess: true` with the delegate, and detaching the delegate deletes the grant and sends you `consent/revoke-cmc`. The accept event records `content.approvedBy = { delegate: { username, hostSlug }, relId }`, server-stamped (a client-supplied one is dropped). An accept still being processed when the delegation is detached fails with `cmc-handler-delegation-ended` and leaves no grant. `consent/request-cmc` and `consent/scope-update-cmc` stay reserved to the account owner for a delegate token (`delegation-grant-requires-owner`).
>
> **Revoke (`consent/revoke-cmc`) uses the standard access-permission gate, not the personal-token gate.** `handleRevoke` runs `triggerAccess.canDeleteAccess(target)` (the same primitive `accesses.delete` uses), which honours the `selfRevoke` feature permission on the target access. Apps holding a relationship's data-grant access can self-revoke directly via [`pryv.cmc.revokeAcceptance(...)`](https://github.com/pryv/lib-js/tree/master/components/pryv-cmc), no hand-off needed. An app access holding `contribute` or `manage` on a relationship's scope stream may also end that relationship (a `counterparty` relationship; never a membership seen from the group's side, which stays an administrator's act): the relationship accesses the plugin mints itself (a back-channel, a membership seen from the member's side) are created by the system, so this is how an app without a personal token leaves (a member's app leaving its group, for one). A shared access never may by that rule. A revoke naming a relationship access the writer may not revoke is refused at write: `403 forbidden`, `error.data.id === 'cmc-revoke-forbidden'`, nothing stored. The revoke is otherwise processed after the write answers (`content.status: 'pending'`): read the trigger's final status (the `@pryv/cmc` helpers wait for it) before telling the person the relationship has ended.
>
> **Any revocation path is forwarded, including plain `accesses.delete`.** When a CMC relationship access is removed by a generic `accesses.delete` (e.g. an account's "connected apps" screen) rather than a `consent/revoke-cmc` trigger, the server still delivers the `consent/revoke-cmc` to the counterparty's `:_cmc:inbox`, carrying `content.accessId` (the revoked access) plus `appCode` / `offerEventId` / `acceptEventId` when resolvable. From the counterparty's point of view the two paths are indistinguishable, so your inbox observation logic needs no special-casing. The `content.accessId` on a revoke trigger is the authoritative selector of WHICH relationship to revoke, always send it (the `@pryv/cmc` helpers do); a revoke whose `accessId` no longer resolves fails with `cmc-revoke-counterparty-access-not-found` rather than guessing another relationship with the same counterparty.
>
> **Two flows for accept + scope-update:**
>
> 1. **Direct (when your app already holds a personal token):** post `events.create` from `patientConnection`, as shown below.
> 2. **Hand-off (when your app holds only an app/shared token):** call [`pryv.cmc.requestAccept(...)`](https://github.com/pryv/lib-js/tree/master/components/pryv-cmc); it opens app-web-user-account's `/cmc-accept` page where the user signs in, the trigger is written with the fresh personal token, and the data-grant apiEndpoint is returned to your app via popup `postMessage` or `returnUrl` redirect. The sibling `pryv.cmc.requestScopeUpdate(...)` + `/cmc-scope-update` page handles the scope-update accept the same way.

```js
// Direct flow, patientConnection authenticated with a personal token.
await patientConnection.api([
  {
    method: 'events.create',
    params: {
      streamIds: [':_cmc:apps:patient:incoming'],
      type: 'consent/accept-cmc',
      content: {
        capabilityUrl: 'https://AbC...Xyz@example.com/',
        extra: { chat: true }                  // optional opt-ins for features the request offered
      }
    }
  }
]);

// Hand-off flow, patient app holds an app/shared token; defer to app-web-user-account.
const result = await pryv.cmc.requestAccept({
  authUrl: 'https://account.pryv.me/cmc-accept',
  pryvApi: 'https://reg.pryv.me/',
  capabilityUrl: 'https://AbC...Xyz@example.com/',
  scopeStreamId: ':_cmc:apps:patient:incoming'
});
// result = { ok: true, acceptEventId }  (acceptEventId is an id on the patient's account)
// The requester gets the data-grant endpoint on its own side:
//   (await pryv.cmc.waitForAccept(requesterConn, { fromUsername, appCode })).grantedAccessApiEndpoint
```

That's the user's only call. Everything else is server-orchestrated by the user's plugin:

1. Reads the offer through the capability connection.
2. Creates the local data-grant access with permissions derived from the offer (default name derived from the request's app-code + requester username, override with `content.accessName` if you want). The app-code is the app segment of the offer's origin stream: the stream the requester wrote its request on (`my-app` for `:_cmc:apps:my-app:study-A`), or `:_cmc:apps:<requesterMeta.appId>` for a request its owner wrote elsewhere (see Step 2); the requester's side uses the same value. `requesterMeta.appId` is read directly only for an offer that names no origin stream (older requester cores). The default name is `cmc:<app-code>:<username>@<host>` (`cmc-member:...` for a membership).
3. Delivers the accept to the requester's platform via the capability connection.
4. Requester's plugin creates the back-channel access on its side (named `cmc-back-channel-<app-code>--<counterparty-slug>`, plus a hash of the scope below the app root) and returns its apiEndpoint.
5. Patient's plugin stores the back-channel apiEndpoint internally on the data-grant access (the token-bearing URL server-only; `clientData.cmc.counterparty.apiEndpoint` and `clientData.cmc.backChannelApiEndpoint` name it without its token).
6. Patient's plugin updates the trigger event's `content.status`: `'pending'` → `'completed'` (or `'failed'`).

The data-grant and back-channel names above are computable from the app code and the counterparty, so no client ever gives them: `accesses.create`, an `accesses.update` changing the name, an accept trigger's `content.accessName` and an access request's `cmcInvites[].accessName` with a name of either form are refused 400 `invalid-operation` (`data.id` `cmc-reserved-access-name`) for every token, whether such an access exists or not (an update keeping an access's stored name passes). Choose your own `accessName` in another shape.

If anything fails (network, capability consumed by someone else, request expired), the trigger's `content.status` becomes `'failed'` with `content.failure.reason`. The local data-grant access is rolled back if the remote acceptance call fails.

**Two-phase access materialization (timing the client should expect).**
Steps 2 and 5 above happen in separate transactions, so the data-grant
access goes through TWO states observable from the patient's side:

| State | `clientData.cmc.role` | `counterparty.apiEndpoint` | `counterparty.remoteChatStreamId` |
|---|---|---|---|
| **Stage 1**: right after step 2 (sync w.r.t. the accept events.create response) | `'data-grant'` | absent | absent |
| **Stage 2**: after step 5 (typically ~50-200 ms later, when the requester's plugin POSTs back `consent/back-channel-cmc` to the patient's `:_cmc:inbox`) | `'data-grant'` | present, without its token | present |

Naive client code that polls `accesses.get` and waits only for the
access to exist will see chat/collectors stream-ids as `null` during
stage 1 and then suddenly populated. If your app intends to send chat
or system messages back to the requester right after acceptance, wait
for `counterparty.remoteChatStreamId` to be populated, not just the
access itself. The simplest signal is the trigger event's
`content.status` transition to `'completed'`, which only fires after
stage 2 lands.

## Step 5: Provider sees the acceptance

Doctor's plugin (when it processed the remote accept) also wrote a local copy into doctor's `:_cmc:inbox`:

```js
// The Pryv Monitor's scope is fixed at construction; one callback fires
// for every event that matches. Branch on event.type / event.streamIds.
const monitor = new pryv.Monitor(doctorConnection, { streams: [':_cmc:inbox'] });
monitor.on('event', async (event) => {
  if (event.type === 'consent/accept-cmc') {
    // event.content.from               = { username: 'patient-alice', host: 'pryv.me' }
    // event.content.grantedAccess      = { apiEndpoint: 'https://xYz...PqR@pryv.me/' }
    // event.content.backChannelAccessId = 'def456'  (on doctor's account)
    const user_ = new pryv.Connection(event.content.grantedAccess.apiEndpoint);
    const data = await user_.api([
      { method: 'events.get', params: { streamIds: ['fertility'], limit: 100 } }
    ]);
  }
});
await monitor.start();
```

Three writes total (doctor's request trigger, patient's accept trigger, doctor's inbox arrival from server-side delivery), one socket.io push on each side, the capability access auto-consumed.

## Refusal

```js
await patientConnection.api([
  { method: 'events.create', params: {
      streamIds: [':_cmc:apps:patient:incoming'],
      type: 'consent/refuse-cmc',
      content: {
        capabilityUrl: 'https://AbC...Xyz@example.com/',
        reason: { en: 'Not at this time.' }
      }
  }}
]);
```

Patient's plugin delivers refuse via capability. No accesses created. On the doctor's side the request moves to `status: 'refused'`; the link is not consumed, so the patient may still accept it later.

## Revocation (later)

Either party writes a single event on their own platform:

```js
// User revokes
await patientConnection.api([
  { method: 'events.create', params: {
      streamIds: [':_cmc:apps:patient:revokes'],
      type: 'consent/revoke-cmc',
      content: {
        accessId: 'abc123',                  // the local data-grant's id
        reason: { en: 'Study concluded' }
      }
  }}
]);
```

Patient's plugin:

1. Reads the stored back-channel apiEndpoint of the data-grant access (server-only; `clientData.cmc.backChannelApiEndpoint` names it without its token).
2. `accesses.delete` on the local data-grant.
3. Delivers `consent/revoke-cmc` to doctor's `:_cmc:inbox` via the back-channel apiEndpoint.

One write; the local access is destroyed server-side, which is what actually cuts the doctor's read.

**The peer's half is deleted too, by their own server.** When the revoke lands in the doctor's `:_cmc:inbox`, the receiving server deletes the access the revoke arrived through, which is the access the withdrawing side held on that account. You do not have to delete your half yourself, and a build that made you do so is older than this behaviour. What you SHOULD do on observing a `consent/revoke-cmc` arrival is drop your cached endpoints for that relationship: the tokens in them are dead.

**A superseded arrival.** A revoke notice can land hours after it was issued (the sender's retry loop) and after the two of you re-established the relationship under the same scope. Your server then tears nothing down and marks the arrival `content.superseded: 'relationship-re-established'`: ignore such an arrival, keep the endpoints you hold for that counterparty and scope, and do not present the relationship as withdrawn.

**What the arrival tells you.** `content.accessId` is the SENDER's access id on their own account, so it will not match anything you hold. Match on the ids your own server adds instead:

| Field | Present for | Meaning |
|---|---|---|
| `backChannelAccessId` | the requester | the access on YOUR account that served this relationship, the same id your accept mirror carried |
| `dataGrantAccessId` | the accepter | the grant you minted for the peer |
| `inviteEventId` | the requester (where resolvable) | your original `consent/request-cmc` trigger |
| `offerEventId` / `acceptEventId` | the accepter | the ids your accept trigger was stamped with |
| `scopeStreamId` | both | which relationship, derived by your server rather than claimed by the peer |
| `revokedAccessIds` | both | every local access the teardown destroyed, so you can drop them all |

A field that could not be resolved is absent rather than null. Against an older peer you may see only `accessId`, `appCode` and `offerEventId`.

> Delivery requires the back-channel handshake to have completed (that is what stores the peer's endpoint; without it the trigger completes with `deliveryFailure.reason: 'cmc-revoke-no-peer-endpoint'` and nothing is retried). A peer that cannot be reached after the in-request attempts gets the notice queued (the trigger says `deliveryQueued: true` beside `peerNotified: false`) and re-sent by the sender's retry loop after 1, 5 and 25 minutes, about 2 hours, then every 6 hours, 8 re-sends in all over about 27 hours, then given up as `failed-permanent` for the operator; a 4xx is your answer and is not retried, except 408 and 429: those mean "not now" and are retried like an outage, each re-send no earlier than your `Retry-After` (delay-seconds or HTTP-date) when you send one, capped at 30 minutes per attempt. The notices sent while an account is being deleted are queued the same way (from 2.0.0-rc.63), in a core-level outbox that outlives the account, and re-sent on the same schedule. A notice answered 403 `invalid-access-token`, first attempt or re-send, means your side already deleted the access it is sent through (you revoked first): it counts as delivered (`peerNotified: true`) and nothing is queued (from 2.0.0-rc.63; before, the first attempts reported it as a 4xx failure). A revoke that never reaches you means YOUR server never ran the teardown, so the withdrawing party's access on your account is still standing even though they consider the relationship over. Treat a missing revoke notification as possible after a day-long outage, and reconcile on your own schedule if the relationship matters.

## Watching state

The trigger event content IS the state record. Read your own outgoing actions from wherever you wrote them:

```js
const requests = await doctorConnection.api([
  { method: 'events.get', params: {
      streamIds: [':_cmc:apps:my-app:study-A'],
      types: ['consent/request-cmc'],
      limit: 100
  }}
]);

// Each request's content.status is one of:
//   'pending' | 'delivered'                 still open
//   'accepted'                              single-use: content.acceptedBy = { username, host },
//                                           content.acceptedAt, content.backChannelAccessId
//   'refused'                               single-use: content.refusedBy, content.refusedAt, content.reason
//   'revoked'                               single-use relationship withdrawn: content.revokedAt;
//                                           replaced by a later invite the same party accepted on
//                                           the same scope: also content.replacedBy = { inviteEventId }
//   'invalidated'                           open-link closed, or single-use withdrawn before any
//                                           accept (consent/invalidate-link-cmc): content.invalidatedAt
// An open-link request stays 'pending' / 'delivered' while it accepts joiners;
// who joined is listed by the relationship accesses (see "Inspecting accepters").
```

**A second invite on the same scope, accepted by the same party, replaces the first.** One relationship is one (counterparty, scope stream) pair: your side keeps one access for it, healed to the new grant (same `backChannelAccessId`). The first invite then reads `revoked` with `replacedBy.inviteEventId` naming the second, which reads `accepted`; the member accesses made through the first grant are deleted through it, and the counterparty's core ends the first grant (its accept is marked `withdrawal.by: 'replaced'`). No revoke arrives for the first grant. To change the terms of a relationship (wider permissions, `accessType: 'app'`), send a new invite on the same scope: the person's accept replaces the old consent in one step. On a core of an earlier release, or for invites accepted before this rule, both invites can read `accepted` for one `backChannelAccessId`: the one with the latest `acceptedAt` is the live one. A retry never brings back the older consent, on either side: on the requester's core, an accept it received before the newer one and retries later is refused, `cmc-incoming-accept-superseded`; on the person's core, a queued retry of the older accept is refused before anything is minted or delivered, `cmc-accept-withdrawn` on the person's accept trigger (its grant, when the requester never paired it, is ended and the accept marked `withdrawal.by: 'replaced'`). The same `cmc-accept-withdrawn` refuses any queued retry of an accept whose consent ended meanwhile (its grant deleted or revoked) or whose accept event you deleted; a retry of an accept the requester already took completes without a new delivery, and a grant the requester already paired is never deleted by a later refusal of the link. The relationship stays on the newer grant.

Subscribe to your trigger streams via the standard socket.io monitor to see status updates land in real time.

*(A cross-scope summary projection, "all my outgoing actions across all studies", is on the v2 roadmap. For v1, apps that need cross-scope views aggregate by reading from `:_cmc:` recursively.)*

---

# Walkthrough 2: Provider and user.chat

Chat is anchored **per user-pair per app-scope**: there's one stream on each side, `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>`, nested under whichever app-scope stream the original request/accept was written to, holding both sent and received `message/chat-cmc` events for that one counterparty. The plugin creates these streams at acceptance when the relationship has chat enabled (resolved `features.chat`); a relationship without chat has no such stream, so test `features`, not the stream, before offering chat.

```mermaid
sequenceDiagram
    autonumber
    participant DoctorApp
    participant PlatformA as Platform A
    participant PlatformB as Platform B
    participant PatientApp

    DoctorApp->>PlatformA: events.create message/chat-cmc<br/>:_cmc:apps:my-app:study-A:chats:alice--pryv-me
    Note over PlatformA,PlatformB: server-orchestrated delivery
    PlatformB-->>PatientApp: socket.io push<br/>:_cmc:apps:patient:incoming:chats:doctor--example-com
    PatientApp->>PlatformB: events.create message/chat-cmc<br/>:_cmc:apps:patient:incoming:chats:doctor--example-com
    PlatformA-->>DoctorApp: socket.io push<br/>:_cmc:apps:my-app:study-A:chats:alice--pryv-me
```

Each party writes a single event into their own per-counterparty chat stream. The plugin delivers to the matching stream on the other side.

```js
// Provider on example.com chats with user.Alice on pryv.me.
// Doctor's slug for Alice: 'alice--pryv-me'.
// Alice's slug for the provider: 'doctor--example-com'.

// Provider sends
await doctorConnection.api([
  { method: 'events.create', params: {
      streamIds: [':_cmc:apps:my-app:study-A:chats:alice--pryv-me'],
      type: 'message/chat-cmc',
      content: { content: 'How are you feeling today?' }
  }}
]);
// Doctor's plugin resolves the access pair for counterparty alice on pryv.me,
// reads the back-channel access's stored counterparty apiEndpoint,
// delivers the chat to Alice's matching :chats:doctor--example-com stream
// nested under whichever app-scope stream Alice's accept was written to.

// User sends
await patientConnection.api([
  { method: 'events.create', params: {
      streamIds: [':_cmc:apps:patient:incoming:chats:doctor--example-com'],
      type: 'message/chat-cmc',
      content: { content: 'Better, thanks. Slight headache yesterday.' }
  }}
]);
// Patient's plugin does the symmetric resolution and delivers to
// doctor's :_cmc:apps:my-app:study-A:chats:alice--pryv-me stream.
```

**Sent and received chat events live in the same stream on each side.** Reading the full conversation history is just an `events.get` on one stream, no need to fan out across multiple stream ids:

```js
const history = await doctorConnection.api([
  { method: 'events.get', params: {
      streamIds: [':_cmc:apps:my-app:study-A:chats:alice--pryv-me'],
      types: ['message/chat-cmc'],
      sortAscending: true,
      limit: 500
  }}
]);
// Each event's content.from distinguishes incoming (server-stamped) from
// outgoing (absent, your own writes).
```

Subscribing to chat with one counterparty:

```js
const monitor = new pryv.Monitor(connection, {
  streams: [':_cmc:apps:my-app:study-A:chats:alice--pryv-me']
});
monitor.on('event', (event) => { /* render */ });
await monitor.start();
```

Subscribing to all chat activity for one app-scope (recursive, picks up all counterparties and nested per-request scopes):

```js
const monitor = new pryv.Monitor(connection, { streams: [':_cmc:apps:my-app'] });
monitor.on('event', (event) => {
  // event.streamIds tells you which sub-stream (chat, collector, lifecycle, etc.)
});
await monitor.start();
```

Use the [`@pryv/cmc`](https://github.com/pryv/lib-js/tree/master/components/cmc) helpers so apps don't roll their own slug arithmetic:

```js
import * as cmc from '@pryv/cmc';
const slug = cmc.counterpartySlug({ username: 'alice', host: 'pryv.me' });
// → 'alice--pryv-me'
```

**Different app-scopes with the same counterparty get independent chat streams.** If Provider A runs both the example study (`:_cmc:apps:my-app:study-A`) and a separate clinical-care relationship (`:_cmc:apps:my-app:clinical`) with Alice, each relationship's chat events live under its own scope path: `:_cmc:apps:my-app:study-A:chats:alice--pryv-me` and `:_cmc:apps:my-app:clinical:chats:alice--pryv-me`. This falls out naturally from the per-request access scoping, an access scoped to one sub-tree only sees the chat under that sub-tree. System-level distinctions (which study? which collector?) similarly live on each scope's own `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` stream.

---

# Walkthrough 3: The system channel (alerts, acks, scope-request, scope-update)

The system channel is anchored **per collector-relationship**: `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` on each side. All four system event types share that one stream so a study's reminders don't bleed into clinical-care alerts from the same doctor, and scope-change history lives where the relationship itself lives. The plugin auto-creates the collector stream at acceptance time, before any system messages can flow.

Using the running example: Provider A (`doctor` on `example.com`) running the example study under app-scope `:_cmc:apps:my-app:study-A`, and user Alice (`alice` on `pryv.me`) who accepted under her own app-scope `:_cmc:apps:patient:incoming`.

- Doctor's collector stream for Alice: `:_cmc:apps:my-app:study-A:collectors:alice--pryv-me`.
- Alice's collector stream for the provider relationship: `:_cmc:apps:patient:incoming:collectors:doctor--example-com`.

Each party writes to their own per-collector stream; the plugin delivers to the matching stream on the other side. App scoping for the relationship lives in the stream PATH (`my-app:study-A`, `patient:incoming`); the slug at the leaf is just the counterparty.

## 3a: Operator pushes an alert; participant acks

```mermaid
sequenceDiagram
    autonumber
    participant DoctorApp
    participant PlatformA as Platform A
    participant PlatformB as Platform B
    participant PatientApp

    DoctorApp->>PlatformA: events.create notification/alert-cmc<br/>:_cmc:apps:my-app:study-A:collectors:alice--pryv-me
    Note over PlatformA,PlatformB: features.systemMessaging check<br/>+ delivery
    PlatformB-->>PatientApp: socket.io push<br/>:_cmc:apps:patient:incoming:collectors:doctor--example-com
    PatientApp->>PlatformB: events.create notification/ack-cmc
    PlatformA-->>DoctorApp: socket.io push<br/>:_cmc:apps:my-app:study-A:collectors:alice--pryv-me
```

```js
// Provider A writes a single event on their own platform
await doctorConnection.api([
  { method: 'events.create', params: {
      streamIds: [':_cmc:apps:my-app:study-A:collectors:alice--pryv-me'],
      type: 'notification/alert-cmc',
      content: {
        level: 'info',                       // 'info' | 'warning' | 'critical'
        title: { en: 'Daily check-in' },
        body:  { en: 'Please complete today\'s symptom questionnaire.' },
        ackRequired: true,
        ackId: 'daily-2026-05-13'
      }
  }}
]);
```

Doctor's plugin:

1. Resolves the access pair for this collector-relationship from the stream id.
2. Verifies the participant's data-grant access (locally) has `clientData.cmc.features.systemMessaging: true`. If not, fails the trigger with `system-messaging-not-permitted`.
3. Delivers the alert to Alice's `:_cmc:apps:patient:incoming:collectors:doctor--example-com` stream via the stored apiEndpoint.

Jane's app sees the alert via socket.io and prompts the user to ack:

```js
await patientConnection.api([
  { method: 'events.create', params: {
      streamIds: [':_cmc:apps:patient:incoming:collectors:doctor--example-com'],
      type: 'notification/ack-cmc',
      content: {
        alertEventId: '<inbox event id>',
        ackId: 'daily-2026-05-13'
      }
  }}
]);
```

Jane's plugin delivers the ack to the provider's matching collector stream.

## 3b: Collector proposes a scope change

Provider A wants to widen the access to also include `nutrition`. The collector writes a `consent/scope-request-cmc` on the same collector stream:

```mermaid
sequenceDiagram
    autonumber
    participant DoctorApp
    participant PlatformA as Platform A
    participant PlatformB as Platform B
    participant PatientApp

    DoctorApp->>PlatformA: events.create consent/scope-request-cmc
    Note over PlatformA: content shape<br/>checked at write
    PlatformA-->>DoctorApp: trigger status='delivered'
    PlatformA->>PlatformB: deliver to :_cmc:apps:patient:incoming:collectors:doctor--example-com
    PlatformB-->>PatientApp: socket.io push (proposal)
    PatientApp->>PlatformB: events.create consent/scope-update-cmc<br/>(accept: true)
    Note over PlatformB: permission-chain rules checked,<br/>then accesses.update<br/>composite-id bumps
    PlatformB->>PlatformA: deliver to :_cmc:apps:my-app:study-A:collectors:alice--pryv-me
    PlatformA-->>DoctorApp: socket.io push (acceptance + accessUpdated)
```

```js
await doctorConnection.api([
  { method: 'events.create', params: {
      streamIds: [':_cmc:apps:my-app:study-A:collectors:alice--pryv-me'],
      type: 'consent/scope-request-cmc',
      content: {
        newPermissions: [
          { streamId: 'fertility', level: 'read' },
          { streamId: 'symptom',   level: 'read' },
          { streamId: 'nutrition', level: 'read' }    // new
        ],
        message: { en: 'I would also like to see your nutrition log for context.' }
      }
  }}
]);
```

Doctor's plugin:

1. Checks the content's shape when the event is written: `newPermissions` must be a valid permission array (`expires` a number, `message` localizable text), else the write is refused with `cmc-invalid-event-content`. It does **not** check whether Alice's account can grant those permissions: the provider's core cannot see Alice's streams nor her accesses.
2. Resolves the access pair from the collector stream id. The collector's back-channel access points at Alice's data-grant.
3. Delivers `consent/scope-request-cmc` to Alice's `:_cmc:apps:patient:incoming:collectors:doctor--example-com` via Alice's data-grant apiEndpoint.
4. Updates the trigger with `status: 'completed'` once delivered, and stamps `content.remoteEventId`: the id the request got on Alice's account. **That id, not the trigger's own id, is what the user side answers** (it is what to pass to a hand-off such as `/cmc-scope-update`).

Jane's app sees the request via socket.io on `:_cmc:apps:patient:incoming:collectors:doctor--example-com` and prompts: "Provider A would like to also access: nutrition. [Accept] [Refuse]".

## 3c: User accepts the scope change

```js
await patientConnection.api([
  { method: 'events.create', params: {
      streamIds: [':_cmc:apps:patient:incoming:collectors:doctor--example-com'],
      type: 'consent/scope-update-cmc',
      content: {
        scopeRequestEventId: '<id of the request as it arrived on your collectors stream>',
        accept: true
      }
  }}
]);
```

The answer must be written on the same collectors stream the request arrived on.

Jane's plugin:

1. Reads the `consent/scope-request-cmc` named by `scopeRequestEventId` and binds it: it must have been written by the collector's grant on this account, the grant serving that same collectors stream. The permission set and the grant to change both come from that request, never from the answer.
2. Checks the permission chain, here and not on the collector's core: the access writing the answer must be allowed to update the grant and to grant the proposed permissions (`cmc-insufficient-permissions` otherwise; an answer is written with the personal token, which holds both), and the account-stream rules of `accesses.update` must hold (`cmc-offer-invalid-permissions` otherwise).
3. Updates the data-grant with the request's `newPermissions` (the plugin-owned `:_cmc:*` permissions are kept), and records on the request `status: 'accepted'` and `responseEventId`.
4. Stamps the trigger with `accessId`, `accessRef` (the grant's current id), `newPermissions` (the set now in force) and `applied: true`, then delivers `consent/scope-update-cmc` with that content to the provider's collectors stream.
5. Updates the trigger with `status: 'completed'`. **`completed` means the grant changed.** If delivery fails after the change, the trigger reads `status: 'failed'` with `applied: true`; a transient delivery failure is retried, and a retry only delivers again (the grant is not written a second time). The accesses the provider made through the grant (a group member's access among them) are narrowed with it, as new versions, and deleted when nothing is left; one that could not be narrowed fails the trigger with `cmc-scope-update-narrowing-incomplete` (not applied, retried). A grant widened again later does not give a deleted access back. The provider's core is not told of these accesses one by one: the group's core learns that a member access is gone at its next ask or sweep.

The answer fails (trigger `status: 'failed'`, nothing changed) with one of: `cmc-scope-request-not-found` (no such request on this account, typically a collector-side id), `cmc-scope-request-not-from-peer`, `cmc-scope-request-stream-mismatch`, `cmc-scope-request-expired`, `cmc-scope-request-already-answered`, `cmc-scope-request-invalid`, `cmc-scope-update-nothing-to-apply` (e.g. `accept` missing), `cmc-insufficient-permissions`, `cmc-offer-invalid-permissions` (step 2). The provider learns of such a failure only from the absence of an answer: nothing is delivered back.

**To refuse**: `accept: false`. The request is bound the same way, nothing is applied, the request is recorded `refused`, the trigger completes with `applied: false`, and the provider gets the negative response on the same collector stream.

`consent/scope-update-cmc` events can also be **user-initiated** without responding to a collector's request, see Walkthrough 4.

---

# Walkthrough 4: User-initiated scope change via `accesses.update`

A user may decide on their own to widen or narrow a collector's access, without the collector asking. They don't need to write a CMC trigger event for this: the **standard Pryv `accesses.update` API** is the surface they use, and the plugin's post-hook on `accesses.update` automatically notifies the collector via the system channel.

```mermaid
sequenceDiagram
    autonumber
    participant PatientApp
    participant PlatformB as Platform B
    participant PlatformA as Platform A
    participant DoctorApp

    PatientApp->>PlatformB: accesses.update<br/>(new permissions)
    Note over PlatformB: post-hook detects<br/>clientData.cmc.role: 'counterparty'
    PlatformB->>PlatformA: deliver consent/scope-update-cmc<br/>(source: 'post-hook')
    PlatformA-->>DoctorApp: socket.io push<br/>:_cmc:apps:my-app:study-A:collectors:alice--pryv-me<br/>+ accessUpdated locally
```

## Step 1: User updates the access through the standard Pryv API

Jane decides to also share her sleep data with Provider A's example study, without waiting for the provider to ask. Her app (or even the Pryv admin UI, any client holding manage rights) calls `accesses.update` against the data-grant access:

```js
await patientConnection.api([
  { method: 'accesses.update', params: {
      id: 'abc123:1',                        // current composite-id of the data-grant
      update: {
        permissions: [
          { streamId: 'fertility', level: 'read' },
          { streamId: 'symptom',   level: 'read' },
          { streamId: 'nutrition', level: 'read' },
          { streamId: 'sleep',     level: 'read' }   // new, user-added
        ]
      }
  }}
]);
// Returns updated access with composite-id 'abc123:2'.
```

This is plain `accesses.update`. The user's app didn't touch any `cmc/*` event types.

## Step 2: Plugin's post-hook detects a counterparty access + auto-notifies

The plugin runs a post-hook on every successful `accesses.update`. When the updated access carries `clientData.cmc.role: 'counterparty'`, the post-hook:

1. Reads the stored counterparty `apiEndpoint` and collector-stream-id from `clientData.cmc` on the access.
2. Reads the new permissions from the freshly-updated access.
3. Writes (in-process, on behalf of the user) a `consent/scope-update-cmc` event to Alice's own `:_cmc:apps:patient:incoming:collectors:doctor--example-com` stream; this becomes the user-side audit record.
4. Delivers `consent/scope-update-cmc` (`source: 'user-initiated'`) to Provider A's `:_cmc:apps:my-app:study-A:collectors:alice--pryv-me` via the stored back-channel apiEndpoint.

Provider A's plugin, on receipt:

1. Emits `accessUpdated` socket event locally so the provider's app sees the new composite-id and refreshed permissions.
2. The event lands in the provider's `:_cmc:apps:my-app:study-A:collectors:alice--pryv-me` stream alongside any prior scope-request / alert history.

The doctor's app, monitoring its app-scope `:_cmc:apps:my-app` (recursive), sees the user-initiated change land:

```js
const monitor = new pryv.Monitor(connection, { streams: [':_cmc:apps:my-app'] });
monitor.on('event', (event) => {
  if (event.type === 'consent/scope-update-cmc') {
    // event.content.from           = { username: 'alice', host: 'pryv.me' }
    // event.content.source         = 'user-initiated'  (vs 'response-to-request')
    // event.content.newPermissions = [..., { streamId: 'sleep', level: 'read' }]
    // event.content.newAccessId    = 'abc123:2'
  }
});
await monitor.start();
```

## Double-fire suppression

When the CMC trigger handler itself calls `accesses.update` (the Walkthrough 3c path, accepting a scope-request), the post-hook **must not** fire a second notification. The plugin marks the trigger-handler's `accesses.update` call so the post-hook skips it; the trigger handler is responsible for its own outbound delivery.

End result: a user-initiated change goes through the post-hook (one notification); a response-to-request change goes through Walkthrough 3c's handler (one notification). The collector's app never sees a duplicate.

## Why this matters

The `accesses.update` post-hook means **every** scope change on a CMC counterparty access surfaces on the collector-relationship's system channel, whether the user typed in the Pryv admin UI, wrote a `consent/scope-update-cmc` trigger directly, or accepted a `consent/scope-request-cmc`. The collector's app has one place to watch for "what's the current permission set on Alice's data-grant?" and it stays accurate through any user-side change path.

---

# Federation across platforms

The walkthroughs above work **identically** whether the parties are on:

- **The same core of the same platform.** Plugin's outbound delivery is an in-process write (no HTTPS round-trip).
- **Different cores of the same platform.** Plugin's outbound delivery is an HTTPS call to the sibling core, same standard path as cross-platform. No dedicated cross-core auth lane, the access token in the apiEndpoint is the auth.
- **Independent platforms run by different operators.** Plugin's outbound delivery is an HTTPS call to whatever host the counterparty's apiEndpoint points at. No federation auth, the apiEndpoint already carries an access token granted at acceptance.

**There is no platform-to-platform protocol.** The bidirectional access pair created at acceptance IS the federation. Every subsequent action is a single trigger on the actor's platform; the actor's plugin uses the stored counterparty apiEndpoint to deliver to the other side; the receiving plugin processes locally.

**Topology variation** (`dnsLess: true` vs `false`) is invisible because all addressing is through `apiEndpoint` URLs.

## Who the counterparty is: identity bound to its endpoint

A party names itself (`user@host`) in the offer and in the accept's `from`. Each core takes that name only when the endpoint the traffic uses (the invite link on the accepter's side, the granted `apiEndpoint` on the requester's side, the back-channel endpoint later) is exactly the one the named host's platform gives that user: its `api` URL template with `{username}` replaced, compared on scheme, host, port and path. The template is this core's own `service.api` for its own identity host; a `cmc.trustedPeers` pin; or, for any other host, the `api` the host publishes at `https://<host>/reg/service/info`, else `https://reg.<host>/service/info`, which must sit on that host (path-style) or be `{username}.<host>`. So the `from` your app shows (on the accept trigger, on the inbox mirror) is an identity the core checked, not a value a peer wrote. On the requester's side the core also reads `access-info` with the granted token before it records the relationship: the grant must be the one the accepter's core minted for this account (`cmc-incoming-accept-grant-mismatch` otherwise), so a grant the named account gave someone else cannot be passed off as one given to you.

**For platform operators:** a stock core answers both well-known URLs. A platform behind a reverse proxy with a path prefix, or whose identity host is not the host of its `api` template, or whose service information other cores cannot reach, is refused by verifying cores (`cmc-counterparty-unverified`, or `cmc-counterparty-verification-unavailable` while unreachable) until they pin it in `cmc.trustedPeers` (`[{ host, api }]`). There is no switch that turns the check off. Relationships recorded before a core ran this check are not re-verified: `node bin/admin.js cmc audit-peers` (read-only, on each core) lists those whose counterparty does not verify.

**Closed deployments:** `cmc.allowedPeerHosts` (default `null`: no restriction) limits exchanges to this platform and the listed identity hosts (`[]`: this platform only). Your app then sees `cmc-peer-host-not-allowed` as the failure of an accept, refuse, chat or system trigger toward another platform (`failure.detail = { host, stage }`, permanent), and an account of another platform gets `403` with that id when it accepts an invite of yours or writes to you, through its own access or one it made with it. Revoking always works; the revoke that arrives from such an account has no `reason`.

## The one limitation: directed invites are not routed

If the provider writes `consent/request-cmc` with `to: 'alice@example.com'`:

- The plugin mints the capability access (local action) and records `to`, but delivers nothing to Alice's `:_cmc:inbox`: no access pair exists yet, so the plugin has no apiEndpoint to deliver to.
- The capability URL is still minted. Hand-off via email/QR/operator-specific channel is required.

**This holds on the same platform too.** No in-process delivery of a directed invite into a local recipient's inbox exists; `to` is the requester's own bookkeeping.

When the future OAuth2 / app-accounts work ships signed inter-platform notifications + `/.well-known/cmc-invite-webhook`, this gets resolved as a follow-on.

---

# Reference: Event types

**Where to write each `cmc/*` action trigger**, the plugin dispatches on event type AND target stream:

| Event family | Trigger location | Delivery location on counterparty |
|---|---|---|
| **Lifecycle** (`consent/request-cmc`, `consent/accept-cmc`, `consent/refuse-cmc`, `consent/revoke-cmc`) | Any user-managed `:_cmc:apps:*` stream you've created (e.g. `:_cmc:apps:my-app:study-A`). | Counterparty's `:_cmc:inbox`. |
| **Chat** (`message/chat-cmc`) | Your own `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>` (plugin auto-creates at acceptance when `features.chat` is true, nested under whichever app-scope stream the original request/accept was written to). | Counterparty's matching `:_cmc:apps:<their-app>:[<their-path>:]chats:<your-slug>`. |
| **System** (`notification/alert-cmc`, `notification/ack-cmc`, `consent/scope-request-cmc`, `consent/scope-update-cmc`) | Your own `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` (same nesting as chat). | Counterparty's matching `:_cmc:apps:<their-app>:[<their-path>:]collectors:<your-slug>`. |

**Triggers** (events you write to your own streams):
- `content.from` is absent, you're the actor.
- Plugin updates `content.status` as it orchestrates (`'pending'` → `'delivered'` → `'completed'`, or `'failed'`).

**Incoming** (events delivered to the corresponding anchored stream by counterparty plugins):
- `content.from = { username, host }` is written by the sending core (never by its app) and the arrival is bound to the access it was written with, so it identifies the account that holds that access on yours: an app of the sender cannot forge it. What a group's core asserts about one of its members (`member: { username, host }` on a member access, a sweep record) is that core's claim, checked by the member's own core when the membership was requested, not by yours.

## Family 1: Requests (anchored at `:_cmc:inbox` on the delivery side)

### `consent/request-cmc`

```ts
// App writes (trigger content)
{
  to: string | null,                          // null = open invite, capability-URL only
  capabilityRequested?: boolean,
  request: {
    title:       LocalizableText,
    description: LocalizableText,
    consent:     LocalizableText,
    // Permission[] plus the optional consent-layer annotations
    // `mandatory?: boolean` and `optIn?: boolean` per entry. Together
    // they express three words for what an entry means to the user:
    //   mandatory  `mandatory: true`  must be granted on accept; the
    //                                 consent UI locks it
    //   opt-out    neither flag       optional, shown pre-selected
    //                                 (what every entry does today)
    //   opt-in     `optIn: true`      optional, shown NOT pre-selected
    // `optIn` is display-only: it changes how the screen opens, never
    // what may be granted, so it is never read by the accept check.
    // Setting both on one entry is rejected. Both annotations are
    // stripped before the data-grant access is minted.
    permissions: Array<Permission & { mandatory?: boolean, optIn?: boolean }>,
    // Default false → the accept is ALL OR NOTHING (the user may only
    // grant the whole set or refuse). true → the accepter may grant a
    // subset via `consent/accept-cmc.grantedPermissions` (mandatory
    // entries still required).
    allowUserChoice?: boolean,
    // true: the accept is refused while the accepting account's primary
    // email address is not proved (see "Requiring a verified email").
    // Default false.
    requireVerifiedEmail?: boolean,
    features?:   { chat?: boolean, systemMessaging?: boolean },  // each defaults to true
    expiresAt?:  number | null,  // null: no expiry (open-link only)
    // true: the writer asks to JOIN the accepting account as a member of a
    // group account (see "Reference: Group accounts"). Restricts
    // `permissions` and `accessType`, forces allowUserChoice / features.chat.
    membership?: boolean,
    customData?: object
  },
  // At most: displayName, appId and username 200 characters, appUrl 2048,
  // host 253, any other string 1000; 8 KB in all.
  requesterMeta?: { displayName, appId?, appUrl? }
}

// Plugin stamps after orchestration
{
  // ... above ...
  capabilityUrl?: string,
  capabilityExpiresAt?: number | null,
  capabilityAccessId?: string,
  status: 'pending' | 'delivered' | 'completed' | 'failed',
  failure?: { reason, detail? }
}
```

#### Requiring a verified email

With `request.requireVerifiedEmail: true` the accept works only while the primary email address of the accepting account is proved (the person followed the mailed link or gave the mailed code, or the operator vouched for it; an address merely typed at registration is not proved).

- **What the offer must ask:** `{ streamId: ':system:email', level: 'read' }`, with `mandatory: true` when `allowUserChoice` is set. A membership offer cannot carry the requirement. A violation is refused at write (`cmc-invalid-event-content`) and, for an offer written on an older core, at accept (`cmc-offer-invalid-permissions`).
- **Set it when the invite is created.** The link carries a copy of the offer made then; updating the request event does not change it.
- **Who enforces it:** the core of the accepting account, when the grant is made. Not proved: the accept trigger ends `failed` with reason `cmc-verified-email-required` and no detail, nothing is granted, and the core sends nothing to the requester. It is not retried, and the link stays usable: a new accept works once the address is proved. A core that enforces it advertises `features.cmcRequireVerifiedEmail: true` in its service info; an older one stores the field and ignores it.
- **Whose address:** the account the accept is written on. A delegate accepting for an account it manages needs that account's own address proved, not theirs.
- **It is not a guarantee to you as the requester, even on a platform with the flag.** The condition is enforced on the accepter's side: it stops ordinary clients and guides the person, but a person determined to can answer the link with a grant they made by hand. What you act on is what the grant reads, each time you use the address: `GET /events?streams=[":system:email"]&types[]=email/string&types[]=verification/email`. The accepting core derives `verification/email` when it is read, so a grant given without a proved address reads `verified: false` (and a core too old to have the event returns none: treat it as not verified). The accept event records nothing about the proof.
- **It is a condition of the accept, not of the relationship.** A later change of address, a scope update and a consent already given are not checked; read `verification/email` when you use the address.
- **OAuth consents:** the first authorization on such an offer is checked the same way and answers `400 invalid_grant` when the address is not proved; a re-authorization on an existing grant is not checked.

### `consent/accept-cmc`

```ts
// App writes (minimal)
{
  capabilityUrl: string,                      // received out-of-band
  features?:     { chat?: boolean, systemMessaging?: boolean },
                                              // may only narrow the offer's; the stored value
                                              // is the server-resolved one (offer AND accept)
  extra?:        { chat?: boolean, systemMessaging?: boolean },
  accessName?:   string                       // optional override; plugin derives a default.
                                              // If the name is already taken by another access,
                                              // the plugin uniquifies it with a deterministic
                                              // per-accept suffix: `<name> (<8 chars of event id>)`.
}

// Plugin updates content as orchestration runs
{
  // ... above ...
  status: 'pending' | 'completed' | 'failed',
  dataGrantAccessId?: string,                 // composite-id of the data-grant the plugin created locally
  failure?: { reason, detail? },
  // Server-owned, once the consent ended (first writer wins, never erased):
  withdrawal?: {
    at: number,                               // seconds
    by: 'accesses.delete'                     // the grant was deleted through the API
      | 'revoke-cmc'                          // the person wrote a consent/revoke-cmc (revokeEventId)
      | 'peer-revoke'                         // the requester withdrew (revokeEventId: the inbox arrival)
      | 'replaced'                            // the person accepted again for the same requester and scope:
                                              // the newer grant ended this one (replacedBy)
      | 'delegation-detach',                  // a delegate's grant dropped at detach (relId)
    accessId?: string,
    revokeEventId?: string,
    replacedBy?: { acceptEventId: string | null, accessId: string },
    relId?: string
  }
}

// Server-stamped when the accept is written with a delegate token (account
// delegation); absent when the account owner accepts. Never taken from the app.
{
  approvedBy?: { delegate: { username: string, hostSlug?: string }, relId: string }
}

// What lands in the requester's :_cmc:inbox (delivered by the recipient's plugin)
{
  from: { username, host },
  requestEventId: string,
  grantedAccess: { apiEndpoint: string }
}
```

Everything else (permissions on the data-grant, the back-channel apiEndpoint storage, the access naming default) is plugin-derived from the offer.

### `consent/refuse-cmc`


```ts
// App writes
{
  capabilityUrl: string,
  reason?: LocalizableText
}

// On the requester's :_cmc:inbox
{
  from: { username, host },
  requestEventId: string,
  reason?: LocalizableText
}
```

### `consent/revoke-cmc`


```ts
// App writes
{
  accessId: string,                           // id of the local access (data-grant for recipient; back-channel for requester),
                                              // as accesses.get returns it, or without its serial
  reason?:  LocalizableText
}

// On the counterparty's :_cmc:inbox
{
  from: { username, host },
  reason?: LocalizableText
}
```

## Family 2: Chat (anchored at `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>`)

Sent and received chat events live in the same per-counterparty stream on each side, nested under whichever app-scope stream the trigger was written to. The stream id encodes both the app-scope and the counterparty; no per-event `counterpartyAccessId` is needed.

### `message/chat-cmc`

```ts
// App writes to its own :_cmc:apps:my-app:chats:<counterparty-slug> stream
// (or a deeper per-request scope, e.g. :_cmc:apps:my-app:study-A:chats:<counterparty-slug>)
{
  content: string                              // markdown, ≤ 10 KB
}

// On counterparty's matching :_cmc:apps:<their-app>:chats:<your-slug> stream
// (server-stamped on delivery)
{
  from: { username, host },
  content: string,
  sentBy?: { username, host }                  // set by the platform: the group member who wrote a reply relayed as the group,
         | { pseudonym }                       //   or that member's pseudonym within the group (the group's setting);
}                                              //   absent when the group discloses nothing
```

A counterparty access (the peer's token on your account) may update, trash or delete a chat or system message, or change its attachments, only when it wrote it (its `createdBy`); otherwise `403` with `error.data.id: 'cmc-counterparty-not-author'`. Your own messages and the copies of a group's member replies cannot be changed by the peer.

`sentBy` is server-owned: a client value is dropped on create and the stored one kept on update (see [Replying to a patient](#replying-to-a-patient)). Always show `from`, and `sentBy` under it as a statement of `from`'s core ("<from>, written by <sentBy>"), never as the author on its own. Do not assume `sentBy.username`: a `{ pseudonym }` (`mp_` and 22 base64url characters) is never an account; show it as "a team member", with a short tag from it if members must be told apart.

## Family 3: System messages, incl. scope-update (anchored at `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>`)

The four system event types share one stream per collector-relationship, nested under whichever app-scope stream the trigger was written to. The stream id encodes both the app-scope and the counterparty, so no per-event `counterpartyAccessId` is needed.

### `notification/alert-cmc`

```ts
// App writes to its own :_cmc:apps:my-app:collectors:<counterparty-slug> stream
// (or a deeper per-request scope)
{
  level: 'info' | 'warning' | 'critical',
  title: LocalizableText,
  body:  LocalizableText,
  ackRequired?: boolean,
  ackId?:       string
}

// On counterparty's matching :_cmc:apps:<their-app>:collectors:<your-slug> stream
{
  from: { username, host },
  level: 'info' | 'warning' | 'critical',
  title: LocalizableText,
  body:  LocalizableText,
  ackRequired?: boolean,
  ackId?:       string
}
```

### `notification/ack-cmc`

```ts
// App writes
{
  alertEventId: string,    // the Pryv event-row id of the alert being acked (server-stamped at events.create)
  ackId: string            // the application-defined logical id the alert author set on `notification/alert-cmc.content.ackId`
}

// On counterparty's matching :_cmc:apps:<their-app>:collectors:<your-slug> stream
{
  from: { username, host },
  alertEventId: string,
  ackId: string
}
```

**Why both?** `alertEventId` is the concrete event-row pointer
(unique per Pryv event, server-stamped). `ackId` is the author-chosen
logical id from `notification/alert-cmc.content.ackId`; it lets the
alert author treat retried-as-same-logical alerts as one (e.g.
`'med-reminder-2026-05-15-08:00'` on both copies if the doctor's
client retries after a network hiccup), and group acks by campaign
on the author dashboard. The schema requires both because the
plugin doesn't keep a mapping (event-id → ackId) on the author
side; the patient's ack carries both so the author's app can
correlate by whichever id it indexed on.

### `consent/scope-request-cmc`

The collector → user proposal to widen/narrow/change scope on the data-grant access. The collector's core checks only its shape when it is written (`cmc-invalid-event-content`); the permission-chain rules are enforced on the user's core when the user accepts it (see 3c).

```ts
// App writes (collector side)
{
  newPermissions: Permission[],
  expires?: number,
  message?: LocalizableText
}

// On user's matching :_cmc:apps:<their-app>:collectors:<counterparty-slug> stream
{
  from: { username, host },
  accessId: string,                            // composite-id of the data-grant on user's account
  newPermissions: Permission[],
  previousPermissions: Permission[],
  expires?: number,
  message?: LocalizableText
}
```

### `consent/scope-update-cmc`

The user-side scope change. Triggered three ways: (1) user writes a `consent/scope-update-cmc` in response to a `consent/scope-request-cmc`, (2) user writes one self-initiated (no preceding request), or (3) the `accesses.update` post-hook auto-fires it when the user changes scope through the standard Pryv API (see Walkthrough 4).

```ts
// App writes (when responding to a request OR self-initiated)
{
  scopeRequestEventId?: string,                // present when responding to a system-scope-request-v1
  accept?:              boolean,               // present when responding to a system-scope-request-v1
  newPermissions?:      Permission[]           // present for self-initiated changes
}

// On collector's matching :_cmc:apps:<their-app>:collectors:<user-slug> stream
// (also written locally on user's matching stream)
{
  from:           { username, host },
  source:         'response-to-request' | 'user-initiated' | 'post-hook',
  accept?:        boolean,                     // when source='response-to-request'
  newAccessId?:   string,                      // composite-id after the update (if accept!==false)
  newPermissions: Permission[],
  previousPermissions: Permission[],
  refusalDetails?: { offendingChildren?, reason? }
}
```

A scope update that changes the grant versions it as `accesses.update` does: the grant's id becomes `<base>:<serial + 1>`, the version before is kept in its history (`accesses.getOne` with `includeHistory`), `modifiedBy` is the access that wrote the trigger. Read the grant again before the next `accesses.update` or scope update naming a serial. The trigger's `accessId` stays the base id; `accessRef` is the grant's current id, usable in `accesses.update`. The accesses the counterparty made through the grant are narrowed with it.

`source` tells the collector's app whether the change came from accepting their proposal, from a user-initiated CMC trigger, or from a raw `accesses.update` call (post-hook).

**`newPermissions` is the user-facing permission set only.** The plugin auto-merges the CMC-internal machinery permissions (`:_cmc:inbox`, the per-peer `:_cmc:apps:*:chats:<slug>` and `collectors:<slug>` streams) back from the access's current permissions before applying the update. You don't need to include them; if you do, your `:_cmc:*` entries are filtered out and the access's existing machinery survives (the plugin owns these, they're how chat / system delivery keeps working). Forgetting them used to silently break the back-channel; this auto-merge is what now prevents that.

## State as trigger-event content

There's no separate `:_cmc:state` stream in v1. Every action's state lives on the trigger event you wrote, in `content.status` + related fields. The plugin updates these fields as orchestration progresses.

Common content fields the plugin adds/updates on triggers:

```ts
{
  status: 'pending' | 'delivered' | 'completed' | 'failed',
  dataGrantAccessId?:    string,                 // for consent/accept-cmc
  backChannelAccessId?:  string,                 // for consent/accept-cmc
  newAccessId?:          string,                 // for consent/scope-update-cmc
  // On 'failed':
  failure?: { reason: string, detail?: string }
}
```

A `consent/request-cmc` trigger is not dispatched like the others: its `status` reports the invite's outcome, written by the requester's core.

```ts
{
  status: 'pending' | 'delivered'                   // still open
        | 'accepted' | 'refused' | 'revoked'        // single-use
        | 'invalidated',                            // open-link closed; single-use withdrawn before any accept
  acceptedBy?:          { username, host },  acceptedAt?: number,  backChannelAccessId?: string,
  refusedBy?:           { username, host },  refusedAt?:  number,  reason?: object,
  revokedAt?:           number,
  replacedBy?:          { inviteEventId: string | null },   // with 'revoked': a later invite replaced it
  invalidatedAt?:       number,
}
```

A refusal does not consume a single-use link: the same party may still accept it, and the request then moves from `refused` to `accepted`. The requester withdraws a single-use link nobody accepted yet (`pending`, `delivered` or `refused`) with `consent/invalidate-link-cmc`: the request moves to `invalidated` and a later accept fails with `cmc-capability-invalidated`; an accepted one is a relationship, ended with `consent/revoke-cmc` (`revoked`). An open-link request never records one party's answer; it stays open until `invalidated`, and who joined is read from the relationship accesses (see [Inspecting accepters](#inspecting-accepters)).

Cross-scope projection (`:_cmc:state` summary) is **deferred to v2**, apps that need it can aggregate by reading from their own scope streams in v1.

---

# Reference: Slug conventions

Slugs identify a counterparty in a stream-id. They have to round-trip from `(username, host)` deterministically, be safe inside a Pryv stream-id (allowed character set), and stay unambiguous when split back into their components.

The **same `<counterparty-slug>` shape is used for both chat (`:chats:<counterparty-slug>`) and collector (`:collectors:<counterparty-slug>`) streams.** There is no separate "collector slug", the per-app scoping that used to live in the slug now lives in the stream PATH (`:_cmc:apps:<app-code>:[<path>:]...`).

## Counterparty slug

```
<counterparty-slug> := <username> '--' <host-slug>
<host-slug>         := <host with '.' replaced by '-'>
```

Examples:

| `(username, host)` | Counterparty slug |
|---|---|
| `('alice', 'example.com')` | `alice--example-com` |
| `('alice', 'pryv.me')` | `alice--pryv-me` |
| `('bob', 'my-host.example.org')` | `bob--my-host-example-org` |
| `('alice-smith', 'sub.example.com')` | `alice-smith--sub-example-com` |

**The load-bearing separator is `--`.** Usernames and host-slugs use single hyphens; the double-hyphen is reserved as the delimiter. Splitting `alice--example-com` on `--` deterministically yields `('alice', 'example-com')`, then converting `host-slug` back to `host` by replacing `-` with `.` only at the host-slug position (not in the username) requires knowing the DNS suffix structure, which is why apps should always use the helper rather than parse by hand.

## App-scope in the path, not the slug

A collector-relationship is uniquely identified by the **(app-scope path, counterparty)** pair, not by a single composite slug. The same counterparty under two different app-scopes is two distinct relationships:

| Stream id | Meaning |
|---|---|
| `:_cmc:apps:my-app:collectors:alice--pryv-me` | the relationship between this app (whole `my-app` scope) and Alice on pryv.me |
| `:_cmc:apps:my-app:study-A:collectors:alice--pryv-me` | a more granular relationship under `my-app`'s `study-A` sub-tree with the same Alice |
| `:_cmc:apps:other-app:collectors:alice--pryv-me` | a different app's relationship with the same Alice, independent |

The app's access can be scoped at `:_cmc:apps:<app-code>:*` to cover the whole app, or at `:_cmc:apps:<app-code>:<request-slug>:*` to cover one specific cross-account relationship. Either way the chat/collectors streams are picked up by simple prefix-match.

## Helpers

The standalone [`@pryv/cmc`](https://github.com/pryv/lib-js/tree/master/components/pryv-cmc#readme) sibling package ships the deterministic slug helper; apps should never roll their own:

```js
const cmc = require('@pryv/cmc');

const counterparty = cmc.counterpartySlug({ username: 'alice', host: 'pryv.me' });
// → 'alice--pryv-me'

// And the inverse:
const parsed = cmc.parseCounterpartySlug('alice--pryv-me');
// → { username: 'alice', hostSlug: 'pryv-me' }

// A name that holds `--` is escaped, and read back unescaped:
cmc.counterpartySlug({ username: 'ab--cd', host: 'pryv.me' });
// → 'ab---cd--pryv-me'
```

## Why the host is in every slug

`alice` on `example.com` and `alice` on another host are **different people**. Cross-platform federation means there's no shared user namespace; the slug must disambiguate by host so the same username on two platforms doesn't collide.

## Stability

Slugs are **stable for the lifetime of the relationship**:

- Username changes are not supported by CMC v1 (would orphan all per-counterparty streams). If the platform ever supports username changes, the plugin must rename anchored streams atomically.
- Host migrations (a platform moving from `old.example.com` to `new.example.com`) are an operator concern; out of scope for v1.
- An app changing its `<app-code>` segment in the stream PATH would also orphan all chat/collector streams under the old code; treat the app-code at the root of `:_cmc:apps:<app-code>` as immutable across a relationship's lifetime.

If any of these change in practice, the existing relationship is preserved on the old slug/path and a new `consent/request-cmc` cycle is the path forward.

---

# Reference: Capability accesses

A capability access is a regular Pryv `shared` access on the requester's account, paired with **two real per-capability streams** the plugin creates alongside it:

- **Type:** `shared`
- **Name:** `__cmc-cap-<short-id>`
- **Per-capability streams** (under the hidden `:_cmc:_internal:` parent):
  - `:_cmc:_internal:offer:<capId>`: bears exactly one event (the request), plugin-pre-populated.
  - `:_cmc:_internal:responses:<capId>`: empty at mint, accepts one accept/refuse during the capability's life.
- **Permissions:**
  - `read` on `:_cmc:_internal:offer:<capId>`
  - `create-only` on `:_cmc:_internal:responses:<capId>`
- **`clientData.cmc`:** `{ kind: 'capability', requestEventId, capabilityId: '<capId>', capability: { mode, state, stateChangedAt }, singleUse: <bool> }` (a `capability.acceptedBy` array left by older releases is ignored)
- **Expiry:** 7 days default (code constant, not operator-configurable); requester sets `content.request.expiresAt` per invite: [60 s, 30 d] for single-use, at least 60 s with no upper bound for open-link, or `null` (open-link only) for no expiry.
- **Lifecycle:** single-use flips `clientData.cmc.capability.state` to `consumed` on the first accept, or to `invalidated` when the requester withdraws it first (`consent/invalidate-link-cmc`); open-link stays `open` until `invalidated`. The access and its two streams are kept (not garbage-collected) so re-clicks get typed errors; `gcCapability` is available for operator-driven cleanup only. The requester's core answers a delivered accept once it handled it (within 5 s), so when the accepter's trigger reads `completed` the link normally already reads `consumed`; with a requester core of an earlier release, or a handling slower than that, `consumed` can follow by a moment: a client that reads the link right after its accept should poll briefly.
- **Listing:** returned by `accesses.get` like any access; select with `clientData.cmc.kind === 'capability'`. The per-capability streams are plugin-managed and not enumerated by regular `streams.get`.

The access's `apiEndpoint` is the capability URL. The recipient's plugin opens it as a standard `pryv.Connection(url)` during accept orchestration.

## Reading the offer for the consent UI

```js
const cap = new pryv.Connection(capabilityUrl);
const [{ events }] = await cap.api([
  { method: 'events.get', params: { types: ['consent/request-cmc'], limit: 1 } }
]);
```

The patient's app calls `events.get` without a stream filter: the capability access reads one stream, its own offer stream, which holds exactly one event. Do not name the stream: `:_cmc:_internal` and everything below it is a hidden region, and an `events.get` that names one of its streams answers as if the stream had not been named (no event); `events.getOne` of the offer event answers `unknown-resource`.

## Re-issuing

```js
await connection.api([
  { method: 'events.update', params: {
      id: '<requestEventId>',
      update: { content: { capabilityRequested: true } }
  }}
]);
```

Plugin mints a new capability; old one stays deleted.

---

# Reference: Open-link capability

A capability minted with `mode: 'open-link'` accepts **multiple counterparties** until the requester explicitly invalidates the link. Use this for a doctor publishing a multi-patient study invite, an operator distributing a single QR code to a population, or any "many recipients, one URL" workflow.

Single-use mode (the default) auto-consumes on the first accept and rejects all subsequent re-clicks with `cmc-capability-consumed`. Open-link mode does NOT auto-consume: each accept runs the relationship handshake (data-grant + back-channel) exactly as in single-use mode, and the back-channel access it mints on the requester side is the record of that join.

## When to use `mode: 'open-link'`

| Use case | Mode |
|---|---|
| One specific patient accepting one specific doctor's invite | `single-use` (default) |
| One doctor publishing a study invite to a population | `open-link` |
| Operator alert subscription self-service via QR code | `open-link` |
| Per-patient e-prescribed referral | `single-use` |

## Minting an open-link capability

```js
await connection.api([{
  method: 'events.create',
  params: {
    streamIds: [':_cmc:apps:my-app:study-2026'],
    type: 'consent/request-cmc',
    content: {
      to: null,
      capabilityRequested: true,
      capability: { mode: 'open-link' },
      request: {
        title: { en: 'Study 2026 invitation' },
        description: { en: '...' },
        consent: { en: '...' },
        permissions: [{ streamId: 'symptoms', level: 'read' }]
      },
      requesterMeta: { displayName: 'Provider A', appId: 'my-app' }
    }
  }
}]);
```

The trigger gets `content.capabilityUrl` exactly as in single-use mode; that URL is your multi-patient distribution payload.

## Multi-accept semantics

Each patient who opens the capability URL and writes `consent/accept-cmc` triggers the standard handshake (data-grant on the patient's side, back-channel on the doctor's side). Each back-channel access carries the capability's id (`clientData.cmc.capabilityId`), so the doctor's joined patients are exactly those accesses (see [Inspecting accepters](#inspecting-accepters)). Accepts do not write to the capability access or to the request event, so concurrent accepts cannot lose one another.

The capability access `state` stays `'open'` across all accepts.

Each accept on the requester side still reads the account's access list (to refuse a same-patient re-click), so its cost grows with the number of accesses on the doctor's account.

## Same-patient re-click

If a `{ username, host }` that still holds a relationship through this link tries to accept again via the same capability URL, the responses-stream write-hook finds that relationship access and rejects with:

```
error.id: 'cmc-capability-already-accepted-by-you'
error.data: { acceptedAt: <unix-seconds> }   // creation time of the existing relationship access
```

On the accepter's side, the `consent/accept-cmc` (or `consent/refuse-cmc`) trigger fails with `failure.reason: 'cmc-capability-already-accepted-by-you'`; `failure.detail` carries the peer's response body. The same applies to `cmc-capability-consumed` and `cmc-capability-invalidated`. These reasons are not retried.

Match is case-insensitive on `username` and uses the same host-slugification rule as `counterpartySlug` (so `Alice` at `PRYV.me` matches an existing `alice` at `pryv.me`). Patient-side UX: show "you already accepted this invite, you don't need to act again." NO new back-channel access is minted; the doctor's account is not touched. A patient whose relationship was revoked (by either side) has no such access any more and can join again through the same link.

## Invalidation (requester-side)

To stop accepting NEW patients via an open-link, the doctor writes:

```js
await connection.api([{
  method: 'events.create',
  params: {
    streamIds: [':_cmc:apps:my-app:study-2026'],
    type: 'consent/invalidate-link-cmc',
    content: {
      capabilityId: '<the-capability-id-from-the-original-request-event>',
      reason: { en: 'Recruitment closed' } // optional, advisory only; a localized text
    }
  }
}]);
```

The plugin flips `clientData.cmc.capability.state` from `'open'` to `'invalidated'`. The next attempted accept via the same capability URL fails at the write-hook with `cmc-capability-invalidated`.

Invalidate is **idempotent** (calling it on an already-invalidated capability is a no-op success). It also **withdraws a single-use invite nobody accepted yet** (a link sent to the wrong person): the capability flips to `invalidated`, the request trigger to `invalidated`, and the patient's later accept fails with `cmc-capability-invalidated`. The app that created the invite can do this with its own token (the capability access is created by the server, so the app can neither list nor delete it); the invalidate must be written on the invite's stream or an ancestor of it. On a consumed single-use capability (already accepted) it is a no-op success: that relationship is ended with `consent/revoke-cmc`. The capability access is kept, with its permissions, so the typed error can be answered; the offer text therefore stays readable through the capability link until it expires, so set a short `expiresAt` on an invite whose contents are sensitive. A withdrawal that races an accept wins: the accept is refused with `cmc-capability-invalidated` and no relationship is left.

## What invalidate does NOT do

Invalidate touches only the capability access. **Already-established data-grant + back-channel relationships** minted from this capability are untouched: alice, bob, and carol from the example above continue to have full bi-directional chat / system / scope-update channels with the doctor. The doctor only stops accepting NEW patients via the link.

For per-relationship teardown, "I want to terminate my relationship with alice specifically", use the standard `consent/revoke-cmc` event written to the relevant `:chats:alice--pryv-me` or `:collectors:alice--pryv-me` stream.

| To... | Write |
|---|---|
| Stop accepting NEW patients via this link, or withdraw a single-use invite nobody accepted yet | `consent/invalidate-link-cmc` (capabilityId), written on the invite's stream or an ancestor of it (elsewhere: `cmc-invalidate-link-scope-mismatch`, the link stays open) |
| Terminate ONE existing relationship | `consent/revoke-cmc` (anchored on the per-counterparty stream) |
| Terminate ALL relationships from this link | Loop `consent/revoke-cmc` per counterparty (no batch primitive in v1) |

## Inspecting accepters

The doctor's dashboard can enumerate the patients currently joined through a capability, from the same `accesses.get` result:

```js
const accepters = accesses
  .filter((a) => a.clientData?.cmc?.role === 'counterparty' &&
                 a.clientData.cmc.capabilityId === 'cap-xyz')
  .map((a) => ({ ...a.clientData.cmc.counterparty, acceptedAt: a.created, backChannelAccessId: a.id }));
```

Combined with the capability `state` (`'open'` / `'invalidated'`), this gives a one-round-trip view of the open-link lifecycle. `@pryv/cmc` wraps it as `listInviteAccepters`.

## The relationship record: `consent/relationship-cmc`

The requester's core also keeps one `consent/relationship-cmc` event per accepted relationship, on the scope stream the invite was published on, for single-use and open-link invites alike (and on the member's account for a membership, with `membership: true`). It is readable with `events.get` by any access that reads that stream (`types: ['consent/relationship-cmc']`), which makes it the roster of an open link for a token that cannot list accesses, such as a group member's membership.

| Field | Type | Meaning |
|---|---|---|
| `counterparty` | `{ username, host }` | Who accepted (the host as stored, not a slug). |
| `scopeStreamId` | string | The relationship's scope, the event's stream. |
| `appCode` | string | The app scope. |
| `inviteEventId` | string or null | The `consent/request-cmc` the latest accept answered. |
| `mode` | `'single-use'`, `'open-link'` or null | The invite's mode; null when the accept came without a capability. |
| `membership` | boolean | `true`: this account joined `counterparty` (a group). |
| `features` | `{ chat, systemMessaging }` | The resolved features. |
| `state` | `'live'` or `'ended'` | |
| `acceptedAt` | number | The latest accept (the event's `time` is the first one). |
| `endedAt`, `endedBy` | number, `'self'` / `'counterparty'` / `'unknown'` | When ended: `self` (a revoke or `accesses.delete` on this account, or this account's core ending a relationship whose accept lost its single-use invite to another account's accept), `counterparty` (the peer's revoke received), `unknown` (found stale, for instance by a member access request that found no relationship). |

One record per (scope, counterparty): a new accept by the same account (a re-accept after a revoke, another invite on the same scope) updates it and marks it `live` again. It holds no endpoint, token or access id. The server writes it: a create is refused for every token, an update or a delete for app and shared accesses (403 `cmc-protected-event-write`); the owner's personal token may delete it (the next accept then writes a new one, up to three times: after a fourth deletion no record is written for that counterparty on that scope) and its updates keep the stored content. A record the owner trashed stays the record: a later accept updates it and it stays trashed, so `events.get` lists it only with `state: 'trashed'` or `'all'`. The record's id is derived from the scope and the counterparty, so anyone who knows them can compute it: a call naming that id (`events.getOne`, `events.update`, `events.delete`, an attachment read or delete, a preview, a series) by an access that cannot read the record answers 404 `unknown-resource`, exactly as for an id that holds nothing, never 403 (earlier releases answered 403 `forbidden`). A deleted record's deletion record (it keeps no streams in every deletion mode but `keep-everything`) goes to the personal token, and to an access reading the whole store only when it reads `:_cmc:apps` (it could read the live record); any other access is not told of it (`events.getOne` 404, no entry in the deletions `events.get` lists). A client syncing records with a token that does not get them reconciles by reading `consent/relationship-cmc` again without `modifiedSince` and dropping the ids no longer listed; the server itself never deletes a record (an end, a reach-off and a re-accept update it). Relationships accepted before the core release that brought the record have none (use the relationship accesses above, or the single-use invite's `acceptedBy`).

---

# Reference: Group accounts

A **group account** (a practice, a research team, a bridge) is an ordinary Pryv account shared by an organisation. Its **members** are ordinary Pryv accounts, one per person, on any core. A member joins the group through a CMC relationship, invites patients in the group's name, and reads a patient's data under a short-lived access that names them, created by the group's core on the patient's core through the consent grant the patient gave the group. The member's app needs no backend: it talks to the member's own core, to the group's core through the membership, and to the patient's core with the access it is handed.

Accounts and streams involved:

| Who | Where | What |
|---|---|---|
| Group account | team streams `:_cmc:apps:<app>:<team>[:<sub>]` | Created by the owner (or by the approval of a membership). A membership covers its team streams and every stream under them. |
| Administrators | the group's owner, or a delegate of the group account | Accept and revoke memberships with their own token. A delegate cannot publish invites (members do). |
| Member | own account | Writes the membership request; its app holds `read` on `:_cmc:inbox` and `contribute` on `:_cmc:apps:<app>` (auto-provisioned when that access is created). |
| Patient | own account | Accepts the group's invite; the grant must be delegable (`type: 'app'`). |

## Joining: the membership request

The member is the **requester**, the group the **accepter**. The member writes on their own account:

```ts
{
  streamIds: [':_cmc:apps:<app>'],
  type: 'consent/request-cmc',
  content: {
    to: null,
    capabilityRequested: true,
    request: {
      title, description, consent,          // LocalizableText, shown to the administrator
      membership: true,
      permissions: [                         // the GROUP's team streams
        { streamId: ':_cmc:apps:practice:team-a', level: 'contribute' }
      ]
    },
    requesterMeta: { username, appId, displayName }   // displayName: how the group lists the member
  }
}
```

Rule for a membership offer, applied by the member's core when the offer is written and by the group's core when it is accepted (`cmc-membership-permissions-invalid` otherwise: 400 at write with the list in `error.data.errors`, a `failed` accept trigger at accept):

- stream permissions only, on user-creatable `:_cmc:apps:<app>[:<path>]` ids (not `:_cmc:inbox`, not `*`, not a `chats` / `collectors` stream);
- level `read` or `contribute`; no feature permission;
- `accessType` absent or `'shared'` (a membership is never delegable);
- `allowUserChoice` is set to `true` (the administrator picks the teams) and `features.chat` to `false` whatever is sent; `systemMessaging` keeps its value, so the group can send alerts to the member.

The hand-off is the **capability URL** (QR code or link) the member shows to an administrator; nothing is delivered to the group automatically. The administrator accepts it like any invite (`consent/accept-cmc`, `grantedPermissions` to narrow the teams) with the group's personal token or a delegate token. A membership access cannot accept (`cmc-accept-requires-personal-token`).

**The membership access** minted on the group account:

```ts
{
  type: 'shared',
  name: 'cmc-member:<app-code>:<member username>@<member host>',
  permissions: [ /* the granted team streams + the relationship's channel streams */ ],
  clientData: { cmc: {
    role: 'member',
    counterparty: { username, host, displayName?, ... },   // the member; displayName from its request (untrusted text: control characters removed, at most 200 characters)
    features: { chat: false, systemMessaging: true },
    membership: {
      approvedBy: { delegate: { username: string, hostSlug?: string }, relId: string } | null,  // null: the owner
      requestedScopes: string[],              // the team streams the member asked for
      memberUserId?: string                   // the member's account id (absent on a request from an earlier release)
    }
  } }
}
```

`memberUserId` comes from the offer: the member's core stamps `requesterUserId` (the account the request is written in) on the offer content of a membership request, and on no other offer; a value the client wrote there is replaced or removed. The group's core records it only for a member of its own platform, verified on the member's own endpoint, whose account is on the group's core with that id or placed by the platform on another of its cores; a member of another platform is recorded by name only. The platform's review of OAuth applications tells a group's members apart by it.

The granted team streams are created on the group account if missing. On the member's account, the accept mirrored into `:_cmc:inbox` carries `membership: true` and `grantedAccess.apiEndpoint`, the membership's endpoint: the member's app opens a `pryv.Connection` on it to act in the group. Match the mirror on `from` (the group) and `requesterAppCode`, and require `membership: true` when present.

What a membership can do on the group account: read and write events in its teams (patient invites, mint triggers), and reply on the chat stream of a patient of its teams (see [Replying to a patient](#replying-to-a-patient)). What it cannot: accept invites or scope updates, read the group's other accesses, read `:_cmc:inbox`, chat with the group or send it alerts (`cmc-member-channel-not-supported`, 403), edit or delete a chat message.

**Leaving** = the member revokes its own half of the relationship (`consent/revoke-cmc` with the `backChannelAccessId` of the mirror), with the personal token or an app token holding `contribute` or `manage` on the membership's scope stream on the member's account; the group's core deletes the membership and sweeps, and the member's `consent/relationship-cmc` record of the membership turns `ended`. An unaccepted request simply expires.

## Inviting a patient

The member writes a `consent/request-cmc` on a team stream **of the group account**, through the membership, with `request.accessType: 'app'` (a delegable grant). The requester is the group. Members of a team see each other's invites, capability URLs included; give each member a sub-stream of the team for isolation.

Single-use or open-link: either. Who accepted is the `consent/relationship-cmc` record the group's core writes on the invite's stream for each patient (see [The relationship record](#the-relationship-record-consentrelationship-cmc)); a membership reads the records of the streams it covers, ended ones included.

## Replying to a patient

When the patient's relationship has chat, a member writes a `message/chat-cmc` through the membership on the group's chat stream for that patient, `<invite scope>:chats:<patient slug>`, under its teams; the group's core sends it to the patient **as the group** (`content.from` is the group on the patient's side) with **`content.sentBy: { username, host }`**, the member. `sentBy` is set by the platform: on the group's core from the membership's own identity (any value the client sends is dropped, and so is a client `content.from`), and on the patient's core it is kept only when it is exactly two plain strings (otherwise dropped, never refused). A patient core older than this release stores it as sent. **Always show `from`; show `sentBy` under it, never as the author on its own** ("<from>, written by <sentBy>"): beside a `from`, `sentBy` is a statement by the core of `from` (the group's), not verified by the receiving core. A core of this release drops a delivered `sentBy` that names the receiving account itself or one of its own members, so a patient cannot make its message read as written by a member of the group. A `sentBy` without `from` (a member's reply as stored on the group account) is the group core's own stamp. The patient's answers arrive on the same stream and every member of the team reads them.

**What the patient learns of the member** is the group's setting `memberAttribution` (`GET` / `PUT /<group>/account/group-settings`, methods `account.getGroupSettings` / `account.setGroupSettings`, body `{ memberAttribution }`, answer `{ groupSettings: { memberAttribution } }`; the owner's personal token or a delegate administrator's token, anything else `403`; another value `400 invalid-parameters-format`):

| `memberAttribution` | `sentBy` on the group's copy | `sentBy` the patient receives |
|---|---|---|
| `member` (default, also for a group that never set it) | `{ username, host }` | `{ username, host }` |
| `pseudonym` | `{ username, host, disclosure: 'pseudonym', pseudonym }` | `{ pseudonym }` |
| `none` | `{ username, host, disclosure: 'none' }` | absent |

- The pseudonym (`^mp_[A-Za-z0-9_-]{22}$`) is the same for one member across the group's memberships and patients, so two patients of the group can tell they talk to the same person; it is unrelated between groups, and it cannot be turned back into the account without the group's key. The group finds who wrote a message on its own copy (`sentBy.username` beside `sentBy.pseudonym`).
- The mode is applied when the member writes and recorded on the group's copy; delivery, retries included, follows that record. A change of setting applies to new messages only. The create response shows the member what was disclosed (`sentBy.disclosure`). A setting or key that cannot be read refuses the write (`unexpected-error`), and a stored value this release does not know reads as `none`: it never falls back to disclosing more.
- The patient's side holds `contribute` on the group's chat stream for that patient (its back-channel access): reading the group's copies there, a counterparty access gets `sentBy` in the shape the group forwards only (`events.get`, `events.getOne` with its history, and the write responses).
- A patient core of this release drops a delivered `{ pseudonym }` when it is malformed, when the account is a group itself (a `member` access, or the group's key or member ledger once all memberships ended: a patient cannot make its message read as a pseudonymous member of the group it writes to), or when its event-type catalogue does not accept it yet. A patient core of the two previous releases drops it too (the message arrives without `sentBy`). An older one validates it against the published catalogue: with 1.6.0 (published with 2.0.0-rc.99) it accepts it, and until it has loaded that catalogue it refuses it, and the group's core then sends the message once more without `sentBy` (it arrives unattributed).
- The key is not part of an export of the group account: a group restored from a backup, or re-created, gets a new key, so every member gets a new pseudonym (copies already on patients' cores keep the old one).
- The setting covers chat only. A member who opens the patient's data gets a `member-child` access stamped with the member's `{ username, host }` on the patient's core, visible in the patient's accesses and audit (see [Opening a patient's data](#opening-a-patients-data-consentmember-access-cmc)). Timing, writing style and signatures typed in the text are not hidden either.

Limits:
- the membership needs `contribute` or `manage` on the chat stream (a `create-only` membership cannot answer what it cannot read); a member of another team is refused by the stream permission (`forbidden`);
- refused with `cmc-member-channel-not-supported` (403, `error.data.reason` says why): a chat on a stream that is not a patient chat stream, on the member's own slug or another membership's, alerts and acks, and any update of a chat message by a membership;
- a membership cannot delete or trash a chat message (`cmc-protected-event-write`); the owner's tokens can;
- per membership, for the whole core: `cmc:memberAccess:chatBurst` (120) messages from idle, then `chatRatePerMinute` (60) a minute; past it `429` with `Retry-After` and `cmc-member-chat-rate-limited`.

A chat stream whose patient relationship is gone: the event is stored and its trigger fails (`cmc-chat-counterparty-access-not-found`), as for the owner's apps.

## Opening a patient's data: `consent/member-access-cmc`

```ts
// Written through the membership, on a team stream of the group
{
  streamIds: [':_cmc:apps:practice:team-a'],
  type: 'consent/member-access-cmc',
  content: {
    counterparty: { username: string, host: string },  // the patient, required
    scopeStreamId?: string,      // the relationship's scope: the trigger's stream or under it; default:
                                 // the relationship on the trigger's stream, else the newest one under it
    permissions?: Array<{ streamId: string, level: string }>,
                                 // stream permissions only, each on a stream the patient's
                                 // grant holds now outside :_cmc:, level not above the held one;
                                 // default: each granted stream at 'read', or at
                                 // 'create-only' where only that is granted ('none'
                                 // entries skipped)
    expireAfter?: number         // seconds; default cmc:memberAccess:defaultTtl (24 h),
                                 // within [minTtl, maxTtl] (60 s, 7 d); never beyond the grant
  }
}
```

There is no `name`: the server names the access `cmc-member--<member slug>--<hash>`, or `cmc-member--<member slug>--<hash>-<8 hex characters>` when the patient accepted the group's invite again and an access made through the former grant still holds the first name.

**The answer** (synchronous):

```ts
{
  event: { /* the trigger as stored after the mint */ },
  memberAccess?: {
    apiEndpoint: string,     // the access on the patient's core, token included
    accessId: string,
    name: string,
    expires: number,
    attribution: 'stamped' | 'name-only'
  }
}
```

`memberAccess` is present on success only. Its `apiEndpoint` is returned in this answer and nowhere else: never stored on the event, logged or retried. Use it against the patient's core directly; do not store it beyond the session; ask again when it expires.

`event.content` after dispatch (server-owned fields, dropped from a client create and kept on update):

```ts
{
  // ... as written ...
  status: 'completed' | 'failed',
  memberAccess?: { accessId, name, expires, attribution },   // never the endpoint
  member?: { username, host },                               // from the membership
  relationshipAccessId?: string,                             // the group's access toward the patient
  failure?: { reason: string, detail? }                      // never the patient core's answer body
}
```

**Asking again** for the same patient with exactly the same permissions returns the same access while it has more than 5 minutes left (its token re-read through the grant); other permissions (more or fewer), or an access about to expire, are replaced; one the patient deleted is minted again while the grant lasts. Idempotency is keyed by (membership, patient relationship), never by name. An access is never minted over one the patient's core did not confirm gone: if that core cannot be reached while the previous access is replaced, the ask fails (`cmc-member-access-peer-unreachable`) and the previous access stays recorded.

**Bounds.** A member asks for named data streams only: never `*`, never a `:_cmc:` stream (refused when the trigger is written). The bound is the patient's consent grant as it stands when the member asks, read on the patient's core through the grant (`access-info`, one call per ask): the streams and levels it holds now, whether they come from the invite or from a later scope change of the patient, including one the patient made on its own initiative. An ask names exactly stream ids the grant holds, at a level not above the held one; a descendant of a granted stream is refused as outside the bound, and so is a stream the grant masks (`none`). A stream the patient withdrew is out of the bound at once. An ask beyond the bound is not refused at write: its trigger fails (`content.status: 'failed'`, `failure.reason: 'cmc-member-access-permissions-not-subset'`, `failure.detail: { streamId, level }`, or `{ reason: 'grant-has-no-data-stream' }` when the grant holds no named data stream to default to); nothing is minted or deleted, and the new-access budget is given back. When the patient's core cannot be reached the ask fails `cmc-member-access-peer-unreachable` before anything is minted; a grant the patient deleted or that expired answers `cmc-member-access-peer-rejected`. The access never outlives the membership: when the membership access has an expiry, `expireAfter` is capped at what is left of it, and an ask is refused with `cmc-member-access-expiry-out-of-range` when less than `minTtl` remains.

**The access on the patient's account** is `shared`, created by the grant (`createdBy` = the grant), cannot call `accesses.*`, and carries:

```ts
// as sent by the group's core
clientData: { cmc: { role: 'member-child', member: { username, host } } }
// as stored by the patient's core
clientData: { cmc: {
  role: 'member-child',
  member: { username, host },          // from the group's core (the membership)
  group: { username, host },           // from the authenticated grant
  viaAccessId: string,                 // the grant
  scopeStreamId: string | null,
  appCode: string | null
} }
```

An `accesses.create` through a delegable consent grant may send exactly the first shape (two strings of 1 to 200 characters without whitespace or control characters, no other key); anything else is `cmc-member-stamp-invalid` (400). Any other caller sending `clientData.cmc` gets `cmc-clientdata-cmc-forbidden`, and no API call can change or remove a stored `clientData.cmc`.

## Offboarding: `consent/member-revoke-cmc`

Written by the server on the membership's team stream when a membership ends (client writes refused, 403 `cmc-protected-event-write`):

```ts
{
  member: { username, host },
  membershipAccessId: string,
  reason: 'revoke' | 'accesses.delete' | 'expired' | 'vanished' | 'narrowed' | 'detach' | 'account-deleted',
  uncovered?: string[],              // 'narrowed' by a team stream deletion: the stream(s) gone
  records: Array<{ relationshipAccessId, counterparty: { username, host }, childAccessId, expires }>,
  status: 'pending' | 'delivered' | 'completed' | 'failed',
  outcome?: Array<{ childAccessId, result: 'deleted' | 'absent' | 'residual', reason? }>,
  residuals?: Array<{ counterparty, childAccessId, expires, reason }>,
  failure?: { reason: string,        // 'cmc-member-revoke-residual' when accesses a retry may still delete were left in place
              detail?: { childAccessId?, peerErrorId?, httpStatus?,
                         retryAfterMs? } }   // the longest Retry-After a patient core sent with a 408 / 429
}
```

| `reason` | The membership ended because |
|---|---|
| `revoke` | an administrator revoked it (`consent/revoke-cmc` naming the membership), or the member left |
| `accesses.delete` | the membership access was deleted through the API |
| `expired` | the membership access expired (found by the periodic pass) |
| `vanished` | the membership access is gone but its records were still live (found by the periodic pass: a deletion whose own sweep did not complete) |
| `narrowed` | an `accesses.update` removed teams, or a team stream was deleted (`uncovered` names it): only the patients outside the teams the membership still covers when the sweep runs |
| `detach` | the delegate administrator who approved it was detached and the owner did not keep it |
| `account-deleted` | the group account is deleted (its accesses on patient cores are deleted through the grants before the erasure; no record is kept) |

Each listed access is deleted on its patient's core through the grant and read back (`includeExpired`): `deleted`, `absent` (already gone, or expired) or `residual` (the patient's core could not be reached, or refused). A `residual` names why in `reason`; among them `grant-gone` (the grant no longer authenticates: a patient core that does not delete the accesses with the grant keeps them until their expiry, so this is not counted as gone) and `grant-replaced` (the access was made through an earlier grant of the patient, who accepted the group's invite again since: only the grant that made an access can delete it, and that one is no longer held; its expiry bounds it, and a patient core of this release ends it with the earlier grant), and `grant-unknown` (an access recorded before the group's core knew which grant made it, whose relationship the patient ended: it may be another grant's, so it is not counted as gone before its expiry). A residual fails the record and is retried by the retry queue (6 attempts, about 30 minutes), unless every residual is `grant-replaced` or `grant-unknown` (no call can settle those: the record is then `completed`, with them in `residuals`); either way it is re-swept by the periodic ledger pass (fifty per pass) as long as the retry loop runs (`cmc:retryLoop:enabled`, `true` by default); the access's own expiry bounds a residual's life. When the group ends a patient relationship, the member accesses minted through it are deleted through the grant before the revoke is delivered (no record is written for that pass); when the patient withdraws, the patient's core deletes them with the grant (2.0.0-rc.52 and later).

The records live on the team stream. They are the owner's: an app or shared access, a membership access included, cannot update or delete a `consent/member-access-cmc` or `consent/member-revoke-cmc` event (403 `forbidden`, `cmc-protected-event-write`); the owner's personal token can. A member holding `contribute` there can still edit or delete the patient invite the mint reads (it says whether the grant is delegable; a deleted invite blocks every member's asks for that patient with `cmc-member-access-relationship-not-found` until the group invites the patient again; the bound is the patient's grant, so an edit widens nothing), and a holder of `manage` who deletes the team stream with `mergeEventsWithParent: false` removes its records with it (the memberships covering the stream are swept as `narrowed` when the deletion goes through). The patient's own audit trail (the deletion records and the `member-child` stamps on the patient's core) does not depend on any of this.

## Error ids

Refused when the trigger is written: HTTP 400 `invalid-operation`, id in `error.data.id`; a spent budget (`cmc-member-access-rate-limited`) is HTTP 429 `too-many-attempts` instead, with a `Retry-After` header.

| Id | Meaning |
|---|---|
| `cmc-member-access-not-member` | Not written through a membership access (personal and delegate tokens are refused too). |
| `cmc-member-access-relationship-not-found` | No relationship with this patient under the scope, its handshake is not complete, or the invite it descends from was deleted (`error.data.reason: 'offer-not-found'`): invite the patient again. |
| `cmc-member-access-scope-outside-membership` | `scopeStreamId` is not the trigger's stream or under it, or the trigger is not on a team stream. |
| `cmc-member-access-permissions-not-subset` | Not stream permissions on named data streams (`*`, the store root, a `:_cmc:` stream, a feature entry). An ask beyond the patient's grant is not refused here: its trigger fails (below). |
| `cmc-member-access-expiry-out-of-range` | `expireAfter` outside [`minTtl`, `maxTtl`]. |
| `cmc-member-access-rate-limited` | A budget of this membership is spent, for the whole core: its requests (`askBurst`, then `askRatePerMinute`; every ask counts) or its new member accesses (`mintBurst`, then `ratePerMinute`; asking again for a live access does not count). Answered `429` `too-many-attempts` with a `Retry-After` header and `error.data.retryAfterSeconds`: ask again after that many seconds. |
| `cmc-member-access-in-flight` | A mint for this membership and patient is running: ask again shortly. |
| `cmc-membership-permissions-invalid` | A membership request breaks the membership rule. |
| `cmc-member-stamp-invalid` | (patient's core, `accesses.create`) A consent grant sent a `clientData.cmc` that is not the member stamp. |

Recorded on the trigger, in `content.failure.reason` (the answer then has no `memberAccess`):

| Id | Meaning |
|---|---|
| `cmc-member-access-grant-not-delegable` | The patient's grant is `shared`: invite the patient again with `accessType: 'app'`. |
| `cmc-member-access-permissions-not-subset` | Beyond the patient's grant as read when the member asked (`detail: { streamId, level }`; `{ reason: 'grant-has-no-data-stream' }` when no permission was asked and the grant holds no named data stream), or the patient's core refused the access as beyond the grant (`forbidden`). |
| `cmc-member-access-peer-rejected` | The patient's core refused the access, or the read of the grant (a grant the patient deleted or that expired), otherwise (detail: its error id and HTTP status). |
| `cmc-member-access-peer-unreachable` | The patient's core could not be reached (5xx, network, timeout) or asked to be called later (408, 429): ask again shortly, and not before `detail.retryAfterMs` when it is set (the patient core's `Retry-After`). |
| `cmc-member-access-membership-gone` | The membership ended during the mint; the access was deleted. |
| `cmc-member-access-not-retryable` | A mint is never replayed from the retry queue. |
| `cmc-member-access-rate-limited` | The membership's new-access budget was spent and the ask was admitted because its patient had a live member access, which turned out to need replacing: ask again after `detail.retryAfterMs` (milliseconds, as for `cmc-member-access-peer-unreachable`). |
| `cmc-member-revoke-residual` | (sweep record) At least one access could not be deleted and a retry may still delete it; see `residuals`. |
| `cmc-member-channel-not-supported` | A chat addressed to a member (on the trigger), or, written by a member (403 at write, `error.data.reason`): an alert or ack, a chat that is not a reply on a patient chat stream of its teams (its own slug, another membership's, `create-only` there), any chat update. |
| `cmc-member-chat-rate-limited` | The chat budget of this membership is spent, for the whole core (`chatBurst`, then `chatRatePerMinute`). Answered `429` `too-many-attempts` with a `Retry-After` header and `error.data.retryAfterSeconds`; nothing is stored. |

"Ask again shortly" means `cmc-member-access-in-flight` and `cmc-member-access-peer-unreachable`; `cmc-member-access-rate-limited` means after the wait it carries. The units differ by where the answer lands: on the 429 it is seconds (`Retry-After`, `error.data.retryAfterSeconds`), recorded on the trigger it is milliseconds (`content.failure.detail.retryAfterMs`, like every wait recorded there).

The new-access budget is not what bounds the group core's work for a runaway client: an ask refused on a spent new-access budget has already loaded the group's accesses and read the ledger (the exemption for a live access needs both). The request budget (`askBurst`, `askRatePerMinute`) bounds that work; size it against the cost of loading the group's accesses.

**Bulk reads** (a member reading many patients in a row): ask an `expireAfter` that covers the whole analysis window (a later pass then gets the same accesses back, which costs no new-access budget), keep a few asks in flight rather than hundreds (a burst of concurrent asks can see the new-access budget empty for a moment), and honour `Retry-After`. The budgets pace a membership; they do not protect the patients, since a membership already reaches every patient its team covers: what ends that exposure is the membership's expiry and its revocation.

## Versions and older cores

- **Group's core:** this release, with `cmc:retryLoop:enabled: true`. An older group core does not know `consent/member-access-cmc`: it stores the event as a plain one and answers without `memberAccess`.
- **Member's core:** this release. It checks the membership request at write and marks the mirrored accept `membership: true`. An older member core ignores `request.membership` (no check at write, no marker); the group's core still applies the rule at accept.
- **Patient's core of an earlier release** refuses the member stamp with `cmc-clientdata-cmc-forbidden`. The group's core then creates the access once more without the stamp and reports `attribution: 'name-only'` (the name still names the member) when `cmc:memberAccess:allowNameOnly` is true (the default for now), and fails the trigger with `cmc-member-access-peer-rejected` otherwise. Any other refusal is a failure, never a silent fallback. On such a core, accesses removed by the consent pages leave no deletion record.
- **Patient's core older than 2.0.0-rc.52** does not delete the member accesses when the patient withdraws through `consent/revoke-cmc`: they live until they expire.

Configuration of the group's core (`cmc:memberAccess:*`): `defaultTtl` 86400, `minTtl` 60, `maxTtl` 604800, `ratePerMinute` 1000 and `mintBurst` 5000 (new member accesses per membership, for the whole core: the burst from idle, then the rate a minute), `askRatePerMinute` 3000 and `askBurst` 10000 (requests of any kind per membership, re-asks included, for the whole core; raised to the new-access budget when set lower), `chatRatePerMinute` 60 and `chatBurst` 120 (chat replies per membership on patient chat streams, for the whole core), `maxInFlightPerMembership` 1 (per membership and patient, per server process), `allowNameOnly` true, `sweepIntervalMs` 60000 (periodic ledger pass, run with the retry loop).

**Trust boundary.** Any access with `read` on the group's `:_cmc:inbox` holds every patient grant (the accept mirrors keep `grantedAccess.apiEndpoint`), and so do the group's owner and delegates; a membership can never be granted it. Members of a team read the team's mint triggers (who opened which patient, when, with the access id and expiry, never the token).

---

# Reference: Relationship reach

Contract and promises: [README.md](README.md#relationship-reach); flows: [INTERNALS.md](INTERNALS.md#17-relationship-reach-key-ledger-principal-sweeps). An application the **requesting** account authorized (a practice's tool, an OAuth registry client) obtains, through the consent grant the **accepting** account gave, a short-lived read-only access on the accepting account. Off by default on every core.

## Turning it on, and off

Three switches, all needed:

1. **The relationship.** The offer sets `content.request.features.reach: true` and the accept sets `content.features.reach: true`. Silent on either side is false; a membership never has it. The resolved value is stamped on both relationship accesses (`clientData.cmc.features.reach`), on the accept, its inbox mirror and the relationship record. The invite must ask `accessType: 'app'` (a delegable grant): the roster says so as `delegable`.
2. **The caller.** The personal access, or an access holding `relationshipReach: allowed` (the one feature permission that is denied by default: an access without the entry does not have it, and a child gets it only from a creator that has it). Its entries at `read` or above on `:_cmc:apps:<app>[:<path>]` streams are its **anchors**: it reaches the relationships whose scope stream is an anchor or below one. An OAuth registry client gets the pair only when the operator registered it with `--allow-feature relationshipReach` (see `docs/oauth2.md`). This switch does not apply to `cmc.reachId`, which any access that reads the relationship record may call.
3. **The cores.** `cmc:reach:enabled: true` on the requesting core and on the accepting core. Every core of a platform runs a release with reach before it is set on any of them.

**Turning it off (accepting account).** Write `consent/scope-update-cmc` on the relationship's collectors stream with `features: { reach: false }` (alone or with `newPermissions`). The accepting core deletes the reach children of the grant, then tells the requesting core, whose copy follows (the roster shows `reach: false`). When some of them cannot be deleted, the trigger reads `status: 'failed'` with `failure.reason: 'cmc-scope-update-reach-children-left'` (the accesses left in `failure.detail.accessIds`) and is retried; reach is already off on the grant at that point (a new reach access is refused), and the requesting core is told once they are gone. `reach: true` or any other feature key in a scope update is refused (`cmc-scope-update-feature-refused`, 400); reach is on again only through a new accept of an offer that carries it. On the requesting side, an application loses reach when its access is deleted or updated without the feature (its children are deleted), and loses the relationships of an anchor it no longer holds.

## `cmc.reachRoster`

`GET /{username}/cmc/reach/roster?scope=&limit=&after=` (or `{ method: 'cmc.reachRoster', params }` in a batch call), on the requesting account.

| Parameter | Meaning |
|---|---|
| `scope` | optional, a scope id (`g…`) from `scopes`: one scope only; a scope the caller does not anchor answers an empty page |
| `limit` | entries per page, default 500, at most 1000 |
| `after` | the opaque `next` of the previous page |

Answer `{ scopes: [{ id, name }], entries: [...], next }`, each entry:

| Field | Meaning |
|---|---|
| `id` | `p` + 26 characters: the counterparty, the same in every scope of this account, meaningless outside it |
| `scope` | `g` + 26 characters: the scope stream the relationship lives on |
| `state` | `active` (a live relationship record and a completed handshake) or not |
| `delegable` | the invite asked `accessType: 'app'` |
| `reach` | this side's resolved value |
| `sameCore` | the counterparty is hosted on this core |
| `since` | when the relationship was accepted (Unix seconds); the roster is ordered by it |

Never an endpoint, a token, a username, a host, an access id or a stream id of the counterparty. A launch context's `reach.id` (OAuth) restricts the roster to that one counterparty.

## `cmc.reachId`

`GET /{username}/cmc/reach/id?relationshipEventId=` (or `{ method: 'cmc.reachId', params: { relationshipEventId } }` in a batch call), on the requesting account: the roster ids of one relationship, named by the id of its record event (`consent/relationship-cmc`, the `relationshipEventId` that `listRelationships` of `@pryv/cmc` returns). It is for an application that shows relationships from their records and hands one to a tool that reaches it by its roster id.

| Parameter | Meaning |
|---|---|
| `relationshipEventId` | required, the id of a relationship record event (`cmcrl_` + 32 hexadecimal digits, with an optional `_1` to `_3` suffix); any other shape is `400 invalid-parameters-format` |

Answer `{ entry: { id, scope, reach, sameCore } }`, the values `cmc.reachRoster` gives for that relationship:

| Field | Meaning |
|---|---|
| `id` | the counterparty's roster `id` (`p` + 26 characters) |
| `scope` | the roster `scope` (`g` + 26 characters) |
| `reach` | this side's resolved value; always `true` today (a relationship without reach is answered 404) |
| `sameCore` | the counterparty is hosted on this core |

**Who may call it.** Any access that reads the record event, by the rule `events.getOne` applies: the personal access, an access with `read` on the relationship's scope stream (or an ancestor), a `shared` access limited by its managing access (`accesses.childClip: enforce`) as long as that one reads the stream too. `relationshipReach: allowed` is not needed. An access under an OAuth registry client's consent, and any OAuth session holding `relationshipReach`, does not read relationship records (its entries there are anchors): it is answered 404 and uses `cmc.reachRoster`. A launch context's `reach.id` restricts the answer to that counterparty; a launch context whose `reach` is present but holds no valid id answers 404.

**One answer for every refusal.** `404 unknown-resource`, with the same message for the same id and no `data`, when the event does not exist, is not a relationship record (another type, a membership, not on its scope stream), is not readable by the caller, the relationship has no reach, or the caller's launch restriction names another counterparty. An ended relationship whose reach is still true, or one whose handshake is not completed, is answered 200: read `state` on the record.

The call needs `cmc:reach:enabled: true` (`cmc-reach-disabled`) and takes one ask token of the caller's principal, as the roster does, before the record is read (`cmc-reach-rate-limited`, 429 with `Retry-After`). It creates no access and never answers an endpoint, a token, a username, a host or a stream id. Its first answered call on an account creates the account's reach key, as the roster's does; a call refused because the record is absent, not readable by the caller or without reach never does. Each call leaves the ordinary method-call audit row (the method, the access and the record event id).

## `cmc.reachAccess`

`POST /{username}/cmc/reach/access` (or in a batch call), on the requesting account, body `{ id, scope?, permissions?, expireAfter? }`.

| Parameter | Meaning |
|---|---|
| `id` | a roster `id` |
| `scope` | the roster `scope`; required when the counterparty is reached in several scopes |
| `permissions` | optional, `[{ streamId, level: 'read' }]` on named data streams the grant reads; default: every stream the grant reads |
| `expireAfter` | seconds, within [`minTtl`, `maxTtl`] of the requesting core (60 and 7200 by default), default `defaultTtl` (300) |

Answer `{ access: { id, apiEndpoint, expires }, reused }`. The endpoint (token included) is answered once and never stored, logged or audited: keep it in memory for the time you read. The same (caller's principal, relationship, permission set) gets the same access back while it has `minTtl` left (`reused: true`), as long as neither the account owner changed that access nor the consent grant changed since it was made (then it is replaced once by an access that follows the grant as it now stands).

**Gate order.** Nothing leaves the core before the bound is read: an ask token of the principal; the shape of the request; the launch restriction; the relationship (anchored by the caller and by its principal, handshake completed); this side's copy (`reach` true, invite `accessType: 'app'`); `cmc:reach:sameCoreOnly` (true by default: a counterparty on another core is unavailable); the peer-host policy; the in-flight lock (a second call for the same principal and relationship waits up to `inFlightWaitMs`); a mint token; the bound, the grant read live through itself. The principal of an OAuth session is its consent grant, read at each call: it must hold the feature and anchor the scope too.

## Errors

| `error.data.id` (HTTP) | Side | Meaning |
|---|---|---|
| `cmc-reach-disabled` (400) | requesting | `cmc:reach:enabled` is off on this core |
| `cmc-reach-forbidden` (403) | requesting | the caller may not reach relationships (no `relationshipReach: allowed`); never answered by `cmc.reachId` |
| `unknown-resource` (404, in `error.id`, no `data`) | requesting | `cmc.reachId` only: the record does not exist, is not a relationship record, is not readable by the caller, has no reach, or is outside the launch restriction. One answer, on purpose |
| `cmc-reach-unavailable` (400) | requesting | this caller cannot reach this entry now: unknown id, not anchored, no reach, not delegable, handshake pending, another core with `sameCoreOnly`, outside the launch restriction. One answer, no detail, on purpose |
| `cmc-reach-scope-required` (400) | requesting | the counterparty is reached in several scopes: name one |
| `cmc-reach-permissions-not-subset` (400) | requesting | a permission that is not `read` on a named data stream, or one the grant does not read |
| `cmc-reach-expiry-out-of-range` (400) | requesting | `expireAfter` outside [`minTtl`, `maxTtl`] |
| `cmc-reach-rate-limited` (429) | requesting | the principal's budget is spent: wait `Retry-After`; with `data.reason: 'accepting-core-cap'` (`Retry-After: 60`), the accepting core already holds as many live reach accesses of this relationship as it allows (`cmc:reach:maxLivePerGrant` there): ask again later, or reuse a permission set already asked |
| `cmc-reach-in-flight` (429) | requesting | another call for the same principal and relationship is running: ask again shortly |
| `cmc-reach-peer-unreachable` (503) | requesting | the accepting core cannot be reached (`Retry-After` when known) |
| `cmc-reach-peer-rejected` (502) | requesting | the accepting core refused (`data: { peerErrorId, httpStatus }`); a refusal as `reach-off` also turns this side's copy off |
| `cmc-stamp-required` (403) | accepting | on a relationship with reach, an access created through the grant without a stamp |
| `cmc-reach-stamp-refused` (403) | accepting | `data.reason`: `disabled` (the accepting core has reach off), `reach-off` (the relationship's copy says false, also when it was turned off while the create was in progress: the new access is then deleted) or `too-many` (the grant already holds `cmc:reach:maxLivePerGrant` live reach accesses) |
| `cmc-reach-stamp-invalid` (400) | accepting | the stamped access is not a `shared` access of `read` entries on named data streams, carries a feature entry, or outlives the accepting core's `maxTtl` |
| `cmc-reach-child-update-refused` (403) | accepting | an `accesses.update` of a reach child by another access than the personal one (the consent grant included) changed its permissions or its expiry |
| `cmc-scope-update-feature-refused` (400) | accepting | a scope update set a feature other than `reach: false` |
| `cmc-scope-update-reach-children-left` (trigger `failed`) | accepting | reach is off on the grant, but some reach accesses it created could not be deleted (`failure.detail: { accessId, accessIds }`); the trigger is retried, and a new reach access is refused meanwhile |

## What the accepting account sees

A reach child is a `shared` access on the accepting account, created through the consent grant, named by the requesting core, with `clientData.cmc = { role: 'reach-child', actor: { name, clientId? }, group: { username, host }, viaAccessId, scopeStreamId, appCode }`: `actor` is the requesting core's word about its application (display text), the rest is rebuilt by the accepting core from the authenticated grant. It holds `read` entries only, plus `accessCreation`, `webhooks` and `secretSharing` `forbidden`, and expires within the accepting core's `cmc:reach:maxTtl`. It is listed under the grant and in the audit like any access the grant created; it ends with the grant, is narrowed with it, and is deleted when the account turns reach off. Its permissions and expiry are changed by the personal access only (`cmc-reach-child-update-refused` for any other caller, the grant included). One relationship holds at most `cmc:reach:maxLivePerGrant` live reach accesses on the account (32 by default, set by the accepting core's operator); the expired ones are deleted, by the requesting core once they expire and by the accepting core at the next reach access the grant creates, so the account's access list does not keep them.

---

# Reference: Counterparty accesses (plugin-internal)

After acceptance, two standard Pryv shared accesses exist (one on each side). They serve as the plugin's outbound-delivery credentials. **You generally don't interact with them from app code.**

The plugin maintains the necessary internal markers (role tagging, counterparty identity, peer apiEndpoint references) on these accesses. The receiving plugin validates incoming deliveries on `:_cmc:inbox` against those markers, stamps `content.from`, and fires socket.io push.

Apps reading `:_cmc:inbox` see `content.from = { username, host }` as the sender identity written by the sending core and bound to the access the arrival was written with (an app of the sender cannot forge it; a member identity inside a group's record is the group core's claim, verified by the member's core at join, not by yours).

*(For engineering-internal details, the `clientData.cmc.role`/`counterparty.*` markers and per-event-type write authorization rules, see the CMC engineering specs.)*

---

# Reference: Trigger event lifecycle and async status

When you write a `cmc/<action>-v1` event to your own `:_cmc:*` scope stream:

1. Returns immediately. Event content shows `status: 'pending'`.
2. Plugin processes asynchronously: local state change + outbound HTTPS to counterparty.
3. Plugin updates the same event's `content.status` as orchestration progresses (`pending` → `delivered` → `completed`, or `failed`).
4. App watches via `new pryv.Monitor(connection, { streams: [':_cmc:apps:my-app:...'] })` + `monitor.on('event', handler)` to receive status updates.

If the outbound delivery fails (timeout, peer unreachable, peer 5xx, 408 or 429; any other 4xx is the peer's answer and is not retried), the plugin queues for retry as a `cmc-internal/retry-cmc` event in the hidden `:_cmc:_internal:retries` stream (one event per pending delivery, exponential backoff up to a configurable cap, no earlier than the peer's `Retry-After` after a 408 or 429 (capped at 10 minutes per attempt), then marked `failed-permanent` for operator review). On terminal failure of the trigger itself, sets `status: 'failed'` with reason. An accept whose retry record ends `failed-permanent` (retries exhausted, or retired as stale) also deletes the data grant it minted on the accepter's account (found by `clientData.cmc.acceptEventId`), unless its trigger says it completed or the grant carries the requester's back-channel (`clientData.cmc.backChannelApiEndpoint`: an earlier delivery arrived, only its answer was lost). In that same case a retried accept refused as `cmc-capability-consumed` or `cmc-capability-already-accepted-by-you` completes and keeps the grant. A retried accept refused as `cmc-capability-consumed` (on an open link, `cmc-capability-already-accepted-by-you`) whose grant does not carry the back-channel yet, after an attempt whose delivery failed retryably (its answer may have been lost while the delivery landed), keeps the grant and is retried (`cmc-handler-accept-awaiting-pairing`) until the back-channel arrives or the retries run out. On the requester's side, an accept received through an invite link whose handling is cut (a core stopped or crashed) is finished by the requester's retry loop within a few minutes, at most about 13, back-channel included, so the accepter's grant gets paired within that window. When another account's accept took a single-use link meanwhile, the cut accept is refused (`cmc-capability-consumed`) and the relationship it had made on the requester's account is ended: the accepter receives a `consent/revoke-cmc` in its `:_cmc:inbox` (no `reason`), its core deletes the grant (and, when that accept had re-pointed an older relationship with the same requester, the older grant too) and marks the accept `withdrawal.by: 'peer-revoke'`; the trigger keeps the status it had (`completed` when its delivery was answered), and a retry still pending ends `cmc-accept-withdrawn`. Read it as "the requester ended it": ask for a new invite.

```ts
// Trigger event status lifecycle
'pending'    // Plugin received the trigger; local state change not yet applied
'delivered'  // Plugin completed local action + outbound delivery; awaiting counterparty's plugin processing
'completed'  // Counterparty's plugin acknowledged; action fully done
'failed'     // Terminal failure; content.failure has details
```

---

# Reference: Error id catalogue

When a trigger transitions to `status: 'failed'`, `content.failure.reason`
carries a stable kebab-case error id. Match on the **string value** (not
the English `error.message`) to drive per-outcome UX. The full enumeration
ships as `cmc.CmcErrorIds` in the plugin and as `errorIds` in the
[`@pryv/cmc`](https://github.com/pryv/lib-js/tree/master/components/cmc)
npm package.

| Constant | Value | When it fires |
|---|---|---|
| `CAPABILITY_INVALID` | `cmc-capability-invalid` | The capability URL fails authentication (HTTP 403 on current cores, `invalid-access-token` for an unknown token and `forbidden` for an expired one; 401 is mapped the same way). Covers "token never existed" + "token expired past TTL", auth middleware can't tell those apart. Distinct from `CAPABILITY_CONSUMED`: that one fires when the access still exists but the plugin's responses-stream write-hook caught a re-click after the capability state flipped to `'consumed'`. |
| `CAPABILITY_CONSUMED` | `cmc-capability-consumed` | The capability was already accepted in single-use mode. The plugin's response-stream write-hook detected `clientData.cmc.capability.state === 'consumed'` and rejected the re-click. Patient-side UX: "you already accepted this invite." |
| `CAPABILITY_INVALIDATED` | `cmc-capability-invalidated` | The capability (the LINK / join channel) was explicitly invalidated by the requester via `consent/invalidate-link-cmc`: an open-link closed to new accepters, or a single-use invite withdrawn before anyone accepted it. Already-established relationships (data-grant + back-channel pairs minted BEFORE invalidation) are unaffected; use `consent/revoke-cmc` for per-relationship teardown. Patient-side UX: "this invite was withdrawn." See [Open-link capability](#reference--open-link-capability). |
| `CAPABILITY_ALREADY_ACCEPTED_BY_YOU` | `cmc-capability-already-accepted-by-you` | Open-link mode same-patient re-click. The `{username, host}` from the incoming accept still holds a relationship through this capability on the requester's account. Patient-side UX: "you already accepted this invite." `error.data.acceptedAt` carries the creation time (unix seconds) of that relationship. |
| `CAPABILITY_TIMEOUT` | `cmc-capability-timeout` | Capability fetch took longer than the configured timeout (default 15s). |
| `CAPABILITY_EMPTY` | `cmc-capability-empty` | Capability resolved but the offer stream was empty. Protocol invariant violation, investigate. |
| `CAPABILITY_MULTIPLE_OFFERS` | `cmc-capability-multiple-offers` | Capability resolved but the offer stream held more than one event. Protocol invariant violation. |
| `HANDLER_MISSING_CAPABILITY_URL` | `cmc-handler-missing-capability-url` | The `consent/accept-cmc` (or `consent/refuse-cmc`) trigger event omitted `capabilityUrl`. |
| `HANDLER_OFFER_MISSING_CAPABILITY_ID` | `cmc-handler-offer-missing-capability-id` | The offer event lacked the server-stamped `capabilityId`. |
| `OFFER_EMPTY_PERMISSIONS` | `cmc-offer-empty-permissions` | The offer carried no `request.permissions` array. |
| `OFFER_STREAM_NOT_OFFERABLE` | `cmc-offer-stream-not-offerable` | The offer asks a stream the plugin manages on the accepter's account (`:_cmc:inbox`, the `:_cmc:_internal` subtree, a chats / collectors leaf, the `:_cmc:apps` root). Refused at write too (`cmc-invalid-event-content`); the accepter's core applies the rule again on the offer it reads. `*` and the accepter's own `:_cmc:apps:<app>[:<path>]` streams are fine. |
| `VERIFIED_EMAIL_REQUIRED` | `cmc-verified-email-required` | The offer requires a verified email (`request.requireVerifiedEmail`) and the accepting account's primary address is not proved. No detail, not retried, nothing sent to the requester; the link stays open and a new accept works once the address is proved. |
| `INVALIDATE_LINK_SCOPE_MISMATCH` | `cmc-invalidate-link-scope-mismatch` | The `consent/invalidate-link-cmc` trigger was written on a stream that does not hold the invite it names (write it on the invite's stream or an ancestor; the stream is read from the server-written offer copy the capability holds, then from the invite event), or neither can be read. The link stays open. |
| `HANDLER_WRONG_TYPE` | `cmc-handler-wrong-type` | Dispatch invoked a handler with a trigger whose `.type` doesn't match (defensive, should be unreachable). |
| `HANDLER_THREW` | `cmc-handler-threw` | The handler threw an unexpected exception not classified above. |
| `HANDLER_OFFER_READ_FAILED` | `cmc-handler-offer-read-failed` | `readOfferViaCapability` threw without a more specific id, or the offer holds a lone UTF-16 surrogate (a `\ud800` to `\udfff` escape not part of a pair) or a NUL character (`\u0000`), or is nested more than 128 levels deep: `detail.message` names the place. Nothing is created. Retried. |
| `HANDLER_COUNTERPARTY_UNKNOWN` | `cmc-handler-counterparty-unknown` | The offer names no requester username at all (`requesterUsername`, `requesterMeta.username` or `requesterMeta.from.username`). A requester core of this release always stamps one (and refuses to mint without it), so it comes from another server. Permanent. |
| `COUNTERPARTY_UNVERIFIED` | `cmc-counterparty-unverified` | The counterparty's claimed identity is not the one the endpoint belongs to (accept trigger: the offer's requester vs the invite link; incoming accept on the requester's side: `from` vs the granted `apiEndpoint`). `failure.detail = { claimed, endpoint (no token), cause }`, cause `invalid-claim`, `service-info-invalid`, `host-not-anchored`, `endpoint-mismatch`, `destination-refused` or `no-verifier`. Nothing is provisioned, minted or delivered; permanent. Patient-side UX: "this invite does not come from who it names." See [Who the counterparty is](#who-the-counterparty-is-identity-bound-to-its-endpoint). |
| `COUNTERPARTY_VERIFICATION_UNAVAILABLE` | `cmc-counterparty-verification-unavailable` | The named host's service information could not be read (timeout, network, 5xx, 404 on both well-known URLs). Nothing is made; retried by the retry loop, or accept again later. |
| `PEER_HOST_NOT_ALLOWED` | `cmc-peer-host-not-allowed` | This platform limits its exchanges to listed platforms (`cmc.allowedPeerHosts`) and the counterparty's is not one of them: accept, refuse, chat and system triggers, the incoming accept and back-channel; as a `403` on what such a counterparty writes, creates or changes, or what an access it made writes. Detail `{ host, stage }` (`capability-url`, `claimed-identity`, `granted-endpoint`, `relationship`). Nothing was read from that host, made or delivered; a revocation that ends the relationship is never refused this way. Not retried. |
| `COUNTERPARTY_IDENTITY_CONFLICT` | `cmc-counterparty-identity-conflict` | The counterparty's slug (`<username>--<host slug>`, which drops a port and maps `.` to `-`) is the one of another counterparty of this account: a live relationship (any scope), or the per-peer streams of this scope, belong to a different exact identity. Accept trigger and incoming accept. `failure.detail = { cause, counterparty, scopeStreamId }`, cause `live-relationship`, `anchor-stream`, `relationship-record` or `own-identity`; the other identity is never named. Nothing is created, minted or delivered; permanent. Way out: end every relationship with the other counterparty; for `anchor-stream` / `relationship-record`, also delete the per-peer streams of that scope. |
| `COUNTERPARTY_CONFLICT_CHECK_FAILED` | `cmc-counterparty-conflict-check-failed` | The same check could not be made (the account's accesses, streams or relationship records could not be read). Nothing is made; retried. |
| `CAPABILITY_OFFER_NOT_MINTED` | `cmc-capability-offer-not-minted` | The event read through the link is not in the offer stream of its own capability (`:_cmc:_internal:offer:<capabilityId>`): not an offer the requester's core minted. Detail `{ offerEventId, streamIds }`. Permanent. |
| `BACK_CHANNEL_ENDPOINT_MISMATCH` | `cmc-back-channel-endpoint-mismatch` | Accepter side: a `consent/back-channel-cmc` named another endpoint than the one the relationship's counterparty was verified on (or, for a grant recorded before that stamp, one its counterparty's platform does not give it). Nothing is stamped or ended. Permanent. |
| `INCOMING_ACCEPT_GRANT_MISMATCH` | `cmc-incoming-accept-grant-mismatch` | Requester side: the granted access, read with its own token (`access-info`), is not the one the accepter's core minted for this account (`failure.detail.cause`: `role`, `not-for-this-account`, `other-scope`, `other-account`, `token-invalid`, `invalid-endpoint`, `destination-refused`, `no-confirmer`). Nothing is recorded; an existing relationship keeps its pairing. Permanent. An invite minted by an earlier release that could not stamp its own identity on the offer gives a grant named after the link's host: refused, issue the invite again. |
| `INCOMING_ACCEPT_GRANT_UNREADABLE` | `cmc-incoming-accept-grant-unreadable` | The same check could not be made (the accepter's core unreachable, 5xx, 404, 408 / 429, an unreadable answer). Nothing recorded; retried. |
| `INCOMING_ACCEPT_UNFINISHED` | `cmc-incoming-accept-unfinished` | Requester side, retry queue only: the reason the record of an accept received through an invite link carries while that accept is handled. Seen only when the handling was cut (a worker stopped or crashed) and the retry loop finishes it. Retryable. |
| `INCOMING_ACCEPT_LINK_CLAIMED` | `cmc-incoming-accept-link-claimed` | Requester side: an accept run again by the retry loop found its single-use link claimed by another accepter's accept being handled (or the claim store could not answer). Nothing written; retried. |
| `INCOMING_ACCEPT_CAPABILITY_UNREADABLE` | `cmc-incoming-accept-capability-unreadable` | Requester side: an accept run again by the retry loop could not read its link's capability; or an accept (live included) on a consumed link could not read the relationships it is judged against, or what ending the relationship it made before the refusal is judged on. Nothing more written (a relationship made before the refusal stays until the next run ends it); retried. |
| `MINT_IDENTITY_UNAVAILABLE` | `cmc-mint-identity-unavailable` | API error on `events.create` of a `consent/request-cmc` with `capabilityRequested: true`: the core could not read the identity of its own account to stamp on the offer. Nothing is stored; write it again. |
| `PROTECTED_STREAM_GRANT` | `cmc-protected-stream-grant` | 403 on `accesses.create` / `accesses.update` by any access, the personal one included, naming a stream under `:_cmc:_internal` (the links' offer and response streams, the plugin's own records): a hidden region, no permission shows it. |
| `HANDLER_DATA_GRANT_CREATE_FAILED` | `cmc-handler-data-grant-create-failed` | `mall.accesses.create` rejected the payload. |
| `HANDLER_DATA_GRANT_NAME_CONFLICT` | `cmc-handler-data-grant-name-conflict` | The data-grant access name collided with an existing access AND the deterministic uniquified retry collided too. Permanent (non-retryable), accept again with a different `accessName`. |
| `HANDLER_DATA_GRANT_NO_APIENDPOINT` | `cmc-handler-data-grant-no-apiendpoint` | The created access lacks `apiEndpoint`. Wiring bug, surface for ops. |
| `HANDLER_BUILD_DATA_GRANT_FAILED` | `cmc-handler-build-data-grant-failed` | Building the data-grant payload threw before the access call. |
| `SELF_ACCEPT_FORBIDDEN` | `cmc-self-accept-forbidden` | The accepting account is the offer's requester (an open link opened while signed in as the requester). Refused before anything is provisioned; no relationship exists. Permanent: answer the offer with the intended account. |
| `HANDLER_DELEGATION_ENDED` | `cmc-handler-delegation-ended` | The accept was written with a delegate token (account delegation) and the delegation was detached before the accept completed. No data grant is left. Permanent (non-retryable); the account owner may accept again. |
| `BACK_CHANNEL_CREATE_FAILED` | `cmc-back-channel-create-failed` | Back-channel access mint failed on the requester's side (`handleIncomingAccept`). |
| `HANDLER_DELIVERY_THREW` | `cmc-handler-delivery-threw` | The outbound fetch to the peer threw an exception (network, DNS). |
| `HANDLER_DELIVERY_REJECTED` | `cmc-handler-delivery-rejected` | Peer returned a non-retryable 4xx (any 4xx but 408 and 429). Exceptions: a 401/403 on the capability read becomes `CAPABILITY_INVALID`, and a refusal carrying the capability's own id (`cmc-capability-consumed`, `cmc-capability-invalidated`, `cmc-capability-already-accepted-by-you`) is reported as that id. `failure.detail` carries the peer's status and body in both cases. Not retried. |
| `HANDLER_DELIVERY_FAILED` | `cmc-handler-delivery-failed` | Peer returned 5xx, 408 or 429, a timeout, or a network error, retryable. After a 408 / 429 the detail's `reason` (accept, refusal) or `peerReason` (chat, system) is `http-retry-later`, with `retryAfterMs` when the peer sent a `Retry-After`. |
| `HANDLER_ACCEPT_AWAITING_PAIRING` | `cmc-handler-accept-awaiting-pairing` | A retried accept, after a retryable delivery failure, met a consumed link (an open link: `cmc-capability-already-accepted-by-you`) while its grant has no back-channel yet: the earlier delivery may be the one that took it. The grant is kept and the accept retried; retryable. |
| `CHAT_STREAM_NOT_CHAT` | `cmc-chat-stream-not-chat` | The chat trigger's streamId doesn't parse as a chats sub-stream under `:_cmc:apps:<app>`. |
| `CHAT_COUNTERPARTY_ACCESS_NOT_FOUND` | `cmc-chat-counterparty-access-not-found` | No counterparty-role access matched the parsed slug. |
| `CHAT_NO_REMOTE_APIENDPOINT` | `cmc-chat-no-remote-apiendpoint` | Counterparty access lacks `apiEndpoint` on `clientData.cmc.counterparty`. Typically the two-phase access materialization hasn't finished, see Step 4 "Two-phase access materialization". |
| `CHAT_NO_REMOTE_CHAT_STREAM` | `cmc-chat-no-remote-chat-stream` | Same, for `remoteChatStreamId`. |
| `CAPABILITY_TTL_OUT_OF_RANGE` | `cmc-capability-ttl-out-of-range` | Caller's numeric `content.request.expiresAt` resolves outside the bounds for the mode: [60 s, 30 d] for single-use, at least 60 s (no upper bound) for open-link. Details carry `mode`, `minTtlSeconds`, `maxTtlSeconds` (`null` for open-link). Omit `expiresAt` (default 7 d) or pick a value in range and re-issue. |
| `CAPABILITY_NO_EXPIRY_NOT_ALLOWED` | `cmc-capability-no-expiry-not-allowed` | `request.expiresAt: null` (no expiry) on a single-use invite. Use `capability.mode: 'open-link'`, or give a bounded `expiresAt`. |
| `CAPABILITY_REQUEST_APP_SCOPE_REQUIRED` | `cmc-capability-request-app-scope-required` | HTTP 400 at write: a `consent/request-cmc` with a capability, written on no `:_cmc:apps:*` stream by a token other than the personal one. Write it on the app's `:_cmc:apps:<app>[:...]` stream. Nothing stored or minted. See Step 2, "Where the request is written". |
| `CAPABILITY_REQUEST_APP_ID_INVALID` | `cmc-capability-request-app-id-invalid` | HTTP 400 at write: the same request written by the personal token, whose `requesterMeta.appId` (then the invite's app scope, `:_cmc:apps:<appId>`) is missing or not an app code (lower-case letters, digits and `-`, at most 100 characters, not `chats` or `collectors`). Nothing stored or minted. |
| `CHAT_DISABLED` | `cmc-chat-disabled` | The offer negotiated `features.chat: false`; chat write rejected at send time. Also answered as HTTP 403 `forbidden` with `data.id` set to this id when a counterparty writes the event directly. Re-issue the request with chat enabled, or use the system channel. |
| `SYSTEM_MESSAGING_DISABLED` | `cmc-system-messaging-disabled` | The offer negotiated `features.systemMessaging: false`; alert/ack write rejected. Also answered as HTTP 403 `forbidden` with `data.id` set to this id when a counterparty writes the event directly. Scope-request / scope-update are protocol-level and remain permitted regardless. |
| `CLIENTDATA_CMC_FORBIDDEN` | `cmc-clientdata-cmc-forbidden` | User code tried to write under `clientData.cmc.*` via `accesses.create` / `accesses.update`, or sent any `clientData` (`null` included) in an `accesses.update` of an access that carries `clientData.cmc` (it would remove it). That namespace is plugin-owned end-to-end; remove the field. |
| `RESERVED_ACCESS_NAME` | `cmc-reserved-access-name` | `accesses.create`, an `accesses.update` changing the name, an accept trigger's `content.accessName` or an access request's `cmcInvites[].accessName`, with a name of the form the plugin gives a relationship's accesses (`cmc-back-channel-...`, `cmc:<app-code>:<username>@<host>`, `cmc-member:...`), whether such an access exists or not. 400 `invalid-operation`. Choose another name. |
| `COUNTERPARTY_IDENTITY_MISSING` | `cmc-counterparty-identity-missing` | A counterparty-marked access reached the events-create stamping hook with no stored `{username,host}` identity. Wiring bug, surface for ops; usually a back-channel access that failed to receive its identity stamp at handshake. |
| `INSUFFICIENT_PERMISSIONS` | `cmc-insufficient-permissions` | The access that wrote an accept or a scope update may not grant the permissions (or update the grant). A scope update run again by the retry loop is judged against that access as it is now: deleted, expired or narrowed since, the update is refused. Not retried. |
| `REVOKE_DELETE_FAILED` | `cmc-revoke-delete-failed` | A relationship access could not be deleted (a storage error) and is still in place. On a `consent/revoke-cmc` you wrote, and on a revoke your peer delivered to your `:_cmc:inbox` (the arrival then reads `status: 'failed'`, `failure.detail.failedAccessIds`, with `failedPairings` and `incomingRevoke: true` beside them). Retried: the retry deletes what is left, except an access a new accept of the same peer re-paired in the meantime, which now serves a new relationship and is kept. A received revoke whose handling threw reads `cmc-dispatch-handler-threw` the same way, retried. |
| `CAPABILITY_ACCESS_NOT_FOUND` | `cmc-capability-access-not-found` | `consent/invalidate-link-cmc` names a `capabilityId` this account holds no capability for (never minted here, or deleted, also while the link is being closed); on the requester's side, a refuse delivered through an invite link names one too. Earlier releases reported it as `capability-access-not-found`. Not retried. |
| `INVALIDATE_LINK_FAILED` | `cmc-invalidate-link-failed` | The capability could not be flipped to `invalidated` (`failure.detail.cause`). The link stays open. |

Also recorded on a trigger (`content.failure.reason`), with the same constant names in `CmcErrorIds`:

| Value | When it fires |
|---|---|
| `cmc-dispatch-handler-failed`, `cmc-dispatch-handler-threw` | The handler failed without naming a reason, or threw. Retried. |
| `cmc-dispatch-self-identity-failed` | This account's own `{ username, host }` could not be resolved. Retried. |
| `cmc-handler-trigger-unreadable`, `cmc-handler-replaced-grant-delete-failed`, `cmc-handler-writer-unreadable` | Accepter side, an accept run again by the retry loop: its stored trigger could not be read, the grant of an accept replaced since could not be deleted, or the accesses could not be read to judge again the access that wrote it. Retried. |
| `cmc-incoming-refuse-missing-capability-id` | Requester side: a refuse delivered through an invite link carries no `capabilityId`. Not retried. |
| `cmc-incoming-accept-wrong-type`, `cmc-incoming-accept-no-granted-apiendpoint`, `cmc-incoming-accept-from-missing` | Requester side, an accept delivered through an invite link: not an accept, no `grantedAccess.apiEndpoint`, or no usable `from`. |
| `cmc-incoming-accept-capability-mismatch`, `cmc-incoming-accept-counterparty-endpoint-mismatch` | The accept names another capability than the link it arrived through, or a counterparty whose relationship was made with another endpoint. Not retried. |
| `cmc-incoming-accept-scope-lookup-failed`, `cmc-incoming-accept-anchor-stream-create-failed`, `cmc-incoming-accept-age-unreadable` | The invite's scope, an anchor stream, or the accept's time could not be read or created (storage). Retried. |
| `cmc-incoming-accept-back-channel-duplicate-but-not-found` | The back-channel access name is taken, yet no access holds it. |
| `cmc-incoming-accept-back-channel-update-failed` | The relationship access holding that name could not be updated to the new grant (`failure.detail.accessId`); nothing is consumed or stamped. Retried. |
| `cmc-back-channel-wrong-type`, `cmc-back-channel-wrong-stream` | Accepter side: a back-channel delivery of another type, or not on `:_cmc:inbox`. Not retried. |
| `cmc-back-channel-from-missing`, `cmc-back-channel-no-apiendpoint`, `cmc-back-channel-data-grant-not-found` | The back-channel delivery has no usable `from` or `apiEndpoint`, or matches no data grant of this account. |
| `cmc-back-channel-update-failed`, `cmc-back-channel-replace-failed` | The data grant could not be stamped, or a grant this pairing replaces could not be ended (`failure.detail.failedAccessIds`). Retried. |
| `cmc-back-channel-mall-no-get`, `cmc-back-channel-mall-no-update` | Wiring faults of the storage layer, surface for ops. |
| `cmc-system-stream-not-collector`, `cmc-system-counterparty-access-not-found` | A system trigger (alert, ack, scope request or update) on no `...:collectors:<slug>` stream, or one no relationship serves. Not retried. |
| `cmc-system-no-remote-apiendpoint`, `cmc-system-no-remote-collector-stream` | The relationship holds no peer endpoint, or no peer collectors stream, yet (handshake not complete). Not retried. |
| `cmc-revoke-counterparty-missing`, `cmc-revoke-counterparty-access-not-found` | A revoke that names neither a counterparty (by its stream) nor an `accessId`, or no relationship access matches. Not retried. |
| `cmc-revoke-delivery-threw` | In a revoke's `deliveryFailure.reason`: the delivery to the peer threw. |

API errors of the plugin's write hooks (`error.data.id`, HTTP 400 `invalid-operation`): `cmc-invalid-event-content` (the content does not validate; `data.errors`), `cmc-not-counterparty` and `cmc-event-type-not-allowed` (a write on `:_cmc:inbox` by an access that is no relationship access, or of a type the inbox does not take; `cmc-event-type-not-allowed` also refuses a `consent/refuse-cmc` written by a relationship access on any other stream), `cmc-reserved-stream` and `cmc-reserved-stream-undeletable` (a stream created or moved into a plugin-managed region of `:_cmc:`, a reserved stream deleted), `cmc-mint-failed` and `cmc-mint-missing-user` (the capability of a `consent/request-cmc` could not be minted), `cmc-capability-request-app-scope-required` and `cmc-capability-request-app-id-invalid` (the invite's app scope, see the table above).

The group-account ids (`cmc-member-*`, `cmc-membership-permissions-invalid`) are listed in [Group accounts, Error ids](#error-ids).

**Gaps under discussion** (HANDOVER follow-up):

- `cmc-capability-stale` (TTL-expired specifically, today `CAPABILITY_INVALID` collapses this with "never existed"), requires capability tombstones to distinguish stale from unknown. Open as backlog.
- `cmc-handshake-refused` / `cmc-handshake-revoked`, both require richer access-state tracking; the current `CAPABILITY_CONSUMED` covers the "accepted" case but doesn't carry the original outcome (accepted vs refused). Worth revisiting only if a real client needs the distinction.
- ~~`cmc-capability-already-accepted-by-you`~~, shipped (open-link mode same-patient re-click discrimination).
- ~~`cmc-capability-ttl-out-of-range`~~, shipped (capability mint validates `expiresAt` against the per-mode bounds).
- ~~`cmc-chat-disabled` / `cmc-system-messaging-disabled`~~, shipped (feature-gating enforced at send time on both `handleChat` + `handleSystem`).
- ~~`cmc-clientdata-cmc-forbidden`~~, shipped (route-level forge prevention on `accesses.create` + `accesses.update`).
- ~~`cmc-reserved-stream-undeletable`~~, shipped (route-level immutability guard on `streams.delete` for the five reserved CMC parents + `:_cmc:_internal:*` + plugin-managed `chats`/`collectors` segments; a `chats:<slug>` / `collectors:<slug>` stream becomes deletable once its relationship has ended).

---

# Reference: "Did the patient click my invite yet?"

The doctor's app wants to display the state of every outstanding
invite without polling the inbox continuously. The simplest answer is
the request event itself: its `content.status` reports `accepted`,
`refused`, `revoked` or `invalidated` (see "State as trigger-event
content"), and a socket.io monitor on the trigger stream sees each
change. Two complementary query paths cover the rest, no dedicated
`/cmc/*` API:

**Path 1, query the capability accesses directly (best for dashboards).**
The capability lifecycle stamps the capability state on the access:

```js
const { accesses } = (await doctorConnection.api([
  { method: 'accesses.get', params: {} }
]))[0];

const capabilityAccesses = accesses.filter((a) =>
  a?.clientData?.cmc?.kind === 'capability'
);

// Each capability access carries:
//   - clientData.cmc.capabilityId
//   - clientData.cmc.requestEventId  // the doctor's original request event id
//   - clientData.cmc.capability.mode       // 'single-use' | 'open-link'
//   - clientData.cmc.capability.state      // 'open' | 'consumed' | 'invalidated'
//   - clientData.cmc.capability.stateChangedAt
//   - access.expires                       // post-TTL the access auth-fails (absent on an open-link without expiry)

// Build dashboard rows:
for (const cap of capabilityAccesses) {
  const requestEventId = cap.clientData.cmc.requestEventId;
  const state = cap.clientData.cmc.capability?.state ?? 'open';
  const expiresAt = cap.expires;
  // state === 'open'         → invite is still claimable
  // state === 'consumed'     → single-use accepted (look at inbox for the accept-cmc to see who)
  // state === 'invalidated'  → doctor invalidated the link (open-link mode; see "Open-link capability")
  // (state === 'open' && Date.now()/1000 > expiresAt) → expired, will auth-fail
}
```

One round-trip; doctor can render an entire dashboard's worth of
invite states from this. Cardinality: one access per minted
capability. For doctors with thousands of outstanding invites, the
response carries thousands of small rows, well within a single
`accesses.get` page.

**Path 2, watch `:_cmc:inbox` over socket.io (best for real-time UX).**
For "patient X just clicked, light up the row green NOW", the
doctor subscribes to `:_cmc:inbox` and reacts to incoming
`consent/accept-cmc` / `consent/refuse-cmc` events:

```js
const monitor = new pryv.Monitor(doctorConnection, { streams: [':_cmc:inbox'] });
monitor.on('event', (event) => {
  if (event.type === 'consent/accept-cmc') {
    // event.content.from = { username, host }      , who accepted
    // event.content.capabilityId                   , match against the doctor's invite
    // event.content.grantedAccess.apiEndpoint      , the doctor's data-grant
    updateDashboardRow(event.content.capabilityId, 'accepted');
  }
});
// A refusal is not mirrored to :_cmc:inbox: watch the request event's
// content.status ('refused') on the trigger stream instead.
await monitor.start();
```

Use Path 1 to render the dashboard initial state; use Path 2 to keep
it live. Neither requires a dedicated `/cmc/capability/<id>/status`
endpoint, both work today with the standard Pryv API surface.

> **Design constraint: CMC introduces no new HTTP route namespace.**
> All CMC behaviour is reachable via the existing Pryv API surfaces
> (`events.*`, `streams.*`, `accesses.*`, socket.io monitor). A
> `/cmc/*` top-level namespace is **explicitly out of scope** and
> not a candidate solution for any current or future CMC use case
>, if a query feels like it wants a CMC-specific endpoint, the
> right answer is either (a) a clientData filter on the existing
> resource, (b) a richer query on the trigger event, or (c) a
> socket.io subscription pattern. This keeps the plugin a true
> plugin (no API-surface ownership) and keeps the architectural
> footprint stable.

---

# Reference: Loop avoidance

The chat / system / scope-update / revoke handlers POST outbound to
the peer via the counterparty access stored on the data-grant. Without
a structural guard, a peer-delivered event would re-trigger the same
dispatch on the receiving side and POST right back, the classic
A→B→A→B ping-pong. The defence is structural:

**Structural avoidance (dispatch.ts).** Every Pryv event carries
`createdBy: <accessId>` server-stamped at events.create. For
outbound-loopable types (`message/chat-cmc`, `notification/alert-cmc`,
`notification/ack-cmc`, `consent/scope-request-cmc`,
`consent/scope-update-cmc`, `consent/revoke-cmc`), the dispatch
looks up the access by `createdBy` and skips if its
`clientData.cmc.role === 'counterparty'`: i.e., the event arrived
on this mall via a peer's POST. No outbound is performed. Returns
`{ status: 'skipped', reason: 'cmc-incoming-from-peer' }`.

Lifecycle handlers (accept / refuse / back-channel / request) are
exempt: their dispatch is direction-aware via `isOnInbox`, and
the incoming variants (handleIncomingAccept, handleIncomingBackChannel)
do real protocol work (mint back-channel, update data-grant).

---

# Reference: Socket.io subscription

CMC uses the standard Pryv [`@pryv/monitor`](https://github.com/pryv/lib-js)
add-on. A `Monitor` has a **fixed `eventsGetScope` set at construction**;
it emits one `'event'` callback for every matched event. Branch on
`event.type` / `event.streamIds[0]` inside the callback. You can not add
or remove streams after `monitor.start()`, to watch a different scope,
construct another `Monitor` (each shares the underlying socket.io
connection via the `pryv-socket.io` add-on).

```js
const pryv = require('pryv');
require('@pryv/monitor')(pryv);
require('@pryv/socket.io')(pryv); // optional: live socket.io transport

// Region 1, One-shot lifecycle (requests, accepts, refusals, revocations)
const inboxMonitor = new pryv.Monitor(connection, { streams: [':_cmc:inbox'] });
inboxMonitor.on('event', (event) => {
  // event.content.from = { username, host }  ← server-stamped, trustworthy
  // event.type ∈ { 'consent/request-cmc', 'consent/accept-cmc', 'consent/refuse-cmc', 'consent/revoke-cmc' }
});
await inboxMonitor.start();

// Region 2, All app-scope activity (recursive, covers chat + collectors + lifecycle triggers
// for one app, and per-request nested scopes underneath)
const appMonitor = new pryv.Monitor(connection, { streams: [':_cmc:apps:my-app'] });
appMonitor.on('event', (event) => {
  // event.streamIds[0] tells you which sub-stream, e.g.:
  //   ':_cmc:apps:my-app:study-A:chats:alice--pryv-me'
  //   ':_cmc:apps:my-app:study-A:collectors:alice--pryv-me'
  //   ':_cmc:apps:my-app:study-A' (your own lifecycle trigger status update)
  // event.type ∈ { 'consent/request-cmc', 'consent/accept-cmc', 'message/chat-cmc',
  //                'notification/alert-cmc', ... }
});
await appMonitor.start();

// Or narrow to one feature class by watching the nested chats / collectors parent
// (these live under a specific app-scope path, NOT at the top of :_cmc:):
const chatsMonitor = new pryv.Monitor(connection, { streams: [':_cmc:apps:my-app:study-A:chats'] });
chatsMonitor.on('event', (event) => {
  // event.streamIds[0] identifies the counterparty stream,
  // e.g. ':_cmc:apps:my-app:study-A:chats:alice--pryv-me'
  // event.content.from set ⇒ incoming; absent ⇒ your own outgoing
  // event.type === 'message/chat-cmc'
});
await chatsMonitor.start();

const collectorsMonitor = new pryv.Monitor(connection, { streams: [':_cmc:apps:my-app:study-A:collectors'] });
collectorsMonitor.on('event', (event) => {
  // event.streamIds[0] identifies the collector-relationship,
  // e.g. ':_cmc:apps:my-app:study-A:collectors:alice--pryv-me'
  // event.type ∈ { 'notification/alert-cmc', 'notification/ack-cmc',
  //                'consent/scope-request-cmc', 'consent/scope-update-cmc' }
  // event.content.source on scope-updates: 'response-to-request' | 'user-initiated' | 'post-hook'
});
await collectorsMonitor.start();
```

Watch a single counterparty / collector stream when the UI is scoped that way:

```js
const oneChatMonitor = new pryv.Monitor(connection, {
  streams: [':_cmc:apps:my-app:study-A:chats:alice--pryv-me']
});
oneChatMonitor.on('event', renderChatMessage);
await oneChatMonitor.start();
```

The same callback runs whether the counterparty is on your same core, your same cluster, or a foreign platform, the plugin abstracts the difference. Your app doesn't branch on topology.

## Bridge / multi-tenant subscription: one connection, N counterparties

A common misread of CMC's scaling story: "my bridge has 1000 patients, do I need 1000 socket.io connections?" **No.** All CMC traffic originated by a counterparty lands on YOUR account's streams, not on theirs:

- Patient writes `message/chat-cmc` → patient's plugin POSTs to your account's `:_cmc:apps:<your-app>:chats:<patient-slug>`. Lands on YOUR stream.
- Patient writes `notification/ack-cmc` → similar; lands on YOUR collectors stream.
- Patient writes `consent/revoke-cmc` → patient's plugin POSTs to your `:_cmc:inbox`. Lands on YOUR inbox.
- Patient accepts your initial invite → arrives on YOUR `:_cmc:inbox`.

So a bridge backend opens **ONE socket.io connection on its own token**, instantiates a Monitor (or two) on its OWN account scoped to the relevant CMC streams, and receives push for every event from every counterparty over that single connection. The counterparty slug in the streamId identifies which patient. Scaling to thousands of counterparties = scaling the bridge's own event-firehose, not opening N connections.

```js
// bridge.js, ONE socket, all patients
const bridge = new pryv.Connection('https://<bridge-token>@<host>/');

// Either one broad Monitor that routes by event.streamIds[0]...
const all = new pryv.Monitor(bridge, {
  streams: [':_cmc:inbox', ':_cmc:apps:bridge-app']
});
all.on('event', (e) => {
  if (e.streamIds.includes(':_cmc:inbox')) return routeLifecycleEvent(e);
  return routeAppEvent(e);
});
await all.start();

// ...or two Monitors (still one underlying socket via @pryv/socket.io):
//   const lifecycle = new pryv.Monitor(bridge, { streams: [':_cmc:inbox'] });
//   const appEvents = new pryv.Monitor(bridge, { streams: [':_cmc:apps:bridge-app'] });
```

What CMC does NOT solve here: if the bridge needs to read patient data streams (e.g. each patient's `:vitals` series), it does open one read connection per data-grant, and per-data-grant socket.io subscription would be N connections. That's a Pryv API surface concern, not a CMC concern; the data-grant pattern is how Pryv expresses per-relationship data access.

---

# Reference: Error catalogue

| Error id | Where surfaced | Meaning | Action |
|---|---|---|---|
| `cmc-plugin-not-installed` | trigger create | Operator hasn't installed the CMC plugin (the `:_cmc:` namespace isn't registered with the mall dispatcher on this core). | Fall back to legacy flow. |
| `reserved-stream` | trigger create | Tried to mutate one of the plugin-managed parents (`:_cmc:` / `:_cmc:inbox` / `:_cmc:apps` / `:_cmc:_internal`), or tried to create a stream whose path uses a plugin-reserved sub-segment (`chats` or `collectors`) under `:_cmc:apps:<app-code>:...`, or tried to `streams.create` directly under `:_cmc:` outside `:_cmc:apps`. | Create user streams under `:_cmc:apps` (`streams.create({parentId: ':_cmc:apps'})`); use the plugin-managed `:_cmc:apps:<app-code>:[<path>:]chats:<slug>` / `:_cmc:apps:<app-code>:[<path>:]collectors:<slug>` streams that the plugin auto-creates at acceptance. |
| `invalid-event-type` | trigger create | `type` not a known `cmc/*`. | Fix spelling. |
| `event-validation-failed` | trigger create | Content schema mismatch. | Fix payload. |
| `cmc-not-counterparty` | inbox delivery (plugin internal) | Plugin rejected an inbound write, actor isn't a counterparty access. Shouldn't be visible to apps unless your access lost its counterparty marker. | Check `clientData.cmc.role` on the access. |
| `cmc-event-type-not-allowed` | inbox delivery; trigger create | Counterparty tried to write a type its role doesn't permit on the inbox, or a relationship access (counterparty or membership) wrote a `consent/refuse-cmc` anywhere else. | Check the role-vs-type table; a refusal is written with the account's own access. |
| `cmc-capability-consumed` | trigger status `failed` | Capability was single-use and someone accepted it first. | Capability is dead; ask for a re-issue. |
| `cmc-capability-invalid` | trigger status `failed` | The capability URL no longer authenticates: its `request.expiresAt` has passed, or the token never existed. Not applicable to open-link invites issued without expiry (unless the URL is wrong). | Ask requester to re-issue. |
| `stale-access-id` | `consent/scope-update-cmc` trigger status `failed` | The `accessId` names the grant with a serial (`<base>:<serial>`) that isn't its current one: the id was read before a later `accesses.update` or scope update of the grant; nothing changed (an id asking for what the grant already holds completes). Without a serial no version is named. A `consent/revoke-cmc` is never refused this way: any serial designates the access. | Re-read via `accesses.get`; retry. |
| `cmc-insufficient-permissions` | `consent/scope-update-cmc` trigger status `failed` (user side) | The access writing the answer cannot update the grant or grant the proposed permissions; nothing applied. | Answer with the personal token. |
| `cmc-scope-update-reach-children-left` | `consent/scope-update-cmc` trigger status `failed` (accepting side) | Reach was turned off on the grant, but some reach accesses it created could not be deleted (detail: `accessId`, `accessIds`). Reach is already off for new reach accesses; the requesting core is told once they are gone. | Nothing to do: the trigger is retried. |
| `recipient-not-found` | trigger status `failed` | `to:` username doesn't exist locally. | Use capability URL hand-off. |
| `system-messaging-not-permitted` | trigger status `failed` | Counterparty's data-grant lacks `features.systemMessaging`. | Re-issue request with the feature. |
| `cmc-cross-core-delivery-failed` | trigger status `failed` after retry exhaustion | Cross-platform delivery couldn't complete. | Decide whether to retry; surface to user. |
| `cmc-scope-violation` | trigger create | Access wrote outside its declared `clientData.cmc.appScope`. | Fix app scoping. |

---

# Migration from the legacy "Collector" pattern

| legacy "Collector" | `:_cmc:` equivalent |
|---|---|
| `streams.create` 7 sub-streams per Collector | One `streams.create({parentId: ':_cmc:apps'})` per organizational scope; chat + system streams are plugin-managed (auto-created at acceptance). |
| Manual `accesses.create type='shared' clientData.cmcCollector` for sharing URL | Plugin mints capability access automatically; URL in `consent/request-cmc` trigger event. |
| `events.create type='request/collector-v1'` in `-public` stream | `events.create type='consent/request-cmc'` in your user-managed `:_cmc:apps:*` scope stream. |
| `events.create type='invite/collector-v1'` per invite | Each `consent/request-cmc` is one invite. |
| Hand off `(apiEndpoint, eventId)` out-of-band | Hand off `capabilityUrl` (standard apiEndpoint). |
| `handleIncomingRequest(apiEndpoint, eventId)`: app reads public stream | Patient's app reads the offer via `pryv.Connection(capabilityUrl).events.get(:_cmc:_internal:offer)`. |
| `events.create type='response/collector-v1'` via shared access to requester's inbox | App writes `consent/accept-cmc` to its OWN user-managed `:_cmc:apps:*` stream. Plugin orchestrates delivery; counterparty sees it on `:_cmc:inbox`. |
| `Collector.checkInbox()` polling | Subscribe to `:_cmc:inbox` via socket.io (lifecycle only). |
| Manual archive of inbox events | Server-managed. |
| `acceptUpdate()` = `accesses.delete` + `accesses.create` + `previousAccessIds[]` | App writes `consent/scope-update-cmc` to `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>`. Plugin uses `accesses.update`. |
| `request/access-update-v1` polling | Push via `:_cmc:apps:<app-code>` socket (recursive, picks up all nested chats/collectors/lifecycle activity for the app). |
| `chat-<username>` / `chat-<username>-in` per-pair streams | One stream per user-pair per app-scope: `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>` holds both sent and received `message/chat-cmc` events on each side. Plugin auto-creates. |
| `app-system-out` / `app-system-in` per-account streams | One stream per collector-relationship under the app-scope: `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` holds all four system event types (alerts, acks, scope-request, scope-update) on each side. Plugin auto-creates. |
| Per-collector scope-change tracking via untyped client data | All scope changes (collector-proposed, user-responded, user-initiated, raw `accesses.update` post-hook) land as `consent/scope-update-cmc` events on `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` with `content.source` telling the app which path it came from. |
| Two writes per action (local + counterparty's account) | One write per action on your own platform. Plugin handles cross-platform delivery. |

The migration path is a rewrite onto [`@pryv/cmc`](https://github.com/pryv/lib-js/tree/master/components/pryv-cmc#readme) (Level-0 helpers + Level-1 protocol functions) plus the wire-shapes documented above; there is no API-compatibility shim for the old `Collector` / `CollectorClient` classes.

---

# What this guide does not cover

- **OAuth2 RFC 6749 / signed requests / app accounts.** the future OAuth2 / app-accounts work.
- **Federated cross-platform directed invite auto-routing.** future OAuth2 + federation work.
- **Operator-side global revoke** (revoke an app across all users). the future OAuth2 / app-accounts work.
- **E2E encryption of message payloads.** Backlog.
- **Group / many-to-many channels.** Operator concern (fan out N triggers).
- **Plugin internals**: rqlite keyspaces, mall dispatch, outbound HTTP retry policy, etc. Engineering specs.

---

# Open questions for review

1. **Namespace name.** `:_cmc:`, alternatives: `:channels:`, `:consent:`, `:messages:`, `:cross:`.
2. **Slug separator.** `--` is locked in this iteration. Alternatives: `__`, `..`, percent-encoded `%2E` for host dots, etc. The `--` choice assumes usernames and host-slugs never contain `--` themselves.
3. **System-messaging opt-in granularity.** All-or-nothing vs per-level (`info` / `warning` / `critical`).
4. **Trigger event status visibility window.** Lifecycle trigger events stay in the user-managed `:_cmc:apps:*` stream forever? Or plugin auto-archives `completed` triggers after some time?
5. **Capability access visibility.** Hidden from `accesses.get` by default; operator-overridable.
6. **Cross-platform revocation atomicity.** Two `accesses.delete` calls across two platforms; if the remote fails, local already succeeded. Plugin queues retry; eventually consistent. Acceptable?
7. **Anchor stream auto-creation policy.** `:_cmc:apps:<app-code>:[<path>:]chats:<counterparty-slug>` and `:_cmc:apps:<app-code>:[<path>:]collectors:<counterparty-slug>` are plugin-auto-created at acceptance. Should the plugin offer an opt-out (e.g., for collectors that won't ever use chat)? Default-on is the current lock.
8. **`accesses.update` post-hook double-fire suppression mechanism.** Cls flag, request-scoped marker, or distinguished caller identity? Affects how easily an app developer can accidentally trip it.
9. **App-scope enforcement.** Default off (cooperative) vs default on (when `clientData.cmc.appScope` set).
10. **Cross-scope state projection at scale.** A v2 summary stream aggregating across all `:_cmc:apps:*` chat + collector activity for "all my outgoing actions" queries; benchmark for 10k+ counterparties before shipping.
11. **Plugin outbound HTTP egress policy.** Operator firewalls; allow-list of known peer platforms or open-egress?
